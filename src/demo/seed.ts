import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import type { Db } from '../db/client.ts'
import { assignCrane, cancelAssignment } from '../db/assignments.ts'
import { recordAssembly, recordInspection, registerEquipment } from '../db/equipment.ts'
import { raiseAction, updateAction } from '../db/actions.ts'
import { endSetup, faultStep, recordFitment, recordSetup, reportFault } from '../db/mobile.ts'
import { devicesOnCrane, questionsFor, setupChecksFor } from '../equipment/mobile.ts'
import { SignInRefused, holdBriefing, signIn } from '../db/briefings.ts'
import { clearTag, logWind, setWindLimit, tagOut } from '../db/field.ts'
import * as held from '../db/held.ts'
import { approveLiftPlan, checkLoadChart, enterLoadChart, planLift } from '../db/lifts.ts'
import { syncTenant, syncVertical } from '../db/sync.ts'
import { SIGN_IN_STATEMENT } from '../equipment/briefings.ts'
import type { ChartRow, LiftInputs } from '../equipment/lifts.ts'
import { addDays, startOfDay } from '../export/dates.ts'
import { addDesignationEvidence } from '../db/designations.ts'
import { loadPeople, recordContact } from '../db/contacts.ts'
import { keepDocuments } from '../db/documents.ts'
import { madeUpPdf } from './paper.ts'
import { drawnSlab } from './picture.ts'

