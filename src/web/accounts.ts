import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { Db } from '../db/client.ts'
import { asTenant, insert } from '../db/held.ts'

/**
 * Who may sign in, and their sessions.
 *
 * A password is kept as a salted scrypt hash and checked in constant time; a
 * wrong user name takes as long to refuse as a wrong password. A session token
 * is 32 random bytes, given to the browser once in an HttpOnly cookie and kept
 * in the database only as its SHA-256 hash. The cookie also names the company,
 * so the session is looked up under that company's row rules.
 */

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>
const N = 16384
const R = 8
const P = 1
const KEYLEN = 64
export const SESSION_HOURS = 12
export const MIN_PASSWORD = 12

export type AppRole = 'manager' | 'inspector' | 'crew'
export const APP_ROLES: readonly AppRole[] = ['manager', 'inspector', 'crew']

export interface Account {
  id: string
  tenant_id: string
  username: string
  display_name: string
  role: AppRole
  worker_number: string | null
}

export interface Session {
  account: Account
  csrf: string
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const hash = await scrypt(password, salt, KEYLEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 })
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [tag, n, r, p, salt, hash] = stored.split('$')
  if (tag !== 'scrypt' || !salt || !hash) return false
  const expected = Buffer.from(hash, 'base64')
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 })
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** Checked against when there is no such account, so that a wrong name takes as long as a wrong password. */
const NOBODY = hashPassword(randomBytes(24).toString('base64'))

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const USERNAME = /^[a-z0-9][a-z0-9._-]{1,62}$/

const tidy = (s: string) => s.trim().replace(/\s+/g, ' ')

/**
 * Makes an account. The rules decide who may act by the name a person signs
 * in under, so the name is the person's and nobody else's:
 *
 *   - no other account of the company, open or closed, has the name (letter
 *     case and spacing aside); the database holds to this too (migration 0016)
 *   - a name a designation gives someone without an account is taken only
 *     when the one making the account says it is that same person
 *     (`same_person`); otherwise the new account would act on a designation
 *     that was made for someone else
 *   - a name a designation gives another account is never taken
 */
export async function createAccount(
  db: Db,
  a: { tenant_id: string; username: string; display_name: string; role: AppRole; worker_number?: string; password: string; created_by: string; same_person?: boolean },
): Promise<string> {
  const problems: string[] = []
  if (!USERNAME.test(a.username)) problems.push('a user name is 2 to 63 lowercase letters, digits, dots, dashes or underscores')
  if (!APP_ROLES.includes(a.role)) problems.push(`the role is one of ${APP_ROLES.join(', ')}`)
  if (a.role === 'crew' && !a.worker_number) problems.push("a crew account names the person's number on the roster")
  if (a.password.length < MIN_PASSWORD) problems.push(`a password is at least ${MIN_PASSWORD} characters`)
  if (!a.display_name.trim()) problems.push('the account has a name')
  const refuse = (p: string[]): never => {
    throw new Error(`${p.join('; ')}. No account was made.`.replace(/^./, (c) => c.toUpperCase()))
  }
  if (problems.length) refuse(problems)
  const name = tidy(a.display_name)
  const password_hash = await hashPassword(a.password)
  return asTenant(db, { tenant_id: a.tenant_id }, async () => {
    const [taken] = await db.query<{ display_name: string; username: string; active: boolean }>(
      'select display_name, username, active from app_account where tenant_id = $1 and name_key(display_name) = name_key($2)',
      [a.tenant_id, name],
    )
    if (taken) refuse([`the ${taken.active ? 'open' : 'closed'} account "${taken.username}" already has the name ${taken.display_name}; records name a person by it, so give this person a name that tells them apart, such as with a middle initial`])
    const named = await db.query<{ kind: string; user_id: string | null }>('select kind, user_id from designation where tenant_id = $1 and name_key(person_name) = name_key($2) order by designated_on, id', [a.tenant_id, name])
    if (named.some((d) => d.user_id)) refuse([`the name ${name} is in a designation of another account; give this person a name that tells them apart`])
    if (named.length && !a.same_person) {
      refuse([
        `${name} is designated (${[...new Set(named.map((d) => d.kind))].join(', ')}) without an account. An account under that name acts on those designations, so it is made only when you confirm it is for that same person; if it is someone else, give a name that tells them apart`,
      ])
    }
    return insert(db, 'app_account', { tenant_id: a.tenant_id, username: a.username, display_name: name, role: a.role, worker_number: a.worker_number, password_hash, created_by: a.created_by })
  })
}

