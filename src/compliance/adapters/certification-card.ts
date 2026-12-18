import { z } from 'zod'
import { type Certificate, type ProgramStanding, certificateOrder, classStanding, newestEvidence } from '../../certification/standing.ts'
import { type Retraining, missingWords, refreshStops, refreshText, retrainingIndicated } from '../../certification/requirements.ts'
import type { CertificationProgram } from '../../config/schema.ts'
import { dateIn, printDay as day } from '../../export/dates.ts'
import { PdfDoc, ellipsize, textWidth, wrapText } from '../../export/pdf.ts'
import { type AdapterInput, type AdapterOutput, type ComplianceAdapter, ExportError, type ExportFile } from '../adapter.ts'
import type { CertificationFile } from '../records.ts'

/**
 * The certificate at wallet size, front and back, for any line of work whose
 * vertical file describes its certification programs. What the card says,
 * and for which programs, is the vertical's `certification_programs`: the
 * title, the statement of the determination, the dates it carries, whether it
 * carries a physical description or the year of birth, and the notice on the
 * back. The layout is one: a card 3.375 by 2.125 inches.
 *
 * A card is printed only for a certificate that a person could carry that
 * day. Each certificate that is not printed is listed with the reason:
 *
 *   - the holder is no longer on the certification roster;
 *   - the certification is not current: expired, suspended, revoked, denied;
 *   - the certificate was issued on an earlier certification, or has been
 *     replaced by a later certificate, or is dated after the day of printing;
 *   - a temporary certificate has lapsed;
 *   - the program wants a signature and none is on record;
 *   - a date the program cannot do without is not on record;
 *   - the file cannot say which certification is in force.
 *
 * A request that names certificates gets all of them or none: if any named
 * certificate cannot be printed, nothing is.
 *
 * What the certificate said on the day it was issued (the employer's name,
 * the holder's name, number and description, the year of birth, the
 * statement) is printed as issued. A certificate entered from an earlier
 * system that did not keep one of these prints the value the file has today,
 * and the file says so in its notes.
 *
 * The dates of the newest evidence (an observation, a test, a training, an
 * evaluation) are as of the day the card is printed, as the electronic
 * certificate shows them. After a later one the card is printed again.
 *
 * Medical results are never on a card. Results handed over are refused, not
 * ignored: they should never have been loaded for this.
 */

const CARD_W = 243 // 3.375 in
const CARD_H = 153 // 2.125 in: an ordinary pocket wallet
const CARD_X = 10
/** The statement of the determination, and the notice at the foot of the back: their size, and the most lines each may take. */
const STATEMENT_SIZE = 7
const STATEMENT_LINES = 4
const NOTICE_SIZE = 6
const NOTICE_LINES = 3

const Options = z.strictObject({
  /** Print only these certificates. Each must be printable, or nothing is printed. */
  certificate_numbers: z.array(z.string().trim().min(1)).min(1).optional(),
})

interface Card {
  file: CertificationFile
  program: CertificationProgram
  certificate: Certificate
  class_title: string
  dates: { label: string; on: string | null; conducted_by: string | null; conducted_by_label: string | undefined }[]
  employer: string
  holder_name: string
  holder_number: string
  description: string | null
  birth_year: number | null
  statement: string
  notes: string[]
}

export const fileName = (certificateNumber: string) => `certificate_${certificateNumber}.pdf`.replace(/[^\w.-]+/g, '_')

/** The record cannot be placed: an unknown program or class, a decision not in the file, a temporary certificate with no end. Each refuses the whole export. */
function placementProblems(files: CertificationFile[], programs: Map<string, CertificationProgram>): string[] {
  const problems: string[] = []
  const numbers = new Map<string, string>()
  for (const file of files) {
    const who = `${file.worker.name} (${file.worker.number})`
    const decisions = new Set(file.decisions.map((d) => d.id))
    for (const c of file.certificates) {
      const program = programs.get(c.program)
      if (!program) problems.push(`${who}: certificate ${c.certificate_number} is under "${c.program}", which is not one of this line of work's certification programs (${[...programs.keys()].join(', ') || 'none'})`)
      else if (!program.service_classes.some((k) => k.id === c.service_class)) problems.push(`${who}: certificate ${c.certificate_number} names the class "${c.service_class}", which ${program.title} does not have`)
      if (!decisions.has(c.decision_id)) problems.push(`${who}: certificate ${c.certificate_number} was issued on a decision that is not in the file`)
      if (c.temporary && !c.valid_until) problems.push(`${who}: temporary certificate ${c.certificate_number} does not say how long it is valid`)
      const seen = numbers.get(c.certificate_number)
      if (seen) problems.push(`certificate number ${c.certificate_number} is on two certificates (${seen} and ${who})`)
      numbers.set(c.certificate_number, who)
    }
  }
  return problems
}

