import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client.ts'
import { loadDesignationRecords } from '../src/db/designations.ts'
import { verifySeal } from '../src/db/held.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { createAccount } from '../src/web/accounts.ts'
import { DESIGNATE_ATTEST, END_ATTEST } from '../src/web/designation-pages.ts'
import { createApp } from '../src/web/server.ts'
import { platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The designations screen over HTTP: managers and inspectors see who holds
 * what and what it lets them do; a manager designates someone and ends a
 * designation; the rules refuse what may not be written, and nothing is
 * changed or removed.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z')
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const PASSWORD = 'correct horse battery'

let db: Db
let server: Server
let base: string

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, pilot, DAY)
  for (const [username, display_name, role, worker_number] of [
    ['manager', 'Sam Supervisor', 'manager', undefined],
    ['pat', 'Pat Inspector', 'inspector', undefined],
    ['lou', 'Lou Competent', 'inspector', undefined],
    ['casey', 'Casey Rigger', 'crew', 'E-208'],
  ] as const) {
    await createAccount(db, { tenant_id: pilot.tenant.tenant_id, username, display_name, role, worker_number, password: PASSWORD, created_by: 'test' })
  }
  db.actingRole = 'crane_app'
  server = createServer(createApp([pilot], db, { now: () => NOON }))
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, SLOW)
afterAll(async () => {
  server.close()
  await db.close()
})

const post = (path: string, fields: Record<string, string>, cookie: string) =>
  fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: new URLSearchParams(fields) })
const get = (path: string, cookie: string) => fetch(base + path, { redirect: 'manual', headers: { cookie } })
async function signIn(username: string): Promise<string> {
  const res = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ company: 'pilot_lift', username, password: PASSWORD }) })
  expect(res.status).toBe(303)
  return res.headers.get('set-cookie')!.split(';')[0]!
}
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
async function page(path: string, cookie: string, status = 200): Promise<{ html: string; csrf: string; text: string }> {
  const res = await get(path, cookie)
  expect(res.status).toBe(status)
  const html = await res.text()
  return { html, csrf: status === 200 ? csrfOf(html) : '', text: text(html) }
}
const section = (t: string, from: string, to: string) => t.slice(t.indexOf(from), t.indexOf(to, t.indexOf(from) + from.length))

