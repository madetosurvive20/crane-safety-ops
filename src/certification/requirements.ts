import type { CertificationProgram, VerticalConfig } from '../config/schema.ts'
import { type CertificationFile, type Designation, inForce } from '../compliance/records.ts'
import { addDays, daysBetween } from '../export/dates.ts'
import { type Evidence, evidenceOrder } from './standing.ts'

/**
 * What a line of work's certification programs ask of the records, read from
 * its configuration and checked the same way for any program:
 *
 *   - what a piece of evidence must say (`certification_file.evidence_details`):
 *     a crane operator's certification card names who issued it, its number,
 *     the type of crane, and the day it runs out;
 *   - what must be on file before a person is certified or recertified
 *     (`requirements` on the program): for a crane operator, a certification
 *     that covers the type of crane and is good that day, and the employer's
 *     own evaluation;
 *   - when the person is to be retrained before going on (`retraining`): a
 *     signal person of whom there is an indication they do not meet the
 *     qualification.
 *
 * Nothing here decides for the employer. It refuses to write down a decision
 * the file does not support, and says what is missing.
 */

type Wording = NonNullable<VerticalConfig['certification_file']>
type Detail = Wording['evidence_details'][string]

export interface EvidenceDraft {
  program?: string | null
  kind: string
  event_date: string
  conducted_by?: string | null
  valid_until?: string | null
  details?: Record<string, string>
}

/** What is wrong with what a piece of evidence says, for the vertical's evidence_details. Empty when nothing is. */
export function detailProblems(vertical: VerticalConfig, e: EvidenceDraft): string[] {
  const detail = vertical.certification_file?.evidence_details[e.kind]
  const label = vertical.certification_file?.evidence_kinds[e.kind] ?? e.kind
  const given = e.details ?? {}
  const problems: string[] = []
  if (!detail) {
    if (Object.keys(given).length) problems.push(`${label} carries no details (it was given: ${Object.keys(given).join(', ')})`)
    if (e.valid_until) problems.push(`${label} has no valid-until date`)
    return problems
  }
  const program = e.program ? vertical.certification_programs.find((p) => p.id === e.program) : undefined
  for (const key of Object.keys(given)) if (!detail.fields.some((f) => f.id === key)) problems.push(`${label} has no field "${key}" (it has: ${detail.fields.map((f) => f.id).join(', ') || 'none'})`)
  for (const f of detail.fields) {
    const value = given[f.id]?.trim()
    if (!value) {
      if (f.required) problems.push(`${label} needs its ${f.label.toLowerCase()}`)
      continue
    }
    if (f.values && !Object.hasOwn(f.values, value)) problems.push(`${f.label} is "${value}", which is not one of: ${Object.keys(f.values).join(', ')}`)
    if (f.service_class) {
      if (!program) problems.push(`${label} names a ${f.label.toLowerCase()}, so it is entered under the program it is for`)
      else if (!program.service_classes.some((c) => c.id === value)) problems.push(`${f.label} is "${value}", which ${program.title} does not have (it has: ${program.service_classes.map((c) => c.id).join(', ')})`)
    }
  }
  if (detail.valid_until === 'required' && !e.valid_until) problems.push(`${label} needs its ${detail.valid_until_label.toLowerCase()} date`)
  if (detail.valid_until === 'none' && e.valid_until) problems.push(`${label} has no ${detail.valid_until_label.toLowerCase()} date`)
  if (e.valid_until && e.valid_until < e.event_date) problems.push(`${label} runs out (${e.valid_until}) before it is dated (${e.event_date})`)
  if (detail.conducted_by === 'required' && !e.conducted_by?.trim()) problems.push(`${label} names who conducted it`)
  return problems
}

/** How a detail reads in print: "Type of crane: Telescopic boom, swing cab". */
export function detailLines(vertical: VerticalConfig, e: Evidence, printDay: (day: string) => string = (d) => d): string[] {
  const detail = vertical.certification_file?.evidence_details[e.kind]
  if (!detail) return []
  const program = e.program ? vertical.certification_programs.find((p) => p.id === e.program) : undefined
  const lines = detail.fields
    .filter((f) => e.details[f.id])
    .map((f) => {
      const value = e.details[f.id]!
      const reads = f.values?.[value] ?? (f.service_class ? program?.service_classes.find((c) => c.id === value)?.title : undefined) ?? value
      return `${f.label}: ${/[.!?]$/.test(reads) ? reads : `${reads}.`}`
    })
  if (e.valid_until) lines.push(`${detail.valid_until_label}: ${printDay(e.valid_until)}.`)
  return lines
}

export interface DecisionDraft {
  program: string
  service_class: string
  decision_date: string
  expires_on?: string | null
  restrictions?: string | null
  relied_on?: string[]
  /** The date of the certification in the class this one follows, where there was one: what must be new is dated after it. */
  replaces?: string | null
}

