import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ADAPTERS } from '../src/compliance/registry.ts'
import type { Db } from '../src/db/client.ts'
import { exportHeld } from '../src/db/exports.ts'
import * as held from '../src/db/held.ts'
import { syncTenant, syncVertical } from '../src/db/sync.ts'
import { platformDb } from './db-support.ts'
import { ConfigError } from '../src/config/errors.ts'
import { initPlatform } from '../src/startup.ts'
import { wrapText } from '../src/export/pdf.ts'
import { exportAt, pdfLines, refusal, verticalsWith } from './export-support.ts'
import { boot } from './support.ts'

/**
 * A crane company's people, from the fictional Pilot Lift & Rigging Co.
 * (tenants/pilot-crane.json): a crane operator (29 CFR 1926.1427), a signal
 * person (1926.1428), a qualified rigger (1926.1401, 1926.1404(r),
 * 1926.1425(c)) and a worker trained in fall protection (1926.503,
 * 1926.1423(k)). The rules are in verticals/construction.json; the code that
 * applies them is the same for every program and line of work.
 */

const SLOW = 60_000
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const signed = { attestation: 'I certify that this entry is true and that I made it.', recorded_by: 'Sam Supervisor' }
const NOW = () => new Date('2026-12-15T15:00:00Z')
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)

let db: Db
const evidence = (e: Record<string, unknown>) => held.recordEvidence(db, p, { ...signed, result: 'pass', summary: 'On the record.', ...e } as Parameters<typeof held.recordEvidence>[2])
const decide = (d: Record<string, unknown>) => held.recordDecision(db, p, { ...signed, decision: 'certified', ...d } as Parameters<typeof held.recordDecision>[2])
const print = async (worker: string) => {
  const { result } = await exportHeld(db, p, ADAPTERS, { format_id: 'operator_certification_file', exported_by: 'Sam Supervisor', options: { documents: ['files'], employee_numbers: [worker] } }, { now: NOW })
  return pdfLines(result.files[0]!.content as Uint8Array)
}
const cards = async () => (await exportHeld(db, p, ADAPTERS, { format_id: 'certificate_card', exported_by: 'Sam Supervisor', options: {} }, { now: NOW })).result

beforeAll(async () => {
  db = await platformDb()
  await syncVertical(db, p.vertical)
  await syncTenant(db, p.tenant)
  for (const [number, name] of [['C-101', 'Jordan Operator'], ['C-102', 'Casey Signal'], ['C-103', 'Riley Rigger'], ['C-104', 'Morgan Ironworker'], ['C-105', 'Taylor Erector']]) {
    await db.query("insert into worker (tenant_id, vertical_id, worker_number, display_name) values ('pilot_lift', 'construction', $1, $2)", [number, name])
    await held.enrolCertificationHolder(db, p, { worker_number: number!, recorded_by: 'Sam Supervisor' })
  }
  await held.designate(db, p, { kind: 'certificate_signer', person_name: 'Sam Supervisor', title: 'Safety Director', designated_on: '2025-01-01', recorded_by: 'Sam Supervisor' })
  await held.designate(db, p, { kind: 'records_representative', person_name: 'Robin Records', title: 'Office Manager', designated_on: '2025-01-01', recorded_by: 'Sam Supervisor' })
}, SLOW)
afterAll(() => db.close())

