import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client.ts'
import { loadMobileRecords } from '../src/db/mobile.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { setupChecksFor } from '../src/equipment/mobile.ts'
import { createAccount } from '../src/web/accounts.ts'
import { createApp } from '../src/web/server.ts'
import { platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The mobile crane screens over HTTP: a crane's set-up and its devices on its
 * page; anyone signed in records a set-up, its end, and a device not working;
 * parts and repairs are for managers and inspectors, and a repair only for a
 * person designated to record repairs. A check not met is recorded, and stops
 * the crane on the board.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z')
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const PASSWORD = 'correct horse battery'
const checks = setupChecksFor(pilot.vertical.equipment_records!, 'telescopic_swing_cab')

let db: Db
let server: Server
let base: string

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, pilot, DAY)
  for (const [username, display_name, role, worker_number] of [
    ['manager', 'Sam Supervisor', 'manager', undefined],
    ['pat', 'Pat Inspector', 'inspector', undefined],
    ['morgan', 'Morgan Operator', 'crew', 'E-206'],
  ] as const) {
    await createAccount(db, { tenant_id: pilot.tenant.tenant_id, username, display_name, role, worker_number, password: PASSWORD, created_by: 'test', same_person: true })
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
  return { html, csrf: csrfOf(html), text: text(html) }
}

