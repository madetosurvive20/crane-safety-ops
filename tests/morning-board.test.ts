import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ConfigError } from '../src/config/errors.ts'
import type { Db } from '../src/db/client.ts'
import { assignCrane, cancelAssignment, loadAssignments, loadBoard } from '../src/db/assignments.ts'
import * as held from '../src/db/held.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { initPlatform } from '../src/startup.ts'
import { count, platformDb } from './db-support.ts'
import { verticalsWith } from './export-support.ts'
import { boot } from './support.ts'

/**
 * The daily crane assignment and the morning board, on the fictional Pilot
 * Lift & Rigging Co. (src/demo/seed.ts). The board is the records' rules
 * applied to one day: nothing on it is a guess, and each line names the record
 * and the rule behind it.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)
const by = { recorded_by: 'Sam Supervisor' }

let db: Db
beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, p, DAY)
}, SLOW)
afterAll(() => db.close())

describe('the morning board', () => {
  it('lists every check due again or past due, with when it was last done and the rule for how often', async () => {
    const board = await loadBoard(db, p, DAY)
    expect(board.refreshes.map((r) => [r.worker_number, r.program_title, r.class_title, r.label, r.last_on, r.due_on, r.days_left, r.every_days])).toEqual([
      ['E-207', 'Crane operator', 'Telescopic boom crane, swing cab', 'evaluation by the employer on this type of crane', '2023-12-25', '2026-12-24', 7, 1095],
    ])
  })

  it('puts what stops work first, then what is to be done, then what is worth knowing, each with the rule it comes from', async () => {
    const board = await loadBoard(db, p, DAY)
    expect(board.counts).toEqual({ stop: 4, todo: 8, note: 5 })
    expect(board.items.map((i) => `${i.level}: ${i.text}`)).toEqual([
      'stop: LC-150: Tagged out of service Dec 16, 2026, 03:30 PM CST by Jesse Operator: "Boom hoist rope: broken wires at the drum end." (tag at Cab door and boom hoist drum). Only a person designated to take tags off may remove it (29 CFR 1926.1417(f)).',
      'stop: Casey Rigger (E-208) is assigned as rigger on MC-204 and cannot work as one today: stopped from Qualified rigger service since 2026-12-16.',
      'stop: MC-310 is assigned today (operator Riley Operator) and is not to be used. Out of service: Air, hydraulic and other pressurized lines, for deterioration or leakage (found 2026-12-15, monthly inspection) is a hazard until corrected and recorded in an inspection after repair or adjustment.',
      'stop: TC-2: Monthly inspection overdue since 2026-11-12 (29 CFR 1926.1412(e), and for tower cranes also 1926.1435(f)(4)).',
      'todo: MC-204: Monthly inspection due by 2026-12-20.',
      'todo: MC-204: Wind read Dec 17, 2026, 07:06 AM CST from a handheld anemometer: 22 mph gusting 26 mph, 87% of its limit of 30 mph (Example Cranes TS-40 load chart, wind notes, page 2); the company marks 80% and over as a caution.',
      'todo: MC-204: Hoist drum rotation indicator (where the operator cannot see the drum; made after Nov 8, 2011) not working since Dec 12, 2026, 08:00 AM CST (found by Morgan Operator): "The drum rotation indicator in the cab does not light". Temporary alternative measures: The operator watches the hoist drum in the cab mirror, and the signal person calls out drum movement on each lift. To be repaired by 2027-01-11, 25 days from now (29 CFR 1926.1416(e)(5)(ii) (Category II)).',
      'todo: MC-204: no shift inspection on record today; it is made before the crane is used (29 CFR 1926.1412(d)).',
      'todo: MC-204: corrective action raised 2026-12-17 by Casey Rigger has no owner yet: "Two of the tag lines in the Riverside gang box are frayed".',
      'todo: MC-310: corrective action overdue 1 day (due 2026-12-16, owner Jesse Operator): "Hydraulic hose weeping at the boom hoist cylinder fitting".',
      "todo: Drew Signal (E-203), signal person on TC-1, has not signed in to today's lift briefing.",
      'todo: Drew Signal (E-203), signal person on TC-1: the signal person certification expires 2026-12-29 (in 12 days).',
      'note: LC-150: corrective action due in 2 days (owner Pat Inspector): "Boom hoist rope has broken wires at the drum end".',
      'note: MC-204: critical lift today ("Rooftop air handling unit 1, set on its curb" at Riverside Rooftop Unit Lift, 79.9% of the chart), planned by Lou Competent and approved by Sam Supervisor.',
      'note: MC-204: a sign-in to the lift briefing was refused: Casey Rigger cannot work as rigger on MC-204 today: stopped from Qualified rigger service since 2026-12-16.',
      "note: Riley Operator (E-207), operator on MC-310: the evaluation by the employer on this type of crane is due again by 2026-12-24; it is done again every 3 years (Company procedure: the interval is the company's; 29 CFR 1926.1427 leaves it to the employer). After 2026-12-24 Riley Operator cannot be assigned as operator until it is done again.",
      'note: TC-1: 1 deficiency is being watched on this crane.',
    ])
    // The cranes in the same order: what stops work first, then by number.
    expect(board.cranes.map((c) => [c.number, c.level, c.shift_inspected])).toEqual([
      ['LC-150', 'stop', null],
      ['MC-204', 'stop', false],
      ['MC-310', 'stop', null],
      ['TC-2', 'stop', null],
      ['TC-1', 'todo', true],
    ])
    // A cancelled assignment is not on the board.
    expect(board.cranes.find((c) => c.number === 'LC-150')!.assigned).toEqual([])
    expect(board.authority).toMatch(/^29 CFR 1926\.1427/)
  })

  it('lists everyone whose certification for a role runs out within 30 days, assigned or not', async () => {
    const board = await loadBoard(db, p, DAY)
    expect(board.expiring.map((e) => [e.worker_name, e.program_title, e.class_title, e.expires_on, e.days_left])).toEqual([
      ['Drew Signal', 'Signal person', 'Hand signals (Standard Method)', '2026-12-29', 12],
      ['Jesse Operator', 'Crane operator', 'Lattice boom crawler crane', '2027-01-07', 21],
    ])
  })

  it('reads the records as they stand on the day it is asked for', async () => {
    // Two weeks on: the signal person's qualification has run out, and no one is assigned.
    const later = await loadBoard(db, p, '2026-12-31')
    expect(later.items.filter((i) => i.worker_number)).toEqual([])
    expect(later.expiring.map((e) => e.worker_number)).toEqual(['E-209'])
    expect(later.items.map((i) => i.text)).toContain('MC-204: Monthly inspection overdue since 2026-12-20 (29 CFR 1926.1412(e), and for tower cranes also 1926.1435(f)(4)).')
  })
})

describe('a crane assignment', () => {
  const day = '2026-12-18'
  it('is refused, with nothing written, for a person not certified for the role on that type of crane that day', async () => {
    const before = await count(db, 'crane_assignment')
    // Certified on telescopic cranes, not on tower cranes.
    expect(await refused(assignCrane(db, p, { ...by, work_date: day, equipment_number: 'TC-1', worker_number: 'E-206', role: 'operator' }))).toBe(
      'Morgan Operator (E-206) cannot be assigned as operator on TC-1: no Crane operator, tower crane, not self-erecting on record on 2026-12-18. Nothing was recorded.',
    )
    // Qualified for rigging, not for signals.
    expect(await refused(assignCrane(db, p, { ...by, work_date: day, equipment_number: 'TC-1', worker_number: 'E-205', role: 'signal_person' }))).toBe(
      'Sky Hoister (E-205) cannot be assigned as signal person on TC-1: no Signal person on record on 2026-12-18. Nothing was recorded.',
    )
    // Stopped from service.
    expect(await refused(assignCrane(db, p, { ...by, work_date: day, equipment_number: 'MC-204', worker_number: 'E-208', role: 'rigger' }))).toBe(
      'Casey Rigger (E-208) cannot be assigned as rigger on MC-204: stopped from Qualified rigger service since 2026-12-16. Nothing was recorded.',
    )
    // Certified until 2026-12-29, so not on 2027-01-04.
    expect(await refused(assignCrane(db, p, { ...by, work_date: '2027-01-04', equipment_number: 'TC-1', worker_number: 'E-203', role: 'signal_person' }))).toBe(
      'Drew Signal (E-203) cannot be assigned as signal person on TC-1: Signal person is expired on 2027-01-04. Nothing was recorded.',
    )
    // The roles are the configuration's; a crane and a person are on record.
    expect(await refused(assignCrane(db, p, { ...by, work_date: day, equipment_number: 'TC-1', worker_number: 'E-201', role: 'oiler' }))).toBe(
      'Avery Director (E-201) cannot be assigned as oiler on TC-1: "oiler" is not a role on a crane (roles: operator, rigger, signal_person, ad_director). Nothing was recorded.',
    )
    expect(await refused(assignCrane(db, p, { ...by, work_date: day, equipment_number: 'XX-9', worker_number: 'E-201', role: 'operator' }))).toBe('There is no crane "XX-9" on record. Nothing was recorded.')
    expect(await refused(assignCrane(db, p, { ...by, work_date: day, equipment_number: 'TC-1', worker_number: 'E-999', role: 'operator' }))).toBe('There is no one numbered "E-999" on the roster. Nothing was recorded.')
    expect(await refused(assignCrane(db, p, { ...by, work_date: '18/12/2026', equipment_number: 'TC-1', worker_number: 'E-201', role: 'operator' }))).toMatch(/^"18\/12\/2026" is not a day/)
    expect(await count(db, 'crane_assignment')).toBe(before)
  })

  it('may name a crane that is out of service (it may be repaired by then); the board shows it as a stop until it is', async () => {
    await assignCrane(db, p, { ...by, work_date: day, equipment_number: 'MC-310', worker_number: 'E-207', role: 'operator' })
    expect((await loadBoard(db, p, day)).items.filter((i) => i.level === 'stop').map((i) => i.equipment_number)).toContain('MC-310')
  })

  it('is made once, and taken back only by a cancellation that says why, leaving the assignment on record', async () => {
    const id = await assignCrane(db, p, { ...by, work_date: day, equipment_number: 'TC-1', worker_number: 'E-201', role: 'operator', site: 'Harbor Street Steel Erection' })
    expect(await refused(assignCrane(db, p, { ...by, work_date: day, equipment_number: 'TC-1', worker_number: 'E-201', role: 'operator' }))).toBe(
      'Avery Director is already assigned as operator on TC-1 on 2026-12-18. Nothing was recorded.',
    )
    expect(await refused(cancelAssignment(db, p, { ...by, assignment_id: id, reason: '  ' }))).toBe('A cancellation says why. Nothing was recorded.')
    await cancelAssignment(db, p, { ...by, assignment_id: id, reason: 'Pick postponed for wind.' })
    expect(await refused(cancelAssignment(db, p, { ...by, assignment_id: id, reason: 'Again.' }))).toBe('That assignment is already cancelled. Nothing was recorded.')
    const [a] = (await loadAssignments(db, 'pilot_lift', { from: day, to: day })).filter((x) => x.id === id)
    expect(a).toMatchObject({ equipment_number: 'TC-1', worker_name: 'Avery Director', role: 'operator', site: 'Harbor Street Steel Erection', cancelled: { reason: 'Pick postponed for wind.', recorded_by: 'Sam Supervisor' } })
    // Once cancelled, the same person may be assigned again.
    await assignCrane(db, p, { ...by, work_date: day, equipment_number: 'TC-1', worker_number: 'E-201', role: 'operator' })
  })

  it('cannot be changed or deleted afterwards, and is sealed into the company\'s chain', async () => {
    await expect(db.query("update crane_assignment set role = 'rigger' where tenant_id = 'pilot_lift'")).rejects.toThrow()
    await expect(db.query("delete from crane_assignment_cancellation where tenant_id = 'pilot_lift'")).rejects.toThrow()
    const seal = await held.verifySeal(db, { tenant_id: 'pilot_lift' })
    expect(seal.problems).toEqual([])
    const sealed = await db.query<{ n: number }>("select count(*)::int as n from record_seal where tenant_id = 'pilot_lift' and table_name in ('crane_assignment', 'crane_assignment_cancellation')")
    expect(sealed[0]!.n).toBe((await count(db, 'crane_assignment')) + (await count(db, 'crane_assignment_cancellation')))
  })

  it('is seen only by its own company, also by an account that does not own the tables', async () => {
    const other = boot({ ...JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')), tenant_id: 'other_lift', display_name: 'Other Lift Co.' })
    const board = await loadBoard(db, other, DAY)
    expect(board.cranes).toEqual([])
    expect(board.items).toEqual([])
    await db.exec(`create role board_reader; grant usage on schema public to board_reader;
      grant select on all tables in schema public to board_reader; set role board_reader`)
    try {
      expect(await db.query('select 1 from crane_assignment')).toEqual([])
      await db.exec('begin')
      await db.query("select set_config('app.tenant_id', 'pilot_lift', true)")
      expect((await db.query('select 1 from crane_assignment')).length).toBeGreaterThan(0)
      await db.exec('rollback')
    } finally {
      await db.exec('reset role')
    }
  })
})

describe('an evaluation past the interval the company set', () => {
  const operator = (work_date: string) => assignCrane(db, p, { ...by, work_date, equipment_number: 'MC-204', worker_number: 'E-207', role: 'operator' })
  it('stops the operator: he may be assigned through the day it is due, not after, until he is evaluated again', async () => {
    const before = await count(db, 'crane_assignment')
    expect(await refused(operator('2026-12-25'))).toBe(
      "Riley Operator (E-207) cannot be assigned as operator on MC-204: the last evaluation by the employer on this type of crane on file is from 2023-12-25, and was due again 2026-12-24; it is done again every 3 years (Company procedure: the interval is the company's; 29 CFR 1926.1427 leaves it to the employer). Nothing was recorded.",
    )
    expect(await count(db, 'crane_assignment')).toBe(before)
    await operator('2026-12-24')
    // The list for the next day shows it past due, and that it stops work.
    const late = await loadBoard(db, p, '2026-12-25')
    expect(late.refreshes.find((r) => r.worker_number === 'E-207')).toMatchObject({ days_left: -1, stops: true })
    // Evaluated again, on the same type of crane: assigned again.
    await held.recordEvidence(db, p, {
      attestation: 'I certify that this entry is true and that I made it.',
      recorded_by: 'Sam Supervisor',
      result: 'pass',
      worker_number: 'E-207',
      program: 'crane_operator',
      kind: 'operator_evaluation',
      event_date: '2026-12-26',
      conducted_by: 'Lee Evaluator',
      details: { type: 'telescopic_swing_cab', make: 'Example Cranes', model: 'TS-60', configuration: '127 ft main boom, full counterweight' },
      summary: 'Set-up, load chart use, lifts at the yard.',
    } as Parameters<typeof held.recordEvidence>[2])
    await operator('2026-12-28')
    expect((await loadBoard(db, p, '2026-12-28')).refreshes.find((r) => r.worker_number === 'E-207')).toBeUndefined()
  })
})

describe('the assignment roles in the configuration', () => {
  const stopped = (change: (raw: any) => void): string[] => {
    try {
      initPlatform({ verticalsDir: verticalsWith({ construction: change }), tenantFile: 'tenants/pilot-crane.json' })
      return []
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e
      return e.message.split('\n').filter((l) => l.includes('assignments'))
    }
  }
  const roles = (raw: any) => raw.equipment_records.assignments.roles

  it('names programs, classes, types and an inspection the configuration has', () => {
    expect(stopped(() => {})).toEqual([])
    expect(stopped((raw) => (roles(raw)[0].program = 'crane_wrangler')).join()).toContain('"crane_wrangler" is not one of certification_programs')
    expect(stopped((raw) => (roles(raw)[1].service_class = 'lifting')).join()).toContain('"lifting" is not a class of qualified_rigger')
    expect(stopped((raw) => (roles(raw)[0].classes.gantry_crane = 'tower_crane')).join()).toContain('"gantry_crane" is not one of equipment_records.types')
    expect(stopped((raw) => (roles(raw)[3].classes.tower_crane = 'hand_signals')).join()).toContain('"hand_signals" is not a class of ad_director')
    expect(stopped((raw) => (raw.equipment_records.assignments.shift_inspection = 'daily')).join()).toContain('"daily" is not one of equipment_records.inspections')
    expect(stopped((raw) => roles(raw).push({ ...roles(raw)[0] })).join()).toContain('duplicate id "operator"')
  })
})