/**
 * A fictional crane company's records, written through the same functions and
 * checks as real ones, with every date counted from `day` so that the morning
 * board for `day` shows one of each thing it can show:
 *
 *   TC-1   tower crane, Harbor Street: in order; its shift inspection made today;
 *          a counterweight deficiency being watched; its signal person's
 *          certification expires in 12 days
 *   TC-2   tower crane, South Pier: monthly inspection overdue; not assigned
 *   MC-204 telescopic crane, Riverside: monthly inspection due in 3 days; no
 *          shift inspection yet today; one rigger stopped from rigging work
 *          yesterday, after being assigned
 *   MC-310 telescopic crane: a hydraulic leak found 2 days ago is a hazard, and
 *          the crane is assigned today
 *   LC-150 lattice boom crawler in the yard: not assigned (an assignment for
 *          it today was cancelled); tagged out of service yesterday afternoon
 *          for broken wires in the boom hoist rope
 *
 * Every crane has a wind limit on record. This morning TC-1 read well under
 * its limit, and MC-204 read 87% of its limit, which the board shows as a
 * caution. TC-1 also has a tag from 20 days ago, taken off the next day by the
 * qualified inspector.
 *
 * MC-204 has a load chart, entered by the lift supervisor and checked by the
 * qualified inspector. Today's rooftop unit lift on it is a critical lift
 * (79.9% of the chart, and a power line along the street), approved
 * yesterday; tomorrow's second unit is critical too, and not yet approved.
 * MC-310 has a chart entered and not yet checked. The charts' figures are
 * made up, and are no manufacturer's.
 *
 * This morning's lift briefings: at TC-1, led by its operator, where the
 * signal person has not yet signed in; at MC-204, led by the lift supervisor,
 * where Casey Rigger tried to sign in as a rigger from their own phone and was
 * refused (stopped from rigging work yesterday), and a roofing subcontractor
 * signed in as working near the load.
 *
 * Corrective actions: MC-310's hydraulic hose, a day overdue; LC-150's hoist
 * rope, due in 2 days; TC-1's counterweight rust, done and waiting for a
 * second person to verify it; a check of the other tower crane's
 * anti-two-block switch, done and verified; and frayed tag lines Casey
 * reported this morning, with no owner yet.
 *
 * Every name, number and company is made up.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }

export const DEMO_PEOPLE: [string, string][] = [
  ['E-201', 'Avery Director'],
  ['E-202', 'Blake Rigger'],
  ['E-203', 'Drew Signal'],
  ['E-205', 'Sky Hoister'],
  ['E-206', 'Morgan Operator'],
  ['E-207', 'Riley Operator'],
  ['E-208', 'Casey Rigger'],
  ['E-209', 'Jesse Operator'],
]

const SUPERVISOR = 'Sam Supervisor'
const signed = { attestation: 'I certify that this entry is true and that I made it.', recorded_by: SUPERVISOR }
const PAT = { inspected_by: 'Pat Inspector', inspector_title: 'Crane Inspector' }
const LOU = { inspected_by: 'Lou Competent', inspector_title: 'Lift Supervisor' }

export async function seedDemo(db: Db, p: Scope, day: string): Promise<void> {
  const d = (n: number) => addDays(day, n)
  const cfg = p.vertical.equipment_records!
  const tenantId = p.tenant.tenant_id

  await syncVertical(db, p.vertical)
  await syncTenant(db, p.tenant)
  for (const [number, name] of DEMO_PEOPLE) {
    await held.asTenant(db, { tenant_id: tenantId }, () =>
      db.query('insert into worker (tenant_id, vertical_id, worker_number, display_name) values ($1, $2, $3, $4)', [tenantId, p.vertical.identity.vertical_id, number, name]),
    )
    await held.enrolCertificationHolder(db, p, { worker_number: number, recorded_by: SUPERVISOR })
  }
  // Made up, like everything here. Each designation was written down the day it took effect.
  const named = (n: number) => `${d(n)}T14:00:00Z`
  const designated = (x: Omit<Parameters<typeof held.designate>[2], 'recorded_by' | 'recorded_at'>) => held.designate(db, p, { ...x, recorded_by: SUPERVISOR, recorded_at: named(Number((Date.parse(x.designated_on) - Date.parse(day)) / 86_400_000)) })
  await designated({ kind: 'certificate_signer', person_name: SUPERVISOR, title: 'Safety Director', designated_on: d(-400), note: 'Safety Director, authorized by the owners to sign certifications for the company (made up).' })
  const patQualified = await designated({ kind: 'qualified_crane_inspector', person_name: 'Pat Inspector', title: 'Crane Inspector', designated_on: d(-400), note: 'Crane inspector certification (made-up number CI-0000), 12 years inspecting mobile and tower cranes.' })
  // The certificate behind it, filed with it: a made-up one.
  await addDesignationEvidence(db, p, {
    designation_id: patQualified,
    files: [{ bytes: madeUpPdf(['Crane Inspector Certificate', 'Holder: Pat Inspector', 'Number: CI-0000', `Valid to: ${d(900)}`, 'Mobile and tower cranes']), name: 'Pat Inspector crane inspector certificate.pdf' }],
    caption: 'Crane inspector certificate CI-0000 (made up)',
    recorded_by: SUPERVISOR,
  })
  await designated({ kind: 'competent_crane_inspector', person_name: 'Lou Competent', title: 'Lift Supervisor', designated_on: d(-400), note: 'Trained in shift and monthly inspection of the cranes in use; authorized to stop a crane and have a hazard corrected.' })
  await designated({ kind: 'lift_plan_approver', person_name: SUPERVISOR, title: 'Safety Director', designated_on: d(-400), note: 'Rigging and lift planning training; 15 years directing crane work (made up).' })
  await designated({ kind: 'records_representative', person_name: 'Robin Records', title: 'Office Manager', designated_on: d(-400), note: 'Keeps the company files; authorized to certify copies of them.' })
  const former = await designated({ kind: 'qualified_crane_inspector', person_name: 'Chris Former', title: 'Crane Inspector', designated_on: d(-700), note: 'Crane inspector certification (made up).' })
  await held.endDesignation(db, p, { designation_id: former, ended_on: d(-120), reason: 'Left the company.', recorded_by: SUPERVISOR, recorded_at: named(-120) })

  // ── people ────────────────────────────────────────────────────────────────
  const evidence = (e: Record<string, unknown>) => held.recordEvidence(db, p, { ...signed, result: 'pass', summary: 'On the record.', ...e } as Parameters<typeof held.recordEvidence>[2])
  const decide = (x: Record<string, unknown>) => held.recordDecision(db, p, { ...signed, decision: 'certified', ...x } as Parameters<typeof held.recordDecision>[2])

  const operator = async (number: string, type: string, make: string, model: string, configuration: string, until: string, evaluated = d(-212)) => {
    const o = { worker_number: number, program: 'crane_operator' }
    await evidence({ ...o, kind: 'training', event_date: d(-220), conducted_by: 'Sam Trainer', summary: 'Classroom and seat time.' })
    await evidence({ ...o, kind: 'power_line_training', event_date: d(-219), conducted_by: 'Sam Trainer', summary: 'Power line safety.' })
    await evidence({ ...o, kind: 'crane_certification', event_date: d(-215), valid_until: until, details: { issuer: 'Example Crane Certification Board', number: `ECCB-${number.slice(2)}0`, type } })
    const evaluation = await evidence({ ...o, kind: 'operator_evaluation', event_date: evaluated, conducted_by: 'Lee Evaluator', details: { type, make, model, configuration } })
    await decide({ ...o, service_class: type, decision_date: d(-210), expires_on: until })
    return evaluation
  }
  await operator('E-201', 'tower_crane', 'Example Towers', 'HT-180', '60 m jib, free-standing', d(1500))
  await operator('E-206', 'telescopic_swing_cab', 'Example Cranes', 'TS-40', '110 ft main boom, full counterweight', d(1400))
  // Evaluated a week short of three years ago: the board warns the evaluation is due again in 7 days.
  // After that day the company's interval stops him: he cannot be assigned until he is evaluated again.
  const rileyEvaluated = await operator('E-207', 'telescopic_swing_cab', 'Example Cranes', 'TS-60', '127 ft main boom, full counterweight', d(1300), d(-1088))
  // The signed evaluation form behind it, kept in the records: a made-up one.
  await keepDocuments(db, p, {
    worker_number: 'E-207',
    target: 'evidence',
    target_id: rileyEvaluated,
    files: [{ bytes: madeUpPdf(['Operator Evaluation (made up)', 'Operator: Riley Operator, E-207', 'Evaluator: Lee Evaluator', `Date: ${d(-1088)}`, 'Example Cranes TS-60, 127 ft main boom', 'Result: pass']), name: 'Riley Operator evaluation form.pdf' }],
    recorded_by: SUPERVISOR,
  })
  await operator('E-209', 'lattice_boom_crawler', 'Example Cranes', 'LC-150', '160 ft boom, no jib', d(21))

  // The A/D director, certified for tower cranes.
  const director = { worker_number: 'E-201', program: 'ad_director' }
  const tower = { type: 'tower_crane', equipment: 'Example Towers HT-180, hammerhead' }
  await evidence({ ...director, kind: 'ad_procedures_training', event_date: d(-208), conducted_by: 'Sam Trainer', details: { ...tower, procedures: 'manufacturer' } })
  await evidence({ ...director, kind: 'ad_experience', event_date: d(-207), details: { type: 'tower_crane', jobs: 'Eight tower crane erections and three climbs.' } })
  await evidence({ ...director, kind: 'ad_assessment', event_date: d(-206), conducted_by: 'Lee Evaluator', details: { ...tower, tasks: 'Directed an erection: briefing, blocking, counterweight sequence.' } })
  await evidence({ ...director, kind: 'competent_person_authorization', event_date: d(-206), conducted_by: SUPERVISOR, details: { scope: 'Stop any erecting, climbing or dismantling work.' } })
  await decide({ ...director, service_class: 'tower_crane', decision_date: d(-205), expires_on: d(500) })

  // Riggers.
  for (const [number, work] of [['E-202', 'assembly_disassembly'], ['E-202', 'hoisting'], ['E-205', 'hoisting'], ['E-208', 'hoisting']] as const) {
    await evidence({ worker_number: number, program: 'qualified_rigger', kind: 'training', event_date: d(-204), conducted_by: 'Sam Trainer' })
    await evidence({ worker_number: number, program: 'qualified_rigger', kind: 'rigging_demonstration', event_date: d(-203), conducted_by: 'Lee Evaluator', details: { type: work, tasks: 'Rigged and hoisted a test load.' } })
    await decide({ worker_number: number, program: 'qualified_rigger', service_class: work, decision_date: d(-202), expires_on: d(900) })
  }
  // A signal person whose qualification runs out in 12 days.
  for (const kind of ['signal_test_written', 'signal_test_practical']) {
    await evidence({ worker_number: 'E-203', program: 'signal_person', kind, event_date: d(-201), conducted_by: 'Lee Evaluator', details: { type: 'hand_signals', evaluator: 'third_party' } })
  }
  await decide({ worker_number: 'E-203', program: 'signal_person', service_class: 'hand_signals', decision_date: d(-200), expires_on: d(12) })

  // ── cranes ────────────────────────────────────────────────────────────────
  const answers = (kind: string, type: string, instead: Record<string, Record<string, unknown>> = {}) =>
    cfg.inspections.find((k) => k.id === kind)!.items
      .filter((i) => !i.applies_to || i.applies_to.includes(type))
      .map((i) => ({ item: i.id, result: 'ok', ...instead[i.id] }))
  const inspect = (number: string, x: Record<string, unknown>) => recordInspection(db, p, { ...signed, equipment_number: number, ...x } as Parameters<typeof recordInspection>[2])
  const checks = (work: string, type: string) =>
    cfg.assembly!.checks
      .filter((c) => (!c.applies_to || c.applies_to.includes(type)) && (!c.work || c.work.includes(work)))
      .map((c) => ({ check: c.id, result: 'done', ...(c.note_required ? { note: 'Checked and recorded on the job sheet.' } : {}) }))
  const crew = [
    { name: 'Blake Rigger', worker_number: 'E-202', role: 'rigger', briefed: true },
    { name: 'Drew Signal', worker_number: 'E-203', role: 'signal_person', briefed: true },
  ]
  const loadTest = { weights: 'Certified test weights, 12.5 t total.', test_load: '110% of rated load at 40 m radius', procedure: "Manufacturer's load test procedure, section 7.", result: 'pass' }

  const towerCrane = async (number: string, site: string, serial: string, up: number, watched: boolean) => {
    await registerEquipment(db, p, { ...signed, equipment_number: number, equipment_type: 'tower_crane', make: 'Example Towers', model: 'HT-180', serial_number: serial, description: `Hammerhead tower crane, ${site}` })
    const rust = { counterweight: { result: 'deficiency', note: 'Surface rust on counterweight slab 3, no section loss.', disposition: 'monitor' } }
    const pre = await inspect(number, { kind: 'pre_erection', inspected_on: d(up - 5), ...PAT, site, items: answers('pre_erection', 'tower_crane', watched ? rust : {}), summary: 'Components inspected in the yard before shipping.' })
    await recordAssembly(db, p, {
      ...signed,
      equipment_number: number,
      work: 'erecting',
      site,
      started_on: d(up - 2),
      completed_on: d(up),
      director_number: 'E-201',
      procedures: 'manufacturer',
      procedures_reviewed: true,
      configuration: '8 mast sections, 60 m jib, 4 counterweight slabs, free-standing at 42 m.',
      crew,
      checks: checks('erecting', 'tower_crane'),
      summary: 'Erected with the assist crane.',
    } as Parameters<typeof recordAssembly>[2])
    await inspect(number, { kind: 'post_erection', inspected_on: d(up + 1), ...PAT, site, items: answers('post_erection', 'tower_crane'), load_test: loadTest, summary: 'Plumb within tolerance.' })
    return pre
  }
  // TC-1: up 60 days, monthly 10 days ago, shift inspection this morning.
  const pre1 = await towerCrane('TC-1', 'Harbor Street Steel Erection', 'ET-18-0441', -60, true)
  await inspect('TC-1', {
    kind: 'monthly',
    inspected_on: d(-10),
    ...LOU,
    site: 'Harbor Street Steel Erection',
    items: answers('monthly', 'tower_crane'),
    monitored: [{ inspection_id: pre1, item: 'counterweight', note: 'Rust unchanged.', disposition: 'monitor' }],
  })
  await inspect('TC-1', { kind: 'shift', inspected_on: day, ...LOU, site: 'Harbor Street Steel Erection', items: answers('shift', 'tower_crane') })
  // TC-2: up 98 days, last monthly 66 days ago.
  await towerCrane('TC-2', 'South Pier Tower', 'ET-18-0502', -98, false)
  await inspect('TC-2', { kind: 'monthly', inspected_on: d(-66), ...LOU, site: 'South Pier Tower', items: answers('monthly', 'tower_crane') })

  const mobile = async (number: string, type: string, model: string, serial: string, description: string) => {
    await registerEquipment(db, p, { ...signed, equipment_number: number, equipment_type: type, make: 'Example Cranes', model, serial_number: serial, description })
  }
  // MC-204: monthly due in 3 days.
  await mobile('MC-204', 'telescopic_swing_cab', 'TS-40', 'EC-40-1187', '40-ton telescopic crane')
  await inspect('MC-204', { kind: 'annual', inspected_on: d(-200), ...PAT, items: answers('annual', 'telescopic_swing_cab') })
  await inspect('MC-204', { kind: 'monthly', inspected_on: addMonthsBack(d(3), 1), ...LOU, items: answers('monthly', 'telescopic_swing_cab') })
  // MC-310: a hydraulic leak found 2 days ago.
  await mobile('MC-310', 'telescopic_swing_cab', 'TS-60', 'EC-60-0218', '60-ton telescopic crane')
  await inspect('MC-310', { kind: 'annual', inspected_on: d(-150), ...PAT, items: answers('annual', 'telescopic_swing_cab') })
  const leak = await inspect('MC-310', {
    kind: 'monthly',
    inspected_on: d(-2),
    ...LOU,
    items: answers('monthly', 'telescopic_swing_cab', { pressure_lines: { result: 'deficiency', note: 'Hydraulic hose weeping at the boom hoist cylinder fitting.', disposition: 'hazard' } }),
    summary: 'Tagged out at the yard.',
  })
  // LC-150: in the yard.
  await mobile('LC-150', 'lattice_boom_crawler', 'LC-150', 'EC-150-0033', '150-ton lattice boom crawler')

  // ── today's assignments ───────────────────────────────────────────────────
  const assign = (equipment_number: string, worker_number: string, role: string, site?: string) =>
    assignCrane(db, p, { work_date: day, equipment_number, worker_number, role, site, recorded_by: SUPERVISOR })
  await assign('TC-1', 'E-201', 'operator', 'Harbor Street Steel Erection')
  await assign('TC-1', 'E-202', 'rigger', 'Harbor Street Steel Erection')
  await assign('TC-1', 'E-203', 'signal_person', 'Harbor Street Steel Erection')
  await assign('MC-204', 'E-206', 'operator', 'Riverside Rooftop Unit Lift')
  await assign('MC-204', 'E-205', 'rigger', 'Riverside Rooftop Unit Lift')
  await assign('MC-204', 'E-208', 'rigger', 'Riverside Rooftop Unit Lift')
  await assign('MC-310', 'E-207', 'operator', 'North Yard')
  const lc = await assign('LC-150', 'E-209', 'operator', 'Harbor Street Steel Erection')
  await cancelAssignment(db, p, { assignment_id: lc, reason: 'Crane stays in the yard; the pick moved to next week.', recorded_by: SUPERVISOR })
  // Stopped from rigging work yesterday, after the assignment was made.
  await evidence({ worker_number: 'E-208', program: 'qualified_rigger', kind: 'service_stopped', event_date: d(-1), summary: 'Taken off rigging work pending review of a dropped-load near miss.' })

  // ── tags and wind ─────────────────────────────────────────────────────────
  const zone = p.tenant.time_zone ?? 'UTC'
  const clock = (n: number, hours: number) => new Date(startOfDay(zone, d(n)).getTime() + hours * 3_600_000)
  const now = clock(0, 9)
  for (const [number, max_mph, source] of [
    ['TC-1', 45, 'Example Towers HT-180 operator manual, section 4.2 (in service)'],
    ['TC-2', 45, 'Example Towers HT-180 operator manual, section 4.2 (in service)'],
    ['MC-204', 30, 'Example Cranes TS-40 load chart, wind notes, page 2'],
    ['MC-310', 30, 'Example Cranes TS-60 load chart, wind notes, page 2'],
    ['LC-150', 35, 'Example Cranes LC-150 operator manual, section 3.7'],
  ] as const) {
    // Taken from the manuals when the cranes came onto the job, a month before the demo's day.
    await setWindLimit(db, p, { equipment_number: number, max_mph, source, recorded_by: SUPERVISOR, now: clock(-30, 10) })
  }
  await logWind(db, p, { equipment_number: 'TC-1', read_at: clock(0, 6.75), speed_mph: 18, gust_mph: 24, source: 'crane_anemometer', recorded_by: 'Lou Competent', now })
  await logWind(db, p, { equipment_number: 'MC-204', read_at: clock(0, 7.1), speed_mph: 22, gust_mph: 26, source: 'handheld', note: 'Read at the setup, roof level.', recorded_by: 'Morgan Operator', now })
  const old = await tagOut(db, p, { equipment_number: 'TC-1', tagged_at: clock(-20, 7.5), reason: 'Anti-two-block alarm does not sound when tested.', tag_location: 'Cab controls', tagged_by: 'Avery Director', recorded_by: 'Avery Director', now })
  await clearTag(db, p, { tag_id: old, what_was_done: 'Replaced the anti-two-block limit switch; tested three times, alarm and lockout work.', cleared_by: 'Pat Inspector', cleared_by_title: 'Crane Inspector', recorded_by: 'Pat Inspector', now: clock(-19, 10) })
  const rope = await tagOut(db, p, { equipment_number: 'LC-150', tagged_at: clock(-1, 15.5), reason: 'Boom hoist rope: broken wires at the drum end.', tag_location: 'Cab door and boom hoist drum', tagged_by: 'Jesse Operator', recorded_by: 'Jesse Operator', now })

  // ── load charts and lift plans ────────────────────────────────────────────
  const ts40 = await enterLoadChart(db, p, {
    equipment_number: 'MC-204',
    title: 'Main boom, full counterweight, outriggers fully extended, 360°',
    source: 'Example Cranes TS-40 load chart, page 4 (made-up figures)',
    entered_how: 'by_hand',
    rows: demoChart(582_400),
    entered_by: 'Lou Competent',
    recorded_by: 'Lou Competent',
    now: clock(-11, 15),
  })
  await checkLoadChart(db, p, { chart_id: ts40, result: 'matches', note: 'Every row read against the chart in the cab.', checked_by: 'Pat Inspector', checked_by_title: 'Crane Inspector', recorded_by: 'Pat Inspector', now: clock(-10, 10) })
  await enterLoadChart(db, p, {
    equipment_number: 'MC-310',
    title: 'Main boom, full counterweight, outriggers fully extended, 360°',
    source: 'Example Cranes TS-60 load chart, page 5 (made-up figures)',
    entered_how: 'by_hand',
    rows: demoChart(873_600),
    entered_by: 'Lou Competent',
    recorded_by: 'Lou Competent',
    now: clock(-11, 15),
  })
  const rooftop: LiftInputs = {
    equipment_number: 'MC-204',
    chart_id: ts40,
    lift_date: d(0),
    site: 'Riverside Rooftop Unit Lift',
    description: 'Rooftop air handling unit 1, set on its curb',
    load_lb: 7200,
    rigging_lb: 450,
    hook_block_lb: 650,
    boom_ft: 70,
    radius_ft: 48,
    personnel: false,
    multi_crane: false,
    support: 'outriggers',
    support_load_lb: 41_000,
    support_load_source: 'Example Cranes TS-40 outrigger load table, page 9 (made up)',
    mat_length_ft: 4,
    mat_width_ft: 4,
    allowable_psf: 4000,
    setup_support: 'outriggers_full',
    counterweight_lb: 13_200,
    allowable_source: 'soils report for 410 River Road, page 6 (made up)',
    power_lines: 'clearance',
    line_kv: 13.8,
    utility_confirmed_by: 'the utility dispatcher, ticket 5521 (made up)',
    closest_ft: 28,
    measures: 'Planning meeting at the setup; dedicated spotter on the street side; warning line on the ground at 20 ft',
  }
  const statement = 'I planned this lift and the figures in it are from the records named.'
  const today = await planLift(db, p, { inputs: rooftop, planned_by: 'Lou Competent', attestation: statement, recorded_by: 'Lou Competent', now: clock(-1, 10) })
  await approveLiftPlan(db, p, { plan_id: today.id, approved_by: SUPERVISOR, approved_by_title: 'Safety Director', note: 'Reviewed with the crew lead at the site.', recorded_by: SUPERVISOR, now: clock(-1, 14) })
  await planLift(db, p, {
    inputs: { ...rooftop, lift_date: d(1), description: 'Rooftop air handling unit 2, set on its curb', load_lb: 6900 },
    planned_by: 'Lou Competent',
    attestation: statement,
    recorded_by: 'Lou Competent',
    now: clock(0, 8),
  })

  // ── this morning's lift briefings ─────────────────────────────────────────
  const all = (na: string[] = []) => Object.fromEntries(cfg.lift_briefing!.topics.map((t) => [t.id, na.includes(t.id) ? 'not_applicable' : 'covered']))
  const leaderStatement = 'I led this briefing and covered what is marked covered.'
  const tc1 = await holdBriefing(db, p, {
    equipment_number: 'TC-1',
    briefing_date: day,
    led_by: 'Avery Director',
    led_by_title: 'Operator',
    topics: all(['the_lift', 'ground', 'power_lines', 'personnel']),
    note: 'Steel picks for level 6. No planned lift today; each pick is under 40% of the chart.',
    attestation: leaderStatement,
    recorded_by: 'Avery Director',
    today: day,
    now: clock(0, 6.9),
  })
  const byLeader = (briefing_id: string, leader: string, worker_number: string, role: string, at: number) =>
    signIn(db, p, { briefing_id, person_name: '', worker_number, role, signed_how: 'by_leader', statement: SIGN_IN_STATEMENT.by_leader, recorded_by: leader, on: day, now: clock(0, at) })
  await byLeader(tc1, 'Avery Director', 'E-201', 'operator', 6.95)
  await byLeader(tc1, 'Avery Director', 'E-202', 'rigger', 6.97)
  const mc204 = await holdBriefing(db, p, {
    equipment_number: 'MC-204',
    briefing_date: day,
    led_by: 'Lou Competent',
    led_by_title: 'Lift Supervisor',
    topics: all(['personnel']),
    note: 'Walked the street side with the spotter; warning line set at 20 ft.',
    attestation: leaderStatement,
    recorded_by: 'Lou Competent',
    today: day,
    now: clock(0, 7.25),
  })
  await byLeader(mc204, 'Lou Competent', 'E-206', 'operator', 7.3)
  await byLeader(mc204, 'Lou Competent', 'E-205', 'rigger', 7.32)
  try {
    await signIn(db, p, { briefing_id: mc204, person_name: 'Casey Rigger', worker_number: 'E-208', role: 'rigger', signed_how: 'own_account', statement: SIGN_IN_STATEMENT.own_account, recorded_by: 'Casey Rigger', on: day, now: clock(0, 7.35) })
  } catch (e) {
    if (!(e instanceof SignInRefused)) throw e
  }
  await signIn(db, p, {
    briefing_id: mc204,
    person_name: 'Quinn Roofer',
    employer: 'Example Roofing (made up)',
    role: 'in_area',
    signed_how: 'by_leader',
    statement: SIGN_IN_STATEMENT.by_leader,
    recorded_by: 'Lou Competent',
    on: day,
    now: clock(0, 7.4),
  })

  // ── corrective actions ────────────────────────────────────────────────────
  const raise = (on: number, hour: number, x: Omit<Parameters<typeof raiseAction>[2], 'raised_on' | 'today' | 'now'>) =>
    raiseAction(db, p, { ...x, raised_on: d(on), today: d(on), now: clock(on, hour) })
  const update = (action_id: string, on: number, hour: number, x: Omit<Parameters<typeof updateAction>[2], 'action_id' | 'on' | 'today' | 'now'>) =>
    updateAction(db, p, { ...x, action_id, on: d(on), today: d(on), now: clock(on, hour) })
  const hose = await raise(-2, 15, {
    raised_by: 'Lou Competent',
    source_kind: 'deficiency',
    source_id: `${leak}:pressure_lines`,
    finding: 'Hydraulic hose weeping at the boom hoist cylinder fitting.',
    action: 'Replace the hose and its fitting; run the boom hoist under load and check for leaks.',
    owner: 'Jesse Operator',
    due_on: d(-1),
    recorded_by: 'Lou Competent',
  })
  await update(hose, -1, 9, { kind: 'progress', note: 'Hose ordered from the dealer; it arrives tomorrow.', by_name: 'Jesse Operator', recorded_by: SUPERVISOR })
  const hoist = await raise(-1, 16, {
    raised_by: SUPERVISOR,
    source_kind: 'tag',
    source_id: rope,
    finding: 'Boom hoist rope has broken wires at the drum end.',
    recorded_by: SUPERVISOR,
  })
  await update(hoist, -1, 16.2, { kind: 'assigned', owner: 'Pat Inspector', due_on: d(2), action: 'Replace the boom hoist rope; inspect the drum and sheaves before the crane is used.', by_name: SUPERVISOR, recorded_by: SUPERVISOR })
  const rust = await raise(-10, 11, {
    raised_by: 'Lou Competent',
    source_kind: 'deficiency',
    source_id: `${pre1}:counterweight`,
    finding: 'Surface rust on counterweight slab 3, no section loss.',
    action: 'Wire-brush and paint slab 3; check it again at the next monthly inspection.',
    owner: 'Avery Director',
    due_on: d(4),
    recorded_by: 'Lou Competent',
    photos: [{ bytes: drawnSlab('rusted'), caption: 'Made up: a drawing standing in for a photo of slab 3 with surface rust.' }],
  })
  await update(rust, -1, 16, {
    kind: 'done',
    note: 'Brushed to bare metal and painted with two coats of primer.',
    by_name: 'Avery Director',
    recorded_by: SUPERVISOR,
    photos: [{ bytes: drawnSlab('painted'), caption: 'Made up: a drawing standing in for a photo of slab 3 painted.' }],
  })
  const switchCheck = await raise(-19, 11, {
    raised_by: 'Pat Inspector',
    source_kind: 'tag',
    source_id: old,
    finding: "TC-1's anti-two-block limit switch failed in service.",
    action: "Check TC-2's anti-two-block switch, which is from the same batch.",
    owner: 'Lou Competent',
    due_on: d(-12),
    recorded_by: 'Pat Inspector',
  })
  await update(switchCheck, -15, 11, { kind: 'done', note: "TC-2's switch tested: it worked, but it is from the same batch, so it was replaced too.", by_name: 'Lou Competent', recorded_by: 'Lou Competent' })
  await update(switchCheck, -14, 9, { kind: 'verified', note: 'Saw the new switch fitted and tested it three times myself.', by_name: 'Pat Inspector', by_title: 'Crane Inspector', recorded_by: 'Pat Inspector' })
  await raise(0, 7.5, {
    raised_by: 'Casey Rigger',
    equipment_number: 'MC-204',
    source_kind: 'observation',
    finding: 'Two of the tag lines in the Riverside gang box are frayed.',
    recorded_by: 'Casey Rigger',
  })

  // ── mobile crane set-ups and device faults ────────────────────────────────
  if (cfg.setups) {
    const met = (notes: Record<string, string> = {}) => setupChecksFor(cfg, 'telescopic_swing_cab').map((c) => ({ id: c.id, met: true, note: notes[c.id] ?? null }))
    const garage = await recordSetup(db, p, {
      equipment_number: 'MC-204',
      site: 'Oak Street Garage (made up)',
      set_up_at: clock(-6, 7),
      set_up_by: 'Morgan Operator',
      support: 'outriggers_full',
      mats: 'Four 4 ft x 4 ft composite outrigger mats',
      counterweight_lb: 13_200,
      mat_length_ft: 4,
      mat_width_ft: 4,
      checks: met(),
      recorded_by: 'Lou Competent',
      now: clock(-6, 7.2),
    })
    await endSetup(db, p, { setup_id: garage, ended_at: clock(-3, 16), ended_by: 'Morgan Operator', note: 'Rigged down and moved to the yard.', recorded_by: 'Lou Competent', now: clock(-3, 16.2) })
    await recordSetup(db, p, {
      equipment_number: 'MC-204',
      site: 'Riverside Rooftop Unit Lift',
      set_up_at: clock(0, 6.6),
      set_up_by: 'Morgan Operator',
      support: 'outriggers_full',
      mats: 'Four 4 ft x 4 ft composite outrigger mats on compacted gravel',
      counterweight_lb: 13_200,
      mat_length_ft: 4,
      mat_width_ft: 4,
      checks: met({
        hazards_below: 'Site plan from the general contractor (made up): no vaults or tanks under the set-up; storm line 15 ft east, outside the outrigger footprint.',
        power_lines: 'Service drop on the north side of the building; the boom works south of it and 20 ft is kept, flagged on the roof edge.',
      }),
      note: 'Set up for the rooftop unit lift.',
      recorded_by: 'Lou Competent',
      now: clock(0, 6.8),
    })
  }
  if (cfg.devices) {
    // Each crane surveyed a month ago: when it was made, how it is built, and each device on it fitted.
    const survey = async (number: string, type: string, made: string, yes: string[]) => {
      const answers = questionsFor(cfg, type).map((q) => ({ id: q.id, yes: yes.includes(q.id) }))
      const surveyed = { id: '', equipment_number: number, surveyed_on: d(-30), surveyed_by: '', made, answers, devices: [], note: null, recorded_at: '', recorded_by: '' }
      const devices = devicesOnCrane(cfg, type, surveyed).filter((x) => x.on_crane).map((x) => ({ id: x.device.id, fitted: true }))
      await recordFitment(db, p, { equipment_number: number, surveyed_on: d(-30), surveyed_by: 'Pat Inspector', made, answers, devices, note: 'Surveyed against the manufacturer\'s manual (made up) and the crane itself.', attested: true, today: d(-30), recorded_by: 'Pat Inspector' })
    }
    await survey('LC-150', 'lattice_boom_crawler', '2008', ['foot_pedal_brakes', 'jib', 'over_6000'])
    await survey('MC-204', 'telescopic_swing_cab', '2016-04', ['hydraulic_jacks', 'outriggers', 'drum_hidden', 'over_6000'])
    await survey('MC-310', 'telescopic_swing_cab', '2019-09', ['hydraulic_jacks', 'outriggers', 'over_6000'])
    for (const number of ['TC-1', 'TC-2']) await survey(number, 'tower_crane', number === 'TC-1' ? '2018' : '2014', ['trolley', 'hydraulic_system', 'hydraulic_cylinders'])
    const drum = await reportFault(db, p, {
      equipment_number: 'MC-204',
      device: 'drum_rotation',
      found_at: clock(-5, 8),
      what: 'The drum rotation indicator in the cab does not light.',
      measures: 'The operator watches the hoist drum in the cab mirror, and the signal person calls out drum movement on each lift.',
      reported_by: 'Morgan Operator',
      recorded_by: 'Lou Competent',
      now: clock(-5, 8.5),
    })
    await faultStep(db, p, { fault_id: drum, kind: 'parts_ordered', happened_on: d(-4), note: 'Indicator sender ordered from the dealer (made up), order 55-1021.', by_name: 'Lou Competent', by_title: 'Lift Supervisor', today: d(-4), recorded_by: 'Lou Competent' })
    const a2b = await reportFault(db, p, {
      equipment_number: 'MC-310',
      device: 'anti_two_block',
      found_at: clock(-20, 9),
      what: 'Anti two-block alarm does not sound when the weight is lifted by hand.',
      measures: 'A signal person posted on every lift to watch the clearance between the block and the boom tip; no hoisting without them.',
      reported_by: 'Riley Operator',
      recorded_by: 'Pat Inspector',
      now: clock(-20, 9.5),
    })
    await faultStep(db, p, { fault_id: a2b, kind: 'repaired', happened_on: d(-17), note: 'Replaced the anti two-block switch and its cable; tested it three times with the weight lifted by hand.', by_name: 'Pat Inspector', by_title: 'Crane Inspector', today: d(-17), recorded_by: 'Pat Inspector' })
  }
}

/**
 * A made-up load chart: capacity falling as the radius grows and the boom gets
 * longer, out to nine tenths of the boom length. Its figures are no
 * manufacturer's.
 */
