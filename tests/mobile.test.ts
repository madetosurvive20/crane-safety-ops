import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadActions } from '../src/db/actions.ts'
import { assignCrane, loadBoard } from '../src/db/assignments.ts'
import type { Db } from '../src/db/client.ts'
import * as held from '../src/db/held.ts'
import { endSetup, faultStep, loadMobileRecords, recordSetup, reportFault } from '../src/db/mobile.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { type DeviceFault, faultState, setupChecksFor } from '../src/equipment/mobile.ts'
import { riskBoard } from '../src/equipment/risk.ts'
import { addDays, startOfDay } from '../src/export/dates.ts'
import { ADAPTERS } from '../src/compliance/registry.ts'
import { exportHeld } from '../src/db/exports.ts'
import { platformDb } from './db-support.ts'
import { pdfLines } from './export-support.ts'
import { boot } from './support.ts'

/**
 * Mobile crane set-ups and device faults, on the fictional Pilot Lift &
 * Rigging Co. A mobile crane assigned for the day is set up at its site before
 * it is used there; a check not met stops it on that set-up. A safety device
 * not working stops the crane until a designated person records the repair; an
 * operational aid not working is a to-do with its repair window, and past the
 * window it stops the crane, as the company chose.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const cfg = p.vertical.equipment_records!
const tz = p.tenant.time_zone ?? 'UTC'
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)
const d = (n: number) => addDays(DAY, n)
const at = (n: number, hours: number) => new Date(startOfDay(tz, d(n)).getTime() + hours * 3_600_000)
const met = (instead: Record<string, { met: boolean; note?: string }> = {}) =>
  setupChecksFor(cfg, 'telescopic_swing_cab').map((c) => ({ id: c.id, met: instead[c.id]?.met ?? true, note: instead[c.id]?.note ?? null }))
const lines = async (day: string, number: string) => (await loadBoard(db, p, day)).items.filter((i) => i.equipment_number === number).map((i) => `${i.level}: ${i.text}`)

let db: Db
beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, p, DAY)
}, SLOW)
afterAll(() => db.close())

describe('setting up a mobile crane', () => {
  it('reads the demo set-up: MC-204 set up at Riverside with every check met, so the board asks nothing more of it', async () => {
    const board = await loadBoard(db, p, DAY)
    const mc204 = board.cranes.find((c) => c.number === 'MC-204')!
    expect(mc204.setup?.setup?.site).toBe('Riverside Rooftop Unit Lift')
    expect(mc204.setup?.level).toBeNull()
    expect(board.items.some((i) => /set-up|set up/i.test(i.text))).toBe(false)
    expect(board.cranes.find((c) => c.number === 'TC-1')!.setup).toBeNull()
  })

  it('refuses what is not a set-up, and writes nothing', async () => {
    const base = { site: 'Harbor Street', set_up_by: 'Morgan Operator', support: 'outriggers_full', checks: met(), recorded_by: 'Lou Competent', set_up_at: at(0, 6), now: at(0, 8) }
    expect(await refused(recordSetup(db, p, { ...base, equipment_number: 'TC-1' }))).toBe('A crane of this type is not set up at each site. Nothing was recorded.')
    expect(await refused(recordSetup(db, p, { ...base, equipment_number: 'MC-310', checks: met({ mats: { met: false } }) }))).toMatch(/is not met, so the set-up says why\. Nothing was recorded\.$/)
    expect(await refused(recordSetup(db, p, { ...base, equipment_number: 'MC-310', support: 'on_the_roof' }))).toMatch(/^A set-up says what the crane stands on/)
    expect(await refused(recordSetup(db, p, { ...base, equipment_number: 'MC-310', checks: met().slice(1) }))).toMatch(/is answered met or not met/)
    expect(await refused(recordSetup(db, p, { ...base, equipment_number: 'MC-310', set_up_at: at(1, 6) }))).toMatch(/recorded once it is made, not before/)
    expect(await refused(recordSetup(db, p, { ...base, equipment_number: 'MC-204' }))).toMatch(/^MC-204 is on record as set up at Riverside Rooftop Unit Lift since 2026-12-17; record that set-up's end/)
    expect((await loadMobileRecords(db, p, { equipment_numbers: ['MC-310'] })).setups).toEqual([])
  })

  it('asks for a set-up at the new site when the crane moves, and stops it on a set-up with a check not met', async () => {
    await assignCrane(db, p, { work_date: d(1), equipment_number: 'MC-204', worker_number: 'E-206', role: 'operator', site: 'Harbor Street Steel Erection', recorded_by: 'Sam Supervisor' })
    expect(await lines(d(1), 'MC-204')).toContainEqual(expect.stringMatching(/^todo: MC-204: Assigned at Harbor Street Steel Erection but set up at Riverside Rooftop Unit Lift; it is set up at Harbor Street Steel Erection, and each check recorded, before it is used there/))

    const [riverside] = (await loadMobileRecords(db, p, { equipment_numbers: ['MC-204'] })).setups.filter((s) => !s.ended)
    await endSetup(db, p, { setup_id: riverside!.id, ended_at: at(1, 5.5), ended_by: 'Morgan Operator', recorded_by: 'Lou Competent', now: at(1, 5.6) })
    expect(await refused(endSetup(db, p, { setup_id: riverside!.id, ended_by: 'Morgan Operator', recorded_by: 'Lou Competent', now: at(1, 5.7) }))).toMatch(/^That set-up already ended/)
    expect(await lines(d(1), 'MC-204')).toContainEqual(expect.stringMatching(/^todo: MC-204: No set-up on record at Harbor Street Steel Erection/))

    await recordSetup(db, p, {
      equipment_number: 'MC-204',
      site: 'harbor street  steel erection',
      set_up_at: at(1, 6),
      set_up_by: 'Morgan Operator',
      support: 'outriggers_full',
      checks: met({ ground: { met: false, note: 'Soft fill at the north-east outrigger after rain.' } }),
      recorded_by: 'Lou Competent',
      now: at(1, 6.2),
    })
    const board = await loadBoard(db, p, d(1))
    const mc204 = board.cranes.find((c) => c.number === 'MC-204')!
    expect(mc204.standing.usable).toBe(false)
    expect(mc204.setup?.level).toBe('stop')
    expect(board.items.filter((i) => i.equipment_number === 'MC-204' && i.level === 'stop').map((i) => i.text).join('\n')).toMatch(/with a check not met: Ground firm, drained and graded.*\(Soft fill at the north-east outrigger after rain\.\)\. It is not to be used on this set-up/s)
    const risk = riskBoard(cfg, board, await loadActions(db, p), tz).cranes.find((c) => c.number === 'MC-204')!
    expect(risk.items.map((i) => i.factor)).toContain('setup_not_met')
  })
})

describe('the repair window of an operational aid, as 1926.1416(d) and (e) word it', () => {
  // Found 2027-01-01 at noon UTC; the parts steps are the only thing that varies.
  const fault = (device: string, steps: [string, string][]): DeviceFault => ({
    id: 'f', equipment_number: 'X', device, found_at: '2027-01-01T12:00:00Z', what: 'x', measures: 'y', reported_by: 'z', recorded_at: '', recorded_by: '',
    updates: steps.map(([kind, happened_on], i) => ({ id: `u${i}`, kind, happened_on, note: '', by_name: 'z', by_title: null, recorded_at: '', recorded_by: '' })) as DeviceFault['updates'],
  })
  const state = (device: string, steps: [string, string][], day: string) => {
    const s = faultState(cfg, { setups: [], faults: [], time_zone: 'UTC' }, fault(device, steps), day)
    return [s.repair_by, s.waiting_on_parts]
  }
  it('Category I: 7 days from the fault, or, with parts ordered within 7 days, 7 days from their arrival', () => {
    expect(state('anti_two_block', [], '2027-01-02')).toEqual(['2027-01-08', false])
    expect(state('anti_two_block', [['parts_ordered', '2027-01-03']], '2027-01-05')).toEqual(['2027-01-08', false])
    expect(state('anti_two_block', [['parts_ordered', '2027-01-03']], '2027-01-09')).toEqual([null, true])
    expect(state('anti_two_block', [['parts_ordered', '2027-01-03'], ['parts_received', '2027-01-20']], '2027-01-21')).toEqual(['2027-01-27', false])
    // Ordered too late for the exception: the 7 days stand.
    expect(state('anti_two_block', [['parts_ordered', '2027-01-09'], ['parts_received', '2027-01-20']], '2027-01-21')).toEqual(['2027-01-08', false])
  })
  it('Category II: 30 days from the fault; parts arriving early do not add 30 more; parts ordered in time and arriving too late give 7 days from their arrival', () => {
    expect(state('boom_angle', [['parts_ordered', '2027-01-03'], ['parts_received', '2027-01-05']], '2027-01-06')).toEqual(['2027-01-31', false])
    expect(state('boom_angle', [['parts_ordered', '2027-01-03']], '2027-01-31')).toEqual(['2027-01-31', false])
    expect(state('boom_angle', [['parts_ordered', '2027-01-03']], '2027-02-01')).toEqual([null, true])
    expect(state('boom_angle', [['parts_ordered', '2027-01-03'], ['parts_received', '2027-02-10']], '2027-02-10')).toEqual(['2027-02-17', false])
    expect(state('tc_wind_speed', [['parts_ordered', '2027-01-03'], ['parts_received', '2027-02-10']], '2027-02-10')).toEqual(['2027-02-17', false])
  })
})

describe('safety devices and operational aids not working', () => {
  it('reads the demo faults: an aid waiting on parts is a to-do, and a repaired one is history', async () => {
    const mobile = await loadMobileRecords(db, p)
    expect(mobile.faults.map((f) => [f.equipment_number, f.device, f.updates.map((u) => u.kind)])).toEqual([
      ['MC-310', 'anti_two_block', ['repaired']],
      ['MC-204', 'drum_rotation', ['parts_ordered']],
    ])
    const mc204 = (await loadBoard(db, p, DAY)).cranes.find((c) => c.number === 'MC-204')!
    expect(mc204.faults.map((f) => [f.fault.device, f.waiting_on_parts, f.repair_by])).toEqual([['drum_rotation', false, '2027-01-11']])
  })

  it('refuses a fault that is not one, and an aid without its temporary measures', async () => {
    const base = { equipment_number: 'MC-310', what: 'Does not work.', reported_by: 'Riley Operator', recorded_by: 'Pat Inspector', now: at(0, 9) }
    expect(await refused(reportFault(db, p, { ...base, device: 'boom_stops' }))).toBe('Choose one of the devices on this crane. Nothing was recorded.')
    expect(await refused(reportFault(db, p, { ...base, device: 'load_indicator' }))).toMatch(/^While load weighing device \/ rated capacity indicator or limiter does not work, temporary alternative measures are taken; say what they are \(29 CFR 1926\.1416\(e\)\(4\)/)
    expect(await refused(reportFault(db, p, { ...base, equipment_number: 'MC-204', device: 'drum_rotation', measures: 'Spotter.' }))).toMatch(/^That device is already on record as not working on MC-204/)
  })

  it('stops the crane for a safety device until a designated person records the repair', async () => {
    const horn = await reportFault(db, p, { equipment_number: 'MC-310', device: 'horn', found_at: at(2, 7), what: 'Horn does not sound.', reported_by: 'Riley Operator', recorded_by: 'Pat Inspector', now: at(2, 7.5) })
    expect(await lines(d(2), 'MC-310')).toContainEqual(expect.stringMatching(/Horn not working since .*A safety device that does not work is repaired before the crane is used \(29 CFR 1926\.1415\(a\)\(7\)\)\.$/))
    expect(await refused(faultStep(db, p, { fault_id: horn, kind: 'parts_ordered', happened_on: d(2), note: 'Horn ordered.', by_name: 'Lou Competent', today: d(2), recorded_by: 'Lou Competent' }))).toMatch(/^A safety device is repaired before the crane is used/)
    expect(await refused(faultStep(db, p, { fault_id: horn, kind: 'repaired', happened_on: d(2), note: 'New horn fitted.', by_name: 'Riley Operator', today: d(2), recorded_by: 'Riley Operator' }))).toMatch(/Riley Operator is not designated so on 2026-12-19\. Nothing was recorded\.$/)
    await faultStep(db, p, { fault_id: horn, kind: 'repaired', happened_on: d(2), note: 'New horn fitted and sounded from the cab.', by_name: 'Pat Inspector', by_title: 'Crane Inspector', today: d(2), recorded_by: 'Pat Inspector' })
    expect((await lines(d(2), 'MC-310')).some((l) => l.includes('Horn'))).toBe(false)
    expect(await refused(faultStep(db, p, { fault_id: horn, kind: 'repaired', happened_on: d(2), note: 'Again.', by_name: 'Pat Inspector', today: d(2), recorded_by: 'Pat Inspector' }))).toMatch(/^It was already repaired, by Pat Inspector/)
  })

  it('gives an operational aid its repair window, moved by parts ordered in time, and stops the crane past it', async () => {
    const a2b = await reportFault(db, p, {
      equipment_number: 'MC-310',
      device: 'anti_two_block',
      found_at: at(3, 8),
      what: 'Alarm does not sound.',
      measures: 'A signal person watches the block-to-tip clearance on every lift.',
      reported_by: 'Riley Operator',
      recorded_by: 'Pat Inspector',
      now: at(3, 8.5),
    })
    expect(await lines(d(3), 'MC-310')).toContainEqual(expect.stringMatching(/Anti two-block device not working .*To be repaired by 2026-12-27, 7 days from now \(29 CFR 1926\.1416\(d\)\(3\) \(Category I\)\)\.$/))
    const late = await loadBoard(db, p, d(11))
    expect(late.items.filter((i) => i.equipment_number === 'MC-310' && i.level === 'stop').map((i) => i.text)).toContainEqual(expect.stringMatching(/Its repair was due by 2026-12-27, 1 day ago .*the crane is not used until it is repaired\.$/))
    expect(riskBoard(cfg, late, [], tz).cranes.find((c) => c.number === 'MC-310')!.items.find((i) => i.factor === 'aid_overdue')!.points).toBe(21)

    expect(await refused(faultStep(db, p, { fault_id: a2b, kind: 'parts_received', happened_on: d(4), note: 'Switch arrived.', by_name: 'Lou Competent', today: d(4), recorded_by: 'Lou Competent' }))).toMatch(/^Parts are received after they are on record as ordered/)
    await faultStep(db, p, { fault_id: a2b, kind: 'parts_ordered', happened_on: d(4), note: 'Switch ordered from the dealer (made up).', by_name: 'Lou Competent', today: d(4), recorded_by: 'Lou Competent' })
    expect((await loadBoard(db, p, d(11))).items.filter((i) => i.equipment_number === 'MC-310').map((i) => `${i.level}: ${i.text}`)).toContainEqual(expect.stringMatching(/^todo: .*Parts ordered 2026-12-21, not yet received/))
    await faultStep(db, p, { fault_id: a2b, kind: 'parts_received', happened_on: d(9), note: 'Switch arrived.', by_name: 'Lou Competent', today: d(9), recorded_by: 'Lou Competent' })
    expect(await lines(d(11), 'MC-310')).toContainEqual(expect.stringMatching(/To be repaired by 2027-01-02, 5 days from now/))
  })

  it("prints each set-up and each device fault in the crane's file, and where it stands with them", async () => {
    const { result } = await exportHeld(db, p, ADAPTERS, { format_id: 'equipment_file', exported_by: 'Sam Supervisor', options: { equipment_numbers: ['MC-204'] } }, { now: () => at(1, 12) })
    const text = pdfLines(result.files[0]!.content as Uint8Array).join(' ')
    expect(text).toContain('Not to be used as of Dec 18, 2026:')
    expect(text).toMatch(/Set up at harbor street\s+steel erection Dec 18, 2026, 06:00 AM CST by Morgan Operator with a check not met/)
    expect(text).toContain('SET-UPS AT SITES')
    expect(text).toMatch(/Ground firm, drained and graded enough to carry the crane and its blocking: Not met\. Soft fill at the north-east outrigger after rain\./)
    expect(text).toMatch(/Ended Dec 18, 2026, 05:30 AM CST by Morgan Operator/)
    expect(text).toContain('SAFETY DEVICES AND OPERATIONAL AIDS')
    expect(text).toMatch(/Parts ordered Dec 13, 2026 by Lou Competent, Lift Supervisor: Indicator sender ordered/)
    expect(text).toContain('Not working when printed; repair due by Jan 11, 2027.')
  })

  it('is written once and sealed', async () => {
    for (const table of ['crane_setup', 'crane_setup_end', 'device_fault', 'device_fault_update']) {
      await expect(held.asTenant(db, { tenant_id: p.tenant.tenant_id }, () => db.query(`update ${table} set recorded_by = 'Someone Else'`))).rejects.toThrow()
      await expect(held.asTenant(db, { tenant_id: p.tenant.tenant_id }, () => db.query(`delete from ${table}`))).rejects.toThrow()
    }
    expect((await held.verifySeal(db, { tenant_id: p.tenant.tenant_id })).problems).toEqual([])
  })
})
