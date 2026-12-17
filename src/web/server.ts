import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { programStandings } from '../certification/standing.ts'
import { type Db, connect, fileDb, memoryDb } from '../db/client.ts'
import { assignCrane, cancelAssignment, loadAssignments, loadBoard } from '../db/assignments.ts'
import { loadEquipmentFiles } from '../db/equipment.ts'
import { loadCertificationFiles } from '../db/held.ts'
import { migrateUp } from '../db/migrate.ts'
import { syncTenant, syncVertical } from '../db/sync.ts'
import { seedDemo, seedSecondCompany } from '../demo/seed.ts'
import { typeOf } from '../equipment/records.ts'
import { dateIn } from '../export/dates.ts'
import { initPlatform, type Platform } from '../startup.ts'
import { type Session, createAccount, sameSecret, sessionFor, signIn, signOut } from './accounts.ts'
import { CSS, type Frame, assignPage, boardPage, loginPage, messagePage, myDayPage } from './pages.ts'

/**
 * The app: one small HTTP server, pages rendered on the server, no script in
 * the browser.
 *
 *   - Each request acts for the company of the signed-in account and nothing
 *     else: the company comes from the session, never from the request, and
 *     the database's row rules hold it to that company as well.
 *   - Every form that changes anything carries the session's CSRF token, and a
 *     request from another origin is refused.
 *   - Five wrong passwords for one name lock it for 15 minutes.
 *   - Managers and inspectors see the board and make assignments; crew see
 *     their own day.
 */

const COOKIE_NAME = 'cso_session'
const DAY = /^\d{4}-\d{2}-\d{2}$/
const MAX_BODY = 16 * 1024
const LOCK_AFTER = 5
const LOCK_MINUTES = 15

export interface AppOptions {
  now?: () => Date
  /** Mark the session cookie Secure (behind HTTPS). */
  secureCookies?: boolean
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
  }
  return out
}

async function form(req: IncomingMessage): Promise<Record<string, string>> {
  const type = req.headers['content-type'] ?? ''
  if (!type.startsWith('application/x-www-form-urlencoded')) throw new HttpError(415, 'Forms are sent as application/x-www-form-urlencoded.')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY) throw new HttpError(413, 'The form is too large.')
    chunks.push(chunk as Buffer)
  }
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))
}

function send(res: ServerResponse, status: number, body: string, type = 'text/html; charset=utf-8', extra: Record<string, string | string[]> = {}): void {
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': type.startsWith('text/css') ? 'public, max-age=3600' : 'no-store',
    ...extra,
  })
  res.end(body)
}

const redirect = (res: ServerResponse, to: string, extra: Record<string, string | string[]> = {}) => send(res, 303, '', 'text/plain; charset=utf-8', { Location: to, ...extra })

