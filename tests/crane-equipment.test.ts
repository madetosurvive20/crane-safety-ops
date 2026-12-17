import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ADAPTERS } from '../src/compliance/registry.ts'
import { ConfigError } from '../src/config/errors.ts'
import type { Db } from '../src/db/client.ts'
import { loadEquipmentFiles, recordAssembly, recordInspection, registerEquipment } from '../src/db/equipment.ts'
import { exportHeld } from '../src/db/exports.ts'
import * as held from '../src/db/held.ts'
import { syncTenant, syncVertical } from '../src/db/sync.ts'
import { addMonths } from '../src/export/dates.ts'
import { equipmentStanding } from '../src/equipment/records.ts'
import { initPlatform } from '../src/startup.ts'
import { platformDb } from './db-support.ts'
import { pdfLines, verticalsWith } from './export-support.ts'
import { boot } from './support.ts'

/**
 * A tower crane's own record at the fictional Pilot Lift & Rigging Co.
 * (tenants/pilot-crane.json): the inspection before it goes up
 * (29 CFR 1926.1435(f)(2)), the erecting job under a certified A/D director
 * (1926.1404), the inspection and load test after it goes up (1926.1412(c),
 * 1926.1435(f)(3)), the monthly inspection (1926.1412(e)), a hazard that takes
 * it out of service and the repair that returns it (1926.1412(b)), a climb,
 * and the print. What each record must answer is in verticals/construction.json.
 */

const SLOW = 60_000
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const cfg = p.vertical.equipment_records!
const signed = { attestation: 'I certify that this entry is true and that I made it.', recorded_by: 'Sam Supervisor' }
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)

let db: Db
const evidence = (e: Record<string, unknown>) => held.recordEvidence(db, p, { ...signed, result: 'pass', summary: 'On the record.', ...e } as Parameters<typeof held.recordEvidence>[2])
const decide = (d: Record<string, unknown>) => held.recordDecision(db, p, { ...signed, decision: 'certified', ...d } as Parameters<typeof held.recordDecision>[2])
const file = async (number = 'TC-1') => (await loadEquipmentFiles(db, 'pilot_lift', { equipment_numbers: [number] }))[0]!
const standing = async (asOf: string, number = 'TC-1') => equipmentStanding(cfg, await file(number), asOf)
const inspect = (d: Record<string, unknown>) => recordInspection(db, p, { ...signed, equipment_number: 'TC-1', ...d } as Parameters<typeof recordInspection>[2])
const assemble = (d: Record<string, unknown>) => recordAssembly(db, p, { ...signed, equipment_number: 'TC-1', ...d } as Parameters<typeof recordAssembly>[2])

/** Every item a kind of inspection asks on a tower crane, answered "ok", with the answers given instead. */
const answers = (kind: string, instead: Record<string, Record<string, unknown>> = {}, type = 'tower_crane') =>
  cfg.inspections.find((k) => k.id === kind)!.items
    .filter((i) => !i.applies_to || i.applies_to.includes(type))
    .map((i) => ({ item: i.id, result: 'ok', ...instead[i.id] }))

const PAT = { inspected_by: 'Pat Inspector', inspector_title: 'Crane Inspector', site: 'Harbor Street tower' }
const LOU = { inspected_by: 'Lou Competent', inspector_title: 'Lift Supervisor', site: 'Harbor Street tower' }

/** Every check that applies to this work on a tower crane, done, with a note where one is asked. */
const checks = (work: string, leave: string[] = []) =>
  cfg.assembly!.checks
    .filter((c) => (!c.applies_to || c.applies_to.includes('tower_crane')) && (!c.work || c.work.includes(work)) && !leave.includes(c.id))
    .map((c) => ({ check: c.id, result: 'done', ...(c.note_required ? { note: 'Checked and recorded on the job sheet.' } : {}) }))

