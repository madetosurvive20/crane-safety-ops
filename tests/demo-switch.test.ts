import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client.ts'
import { seedDemo, seedSecondCompany } from '../src/demo/seed.ts'
import { createAccount } from '../src/web/accounts.ts'
import type { DemoPerson } from '../src/web/pages.ts'
import { createApp } from '../src/web/server.ts'
import { platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The demo's switch between its made-up people: one sign-in, then each role in
 * turn. It is there only in the demo, only for the demo's own accounts, and
 * each person stays a separate account.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z')
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const other = boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))
const PASSWORD = 'correct horse battery'
const PEOPLE: DemoPerson[] = [
  { tenant_id: 'pilot_lift', username: 'manager', label: 'Sam Supervisor, manager' },
  { tenant_id: 'pilot_lift', username: 'casey', label: 'Casey Rigger, crew' },
  { tenant_id: 'example_contractor', username: 'manager', label: 'Kim Owner, manager, second company' },
]

let db: Db
const servers: Server[] = []
let demo: string
let real: string

async function serve(people?: DemoPerson[]): Promise<string> {
  const server = createServer(createApp([pilot, other], db, { now: () => NOON, demoPeople: people }))
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  servers.push(server)
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, pilot, DAY)
  await seedSecondCompany(db, other, DAY)
  for (const [p, username, display_name, role, worker_number] of [
    [pilot, 'manager', 'Sam Supervisor', 'manager', undefined],
    [pilot, 'casey', 'Casey Rigger', 'crew', 'E-208'],
    [pilot, 'office', 'Olive Office', 'manager', undefined],
    [other, 'manager', 'Kim Owner', 'manager', undefined],
  ] as const) {
    await createAccount(db, { tenant_id: p.tenant.tenant_id, username, display_name, role, worker_number, password: PASSWORD, created_by: 'test', same_person: true })
  }
  db.actingRole = 'crane_app'
  demo = await serve(PEOPLE)
  real = await serve()
}, SLOW)
afterAll(async () => {
  for (const s of servers) s.close()
  await db.close()
})

const post = (base: string, path: string, fields: Record<string, string>, cookie?: string) =>
  fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(fields) })
const get = (base: string, path: string, cookie?: string) => fetch(base + path, { redirect: 'manual', headers: cookie ? { cookie } : {} })
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!
async function signIn(base: string, company: string, username: string): Promise<string> {
  const res = await post(base, '/login', { company, username, password: PASSWORD })
  expect(res.status).toBe(303)
  return cookieOf(res)
}
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!

describe('the demo switch', () => {
  it('fills in the first demo sign-in on the login page, never the password', async () => {
    const html = await (await get(demo, '/login')).text()
    expect(html).toContain('value="pilot_lift"')
    expect(html).toContain('value="manager"')
    expect(html).toContain('the bar at the top switches')
    expect(html).not.toContain(PASSWORD)
  })

  it('shows every demo person on each page, with the one signed in marked', async () => {
    const cookie = await signIn(demo, 'pilot_lift', 'manager')
    const html = await (await get(demo, '/board', cookie)).text()
    expect(html).toContain('action="/demo/switch"')
    // Folded into one line until opened.
    expect(html).toMatch(/<details class="demo-bar"><summary>.*Seeing it as <strong>Sam Supervisor, manager<\/strong>/)
    expect(html).toMatch(/value="pilot_lift\/manager" aria-pressed="true" disabled>Sam Supervisor, manager/)
    expect(html).toContain('value="pilot_lift/casey">Casey Rigger, crew')
    expect(html).toContain('value="example_contractor/manager">Kim Owner, manager, second company')
  })

  it('switches to another person without a password, and ends the old session', async () => {
    const manager = await signIn(demo, 'pilot_lift', 'manager')
    const csrf = csrfOf(await (await get(demo, '/board', manager)).text())
    const res = await post(demo, '/demo/switch', { csrf, to: 'pilot_lift/casey' }, manager)
    expect(res.status).toBe(303)
    const casey = cookieOf(res)
    expect(casey).not.toBe(manager)
    const me = await get(demo, '/me', casey)
    expect(me.status).toBe(200)
    expect(await me.text()).toContain('Casey Rigger · crew')
    expect((await get(demo, '/board', casey)).status).toBe(403)
    expect((await get(demo, '/board', manager)).status).toBe(303)
  })

  it('reaches the second company as that company, and nothing of the first', async () => {
    const manager = await signIn(demo, 'pilot_lift', 'manager')
    const csrf = csrfOf(await (await get(demo, '/board', manager)).text())
    const kim = cookieOf(await post(demo, '/demo/switch', { csrf, to: 'example_contractor/manager' }, manager))
    const html = await (await get(demo, '/cranes', kim)).text()
    expect(html).toContain('Kim Owner · manager')
    expect(html).not.toContain('Pilot Lift')
  })

  it('refuses a form without the session token', async () => {
    const manager = await signIn(demo, 'pilot_lift', 'manager')
    expect((await post(demo, '/demo/switch', { to: 'pilot_lift/casey' }, manager)).status).toBe(403)
  })

  it('reaches no account outside the demo list, and gives a non-demo account no switch', async () => {
    const manager = await signIn(demo, 'pilot_lift', 'manager')
    const csrf = csrfOf(await (await get(demo, '/board', manager)).text())
    expect((await post(demo, '/demo/switch', { csrf, to: 'pilot_lift/office' }, manager)).status).toBe(404)
    expect((await post(demo, '/demo/switch', { csrf, to: 'nobody/manager' }, manager)).status).toBe(404)

    const office = await signIn(demo, 'pilot_lift', 'office')
    const page = await (await get(demo, '/board', office)).text()
    expect(page).not.toContain('/demo/switch')
    expect((await post(demo, '/demo/switch', { csrf: csrfOf(page), to: 'pilot_lift/manager' }, office)).status).toBe(404)
  })

  it('is not there at all outside the demo', async () => {
    const login = await (await get(real, '/login')).text()
    expect(login).not.toContain('value="pilot_lift"')
    expect(login).not.toContain('the bar at the top')
    const manager = await signIn(real, 'pilot_lift', 'manager')
    const page = await (await get(real, '/board', manager)).text()
    expect(page).not.toContain('/demo/switch')
    expect((await post(real, '/demo/switch', { csrf: csrfOf(page), to: 'pilot_lift/casey' }, manager)).status).toBe(404)
  })
})
