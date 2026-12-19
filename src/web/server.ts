import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { programStandings } from '../certification/standing.ts'
import { type Db, connect, fileDb, memoryDb } from '../db/client.ts'
import { assignCrane, cancelAssignment, loadAssignments, loadBoard } from '../db/assignments.ts'
import { loadEquipmentFiles } from '../db/equipment.ts'
import { loadCertificationFiles } from '../db/held.ts'
import { type Migration, migrateUp, readMigrations, schemaProblems } from '../db/migrate.ts'
import { syncTenant, syncVertical } from '../db/sync.ts'
import { resetDemoDatabase } from '../demo/reset.ts'
import { seedDemo, seedDemoContacts, seedSecondCompany } from '../demo/seed.ts'
import { appliesTo, typeOf } from '../equipment/records.ts'
import { dateIn } from '../export/dates.ts'
import { initPlatform, type Platform } from '../startup.ts'
import { type Session, createAccount, demoSignInAs, sameSecret, sessionFor, signIn, signOut } from './accounts.ts'
import { fieldRoute } from './field-routes.ts'
import { mobileRoute } from './mobile-routes.ts'
import { designationRoute } from './designation-routes.ts'
import { channelOf, reminderDone, reminderRoute } from './reminder-routes.ts'
import { myRemindersCard } from './reminder-pages.ts'
import { loadContacts, personKey, recordContact } from '../db/contacts.ts'
import { actionRoute } from './action-routes.ts'
import { decisionRoute } from './decision-routes.ts'
import { recordRoute } from './record-routes.ts'
import { documentRoute } from './document-routes.ts'
import { aiOn, aiRoute } from './ai-routes.ts'
import { briefingRoute } from './briefing-routes.ts'
import { type Advisor, demoAdvisor, noAdvisor } from '../ai/advisor.ts'
import { anthropicAdvisor } from '../ai/anthropic.ts'
import { liftRoute } from './lift-routes.ts'
import { HttpError, type Posted, cookies, readForm, redirect, send } from './http.ts'
import { type Entry, entryAnswer, entryFrom } from './entry.ts'
import { entryByRef } from '../db/entries.ts'
import { type ReminderSchedule, scheduleReminders } from '../notify/schedule.ts'
import { type Senders, sendersFromEnv } from '../notify/senders.ts'
import { fixedDemoPassword } from './demo-password.ts'
import { CSS, type DemoPerson, type Frame, assignPage, boardPage, loginPage, messagePage, myDayPage, outboxPage } from './pages.ts'

/** The phone's helper for working with no signal (src/web/phone), served as written. */
const PHONE = Object.fromEntries(['sw.js', 'page.js', 'outbox.js'].map((f) => [`/${f}`, readFileSync(new URL(`./phone/${f}`, import.meta.url), 'utf8')]))
/** What a phone needs to put the app on its home screen: the manifest and the icons. */
const INSTALL: Record<string, { body: Buffer; type: string }> = Object.fromEntries(
  (
    [
      ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
      ['icon.svg', 'image/svg+xml'],
      ['icon-192.png', 'image/png'],
      ['icon-512.png', 'image/png'],
      ['apple-touch-icon.png', 'image/png'],
    ] as const
  ).map(([f, type]) => [`/${f}`, { body: readFileSync(new URL(`./phone/${f}`, import.meta.url)), type }]),
)
/** The forms a phone can keep and send later. */
const KEPT_FORMS = new Set(['/tag', '/wind', '/inspect'])
const wantsJson = (req: IncomingMessage) => (req.headers.accept ?? '').includes('application/json')
const JSON_TYPE = 'application/json; charset=utf-8'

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

/**
 * Over HTTPS the cookie carries the __Host- prefix: the browser then keeps it to
 * this host alone, so another app on a sibling address (shop.example.com next to
 * crane.example.com) can neither read it nor plant one in its place.
 */
const sessionCookie = (secure: boolean | undefined) => (secure ? '__Host-cso_session' : 'cso_session')
const DAY = /^\d{4}-\d{2}-\d{2}$/
/** The forms that carry photos. */
const UPLOADS = new Set(['/inspect', '/tag', '/ai/chart', '/designations', '/actions/new'])
/** Forms that send files: the photo forms, papers kept behind a designation, and photos with a corrective action's update. */
const takesFiles = (path: string) => UPLOADS.has(path) || /^\/designations\/[0-9a-f-]{36}\/evidence$/.test(path) || /^\/actions\/[0-9a-f-]{36}\/update$/.test(path) || /^\/people\/[^/]+\/documents$/.test(path)
const LOCK_AFTER = 5
const LOCK_MINUTES = 15