describe('the designations screen', () => {
  it('shows each kind: who may hold it, what it lets the person do, and who holds it; ended ones are kept', async () => {
    const pat = await signIn('pat')
    const s = await page('/designations', pat)
    expect(s.html).toContain('href="/designations" aria-current="page"')
    const qualified = section(s.text, 'Qualified person: crane inspections A person who', 'Lift plan approver A qualified')
    expect(qualified).toContain('successfully demonstrated the ability to solve/resolve problems')
    expect(qualified).toContain('(29 CFR 1926.1401 (definition); annual inspection, 1926.1412(f))')
    expect(qualified).toContain('Take a tag off a crane, once the problem is fixed (29 CFR 1926.1417(f))')
    expect(qualified).toMatch(/Pat Inspector Crane Inspector From Nov 12, 2025 Crane inspector certification \(made-up number CI-0000\)/)
    expect(qualified).toMatch(/Ended \(1\) .*Chris Former Crane Inspector Jan 16, 2025 to Aug 19, 2026 .* Left the company\./)
    expect(qualified).not.toContain('Chris Former Crane Inspector No account')
    // Robin has no account: on the record, but the screen says the rules cannot find them in the app.
    expect(section(s.text, 'Records representative A person', 'Competent person: crane inspections One')).toContain('Robin Records Office Manager No account: cannot act in the app')
    // The demo company has named no fall protection trainer: the screen says what that stops, and nothing else.
    expect(s.text).toContain('Nobody is designated today to do this, so it cannot be done in this app until someone is: Give the training or evaluation a Fall protection training certification needs (fall protection training for this, given by a competent person): needs a Fall protection trainer Certificate signer')
    expect(section(s.text, 'Fall protection trainer A competent', 'Records representative A person')).toContain('Nobody holds this designation today.')
    // An inspector reads; only a manager writes.
    expect(s.html).not.toContain('action="/designations"')
    expect(s.html).not.toContain('/end"')
    expect(s.text).toContain('Managers make and end designations.')
    expect((await post('/designations', { csrf: s.csrf, kind: 'lift_plan_approver', person_name: 'Pat Inspector', designated_on: DAY, basis: 'x', attest: 'yes' }, pat)).status).toBe(403)
  })
  it('is not for the crew', async () => {
    const casey = await signIn('casey')
    expect((await get('/designations', casey)).status).toBe(403)
    expect(await (await get('/board', casey)).text().catch(() => '')).not.toContain('href="/designations"')
  })
  it('lets a manager designate an account holder, and refuses what may not be written, keeping the answers', async () => {
    const sam = await signIn('manager')
    const s = await page('/designations', sam)
    const lou = /<option value="([0-9a-f-]{36})">Lou Competent \(inspector\)<\/option>/.exec(s.html)![1]!
    const base = { csrf: s.csrf, kind: 'qualified_crane_inspector', account: lou, title: 'Lift Supervisor', designated_on: DAY, basis: 'Crane inspector certification (made up), 2026.', attest: 'yes' }

    const both = await post('/designations', { ...base, person_name: 'Someone Else' }, sam)
    expect(both.status).toBe(422)
    expect(text(await both.text())).toContain('Choose a person with an account, or type the name of someone without one, not both. Nothing was recorded.')

    const noBasis = await post('/designations', { ...base, basis: '  ' }, sam)
    expect(noBasis.status).toBe(422)
    const kept = await noBasis.text()
    expect(text(kept)).toContain('The basis is written: the training, certificate, experience or authority that makes the person fit for it. Nothing was recorded.')
    expect(kept).toContain(`<option value="${lou}" selected>`)
    expect(kept).toContain('value="Lift Supervisor"')

    const unticked = await post('/designations', { ...base, attest: '' }, sam)
    expect(text(await unticked.text())).toContain('A designation is recorded with the statement at the end ticked. Nothing was recorded.')

    const ok = await post('/designations', base, sam)
    expect(ok.status).toBe(303)
    expect(ok.headers.get('location')).toBe('/designations?done=designated#k-qualified_crane_inspector')
    const after = await page('/designations?done=designated', sam)
    expect(after.text).toContain('Designation recorded and sealed.')
    expect(section(after.text, 'Qualified person: crane inspections A person who', 'Lift plan approver A qualified')).toMatch(/Lou Competent Lift Supervisor From Dec 17, 2026 Crane inspector certification \(made up\), 2026\. Sam Supervisor/)

    const twice = await post('/designations', base, sam)
    expect(twice.status).toBe(422)
    expect(text(await twice.text())).toContain('Lou Competent is already designated qualified person: crane inspections from 2026-12-17; end that designation first. Nothing was recorded.')

    const [rec] = (await loadDesignationRecords(db, pilot.tenant.tenant_id)).filter((d) => d.person_name === 'Lou Competent' && d.kind === 'qualified_crane_inspector')
    expect(rec).toMatchObject({ user_id: lou, recorded_by: 'Sam Supervisor', designated_on: DAY, end: null })
  })
  it('shows a designation written after the day it took effect, with the gap', async () => {
    const sam = await signIn('manager')
    const s = await page('/designations', sam)
    expect((await post('/designations', { csrf: s.csrf, kind: 'fall_protection_trainer', account: '', person_name: 'Jordan Trainer', designated_on: '2026-12-01', basis: 'Competent person fall protection course (made up).', attest: 'yes' }, sam)).status).toBe(303)
    const after = await page('/designations', sam)
    expect(section(after.text, 'Fall protection trainer A competent', 'Records representative A person')).toMatch(/Jordan Trainer No account: cannot act in the app From Dec 1, 2026 .* Written 16 days after it took effect\./)
  })
  it('lets a manager end a designation from today, with a reason; a back-dated end is refused beside the designation', async () => {
    const sam = await signIn('manager')
    const s = await page('/designations', sam)
    const [chartChecker] = (await loadDesignationRecords(db, pilot.tenant.tenant_id)).filter((d) => d.kind === 'lift_plan_approver' && !d.end)
    expect(s.html).toContain(`action="/designations/${chartChecker!.id}/end"`)
    expect(s.html).toContain(END_ATTEST)
    expect(s.html).toContain(DESIGNATE_ATTEST)

    const back = await post(`/designations/${chartChecker!.id}/end`, { csrf: s.csrf, ended_on: '2026-12-10', reason: 'Stepped down.', attest: 'yes' }, sam)
    expect(back.status).toBe(422)
    const html = await back.text()
    expect(html).toMatch(/<details open><summary>End this designation<\/summary>\s*<form[^>]*>.*An end is recorded from today \(2026-12-17\) or a later day, not back-dated/s)
    expect(html).toContain('value="2026-12-10"')

    const ok = await post(`/designations/${chartChecker!.id}/end`, { csrf: s.csrf, ended_on: DAY, reason: 'Stepped down as lift plan approver on 17 December.', attest: 'yes' }, sam)
    expect(ok.status).toBe(303)
    expect(ok.headers.get('location')).toBe('/designations?done=ended#k-lift_plan_approver')
    const after = await page('/designations?done=ended', sam)
    expect(after.text).toContain('Designation ended. It and its end stay on record.')
    // Sam was the only lift plan approver: the screen says nobody holds it now, and what that stops.
    expect(after.text).toContain('Nobody is designated today to do this, so it cannot be done in this app until someone is: Approve critical lift plans: needs a Lift plan approver Certificate signer')
    // Pat and Lou still check load charts and verify actions, so neither is listed.
    expect(section(after.text, 'Nobody is designated today', 'Certificate signer A person')).not.toContain('Check an entered load chart')
    expect(section(after.text, 'Lift plan approver A qualified', 'Designate someone')).toMatch(/Nobody holds this designation today\. Ended \(1\) .*Sam Supervisor Safety Director Nov 12, 2025 to Dec 17, 2026 .* Stepped down as lift plan approver on 17 December\./)

    const again = await post(`/designations/${chartChecker!.id}/end`, { csrf: s.csrf, ended_on: DAY, reason: 'Again.', attest: 'yes' }, sam)
    expect(again.status).toBe(422)
    expect((await post('/designations/00000000-0000-4000-8000-000000000000/end', { csrf: s.csrf, ended_on: DAY, reason: 'x', attest: 'yes' }, sam)).status).toBe(404)
    expect((await verifySeal(db, { tenant_id: pilot.tenant.tenant_id })).problems).toEqual([])
  })
  it('refuses a form without the CSRF token', async () => {
    const sam = await signIn('manager')
    expect((await post('/designations', { kind: 'lift_plan_approver', person_name: 'X', designated_on: DAY, basis: 'x', attest: 'yes' }, sam)).status).toBe(403)
  })
})
