import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import type { Db } from './client.ts'
import { asTenant, insert, reading } from './held.ts'

/**
 * Where a person is reminded: an email address and a mobile number, each
 * kept in contact_detail (migration 0021), written once. A change is a new
 * row; the newest for a person and a way of reaching them is the one in
 * force; a row with no address takes it off.
 *
 * A person is someone on the roster (by their number), or an account holder
 * who is not on it (a manager in the office). An account tied to a roster
 * number is that person, so their details are kept under the number.
 *
 * A number is texted only with the person's agreement on record. Entered by
 * the person themselves, the entry is the agreement. Entered by someone else,
 * that person states the agreement was given to them, and the record says so.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
export type Channel = 'email' | 'text'
export const CHANNEL_TITLE: Readonly<Record<Channel, string>> = { email: 'Email', text: 'Text message' }

export interface Person {
  /** "worker:E-208" or "account:<id>": how the reminders name them. */
  key: string
  name: string
  worker_number: string | null
  /** Their active account, where they have one. */
  account_id: string | null
  role: string | null
}

export interface ContactInForce {
  person_key: string
  channel: Channel
  address: string
  consent: string | null
  recorded_at: string
  recorded_by: string
}

export const personKey = (p: { worker_number?: string | null; account_id?: string | null }) => (p.worker_number ? `worker:${p.worker_number}` : `account:${p.account_id}`)

const refuse = (problems: string[]): never => {
  throw new Error(`${problems.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join('; ')}. Nothing was recorded.`)
}

/** An email address as kept: trimmed, the part after the @ in lower case. Null when it is not one. */
export function emailAddress(raw: string): string | null {
  const t = raw.trim()
  const m = /^([^@\s<>",;]+)@([^@\s<>",;]+\.[^@\s<>",;]+)$/.exec(t)
  if (!m || t.length > 254) return null
  return `${m[1]}@${m[2]!.toLowerCase()}`
}

/**
 * A mobile number as kept: + and digits (E.164). A ten-digit number, or eleven
 * starting with 1, is read as a North American one. Null when it is not one.
 */
export function mobileNumber(raw: string): string | null {
  const t = raw.trim()
  if (!/^\+?[0-9 ().-]+$/.test(t)) return null
  const digits = t.replace(/[^0-9]/g, '')
  const e164 = t.startsWith('+') ? `+${digits}` : digits.length === 10 ? `+1${digits}` : digits.length === 11 && digits.startsWith('1') ? `+${digits}` : null
  return e164 && /^\+[1-9][0-9]{7,14}$/.test(e164) ? e164 : null
}

/** Everyone a reminder can go to: the roster, and active account holders not on it. */
export async function loadPeople(db: Db, tenantId: string): Promise<Person[]> {
  return reading(db, { tenant_id: tenantId }, async () => {
    const workers = await db.query<{ worker_number: string; display_name: string }>('select worker_number, display_name from worker where tenant_id = $1 order by display_name, worker_number', [tenantId])
    const accounts = await db.query<{ id: string; display_name: string; role: string; worker_number: string | null }>(
      'select id::text as id, display_name, role, worker_number from app_account where tenant_id = $1 and active order by display_name, id',
      [tenantId],
    )
    const people: Person[] = workers.map((w) => {
      const a = accounts.find((x) => x.worker_number === w.worker_number)
      return { key: `worker:${w.worker_number}`, name: w.display_name, worker_number: w.worker_number, account_id: a?.id ?? null, role: a?.role ?? null }
    })
    for (const a of accounts) {
      if (a.worker_number && workers.some((w) => w.worker_number === a.worker_number)) continue
      people.push({ key: `account:${a.id}`, name: a.display_name, worker_number: null, account_id: a.id, role: a.role })
    }
    return people.sort((x, y) => x.name.localeCompare(y.name))
  })
}

/** The address in force for each person and way of reaching them; an address taken off is left out. */
export async function loadContacts(db: Db, tenantId: string): Promise<ContactInForce[]> {
  const rows = await reading(db, { tenant_id: tenantId }, () =>
    db.query<{ worker_number: string | null; account_id: string | null; channel: Channel; address: string | null; consent: string | null; recorded_at: string; recorded_by: string }>(
      `select distinct on (coalesce(worker_number, account_id::text), channel)
              worker_number, account_id::text as account_id, channel, address, consent, to_json(recorded_at) #>> '{}' as recorded_at, recorded_by
       from contact_detail where tenant_id = $1
       order by coalesce(worker_number, account_id::text), channel, recorded_at desc, id desc`,
      [tenantId],
    ),
  )
  return rows
    .filter((r) => r.address)
    .map((r) => ({ person_key: personKey(r), channel: r.channel, address: r.address!, consent: r.consent, recorded_at: r.recorded_at, recorded_by: r.recorded_by }))
}

export interface ContactEntry {
  person_key: string
  channel: Channel
  /** Empty takes the address off. */
  address: string
  recorded_by: string
  /** The account entering it. */
  recorder_id: string
  /** Entered for someone else: the one entering it states the person agreed to texts at this number. */
  told_me?: boolean
  now?: Date
}

/** Records an address for a person, or takes it off. */
export async function recordContact(db: Db, scope: Scope, e: ContactEntry): Promise<string> {
  const tenantId = scope.tenant.tenant_id
  const person = (await loadPeople(db, tenantId)).find((p) => p.key === e.person_key)
  if (!person) refuse(['there is no such person on the roster or among the accounts'])
  const raw = e.address?.trim() ?? ''
  const address = !raw ? null : e.channel === 'email' ? emailAddress(raw) : mobileNumber(raw)
  const problems: string[] = []
  if (e.channel !== 'email' && e.channel !== 'text') problems.push('a reminder goes by email or by text message')
  if (raw && !address) problems.push(e.channel === 'email' ? `"${raw}" is not an email address` : `"${raw}" is not a mobile number (ten digits, or + and the country code)`)
  const self = person!.account_id === e.recorder_id
  let consent: string | undefined
  if (e.channel === 'text' && address) {
    if (self) consent = `${person!.name} entered this number in the app and agreed to get text messages about their work at it.`
    else if (e.told_me) consent = `${e.recorded_by} states that ${person!.name} agreed to get text messages about their work at this number.`
    else problems.push(`a number is texted only with the person's agreement: ${person!.name} enters it themselves, or you state that they agreed`)
  }
  if (problems.length) refuse(problems)
  const current = (await loadContacts(db, tenantId)).find((c) => c.person_key === person!.key && c.channel === e.channel)
  if (!address && !current) refuse([`${person!.name} has no ${e.channel === 'email' ? 'email address' : 'mobile number'} on file to take off`])
  if (address && current?.address === address && (e.channel === 'email' || current.consent)) refuse([`${person!.name} already has ${address} on file`])
  return asTenant(db, { tenant_id: tenantId }, () =>
    insert(db, 'contact_detail', {
      tenant_id: tenantId,
      vertical_id: scope.vertical.identity.vertical_id,
      worker_number: person!.worker_number ?? undefined,
      account_id: person!.worker_number ? undefined : person!.account_id,
      channel: e.channel,
      address,
      consent,
      recorded_at: e.now?.toISOString(),
      recorded_by: e.recorded_by,
      recorded_by_account: e.recorder_id,
    }),
  )
}