/** Why a certificate cannot be carried on `today`, or null when it can. */
function whyNot(file: CertificationFile, program: CertificationProgram, c: Certificate, now: ProgramStanding | null, fileProblems: string[], today: string): string | null {
  if (c.issued_on > today) return `it was issued on ${c.issued_on}, after the day the card is printed`
  if (!file.worker.active) return 'the holder is no longer on the certification roster'
  if (fileProblems.length) return `the file cannot say which certification is in force: ${fileProblems.join('; ')}`
  if (!now) return `there is no ${program.title} certification on record`
  if (now.standing !== 'current') return `the ${program.title} certification is ${now.standing === 'expired' ? program.expiry.lapsed : now.standing}`
  if (c.decision_id !== now.certified?.id) return 'it was issued on an earlier certification'
  // A person stopped from service does not carry a card that says they may do the work.
  if (now.out_of_service_since) return `the holder is stopped from ${program.title} service since ${now.out_of_service_since}, and not returned to it`
  const onDecision = file.certificates.filter((x) => x.decision_id === c.decision_id && x.issued_on <= today)
  if (c.temporary) {
    if (c.valid_until! < today) return `the temporary certificate lapsed after ${c.valid_until}`
    const later = onDecision.filter((x) => x.id !== c.id && (x.issued_on > c.issued_on || (x.issued_on === c.issued_on && certificateOrder(x, c) < 0)))
    if (later.length) return `it was replaced by certificate ${later.sort(certificateOrder)[0]!.certificate_number}`
  } else {
    const newest = onDecision.filter((x) => !x.temporary).sort(certificateOrder)[0]
    if (newest && newest.id !== c.id) return `it was replaced by certificate ${newest.certificate_number}`
  }
  if (program.card.signature_required && !c.signed_by?.trim()) return 'no signature is on record'
  return null
}

/** A card is not carried while the holder is to be retrained: the rule says they do not go on until they are. */
function retrainingReason(input: AdapterInput, program: CertificationProgram, owed: Retraining): string {
  const trigger = input.vertical.certification_file?.evidence_kinds[owed.trigger.kind] ?? owed.trigger.kind
  return `the holder is to be retrained (${program.retraining!.authority}): ${trigger.toLowerCase()} on ${owed.trigger.event_date}, and since then no ${missingWords(owed.missing).toLowerCase()}`
}

function card(file: CertificationFile, program: CertificationProgram, c: Certificate, input: AdapterInput, today: string): Card | string {
  const notes: string[] = []
  const asIssued = <T>(value: T | null, today_: T | null, what: string): T | null => {
    if (value !== null) return value
    if (today_ !== null) notes.push(`Certificate ${c.certificate_number} does not record ${what} as issued; the card prints what the file says today.`)
    return today_
  }
  const serviceClass = program.service_classes.find((k) => k.id === c.service_class)!
  const showBirth = program.card.birth_year === 'always' || (program.card.birth_year === 'temporary' && c.temporary)
  const birth_year = showBirth ? asIssued(c.holder_birth_year, file.worker.birth_year, 'the year of birth') : null
  if (c.temporary && program.temporary?.requires_birth_year && birth_year === null) return 'the temporary certificate carries the year of birth, and none is on record'
  const dates: Card['dates'] = []
  if (!c.temporary) {
    for (const d of program.card.dates) {
      const e = newestEvidence(file, d.evidence_kind, (x) => (d.any_program || x.program === program.id) && (!d.passed_only || x.result === 'pass'), today)
      if (!e && d.required) return `there is no ${d.label.toLowerCase()} date on record`
      dates.push({ label: d.label, on: e?.event_date ?? null, conducted_by: e?.conducted_by ?? null, conducted_by_label: d.conducted_by_label })
    }
  }
  const employer = asIssued(c.employer_name, input.tenant.display_name, "the employer's name")!
  const fill = (template: string) => template.replaceAll('{employer}', employer).replaceAll('{service_class}', serviceClass.statement_name ?? serviceClass.title)
  // Read here only to check its length; the note on a statement not kept as issued is made below, in its usual place.
  const statement = c.statement ?? fill(program.statement)
  // The statement and the notice are printed whole or not at all: a determination cut off mid-sentence is not one.
  const tooLong = (text: string, size: number, max: number) => {
    const n = wrapText(text, CARD_W - 2 * CARD_X, size).length
    return n > max ? ` (${n} lines; the card has room for ${max})` : ''
  }
  const statementOver = tooLong(statement, STATEMENT_SIZE, STATEMENT_LINES)
  if (statementOver) return `the statement of the determination does not fit on the back of the card${statementOver}: shorten the program's statement or the class's statement name in the vertical file`
  const notice = c.temporary ? program.card.temporary_notice! : program.card.carry_notice
  const noticeOver = tooLong(notice, NOTICE_SIZE, NOTICE_LINES)
  if (noticeOver) return `the notice on the back of the card does not fit${noticeOver}: shorten it in the vertical file`
  return {
    file,
    program,
    certificate: c,
    class_title: serviceClass.title,
    dates,
    employer,
    holder_name: asIssued(c.holder_name, file.worker.name, "the holder's name")!,
    holder_number: asIssued(c.holder_number, file.worker.number, "the holder's number")!,
    description: program.card.physical_description ? asIssued(c.holder_description, file.worker.physical_description, 'the physical description') : null,
    birth_year,
    statement: asIssued(c.statement, fill(program.statement), 'the statement of the determination')!,
    notes,
  }
}

