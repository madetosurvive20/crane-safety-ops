import type { CertificationFile, Designation } from '../compliance/records.ts'
import { inForce } from '../compliance/records.ts'
import type { EquipmentRecords, VerticalConfig } from '../config/schema.ts'
import { type Assignment, checkRole } from './board.ts'
import { type LiftPlan, designationWord } from './lifts.ts'

/**
 * The lift briefing: held at a crane on the day of its lifts, by a person
 * designated to lead one or assigned to the crane that day, covering each of
 * the configured topics; and the people who signed in to it.
 *
 * A person signing in for a role on the crane (operator, rigger, signal
 * person, A/D director) is checked as an assignment is: certified for that
 * role on that type of crane that day, not stopped from service, owing no
 * retraining, and (where the configuration asks it) assigned to the crane in
 * that role that day. A person who fails that check is refused, and the
 * refusal is kept on record with its reasons: the record shows the check was
 * made and what it found. A person signing in for a role that asks no
 * certification (working in the swing area, say) is checked only for being
 * who they say: on the roster, or named with their employer.
 *
 * Nothing here is a guess. Each problem names the record and the rule.
 */

export type LiftBriefingConfig = NonNullable<EquipmentRecords['lift_briefing']>
export type TopicAnswer = 'covered' | 'not_applicable'
export const TOPIC_ANSWER_TITLES: Readonly<Record<TopicAnswer, string>> = { covered: 'Covered', not_applicable: 'Does not apply' }
export const SIGNED_HOW = ['own_account', 'by_leader'] as const
export type SignedHow = (typeof SIGNED_HOW)[number]
export const SIGNED_HOW_TITLES: Readonly<Record<SignedHow, string>> = { own_account: 'From their own account', by_leader: 'Signed in by the leader' }

export interface BriefingSignIn {
  id: string
  briefing_id: string
  person_name: string
  worker_number: string | null
  employer: string | null
  role: string
  signed_how: SignedHow
  statement: string
  signed_at: string
  recorded_by: string
}

export interface BriefingRefusal {
  id: string
  briefing_id: string
  person_name: string
  worker_number: string | null
  role: string
  reasons: string[]
  refused_at: string
  recorded_by: string
}

export interface LiftBriefing {
  id: string
  equipment_number: string
  briefing_date: string
  led_by: string
  led_by_title: string | null
  topics: Record<string, TopicAnswer>
  /** The lift plans on the crane that day when the briefing was held. */
  plan_ids: string[]
  note: string | null
  attestation: string
  held_at: string
  recorded_at: string
  recorded_by: string
  sign_ins: BriefingSignIn[]
  refusals: BriefingRefusal[]
}

export interface BriefingRecords {
  briefings: LiftBriefing[]
}
export const noBriefingRecords = (): BriefingRecords => ({ briefings: [] })

/** The briefings held at a crane on a day, in the order they were held. */
export const briefingsOn = (records: BriefingRecords, number: string, day: string) =>
  records.briefings.filter((b) => b.equipment_number === number && b.briefing_date === day).sort((x, y) => (x.held_at < y.held_at ? -1 : 1))

/** The roles a person signs in for: the crane's roles, which ask a certification, then the others. */
export function briefingRoles(vertical: VerticalConfig): { id: string; title: string; crane: boolean }[] {
  const cfg = vertical.equipment_records
  const lb = cfg?.lift_briefing
  if (!cfg || !lb) return []
  return [...(cfg.assignments?.roles ?? []).map((r) => ({ id: r.id, title: r.title, crane: true })), ...lb.other_roles.map((r) => ({ id: r.id, title: r.title, crane: false }))]
}
export const roleTitle = (vertical: VerticalConfig, id: string) => briefingRoles(vertical).find((r) => r.id === id)?.title ?? id.replaceAll('_', ' ')