export function createApp(platforms: Platform[], db: Db, opts: AppOptions = {}) {
  const byTenant = new Map(platforms.map((p) => [p.tenant.tenant_id, p]))
  const now = opts.now ?? (() => new Date())
  const failures = new Map<string, number[]>()
  const cookieFlags = `Path=/; HttpOnly; SameSite=Lax${opts.secureCookies ? '; Secure' : ''}`

  const frame = (p: Platform | null, s: Session | null, title: string, active?: Frame['active']): Frame => ({
    company: p?.tenant.display_name ?? '',
    product: p?.tenant.product_name ?? 'Crane Safety Ops',
    account: s?.account ?? null,
    csrf: s?.csrf ?? null,
    title,
    active,
  })
  const today = (p: Platform) => dateIn(p.tenant.time_zone ?? 'UTC', now())
  const dayParam = (p: Platform, value: string | null | undefined) => (value && DAY.test(value) ? value : today(p))

  function locked(key: string): boolean {
    const since = now().getTime() - LOCK_MINUTES * 60_000
    const recent = (failures.get(key) ?? []).filter((t) => t > since)
    failures.set(key, recent)
    return recent.length >= LOCK_AFTER
  }

  async function assignView(p: Platform, s: Session, day: string, extra: { error?: string; done?: string; values?: Record<string, string> } = {}) {
    const cfg = p.vertical.equipment_records!
    const tenantId = p.tenant.tenant_id
    const [equipment, people, assignments] = [await loadEquipmentFiles(db, tenantId), await loadCertificationFiles(db, tenantId), await loadAssignments(db, tenantId, { from: day, to: day })]
    const roles = cfg.assignments!.roles
    return assignPage(frame(p, s, 'Assign cranes', 'assign'), {
      day,
      cranes: equipment.map((e) => ({ number: e.equipment.number, type_title: typeOf(cfg, e.equipment.type)?.title ?? e.equipment.type })),
      roles: roles.map((r) => ({ id: r.id, title: r.title })),
      people: people.filter((f) => f.worker.active).map((f) => ({ number: f.worker.number, name: f.worker.name })),
      assignments,
      roleTitle: (id) => roles.find((r) => r.id === id)?.title ?? id,
      ...extra,
    })
  }

  async function route(req: IncomingMessage, res: ServerResponse, posted: Record<string, string>): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://app.local')
    const path = url.pathname
    const method = req.method ?? 'GET'

    if (method === 'GET' && path === '/app.css') return send(res, 200, CSS, 'text/css; charset=utf-8')
    if (method === 'GET' && path === '/health') return send(res, 200, 'ok', 'text/plain; charset=utf-8')

    // A form posted from another site is refused before anything else is read.
    if (method === 'POST') {
      const origin = req.headers.origin
      if (origin && origin !== 'null' && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'This form came from another site.')
    }

    const cookie = cookies(req)[COOKIE_NAME]
    const session = await sessionFor(db, cookie, now())
    const p = session ? byTenant.get(session.account.tenant_id) : undefined

    if (path === '/login') {
      if (method === 'GET') return session && p ? redirect(res, '/') : send(res, 200, loginPage(frame(null, null, 'Sign in'), {}))
      if (method === 'POST') {
        const f = posted
        const company = (f.company ?? '').trim().toLowerCase()
        const username = (f.username ?? '').trim().toLowerCase()
        const key = `${company}/${username}`
        const fail = (status: number, error: string) => send(res, status, loginPage(frame(null, null, 'Sign in'), { company, username, error }))
        if (locked(key)) return fail(429, `Too many wrong passwords for this name. Try again in ${LOCK_MINUTES} minutes.`)
        const signed = byTenant.has(company) ? await signIn(db, company, username, f.password ?? '', now()) : null
        if (!signed) {
          failures.set(key, [...(failures.get(key) ?? []), now().getTime()])
          return fail(401, 'The company code, user name or password is wrong.')
        }
        failures.delete(key)
        return redirect(res, '/', { 'Set-Cookie': `${COOKIE_NAME}=${signed.cookie}; ${cookieFlags}; Expires=${signed.expires.toUTCString()}` })
      }
    }

    if (!session || !p) return redirect(res, '/login', cookie ? { 'Set-Cookie': `${COOKIE_NAME}=; ${cookieFlags}; Max-Age=0` } : {})
    const s = session
    const role = s.account.role
    const staff = role === 'manager' || role === 'inspector'

    let body: Record<string, string> = {}
    if (method === 'POST') {
      body = posted
      if (!sameSecret(body.csrf ?? '', s.csrf)) throw new HttpError(403, 'This form has expired. Go back, reload the page and try again.')
    }

    if (method === 'POST' && path === '/logout') {
      await signOut(db, cookie)
      return redirect(res, '/login', { 'Set-Cookie': `${COOKIE_NAME}=; ${cookieFlags}; Max-Age=0` })
    }
    if (method === 'GET' && path === '/') return redirect(res, staff ? '/board' : '/me')

    if (method === 'GET' && path === '/board') {
      if (!staff) throw new HttpError(403, 'The board is for managers and inspectors.')
      const board = await loadBoard(db, p, dayParam(p, url.searchParams.get('day')))
      return send(res, 200, boardPage(frame(p, s, 'Morning board', 'board'), board))
    }

    if (path === '/assign') {
      if (!staff) throw new HttpError(403, 'Assignments are made by managers and inspectors.')
      if (method === 'GET') {
        const done = url.searchParams.get('done')
        return send(res, 200, await assignView(p, s, dayParam(p, url.searchParams.get('day')), { done: done === 'assigned' ? 'Assigned.' : done === 'cancelled' ? 'Assignment cancelled.' : undefined }))
      }
      if (method === 'POST') {
        const day = dayParam(p, body.day)
        try {
          await assignCrane(db, p, {
            work_date: body.day ?? '',
            equipment_number: body.equipment_number ?? '',
            worker_number: body.worker_number ?? '',
            role: body.role ?? '',
            site: body.site,
            note: body.note,
            recorded_by: s.account.display_name,
          })
        } catch (e) {
          return send(res, 422, await assignView(p, s, day, { error: (e as Error).message, values: body }))
        }
        return redirect(res, `/assign?day=${day}&done=assigned`)
      }
    }

    const cancel = /^\/assignments\/([0-9a-f-]{36})\/cancel$/.exec(path)
    if (method === 'POST' && cancel) {
      if (!staff) throw new HttpError(403, 'Assignments are cancelled by managers and inspectors.')
      const day = dayParam(p, body.day)
      try {
        await cancelAssignment(db, p, { assignment_id: cancel[1]!, reason: body.reason ?? '', recorded_by: s.account.display_name })
      } catch (e) {
        return send(res, 422, await assignView(p, s, day, { error: (e as Error).message }))
      }
      return redirect(res, `/assign?day=${day}&done=cancelled`)
    }

    if (method === 'GET' && path === '/me') {
      const number = s.account.worker_number
      if (!number) throw new HttpError(404, 'This account is not tied to a person on the roster.')
      const day = dayParam(p, url.searchParams.get('day'))
      const board = await loadBoard(db, p, day)
      const [person] = await loadCertificationFiles(db, p.tenant.tenant_id, { worker_numbers: [number] })
      const standings = person
        ? p.vertical.certification_programs.flatMap((program) =>
            programStandings(person, program, day, [], program.title).map((x) => ({
              title: `${program.title}${x.service_class ? `, ${program.service_classes.find((c) => c.id === x.service_class)?.title ?? x.service_class}` : ''}`,
              standing: x.out_of_service_since ? `stopped since ${x.out_of_service_since}` : x.standing,
              expires_on: x.certified?.expires_on ?? null,
            })),
          )
        : []
      return send(res, 200, myDayPage(frame(p, s, 'My day', 'me'), { day, board, person, standings }))
    }

    throw new HttpError(404, 'There is no such page.')
  }

  // One request at a time reaches the database: it is one connection, and a
  // transaction is not to be interleaved with another. The form is read first,
  // so a slow sender holds up no one.
  let queue: Promise<unknown> = Promise.resolve()
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const posted = req.method === 'POST' ? await form(req) : {}
      const turn = queue.then(() => route(req, res, posted))
      queue = turn.catch(() => undefined)
      await turn
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, messagePage(frame(null, null, 'Not done'), e.status === 404 ? 'Not found' : 'Not done', e.message))
      console.error(e)
      send(res, 500, messagePage(frame(null, null, 'Error'), 'Something went wrong', 'Nothing was recorded. Try again; if it keeps happening, tell the administrator.'))
    }
  }
}