const crew = [
  { name: 'Blake Rigger', worker_number: 'E-202', role: 'rigger', briefed: true },
  { name: 'Drew Signal', worker_number: 'E-203', role: 'signal_person', briefed: true },
  { name: 'Quinn Helper', role: 'crew', briefed: true },
]
const erecting = {
  work: 'erecting',
  site: 'Harbor Street tower, 400 Harbor Street',
  started_on: '2026-09-08',
  completed_on: '2026-09-10',
  director_number: 'E-201',
  procedures: 'manufacturer',
  procedures_reviewed: true,
  configuration: '8 mast sections, 60 m jib, 4 counterweight slabs, free-standing at 42 m.',
  crew,
  checks: checks('erecting'),
  summary: 'Erected with the assist crane on the east pad.',
}

beforeAll(async () => {
  db = await platformDb()
  await syncVertical(db, p.vertical)
  await syncTenant(db, p.tenant)
  for (const [number, name] of [['E-201', 'Avery Director'], ['E-202', 'Blake Rigger'], ['E-203', 'Drew Signal'], ['E-204', 'Quinn Helper'], ['E-205', 'Sky Hoister']]) {
    await db.query("insert into worker (tenant_id, vertical_id, worker_number, display_name) values ('pilot_lift', 'construction', $1, $2)", [number, name])
    await held.enrolCertificationHolder(db, p, { worker_number: number!, recorded_by: 'Sam Supervisor' })
  }
  await held.designate(db, p, { kind: 'certificate_signer', person_name: 'Sam Supervisor', title: 'Safety Director', designated_on: '2025-01-01', recorded_by: 'Sam Supervisor' })
  await held.designate(db, p, { kind: 'qualified_crane_inspector', person_name: 'Pat Inspector', title: 'Crane Inspector', designated_on: '2026-01-05', recorded_by: 'Sam Supervisor' })
  await held.designate(db, p, { kind: 'competent_crane_inspector', person_name: 'Lou Competent', title: 'Lift Supervisor', designated_on: '2026-01-05', recorded_by: 'Sam Supervisor' })

  // The A/D director, certified for tower cranes.
  const director = { worker_number: 'E-201', program: 'ad_director' }
  const tower = { type: 'tower_crane', equipment: 'Example Towers HT-180, hammerhead' }
  await evidence({ ...director, kind: 'ad_procedures_training', event_date: '2026-06-01', conducted_by: 'Sam Trainer', details: { ...tower, procedures: 'manufacturer' } })
  await evidence({ ...director, kind: 'ad_experience', event_date: '2026-06-02', details: { type: 'tower_crane', jobs: 'Eight tower crane erections and three climbs.' } })
  await evidence({ ...director, kind: 'ad_assessment', event_date: '2026-06-05', conducted_by: 'Lee Evaluator', details: { ...tower, tasks: 'Directed an erection: briefing, blocking, counterweight sequence.' } })
  await evidence({ ...director, kind: 'competent_person_authorization', event_date: '2026-06-05', conducted_by: 'Sam Supervisor', details: { scope: 'Stop any erecting, climbing or dismantling work.' } })
  await decide({ ...director, service_class: 'tower_crane', decision_date: '2026-06-06', expires_on: '2028-06-05' })
  // A rigger qualified for assembly work, and one qualified for hoisting only.
  for (const [number, work] of [['E-202', 'assembly_disassembly'], ['E-205', 'hoisting']]) {
    await evidence({ worker_number: number, program: 'qualified_rigger', kind: 'training', event_date: '2026-05-01', conducted_by: 'Sam Trainer' })
    await evidence({ worker_number: number, program: 'qualified_rigger', kind: 'rigging_demonstration', event_date: '2026-05-02', conducted_by: 'Lee Evaluator', details: { type: work, tasks: 'Rigged mast sections and a jib section.' } })
    await decide({ worker_number: number, program: 'qualified_rigger', service_class: work, decision_date: '2026-05-03', expires_on: '2029-05-02' })
  }
  // A signal person.
  for (const kind of ['signal_test_written', 'signal_test_practical']) {
    await evidence({ worker_number: 'E-203', program: 'signal_person', kind, event_date: '2026-05-04', conducted_by: 'Lee Evaluator', details: { type: 'hand_signals', evaluator: 'third_party' } })
  }
  await decide({ worker_number: 'E-203', program: 'signal_person', service_class: 'hand_signals', decision_date: '2026-05-05', expires_on: '2029-05-04' })
}, SLOW)
afterAll(() => db.close())

