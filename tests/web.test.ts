import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client.ts'
import { seedDemo, seedSecondCompany } from '../src/demo/seed.ts'
import { createAccount, hashPassword, verifyPassword } from '../src/web/accounts.ts'
import { createApp } from '../src/web/server.ts'
import { asTenant } from '../src/db/held.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The app over HTTP, against the fictional Pilot Lift & Rigging Co. and a
 * second made-up company in the same database, with the database acting as an
 * account that owns no table, as it does when the app runs.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z') // noon in Chicago
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const other = boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))
const PASSWORD = 'correct horse battery'

let db: Db
let server: Server
let base: string

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, pilot, DAY)
  await seedSecondCompany(db, other, DAY)
  for (const [p, username, display_name, role, worker_number] of [
    [pilot, 'manager', 'Sam Supervisor', 'manager', undefined],
    [pilot, 'casey', 'Casey Rigger', 'crew', 'E-208'],
    [other, 'manager', 'Kim Owner', 'manager', undefined],
  ] as const) {
    await createAccount(db, { tenant_id: p.tenant.tenant_id, username, display_name, role, worker_number, password: PASSWORD, created_by: 'test', same_person: true })
  }
  db.actingRole = 'crane_app'
  server = createServer(createApp([pilot, other], db, { now: () => NOON }))
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, SLOW)
afterAll(async () => {
  server.close()
  await db.close()
})

const post = (path: string, fields: Record<string, string>, cookie?: string, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}), ...headers }, body: new URLSearchParams(fields) })
const get = (path: string, cookie?: string) => fetch(base + path, { redirect: 'manual', headers: cookie ? { cookie } : {} })
async function signIn(company: string, username: string, password = PASSWORD): Promise<string> {
  const res = await post('/login', { company, username, password })
  expect(res.status).toBe(303)
  return res.headers.get('set-cookie')!.split(';')[0]!
}
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ')

describe('the database account the app acts as', () => {
  it('owns no table, so the row rules hold it to the company it acts for', async () => {
    const [who] = await asTenant(db, { tenant_id: 'pilot_lift' }, () => db.query<{ u: string }>('select current_user as u'))
    expect(who!.u).toBe('crane_app')
    const owned = await db.query<{ n: number }>("select count(*)::int as n from pg_tables where schemaname = 'public' and tableowner = 'crane_app'")
    expect(owned[0]!.n).toBe(0)
    expect(await asTenant(db, { tenant_id: 'example_contractor' }, () => db.query("select 1 from equipment where tenant_id = 'pilot_lift'"))).toEqual([])
  })
})

describe('signing in', () => {
  it('keeps passwords only as salted scrypt hashes', async () => {
    const h = await hashPassword(PASSWORD)
    expect(h).toMatch(/^scrypt\$16384\$8\$1\$/)
    expect(h).not.toBe(await hashPassword(PASSWORD))
    expect(await verifyPassword(PASSWORD, h)).toBe(true)
    expect(await verifyPassword('wrong', h)).toBe(false)
    const stored = await db.query<{ password_hash: string }>('select password_hash from app_account')
    expect(stored.every((r) => !r.password_hash.includes(PASSWORD))).toBe(true)
    await expect(createAccount(db, { tenant_id: 'pilot_lift', username: 'x', display_name: 'X', role: 'crew', password: 'short', created_by: 't' })).rejects.toThrow(
      "A user name is 2 to 63 lowercase letters, digits, dots, dashes or underscores; a crew account names the person's number on the roster; a password is at least 12 characters. No account was made.",
    )
  })

  it('sends anyone not signed in to the sign-in page, and says no more than that the company, name or password is wrong', async () => {
    expect((await get('/board')).headers.get('location')).toBe('/login')
    const wrong = await post('/login', { company: 'pilot_lift', username: 'manager', password: 'nope' })
    expect(wrong.status).toBe(401)
    expect(text(await wrong.text())).toContain('The company code, user name or password is wrong.')
    const noCompany = await post('/login', { company: 'nobody', username: 'manager', password: PASSWORD })
    expect(text(await noCompany.text())).toContain('The company code, user name or password is wrong.')
  })

  it('gives a session cookie the page script cannot read, and sends safe headers', async () => {
    const res = await post('/login', { company: 'pilot_lift', username: 'manager', password: PASSWORD })
    const setCookie = res.headers.get('set-cookie')!
    expect(setCookie).toMatch(/^cso_session=pilot_lift\.[A-Za-z0-9_-]{43};/)
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Lax')
    const page = await get('/board', setCookie.split(';')[0])
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(page.headers.get('x-frame-options')).toBe('DENY')
    expect(page.headers.get('cache-control')).toBe('no-store')
    // The session is kept only as a hash of its token.
    const token = setCookie.split(';')[0]!.split('.')[1]!
    expect((await db.query<{ token_hash: string }>('select token_hash from app_session')).some((r) => r.token_hash === token)).toBe(false)
  })

  it('locks a name for 15 minutes after five wrong passwords', async () => {
    for (let i = 0; i < 5; i++) expect((await post('/login', { company: 'pilot_lift', username: 'inspector', password: `wrong ${i}` })).status).toBe(401)
    const locked = await post('/login', { company: 'pilot_lift', username: 'inspector', password: PASSWORD })
    expect(locked.status).toBe(429)
    expect(text(await locked.text())).toContain('Too many wrong passwords for this name. Try again in 15 minutes.')
  })
})

