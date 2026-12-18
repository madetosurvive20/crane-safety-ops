import { z } from 'zod'
import { type Certificate, type Decision, type Evidence, type Standing, decisionOrder, newestEvidence, newestFirst, programStandings } from '../../certification/standing.ts'
import { type Retraining, detailLines, detailProblems, missingWords, retrainingIndicated } from '../../certification/requirements.ts'
import { dateIn, printDay as day, printTime } from '../../export/dates.ts'
import { ellipsize } from '../../export/pdf.ts'
import { Sheet } from '../../export/sheet.ts'
import { type AdapterInput, type AdapterOutput, type ComplianceAdapter, ExportError, type ExportFile } from '../adapter.ts'
import type { CertificationProgram, VerticalConfig } from '../../config/schema.ts'
import { type CertificationFile, type Designation, inForce } from '../records.ts'

/**
 * The certification file on one person, and the list of certified persons,
 * for any line of work whose vertical file has a `certification_file` and
 * describes each of its programs (`file` on each certification program). Two
 * documents:
 *
 *   the file   everything on record for one person, with a line for the
 *              customer's designated representative to authenticate it as a
 *              true and accurate copy;
 *   the list   who is certified, for what and since when, with the people the
 *              vertical names on it (for cranes, the competent and qualified
 *              crane inspectors and who signs certificates).
 *
 * The words, the citations and the kinds of evidence are the vertical's; the
 * layout and the rules below are one. Where a certification stands is worked out
 * from the decisions and the evidence by certification/standing.ts.
 *
 * What this adapter will not put its name to:
 *
 *   - How the records are kept. A statement that each record was written once,
 *     cannot be changed, and is sealed into a hash chain is a statement about
 *     the system that stores the records. It is printed only when the request
 *     carries the chain's head (`seal`), which only such a system can give.
 *     Without it the print says, in so many words, that it makes no statement
 *     about how the records are kept, and the lines under each entry say who
 *     entered it and when, not that it was never changed since.
 *   - Medical results. Where the vertical's programs rely on vision and
 *     hearing examinations, the results are medical information (29 CFR
 *     1630.14(c)(1)). They are printed only when the request asks for them and
 *     names an account that holds a medical records custodian designation in
 *     force today. Results handed over on any other request are refused
 *     outright, not ignored: they should never have been loaded. Where the
 *     vertical's programs rely on no examination, any examination handed over
 *     is refused. The caller answers for who is asking; this is the second
 *     lock, not the first.
 *   - A partial list. The list of certified persons is the customer's whole
 *     list. It is printed only when the request says the files handed over
 *     are those of everyone on the certification roster.
 *   - A record it cannot place. An unknown program, class, kind of evidence or
 *     examination result, a decision that relies on evidence not in the file,
 *     a correction to a record not in the file, or two decisions on one day
 *     with nothing to say which came last: each refuses the whole export, with
 *     the reason. Nothing prints as a blank or a guess.
 *
 * The authentication line is the customer's to sign, never the software's.
 * A print with the line empty is a working copy and says so.
 */

const DECISION_LABEL: Record<Decision['decision'], string> = { certified: 'Certified', recertified: 'Recertified', denied: 'Denied', suspended: 'Suspended', reinstated: 'Reinstated', revoked: 'Revoked' }
const RESULT_LABEL: Record<Evidence['result'], string> = { pass: 'Passed', fail: 'Failed', eligible: 'Eligible', ineligible: 'Ineligible', noted: 'Noted' }
const ACUITY_LABEL: Record<string, string> = {
  meets: 'Meets the standard',
  meets_corrected: 'Meets it with correction (lenses, hearing aid)',
  examiner_approved: 'Below a threshold; the medical examiner approves',
  does_not_meet: 'Does not meet the standard',
}

type Wording = NonNullable<VerticalConfig['certification_file']>
type FileProgram = CertificationProgram & { file: NonNullable<CertificationProgram['file']> }

/** What the vertical says, looked up once per export. */
interface Words {
  w: Wording
  programs: FileProgram[]
  program: (id: string | null) => FileProgram | undefined
  classTitle: (program: string, serviceClass: string) => string | undefined
  /** "Part 240 and Part 242". */
  covered: string
}

