import { describe, expect, it } from 'vitest'
import { copy, exportAt, fileNamed, overprints, pdfLines, pdfMarks, refusal } from './export-support.ts'
import { boot } from './support.ts'

const CARD = 'certificate_card'
const card = (scope: ReturnType<typeof boot>, files: unknown[], options: Record<string, unknown> = {}) => exportAt(scope, { formatId: CARD, certificationFiles: files, options })

const builder = (features: string[] = ['operator_certification_card']) =>
  boot({ tenant_id: 'pilot_builders', vertical_id: 'construction', display_name: 'Pilot Builders Inc.', product_name: 'Crane Safety Ops', time_zone: 'America/Denver', enabled_features: features })
const at = (time: string, by = 'Sam Supervisor') => ({ recorded_at: time, recorded_by: by })
const operator = () => ({
  id: 'op-1',
  tenant_id: 'pilot_builders',
  vertical_id: 'construction',
  worker: { number: 'B-204', name: 'Devon Sample', physical_description: null, hire_date: '2024-03-01', active: true, employer_issued_device: false },
  decisions: [
    { id: 'pd-1', program: 'powered_industrial_truck', service_class: 'rough_terrain', decision: 'certified', decision_date: '2026-10-08', expires_on: '2029-10-07', restrictions: 'Daylight only until night evaluation.', basis: null, ineligible_until: null, relied_on: ['pe-1', 'pe-2'], examination_id: null, relies_on_other_employer: false, carried_forward: false, ...at('2026-10-08T20:00:00Z') },
  ],
  evidence: [
    { id: 'pe-1', program: 'powered_industrial_truck', kind: 'training', event_date: '2026-10-01', result: 'pass', score: null, source: 'Classroom and practical', conducted_by: 'Sam Trainer', summary: 'Formal instruction and practical training.', entered_late: false, ...at('2026-10-01T22:00:00Z') },
    { id: 'pe-0', program: 'powered_industrial_truck', kind: 'evaluation', event_date: '2026-10-03', result: 'fail', score: null, source: null, conducted_by: 'Lee Evaluator', summary: 'Load handling on a grade.', entered_late: false, ...at('2026-10-03T22:00:00Z') },
    { id: 'pe-2', program: 'powered_industrial_truck', kind: 'evaluation', event_date: '2026-10-07', result: 'pass', score: null, source: null, conducted_by: 'Lee Evaluator', summary: 'Observed at the North Tower site.', entered_late: false, ...at('2026-10-07T22:00:00Z') },
  ],
  certificates: [
    { id: 'pc-1', certificate_number: 'PB-PIT-0042', decision_id: 'pd-1', program: 'powered_industrial_truck', form: 'paper', temporary: false, issued_on: '2026-10-08', valid_until: null, issued_late: false, service_class: 'rough_terrain', restrictions: 'Daylight only until night evaluation.', effective_date: '2026-10-08', expires_on: '2029-10-07', signed_by: 'Sam Supervisor', signer_title: 'Site Safety Manager', employer_name: 'Pilot Builders Inc.', holder_name: 'Devon Sample', holder_number: 'B-204', holder_description: null, holder_birth_year: null, statement: null, recorded_at: '2026-10-08T21:00:00Z' },
  ],
  amendments: [],
  attachments: [],
  examination_summaries: [],
  examinations: [],
})

describe('the certificate card, for construction', () => {
  it('prints the operator card from the construction file: the dates and the people the rule asks for, no description or year of birth', () => {
    const pdf = fileNamed(card(builder(), [operator()]), 'certificate_PB-PIT-0042.pdf')
    expect(pdfLines(pdf.content as Uint8Array)).toEqual([
      'PILOT BUILDERS INC.',
      'POWERED INDUSTRIAL TRUCK OPERATOR',
      'PB-PIT-0042',
      'Devon Sample',
      'BADGE B-204',
      'Rough terrain forklift',
      'EFFECTIVE',
      'Oct 8, 2026',
      'EVALUATE AGAIN BY',
      'Oct 7, 2029',
      'TRAINED',
      'Oct 1, 2026',
      'EVALUATED',
      'Oct 7, 2026',
      'CONDITIONS AND LIMITATIONS: SEE REVERSE',
      'Signed: Sam Supervisor, Site Safety Manager · Oct 8, 2026',
      'Pilot Builders Inc. certifies that the operator named here has been',
      'trained and evaluated as 29 CFR 1910.178(l) requires, applied to',
      'construction work by 29 CFR 1926.602(d), to operate a rough terrain',
      'forklift.',
      'CONDITIONS AND LIMITATIONS',
      'Daylight only until night evaluation.',
      'TRAINED BY',
      'Sam Trainer',
      'EVALUATED BY',
      'Lee Evaluator',
      "A copy of the employer's certification record (29 CFR 1910.178(l)(6)). Evaluated",
      'again at least every three years, and retrained after an accident, near miss, unsafe',
      'operation or a change of truck or workplace (1910.178(l)(4)).',
    ])
    expect(overprints(pdf.content as Uint8Array)).toEqual([])
    // Only the statement was not kept as issued.
    expect(pdf.notes).toEqual(['Certificate PB-PIT-0042 does not record the statement of the determination as issued; the card prints what the file says today.'])
  })

  it('does not print an operator card without a passed evaluation on record', () => {
    const file = operator()
    file.evidence = file.evidence.filter((e) => e.id !== 'pe-2')
    const e = refusal(() => card(builder(), [file]))
    expect([e.code, e.problems]).toEqual(['nothing_to_export', ['PB-PIT-0042, Devon Sample (B-204): there is no evaluated date on record']])
  })

  it('does not print the card once the evaluation is past the three years the rule allows, though the certificate runs on', () => {
    const file = operator()
    file.evidence = file.evidence.map((e) => (e.id === 'pe-2' ? { ...e, event_date: '2026-06-01' } : e))
    const printOn = (day: string) => exportAt(builder(), { formatId: CARD, certificationFiles: [file], options: {} }, new Date(`${day}T18:00:00Z`))
    // The day before it is due: printed.
    expect(printOn('2029-05-30').files.map((f) => f.name)).toEqual(['certificate_PB-PIT-0042.pdf'])
    // After: refused, with the rule.
    const e = refusal(() => printOn('2029-07-01'))
    expect([e.code, e.problems]).toEqual([
      'nothing_to_export',
      [
        'PB-PIT-0042, Devon Sample (B-204): the holder may not work under it until the check is done again: the last evaluation of the operator\'s performance in the workplace on file is from 2026-06-01, and was due again 2029-05-31; it is done again every 3 years (29 CFR 1910.178(l)(4)(iii): at least once every three years)',
      ],
    ])
  })

  it('is off until the tenant turns it on', () => {
    expect(refusal(() => card(builder([]), [operator()])).code).toBe('feature_off')
  })

  it('refuses a certificate under a program this company does not have', () => {
    const file = operator()
    file.decisions[0]!.program = 'pile_driver'
    file.certificates[0]!.program = 'pile_driver'
    const e = refusal(() => card(builder(), [file]))
    expect(e.code).toBe('invalid_records')
    expect(e.problems[0]).toContain('is under "pile_driver", which is not one of this line of work\'s certification programs (powered_industrial_truck, crane_operator, qualified_rigger, ad_director, signal_person, fall_protection)')
  })
})