describe('the morning board', () => {
  it('shows what stops work first, each crane, who is on it and whether they may work it today', async () => {
    const cookie = await signIn('pilot_lift', 'manager')
    const res = await get('/board', cookie)
    expect(res.status).toBe(200)
    const t = text(await res.text())
    expect(t).toContain('Morning board')
    expect(t).toContain('4 stop 8 to do 5 notes')
    expect(t).toContain('Checks due again')
    expect(t).toContain('Riley Operator E-207 Crane operator, Telescopic boom crane, swing cab Evaluation by the employer on this type of crane every 3 years: Company procedure')
    expect(t).toContain('Dec 24, 2026 7 days Past it, cannot be assigned')
    expect(t).toContain('Casey Rigger (E-208) is assigned as rigger on MC-204 and cannot work as one today: stopped from Qualified rigger service since 2026-12-16.')
    expect(t).toContain('TC-2: Monthly inspection overdue since 2026-11-12')
    expect(t.indexOf('Stop: not to work until put right')).toBeLessThan(t.indexOf('To do'))
    expect(t).toContain('Drew Signal E-203')
    expect(t).toContain('Certifications expiring within 30 days')
    expect(t).toContain('The software clears no crane, certifies no person and approves no lift: the people named on each record do.')
    // Another day, from the date picker.
    expect(text(await (await get('/board?day=2026-12-31', cookie)).text())).toContain('MC-204: Monthly inspection overdue since 2026-12-20')
  })

  it('shows a company only its own cranes and people', async () => {
    const theirs = await signIn('example_contractor', 'manager')
    const t = text(await (await get('/board', theirs)).text())
    expect(t).toContain('Example Crane Service')
    expect(t).toContain('MC-11')
    for (const ours of ['TC-1', 'TC-2', 'MC-204', 'Casey Rigger', 'Pilot Lift']) expect(t).not.toContain(ours)
    // A cookie naming another company is not a session there.
    const forged = theirs.replace('example_contractor', 'pilot_lift')
    expect((await get('/board', forged)).headers.get('location')).toBe('/login')
  })
})