describe('a crane operator (29 CFR 1926.1427)', () => {
  const crane = { worker_number: 'C-101', program: 'crane_operator' }
  const card = { issuer: 'Example Crane Certification Board', number: 'ECCB-55021', type: 'telescopic_swing_cab', capacity: '40 US tons' }

  it('takes a certification card only with what it says: who issued it, its number, the type of crane and when it runs out', async () => {
    expect(await refused(evidence({ ...crane, kind: 'crane_certification', event_date: '2026-03-20', details: { issuer: 'Example Crane Certification Board' } }))).toBe(
      'Crane operator certification by an accredited testing organization needs its certificate number; Crane operator certification by an accredited testing organization needs its type of crane; Crane operator certification by an accredited testing organization needs its expires date. Nothing was recorded.',
    )
    expect(await refused(evidence({ ...crane, kind: 'crane_certification', event_date: '2026-03-20', valid_until: '2031-03-19', details: { ...card, type: 'mobile' } }))).toBe(
      'Type of crane is "mobile", which Crane operator does not have (it has: lattice_boom_crawler, lattice_boom_truck, telescopic_swing_cab, telescopic_fixed_cab, tower_crane, self_erecting_tower_crane, overhead_crane, articulating_boom). Nothing was recorded.',
    )
    expect(await refused(evidence({ ...crane, kind: 'crane_certification', event_date: '2026-03-20', valid_until: '2031-03-19', details: { ...card, colour: 'blue' } }))).toMatch(/^Crane operator certification by an accredited testing organization has no field "colour"/)
    // The employer's evaluation names the equipment it was done on.
    expect(await refused(evidence({ ...crane, kind: 'operator_evaluation', event_date: '2026-04-01', details: { type: 'telescopic_swing_cab' } }))).toBe(
      "Employer's evaluation of a crane operator needs its make; Employer's evaluation of a crane operator needs its model; Employer's evaluation of a crane operator needs its configuration; Employer's evaluation of a crane operator names who conducted it. Nothing was recorded.",
    )
  })

  it('certifies no operator the file does not support, and says what is missing and under which rule', async () => {
    await evidence({ ...crane, kind: 'training', event_date: '2026-03-02', conducted_by: 'Sam Trainer', summary: 'Classroom and seat time on a 40-ton telescopic crane.' })
    await evidence({ ...crane, kind: 'power_line_training', event_date: '2026-03-03', conducted_by: 'Sam Trainer', summary: 'Power line safety: contact procedures, presumed energized lines, grounding.' })
    const decision = { ...crane, service_class: 'telescopic_swing_cab', decision_date: '2026-04-02', expires_on: '2031-03-19', restrictions: 'Up to 40 US tons.' }
    expect(await refused(decide(decision))).toBe(
      'Crane operator: there is no certification by an accredited crane operator testing organization, licence, or audited employer program qualification for this type of crane, good on the day on file (29 CFR 1926.1427); there is no evaluation by the employer on this type of crane on file (29 CFR 1926.1427). Nothing was recorded.',
    )
    await evidence({ ...crane, kind: 'crane_certification', event_date: '2026-03-20', valid_until: '2031-03-19', source: 'Certification card, copy on file', details: card, summary: 'Written and practical exams passed.' })
    await evidence({ ...crane, kind: 'operator_evaluation', event_date: '2026-04-01', conducted_by: 'Lee Evaluator', details: { type: 'telescopic_swing_cab', make: 'Example Cranes', model: 'TS-40', configuration: '110 ft main boom, full counterweight, no jib' }, summary: 'Set-up, load chart use, lifts at the yard.' })

    // A certification for another type of crane does not count for this one.
    expect(await refused(decide({ ...decision, service_class: 'lattice_boom_crawler' }))).toContain(
      'the newest that might have (crane operator certification by an accredited testing organization, 2026-03-20) does not count: it is not for the lattice boom crawler crane',
    )
    // Nor one that has run out.
    expect(await refused(decide({ ...decision, decision_date: '2031-04-01', expires_on: '2031-03-19' }))).toContain('does not count: it ran out before 2031-04-01')
    // The authorization ends when the certification does.
    expect(await refused(decide({ ...decision, expires_on: '2032-01-01' }))).toBe('Crane operator: the decision runs to 2032-01-01, past 2031-03-19, when what it relies on runs out. Nothing was recorded.')
    expect(await refused(decide({ ...decision, expires_on: undefined }))).toBe('Crane operator: the decision gives no end date; it can be no later than 2031-03-19, when what it relies on runs out. Nothing was recorded.')
    // A certification limited to a capacity is not turned into one without a limit.
    expect(await refused(decide({ ...decision, restrictions: undefined }))).toBe(
      "Crane operator: the crane operator certification by an accredited testing organization relied on is limited to 40 US tons (capacity covered); the decision's conditions and limitations say so. Nothing was recorded.",
    )

    await decide(decision)
    const [file] = await held.loadCertificationFiles(db, 'pilot_lift', { worker_numbers: ['C-101'] })
    // Written down as relying on what met each requirement.
    expect(file!.decisions[0]!.relied_on.map((id) => file!.evidence.find((e) => e.id === id)!.kind)).toEqual(['crane_certification', 'operator_evaluation', 'training', 'power_line_training'])
    await held.issueCertificate(db, p, { ...signed, worker_number: 'C-101', certificate_number: 'PLR-CO-0001', decision_id: file!.decisions[0]!.id, issued_on: '2026-04-02', signed_by: 'Sam Supervisor', signer_title: 'Safety Director' })
  }, SLOW)

  it("prints what the certification card and the evaluation say, and the authorization's end", async () => {
    const lines = await print('C-101')
    expect(lines).toEqual(
      expect.arrayContaining([
        'Crane operator (1926.1427): Current',
        'Telescopic boom crane, swing cab. Decided Apr 2, 2026; authorized until Mar 19, 2031.',
        'Conditions and limitations: Up to 40 US tons.',
        'Testing organization: Example Crane Certification Board.',
        'Certificate number: ECCB-55021.',
        'Type of crane: Telescopic boom crane, swing cab.',
        'Capacity covered: 40 US tons.',
        'Expires: Mar 19, 2031.',
        'Make: Example Cranes.',
        'Model: TS-40.',
        'Configuration: 110 ft main boom, full counterweight, no jib.',
        'Given by: Lee Evaluator',
        'Last evaluation: Apr 1, 2026.',
      ]),
    )
  }, SLOW)

  it('keeps a self-erecting tower crane apart from a tower crane: a certification for one does not count for the other', async () => {
    const erector = { worker_number: 'C-105', program: 'crane_operator' }
    await evidence({ ...erector, kind: 'training', event_date: '2026-07-01', conducted_by: 'Sam Trainer', summary: 'Self-erecting tower crane: set-up, radio remote control, load moment.' })
    await evidence({ ...erector, kind: 'power_line_training', event_date: '2026-07-01', conducted_by: 'Sam Trainer' })
    await evidence({ ...erector, kind: 'crane_certification', event_date: '2026-07-06', valid_until: '2031-07-05', details: { issuer: 'Example Crane Certification Board', number: 'ECCB-61190', type: 'self_erecting_tower_crane' } })
    await evidence({ ...erector, kind: 'operator_evaluation', event_date: '2026-07-08', conducted_by: 'Lee Evaluator', details: { type: 'self_erecting_tower_crane', make: 'Example Towers', model: 'SE-32', configuration: '32 m jib, ballast as charted' } })
    const decision = { ...erector, decision_date: '2026-07-09', expires_on: '2031-07-05' }
    expect(await refused(decide({ ...decision, service_class: 'tower_crane' }))).toContain(
      'the newest that might have (crane operator certification by an accredited testing organization, 2026-07-06) does not count: it is not for the tower crane, not self-erecting',
    )
    await decide({ ...decision, service_class: 'self_erecting_tower_crane' })
    expect(await print('C-105')).toContain('Self-erecting tower crane. Decided Jul 9, 2026; authorized until Jul 5, 2031.')
  }, SLOW)
})

