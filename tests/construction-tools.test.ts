import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ADAPTERS } from '../src/compliance/registry.ts'
import type { Db } from '../src/db/client.ts'
import { exportHeld } from '../src/db/exports.ts'
import * as held from '../src/db/held.ts'
import { loadTrainingRecords } from '../src/db/records.ts'
import { pdfText } from '../src/export/pdf.ts'
import { copy, exportAt, fileNamed, pdfLines, refusal } from './export-support.ts'
import * as fx from './fixtures/crane-fixtures.ts'
import { platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The record tools, run from construction's own
 * file: the toolbox talk sign-in sheet, the safety training records, the
 * operator certification file and list, and the retention schedule behind the
 * records export. Same code; every word below that is construction's comes
 * from verticals/construction.json.
 */

const SLOW = 60_000
const OTHER_AGENCY = /49 CFR|\bPart 24[023]\b/i

const builder = (features: string[] = ['operator_certification_card']) =>
  boot({ tenant_id: 'pilot_builders', vertical_id: 'construction', display_name: 'Pilot Builders Inc.', product_name: 'Crane Safety Ops', time_zone: 'America/Denver', enabled_features: features })
const own = { tenant_id: 'pilot_builders', vertical_id: 'construction' }
const at = (time: string, by = 'Sam Supervisor') => ({ recorded_at: time, recorded_by: by })

const operator = () => ({
  id: 'op-1',
  ...own,
  worker: { number: 'B-204', name: 'Devon Sample', physical_description: null, hire_date: '2024-03-01', active: true, employer_issued_device: false },
  decisions: [
    { id: 'pd-1', program: 'powered_industrial_truck', service_class: 'rough_terrain', decision: 'certified', decision_date: '2026-10-08', expires_on: '2029-10-07', restrictions: 'Daylight only until night evaluation.', basis: null, ineligible_until: null, relied_on: ['pe-1', 'pe-2'], examination_id: null, relies_on_other_employer: false, carried_forward: false, ...at('2026-10-08T20:00:00Z') },
  ],
  evidence: [
    { id: 'pe-1', program: 'powered_industrial_truck', kind: 'training', event_date: '2026-10-01', result: 'pass', score: null, source: 'Classroom and practical', conducted_by: 'Sam Trainer', summary: 'Formal instruction and practical training.', entered_late: false, ...at('2026-10-01T22:00:00Z') },
    { id: 'pe-2', program: 'powered_industrial_truck', kind: 'evaluation', event_date: '2026-10-07', result: 'pass', score: null, source: null, conducted_by: 'Lee Evaluator', summary: 'Observed at the North Tower site.', entered_late: false, ...at('2026-10-07T22:00:00Z') },
  ],
  certificates: [
    { id: 'pc-1', certificate_number: 'PB-PIT-0042', decision_id: 'pd-1', program: 'powered_industrial_truck', form: 'paper', temporary: false, issued_on: '2026-10-08', valid_until: null, issued_late: false, service_class: 'rough_terrain', restrictions: 'Daylight only until night evaluation.', effective_date: '2026-10-08', expires_on: '2029-10-07', signed_by: 'Sam Supervisor', signer_title: 'Site Safety Manager', employer_name: 'Pilot Builders Inc.', holder_name: 'Devon Sample', holder_number: 'B-204', holder_description: null, holder_birth_year: null, statement: null, recorded_at: '2026-10-08T21:00:00Z' },
  ],
  amendments: [],
  attachments: [],
  examination_summaries: [] as unknown[],
  examinations: [] as unknown[],
})
const designations = [
  { id: 'cd-1', ...own, kind: 'certificate_signer', user_id: null, person_name: 'Sam Supervisor', title: 'Site Safety Manager', designated_on: '2025-01-01', ended_on: null },
  { id: 'cd-2', ...own, kind: 'records_representative', user_id: null, person_name: 'Robin Records', title: 'Office Manager', designated_on: '2025-01-01', ended_on: null },
]
const FILE = 'operator_certification_file'
const printFiles = (files: unknown[], options: Record<string, unknown> = {}, scope = builder()) =>
  exportAt(scope, { formatId: FILE, certificationFiles: files, designations, options: { produced_by: 'Sam Supervisor, Site Safety Manager', ...options } })

describe('the operator certification file and list, for construction', () => {
  it("prints each operator's file in the employer's words, with the dates the rule asks for", () => {
    const result = printFiles([operator()], { documents: ['files', 'list'], complete_roster: true })
    expect(result.adapter_id).toBe('certification_file')
    expect(result.files.map((f) => f.name)).toEqual(['certification_file_B-204_2026-12-15.pdf', 'certified_persons_2026-12-15.pdf'])
    const lines = pdfLines(fileNamed(result, 'certification_file_B-204_2026-12-15.pdf').content as Uint8Array)
    expect(lines.slice(0, 2)).toEqual(['CERTIFICATION RECORD', 'Pilot Builders Inc. · Devon Sample · badge B-204'])
    expect(lines).toContain("Printed from the employer's own certification records as its people entered them. Not verified by Crane Safety Ops.")
    // Where it stands, and the two dates 1910.178(l)(6) has the certification name.
    expect(lines.slice(lines.indexOf('WHERE EACH CERTIFICATION STANDS') + 1, lines.indexOf('DECISIONS'))).toEqual([
      'Powered industrial truck operator (1910.178(l)): Current',
      'Rough terrain forklift. Decided Oct 8, 2026; evaluate again by Oct 7, 2029.',
      'Conditions and limitations: Daylight only until night evaluation.',
      'Certificate PB-PIT-0042, issued Oct 8, 2026 (paper).',
      'Last training: Oct 1, 2026.',
      'Last evaluation: Oct 7, 2026.',
      'As of Dec 15, 2026.',
    ])
    expect(lines).toContain('Relied on 2 items of evidence: Formal instruction Oct 1, 2026; Evaluation of performance in the workplace Oct 7, 2026.')
    expect(lines).toContain('WHAT THE EMPLOYER RELIED ON')
    // The rule asks for a fresh evaluation by a date; nothing in the file says the certification "expires".
    expect(lines).toEqual(expect.arrayContaining(['BADGE NUMBER', 'Evaluate again by Oct 7, 2029.', 'Training, evaluations, tests, credentials, observations and notices. Newest first.', 'Powered industrial truck operator, Rough terrain forklift. Effective Oct 8, 2026; evaluate again by Oct 7, 2029.']))
    expect(lines.join('\n')).not.toMatch(/expire|employee|eligibility/i)
    expect(lines).toContain('Oct 7, 2026 · Evaluation of performance in the workplace · 1910.178(l) · Passed')
    // The operator's card carries no description, so the file does not print "none on record" as though one were missing.
    expect(lines.some((l) => l.startsWith('Physical description'))).toBe(false)
    // No vision and hearing section: the program relies on no examination.
    expect(lines).not.toContain('VISION AND HEARING')
    // The authentication line is the employer's, and no rule is cited for how the records are kept that the file does not have.
    expect(lines).toContain('whether one can be changed after it is written: the employer answers for its record keeping.')
    expect(lines).toContain('copy of the employer\'s records for the person named above, as they stood when it was printed.')
    expect(lines).toContain('Designated: Robin Records, Office Manager.')
    expect(lines.join('\n')).not.toMatch(OTHER_AGENCY)
  })

  it('prints the list of certified operators, with who signs certifications', () => {
    const result = printFiles([operator()], { documents: ['list'], complete_roster: true })
    expect(pdfLines(fileNamed(result, 'certified_persons_2026-12-15.pdf').content as Uint8Array)).toEqual([
      'CERTIFIED AND QUALIFIED PERSONS',
      'Pilot Builders Inc. · as of Dec 15, 2026',
      'Page 1',
      "Printed from the employer's own certification records as its people entered them. Not verified by Crane Safety Ops.",
      'POWERED INDUSTRIAL TRUCK OPERATORS',
      'NAME',
      'BADGE',
      'TRUCK TYPE',
      'CERTIFIED',
      'EVALUATE AGAIN BY',
      'Devon Sample',
      'B-204',
      'Rough terrain forklift',
      'Oct 8, 2026',
      'Oct 7, 2029',
      'WHO SIGNS CERTIFICATIONS AND QUALIFICATIONS',
      'Sam Supervisor, Site Safety Manager. Designated Jan 1, 2025.',
      'COMPETENT PERSONS WHO GIVE FALL PROTECTION TRAINING',
      'None designated.',
      'Printed Dec 15, 2026, 08:00 AM MST by Sam Supervisor, Site Safety Manager.',
    ])
  })

  it('counts down to the evaluation, and calls a late one overdue, on the file and on the card', () => {
    const standing = (expires: string) => {
      const file = operator()
      file.decisions[0]!.expires_on = expires
      file.certificates[0]!.expires_on = expires
      const lines = pdfLines(printFiles([file]).files[0]!.content as Uint8Array)
      return lines[lines.indexOf('WHERE EACH CERTIFICATION STANDS') + 1]
    }
    expect(standing('2027-01-14')).toBe('Powered industrial truck operator (1910.178(l)): Evaluation due in 30 days')
    expect(standing('2026-12-16')).toBe('Powered industrial truck operator (1910.178(l)): Evaluation due in 1 day')
    expect(standing('2026-12-15')).toBe('Powered industrial truck operator (1910.178(l)): Evaluation due today')
    expect(standing('2026-12-14')).toBe('Powered industrial truck operator (1910.178(l)): Evaluation overdue by 1 day')
    expect(standing('2026-12-05')).toBe('Powered industrial truck operator (1910.178(l)): Evaluation overdue by 10 days')
    // The card is not printed for an operator overdue for evaluation, and says why in the same words.
    const late = operator()
    late.decisions[0]!.expires_on = '2026-12-05'
    late.certificates[0]!.expires_on = '2026-12-05'
    expect(refusal(() => exportAt(builder(), { formatId: 'certificate_card', certificationFiles: [late] })).problems).toEqual([
      'PB-PIT-0042, Devon Sample (B-204): the Powered industrial truck operator certification is overdue for evaluation',
    ])
  })

  it("refuses a partial list in the employer's words", () => {
    expect(refusal(() => printFiles([operator()], { documents: ['list'] })).message).toBe(
      "The list of certified persons is the employer's whole list. It is printed only when the files of everyone on the certification roster are handed over and the request says so (complete_roster).",
    )
  })

  it('refuses medical examinations, which the operator program does not rely on', () => {
    const examined = operator()
    examined.examination_summaries = [{ examination_id: 'm-1', exam_date: '2026-09-01', standard_met: true, restrictions: null }]
    const e = refusal(() => printFiles([examined]))
    expect([e.code, e.message.split('\n')[0], e.problems]).toEqual([
      'invalid_records',
      'Medical examination records were handed over, and the certification programs of Commercial construction rely on none. Nothing was printed: medical records are not loaded where nothing needs them.',
      ['Devon Sample (B-204)'],
    ])
    expect(refusal(() => printFiles([operator()], { include_medical_results: true, produced_by_user_id: 'u-1' })).message).toBe(
      'The certification programs of Commercial construction rely on no medical examination, so there are no results to print. Nothing was printed.',
    )
  })

  it("refuses evidence of a kind construction does not keep, and a program it does not have, naming both", () => {
    const file = operator()
    file.evidence = [...file.evidence, { ...file.evidence[0]!, id: 'pe-9', kind: 'ndr_record' }, { ...file.evidence[0]!, id: 'pe-8', program: '240' }]
    expect(refusal(() => printFiles([file])).problems).toEqual([
      'Devon Sample (B-204): the evidence of 2026-10-01 is of a kind this file does not have: "ndr_record"',
      'Devon Sample (B-204): the evidence of 2026-10-01 is under program "240"; this file covers 1910.178(l), 1926.1427, 1926.1401, 1926.1404, 1926.1428 and 1926.503',
    ])
  })

  it('is off until the tenant turns it on', () => {
    expect(refusal(() => printFiles([operator()], {}, builder([]))).code).toBe('feature_off')
  })
})

describe('the operator certification file, from the store', () => {
  let db: Db
  const scope = builder()
  const signed = { attestation: 'I certify that this entry is true and that I made it.', recorded_by: 'Sam Supervisor' }
  beforeAll(async () => {
    db = await platformDb()
    await db.exec(`
      insert into vertical (vertical_id, industry_name) values ('construction', 'Construction') on conflict do nothing;
      insert into tenant (tenant_id, vertical_id, display_name) values ('pilot_builders', 'construction', 'Pilot Builders Inc.') on conflict do nothing;
      insert into worker (tenant_id, vertical_id, worker_number, display_name) values ('pilot_builders', 'construction', 'B-204', 'Devon Sample');`)
    await held.designate(db, scope, { kind: 'certificate_signer', person_name: 'Sam Supervisor', title: 'Site Safety Manager', designated_on: '2025-01-01', recorded_by: 'Sam Supervisor' })
    await held.designate(db, scope, { kind: 'records_representative', person_name: 'Robin Records', title: 'Office Manager', designated_on: '2025-01-01', recorded_by: 'Sam Supervisor' })
    await held.enrolCertificationHolder(db, scope, { worker_number: 'B-204', recorded_by: 'Sam Supervisor' })
    await held.recordEvidence(db, scope, { ...signed, worker_number: 'B-204', program: 'powered_industrial_truck', kind: 'training', event_date: '2026-10-01', result: 'pass', conducted_by: 'Sam Trainer', summary: 'Formal instruction and practical training.' })
    await held.recordEvidence(db, scope, { ...signed, worker_number: 'B-204', program: 'powered_industrial_truck', kind: 'evaluation', event_date: '2026-10-07', result: 'pass', conducted_by: 'Lee Evaluator', summary: 'Observed at the North Tower site.' })
    await held.recordDecision(db, scope, { ...signed, worker_number: 'B-204', program: 'powered_industrial_truck', service_class: 'rough_terrain', decision: 'certified', decision_date: '2026-10-08', expires_on: '2029-10-07' })
  }, SLOW)
  afterAll(() => db.close())

  it('refuses, when written, a kind of evidence, a designation or an examination that construction does not have', async () => {
    const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)
    expect(await refused(held.recordEvidence(db, scope, { ...signed, worker_number: 'B-204', kind: 'ndr_record', event_date: '2026-10-02', summary: 'x' }))).toMatch(/^"ndr_record" is not a kind of evidence Commercial construction keeps \(it keeps: training, practical_training, evaluation,/)
    expect(await refused(held.recordEvidence(db, scope, { ...signed, worker_number: 'B-204', program: '240', kind: 'training', event_date: '2026-10-02', summary: 'x' }))).toBe('"240" is not a certification program of Commercial construction. Nothing was recorded.')
    expect(await refused(held.designate(db, scope, { kind: 'dsle', person_name: 'Pat Supervisor', designated_on: '2025-01-01', recorded_by: 'Sam Supervisor' }))).toBe(
      '"dsle" is not a kind of designation Commercial construction makes (it makes: certificate_signer, fall_protection_trainer, records_representative, competent_crane_inspector, qualified_crane_inspector, lift_plan_approver). Nothing was recorded.',
    )
    expect(
      await refused(held.recordExamination(db, scope, { ...signed, worker_number: 'B-204', exam_date: '2026-09-01', standard_met: true, examiner: 'Dr. Example', vision: 'meets', hearing: 'meets', results: 'x', user_id: 'u-1' })),
    ).toBe('The certification programs of Commercial construction rely on no medical examination, so none is recorded. Nothing was recorded.')
  })

  it('prints the file and the list from what the store holds, the list because the store says the roster is whole', async () => {
    const { result } = await exportHeld(db, scope, ADAPTERS, { format_id: FILE, exported_by: 'Sam Supervisor', options: { documents: ['files', 'list'] } }, { now: () => new Date('2026-12-15T15:00:00Z') })
    expect(result.files.map((f) => f.name)).toEqual(['certification_file_B-204_2026-12-15.pdf', 'certified_persons_2026-12-15.pdf'])
    const file = pdfLines(result.files[0]!.content as Uint8Array)
    expect(file).toContain('Powered industrial truck operator (1910.178(l)): Current')
    expect(file).toContain('Last evaluation: Oct 7, 2026.')
    expect(pdfLines(result.files[1]!.content as Uint8Array)).toContain('Rough terrain forklift')
  })
})

describe('the toolbox talk sign-in sheet, for construction', () => {
  const signIns = fx.signIns.map((s) => ({ ...s, ...own }))
  const briefings = fx.briefings.map((b) => ({ ...b, ...own }))

  it("writes the sign-ins under construction's own column names, and speaks of toolbox talks", () => {
    const result = exportAt(builder([]), { formatId: 'toolbox_talk_sign_ins', briefingAttendance: signIns, briefings })
    expect(result.adapter_id).toBe('briefing_attendance')
    expect(result.files.map((f) => [f.name, f.notes])).toEqual([
      ['toolbox_talk_signins.csv', ['5 sign-ins, for toolbox talks from 2026-12-01 to 2026-12-03 (3 days). Every sign-in handed over is in the file.', 'There are sign-ins for 1 day with no published toolbox talk among those handed over: 2026-12-03.']],
      ['toolbox_talks.csv', ['What 2 published toolbox talks covered, one line per item, for toolbox talks from 2026-12-01 to 2026-12-02 (2 days).']],
    ])
    const csv = fileNamed(result, 'toolbox_talk_signins.csv').content as string
    expect(csv.split('\n')[0]).toBe('﻿date,worker,badge_number,job,job_site,crew,signed_in')
    expect(csv.split('\n')[1]).toBe('2026-12-03,José Ñandú-Example,E-1005,TC-102,South Pier Tower,Ñandú-Example,2026-12-03T12:10:00+00:00')
  })

  it('refuses when there is nothing to export, in the same words', () => {
    expect(refusal(() => exportAt(builder([]), { formatId: 'toolbox_talk_sign_ins', briefingAttendance: [], briefings: [] })).message).toBe('There are no sign-ins and no published toolbox talks to export. No file was made.')
  })

  it('refuses a format this company does not have, by name', () => {
    expect(refusal(() => exportAt(builder([]), { formatId: 'apb_briefings', briefingAttendance: signIns, briefings })).code).toBe('unknown_format')
  })
})

describe('the safety training records, for construction', () => {
  let db: Db
  beforeAll(async () => {
    db = await platformDb()
    await fx.seedTrainingRecords(db)
  }, SLOW)
  afterAll(() => db.close())

  it("heads each record and names each file from construction's file", async () => {
    const records = (await loadTrainingRecords(db, 'example_contractor')).map((r) => ({ ...r, ...own }))
    const result = exportAt(builder([]), { formatId: 'safety_training_records', trainingRecords: records, options: { generated_on: '2026-12-15' } })
    expect(result.adapter_id).toBe('training_records')
    expect(result.files.map((f) => f.name)).toEqual(['safety-training-records-exams.csv', 'safety-training-records-completions.csv', 'safety-training-records.pdf'])
    const pdf = pdfText(result.files[2]!.content as Uint8Array)
    expect(pdf).toContain('29 CFR Part 1926 - records of safety training - all dates')
    expect(pdf).not.toMatch(/49 CFR|Part 243/)
  })
})

describe('the retention schedule behind the construction records export', () => {
  it('exports the toolbox talk family with its authority, and says what is held where no rule sets a period', () => {
    const period = { from: '2026-12-01', to: '2026-12-31' }
    const sets = ['briefing', 'briefing_attendance', 'lift_briefing', 'lift_briefing_sign_in', 'lift_briefing_refusal'].map((table) => ({ ...own, table, ...period, time_zone: 'America/Denver', rows: [] }))
    const result = exportAt(builder([]), { formatId: 'records_export', recordSets: sets, options: { family: 'toolbox_talks', ...period, exported_by: 'Sam Supervisor' } })
    const manifest = JSON.parse(fileNamed(result, 'records-toolbox_talks-2026-12-01_2026-12-31-manifest.json').content as string)
    expect(manifest).toMatchObject({ authority: 'Company procedure; 29 CFR 1926.21(b)(2)', minimum: 'No federal minimum. The sign-in sheet is the employer’s evidence that the instruction was given.' })
    expect(JSON.stringify(manifest)).not.toMatch(OTHER_AGENCY)
  })

  it('lists what the platform does not hold, so that nobody takes the export for the whole family', () => {
    const schedule = builder([]).vertical.record_retention
    expect(schedule.find((f) => f.family === 'injury_illness')).toMatchObject({ authority: '29 CFR 1904.33; 1904.29, 1904.32', keep_for: '5 years after the end of the calendar year' })
    expect(schedule.find((f) => f.family === 'exposure_medical')).toMatchObject({ tables: [], keep_for: '30 years' })
    // Where only the employer's own procedure sets the period, the schedule does not invent one.
    expect(schedule.filter((f) => !f.keep_for).map((f) => f.family)).toEqual(['training', 'operator_certification', 'toolbox_talks', 'crane_equipment', 'ai_advice', 'reminders'])
  })
})