export interface RequirementCheck {
  /** The evidence each requirement is met by, newest of its kind, in the order of the requirements. */
  relied_on: string[]
  /** The latest the certification may run to, where a requirement caps it. */
  latest_expiry: string | null
  problems: string[]
}

type Requirement = CertificationProgram['requirements'][number]

const classField = (detail: Detail | undefined) => detail?.fields.find((f) => f.service_class)?.id

/**
 * Whether the file supports certifying the person under the program, as the
 * decision would have it. When the decision names what it relied on, each
 * requirement is met from that evidence alone; otherwise from anything on
 * file, and `relied_on` says what met it.
 */
export function checkRequirements(vertical: VerticalConfig, program: CertificationProgram, file: CertificationFile, d: DecisionDraft, designations: Designation[]): RequirementCheck {
  const wording = vertical.certification_file!
  const label = (kind: string) => wording.evidence_kinds[kind] ?? kind
  const named = d.relied_on?.length ? new Set(d.relied_on) : null
  const relied: string[] = []
  const problems: string[] = []
  let latest: string | null = null

  for (const r of program.requirements) {
    const tests: [string, (e: Evidence) => boolean][] = [
      ['', (e) => r.any_of.includes(e.kind) && (e.program === null || e.program === program.id)],
      ['the decision does not name it among what it relied on', (e) => !named || named.has(e.id)],
      [`it is dated after the decision`, (e) => e.event_date <= d.decision_date],
      [`it is not dated after the certification this one follows (${d.replaces}): a recertification rests on a new one (${newAuthority(r) ?? r.authority})`, (e) => !r.new_for_recertification || !d.replaces || e.event_date > d.replaces],
      ['it was not passed', (e) => e.result === 'pass'],
      [`it is not for the ${(classTitle(program, d.service_class) ?? d.service_class).toLowerCase()}`, (e) => !r.same_class || e.details[classField(wording.evidence_details[e.kind]) ?? ''] === d.service_class],
      [`it ran out before ${d.decision_date}`, (e) => !r.unexpired || (e.valid_until !== null && e.valid_until >= d.decision_date)],
      [
        `who conducted it was not designated ${r.conducted_by_designation?.replaceAll('_', ' ')} that day`,
        (e) => !r.conducted_by_designation || designations.some((x) => x.kind === r.conducted_by_designation && x.person_name === e.conducted_by && inForce(x, e.event_date)),
      ],
    ]
    // Narrowed one test at a time, so that a refusal can say why the newest candidate did not count.
    let pool = file.evidence
    let why = ''
    for (const [reason, test] of tests) {
      const kept = pool.filter(test)
      if (kept.length === 0) {
        const last = reason ? newest(pool) : undefined
        if (last) why = `the newest that might have (${label(last.kind).toLowerCase()}, ${last.event_date}) does not count: ${reason}`
        pool = []
        break
      }
      pool = kept
    }
    const met = newest(pool)
    if (!met) {
      problems.push(`there is no ${r.label} on file (${r.authority})${why ? `; ${why}` : ''}`)
      continue
    }
    if (!relied.includes(met.id)) relied.push(met.id)
    if (r.caps_expiry && met.valid_until && (latest === null || met.valid_until < latest)) latest = met.valid_until
    for (const f of wording.evidence_details[met.kind]?.fields ?? []) {
      const limit = f.limit ? met.details[f.id]?.trim() : undefined
      if (limit && !(d.restrictions ?? '').toLowerCase().includes(limit.toLowerCase())) {
        problems.push(`the ${label(met.kind).toLowerCase()} relied on is limited to ${limit} (${f.label.toLowerCase()}); the decision's conditions and limitations say so`)
      }
    }
  }
  if (latest !== null) {
    if (!d.expires_on) problems.push(`the decision gives no ${program.expiry.date_noun}; it can be no later than ${latest}, when what it relies on runs out`)
    else if (d.expires_on > latest) problems.push(`the decision runs to ${d.expires_on}, past ${latest}, when what it relies on runs out`)
  }
  return { relied_on: relied, latest_expiry: latest, problems }
}

export interface RefreshDue {
  /** The requirement, as the program words it: "evaluation by the employer on this type of crane". */
  label: string
  /** The newest passing evidence meeting it, on or before the day; null when there is none. */
  last_on: string | null
  /** The day it is to be done again by; null when there is none on file. */
  due_on: string | null
  /** Days from the day to `due_on`, below zero once past; null when there is none on file. */
  days_left: number | null
  every_days: number
  authority: string
  stops: boolean
}

/**
 * For each requirement of the program that is done again every so often, the
 * newest passing evidence meeting it, for the class where the requirement is
 * for one, and when it is due again. What it reports, the board says; it
 * decides nothing.
 */