describe('a signal person (29 CFR 1926.1428)', () => {
  const signal = { worker_number: 'C-102', program: 'signal_person', conducted_by: 'Lee Evaluator' }
  const test = (kind: string, event_date: string) => evidence({ ...signal, kind, event_date, details: { type: 'hand_signals', evaluator: 'employer' } })

  it('is qualified by a qualified evaluator on both tests, and a qualification by another employer\'s own evaluator is not taken', async () => {
    expect(await refused(evidence({ ...signal, kind: 'signal_test_written', event_date: '2026-05-04', details: { type: 'hand_signals', evaluator: 'another_employer' } }))).toBe(
      'Evaluator is "another_employer", which is not one of: third_party, employer. Nothing was recorded.',
    )
    await test('signal_test_written', '2026-05-04')
    const decision = { worker_number: 'C-102', program: 'signal_person', service_class: 'hand_signals', decision_date: '2026-05-05', expires_on: '2029-05-04' }
    expect(await refused(decide(decision))).toBe('Signal person: there is no practical test for these signals, passed before a qualified evaluator on file (29 CFR 1926.1428(a) and (c)). Nothing was recorded.')
    await test('signal_test_practical', '2026-05-04')
    // Qualified for hand signals; nothing on file for voice signals.
    expect(await refused(decide({ ...decision, service_class: 'voice_signals' }))).toContain('it is not for the voice signals, including by radio')
    await decide(decision)
    const [file] = await held.loadCertificationFiles(db, 'pilot_lift', { worker_numbers: ['C-102'] })
    await held.issueCertificate(db, p, { ...signed, worker_number: 'C-102', certificate_number: 'PLR-SP-0001', decision_id: file!.decisions[0]!.id, issued_on: '2026-05-05', signed_by: 'Sam Supervisor', signer_title: 'Safety Director' })
  }, SLOW)

  it('does not signal, and carries no card, once there is an indication the qualification is not met, until retrained and reassessed', async () => {
    await evidence({ worker_number: 'C-102', program: 'signal_person', kind: 'performance_concern', event_date: '2026-11-20', result: 'noted', summary: 'Gave an unclear stop signal during a pick; the operator stopped on his own.' })
    const lines = await print('C-102')
    expect(lines).toContain('Signal person (1926.1428): Not to signal until retrained and reassessed')
    expect(lines.join(' ')).toContain(
      'To be retrained before going on (29 CFR 1926.1428(b)): indication the person does not meet the qualification on Nov 20, 2026. Still to be done: formal instruction or refresher training, signal person oral or written test and signal person practical test.',
    )
    const result = await cards()
    expect(result.excluded.map((e) => e.reason)).toContain(
      'PLR-SP-0001, Casey Signal (C-102): the holder is to be retrained (29 CFR 1926.1428(b)): indication the person does not meet the qualification on 2026-11-20, and since then no formal instruction or refresher training, signal person oral or written test and signal person practical test',
    )
    expect(await refused(decide({ worker_number: 'C-102', program: 'signal_person', service_class: 'hand_signals', decision: 'recertified', decision_date: '2026-11-21', expires_on: '2029-11-20' }))).toMatch(/^Casey Signal is to be retrained under Signal person \(29 CFR 1926\.1428\(b\)\)/)

    // Retrained, and reassessed on both tests: the qualification stands again.
    await evidence({ worker_number: 'C-102', program: 'signal_person', kind: 'refresher_training', event_date: '2026-11-25', conducted_by: 'Sam Trainer', summary: 'Standard Method hand signals, stop and emergency stop.' })
    await test('signal_test_written', '2026-11-26')
    expect(await print('C-102')).toContain('Signal person (1926.1428): Not to signal until retrained and reassessed')
    await test('signal_test_practical', '2026-11-26')
    expect(await print('C-102')).toContain('Signal person (1926.1428): Current')
  }, SLOW)
})