/** Signs in: a new session and the cookie value that carries it, or null when the company, name or password is wrong. */
export async function signIn(db: Db, tenantId: string, username: string, password: string, now: Date = new Date()): Promise<{ cookie: string; expires: Date } | null> {
  const [row] = await asTenant(db, { tenant_id: tenantId }, () =>
    db.query<{ id: string; password_hash: string }>('select id::text as id, password_hash from app_account where tenant_id = $1 and username = $2 and active', [tenantId, username.trim().toLowerCase()]),
  )
  const ok = await verifyPassword(password, row?.password_hash ?? (await NOBODY))
  if (!row || !ok) return null
  return openSession(db, tenantId, row.id, now)
}

/**
 * The demo's switch between its made-up people: a session for another of them,
 * with no password. Only the demo's switch calls it, and only for someone
 * already signed in as one of the demo's own accounts (see createApp).
 */
export async function demoSignInAs(db: Db, tenantId: string, username: string, now: Date = new Date()): Promise<{ cookie: string; expires: Date } | null> {
  const [row] = await asTenant(db, { tenant_id: tenantId }, () =>
    db.query<{ id: string }>('select id::text as id from app_account where tenant_id = $1 and username = $2 and active', [tenantId, username]),
  )
  return row ? openSession(db, tenantId, row.id, now) : null
}

async function openSession(db: Db, tenantId: string, accountId: string, now: Date): Promise<{ cookie: string; expires: Date }> {
  const token = randomBytes(32).toString('base64url')
  const expires = new Date(now.getTime() + SESSION_HOURS * 3600_000)
  await asTenant(db, { tenant_id: tenantId }, async () => {
    // Sessions that have run out go when their owner next signs in.
    await db.query('delete from app_session where tenant_id = $1 and account_id = $2 and expires_at <= $3', [tenantId, accountId, now.toISOString()])
    await db.query('insert into app_session (token_hash, tenant_id, account_id, csrf_token, expires_at) values ($1, $2, $3, $4, $5)', [
      sha256(token),
      tenantId,
      accountId,
      randomBytes(24).toString('base64url'),
      expires.toISOString(),
    ])
  })
  return { cookie: `${tenantId}.${token}`, expires }
}

const COOKIE = /^([a-z][a-z0-9_]{1,62})\.([A-Za-z0-9_-]{43})$/

/** The session a cookie value carries, while it has not run out and its account is active. */
export async function sessionFor(db: Db, cookie: string | undefined, now: Date = new Date()): Promise<Session | null> {
  const m = cookie ? COOKIE.exec(cookie) : null
  if (!m) return null
  const [, tenantId, token] = m as unknown as [string, string, string]
  const [row] = await asTenant(db, { tenant_id: tenantId }, () =>
    db.query<Account & { csrf_token: string }>(
      `select a.id::text as id, a.tenant_id, a.username, a.display_name, a.role, a.worker_number, s.csrf_token
       from app_session s join app_account a on a.tenant_id = s.tenant_id and a.id = s.account_id
       where s.tenant_id = $1 and s.token_hash = $2 and s.expires_at > $3 and a.active`,
      [tenantId, sha256(token), now.toISOString()],
    ),
  )
  if (!row) return null
  const { csrf_token, ...account } = row
  return { account, csrf: csrf_token }
}

export async function signOut(db: Db, cookie: string | undefined): Promise<void> {
  const m = cookie ? COOKIE.exec(cookie) : null
  if (!m) return
  await asTenant(db, { tenant_id: m[1]! }, () => db.query('delete from app_session where tenant_id = $1 and token_hash = $2', [m[1], sha256(m[2]!)]))
}

/** Compares two strings in constant time. */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