/** Opens the database, brings its schema up to date, and serves the app. */
export async function startServer(platform: Platform): Promise<Server> {
  const demo = process.env.DEMO === '1'
  const platforms = [platform]
  let db: Db
  if (demo) db = await memoryDb()
  else if (process.env.DATABASE_URL) db = await connect(process.env.DATABASE_URL)
  else {
    const dir = resolve(process.env.DATA_DIR ?? 'data')
    mkdirSync(dir, { recursive: true })
    db = await fileDb(dir)
  }
  await migrateUp(db, resolve(process.env.MIGRATIONS_DIR ?? 'db/migrations'))

  if (demo) {
    const day = dateIn(platform.tenant.time_zone ?? 'UTC', new Date())
    await seedDemo(db, platform, day)
    const second = initPlatform({ verticalsDir: resolve(process.env.VERTICALS_DIR ?? 'verticals'), tenantFile: resolve('tenants/example-construction.json') })
    await seedSecondCompany(db, second, day)
    platforms.push(second)
    console.log('Demo data for', day, '(made up; kept in memory and gone when the app stops). Sign in with:')
    for (const [p, username, display_name, role, worker_number] of [
      [platform, 'manager', 'Sam Supervisor', 'manager', undefined],
      [platform, 'inspector', 'Pat Inspector', 'inspector', undefined],
      [platform, 'casey', 'Casey Rigger', 'crew', 'E-208'],
      [second, 'manager', 'Kim Owner', 'manager', undefined],
    ] as const) {
      const password = randomBytes(9).toString('base64url')
      await createAccount(db, { tenant_id: p.tenant.tenant_id, username, display_name, role, worker_number, password, created_by: 'demo' })
      console.log(`  company ${p.tenant.tenant_id}  user ${username.padEnd(9)}  password ${password}  (${role})`)
    }
  } else {
    await syncVertical(db, platform.vertical)
    await syncTenant(db, platform.tenant)
  }

  const [role] = await db.query<{ ok: boolean }>("select exists (select 1 from pg_roles where rolname = 'crane_app') as ok")
  if (role?.ok) db.actingRole = 'crane_app'
  else console.warn('The database has no crane_app role, so the app acts as the connecting user. The row rules still hold each company apart only where that user does not own the tables.')

  const app = createApp(platforms, db, { secureCookies: process.env.COOKIE_SECURE === '1' })
  const server = createServer((req, res) => void app(req, res))
  const port = Number(process.env.PORT ?? 3000)
  const host = process.env.HOST ?? '127.0.0.1'
  await new Promise<void>((ok) => server.listen(port, host, ok))
  console.log(`Crane Safety Ops is serving on http://${host}:${port}`)
  const stop = async () => {
    server.close()
    await db.close()
    process.exit(0)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  return server
}