function wordsOf(vertical: VerticalConfig): Words {
  const w = vertical.certification_file!
  const programs = vertical.certification_programs as FileProgram[]
  const byId = new Map(programs.map((p) => [p.id, p]))
  const refs = programs.map((p) => p.file.reference)
  return {
    w,
    programs,
    program: (id) => (id === null ? undefined : byId.get(id)),
    classTitle: (program, serviceClass) => byId.get(program)?.service_classes.find((c) => c.id === serviceClass)?.title,
    covered: refs.length < 2 ? refs.join('') : `${refs.slice(0, -1).join(', ')} and ${refs[refs.length - 1]}`,
  }
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`

const instant = z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'must be a date and time')
const Options = z.strictObject({
  /** Who is printing, as it reads on the print: a name, and a title where there is one. */
  produced_by: z.string().trim().min(1),
  /** The account of the person printing. Needed only to print medical results. */
  produced_by_user_id: z.string().min(1).optional(),
  /** Which documents: each person's file, the list of certified persons, or both. */
  documents: z.array(z.enum(['files', 'list'])).min(1).default(['files']),
  /** Print the file only of these employee numbers. Everyone handed over still counts toward the list. */
  employee_numbers: z.array(z.string().min(1)).min(1).optional(),
  /** True when the files handed over are those of everyone on the company's certification roster. The list is printed only then. */
  complete_roster: z.boolean().default(false),
  /** Print the vision and hearing results themselves. Only for a medical records custodian. */
  include_medical_results: z.boolean().default(false),
  /**
   * The head of the hash chain the records are sealed into. Give it only when
   * the records come from a store that writes each record once and seals it
   * as it is written: giving it prints that statement on every file.
   */
  seal: z.strictObject({ sealed_records: z.number().int().min(0), last_sealed_at: instant.nullable(), head_hash: z.string().regex(/^[0-9a-f]{64}$/, 'must be a SHA-256 hash in hexadecimal') }).optional(),
})
type Seal = NonNullable<z.infer<typeof Options>['seal']>

// ── where a certification stands ─────────────────────────────────────────────

interface Status {
  program: FileProgram
  standing: Standing
  service_class: string | null
  decision_date: string | null
  expires_on: string | null
  days_left: number | null
  restrictions: string | null
  ineligible_until: string | null
  certificate: Certificate | null
  /** The program's status dates, each with the newest evidence of its kind. */
  dates: { label: string; on: string | null }[]
  out_of_service_since: string | null
  /** Where the person is to be retrained before going on. */
  retraining: Retraining | null
}

/** One line for each program the person has a decision under, by the rule in certification/standing.ts. */
function standings(words: Words, vertical: VerticalConfig, file: CertificationFile, today: string, problems: string[]): Status[] {
  const out: Status[] = []
  for (const program of words.programs) {
    for (const s of programStandings(file, program, today, problems, program.file.reference)) {
    const dated = s.standing === 'current' || s.standing === 'expired' || s.standing === 'suspended'
    const cert = s.certified
    out.push({
      program,
      standing: s.standing,
      service_class: s.service_class,
      decision_date: cert?.decision_date ?? null,
      expires_on: dated ? (cert?.expires_on ?? null) : null,
      days_left: s.days_left,
      restrictions: cert?.restrictions ?? null,
      ineligible_until: s.standing === 'revoked' ? (s.state?.ineligible_until ?? null) : null,
      certificate: s.certificate,
      // A date counted from evidence under any program is so marked in the vertical.
      dates: program.file.status_dates.map((d) => ({ label: d.label, on: newestEvidence(file, d.evidence_kind, (e) => d.any_program || e.program === program.id)?.event_date ?? null })),
      out_of_service_since: s.out_of_service_since,
      // Only while the certification could be relied on: one that has ended is not retrained into force.
      retraining: s.standing === 'current' ? retrainingIndicated(vertical, program, file, today) : null,
    })
    }
  }
  return out
}

/** How a certification reads, in its program's words for the end of its term. Under the vertical's warning_days it counts down. */
function standingWords(s: Status, warningDays: number): string {
  const end = s.program.expiry
  switch (s.standing) {
    case 'suspended':
      return 'Suspended'
    case 'revoked':
      return s.ineligible_until ? `Revoked · ineligible until ${day(s.ineligible_until)}` : 'Revoked'
    case 'denied':
      return 'Denied'
    case 'expired':
      return s.days_left === -1 && end.overdue_one_day ? end.overdue_one_day : end.overdue.replace('{days}', days(-(s.days_left ?? 0)))
    default: {
      if (s.retraining) return s.program.retraining!.standing
      const n = s.days_left ?? 0
      if (n > warningDays) return 'Current'
      return n === 0 ? end.due_today : end.due_in.replace('{days}', days(n))
    }
  }
}

// ── what the records must be before anything is printed ──────────────────────

function fileProblems(words: Words, vertical: VerticalConfig, file: CertificationFile, withResults: boolean): string[] {
  const problems: string[] = []
  const who = `${file.worker.name} (${file.worker.number})`
  const say = (text: string) => problems.push(`${who}: ${text}`)
  const ids = <T extends { id: string }>(list: T[], what: string) => {
    const seen = new Set<string>()
    for (const r of list) {
      if (seen.has(r.id)) say(`${what} ${r.id} is in the file twice`)
      seen.add(r.id)
    }
    return seen
  }
  const decisionIds = ids(file.decisions, 'decision')
  const evidenceIds = ids(file.evidence, 'evidence')
  const certificateIds = ids(file.certificates, 'certificate')
  const examinationIds = ids(file.examinations, 'examination')
  const classOf = (programId: string, serviceClass: string, what: string) => {
    const program = words.program(programId)
    if (!program) say(`${what} is under ${words.w.program_word} "${programId}"; this file covers ${words.covered}`)
    else if (!words.classTitle(programId, serviceClass)) say(`${what} names the ${words.w.class_word} "${serviceClass}", which ${program.file.reference} does not have (it has: ${program.service_classes.map((c) => c.id).join(', ')})`)
  }
  for (const d of file.decisions) {
    classOf(d.program, d.service_class, `the decision of ${d.decision_date}`)
    if ((d.decision === 'certified' || d.decision === 'recertified') && !d.expires_on) say(`the certification of ${d.decision_date} has no ${words.program(d.program)?.expiry.date_noun ?? 'expiry date'}`)
    for (const id of d.relied_on) if (!evidenceIds.has(id)) say(`the decision of ${d.decision_date} relies on evidence ${id}, which is not in the file`)
    if (d.examination_id && !words.w.medical_examinations) say(`the decision of ${d.decision_date} relies on a medical examination, and these programs rely on none`)
  }
  for (const e of file.evidence) {
    if (e.program !== null && !words.program(e.program)) say(`the evidence of ${e.event_date} is under ${words.w.program_word} "${e.program}"; this file covers ${words.covered}`)
    if (!Object.hasOwn(words.w.evidence_kinds, e.kind)) say(`the evidence of ${e.event_date} is of a kind this file does not have: "${e.kind}"`)
    else for (const problem of detailProblems(vertical, e)) say(`the evidence of ${e.event_date}: ${problem}`)
  }
  for (const c of file.certificates) {
    classOf(c.program, c.service_class, `certificate ${c.certificate_number}`)
    if (!decisionIds.has(c.decision_id)) say(`certificate ${c.certificate_number} was issued on a decision that is not in the file`)
    if (c.temporary && !c.valid_until) say(`temporary certificate ${c.certificate_number} does not say how long it is valid`)
  }
  for (const m of file.examinations) {
    for (const [sense, value] of [['vision', m.vision], ['hearing', m.hearing]] as const) {
      if (!ACUITY_LABEL[value]) say(`the examination of ${m.exam_date} gives ${sense} as "${value}", which is not one of: ${Object.keys(ACUITY_LABEL).join(', ')}`)
    }
  }
  if (withResults) {
    for (const m of file.examination_summaries) if (!examinationIds.has(m.examination_id)) say(`the examination of ${m.exam_date} is in the summaries and its results are not in the file`)
  }
  const targets = { decision: decisionIds, evidence: evidenceIds, certificate: certificateIds, examination: examinationIds }
  for (const a of file.amendments) if (!targets[a.target].has(a.target_id)) say(`an amendment corrects the ${a.target} ${a.target_id}, which is not in the file`)
  for (const a of file.attachments) if (!targets[a.target].has(a.target_id)) say(`the attached file "${a.file_name}" is kept with the ${a.target} ${a.target_id}, which is not in the file`)
  return problems
}

// ── the file on one person ───────────────────────────────────────────────────

interface Print {
  words: Words
  vertical: VerticalConfig
  employer: string
  foot: string
  today: string
  printedAt: string
  producedBy: string
  when: (value: string | null) => string
  designations: Designation[]
  /** The tenant's features on, for list headings that print only with one. */
  features: string[]
  seal: Seal | undefined
}

function personFile(p: Print, file: CertificationFile, statuses: Status[], withResults: boolean): Uint8Array {
  const { worker } = file
  const { when } = p
  const { w } = p.words
  const evidenceLabel = (kind: string) => w.evidence_kinds[kind]!
  const s = new Sheet('CERTIFICATION RECORD', `${p.employer} · ${worker.name} · ${w.person_number.word} ${worker.number}${w.file_citation ? ` · ${w.file_citation}` : ''}`, p.foot)
  // "Not changed since" is true of a record only where the store it came from cannot change it.
  const kept = p.seal ? ' Not changed since.' : ''
  const by = (name: string | null, moment: string | null) => `Entered by ${name ?? 'unknown'}, ${when(moment)}.${kept}`

  s.pairs([
    ['Name', worker.name],
    [w.person_number.heading, worker.number],
    ['Hired', day(worker.hire_date)],
    ['On the roster', worker.active ? 'Active' : 'Not active'],
    [`${capital(w.employer_word)}-issued device`, worker.employer_issued_device ? 'Yes' : 'No'],
  ])
  // In full: a line cut short is not a true copy. Where no program's certificate carries a description, "none on record" would read as a gap, so the line is left out unless one is on record.
  if (worker.physical_description !== null || p.words.programs.some((program) => program.card.physical_description)) {
    s.para(`Physical description: ${worker.physical_description ?? 'none on record'}`, { size: 10, gap: 6 })
  }

  s.section('Where each certification stands')
  if (statuses.length === 0) s.para('No decision is on record for this person.', { gray: 0.4 })
  for (const r of statuses) {
    s.entry(
      `${r.program.file.label} (${r.program.file.reference}): ${standingWords(r, w.warning_days)}`,
      [
        r.service_class ? `${p.words.classTitle(r.program.id, r.service_class)}. Decided ${day(r.decision_date)}${r.expires_on ? `; ${r.program.expiry.date} ${day(r.expires_on)}` : ''}.` : '',
        r.restrictions ? `Conditions and limitations: ${r.restrictions}` : '',
        r.certificate ? `Certificate ${r.certificate.certificate_number}, issued ${day(r.certificate.issued_on)} (${r.certificate.form}).` : '',
        ...r.dates.map((d) => `${d.label}: ${day(d.on)}.`),
        r.out_of_service_since ? `Not in certified service since ${day(r.out_of_service_since)}.` : '',
        r.retraining
          ? `To be retrained before going on (${r.program.retraining!.authority}): ${evidenceLabel(r.retraining.trigger.kind).toLowerCase()} on ${day(r.retraining.trigger.event_date)}. Still to be done: ${missingWords(r.retraining.missing).toLowerCase()}.`
          : '',
      ],
      `As of ${day(p.today)}.`,
    )
  }

  // Newest first, whatever order they were handed over in: the same file is the same print.
  const latestFirst = newestFirst<{ id: string; recorded_at: string | null }>(() => '', (x) => x.recorded_at)
  const amended = (target: string, id: string) =>
    file.amendments
      .filter((x) => x.target === target && x.target_id === id)
      .sort(latestFirst)
      .map((x) => `AMENDED ${when(x.recorded_at)} by ${x.recorded_by ?? 'unknown'}: ${x.amendment} Reason: ${x.reason}`)
  const extras = (target: string, id: string) => [
    ...file.attachments
      .filter((x) => x.target === target && x.target_id === id)
      .sort(latestFirst)
      .map((x) => `File: ${x.file_name} (${x.size_bytes.toLocaleString('en-US')} bytes)${x.kept_in_records ? ', kept in the records' : ''}. SHA-256 ${x.sha256}`),
    ...amended(target, id),
  ]
  const classLabel = (program: string, serviceClass: string) => p.words.classTitle(program, serviceClass)!
  const programLabel = (program: string) => p.words.program(program)!.file.label

  s.section(
    'Decisions',
    p.seal ? 'Newest first. A decision is written once; a correction appears under it as an amendment and leaves it as it was.' : 'Newest first. A correction is printed under the decision it corrects, as an amendment.',
  )
  if (file.decisions.length === 0) s.para('None.', { gray: 0.4 })
  for (const d of [...file.decisions].sort(decisionOrder)) {
    const relied = d.relied_on.map((id) => {
      const e = file.evidence.find((x) => x.id === id)!
      return `${evidenceLabel(e.kind)} ${day(e.event_date)}`
    })
    s.entry(
      `${day(d.decision_date)} · ${DECISION_LABEL[d.decision]} · ${programLabel(d.program)}, ${classLabel(d.program, d.service_class)}`,
      [
        d.expires_on ? `${capital(p.words.program(d.program)!.expiry.date)} ${day(d.expires_on)}.` : '',
        d.restrictions ? `Conditions and limitations: ${d.restrictions}` : '',
        d.carried_forward ? `Entered from the ${w.employer_word}'s earlier file; that file is the record for this decision.` : '',
        d.relies_on_other_employer ? (w.notes.other_employer ?? `Relies on a certification by another ${w.employer_word}.`) : '',
        d.basis ? `Basis: ${d.basis}` : '',
        d.ineligible_until ? `Ineligible until ${day(d.ineligible_until)}.` : '',
        relied.length ? `Relied on ${relied.length} item${relied.length === 1 ? '' : 's'} of evidence${d.examination_id ? ' and a vision and hearing examination' : ''}: ${relied.join('; ')}.` : '',
        ...extras('decision', d.id),
      ],
      by(d.recorded_by, d.recorded_at),
    )
  }

  s.section(`What the ${w.employer_word} relied on`, w.evidence_summary ? `${w.evidence_summary} Newest first.` : 'Newest first.')
  if (file.evidence.length === 0) s.para('None.', { gray: 0.4 })
  for (const e of [...file.evidence].sort(newestFirst<Evidence>((x) => x.event_date, (x) => x.recorded_at))) {
    s.entry(
      `${day(e.event_date)} · ${evidenceLabel(e.kind)}${e.program ? ` · ${p.words.program(e.program)!.file.reference}` : ''} · ${RESULT_LABEL[e.result]}${e.score !== null ? ` (${e.score})` : ''}`,
      [e.summary, ...detailLines(p.vertical, e, (d) => day(d)), e.source ? `From: ${e.source}` : '', e.conducted_by ? `Given by: ${e.conducted_by}` : '', e.entered_late ? (w.notes.entered_late ?? 'Marked as entered late.') : '', ...extras('evidence', e.id)],
      by(e.recorded_by, e.recorded_at),
    )
  }

  if (w.medical_examinations) medicalSection(s, file, withResults, extras, by)

  s.section('Certificates issued')
  if (file.certificates.length === 0) s.para('None.', { gray: 0.4 })
  for (const c of [...file.certificates].sort(newestFirst<Certificate>(() => '', (x) => x.recorded_at))) {
    s.entry(
      `${c.certificate_number} · issued ${day(c.issued_on)} · ${c.temporary ? `temporary replacement, valid to ${day(c.valid_until)}` : c.form}`,
      [
        `${programLabel(c.program)}, ${classLabel(c.program, c.service_class)}. Effective ${day(c.effective_date)}; ${p.words.program(c.program)!.expiry.date} ${day(c.expires_on)}.`,
        c.restrictions ? `Conditions and limitations: ${c.restrictions}` : '',
        c.issued_late ? (w.notes.issued_late ?? 'Marked as issued late.') : '',
        `Signed by ${c.signed_by ?? 'unknown'}, ${c.signer_title}.`,
        ...amended('certificate', c.id),
      ],
      `Issued ${when(c.recorded_at)}.${kept}`,
    )
  }

  if (p.seal) {
    s.section(`How these records are kept${w.keeping ? ` (${w.keeping.heading_citation})` : ''}`)
    s.para(
      "Each record above was written once by the account named on it, with that person's certification, and cannot be changed or removed by anyone using the application. A correction is an amendment kept beside the record. Every record is sealed into a chain of SHA-256 hashes as it is written.",
      { size: 9 },
    )
    s.para(`When this was printed the chain held ${p.seal.sealed_records.toLocaleString('en-US')} sealed records, the last sealed ${when(p.seal.last_sealed_at)}. Head: ${p.seal.head_hash}`, { size: 8.5, font: 'mono', gray: 0.25 })
  } else {
    s.section('About this print')
    s.para(
      `This print was made from the certification records handed to it. It makes no statement about how those records are stored, or whether one can be changed after it is written: the ${w.employer_word} answers for its record keeping${w.keeping ? ` under ${w.keeping.prose_citation}` : ''}.`,
      { size: 9 },
    )
  }
  s.para(`Printed ${when(p.printedAt)} by ${p.producedBy}.`, { size: 8.5, gray: 0.35 })

  const representatives = p.designations.filter((d) => d.kind === 'records_representative' && inForce(d, p.today))
  s.signatureBlock(
    [
      `I am a representative of ${p.employer} designated to authenticate its records. I certify that this is a true and accurate copy of the ${w.employer_word}'s records for the person named above, as they stood when it was printed.`,
      representatives.length ? `Designated: ${representatives.map((d) => `${d.person_name}${d.title ? `, ${d.title}` : ''}`).join('; ')}.` : 'No representative is designated yet.',
      'Unsigned, this is a working copy.',
    ],
    ['Name and title', 'Signature', 'Date'],
  )
  return s.toBytes()
}