/** Why each topic that must be covered must, given the lifts planned on the crane that day. */
export function requiredTopics(lb: LiftBriefingConfig, plans: LiftPlan[]): Map<string, string> {
  const why = new Map<string, string>()
  for (const t of lb.topics) {
    if (t.required === 'always') why.set(t.id, 'it is covered at every briefing')
    else if (t.required === 'lift_planned' && plans.length) why.set(t.id, 'a lift is planned on the crane today')
    else if (t.required === 'power_lines' && plans.some((p) => p.inputs.power_lines !== 'none_in_reach')) why.set(t.id, 'a lift planned on the crane today has power lines in reach')
    else if (t.required === 'personnel' && plans.some((p) => p.inputs.personnel)) why.set(t.id, 'a lift planned on the crane today hoists people')
    else if (t.required === 'critical' && plans.some((p) => p.level === 'critical')) why.set(t.id, 'a lift planned on the crane today is critical')
  }
  return why
}

/**
 * The assignments that let a person lead a briefing: those the person is
 * still cleared for on that day. A person assigned to the crane but stopped
 * from service, or whose certification has lapsed since, does not lead its
 * briefing on the strength of that assignment.
 */
export function clearedAssignments(vertical: VerticalConfig, assignments: Assignment[], craneTypes: Map<string, string>, people: Map<string, CertificationFile>): Assignment[] {
  return assignments.filter((a) => {
    const type = craneTypes.get(a.equipment_number)
    return !a.cancelled && type !== undefined && !checkRole(vertical, a.role, type, people.get(a.worker_number), a.work_date).problem
  })
}

/**
 * Whether `name` may lead a briefing at crane `number` on `day`: designated
 * for it, or assigned to the crane that day. Pass the assignments through
 * clearedAssignments first.
 */
export function mayLead(lb: LiftBriefingConfig, name: string, number: string, day: string, designations: Designation[], assignments: Assignment[]): boolean {
  return (
    designations.some((d) => lb.led_by.includes(d.kind) && d.person_name === name && inForce(d, day)) ||
    assignments.some((a) => a.work_date === day && !a.cancelled && a.equipment_number === number && a.worker_name === name)
  )
}

export interface BriefingDraft {
  equipment_number: string
  briefing_date: string
  led_by: string
  topics: Record<string, string>
  attestation: string
}

/** What is wrong with a briefing before it is recorded; empty when nothing is. */
export function briefingProblems(
  vertical: VerticalConfig,
  d: BriefingDraft,
  ctx: { today: string; crane_known: boolean; plans: LiftPlan[]; assignments: Assignment[]; designations: Designation[] },
): string[] {
  const lb = vertical.equipment_records?.lift_briefing
  if (!lb) return [`${vertical.identity.industry_name} keeps no lift briefings`]
  const word = vertical.equipment_records!.word.singular
  const problems: string[] = []
  if (d.briefing_date !== ctx.today) problems.push(`a briefing is recorded on the day it is held, and today is ${ctx.today}`)
  if (!ctx.crane_known) problems.push(`there is no ${word} "${d.equipment_number}" on record`)
  if (!d.led_by?.trim()) problems.push('a briefing says who led it')
  else if (!mayLead(lb, d.led_by, d.equipment_number, d.briefing_date, ctx.designations, ctx.assignments)) {
    problems.push(
      `a briefing is led by a person designated, on the day, as ${lb.led_by.map(designationWord).join(' or ')}, or by a person assigned to the ${word} that day, and ${d.led_by} is neither on ${d.briefing_date}`,
    )
  }
  const required = requiredTopics(lb, ctx.plans)
  for (const t of lb.topics) {
    const answer = d.topics[t.id]
    if (answer !== 'covered' && answer !== 'not_applicable') problems.push(`the briefing says whether "${t.title}" was covered`)
    else if (answer === 'not_applicable' && required.has(t.id)) problems.push(`"${t.title}" is covered: ${required.get(t.id)}`)
  }
  for (const id of Object.keys(d.topics)) if (!lb.topics.some((t) => t.id === id)) problems.push(`"${id}" is not a briefing topic`)
  if (!d.attestation?.trim()) problems.push('the leader signs the statement at the end')
  return problems
}

