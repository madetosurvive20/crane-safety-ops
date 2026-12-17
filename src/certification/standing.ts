import { daysBetween } from '../export/dates.ts'
import type { CertificationFile } from '../compliance/records.ts'

/**
 * Where a person's certification under one program stands, worked out from
 * the decisions and the evidence in their file. Any line of work's
 * certification programs are read the same way; what the programs are, and
 * what they are called, comes from the vertical's configuration.
 *
 * The rule:
 *
 *   - The newest decision that sets the state (certified, recertified,
 *     suspended, reinstated, revoked) says where the certification stands. A
 *     denial alone leaves the person without one; a denial of
 *     recertification leaves the certification in force until it expires.
 *   - The newest certification or recertification is the one in force: its
 *     class, its expiry and its restrictions.
 *   - Two such decisions on one day with nothing recorded to say which came
 *     last is a problem, never a guess.
 *   - A reinstatement with no certification to reinstate is a problem.
 *   - A person stopped from certified service, and not since returned, is out
 *     of service from that day.
 *
 * A program whose classes each stand on their own (`class_standing: "each"`)
 * applies the rule to each class apart: the decisions of one class say
 * nothing about another. See programStandings.
 */

export type Decision = CertificationFile['decisions'][number]
export type Evidence = CertificationFile['evidence'][number]
export type Certificate = CertificationFile['certificates'][number]
export type Standing = 'current' | 'expired' | 'suspended' | 'revoked' | 'denied'

export interface ProgramStanding {
  program: string
  standing: Standing
  /** The newest decision that sets the state, if any. */
  state: Decision | null
  /** The newest certification or recertification, if any. */
  certified: Decision | null
  /** Days until the certification in force expires, while it is current, expired or suspended. */
  days_left: number | null
  /** The newest certificate, not temporary, issued on the certification in force. */
  certificate: Certificate | null
  out_of_service_since: string | null
}

const moment = (value: string | null) => (value ? Date.parse(value) : null)

/** Newest first by a day and then by the moment it was written down; a record with no moment goes after one that has it. */
export function newestFirst<T extends { id: string }>(dayOf: (r: T) => string, momentOf: (r: T) => string | null) {
  return (a: T, b: T): number => {
    if (dayOf(a) !== dayOf(b)) return dayOf(a) < dayOf(b) ? 1 : -1
    const [x, y] = [moment(momentOf(a)), moment(momentOf(b))]
    if (x !== y) return x === null ? 1 : y === null ? -1 : y - x
    return a.id < b.id ? -1 : 1
  }
}
export const decisionOrder = newestFirst<Decision>((d) => d.decision_date, (d) => d.recorded_at)
export const evidenceOrder = newestFirst<Evidence>((e) => e.event_date, (e) => e.recorded_at)
export const certificateOrder = newestFirst<Certificate>(() => '', (c) => c.recorded_at)

/** The newest evidence of a kind that `which` accepts, on or before `asOf` when given. */
export function newestEvidence(file: CertificationFile, kind: string, which: (e: Evidence) => boolean, asOf?: string): Evidence | null {
  return file.evidence.filter((e) => e.kind === kind && which(e) && (asOf === undefined || e.event_date <= asOf)).sort(evidenceOrder)[0] ?? null
}

/** Evidence entered under the program, or under none. */
export const forProgram = (program: string) => (e: Evidence) => e.program === null || e.program === program

/**
 * Where the person's certification under `program` stands on `today`, or
 * null when they have no decision under it or the file cannot say. What the
 * file cannot say is added to `problems`, naming the program as `name`.
 */
export function programStanding(file: CertificationFile, program: string, today: string, problems: string[], name: string): ProgramStanding | null {
  const who = `${file.worker.name} (${file.worker.number})`
  const decisions = file.decisions.filter((d) => d.program === program).sort(decisionOrder)
  if (decisions.length === 0) return null
  const newest = (kinds: Decision['decision'][]): Decision | null => {
    const [first, second] = decisions.filter((d) => kinds.includes(d.decision))
    if (first && second && first.decision_date === second.decision_date && (moment(first.recorded_at) === null || moment(second.recorded_at) === null || moment(first.recorded_at) === moment(second.recorded_at))) {
      problems.push(`${who}: two ${name} decisions are dated ${first.decision_date} (${first.decision} and ${second.decision}) and nothing recorded says which came last`)
    }
    return first ?? null
  }
  const state = newest(['certified', 'recertified', 'suspended', 'reinstated', 'revoked'])
  const certified = newest(['certified', 'recertified'])
  if (state?.decision === 'reinstated' && !certified) {
    problems.push(`${who}: a ${name} reinstatement is on record and no certification for it to reinstate`)
    return null
  }
  const standing: Standing = !state
    ? 'denied'
    : state.decision === 'suspended'
      ? 'suspended'
      : state.decision === 'revoked'
        ? 'revoked'
        : certified?.expires_on && certified.expires_on < today
          ? 'expired'
          : 'current'
  const dated = standing === 'current' || standing === 'expired' || standing === 'suspended'
  const stopped = newestEvidence(file, 'service_stopped', forProgram(program))?.event_date ?? null
  const back = newestEvidence(file, 'service_returned', forProgram(program))?.event_date ?? null
  return {
    program,
    standing,
    state,
    certified,
    days_left: dated && certified?.expires_on ? daysBetween(today, certified.expires_on) : null,
    certificate: certified ? (file.certificates.filter((c) => c.decision_id === certified.id && !c.temporary).sort(certificateOrder)[0] ?? null) : null,
    out_of_service_since: stopped !== null && (back === null || back < stopped) ? stopped : null,
  }
}

/**
 * Where the person stands under `program`: one standing, by the rule above,
 * for a program where the newest certification of any class is the one in
 * force; one for each class the person has a decision in, in `classOrder`,
 * for a program whose classes each stand on their own. A stop from service
 * is the program's, so it shows on every class.
 */
export function programStandings(
  file: CertificationFile,
  program: { id: string; class_standing: 'newest' | 'each'; service_classes: { id: string }[] },
  today: string,
  problems: string[],
  name: string,
): (ProgramStanding & { service_class: string | null })[] {
  if (program.class_standing === 'newest') {
    const one = programStanding(file, program.id, today, problems, name)
    return one ? [{ ...one, service_class: one.certified?.service_class ?? null }] : []
  }
  const held = new Set(file.decisions.filter((d) => d.program === program.id).map((d) => d.service_class))
  const order = program.service_classes.map((c) => c.id)
  // A class the configuration no longer lists still has its decisions; it is listed after the others, so nothing on record goes unshown.
  const classes = [...order.filter((c) => held.has(c)), ...[...held].filter((c) => !order.includes(c)).sort()]
  return classes.flatMap((cls) => {
    const one = programStanding({ ...file, decisions: file.decisions.filter((d) => d.program === program.id && d.service_class === cls) }, program.id, today, problems, name)
    return one ? [{ ...one, service_class: cls }] : []
  })
}

/** The standing of one class: under "each", that class's own; under "newest", the program's, whatever class it is in. */
export function classStanding(
  file: CertificationFile,
  program: { id: string; class_standing: 'newest' | 'each'; service_classes: { id: string }[] },
  serviceClass: string,
  today: string,
  problems: string[],
  name: string,
): ProgramStanding | null {
  if (program.class_standing === 'newest') return programStanding(file, program.id, today, problems, name)
  return programStandings(file, program, today, problems, name).find((s) => s.service_class === serviceClass) ?? null
}