/** The vision and hearing section, where the vertical's programs rely on those examinations. */
function medicalSection(s: Sheet, file: CertificationFile, withResults: boolean, extras: (target: string, id: string) => string[], by: (name: string | null, moment: string | null) => string): void {
  const results = withResults ? [...file.examinations].sort((a, b) => (a.exam_date < b.exam_date ? 1 : a.exam_date > b.exam_date ? -1 : a.id < b.id ? -1 : 1)) : []
  s.section(
    'Vision and hearing',
    results.length
      ? 'Medical information. Kept apart and confidential (29 CFR 1630.14(c)(1)); printed here by a medical records custodian.'
      : 'The results are medical information, kept apart and confidential (29 CFR 1630.14(c)(1)). A medical records custodian prints them. This print shows what the certification decision was told.',
  )
  if (results.length) {
    for (const m of results) {
      s.entry(
        `${day(m.exam_date)} · examined by ${m.examiner}`,
        [
          `Vision: ${ACUITY_LABEL[m.vision]}. Hearing: ${ACUITY_LABEL[m.hearing]}.`,
          `Results: ${m.results}`,
          m.examiner_opinion ? `Examiner's opinion: ${m.examiner_opinion}` : '',
          m.restrictions ? `For the certificate: ${m.restrictions}` : '',
          ...extras('examination', m.id),
        ],
        by(m.recorded_by, m.recorded_at),
      )
    }
  } else if (file.examination_summaries.length) {
    for (const m of [...file.examination_summaries].sort((a, b) => (a.exam_date < b.exam_date ? 1 : a.exam_date > b.exam_date ? -1 : a.examination_id < b.examination_id ? -1 : 1))) {
      s.entry(`${day(m.exam_date)} · ${m.standard_met ? 'the standard is met' : 'the standard is not met'}`, [m.restrictions ? `For the certificate: ${m.restrictions}` : ''], 'Results held by the medical records custodian.')
    }
  } else s.para('None on record.', { gray: 0.4 })

}