export interface SignInDraft {
  person_name: string
  worker_number?: string
  employer?: string
  role: string
  signed_how: SignedHow
  statement: string
  /** Who is making the record: the person themselves, or the leader. */
  recorded_by: string
  /** The day it is made. */
  on: string
}

export interface SignInCheck {
  /** The form is wrong: nothing is recorded, not even a refusal. */
  problems: string[]
  /** The person may not sign in for that role: the refusal is recorded, with these reasons. */
  refused: string[]
}

/**
 * Checks a sign-in. `person` is the person's certification file, where they
 * are on the roster; `crane_type` the type of the briefing's crane.
 */
export function signInCheck(
  vertical: VerticalConfig,
  briefing: LiftBriefing | undefined,
  s: SignInDraft,
  ctx: { person: CertificationFile | undefined; on_roster: boolean; crane_type: string; assignments: Assignment[] },
): SignInCheck {
  const lb = vertical.equipment_records?.lift_briefing
  if (!lb) return { problems: [`${vertical.identity.industry_name} keeps no lift briefings`], refused: [] }
  if (!briefing) return { problems: ['there is no such briefing'], refused: [] }
  const problems: string[] = []
  const name = s.person_name?.trim() ?? ''
  const role = briefingRoles(vertical).find((r) => r.id === s.role)
  if (s.on !== briefing.briefing_date) problems.push(`a person signs in on the day of the briefing, ${briefing.briefing_date}`)
  if (!name && !s.worker_number) problems.push('a sign-in says who is signing in')
  if (!role) problems.push(`"${s.role}" is not a role at a lift briefing (roles: ${briefingRoles(vertical).map((r) => r.id).join(', ')})`)
  if (!(SIGNED_HOW as readonly string[]).includes(s.signed_how)) problems.push(`a sign-in says how it was made: ${SIGNED_HOW.join(' or ')}`)
  else if (s.signed_how === 'own_account' && s.recorded_by !== name) problems.push('a person signs in for themselves only from their own account')
  else if (s.signed_how === 'by_leader' && s.recorded_by !== briefing.led_by) problems.push(`only the person who led the briefing, ${briefing.led_by}, signs others in to it`)
  if (!s.statement?.trim()) problems.push('a sign-in carries the statement the person agreed to')
  const earlier = briefing.sign_ins.find((x) => x.person_name.trim().toLowerCase() === name.toLowerCase())
  if (name && earlier) problems.push(`${earlier.person_name} already signed in to this briefing, as ${roleTitle(vertical, earlier.role).toLowerCase()}`)
  if (s.worker_number && !ctx.on_roster) problems.push(`there is no one numbered "${s.worker_number}" on the roster`)
  if (role && !role.crane && !s.worker_number && !s.employer?.trim()) problems.push('a person who is not on the roster says who they work for')
  if (problems.length) return { problems, refused: [] }

  const refused: string[] = []
  const number = briefing.equipment_number
  const as = role!.title.toLowerCase()
  if (role!.crane) {
    if (!s.worker_number) refused.push(`${name} is not on the roster, and ${as} on ${number} is filled by a person on the roster who is certified for it`)
    else {
      const check = checkRole(vertical, role!.id, ctx.crane_type, ctx.person, briefing.briefing_date)
      if (check.problem) refused.push(`${name} cannot work as ${as} on ${number} today: ${check.problem}`)
      const assigned = ctx.assignments.some(
        (a) => a.work_date === briefing.briefing_date && !a.cancelled && a.equipment_number === number && a.worker_number === s.worker_number && a.role === role!.id,
      )
      if (lb.requires_assignment && !assigned) refused.push(`${name} is not assigned as ${as} on ${number} today; the assignment is made first, and it checks the certification`)
    }
  } else if (ctx.person && !ctx.person.worker.active) {
    refused.push(`${name} is no longer on the roster`)
  }
  return { problems: [], refused }
}

/** The statements a sign-in carries. */
export const SIGN_IN_STATEMENT = {
  own_account: 'I attended this briefing. I understand the lift and my part in it, and I will stop the work if anything is unsafe.',
  by_leader: 'I led this briefing. This person attended it and told me they understand the lift and their part in it.',
} as const