export function refreshesDue(vertical: VerticalConfig, program: CertificationProgram, file: CertificationFile, serviceClass: string | null, day: string): RefreshDue[] {
  const wording = vertical.certification_file
  if (!wording) return []
  return program.requirements
    .filter((r) => r.refresh)
    .map((r) => {
      const last = newest(
        file.evidence.filter(
          (e) =>
            r.any_of.includes(e.kind) &&
            (e.program === null || e.program === program.id) &&
            e.result === 'pass' &&
            e.event_date <= day &&
            (!r.same_class || !serviceClass || e.details[classField(wording.evidence_details[e.kind]) ?? ''] === serviceClass),
        ),
      )
      const due = last ? addDays(last.event_date, r.refresh!.every_days) : null
      return { label: r.label, last_on: last?.event_date ?? null, due_on: due, days_left: due ? daysBetween(day, due) : null, every_days: r.refresh!.every_days, authority: r.refresh!.authority, stops: r.refresh!.stops }
    })
}

/** What is said of a check due again: "the last evaluation … on file is from …, and was due again …; it is done again every 3 years (…)". */
export function refreshText(r: RefreshDue): string {
  const every = `done again every ${spanWords(r.every_days)} (${r.authority})`
  if (r.last_on === null) return `no ${r.label} is on file; it is ${every}`
  if (r.days_left! < 0) return `the last ${r.label} on file is from ${r.last_on}, and was due again ${r.due_on}; it is ${every}`
  return `the ${r.label} is due again ${r.days_left === 0 ? 'today' : `by ${r.due_on}`}; it is ${every}`
}

/**
 * A check past due, or never on file, whose interval stops the person from
 * working until it is done again (`refresh.stops`), as of `day`; or nothing.
 */
export function refreshStops(vertical: VerticalConfig, program: CertificationProgram, file: CertificationFile, serviceClass: string | null, day: string): RefreshDue | null {
  return refreshesDue(vertical, program, file, serviceClass, day).find((r) => r.stops && (r.days_left === null || r.days_left < 0)) ?? null
}

/** "3 years", "18 months", "90 days". */
export function spanWords(days: number): string {
  if (days % 365 === 0) return days === 365 ? 'year' : `${days / 365} years`
  if (days % 30 === 0) return days === 30 ? 'month' : `${days / 30} months`
  return `${days} days`
}

/** Where the rule that a requirement is met anew comes from, where it names a source of its own. */
const newAuthority = (r: Requirement) => (typeof r.new_for_recertification === 'object' ? r.new_for_recertification.authority : null)

/** What must be met anew on a recertification, as the refusals name it. */
export const renewedLabels = (program: CertificationProgram) => program.requirements.filter((r) => r.new_for_recertification).map((r) => r.label)

const newest = (list: Evidence[]): Evidence | undefined => [...list].sort(evidenceOrder)[0]
const classTitle = (program: CertificationProgram, serviceClass: string) => program.service_classes.find((c) => c.id === serviceClass)?.title

export interface Retraining {
  /** The newest trigger that still stands. */
  trigger: Evidence
  /** What is still to be done, a group of kinds each: "Refresher training", "Oral or written test". */
  missing: string[][]
}

/**
 * Whether, as of `asOf`, the person is to be retrained under the program
 * before going on: the newest trigger, if anything it needs is not yet on file
 * after it. Each group of `cleared_by` is met by passing evidence of one of its
 * kinds, entered under the program or under none, dated on or after the
 * trigger and not after `asOf`.
 */
export function retrainingIndicated(vertical: VerticalConfig, program: CertificationProgram, file: CertificationFile, asOf: string): Retraining | null {
  const rule = program.retraining
  if (!rule) return null
  const mine = (e: Evidence) => (e.program === null || e.program === program.id) && e.event_date <= asOf
  const trigger = newest(file.evidence.filter((e) => mine(e) && rule.triggers.includes(e.kind)))
  if (!trigger) return null
  const label = (kind: string) => vertical.certification_file?.evidence_kinds[kind] ?? kind
  const missing = rule.cleared_by
    .filter((g) => !file.evidence.some((e) => mine(e) && e.id !== trigger.id && g.any_of.includes(e.kind) && e.result === 'pass' && e.event_date >= trigger.event_date))
    .map((g) => g.any_of.map(label))
  return missing.length ? { trigger, missing } : null
}

/** "Refresher training, and an oral or written test or a practical test". */
export function missingWords(missing: string[][]): string {
  const groups = missing.map((g, i) => {
    const words = g.map((x, j) => (i === 0 && j === 0 ? x : x.charAt(0).toLowerCase() + x.slice(1)))
    return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`
  })
  return groups.length < 2 ? groups.join('') : `${groups.slice(0, -1).join(', ')} and ${groups[groups.length - 1]}`
}
