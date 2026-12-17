import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ADAPTERS } from '../src/compliance/registry.ts'
import { loadBoard } from '../src/db/assignments.ts'
import type { Db } from '../src/db/client.ts'
import { exportHeld } from '../src/db/exports.ts'
import * as held from '../src/db/held.ts'
import { type FitmentDraft, loadMobileRecords, recordFitment } from '../src/db/mobile.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { type DeviceFitment, devicesFor, devicesOnCrane, fitmentOn, madeProblem, mayBeMadeAfter, questionsFor } from '../src/equipment/mobile.ts'
import { createAccount } from '../src/web/accounts.ts'
import { createApp } from '../src/web/server.ts'
import { platformDb } from './db-support.ts'
import { pdfLines } from './export-support.ts'
import { boot } from './support.ts'

/**
 * Which safety devices and operational aids each crane has, and when it was
 * made, on the fictional Pilot Lift & Rigging Co. A person designated to
 * record repairs surveys each crane. The rules then say which devices the
 * crane must have: one it must have and does not stops it; one the rules do
 * not require on a crane of its age or build is a note, with what the rule
 * says instead. A crane with no survey is a to-do: the records cannot show it
 * has what the rules require.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z')
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const cfg = p.vertical.equipment_records!
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)
const survey = (made: string | null, yes: string[], notFitted: string[] = [], type = 'telescopic_swing_cab'): DeviceFitment => {
  const answers = questionsFor(cfg, type).map((q) => ({ id: q.id, yes: yes.includes(q.id) }))
  const base: DeviceFitment = { id: '', equipment_number: 'X', surveyed_on: DAY, surveyed_by: 'Pat Inspector', made, answers, devices: [], note: null, recorded_at: '', recorded_by: '' }
  const devices = devicesOnCrane(cfg, type, base)
    .filter((d) => d.on_crane)
    .map((d) => ({ id: d.device.id, fitted: !notFitted.includes(d.device.id) }))
  return { ...base, devices }
}
const draft = (equipment_number: string, f: DeviceFitment, more: Partial<FitmentDraft> = {}): FitmentDraft => ({
  equipment_number,
  surveyed_on: DAY,
  surveyed_by: 'Pat Inspector',
  made: f.made,
  answers: f.answers,
  devices: f.devices,
  attested: true,
  today: DAY,
  recorded_by: 'Pat Inspector',
  ...more,
})
const required = (f: DeviceFitment, type: string, id: string) => devicesOnCrane(cfg, type, f).find((d) => d.device.id === id)!

describe('reading when a crane was made', () => {
  it('reads a year, a month or a day cautiously: a crane made in 2011 may have been made after November 8, 2011, and one of unknown age is held to the newest rules', () => {
    expect(mayBeMadeAfter('2011', '2011-11-08')).toBe(true)
    expect(mayBeMadeAfter('2011-10', '2011-11-08')).toBe(false)
    expect(mayBeMadeAfter('2011-11', '2011-11-08')).toBe(true)
    expect(mayBeMadeAfter('2011-11-08', '2011-11-08')).toBe(false)
    expect(mayBeMadeAfter('2011-11-09', '2011-11-08')).toBe(true)
    expect(mayBeMadeAfter('1991', '1992-02-28')).toBe(false)
    expect(mayBeMadeAfter(null, '2011-11-08')).toBe(true)
  })
  it('refuses what is not a year, a month or a day, a date that does not exist, and a crane made after it was surveyed', () => {
    expect(madeProblem('2014-06-30', DAY)).toBeNull()
    expect(madeProblem(null, DAY)).toBeNull()
    expect(madeProblem('soon', DAY)).toBe('when it was made is a year (2014), a month (2014-06) or a day (2014-06-30)')
    expect(madeProblem('2014-02-30', DAY)).toBe('2014-02-30 is not a real date')
    expect(madeProblem('2014-13', DAY)).toBe('2014-13 is not a real date')
    expect(madeProblem('2027', DAY)).toBe('a crane is made before it is surveyed')
  })
})

describe('which devices the rules require on a crane', () => {
  it('requires an anti two-block device on a telescopic crane made after February 28, 1992, and not on one made before (1926.1416(d)(3))', () => {
    expect(required(survey('1995', []), 'telescopic_swing_cab', 'anti_two_block').required).toBe(true)
    expect(required(survey('1990', []), 'telescopic_swing_cab', 'anti_two_block').required).toBe(false)
  })
  it('excepts a lattice boom crane used only for the work the rule names, and an articulating crane without a load hoist', () => {
    const lattice = (yes: string[]) => required(survey('2015', yes, [], 'lattice_boom_crawler'), 'lattice_boom_crawler', 'anti_two_block').required
    expect(lattice([])).toBe(true)
    expect(lattice(['excepted_work'])).toBe(false)
    const articulating = (yes: string[]) => required(survey('2015', yes, [], 'articulating_boom'), 'articulating_boom', 'anti_two_block').required
    expect(articulating(['load_hoist'])).toBe(true)
    expect(articulating([])).toBe(false)
  })
  it('puts a device on a crane only where it is built with it: no drum rotation indicator where the operator can see the drum, no jib stops where no jib can be fitted', () => {
    expect(required(survey('2016', []), 'telescopic_swing_cab', 'drum_rotation').on_crane).toBe(false)
    expect(required(survey('2016', ['drum_hidden']), 'telescopic_swing_cab', 'drum_rotation')).toMatchObject({ on_crane: true, required: true })
    expect(required(survey('2010', ['drum_hidden']), 'telescopic_swing_cab', 'drum_rotation')).toMatchObject({ on_crane: true, required: false })
    expect(required(survey('2015', [], [], 'lattice_boom_crawler'), 'lattice_boom_crawler', 'jib_stops').on_crane).toBe(false)
  })
  it('requires a load indicator on a crane made after March 29, 2003 only with a rated capacity over 6,000 pounds (1926.1416(e)(4))', () => {
    expect(required(survey('2010', ['over_6000']), 'telescopic_swing_cab', 'load_indicator').required).toBe(true)
    expect(required(survey('2010', []), 'telescopic_swing_cab', 'load_indicator').required).toBe(false)
    expect(required(survey('2001', ['over_6000']), 'telescopic_swing_cab', 'load_indicator').required).toBe(false)
  })
  it('on a tower crane: a boom angle indicator on a luffing boom whatever its age, a hook radius indicator on a hammerhead only if made after November 8, 2011 (1926.1435(e)(6)(i))', () => {
    const tower = (made: string, yes: string[]) => required(survey(made, yes, [], 'tower_crane'), 'tower_crane', 'tc_angle_radius').required
    expect(tower('2005', ['luffing_boom'])).toBe(true)
    expect(tower('2005', ['trolley'])).toBe(false)
    expect(tower('2014', ['trolley'])).toBe(true)
    // Trolley devices only on a crane with a trolley; luffing devices only on a luffing boom.
    const trolleyless = survey('2014', ['luffing_boom'], [], 'tower_crane')
    expect(required(trolleyless, 'tower_crane', 'tc_trolley_brake').on_crane).toBe(false)
    expect(required(trolleyless, 'tower_crane', 'tc_boom_stops').on_crane).toBe(true)
  })
})

let db: Db
let server: Server
let base: string
const PASSWORD = 'correct horse battery'

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, p, DAY)
  for (const [username, display_name, role, worker_number] of [
    ['manager', 'Sam Supervisor', 'manager', undefined],
    ['pat', 'Pat Inspector', 'inspector', undefined],
    ['morgan', 'Morgan Operator', 'crew', 'E-206'],
  ] as const) {
    await createAccount(db, { tenant_id: p.tenant.tenant_id, username, display_name, role, worker_number, password: PASSWORD, created_by: 'test', same_person: true })
  }
  server = createServer(createApp([p], db, { now: () => NOON }))
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, SLOW)
afterAll(async () => {
  server.close()
  await db.close()
})

const lines = async (number: string) => (await loadBoard(db, p, DAY)).items.filter((i) => i.equipment_number === number).map((i) => `${i.level}: ${i.text}`)

describe('a survey of the devices on a crane', () => {
  it('reads the demo surveys: each crane surveyed a month ago with each device fitted, so the board says nothing of them', async () => {
    const mobile = await loadMobileRecords(db, p)
    for (const n of ['LC-150', 'MC-204', 'MC-310', 'TC-1', 'TC-2']) expect(fitmentOn(mobile, n, DAY)).toMatchObject({ surveyed_on: '2026-11-17', surveyed_by: 'Pat Inspector' })
    expect((await loadBoard(db, p, DAY)).items.some((i) => /survey|not on record, so the records/i.test(i.text))).toBe(false)
  })

  it('refuses a survey by a person not designated to make it, one that leaves a question or a device unanswered, and one that is not attested; nothing is written', async () => {
    const ok = survey('2019-09', ['hydraulic_jacks', 'outriggers', 'over_6000'])
    expect(await refused(recordFitment(db, p, draft('MC-310', ok, { surveyed_by: 'Sam Supervisor' })))).toBe(
      'A survey of the devices is made by a person designated, on the day, as one of: qualified crane inspector or competent crane inspector, and Sam Supervisor is not designated so on 2026-12-17. Nothing was recorded.',
    )
    expect(await refused(recordFitment(db, p, draft('MC-310', { ...ok, answers: ok.answers.filter((a) => a.id !== 'foot_pedal_brakes') })))).toBe('"Does it have foot pedal brakes?" is answered yes or no. Nothing was recorded.')
    expect(await refused(recordFitment(db, p, draft('MC-310', { ...ok, devices: ok.devices.filter((d) => d.id !== 'horn') })))).toBe('Horn is answered fitted or not fitted. Nothing was recorded.')
    expect(await refused(recordFitment(db, p, draft('MC-310', ok, { made: '2030' })))).toBe('A crane is made before it is surveyed. Nothing was recorded.')
    expect(await refused(recordFitment(db, p, draft('TC-1', ok)))).toMatch(/^"Is it a luffing boom tower crane\?" is answered yes or no; .*"foot_pedal_brakes" is not one of the questions for this crane; .*"horn" is not one of the devices of this crane's type/)
    expect(await refused(recordFitment(db, p, draft('MC-310', ok, { attested: false })))).toMatch(/^A survey is recorded with the statement ticked/)
    expect((await loadMobileRecords(db, p)).fitments!.filter((f) => f.surveyed_on === DAY)).toEqual([])
  })

  it('stops a crane without a device the rules require on it, and says so on the board, the crane and the print', async () => {
    await recordFitment(db, p, draft('MC-310', survey('2019-09', ['hydraulic_jacks', 'outriggers', 'over_6000'], ['anti_two_block']), { note: 'Anti two-block switch removed by the previous owner (made up).' }))
    expect(await lines('MC-310')).toContain(
      'stop: MC-310 is assigned today (operator Riley Operator) and is not to be used. Anti two-block device is required on this crane and is recorded as not fitted (survey of 2026-12-17 by Pat Inspector; made 2019-09). It is not used until it is fitted (29 CFR 1926.1416(d)(3) (Category I)).',
    )
    const { result } = await exportHeld(db, p, ADAPTERS, { format_id: 'equipment_file', exported_by: 'Sam Supervisor', options: { equipment_numbers: ['MC-310'] } }, { now: () => NOON })
    const text = pdfLines(result.files[0]!.content as Uint8Array).join(' ')
    expect(text).toMatch(/Surveyed Dec 17, 2026 by Pat Inspector · made 2019-09/)
    expect(text).toContain('Not fitted: Anti two-block device (required).')
    expect(text).toContain('1 earlier survey on record.')
  })

  it("holds a crane of unknown age to the rules for the newest cranes, and says why", async () => {
    await recordFitment(db, p, draft('MC-204', survey(null, ['hydraulic_jacks', 'outriggers', 'drum_hidden', 'over_6000'], ['outrigger_position'])))
    const mc204 = await lines('MC-204')
    expect(mc204.find((l) => l.includes('Outrigger or stabilizer position sensor'))).toMatch(
      /^stop: MC-204 is assigned today .* Outrigger or stabilizer position sensor \(made after Nov 8, 2011\) is required on this crane and is recorded as not fitted \(survey of 2026-12-17 by Pat Inspector; when it was made not on record\)\. It is not used until it is fitted \(29 CFR 1926\.1416\(e\)\(5\)\(i\) \(Category II\)\)\. When it was made is not on record, so it is read as made after the date the rule names\.$/,
    )
  })

  it('notes a device the rules do not require on an older crane, with what the rule says instead', async () => {
    await recordFitment(db, p, draft('LC-150', survey('1965', ['foot_pedal_brakes', 'jib', 'over_6000'], ['boom_hoist_limit', 'anti_two_block', 'load_indicator'], 'lattice_boom_crawler')))
    const lc150 = await lines('LC-150')
    expect(lc150).toContain(
      'note: LC-150: Boom hoist limiting device: not fitted, and not required on it (made 1965). Not required on equipment made on or before December 16, 1969; without it, at least one of the measures in 1926.1416(d)(1)(i)(A) through (C) is used (1926.1416(d)(1)(ii)).',
    )
    expect(lc150.filter((l) => l.startsWith('stop') && /not fitted/.test(l))).toEqual([])
  })

  it('flags a fault on a device the survey says the crane does not have: one of the two records is wrong', async () => {
    // A survey of MC-204 that says the operator can see the drum, while its drum rotation indicator is on record as not working.
    await recordFitment(db, p, draft('MC-204', survey('2016-04', ['hydraulic_jacks', 'outriggers', 'over_6000'])))
    expect((await lines('MC-204')).find((l) => l.includes('Hoist drum rotation indicator'))).toMatch(/The survey of 2026-12-17 records the crane without this device; one of the two records is wrong, and the crane is surveyed again\.$/)
  })

  it('is written once and sealed', async () => {
    await expect(held.asTenant(db, { tenant_id: p.tenant.tenant_id }, () => db.query("update device_fitment set made = '1990'"))).rejects.toThrow()
    await expect(held.asTenant(db, { tenant_id: p.tenant.tenant_id }, () => db.query('delete from device_fitment'))).rejects.toThrow()
    expect((await held.verifySeal(db, { tenant_id: p.tenant.tenant_id })).problems).toEqual([])
  })
})

const post = (path: string, fields: Record<string, string>, cookie: string) =>
  fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: new URLSearchParams(fields) })
const get = (path: string, cookie: string) => fetch(base + path, { redirect: 'manual', headers: { cookie } })
async function signIn(username: string): Promise<string> {
  const res = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ company: 'pilot_lift', username, password: PASSWORD }) })
  expect(res.status).toBe(303)
  return res.headers.get('set-cookie')!.split(';')[0]!
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
async function page(path: string, cookie: string, status = 200) {
  const res = await get(path, cookie)
  expect(res.status).toBe(status)
  const html = await res.text()
  return { html, csrf: /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '', text: text(html) }
}

describe('the survey on the web', () => {
  it("shows the survey on the crane's page, keeps the survey form to managers and inspectors, and warns one not designated that it will be refused", async () => {
    const morgan = await signIn('morgan')
    const tc2 = await page('/cranes/TC-2', morgan)
    expect(tc2.text).toMatch(/Surveyed Nov 17, 2026 by Pat Inspector · made 2014 · \d+ devices on the crane/)
    expect(tc2.html).not.toContain('/cranes/TC-2/devices"')
    expect((await get('/cranes/TC-2/devices', morgan)).status).toBe(403)
    const sam = await signIn('manager')
    expect((await page('/cranes/TC-2/devices', sam)).text).toContain('Sam Supervisor is not designated so today, and the survey will be refused.')
  })

  it('records a survey made today by the designated person signed in, and stops the crane on the board for a required device not fitted', async () => {
    const pat = await signIn('pat')
    const form = await page('/cranes/TC-2/devices', pat)
    // Filled from the survey in force.
    expect(form.html).toMatch(/name="q_trolley" value="yes" checked/)
    expect(form.html).toMatch(/name="made" value="2014"/)
    const fields: Record<string, string> = { csrf: form.csrf, made: '2014', attest: 'yes' }
    for (const q of questionsFor(cfg, 'tower_crane')) fields[`q_${q.id}`] = ['trolley', 'hydraulic_system', 'hydraulic_cylinders'].includes(q.id) ? 'yes' : 'no'
    const unanswered = await post('/cranes/TC-2/devices', fields, pat)
    expect(unanswered.status).toBe(422)
    expect(text(await unanswered.text())).toContain('Hoist brake, setting itself on loss of power or pressure is answered fitted or not fitted')
    for (const d of devicesFor(cfg, 'tower_crane')) fields[`d_${d.id}`] = d.id === 'tc_load_indicator' ? 'not_fitted' : 'fitted'
    const ok = await post('/cranes/TC-2/devices', fields, pat)
    expect(ok.headers.get('location')).toBe('/cranes/TC-2?done=surveyed#devices')
    const kept = fitmentOn(await loadMobileRecords(db, p, { equipment_numbers: ['TC-2'] }), 'TC-2', DAY)!
    expect(kept).toMatchObject({ surveyed_by: 'Pat Inspector', recorded_by: 'Pat Inspector', made: '2014' })
    // Only the devices the crane is built with are kept: no luffing boom, no rails.
    expect(kept.devices.some((d) => d.id === 'tc_boom_stops' || d.id === 'tc_rail_clamps')).toBe(false)
    expect(await lines('TC-2')).toContain(
      'stop: TC-2: Load indicating device (made after Nov 8, 2011) is required on this crane and is recorded as not fitted (survey of 2026-12-17 by Pat Inspector; made 2014). It is not used until it is fitted (29 CFR 1926.1435(e)(6)(vi) (Category II)).',
    )
    // With no fault open, the page does not call a crane missing a required device "working".
    const crane = await page('/cranes/TC-2', pat)
    expect(crane.text).not.toContain('Every device on record as working.')
    expect(crane.text).toContain('No fault is open on a device. That is not a finding that it has every device it needs: see above.')
    expect((await page('/cranes/TC-1', pat)).text).toContain('Every device on record as working.')
  })

  it("lists the crane's own devices first when a device is reported not working, and the rest of its type only as a correction", async () => {
    const morgan = await signIn('morgan')
    const form = await page('/cranes/TC-1/fault', morgan)
    expect(form.text).toContain("The list is this crane's own, from its survey of Nov 17, 2026 by Pat Inspector.")
    const mine = form.html.split('<optgroup label="Not on this crane')[0]!
    expect(mine).toContain('value="tc_trolley_brake"')
    expect(mine).not.toContain('value="tc_boom_stops"')
    expect(form.html).toMatch(/<optgroup label="Not on this crane, by its survey of Nov 17, 2026: choose one only if the survey is wrong">.*value="tc_boom_stops"/)
  })
})