describe('a qualified rigger (29 CFR 1926.1401, 1926.1404(r), 1926.1425(c))', () => {
  const rigger = { worker_number: 'C-103', program: 'qualified_rigger' }

  it('is qualified for the rigging work demonstrated, and no other', async () => {
    await evidence({ ...rigger, kind: 'training', event_date: '2026-02-10', conducted_by: 'Sam Trainer', summary: 'Rigging: sling angles, hitches, load weights, centre of gravity.' })
    await evidence({ ...rigger, kind: 'rigging_demonstration', event_date: '2026-02-12', conducted_by: 'Lee Evaluator', details: { type: 'hoisting', tasks: 'Rigged a 6,000 lb rooftop unit with a spreader bar; estimated weight and centre of gravity.' } })
    await decide({ ...rigger, service_class: 'hoisting', decision_date: '2026-02-13', expires_on: '2029-02-12' })
    expect(await refused(decide({ ...rigger, service_class: 'assembly_disassembly', decision_date: '2026-02-13', expires_on: '2029-02-12' }))).toContain('it is not for the rigging for crane assembly and disassembly')
    const lines = await print('C-103')
    expect(lines).toContain('Qualified rigger (1926.1401): Current')
    expect(lines).toContain('Rigging loads for hoisting. Decided Feb 13, 2026; review by Feb 12, 2029.')
    expect(lines.join(' ')).toContain('What was demonstrated: Rigged a 6,000 lb rooftop unit with a spreader bar; estimated weight and centre of gravity. ')
  }, SLOW)
})