export interface AppOptions {
  now?: () => Date
  /** Mark the session cookie Secure (behind HTTPS). */
  secureCookies?: boolean
  /** Who the AI questions go to. None, when left out. */
  advisor?: Advisor
  /** The migrations the app was built with, which /health checks the database has. Default: db/migrations. */
  migrationsDir?: string
  /** Called after a signed-in person's form is taken, with their company: the reminders run on it. */
  afterChange?: (tenantId: string) => void
  /** The email and text senders, so the reminders screen can say whether each is live. */
  senders?: Senders
  /**
   * The demo only: its made-up accounts. Someone signed in as one of them can
   * switch to any other from a bar on every page, with no password, to see the
   * app as each role. Each stays its own account, so every record still names
   * the person who made it. Never set outside the demo.
   */
  demoPeople?: DemoPerson[]
}

export function createApp(platforms: Platform[], db: Db, opts: AppOptions = {}) {
  const byTenant = new Map(platforms.map((p) => [p.tenant.tenant_id, p]))
  const now = opts.now ?? (() => new Date())
  const advisor = opts.advisor ?? noAdvisor
  const failures = new Map<string, number[]>()
  const cookieFlags = `Path=/; HttpOnly; SameSite=Lax${opts.secureCookies ? '; Secure' : ''}`
  const COOKIE_NAME = sessionCookie(opts.secureCookies)
  let migrationFiles: Migration[] | undefined
  const migrations = () => (migrationFiles ??= readMigrations(resolve(opts.migrationsDir ?? 'db/migrations')))

  const frame = (p: Platform | null, s: Session | null, title: string, active?: Frame['active']): Frame => ({
    company: p?.tenant.display_name ?? '',
    product: p?.tenant.product_name ?? 'Crane Safety Ops',
    account: s?.account ?? null,
    csrf: s?.csrf ?? null,
    title,
    active,
    time_zone: p?.tenant.time_zone ?? 'UTC',
    ai: p ? aiOn(p) : false,
    reminders: !!p?.vertical.equipment_records?.assignments,
    demoPeople: !s || isDemoPerson(s.account) ? demoPeople : undefined,
  })
  const demoPeople = opts.demoPeople?.length ? opts.demoPeople : undefined
  const isDemoPerson = (a: { tenant_id: string; username: string }) => !!demoPeople?.some((d) => d.tenant_id === a.tenant_id && d.username === a.username)
  const today = (p: Platform) => dateIn(p.tenant.time_zone ?? 'UTC', now())
  const dayParam = (p: Platform, value: string | null | undefined) => (value && DAY.test(value) ? value : today(p))

  function locked(key: string): boolean {
    const since = now().getTime() - LOCK_MINUTES * 60_000
    const recent = (failures.get(key) ?? []).filter((t) => t > since)
    failures.set(key, recent)
    return recent.length >= LOCK_AFTER
  }

  /** My day, with the card where the person sets where they are reminded. */
  async function myDay(p: Platform, s: Session, day: string, notice: { error?: string; done?: string; values?: Record<string, string> } = {}) {
    const number = s.account.worker_number
    if (!number) throw new HttpError(404, 'This account is not tied to a person on the roster.')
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
    const f = frame(p, s, 'My day', 'me')
    let extra = ''
    if (p.vertical.equipment_records?.assignments) {
      const mine = (await loadContacts(db, p.tenant.tenant_id)).filter((c) => c.person_key === personKey({ worker_number: number }))
      extra = myRemindersCard(f, { ...notice, on: !!p.tenant.reminders, email: mine.find((c) => c.channel === 'email'), text: mine.find((c) => c.channel === 'text'), timeZone: p.tenant.time_zone ?? 'UTC' })
    }
    return myDayPage(f, { day, board, person, standings, extra })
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

  async function route(req: IncomingMessage, res: ServerResponse, sent: Posted, outside: Outside): Promise<void> {
    const posted = sent.fields
    const url = new URL(req.url ?? '/', 'http://app.local')
    const path = url.pathname
    const method = req.method ?? 'GET'

    if (method === 'GET' && path === '/app.css') return send(res, 200, CSS, 'text/css; charset=utf-8')
    if (method === 'GET' && INSTALL[path]) return send(res, 200, INSTALL[path]!.body, INSTALL[path]!.type, { 'Cache-Control': 'public, max-age=86400' })
    if (method === 'GET' && PHONE[path]) return send(res, 200, PHONE[path]!, 'text/javascript; charset=utf-8', { 'Cache-Control': 'no-cache' })
    if (method === 'GET' && path === '/outbox') return send(res, 200, outboxPage(frame(null, null, 'Outbox')))
    if (method === 'GET' && path === '/health') {
      // For the host's health check: 200 only when the database answers and has exactly the app's migrations.
      const problems = await schemaProblems(db, migrations()).catch(() => ['the database does not answer'])
      return send(res, problems.length ? 503 : 200, problems.length ? `not ready: ${problems.join('; ')}\n` : 'ok\n', 'text/plain; charset=utf-8')
    }

    // A form posted from another site is refused before anything else is read.
    if (method === 'POST') {
      const origin = req.headers.origin
      if (origin && origin !== 'null' && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'This form came from another site.')
    }

    const cookie = cookies(req)[COOKIE_NAME]
    const session = await sessionFor(db, cookie, now())
    const p = session ? byTenant.get(session.account.tenant_id) : undefined
    if (method === 'POST' && p) sent.changed_tenant = p.tenant.tenant_id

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

    if ((!session || !p) && wantsJson(req)) return send(res, 401, entryAnswer(false, { error: 'Sign in to send it.' }), JSON_TYPE)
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
    if (method === 'POST' && path === '/demo/switch') {
      // Only in the demo, only from one of its own made-up accounts, and only to another of them.
      const [tenantId = '', username = ''] = (body.to ?? '').split('/')
      if (!demoPeople || !isDemoPerson(s.account) || !isDemoPerson({ tenant_id: tenantId, username })) throw new HttpError(404, 'There is no such page.')
      const signed = await demoSignInAs(db, tenantId, username, now())
      if (!signed) throw new HttpError(404, 'That demo account is not there.')
      await signOut(db, cookie)
      return redirect(res, '/', { 'Set-Cookie': `${COOKIE_NAME}=${signed.cookie}; ${cookieFlags}; Expires=${signed.expires.toUTCString()}` })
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

    if (path === '/me/contact' && method === 'POST' && p.vertical.equipment_records?.assignments) {
      const number = s.account.worker_number
      if (!number) throw new HttpError(404, 'This account is not tied to a person on the roster.')
      const channel = channelOf(body.channel)
      try {
        await recordContact(db, p, { person_key: personKey({ worker_number: number }), channel, address: body.address ?? '', recorded_by: s.account.display_name, recorder_id: s.account.id, now: now() })
      } catch (e) {
        return send(res, 422, await myDay(p, s, today(p), { error: (e as Error).message, values: { channel, address: body.address ?? '' } }))
      }
      return redirect(res, `/me?contact=${body.address?.trim() ? 'saved' : 'removed'}#reminders`)
    }

    if (method === 'GET' && path === '/me') {
      return send(res, 200, await myDay(p, s, dayParam(p, url.searchParams.get('day')), { done: reminderDone(url.searchParams.get('contact')) }))
    }

    // What a phone's helper needs to send what it kept: who is signed in, the form token, and the forms to keep.
    if (method === 'GET' && path === '/outbox/token') {
      const cfg = p.vertical.equipment_records
      const forms = cfg ? ['/tag', '/wind'] : []
      if (cfg && staff)
        for (const file of await loadEquipmentFiles(db, p.tenant.tenant_id))
          for (const k of cfg.inspections.filter((k) => appliesTo(k.applies_to, file.equipment.type)))
            forms.push(`/inspect?crane=${encodeURIComponent(file.equipment.number)}&kind=${encodeURIComponent(k.id)}`)
      return send(res, 200, JSON.stringify({ account_id: s.account.id, name: s.account.display_name, csrf: s.csrf, forms }), JSON_TYPE)
    }

    // An inspection, a tag or a wind reading a phone sent with its own reference: once only, and by whoever took it.
    let entry: Entry | null = null
    if (method === 'POST' && KEPT_FORMS.has(path) && p.vertical.equipment_records) {
      entry = entryFrom(req.headers, body, s.account, now())
      const kept = entry && (await entryByRef(db, p.tenant.tenant_id, entry.ref))
      if (entry && kept) {
        if (kept.account_id !== s.account.id) throw new HttpError(409, 'This entry was recorded for someone else. Nothing more was recorded.')
        const location = kept.record_table === 'wind_reading' ? '/wind?done=wind' : `/cranes/${encodeURIComponent(kept.equipment_number)}?done=${kept.record_table === 'crane_tag' ? 'tagged' : 'inspected'}`
        return entry.json ? send(res, 200, entryAnswer(true, { message: 'Already recorded; nothing was recorded twice.', location }), JSON_TYPE) : redirect(res, location)
      }
    }

    const context = { db, p, s, staff, now, today: today(p), frame: (title: string, active?: Frame['active']) => frame(p, s, title, active), url, method, path, body: sent, res, outside, advisor, senders: opts.senders, entry }
    if (await fieldRoute(context)) return
    if (await mobileRoute(context)) return
    if (await documentRoute(context)) return
    if (await recordRoute(context)) return
    if (await decisionRoute(context)) return
    if (await designationRoute(context)) return
    if (await reminderRoute(context)) return
    if (await liftRoute(context)) return
    if (await briefingRoute(context)) return
    if (await actionRoute(context)) return
    if (await aiRoute(context)) return

    throw new HttpError(404, 'There is no such page.')
  }

  // One request at a time reaches the database: it is one connection, and a
  // transaction is not to be interleaved with another. The form is read first,
  // so a slow sender holds up no one; and a request waiting on the AI lets go
  // of the database while it waits (see `outside`).
  const lock = new Lock()
  /** A turn at the database for work outside a request (the reminders), in line with the requests. */
  const withDatabase = async <T>(work: () => Promise<T>): Promise<T> => {
    const release = await lock.take()
    try {
      return await work()
    } finally {
      release()
    }
  }
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let release: (() => void) | null = null
    let posted: Posted | undefined
    // Behind HTTPS, the browser is told to come back only over HTTPS for a year (this host only; other names of the company's are its own business).
    if (opts.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000')
    try {
      const path = new URL(req.url ?? '/', 'http://app.local').pathname
      posted = req.method === 'POST' ? await readForm(req, takesFiles(path)) : { fields: {}, files: [] }
      release = await lock.take()
      const outside: Outside = async (work) => {
        release!()
        release = null
        try {
          return await work()
        } finally {
          release = await lock.take()
        }
      }
      await route(req, res, posted, outside)
    } catch (e) {
      if (e instanceof HttpError && wantsJson(req)) return send(res, e.status, entryAnswer(false, { error: e.message }), JSON_TYPE)
      if (e instanceof HttpError) return send(res, e.status, messagePage(frame(null, null, 'Not done'), e.status === 404 ? 'Not found' : 'Not done', e.message))
      console.error(e)
      send(res, 500, messagePage(frame(null, null, 'Error'), 'Something went wrong', 'Nothing was recorded. Try again; if it keeps happening, tell the administrator.'))
    } finally {
      release?.()
      if (posted?.changed_tenant && res.statusCode < 400) opts.afterChange?.(posted.changed_tenant)
    }
  }
  return Object.assign(handle, { withDatabase })
}

/** Runs `work` with the database let go, for a wait that does not touch it. */
export type Outside = <T>(work: () => Promise<T>) => Promise<T>

/** Turns at the database, first come first served. */
class Lock {
  private last: Promise<void> = Promise.resolve()
  take(): Promise<() => void> {
    let free!: () => void
    const mine = new Promise<void>((ok) => (free = ok))
    const before = this.last
    this.last = before.then(() => mine)
    return before.then(() => free)
  }
}

/** Opens the database, brings its schema up to date, and serves the app. */
export async function startServer(platform: Platform): Promise<Server> {
  const demo = process.env.DEMO === '1'
  // Checked before anything starts: set outside the demo, it stops the app.
  const fixedPassword = fixedDemoPassword(process.env)
  const platforms = [platform]
  let db: Db
  if (demo && process.env.DATABASE_URL) {
    // The demo in a small database of its own, so the app fits a free host: wiped and filled again at every start.
    db = await connect(process.env.DATABASE_URL)
    await resetDemoDatabase(db)
  } else if (demo) db = await memoryDb()
  else if (process.env.DATABASE_URL) db = await connect(process.env.DATABASE_URL)
  else {
    const dir = resolve(process.env.DATA_DIR ?? 'data')
    mkdirSync(dir, { recursive: true })
    db = await fileDb(dir)
  }
  await migrateUp(db, resolve(process.env.MIGRATIONS_DIR ?? 'db/migrations'))

  const demoPeople: DemoPerson[] = []
  if (demo) {
    const day = dateIn(platform.tenant.time_zone ?? 'UTC', new Date())
    await seedDemo(db, platform, day)
    const second = initPlatform({ verticalsDir: resolve(process.env.VERTICALS_DIR ?? 'verticals'), tenantFile: resolve('tenants/example-construction.json') })
    await seedSecondCompany(db, second, day)
    platforms.push(second)
    console.log('Demo data for', day, process.env.DATABASE_URL ? '(made up; kept in the demo\'s own database and wiped when the app starts again). Sign in with:' : '(made up; kept in memory and gone when the app stops). Sign in with:')
    for (const [p, username, display_name, role, worker_number] of [
      [platform, 'manager', 'Sam Supervisor', 'manager', undefined],
      [platform, 'inspector', 'Pat Inspector', 'inspector', undefined],
      [platform, 'lou', 'Lou Competent', 'inspector', undefined],
      [platform, 'casey', 'Casey Rigger', 'crew', 'E-208'],
      [second, 'manager', 'Kim Owner', 'manager', undefined],
    ] as const) {
      const password = fixedPassword ?? randomBytes(9).toString('base64url')
      await createAccount(db, { tenant_id: p.tenant.tenant_id, username, display_name, role, worker_number, password, created_by: 'demo', same_person: true })
      demoPeople.push({ tenant_id: p.tenant.tenant_id, username, label: `${display_name}, ${role}${p === platform ? '' : `, ${p.tenant.display_name}`}` })
      console.log(`  company ${p.tenant.tenant_id}  user ${username.padEnd(9)}  password ${fixedPassword ? '(the one in DEMO_PASSWORD)' : password}  (${role})`)
    }
    await seedDemoContacts(db, platform)
  } else {
    await syncVertical(db, platform.vertical)
    await syncTenant(db, platform.tenant)
  }

  // The role must exist and the connecting user must be able to act as it: on a
  // managed database the role can exist without the app's user being a member.
  const [role] = await db.query<{ ok: boolean }>("select case when exists (select 1 from pg_roles where rolname = 'crane_app') then pg_has_role(current_user, 'crane_app', 'MEMBER') else false end as ok")
  if (role?.ok) db.actingRole = 'crane_app'
  else console.warn('The connecting user cannot act as the crane_app role (it is missing, or not granted to that user), so the app acts as the connecting user. The row rules still hold each company apart only where that user does not own the tables. Fix it with: grant crane_app to <the connecting user>.')

  // The AI: Claude when AI=anthropic (the default outside the demo), the demo
  // advisor when AI=demo (the default in the demo), and none when AI=off.
  const choice = process.env.AI ?? (demo ? 'demo' : 'anthropic')
  const advisor = choice === 'anthropic' ? anthropicAdvisor() : choice === 'demo' ? demoAdvisor : noAdvisor
  console.log(`AI: ${advisor.name}. A company has it only with the "ai_advisor" feature on.`)

  // Reminders by email and text, for each company that has them on (see src/notify).
  const senders = sendersFromEnv(process.env, demo)
  let reminders: ReminderSchedule | undefined
  const app = createApp(platforms, db, {
    secureCookies: process.env.COOKIE_SECURE === '1',
    advisor,
    migrationsDir: resolve(process.env.MIGRATIONS_DIR ?? 'db/migrations'),
    afterChange: (tenantId) => reminders?.kick(tenantId),
    senders,
    demoPeople: demo ? demoPeople : undefined,
  })
  reminders = scheduleReminders({ db, platforms, senders, withDb: app.withDatabase, every_minutes: Number(process.env.REMINDER_MINUTES ?? 5), app_url: process.env.APP_URL })
  const remindedBy = platforms.filter((p) => p.tenant.reminders).map((p) => p.tenant.tenant_id)
  console.log(`Reminders: ${remindedBy.length ? `on for ${remindedBy.join(', ')}` : 'off (no company has a "reminders" block)'}. Email: ${senders.email.service}. Text: ${senders.text.service}.`)
  if (remindedBy.length) void reminders.runAll()
  const server = createServer((req, res) => void app(req, res))
  const port = Number(process.env.PORT ?? 3000)
  const host = process.env.HOST ?? '127.0.0.1'
  await new Promise<void>((ok) => server.listen(port, host, ok))
  console.log(`Crane Safety Ops is serving on http://${host}:${port}`)
  const stop = async () => {
    reminders?.stop()
    server.close()
    await db.close()
    process.exit(0)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  return server
}