function demoChart(moment: number): ChartRow[] {
  const rows: ChartRow[] = []
  for (const boom_ft of [38, 54, 70, 86, 102]) {
    for (const radius_ft of [10, 12, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 70, 80, 90]) {
      if (radius_ft > boom_ft * 0.9) continue
      const capacity = (moment * (1 - 0.004 * (boom_ft - 70))) / (radius_ft + 6)
      rows.push({ boom_ft, radius_ft, capacity_lb: Math.min(Math.round(capacity / 50) * 50, Math.round(moment / 7.28 / 50) * 50) })
    }
  }
  return rows
}

/** The same day of the month, `n` months earlier (or the month's last day). */
function addMonthsBack(day: string, n: number): string {
  const [y, m, dd] = day.split('-').map(Number) as [number, number, number]
  const first = new Date(Date.UTC(y, m - 1 - n, 1))
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(dd, last))).toISOString().slice(0, 10)
}

/**
 * A second, smaller made-up company in the same database: one crane and one
 * operator. It is there to show that each company sees only its own records.
 */
export async function seedSecondCompany(db: Db, p: Scope, day: string): Promise<void> {
  const d = (n: number) => addDays(day, n)
  const cfg = p.vertical.equipment_records!
  const tenantId = p.tenant.tenant_id
  await syncVertical(db, p.vertical)
  await syncTenant(db, p.tenant)
  await held.asTenant(db, { tenant_id: tenantId }, () =>
    db.query('insert into worker (tenant_id, vertical_id, worker_number, display_name) values ($1, $2, $3, $4)', [tenantId, p.vertical.identity.vertical_id, 'K-1', 'Kai Operator']),
  )
  await held.enrolCertificationHolder(db, p, { worker_number: 'K-1', recorded_by: 'Kim Owner' })
  await held.designate(db, p, { kind: 'qualified_crane_inspector', person_name: 'Kim Owner', title: 'Owner', designated_on: d(-400), note: 'Owner; crane inspector certification (made up).', recorded_by: 'Kim Owner', recorded_at: `${d(-400)}T14:00:00Z` })
  const s = { attestation: 'I certify that this entry is true and that I made it.', recorded_by: 'Kim Owner' }
  await registerEquipment(db, p, { ...s, equipment_number: 'MC-11', equipment_type: 'telescopic_fixed_cab', make: 'Example Cranes', model: 'TF-30', description: '30-ton boom truck' })
  const answers = (kind: string) =>
    cfg.inspections.find((k) => k.id === kind)!.items.filter((i) => !i.applies_to || i.applies_to.includes('telescopic_fixed_cab')).map((i) => ({ item: i.id, result: 'ok' }))
  for (const [kind, on] of [['annual', d(-90)], ['monthly', d(-5)]] as const) {
    await recordInspection(db, p, { ...s, equipment_number: 'MC-11', kind, inspected_on: on, inspected_by: 'Kim Owner', items: answers(kind) } as Parameters<typeof recordInspection>[2])
  }
}