describe('fall protection training (29 CFR 1926.503, 1926.1423(k))', () => {
  const fall = { worker_number: 'C-104', program: 'fall_protection' }

  it('is certified only for training given by a designated competent person, and the trainer may sign the certification', async () => {
    await evidence({ ...fall, kind: 'fall_protection_training', event_date: '2026-06-01', conducted_by: 'Pat Trainer', details: { type: 'on_cranes' }, summary: 'Fall protection on crane decks and booms during assembly.' })
    const decision = { ...fall, service_class: 'on_cranes', decision_date: '2026-06-01', expires_on: '2027-06-01' }
    expect(await refused(decide(decision))).toContain('does not count: who conducted it was not designated fall protection trainer that day')
    await held.designate(db, p, { kind: 'fall_protection_trainer', person_name: 'Pat Trainer', title: 'Competent person, fall protection', designated_on: '2026-01-05', recorded_by: 'Sam Supervisor' })
    await decide(decision)
    const [file] = await held.loadCertificationFiles(db, 'pilot_lift', { worker_numbers: ['C-104'] })
    await held.issueCertificate(db, p, { ...signed, worker_number: 'C-104', certificate_number: 'PLR-FP-0001', decision_id: file!.decisions[0]!.id, issued_on: '2026-06-02', signed_by: 'Pat Trainer', signer_title: 'Competent person, fall protection' })
    expect(await print('C-104')).toContain('Fall protection (1926.503): Current')
  }, SLOW)
})

describe('an A/D director (29 CFR 1926.1404(a), 1926.1435(b))', () => {
  const director = { worker_number: 'C-105', program: 'ad_director' }
  const tower = { type: 'tower_crane', equipment: 'Example Towers HT-180, hammerhead' }

  it('directs only the work the file supports, as a competent and qualified person trained in the procedures used', async () => {
    expect(await refused(evidence({ ...director, kind: 'ad_procedures_training', event_date: '2026-08-03', conducted_by: 'Sam Trainer', details: { ...tower, procedures: 'common_practice' } }))).toBe(
      'Procedures is "common_practice", which is not one of: manufacturer, employer. Nothing was recorded.',
    )
    await evidence({ ...director, kind: 'ad_procedures_training', event_date: '2026-08-03', conducted_by: 'Sam Trainer', details: { ...tower, procedures: 'manufacturer' }, summary: "The manufacturer's erecting, climbing and dismantling manual, section by section." })
    await evidence({ ...director, kind: 'ad_experience', event_date: '2026-08-04', details: { type: 'tower_crane', jobs: 'Erection crew on six tower crane erections and two climbs, 2019 to 2026; assistant to the director on the last two.' } })
    await evidence({ ...director, kind: 'ad_assessment', event_date: '2026-08-10', conducted_by: 'Lee Evaluator', details: { ...tower, tasks: 'Directed the erection at Harbor Street: crew briefing, blocking, counterweight sequence, wind limits.' } })
    const decision = { ...director, service_class: 'tower_crane', decision_date: '2026-08-11', expires_on: '2028-08-10' }
    // Competent means also having the employer's authority to stop the work.
    expect(await refused(decide(decision))).toBe(
      'A/D director: there is no authorization from the employer to take prompt corrective measures, including stopping the work on file (29 CFR 1926.1401, competent person). Nothing was recorded.',
    )
    expect(await refused(evidence({ ...director, kind: 'competent_person_authorization', event_date: '2026-08-11', details: { scope: 'Stop any erecting, climbing or dismantling work.' } }))).toBe(
      'Authorization to take prompt corrective measures, including stopping the work names who conducted it. Nothing was recorded.',
    )
    await evidence({ ...director, kind: 'competent_person_authorization', event_date: '2026-08-11', conducted_by: 'Sam Supervisor', details: { scope: 'Stop any erecting, climbing or dismantling work, and keep it stopped until the hazard is corrected.' } })
    // Trained and assessed on a tower crane: nothing on file for a self-erecting one.
    expect(await refused(decide({ ...decision, service_class: 'self_erecting_tower_crane' }))).toContain('it is not for the self-erecting tower crane: erecting and dismantling')
    await decide(decision)
    const [file] = await held.loadCertificationFiles(db, 'pilot_lift', { worker_numbers: ['C-105'] })
    const made = file!.decisions.find((d) => d.program === 'ad_director')!
    expect(made.relied_on.map((id) => file!.evidence.find((e) => e.id === id)!.kind)).toEqual(['competent_person_authorization', 'ad_procedures_training', 'ad_experience', 'ad_assessment'])
    await held.issueCertificate(db, p, { ...signed, worker_number: 'C-105', certificate_number: 'PLR-AD-0001', decision_id: made.id, issued_on: '2026-08-11', signed_by: 'Sam Supervisor', signer_title: 'Safety Director' })
    const lines = await print('C-105')
    expect(lines).toContain('A/D director (1926.1404): Current')
    expect(lines).toContain('Tower crane: erecting, climbing and dismantling. Decided Aug 11, 2026; review by Aug 10, 2028.')
    expect(lines).toContain("Procedures: The manufacturer's procedures.")
  }, SLOW)

  it('directs nothing after an incident until retrained in the procedures and assessed again', async () => {
    await evidence({ ...director, kind: 'incident', event_date: '2026-10-02', result: 'noted', summary: 'A climbing frame pin was left out during a climb; caught by the crew before the climb went on.' })
    expect(await print('C-105')).toContain('A/D director (1926.1404): Not to direct assembly, erecting or dismantling until retrained and assessed again')
    expect((await cards()).excluded.map((e) => e.reason).join(' ')).toContain('PLR-AD-0001, Taylor Erector (C-105): the holder is to be retrained')
    await evidence({ ...director, kind: 'ad_procedures_training', event_date: '2026-10-05', conducted_by: 'Sam Trainer', details: { ...tower, procedures: 'manufacturer' }, summary: 'Climbing procedure again, with the pin checks.' })
    await evidence({ ...director, kind: 'ad_assessment', event_date: '2026-10-09', conducted_by: 'Lee Evaluator', details: { ...tower, tasks: 'Directed the next climb, with pin checks called and confirmed.' } })
    const lines = await print('C-105')
    expect(lines).toContain('A/D director (1926.1404): Current')
    // A value that already ends its sentence gets no second full stop.
    expect(lines).toContain('What was assessed: Directed the next climb, with pin checks called and confirmed.')
  }, SLOW)
})