describe('a mobile crane on the web', () => {
  it("shows the crane's set-up at the site and its devices on its page; a tower crane has its own devices and no set-up section", async () => {
    const morgan = await signIn('morgan')
    const mc204 = await page('/cranes/MC-204', morgan)
    expect(mc204.text).toContain('Set-up at the site')
    expect(mc204.text).toMatch(/In place · Riverside Rooftop Unit Lift · set up Dec 17, 2026, 06:36 AM CST by Morgan Operator · On outriggers, fully extended/)
    expect(mc204.text).toContain('✓ Met Power lines within the work zone identified')
    expect(mc204.text).toMatch(/Ended · Oak Street Garage \(made up\)/)
    expect(mc204.text).toMatch(/Not working · Hoist drum rotation indicator .* Repair by Jan 11, 2027 \(25 days left\)\./)
    expect(mc204.html).not.toContain('/step"')
    const tc1 = await page('/cranes/TC-1', morgan)
    expect(tc1.text).not.toContain('Set-up at the site')
    expect(tc1.text).toContain('Safety devices and operational aids')
  })

  it('keeps a tower crane to the tower crane list: a safety device not working stops it on the board, an operational aid gives it its repair window', async () => {
    const morgan = await signIn('morgan')
    const form = await page('/cranes/TC-1/fault', morgan)
    expect(form.html).toContain('value="tc_emergency_stop"')
    expect(form.html).toContain('value="tc_load_moment_limit"')
    // A mobile crane's device is not on a tower crane.
    expect(form.html).not.toContain('value="outrigger_check_valves"')
    const wrong = await post('/cranes/TC-1/fault', { csrf: form.csrf, device: 'outrigger_check_valves', what: 'x', reported_by: 'Morgan Operator' }, morgan)
    expect(wrong.status).toBe(422)
    expect(text(await wrong.text())).toContain('Choose one of the devices on this crane.')
    const aid = await post('/cranes/TC-1/fault', { csrf: form.csrf, device: 'tc_wind_speed', what: 'Anemometer reads zero.', measures: 'Hand-held anemometer read at the top of the mast every hour.', reported_by: 'Morgan Operator' }, morgan)
    expect(aid.status).toBe(303)
    const sam = await signIn('manager')
    expect((await page('/board', sam)).text).toMatch(/TC-1: Wind speed indicator not working since Dec 17, 2026.* To be repaired by 2027-01-16, 30 days from now \(29 CFR 1926\.1435\(e\)\(6\)\(v\) \(Category II\)\)\./)
    const stop = await post('/cranes/TC-1/fault', { csrf: form.csrf, device: 'tc_emergency_stop', what: 'Emergency stop does not cut power.', reported_by: 'Morgan Operator' }, morgan)
    expect(stop.status).toBe(303)
    const board = await page('/board', sam)
    expect(board.text).toMatch(/TC-1 is assigned today .* and is not to be used\. Emergency stop switch at the operator's station not working since Dec 17, 2026, 12:00 PM CST \(found by Morgan Operator\): "Emergency stop does not cut power"\. A safety device that does not work is repaired before the crane is used \(29 CFR 1926\.1435\(d\)\(2\)\(ix\)\)\./)
  })

  it('takes a device not working from anyone, and keeps parts and repairs for managers and inspectors, and a repair for a designated person', async () => {
    const morgan = await signIn('morgan')
    const form = await page('/cranes/MC-310/fault', morgan)
    expect(form.html).toContain('<optgroup label="Safety devices: the crane is not used until repaired">')
    const refused = await post('/cranes/MC-310/fault', { csrf: form.csrf, device: 'load_indicator', what: 'Reads zero with a load on.', reported_by: 'Morgan Operator' }, morgan)
    expect(refused.status).toBe(422)
    expect(text(await refused.text())).toContain('temporary alternative measures are taken; say what they are')
    const ok = await post('/cranes/MC-310/fault', { csrf: form.csrf, device: 'horn', what: 'Horn does not sound.', reported_by: 'Morgan Operator' }, morgan)
    expect(ok.status).toBe(303)
    expect(ok.headers.get('location')).toBe('/cranes/MC-310?done=fault#devices')
    const horn = (await loadMobileRecords(db, pilot, { equipment_numbers: ['MC-310'] })).faults.find((f) => f.device === 'horn')!
    expect((await post(`/faults/${horn.id}/step`, { csrf: form.csrf, kind: 'repaired', happened_on: DAY, note: 'Fixed.' }, morgan)).status).toBe(403)

    const sam = await signIn('manager')
    const samView = await page('/cranes/MC-310', sam)
    expect(samView.text).toMatch(/Not working · Horn .* Safety device: the crane is not used until it is repaired/)
    expect(samView.html).not.toContain('value="repaired"')
    const samRepair = await post(`/faults/${horn.id}/step`, { csrf: samView.csrf, kind: 'repaired', happened_on: DAY, note: 'Fixed.' }, sam)
    expect(decodeURIComponent(samRepair.headers.get('location')!)).toMatch(/Sam Supervisor is not designated so on 2026-12-17/)

    const pat = await signIn('pat')
    const patView = await page('/cranes/MC-310', pat)
    expect(patView.html).toContain('value="repaired"')
    const repaired = await post(`/faults/${horn.id}/step`, { csrf: patView.csrf, kind: 'repaired', happened_on: DAY, note: 'New horn fitted and sounded from the cab.' }, pat)
    expect(repaired.headers.get('location')).toBe('/cranes/MC-310?done=repaired#devices')
    expect((await page('/cranes/MC-310', pat)).text).toMatch(/Repaired · Horn .* Repaired Dec 17, 2026 · Pat Inspector, Crane Inspector: New horn fitted/)
    expect((await get(`/faults/${horn.id}`, pat)).headers.get('location')).toBe(`/cranes/MC-310#fault-${horn.id}`)
  })

  it('ends a set-up, and records a new one with each check answered; a check not met stops the crane on the board', async () => {
    const morgan = await signIn('morgan')
    const before = await page('/cranes/MC-204/setup', morgan)
    expect(before.text).toContain('MC-204 is on record as set up at Riverside Rooftop Unit Lift since Dec 17, 2026, 06:36 AM CST')
    const riverside = (await loadMobileRecords(db, pilot, { equipment_numbers: ['MC-204'] })).setups.find((s) => !s.ended)!
    expect((await post(`/setups/${riverside.id}/end`, { csrf: before.csrf, ended_by: 'Morgan Operator', note: 'Moved to the other side of the building.' }, morgan)).headers.get('location')).toBe('/cranes/MC-204?done=setup_ended#setup')

    const form = await page('/cranes/MC-204/setup', morgan)
    expect(form.html).toContain('name="site" required value="Riverside Rooftop Unit Lift"')
    const answers: Record<string, string> = { csrf: form.csrf, site: 'Riverside Rooftop Unit Lift', time: '11:30', set_up_by: 'Morgan Operator', support: 'outriggers_full', mats: 'Four composite mats', attest: 'yes' }
    for (const c of checks) answers[`c_${c.id}`] = 'met'
    const bad = await post('/cranes/MC-204/setup', { ...answers, time: '25:00' }, morgan)
    expect(bad.status).toBe(422)
    expect(text(await bad.text())).toContain('"25:00" is not a time written HH:MM. Nothing was recorded.')
    const noNote = await post('/cranes/MC-204/setup', { ...answers, c_swing_radius: 'not_met' }, morgan)
    expect(noNote.status).toBe(422)
    const refusal = await noNote.text()
    expect(text(refusal)).toContain('"Swing radius of the counterweight barricaded or marked" is not met, so the set-up says why. Nothing was recorded.')
    expect(refusal).toContain('name="c_swing_radius" value="not_met" checked')

    const done = await post('/cranes/MC-204/setup', { ...answers, c_swing_radius: 'not_met', n_swing_radius: 'Barricade tape not up on the alley side yet.' }, morgan)
    expect(done.headers.get('location')).toBe('/cranes/MC-204?done=setup#setup')
    const sam = await signIn('manager')
    const board = await page('/board', sam)
    expect(board.text).toMatch(/MC-204 is assigned today .* Set up at Riverside Rooftop Unit Lift Dec 17, 2026, 11:30 AM CST by Morgan Operator with a check not met: Swing radius of the counterweight barricaded or marked \(Barricade tape not up on the alley side yet\.\)/)
  })
})