describe('a tower crane on record (29 CFR 1926 Subpart CC)', () => {
  it('is registered as one of the types the company keeps, and its record is written once', async () => {
    expect(await refused(registerEquipment(db, p, { ...signed, equipment_number: 'X-1', equipment_type: 'mobile_crane' }))).toBe(
      '"mobile_crane" is not a type of crane kept (types: lattice_boom_crawler, lattice_boom_truck, telescopic_swing_cab, telescopic_fixed_cab, tower_crane, self_erecting_tower_crane, articulating_boom). Nothing was recorded.',
    )
    await registerEquipment(db, p, { ...signed, equipment_number: 'TC-1', equipment_type: 'tower_crane', make: 'Example Towers', model: 'HT-180', serial_number: 'ET-18-0441', description: 'Hammerhead tower crane' })
    await expect(registerEquipment(db, p, { ...signed, equipment_number: 'TC-1', equipment_type: 'tower_crane' })).rejects.toThrow()
    expect((await file()).equipment).toMatchObject({ number: 'TC-1', type: 'tower_crane', make: 'Example Towers', model: 'HT-180', serial_number: 'ET-18-0441' })
    // Down until something puts it up: no periodic inspection is owed on a crane in the yard.
    expect(await standing('2026-08-01')).toMatchObject({ usable: false, up: false, reasons: ['Not up: no erecting on record puts it up.'], periodic: [] })
  })

  it('takes an inspection only from a person designated for it that day, answering every item once', async () => {
    const refusedWith = await refused(inspect({ kind: 'pre_erection', inspected_on: '2026-09-01', ...LOU, items: answers('pre_erection').filter((a) => a.item !== 'base') }))
    expect(refusedWith).toContain('A pre-erection inspection of components is made by a person designated, on the day, as one of: qualified crane inspector, and Lou Competent is not designated so on 2026-09-01 (29 CFR 1926.1435(f)(2))')
    expect(refusedWith).toContain('Foundation anchors, base sections or undercarriage is not answered')
    expect(refusedWith).toMatch(/Nothing was recorded\.$/)
    // A deficiency says what it is and what is decided about it; a pre-erection inspection may decide to watch it.
    expect(await refused(inspect({ kind: 'pre_erection', inspected_on: '2026-09-01', ...PAT, items: answers('pre_erection', { counterweight: { result: 'deficiency' } }) }))).toBe(
      'Counterweight and ballast blocks: the deficiency found is not described; Counterweight and ballast blocks: the record does not say whether the deficiency is not a hazard, or to be watched in later inspections, or a hazard (out of service until corrected). Nothing was recorded.',
    )
    // A monthly inspection is not made on a crane that is not up, and a post-assembly one is not made on a tower crane.
    expect(await refused(inspect({ kind: 'post_assembly', inspected_on: '2026-09-01', ...PAT, items: answers('post_assembly') }))).toBe('A post-assembly inspection is not made on a tower crane, not self-erecting. Nothing was recorded.')
    await inspect({
      kind: 'pre_erection',
      inspected_on: '2026-09-01',
      ...PAT,
      items: answers('pre_erection', { counterweight: { result: 'deficiency', note: 'Surface rust on counterweight slab 3, no section loss.', disposition: 'monitor' } }),
      summary: 'Components inspected in the yard before shipping.',
    })
    expect((await file()).inspections).toHaveLength(1)
    expect((await standing('2026-09-02')).open).toMatchObject([{ status: 'monitor', ref: { item: 'counterweight' } }])
  })

  it('takes an erecting job only under a certified A/D director, with a briefed crew certified for their roles, and every check that applies answered', async () => {
    const bad = await refused(
      assemble({
        ...erecting,
        director_number: 'E-204',
        crew: [{ ...crew[0], briefed: false }, { name: 'Sky Hoister', worker_number: 'E-205', role: 'rigger', briefed: true }],
        checks: checks('erecting', ['foundation', 'wind_weather']),
      }),
    )
    expect(bad.split('; ')).toEqual([
      'Quinn Helper (E-204) cannot direct this work as A/D director: no A/D director, tower crane: erecting, climbing and dismantling on record on 2026-09-08',
      'Blake Rigger is not recorded as instructed before the work began (29 CFR 1926.1404(d))',
      'Sky Hoister (E-205) cannot be on the crew as rigger: no Qualified rigger, rigging for crane assembly and disassembly on record on 2026-09-08',
      "Wind speed and weather within the manufacturer's limits: the maximum allowed and the speed measured is not answered (29 CFR 1926.1404(h)(12), and for tower cranes 1926.1435(b)(4)(iii))",
      'Foundation and structural supports designed by the manufacturer or a registered professional engineer, and verified as built: name the design and who verified it is not answered (29 CFR 1926.1435(b)(3) and (b)(4)(i)). Nothing was recorded.',
    ])
    // A crane with no pre-erection inspection on record is not erected, and a director certified for a tower crane does not direct a self-erecting one.
    await registerEquipment(db, p, { ...signed, equipment_number: 'SE-1', equipment_type: 'self_erecting_tower_crane', make: 'Example Towers', model: 'SE-30' })
    const selfErecting = await refused(recordAssembly(db, p, { ...signed, ...erecting, equipment_number: 'SE-1', checks: [] } as Parameters<typeof recordAssembly>[2]))
    expect(selfErecting).toContain('Avery Director (E-201) cannot direct this work as A/D director: no A/D director, self-erecting tower crane: erecting and dismantling on record on 2026-09-08')
    expect(selfErecting).toContain('a pre-erection inspection of components is made before erecting (29 CFR 1926.1435(f)(2)), and there is none on record on or before 2026-09-08')
    // Procedures neither reviewed nor used before.
    expect(await refused(assemble({ ...erecting, procedures_reviewed: false }))).toBe(
      'The A/D director reviews the procedures before the work begins, unless the director understands them and has used them before on this type and configuration of equipment, and the record says neither (29 CFR 1926.1404(c)). Nothing was recorded.',
    )
    await assemble(erecting)
    // Up now, and not to be put up a second time.
    expect(await refused(assemble({ ...erecting, started_on: '2026-09-12', completed_on: '2026-09-12' }))).toBe('The crane is already up (erecting completed 2026-09-10). Nothing was recorded.')
  })

  it('is not to be used after it goes up until the post-erection inspection and its load test are on record', async () => {
    const after = await standing('2026-09-10')
    expect(after.up).toBe(true)
    expect(after.reasons).toEqual([expect.stringMatching(/^Not to be used until the post-erection inspection and load test after the erecting completed 2026-09-10 \(29 CFR 1926\.1412\(c\)/)])
    expect(await refused(inspect({ kind: 'post_erection', inspected_on: '2026-09-11', ...PAT, items: answers('post_erection') }))).toBe(
      'A post-erection inspection and load test records the load test: the weights used, the test load, the procedure followed and the result (29 CFR 1926.1412(c) and 1926.1435(f)(3)). Nothing was recorded.',
    )
    const loadTest = { weights: 'Certified test weights, 12.5 t total, scale ticket 4471.', test_load: '110% of rated load at 40 m radius', procedure: "Manufacturer's load test procedure, section 7.", result: 'pass' }
    // A load test with no result is not a load test on record.
    expect(await refused(inspect({ kind: 'post_erection', inspected_on: '2026-09-11', ...PAT, items: answers('post_erection'), load_test: { ...loadTest, result: '' } }))).toMatch(/^A post-erection inspection and load test records the load test/)
    await inspect({ kind: 'post_erection', inspected_on: '2026-09-11', ...PAT, items: answers('post_erection'), load_test: loadTest, summary: 'Plumb within tolerance.' })
    const ready = await standing('2026-09-11')
    expect(ready.usable).toBe(true)
    // The periodic inspections run from the day it went up.
    expect(ready.periodic.map((x) => [x.kind.id, x.last, x.due_on])).toEqual([['monthly', null, '2026-10-10'], ['annual', null, '2027-09-10']])
    expect(ready.notes).toEqual(['1 deficiency is being watched on this crane.'])
  })

  it('checks a watched deficiency again at the monthly inspection, and a hazard takes the crane out of service until a repair is recorded', async () => {
    const preErection = (await file()).inspections.find((i) => i.kind === 'pre_erection')!
    const tieIn = { tie_ins: { result: 'deficiency', note: 'Tie-in collar bolt missing at level 12.', disposition: 'hazard' } }
    expect(await refused(inspect({ kind: 'monthly', inspected_on: '2026-10-05', ...LOU, items: answers('monthly', tieIn) }))).toBe(
      'Counterweight and ballast blocks, found 2026-09-01 in the pre-erection inspection of components and being watched, is checked again in this monthly inspection (29 CFR 1926.1412(e), and for tower cranes also 1926.1435(f)(4)). Nothing was recorded.',
    )
    // Checked again, it is still to be watched or is now a hazard: the record says which.
    expect(await refused(inspect({ kind: 'monthly', inspected_on: '2026-10-05', ...LOU, items: answers('monthly', tieIn), monitored: [{ inspection_id: preErection.id, item: 'counterweight', note: 'Rust unchanged.' }] }))).toBe(
      'Counterweight and ballast blocks (found 2026-09-01): says whether it is still to be watched or is now a hazard. Nothing was recorded.',
    )
    const monthly = await inspect({
      kind: 'monthly',
      inspected_on: '2026-10-05',
      ...LOU,
      items: answers('monthly', tieIn),
      monitored: [{ inspection_id: preErection.id, item: 'counterweight', note: 'Rust unchanged since the pre-erection inspection.', disposition: 'monitor' }],
    })
    const out = await standing('2026-10-06')
    expect(out.usable).toBe(false)
    expect(out.reasons).toEqual([expect.stringMatching(/^Out of service: .* \(found 2026-10-05, monthly inspection\) is a hazard until corrected and recorded in an inspection after repair or adjustment\.$/)])
    // No climbing on a crane with a hazard open.
    expect(await refused(assemble({ ...erecting, work: 'climbing', started_on: '2026-10-06', completed_on: '2026-10-06', checks: checks('climbing') }))).toBe(
      'Uppermost tie-in, braces, floor supports and floor wedges where the crane is supported by the structure (1926.1435(f)(4)(ii)), found 2026-10-05 in the monthly inspection, is a hazard not yet corrected: the crane is out of service. Nothing was recorded.',
    )
    // A repair inspection says what it corrects, and only what is open.
    expect(await refused(inspect({ kind: 'repair', inspected_on: '2026-10-07', ...PAT, items: answers('repair') }))).toBe('An inspection after repair or adjustment names the deficiencies it found corrected, and this one names none. Nothing was recorded.')
    expect(await refused(inspect({ kind: 'monthly', inspected_on: '2026-10-07', ...LOU, items: answers('monthly'), corrects: [{ inspection_id: monthly, item: 'tie_ins', note: 'x' }] }))).toMatch(/a monthly inspection does not record a correction \(a correction is recorded in an inspection after repair or adjustment\)\. Nothing was recorded\.$/)
    await inspect({ kind: 'repair', inspected_on: '2026-10-07', ...PAT, items: answers('repair'), corrects: [{ inspection_id: monthly, item: 'tie_ins', note: 'Bolt replaced to the manufacturer\'s torque.' }] })
    const back = await standing('2026-10-07')
    expect(back.usable).toBe(true)
    expect(back.open).toMatchObject([{ ref: { item: 'counterweight' }, status: 'monitor' }])
    expect(back.periodic.find((x) => x.kind.id === 'monthly')).toMatchObject({ last: '2026-10-05', due_on: '2026-11-05', overdue: false })
    // A month on with no monthly inspection, it is overdue.
    expect((await standing('2026-11-06')).reasons).toEqual([expect.stringMatching(/^Monthly inspection overdue since 2026-11-05 \(/)])
    expect((await standing('2026-11-01')).notes).toContain('Monthly inspection due by 2026-11-05.')
  })

  it('takes a climb only with the host structure checked', async () => {
    const climb = { ...erecting, work: 'climbing', started_on: '2026-10-20', completed_on: '2026-10-20', configuration: 'Climbed two mast sections to 50 m; tie-in at level 14.', checks: checks('climbing', ['host_structure']) }
    expect(await refused(assemble(climb))).toBe(
      'Host structure verified by a registered professional engineer as strong enough for the forces through the braces, brace anchorages and supporting floors, and every manufacturer prohibition complied with: name the engineer and the verification is not answered (29 CFR 1926.1435(b)(7)). Nothing was recorded.',
    )
    await assemble({ ...climb, checks: checks('climbing') })
    expect((await file()).assemblies.map((a) => a.work)).toEqual(['erecting', 'climbing'])
    expect((await standing('2026-10-21')).usable).toBe(true)
  })

  it('prints the crane record, sealed, and a record once written cannot be changed', async () => {
    const { result } = await exportHeld(db, p, ADAPTERS, { format_id: 'equipment_file', exported_by: 'Sam Supervisor', options: {} }, { now: () => new Date('2026-10-21T15:00:00Z') })
    expect(result.files.map((f) => f.name)).toEqual(['crane_record_SE-1_2026-10-21.pdf', 'crane_record_TC-1_2026-10-21.pdf'])
    const lines = pdfLines(result.files[1]!.content as Uint8Array)
    const text = lines.join('\n')
    expect(lines[0]).toBe('CRANE RECORD')
    expect(text).toContain('In service as of Oct 21, 2026.')
    expect(text).toContain('Avery Director')
    expect(text).toContain('Tie-in collar bolt missing at level 12.')
    expect(text).toContain("Bolt replaced to the manufacturer's torque.")
    expect(text).toContain('Rust unchanged since the pre-erection inspection.')
    expect(text).toContain('110% of rated load at 40 m radius')
    expect(text).toMatch(/seal/i)
    expect(text).not.toMatch(/49 CFR/i)

    await expect(db.query("update equipment_inspection set summary = 'changed later' where tenant_id = 'pilot_lift'")).rejects.toThrow()
    await expect(db.query("delete from equipment_assembly where tenant_id = 'pilot_lift'")).rejects.toThrow()
  }, SLOW)

  it('is turned off for a company without crane records', () => {
    const plain = boot(JSON.parse(readFileSync('tenants/pilot-construction.json', 'utf8')))
    expect(plain.tenant.enabled_features).not.toContain('crane_equipment_records')
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28')
  })
})

describe('equipment records are checked at startup', () => {
  const stopped = (mutate: (raw: any) => void) => {
    try {
      initPlatform({ verticalsDir: verticalsWith({ construction: (raw) => mutate(raw.equipment_records) }), tenantFile: 'tenants/pilot-crane.json' })
    } catch (error) {
      if (error instanceof ConfigError) return error.issues.map((i) => `${i.path}: ${i.message}`)
      throw error
    }
    throw new Error('startup was expected to stop, and it went on')
  }
  const kind = (r: any, id: string) => r.inspections.find((k: { id: string }) => k.id === id)

  it('stops for an inspector who is not a designation, a type or work that does not exist, and a director program that does not', () => {
    expect(stopped((r) => kind(r, 'monthly').by.push('somebody')).join('\n')).toContain('"somebody"')
    expect(stopped((r) => (kind(r, 'monthly').items[0].applies_to = ['gantry_crane'])).join('\n')).toContain('"gantry_crane"')
    expect(stopped((r) => kind(r, 'pre_erection').before_work.push('painting')).join('\n')).toContain('"painting"')
    expect(stopped((r) => (r.assembly.director.program = 'nobody')).join('\n')).toContain('"nobody"')
  })

  it('stops for a hazard nothing can correct, and for a watched deficiency nothing checks again', () => {
    expect(stopped((r) => (kind(r, 'repair').returns_to_service = false)).join('\n')).toMatch(/return/)
    expect(stopped((r) => (kind(r, 'monthly').dispositions = ['not_a_hazard'])).join('\n')).toMatch(/hazard/)
  })
})
