import type { CertificationFile, Designation } from '../compliance/records.ts'
import type { VerticalConfig } from '../config/schema.ts'
import { checkRequirements, missingWords, renewedLabels, retrainingIndicated } from './requirements.ts'
import { classStanding } from './standing.ts'

/**
 * What a person's file holds toward a certification, read before anyone
 * decides it: each requirement of the program met by what is on file, or
 * what is missing, and whether retraining is owed. The same check a decision
 * is held to when it is recorded (`recordDecision`), run on today with the
 * latest expiry the evidence allows. It decides nothing: a certification is
 * a decision a person records, and it is checked again then.
 */

type Evidence = CertificationFile['evidence'][number]

/** Evidence kinds recorded on their own screens, not entered as evidence. */
export const NOT_ENTERED = new Set(['service_stopped', 'service_returned'])

export const RESULT_TITLES: Readonly<Record<Evidence['result'], string>> = {
  pass: 'Passed',
  fail: 'Not passed',
  eligible: 'Eligible',
  ineligible: 'Not eligible',
  noted: 'Noted',
}

export interface Readiness {
  program_title: string
  class_title: string
  /** Every requirement met, and no retraining owed. */
  ready: boolean
  /** What the program needs that is not on file, or that a decision must carry. */
  problems: string[]
  /** What would be relied on, newest of each kind. */
  relied_on: Evidence[]
  /** The latest a certification could run to, where what it relies on runs out. */
  latest_expiry: string | null
  /** Retraining owed before a certification, in words. */
  retraining: string | null
  /** The program lists no evidence it requires. */
  no_requirements: boolean
  /** The date of the certification in the class a new one would follow, where there is one. */
  replaces: string | null
  /** What must be dated after it: the requirements the program wants met anew. */
  renewed: string[]
  /** The limits of the credentials relied on (a capacity), which the decision's conditions must carry: "40 tons (capacity covered)". */
  limits: string[]
}

export function readiness(vertical: VerticalConfig, file: CertificationFile, programId: string, serviceClass: string, today: string, designations: Designation[]): Readiness | null {
  const program = vertical.certification_programs.find((p) => p.id === programId)
  const cls = program?.service_classes.find((c) => c.id === serviceClass)
  if (!program || !cls || !vertical.certification_file) return null
  // Certified in the class before: a certification now follows that one, and what the program wants new is dated after it.
  const replaces = classStanding(file, program, cls.id, today, [], program.title)?.certified?.decision_date ?? null
  const draft = { program: program.id, service_class: cls.id, decision_date: today, replaces }
  // Once to learn how long it could run, then as a decision running that long would be checked.
  const first = checkRequirements(vertical, program, file, draft, designations)
  // A credential's limit is not something missing: it is a condition the decision carries. It is listed apart, and the check run as if the decision carried it.
  const limits = first.relied_on.flatMap((id) => {
    const e = file.evidence.find((x) => x.id === id)
    return (vertical.certification_file!.evidence_details[e?.kind ?? '']?.fields ?? []).filter((f) => f.limit && e?.details[f.id]?.trim()).map((f) => `${e!.details[f.id]!.trim()} (${f.label.toLowerCase()})`)
  })
  const check = checkRequirements(vertical, program, file, { ...draft, expires_on: first.latest_expiry, restrictions: limits.join('; ') }, designations)
  const owed = retrainingIndicated(vertical, program, file, today)
  const label = (kind: string) => vertical.certification_file?.evidence_kinds[kind] ?? kind
  const retraining = owed
    ? `${label(owed.trigger.kind)} on ${owed.trigger.event_date}, and since then no ${missingWords(owed.missing).toLowerCase()} (${program.retraining!.authority})`
    : null
  return {
    program_title: program.title,
    class_title: cls.title,
    ready: !check.problems.length && !owed,
    problems: check.problems,
    relied_on: check.relied_on.map((id) => file.evidence.find((e) => e.id === id)!).filter(Boolean),
    latest_expiry: check.latest_expiry,
    retraining,
    no_requirements: program.requirements.length === 0,
    replaces,
    renewed: replaces ? renewedLabels(program) : [],
    limits,
  }
}