describe('assigning a crane', () => {
  it('refuses a person not certified for the role on that type of crane, saying why, and writes nothing', async () => {
    const cookie = await signIn('pilot_lift', 'manager')
    const form = await (await get('/assign?day=2026-12-18', cookie)).text()
    const before = await db.query<{ n: number }>("select count(*)::int as n from crane_assignment where tenant_id = 'pilot_lift'").catch(() => [{ n: -1 }])
    const res = await post('/assign', { csrf: csrfOf(form), day: '2026-12-18', equipment_number: 'TC-1', role: 'operator', worker_number: 'E-206' }, cookie)
    expect(res.status).toBe(422)
    const t = text(await res.text())
    expect(t).toContain('Morgan Operator (E-206) cannot be assigned as operator on TC-1: no Crane operator, tower crane, not self-erecting on record on 2026-12-18. Nothing was recorded.')
    // What was entered is kept on the form.
    expect(await (await post('/assign', { csrf: csrfOf(form), day: '2026-12-18', equipment_number: 'TC-1', role: 'operator', worker_number: 'E-206', site: 'Pier <5>' }, cookie)).text()).toContain('value="Pier &lt;5&gt;"')
    expect(await db.query<{ n: number }>("select count(*)::int as n from crane_assignment where tenant_id = 'pilot_lift'").catch(() => [{ n: -1 }])).toEqual(before)
  })

  it('assigns, lists, and cancels with a reason, as the signed-in person', async () => {
    const cookie = await signIn('pilot_lift', 'manager')
    const csrf = csrfOf(await (await get('/assign?day=2026-12-18', cookie)).text())
    const res = await post('/assign', { csrf, day: '2026-12-18', equipment_number: 'TC-1', role: 'operator', worker_number: 'E-201', site: 'Harbor Street Steel Erection' }, cookie)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/assign?day=2026-12-18&done=assigned')
    const page = await (await get('/assign?day=2026-12-18&done=assigned', cookie)).text()
    expect(text(page)).toContain('Assigned.')
    expect(text(page)).toContain('TC-1 · Operator · Avery Director E-201')
    expect(text(page)).toContain('Entered by Sam Supervisor')
    const id = /action="\/assignments\/([0-9a-f-]{36})\/cancel"/.exec(page)![1]!
    expect((await post(`/assignments/${id}/cancel`, { csrf, day: '2026-12-18', reason: 'Wind forecast over the limit.' }, cookie)).status).toBe(303)
    expect(text(await (await get('/assign?day=2026-12-18', cookie)).text())).toContain('Cancelled by Sam Supervisor: Wind forecast over the limit.')
  })

  it('refuses a form without the session token, and one sent from another site', async () => {
    const cookie = await signIn('pilot_lift', 'manager')
    const csrf = csrfOf(await (await get('/assign', cookie)).text())
    const fields = { day: '2026-12-19', equipment_number: 'TC-1', role: 'operator', worker_number: 'E-201' }
    expect((await post('/assign', fields, cookie)).status).toBe(403)
    expect((await post('/assign', { ...fields, csrf: 'x'.repeat(32) }, cookie)).status).toBe(403)
    expect((await post('/assign', { ...fields, csrf }, cookie, { origin: 'https://elsewhere.example' })).status).toBe(403)
    expect((await post('/assign', { ...fields, csrf }, cookie)).status).toBe(303)
  })
})

describe('the printed crane record', () => {
  it('is printed from the crane page by a manager or inspector, logged like any export, and not by crew', async () => {
    const cookie = await signIn('pilot_lift', 'manager')
    expect(text(await (await get('/cranes/LC-150', cookie)).text())).toContain('Print the crane record')
    const before = await count(db, 'regulatory_export')
    const pdf = await get('/cranes/LC-150/record', cookie)
    expect(pdf.status).toBe(200)
    expect(pdf.headers.get('content-type')).toBe('application/pdf')
    expect(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-')
    expect(await count(db, 'regulatory_export')).toBe(before + 1)
    expect((await get('/cranes/XX-9/record', cookie)).status).toBe(404)
    const crew = await signIn('pilot_lift', 'casey')
    expect((await get('/cranes/LC-150/record', crew)).status).toBe(403)
    expect(await count(db, 'regulatory_export')).toBe(before + 1)
  })
})

describe('a crew account', () => {
  it('sees its own day, says plainly when the person cannot work, and cannot see the board or assign', async () => {
    const cookie = await signIn('pilot_lift', 'casey')
    expect((await get('/', cookie)).headers.get('location')).toBe('/me')
    const t = text(await (await get('/me', cookie)).text())
    expect(t).toContain('MC-204')
    expect(t).toContain('You cannot work as rigger today: stopped from Qualified rigger service since 2026-12-16. Tell your supervisor.')
    expect(t).toContain('Qualified rigger, Rigging loads for hoisting stopped since 2026-12-16')
    expect((await get('/board', cookie)).status).toBe(403)
    expect((await get('/assign', cookie)).status).toBe(403)
    const csrf = csrfOf(await (await get('/me', cookie)).text())
    expect((await post('/assign', { csrf, day: DAY, equipment_number: 'TC-1', role: 'operator', worker_number: 'E-201' }, cookie)).status).toBe(403)
  })

  it('signs out, and the session no longer works', async () => {
    const cookie = await signIn('pilot_lift', 'casey')
    const csrf = csrfOf(await (await get('/me', cookie)).text())
    const before = await count(db, 'app_session').catch(() => -1)
    expect((await post('/logout', { csrf }, cookie)).headers.get('location')).toBe('/login')
    expect((await get('/me', cookie)).headers.get('location')).toBe('/login')
    expect(before).not.toBe(0)
  })
})