/**
 * Where the demo's people are reminded, entered once their accounts exist.
 * The addresses are made up: example.com is kept for examples, and 555-0100
 * to 555-0199 are numbers kept for fiction. Drew has none, so the screen shows
 * someone who cannot be reached.
 */
export async function seedDemoContacts(db: Db, p: Scope, now?: Date): Promise<void> {
  const people = await loadPeople(db, p.tenant.tenant_id)
  const who = (name: string) => people.find((x) => x.name === name)!
  const by = (name: string) => ({ recorded_by: who(name).name, recorder_id: who(name).account_id! })
  const entries: [string, 'email' | 'text', string, string][] = [
    [SUPERVISOR, 'email', 'sam.supervisor@example.com', SUPERVISOR],
    [SUPERVISOR, 'text', '(202) 555-0100', SUPERVISOR],
    ['Pat Inspector', 'email', 'pat.inspector@example.com', 'Pat Inspector'],
    ['Casey Rigger', 'email', 'casey.rigger@example.com', 'Casey Rigger'],
    ['Casey Rigger', 'text', '(202) 555-0108', 'Casey Rigger'],
    ['Riley Operator', 'email', 'riley.operator@example.com', SUPERVISOR],
    ['Jesse Operator', 'email', 'jesse.operator@example.com', SUPERVISOR],
    ['Jesse Operator', 'text', '(202) 555-0109', SUPERVISOR],
    ['Morgan Operator', 'email', 'morgan.operator@example.com', SUPERVISOR],
  ]
  for (const [name, channel, address, recorder] of entries) {
    await recordContact(db, p, { person_key: who(name).key, channel, address, ...by(recorder), told_me: recorder !== name, now })
  }
}
