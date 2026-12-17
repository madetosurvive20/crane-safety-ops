import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadBoard } from '../src/db/assignments.ts'
import type { Db } from '../src/db/client.ts'
import * as held from '../src/db/held.ts'
import { LiftRefused, approveLiftPlan, checkLoadChart, enterLoadChart, loadLiftRecords, planLift } from '../src/db/lifts.ts'
import { seedDemo, seedSecondCompany } from '../src/demo/seed.ts'
import type { LiftInputs } from '../src/equipment/lifts.ts'
import { startOfDay } from '../src/export/dates.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * Load charts and lift plans, on the fictional Pilot Lift & Rigging Co. A
 * chart is used only once a second, designated person has checked it. A plan
 * that breaks a rule is refused with its working and nothing is written. A
 * critical lift is approved by a designated person other than its planner,
 * before the lift, and the morning board stops a critical lift today that is
 * not approved.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const other = boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)
const at = (hours: number, day = DAY) => new Date(startOfDay('America/Chicago', day).getTime() + hours * 3_600_000)
const NOW = at(9)
const statement = 'I planned this lift and the figures in it are from the records named.'

let db: Db
let ts40: string
let ts60: string
beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, p, DAY)
  await seedSecondCompany(db, other, DAY)
  const { charts } = await loadLiftRecords(db, p)
  ts40 = charts.find((c) => c.equipment_number === 'MC-204')!.id
  ts60 = charts.find((c) => c.equipment_number === 'MC-310')!.id
}, SLOW)
afterAll(() => db.close())

const plan = (o: Partial<LiftInputs> = {}): LiftInputs => ({
  equipment_number: 'MC-204',
  chart_id: ts40,
  lift_date: DAY,
  site: 'Riverside Rooftop Unit Lift',
  description: 'Condenser',
  load_lb: 2000,
  rigging_lb: 200,
  hook_block_lb: 650,
  boom_ft: 54,
  radius_ft: 30,
  personnel: false,
  multi_crane: false,
  support: 'outriggers',
  crane_weight_lb: 64000,
  mat_length_ft: 4,
  mat_width_ft: 4,
  allowable_psf: 4000,
  allowable_source: 'soils report, page 6',
  power_lines: 'none_in_reach',
  setup_support: 'outriggers_full',
  counterweight_lb: 13_200,
  ...o,
})