function cardPdf(k: Card): Uint8Array {
  const c = k.certificate
  const look = k.program.card
  const pdf = new PdfDoc({ width: CARD_W, height: CARD_H })
  const x = CARD_X
  const w = CARD_W - 2 * x
  let y = 9
  pdf.rect(0, 0, CARD_W, 24, { gray: 0.15 })
  pdf.text(ellipsize(k.employer.toUpperCase(), w, 9, 'bold'), x, y, { size: 9, font: 'bold', gray: 1 })
  y = 30
  pdf.text(c.temporary ? look.temporary_title! : look.title, x, y, { size: 7.5, font: 'bold' })
  // Where a long number would come within 4 points of the card's edge, it moves left.
  pdf.text(c.certificate_number, Math.min(CARD_W - x - 52, CARD_W - 4 - textWidth(c.certificate_number, 7.5, 'mono')), y, { size: 7.5, font: 'mono', gray: 0.3 })
  y += 13
  pdf.text(ellipsize(k.holder_name, w, 12, 'bold'), x, y, { size: 12, font: 'bold' })
  y += 16
  pdf.text(`${look.number_label} ${k.holder_number}${k.birth_year ? `   BORN ${k.birth_year}` : ''}`, x, y, { size: 7.5, font: 'mono' })
  y += 11
  pdf.text(ellipsize(k.class_title, w, 9), x, y, { size: 9 })
  y += 13
  const label = (t: string, v: string, lx: number) => {
    pdf.text(t, lx, y, { size: 5.5, font: 'bold', gray: 0.45 })
    pdf.text(v, lx, y + 7, { size: 8.5 })
  }
  label('EFFECTIVE', day(c.effective_date), x)
  label(c.temporary ? 'VALID UNTIL' : look.expires_label, day(c.temporary ? c.valid_until : c.expires_on), x + 112)
  y += 20
  if (k.dates.length) {
    k.dates.forEach((d, i) => label(d.label, day(d.on), x + 112 * i))
    y += 20
  }
  pdf.text(c.restrictions ? 'CONDITIONS AND LIMITATIONS: SEE REVERSE' : 'CONDITIONS AND LIMITATIONS: NONE', x, y, { size: 6, font: 'bold', gray: 0.2 })
  pdf.text(ellipsize(`Signed: ${c.signed_by ?? ''}, ${c.signer_title} · ${day(c.issued_on)}`, w, 6.5), x, CARD_H - 13, { size: 6.5, gray: 0.3 })

  pdf.addPage()
  y = 9
  for (const l of wrapText(k.statement, w, STATEMENT_SIZE)) {
    pdf.text(l, x, y, { size: 7 })
    y += 8.5
  }
  y += 3
  // What does not fit at the usual size is set smaller; what still does not
  // fit ends by saying where the rest is, so nothing is dropped unmarked.
  const block = (title: string, body: string, max: number) => {
    pdf.text(title, x, y, { size: 5.5, font: 'bold', gray: 0.45 })
    y += 7.5
    let size = 7.5
    let lines = wrapText(body, w, size)
    if (lines.length > max) {
      size = 6
      lines = wrapText(body, w, size)
      max += 1
    }
    if (lines.length > max) lines = [...lines.slice(0, max - 1), ellipsize(`${lines[max - 1]} ${look.overflow_note}`, w, size)]
    for (const l of lines) {
      pdf.text(l, x, y, { size })
      y += size + 1.5
    }
    y += 3
  }
  if (look.physical_description) block('PHYSICAL DESCRIPTION', k.description || '—', 2)
  block('CONDITIONS AND LIMITATIONS', c.restrictions || 'None', 4)
  for (const d of k.dates) if (d.conducted_by_label) block(d.conducted_by_label, d.conducted_by || '—', 1)
  const notice = c.temporary ? look.temporary_notice! : look.carry_notice
  for (const l of wrapText(notice, w, NOTICE_SIZE)) {
    pdf.text(l, x, Math.min(y, CARD_H - 9), { size: 6, gray: 0.3 })
    y += 7.5
  }
  return pdf.toBytes()
}