describe('the crane company as a whole', () => {
  it('prints the cards that can be carried, and the list of the programs the company runs', async () => {
    const result = await cards()
    expect(result.files.length).toBeGreaterThan(0)
    expect(result.excluded).toEqual([])
    const { result: listed } = await exportHeld(db, p, ADAPTERS, { format_id: 'operator_certification_file', exported_by: 'Sam Supervisor', options: { documents: ['list'] } }, { now: NOW })
    const list = pdfLines(listed.files[0]!.content as Uint8Array)
    expect(list.slice(0, 2)).toEqual(['CERTIFIED AND QUALIFIED PERSONS', 'Pilot Lift & Rigging Co. · as of Dec 15, 2026'])
    expect(list.filter((l) => /^[A-Z/ ]+$/.test(l) && ['CRANE OPERATORS', 'QUALIFIED RIGGERS', 'A/D DIRECTORS', 'QUALIFIED SIGNAL PERSONS', 'TRAINED IN FALL PROTECTION', 'POWERED INDUSTRIAL TRUCK OPERATORS'].includes(l))).toEqual([
      'CRANE OPERATORS',
      'QUALIFIED RIGGERS',
      'A/D DIRECTORS',
      'QUALIFIED SIGNAL PERSONS',
      'TRAINED IN FALL PROTECTION',
    ])
    expect(list).toContain('Pat Trainer, Competent person, fall protection. Designated Jan 5, 2026.')
  }, SLOW)

  it('prints no card whose statement would be cut off, and says why', async () => {
    const long = initPlatform({
      verticalsDir: verticalsWith({ construction: (raw) => (raw.certification_programs.find((c: { id: string }) => c.id === 'crane_operator').statement += ' ' + 'The operator also follows the lift plan. '.repeat(4)) }),
      tenantFile: 'tenants/pilot-crane.json',
    })
    // A certificate keeps the statement it was issued with; one carried over from an earlier system without it is printed from today's wording.
    const files = (await held.loadCertificationFiles(db, 'pilot_lift', { worker_numbers: ['C-101'] })).map((f) => ({ ...f, certificates: f.certificates.map((c) => ({ ...c, statement: null })) }))
    expect(refusal(() => exportAt(long, { formatId: 'certificate_card', certificationFiles: files })).problems).toEqual([
      "PLR-CO-0001, Jordan Operator (C-101): the statement of the determination does not fit on the back of the card (6 lines; the card has room for 4): shorten the program's statement or the class's statement name in the vertical file",
    ])
  }, SLOW)

  it('seals what the credentials say, beside the evidence, and the seal still checks', async () => {
    const [{ n }] = (await db.query("select count(*)::int as n from record_seal where tenant_id = 'pilot_lift' and table_name = 'certification_evidence_detail'")) as [{ n: number }]
    expect(n).toBeGreaterThan(5)
    expect((await held.verifySeal(db, { tenant_id: 'pilot_lift' })).problems).toEqual([])
    await expect(db.query("update certification_evidence_detail set details = '{}'::jsonb")).rejects.toThrow(/written once/)
  }, SLOW)
})