// ── the list ─────────────────────────────────────────────────────────────────

/** The list of certified and qualified persons, and the people the company has designated. */
function certifiedList(p: Print, people: { file: CertificationFile; statuses: Status[] }[]): { pdf: Uint8Array; listed: number } {
  const list = p.words.w.list!
  const s = new Sheet(list.title, `${p.employer} · as of ${day(p.today)}${list.citation ? ` · ${list.citation}` : ''}`, p.foot)
  const columns = [s.left, s.left + 150, s.left + 215, s.left + 345, s.left + 420] as const
  let listed = 0
  const table = (program: FileProgram) => {
    const rows = people
      .flatMap(({ file, statuses }) => statuses.filter((r) => r.program.id === program.id && (r.standing === 'current' || r.standing === 'suspended') && file.worker.active).map((r) => ({ worker: file.worker, r })))
      .sort((a, b) => a.worker.name.localeCompare(b.worker.name, 'en') || (a.worker.number < b.worker.number ? -1 : 1))
    s.section(program.file.list_title)
    if (rows.length === 0) return void s.para('None.', { gray: 0.4 })
    s.need(16)
    ;['Name', capital(p.words.w.person_number.word), program.file.class_heading, 'Certified', program.expiry.heading].forEach((heading, i) => s.pdf.text(heading.toUpperCase(), columns[i]!, s.y, { size: 7, font: 'bold', gray: 0.45 }))
    s.y += 12
    for (const { worker, r } of rows) {
      s.need(15)
      s.pdf.text(ellipsize(worker.name, 144, 9.5), columns[0], s.y, { size: 9.5 })
      s.pdf.text(ellipsize(worker.number, 60, 9.5, 'mono'), columns[1], s.y, { size: 9.5, font: 'mono' })
      const mark = r.standing === 'suspended' ? ' (suspended)' : r.retraining ? ' *' : ''
      s.pdf.text(ellipsize(r.service_class ? p.words.classTitle(program.id, r.service_class)! : '—', 126 - (mark ? 6 * mark.length : 0), 9.5) + mark, columns[2], s.y, { size: 9.5 })
      s.pdf.text(day(r.decision_date), columns[3], s.y, { size: 9.5 })
      s.pdf.text(day(r.expires_on), columns[4], s.y, { size: 9.5 })
      s.y += 14
      listed++
    }
    if (rows.some(({ r }) => r.retraining)) s.para(`* ${program.retraining!.standing} (${program.retraining!.authority}). The person's file says why.`, { size: 8.5, gray: 0.3 })
    s.y += 4
  }
  // Where the vertical lists programs in use, one nobody on the roster has ever had a decision under is left off; one whose people have all lapsed reads "None."
  const inUse = (program: FileProgram) => people.some(({ file }) => file.decisions.some((d) => d.program === program.id))
  for (const program of p.words.programs) if (list.programs === 'every_program' || inUse(program)) table(program)

  const named = (kind: string) => {
    const held = p.designations.filter((d) => d.kind === kind && inForce(d, p.today))
    if (held.length === 0) s.para('None designated.', { gray: 0.4 })
    for (const d of held) s.para(`${d.person_name}${d.title ? `, ${d.title}` : ''}. Designated ${day(d.designated_on)}.`, { size: 9.5, gap: 1 })
  }
  for (const d of list.designations) {
    if (d.feature_flag && !p.features.includes(d.feature_flag)) continue
    s.section(d.title)
    named(d.kind)
  }

  s.y += 6
  s.para(
    `Printed ${p.when(p.printedAt)} by ${p.producedBy}.${list.closing ? ` ${list.closing}` : ''}`,
    { size: 8, gray: 0.4 },
  )
  return { pdf: s.toBytes(), listed }
}