export const certificationCardAdapter: ComplianceAdapter = {
  id: 'certification_card',
  vertical_id: null,
  formats: ['certificate_card'],
  reads: ['certification_files'],
  requires_intake_fields: [],
  requires_severity_tiers: [],
  check: (vertical) => (vertical.certification_programs.length ? [] : ['the certificate card prints the certification programs of the vertical, and certification_programs is empty']),
  build(formatId: string, input: AdapterInput): AdapterOutput {
    if (formatId !== 'certificate_card') throw new ExportError('unknown_format', `The certification card adapter produces certificate_card, not "${formatId}".`)
    const parsed = Options.safeParse(input.options)
    if (!parsed.success) throw new ExportError('invalid_options', 'The only choice this export takes is which certificates to print (certificate_numbers).', parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`))
    const named = parsed.data.certificate_numbers
    const files = input.certification_files
    if (files.some((f) => f.examinations.length)) {
      throw new ExportError('invalid_records', 'Medical results were handed over. A certificate card never carries them, and they should not have been read for it. Nothing was printed.')
    }
    const programs = new Map(input.vertical.certification_programs.map((p) => [p.id, p]))
    const problems = placementProblems(files, programs)
    const all = files.flatMap((f) => f.certificates.map((c) => c.certificate_number))
    for (const n of named ?? []) if (!all.includes(n)) problems.push(`certificate ${n} is not in the files handed over`)
    if (problems.length) throw new ExportError('invalid_records', 'Some records cannot be placed, so no card was printed.', problems)

    const today = dateIn(input.tenant.time_zone ?? 'UTC', input.generated_at)
    const cards: Card[] = []
    const excluded: AdapterOutput['excluded'] = []
    for (const file of files) {
      for (const program of programs.values()) {
        const certificates = file.certificates.filter((c) => c.program === program.id && (!named || named.includes(c.certificate_number)))
        if (!certificates.length) continue
        for (const c of [...certificates].sort((a, b) => (a.issued_on === b.issued_on ? certificateOrder(b, a) : a.issued_on < b.issued_on ? -1 : 1))) {
          // The certification the card rests on: the program's, or, where each class stands on its own, the card's class's.
          const fileProblems: string[] = []
          const now = classStanding(file, program, c.service_class, today, fileProblems, program.title)
          const owed = retrainingIndicated(input.vertical, program, file, today)
          const reason = whyNot(file, program, c, now, fileProblems, today) ?? (owed ? retrainingReason(input, program, owed) : null)
          // Nor while a check the program has done again is past an interval that stops work.
          const stale = refreshStops(input.vertical, program, file, c.service_class ?? null, today)
          const built = reason ? reason : card(file, program, c, input, today)
          const made = typeof built !== 'string' && stale ? `the holder may not work under it until the check is done again: ${refreshText(stale)}` : built
          if (typeof made === 'string') excluded.push({ record_id: c.id, reason: `${c.certificate_number}, ${file.worker.name} (${file.worker.number}): ${made}` })
          else cards.push(made)
        }
      }
    }
    if (named && excluded.length) throw new ExportError('invalid_options', 'Not every certificate named can be printed, so none was.', excluded.map((e) => e.reason))
    if (!cards.length) throw new ExportError('nothing_to_export', `No certificate in the files handed over can be carried on ${today}.`, excluded.map((e) => e.reason))
    const out: ExportFile[] = cards.map((k) => ({ name: fileName(k.certificate.certificate_number), media_type: 'application/pdf', content: cardPdf(k), ...(k.notes.length ? { notes: k.notes } : {}) }))
    return { files: out, included: cards.map((k) => k.certificate.id), excluded }
  },
}