describe('a load chart', () => {
  it('is entered with its rows, and refused whole when a row is wrong', async () => {
    const before = [await count(db, 'load_chart'), await count(db, 'load_chart_row')]
    expect(
      await refused(
        enterLoadChart(db, p, {
          equipment_number: 'MC-204',
          title: 'Jib',
          source: 'page 7',
          entered_how: 'by_hand',
          rows: [
            { boom_ft: 30, radius_ft: 20, capacity_lb: 5000 },
            { boom_ft: 30, radius_ft: 30, capacity_lb: 5200 },
          ],
          entered_by: 'Lou Competent',
          recorded_by: 'Lou Competent',
        }),
      ),
    ).toBe(
      "At 30 ft boom the capacity rises from 5,000 lb at 20 ft to 5,200 lb at 30 ft; capacity does not rise as the radius grows, so check the entry against the manufacturer's chart. Nothing was recorded.",
    )
    expect([await count(db, 'load_chart'), await count(db, 'load_chart_row')]).toEqual(before)
  })

  it('is checked by a second person designated to check charts, once', async () => {
    const check = (checked_by: string, result: 'matches' | 'does_not_match' = 'matches', note?: string) => checkLoadChart(db, p, { chart_id: ts60, result, note, checked_by, recorded_by: checked_by, now: NOW })
    expect(await refused(check('Lou Competent'))).toBe('A chart is checked by a second person, and Lou Competent entered it. Nothing was recorded.')
    expect(await refused(check('Morgan Operator'))).toBe(
      'A chart is checked only by a person designated, on the day, as lift plan approver or qualified crane inspector, and Morgan Operator is not designated so on 2026-12-17. Nothing was recorded.',
    )
    expect(await refused(checkLoadChart(db, p, { chart_id: ts60, result: 'matches', checked_by: 'Pat Inspector', recorded_by: 'Pat Inspector', now: at(9, '2026-12-01') }))).toBe(
      'A chart is checked after it is entered, not before. Nothing was recorded.',
    )
    expect(await refused(check('Pat Inspector', 'does_not_match'))).toBe('A chart found not to match says where it differs. Nothing was recorded.')
    // Until it is checked, no plan uses it; the refusal carries the working.
    const unchecked = await planLift(db, p, { inputs: plan({ equipment_number: 'MC-310', chart_id: ts60 }), planned_by: 'Lou Competent', attestation: statement, recorded_by: 'Lou Competent', now: NOW }).catch((e) => e)
    expect(unchecked).toBeInstanceOf(LiftRefused)
    expect((unchecked as LiftRefused).working.problems).toEqual([
      `the load chart "Main boom, full counterweight, outriggers fully extended, 360°" has not been checked against the manufacturer's chart by a second person, and a plan uses only a checked chart`,
    ])
    expect((unchecked as LiftRefused).working.capacity_lb).not.toBeNull()

    await check('Pat Inspector', 'does_not_match', 'The 86 ft row at 40 ft reads 15,550 lb on the chart in the cab.')
    expect(await refused(check('Sam Supervisor'))).toBe('That chart was already checked, by Pat Inspector. Nothing was recorded.')
    const after = (await loadLiftRecords(db, p)).charts.find((c) => c.id === ts60)!
    expect(after.check).toMatchObject({ result: 'does_not_match', checked_by: 'Pat Inspector' })
    expect(await refused(planLift(db, p, { inputs: plan({ equipment_number: 'MC-310', chart_id: ts60 }), planned_by: 'Lou Competent', attestation: statement, recorded_by: 'Lou Competent', now: NOW }))).toMatch(/was found not to match the manufacturer's chart/)
  })
})

describe('a lift plan', () => {
  it('is refused, with nothing written, when it is over the chart, and carries the working', async () => {
    const before = await count(db, 'lift_plan')
    const e = await planLift(db, p, { inputs: plan({ load_lb: 30000 }), planned_by: 'Lou Competent', attestation: statement, recorded_by: 'Lou Competent', now: NOW }).catch((x) => x)
    expect(e).toBeInstanceOf(LiftRefused)
    // 54 ft boom, 30 ft radius: (582,400 × 1.064) / 36 = 17,213, kept as 17,200 lb. Everything it breaks is said at once:
    // the outrigger estimate, 75% × (64,000 + 30,850) = 71,138 lb on 16 sq ft, is 4,446 psf.
    expect(e.message).toBe(
      "The total load, 30,850 lb, is 179.4% of the chart capacity of 17,200 lb: over the chart (the manufacturer's load chart; 29 CFR 1926.1417(o)); the pressure under the most loaded outrigger, 4,446 lb per sq ft, is over the 4,000 lb per sq ft the ground bears (29 CFR 1926.1402); a larger mat spreads the load. Nothing was recorded.",
    )
    expect((e as LiftRefused).working.working.find((s) => s.heading === 'Total load')!.lines.at(-1)).toMatch(/^Total: 30,850 lb/)
    expect(await count(db, 'lift_plan')).toBe(before)
  })

  it('records a standard lift, with its working, and the board notes it', async () => {
    const { id, working } = await planLift(db, p, { inputs: plan(), planned_by: 'Lou Competent', attestation: statement, recorded_by: 'Lou Competent', now: NOW })
    expect(working.level).toBe('standard')
    const stored = (await loadLiftRecords(db, p)).plans.find((x) => x.id === id)!
    expect(stored).toMatchObject({ level: 'standard', planned_by: 'Lou Competent', lift_date: DAY, approval: null })
    expect(stored.inputs.load_lb).toBe(2000)
    expect(stored.results.ground?.estimated).toBe(true)
    expect(stored.share).toBeCloseTo(2850 / 17200, 6)
    const board = await loadBoard(db, p, DAY)
    expect(board.items.filter((i) => i.text.includes('"Condenser"')).map((i) => `${i.level}: ${i.text}`)).toEqual([
      'note: MC-204: lift planned today ("Condenser" at Riverside Rooftop Unit Lift, 16.6% of the chart), by Lou Competent.',
    ])
  })

  it('when critical, stops the board today until a designated person other than its planner approves it', async () => {
    const { id } = await planLift(db, p, { inputs: plan({ description: 'Chiller', load_lb: 12200 }), planned_by: 'Lou Competent', attestation: statement, recorded_by: 'Lou Competent', now: NOW })
    const line = async () => (await loadBoard(db, p, DAY)).items.filter((i) => i.text.includes('"Chiller"')).map((i) => `${i.level}: ${i.text}`)
    expect(await line()).toEqual([
      "stop: MC-204: critical lift planned today (\"Chiller\" at Riverside Rooftop Unit Lift: 75.9% of the chart, at or over the company's 75.0%) has no approval on record. It is approved before the lift by a person designated as lift plan approver, not by its planner, Lou Competent (the company's critical lift procedure).",
    ])
    const approve = (approved_by: string, now = NOW) => approveLiftPlan(db, p, { plan_id: id, approved_by, recorded_by: approved_by, now })
    expect(await refused(approve('Pat Inspector'))).toBe('A plan is approved only by a person designated, on the day, as lift plan approver, and Pat Inspector is not designated so on 2026-12-17. Nothing was recorded.')
    expect(await refused(approve('Sam Supervisor', at(8)))).toBe('A plan is approved after it is made, not before. Nothing was recorded.')
    expect(await refused(approve('Sam Supervisor', at(9, '2026-12-18')))).toBe('A plan is approved before its lift, and the lift was on 2026-12-17. Nothing was recorded.')
    await held.designate(db, p, { kind: 'lift_plan_approver', person_name: 'Lou Competent', designated_on: '2026-12-01', recorded_by: 'Sam Supervisor' })
    expect(await refused(approve('Lou Competent'))).toBe('A plan is approved by a person other than its planner, and Lou Competent planned it. Nothing was recorded.')
    await approve('Sam Supervisor')
    expect(await refused(approve('Sam Supervisor'))).toBe('That plan was already approved, by Sam Supervisor. Nothing was recorded.')
    expect(await line()).toEqual(['note: MC-204: critical lift today ("Chiller" at Riverside Rooftop Unit Lift, 75.9% of the chart), planned by Lou Competent and approved by Sam Supervisor.'])
  })

  it('is not made for a day that has passed', async () => {
    expect(await refused(planLift(db, p, { inputs: plan({ lift_date: '2026-12-16' }), planned_by: 'Lou Competent', attestation: statement, recorded_by: 'Lou Competent', now: NOW }))).toBe(
      'A plan is made before its lift, and 2026-12-16 has passed. Nothing was recorded.',
    )
  })
})

describe('the records', () => {
  it("cannot be changed or deleted, are sealed into the company's chain, and are the company's own", async () => {
    for (const sql of ["update load_chart set title = 'x'", "update load_chart_row set capacity_lb = 99999", 'delete from load_chart_check', "update lift_plan set level = 'standard'", 'delete from lift_plan_approval']) {
      expect(await refused(held.asTenant(db, { tenant_id: 'pilot_lift' }, () => db.exec(sql)))).toMatch(/written once/)
    }
    expect((await held.verifySeal(db, { tenant_id: 'pilot_lift' })).problems).toEqual([])
    expect(await loadLiftRecords(db, other)).toEqual({ charts: [], plans: [] })
  })
})