describe('the programs as configured', () => {
  const stopped = (mutate: (raw: any) => void): string[] => {
    try {
      initPlatform({ verticalsDir: verticalsWith({ construction: mutate }), tenantFile: 'tenants/pilot-crane.json' })
    } catch (error) {
      if (error instanceof ConfigError) return error.issues.map((i) => `${i.path}: ${i.message}`)
      throw error
    }
    throw new Error('startup was expected to stop, and it went on')
  }
  const program = (raw: any, id: string) => raw.certification_programs.find((c: { id: string }) => c.id === id)

  it('stops startup for a requirement or a detail that cannot be checked, naming the place', () => {
    expect(stopped((raw) => (program(raw, 'crane_operator').requirements[0].any_of = ['crane_certification', 'crane_card']))).toEqual([
      'certification_programs.1.requirements.0.any_of.1: "crane_card" is not one of certification_file.evidence_kinds',
    ])
    // A requirement matched to the type of crane needs evidence that names one; one that caps the term needs evidence that runs out.
    expect(stopped((raw) => program(raw, 'crane_operator').requirements[2].same_class = true)).toEqual([
      'certification_programs.1.requirements.2.any_of.0: "training" has no class field in certification_file.evidence_details, so it cannot be matched to the class of a decision',
    ])
    expect(stopped((raw) => program(raw, 'crane_operator').requirements[1].caps_expiry = true)).toEqual([
      'certification_programs.1.requirements.1.any_of.0: "operator_evaluation" has no valid-until date in certification_file.evidence_details, so it cannot be checked for expiry',
    ])
    expect(stopped((raw) => (program(raw, 'fall_protection').requirements[0].conducted_by_designation = 'foreman'))).toEqual([
      'certification_programs.5.requirements.0.conducted_by_designation: "foreman" is not one of certification_file.designation_kinds',
    ])
    expect(stopped((raw) => (raw.certification_file.evidence_details.crane_badge = { fields: [] }))).toEqual([
      'certification_file.evidence_details.crane_badge: "crane_badge" is not one of certification_file.evidence_kinds',
    ])
  })

  it("words every card of the construction programs so that it fits whole, even for a long employer's name", () => {
    const employer = 'Pilot Lift & Rigging Company of Central Illinois, Inc.'
    for (const c of p.vertical.certification_programs) {
      for (const k of c.service_classes) expect(wrapText(c.statement.replaceAll('{employer}', employer).replaceAll('{service_class}', k.statement_name ?? k.title), 223, 7).length, `${c.id} ${k.id}`).toBeLessThanOrEqual(4)
      expect(wrapText(c.card.carry_notice, 223, 6).length, c.id).toBeLessThanOrEqual(3)
    }
  })

  it('applies the forklift rule on retraining too: no card after unsafe operation until refresher training and an evaluation', () => {
    const forklift = program(p.vertical, 'powered_industrial_truck')
    expect(forklift.retraining.authority).toBe('29 CFR 1910.178(l)(4)(ii)')
    expect(forklift.requirements.map((r: { any_of: string[] }) => r.any_of)).toEqual([['training'], ['evaluation']])
  })
})