// ── the export ───────────────────────────────────────────────────────────────

const safeName = (name: string) => name.replace(/[^\w.-]+/g, '_')

function build(input: AdapterInput): AdapterOutput {
  const { tenant } = input
  const words = wordsOf(input.vertical)
  const { w } = words
  const parsed = Options.safeParse(input.options)
  if (!parsed.success) {
    throw new ExportError('invalid_options', 'A certification print needs to be told who is printing it.', parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`))
  }
  const o = parsed.data
  const zone = tenant.time_zone ?? 'UTC'
  const today = dateIn(zone, input.generated_at)
  const files = input.certification_files
  if (files.length === 0) throw new ExportError('nothing_to_export', 'No certification file was handed over. Nothing was printed.')

  if (o.documents.includes('list') && !w.list) {
    throw new ExportError('invalid_options', `${input.vertical.identity.industry_name} has no list of certified persons configured. Nothing was printed.`)
  }
  if (o.documents.includes('list') && !o.complete_roster) {
    throw new ExportError(
      'invalid_options',
      `The list of certified persons is the ${w.employer_word}'s whole list. It is printed only when the files of everyone on the certification roster are handed over and the request says so (complete_roster).`,
    )
  }
  const medical = files.filter((f) => f.examinations.length || f.amendments.some((a) => a.target === 'examination') || f.attachments.some((a) => a.target === 'examination'))
  if (!w.medical_examinations) {
    if (o.include_medical_results) throw new ExportError('invalid_options', `The certification programs of ${input.vertical.identity.industry_name} rely on no medical examination, so there are no results to print. Nothing was printed.`)
    const examined = [...new Set([...medical, ...files.filter((f) => f.examination_summaries.length)])]
    if (examined.length) {
      throw new ExportError(
        'invalid_records',
        `Medical examination records were handed over, and the certification programs of ${input.vertical.identity.industry_name} rely on none. Nothing was printed: medical records are not loaded where nothing needs them.`,
        examined.map((f) => `${f.worker.name} (${f.worker.number})`),
      )
    }
  } else if (o.include_medical_results) {
    const custodian = o.produced_by_user_id !== undefined && input.designations.some((d) => d.kind === 'medical_custodian' && d.user_id === o.produced_by_user_id && inForce(d, today))
    if (!custodian) {
      throw new ExportError(
        'invalid_options',
        'Vision and hearing results are medical information (29 CFR 1630.14(c)(1)). They are printed only for an account that holds a medical records custodian designation in force today, and this request does not name one. Nothing was printed.',
      )
    }
  } else if (medical.length) {
    throw new ExportError(
      'invalid_records',
      'Medical examination results were handed over on a request that is not a medical records custodian\'s (29 CFR 1630.14(c)(1)). Nothing was printed. Hand over the summaries only, or have a custodian ask for the results.',
      medical.map((f) => `${f.worker.name} (${f.worker.number})`),
    )
  }

  const problems: string[] = []
  const numbers = new Map<string, CertificationFile>()
  for (const f of files) {
    if (numbers.has(f.worker.number)) problems.push(`${w.person_number.word} number ${f.worker.number} has two files (${numbers.get(f.worker.number)!.worker.name} and ${f.worker.name})`)
    numbers.set(f.worker.number, f)
  }
  for (const d of input.designations) if (!w.designation_kinds.includes(d.kind)) problems.push(`the designation of ${d.person_name} is of a kind this print does not have: "${d.kind}"`)
  const people = files.map((file) => {
    const found = fileProblems(words, input.vertical, file, o.include_medical_results)
    problems.push(...found)
    // A file with a record that cannot be placed is not read for where it stands: the first problem is the one to fix.
    return { file, statuses: found.length ? [] : standings(words, input.vertical, file, today, problems) }
  })
  if (problems.length) throw new ExportError('invalid_records', `${problems.length} problem(s) in the certification records; nothing was printed.`, problems.slice(0, 25))

  const unknown = (o.employee_numbers ?? []).filter((n) => !numbers.has(n))
  if (unknown.length) throw new ExportError('invalid_options', `No file was handed over for ${w.person_number.word} number ${unknown.join(', ')}. Nothing was printed.`)

  const print: Print = {
    words,
    vertical: input.vertical,
    employer: tenant.display_name,
    foot: `Printed from the ${w.employer_word}'s own certification records as its people entered them. Not verified by ${tenant.provider_name ?? tenant.product_name}.`,
    today,
    printedAt: input.generated_at,
    producedBy: o.produced_by,
    when: (value) => printTime(value, zone),
    // Newest designation first, whatever order they were handed over in.
    designations: [...input.designations].sort((a, b) => (a.designated_on !== b.designated_on ? (a.designated_on < b.designated_on ? 1 : -1) : a.person_name.localeCompare(b.person_name, 'en') || (a.id < b.id ? -1 : 1))),
    features: tenant.enabled_features,
    seal: o.seal,
  }
  const out: ExportFile[] = []
  const included = new Set<string>()
  const excluded: { record_id: string; reason: string }[] = []
  if (o.documents.includes('files')) {
    const names = new Set<string>()
    for (const { file, statuses } of people) {
      if (o.employee_numbers && !o.employee_numbers.includes(file.worker.number)) {
        if (!o.documents.includes('list')) excluded.push({ record_id: file.id, reason: `The file of ${file.worker.name} (${file.worker.number}) was not asked for.` })
        continue
      }
      const name = safeName(`certification_file_${file.worker.number}_${today}.pdf`)
      if (names.has(name)) throw new ExportError('invalid_records', `Two ${w.person_number.word} numbers make the same file name (${name}); nothing was printed.`)
      names.add(name)
      const withResults = o.include_medical_results && file.examinations.length > 0
      const notes = [
        ...(withResults ? ['Contains vision and hearing results: medical information, confidential under 29 CFR 1630.14(c)(1).'] : []),
        ...(o.seal ? [] : ['Printed without a statement of how the records are kept: the request carried no seal.']),
      ]
      out.push({ name, media_type: 'application/pdf', content: personFile(print, file, statuses, o.include_medical_results), ...(notes.length ? { notes } : {}) })
      included.add(file.id)
    }
  }
  if (o.documents.includes('list')) {
    const { pdf, listed } = certifiedList(print, people)
    out.push({
      name: `certified_persons_${today}.pdf`,
      media_type: 'application/pdf',
      content: pdf,
      notes: [`Built from the ${files.length} certification file${files.length === 1 ? '' : 's'} handed over as the whole roster; ${listed} certification${listed === 1 ? '' : 's'} listed.`],
    })
    for (const f of files) included.add(f.id)
  }
  return { files: out, included: [...included], excluded }
}

export const certificationFileAdapter: ComplianceAdapter = {
  id: 'certification_file',
  vertical_id: null,
  formats: ['crew_certification_file', 'operator_certification_file'],
  reads: ['certification_files', 'designations'],
  check: (vertical) => {
    if (!vertical.certification_file) return ['the certification file takes its words from certification_file, and the vertical has none']
    return vertical.certification_programs.length ? [] : ['the certification file prints the certification programs of the vertical, and certification_programs is empty']
  },
  // The seal, whether the roster is whole and whether results were read are the store's to say, never the caller's.
  fromStore: (facts, { seal: _seal, ...options }) => ({
    produced_by: facts.exported_by,
    ...options,
    ...(facts.user_id ? { produced_by_user_id: facts.user_id } : {}),
    complete_roster: facts.whole_roster,
    include_medical_results: facts.medical_results,
    ...(facts.seal ? { seal: facts.seal } : {}),
  }),
  requires_intake_fields: [],
  requires_severity_tiers: [],
  build: (_formatId, input) => build(input),
}
