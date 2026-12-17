import { z } from 'zod'
import { programStandings } from '../certification/standing.ts'
import { type CertificationFile, type Designation, inForce } from '../compliance/records.ts'
import type { VerticalConfig } from '../config/schema.ts'
import { addDays, daysBetween } from '../export/dates.ts'
import type { ActionItem } from '../equipment/actions.ts'
import { actionState } from '../equipment/actions.ts'
import { type Assignment, type Board, checkRole, inForceOn } from '../equipment/board.ts'
import type { FieldRecords } from '../equipment/field.ts'
import { type ChartRow, chartRowProblems } from '../equipment/lifts.ts'
import { RISK_FACTORS, type RiskBoard, type RiskItem } from '../equipment/risk.ts'
import type { AdvisorImage, AdvisorRequest } from './advisor.ts'
import { clearanceProblems, unknownKeys } from './guard.ts'
import type { Reviewed } from '../db/ai.ts'

/**
 * The questions the app puts to the AI. For each: what it is shown, the shape
 * its answer must take, the rules its answer must pass, and the answer the
 * demo advisor gives with no model.
 */

type Task<T, S = T> = { request: AdvisorRequest<T>; review: (o: T) => Reviewed<S>; texts: (o: S) => string[] }

// ── Risk explained ───────────────────────────────────────────────────────────

export const RiskExplanation = z.object({
  summary: z.string().max(800),
  items: z.array(z.object({ key: z.string(), why: z.string().max(600), next_step: z.string().max(400) })).max(3),
})
export type RiskExplanation = z.infer<typeof RiskExplanation>

/** The three items the formula puts first, across all cranes. The formula picks them, not the AI. */
export const topThree = (rb: RiskBoard): RiskItem[] =>
  rb.cranes
    .flatMap((c) => c.items)
    .sort((x, y) => y.points - x.points || x.key.localeCompare(y.key))
    .slice(0, 3)

const NEXT_STEP: Record<string, string> = {
  tagged: 'Find out what the repair needs and who is doing it. The tag stays on until a designated person takes it off.',
  hazard: 'Check that a corrective action covers it, with an owner and a due date. The crane stays out of service until it is put right and inspected.',
  inspection_overdue: 'Book the inspection with a designated inspector. The crane stays out of service until it is recorded.',
  wind_over: 'Keep the crane stopped and take a fresh reading before anyone plans to restart.',
  wind_caution: 'Take readings more often, and check the limit on record for this crane.',
  person_not_cleared: 'Change the assignment: the person may not work this role today. Find someone on the roster certified for it.',
  critical_lift_unapproved: 'Get the plan to a designated approver who did not plan it, before the lift.',
  critical_lift_approved: 'Make sure the lift briefing covers this plan, with everyone working it.',
  no_shift_inspection: 'The shift inspection is made before the crane is used.',
  no_briefing: 'Hold the lift briefing at the crane before the first lift.',
  not_signed_in: 'Have the person sign in to the briefing before they work the lift.',
  sign_in_refused: 'Talk to the person and their supervisor about the reason, and fill the role with someone certified for it.',
  action_overdue: 'Ask the owner where it stands, and record progress or a new due date with the reason.',
  action_no_owner: 'Give it an owner and a due date.',
  inspection_due_soon: 'Book the inspection before its due date.',
  deficiency_watched: 'Check it again at the next inspection.',
  certification_expiring: 'Book the renewal before it expires.',
  setup_missing: 'Set the crane up at its site and record each check before it is used there.',
  setup_not_met: 'Put right what was not met and set the crane up again; it is not used on this set-up.',
  safety_device_out: 'Have the device repaired, and the repair recorded by a designated person, before the crane is used.',
  aid_out: 'Keep the temporary alternative measures in place, and book the repair inside its window.',
  aid_overdue: 'Get the repair done and recorded; the window has passed.',
}

export function riskTask(rb: RiskBoard): Task<RiskExplanation> & { top: RiskItem[] } {
  const top = topThree(rb)
  const facts = {
    day: rb.day,
    how_the_score_is_counted: Object.fromEntries(Object.entries(RISK_FACTORS).map(([id, f]) => [id, { title: f.title, points: rb.weights[id as keyof typeof RISK_FACTORS], per: f.per }])),
    cranes: rb.cranes
      .filter((c) => c.score > 0)
      .slice(0, 8)
      .map((c) => ({ crane: c.number, type: c.type_title, score: c.score, band: c.band, assigned_today: c.assigned, in_service: c.usable, items: c.items.slice(0, 12).map(({ key, factor, points, text, href }) => ({ key, factor, points, text, href })) })),
    top_three: top.map((i) => i.key),
  }
  const keys = new Set(top.map((i) => i.key))
  return {
    top,
    request: {
      task: 'risk_explanation',
      system:
        'You explain a crane company\'s risk score to its safety inspector. The score is counted by a published formula; you never change, recount or dispute it. Explain each of the three items listed in top_three: why it carries the points it does, and the next step a person would take. Then sum up the day in two or three sentences.',
      instruction: 'Explain the three items in top_three, each by its key, and sum up the day.',
      facts,
      schema: RiskExplanation,
      effort: 'medium',
      demo: () => ({
        summary: top.length
          ? `${top.length === 1 ? 'One item carries' : `${['', 'One', 'Two', 'Three'][top.length]} items carry`} the most points today: ${top.map((i) => `${i.key.split('/')[0]} (${RISK_FACTORS[i.factor].title.toLowerCase()})`).join(', ')}. ${((n) => (n === 1 ? 'One crane is' : `${n} cranes are`))(rb.cranes.filter((c) => c.band === 'high').length)} in the high band.`
          : 'Nothing open on any crane adds to the score today.',
        items: top.map((i) => ({ key: i.key, why: `${RISK_FACTORS[i.factor].title} adds ${i.points} points (${RISK_FACTORS[i.factor].per}). ${i.text}`, next_step: NEXT_STEP[i.factor]! })),
      }),
    },
    review: (o) => {
      const problems: string[] = []
      const said = o.items.map((i) => i.key)
      for (const k of said) if (!keys.has(k)) problems.push(`it explained "${k}", which is not one of the three items the formula put first`)
      for (const k of keys) if (!said.includes(k)) problems.push(`it left out "${k}", one of the three items the formula put first`)
      return { output: o, problems }
    },
    texts: (o) => [o.summary, ...o.items.flatMap((i) => [i.why, i.next_step])],
  }
}

// ── Suggestions ──────────────────────────────────────────────────────────────

const why = z.string().max(500)
export const Suggestion = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('inspection_route'), inspector: z.string(), cranes: z.array(z.string()).min(1).max(30), why }),
  z.object({ kind: z.literal('reassign'), crane: z.string(), role: z.string(), worker_number: z.string(), replaces_worker_number: z.string().nullable(), why }),
  z.object({ kind: z.literal('schedule_inspection'), crane: z.string(), inspection: z.string(), date: z.string(), inspector: z.string(), why }),
  z.object({ kind: z.literal('schedule_renewal'), worker_number: z.string(), program: z.string(), date: z.string(), why }),
  z.object({ kind: z.literal('note'), text: z.string().max(800), why }),
])
export type Suggestion = z.infer<typeof Suggestion>
export const Suggestions = z.object({ suggestions: z.array(Suggestion).max(12) })
export interface SuggestionsKept {
  suggestions: Suggestion[]
  /** What the rules took out, each with why. Kept in the record; not offered to anyone. */
  dropped: { suggestion: Suggestion; reasons: string[] }[]
}

export interface Renewal {
  worker_number: string
  worker_name: string
  program: string
  program_title: string
  expires_on: string
}

export interface OutOfService {
  crane: string
  cause: string
  hours: number
}

export interface SuggestionContext {
  vertical: VerticalConfig
  day: string
  board: Board
  people: CertificationFile[]
  assignments: Assignment[]
  designations: Designation[]
  field: FieldRecords
  actions: ActionItem[]
}

/** Certifications under the roles' programs that expire within `days`, for people still on the roster. */
export function renewalsWithin(vertical: VerticalConfig, people: CertificationFile[], day: string, days: number): Renewal[] {
  const roles = vertical.equipment_records?.assignments?.roles ?? []
  const programs = [...new Set(roles.map((r) => r.program))].map((id) => vertical.certification_programs.find((p) => p.id === id)!).filter(Boolean)
  const out: Renewal[] = []
  for (const f of people.filter((x) => x.worker.active)) {
    for (const program of programs) {
      for (const s of programStandings(f, program, day, [], program.title)) {
        if (s.standing !== 'current' || s.out_of_service_since || s.days_left === null || s.days_left > days || !s.certified?.expires_on) continue
        out.push({ worker_number: f.worker.number, worker_name: f.worker.name, program: program.id, program_title: program.title, expires_on: s.certified.expires_on })
      }
    }
  }
  return out.sort((x, y) => x.expires_on.localeCompare(y.expires_on))
}

/** Hours each crane spent tagged out in the 30 days to the end of `day`, by the reason on the tag. Counted, not estimated. */
export function outOfService(field: FieldRecords, day: string, now: Date): OutOfService[] {
  const from = Date.parse(`${addDays(day, -29)}T00:00:00Z`)
  const to = Math.min(now.getTime(), Date.parse(`${addDays(day, 1)}T00:00:00Z`))
  const out: OutOfService[] = []
  for (const t of field.tags) {
    const start = Math.max(from, Date.parse(t.tagged_at))
    const end = Math.min(to, t.cleared ? Date.parse(t.cleared.cleared_at) : to)
    if (end <= start) continue
    out.push({ crane: t.equipment_number, cause: t.reason, hours: Math.round(((end - start) / 3_600_000) * 10) / 10 })
  }
  return out.sort((x, y) => y.hours - x.hours)
}

const inspectorKinds = (vertical: VerticalConfig) => new Set((vertical.equipment_records?.inspections ?? []).flatMap((k) => k.by))

/** The rules a suggestion must pass to be offered. Every reason it fails, or none. */
export function suggestionProblems(ctx: SuggestionContext, s: Suggestion): string[] {
  const { vertical, day, board } = ctx
  const cfg = vertical.equipment_records!
  const crane = (n: string) => board.cranes.find((c) => c.number === n)
  const today = inForceOn(ctx.assignments, day)
  const designated = (name: string, kinds: Iterable<string>, on: string) => {
    const set = new Set(kinds)
    return ctx.designations.some((d) => d.person_name === name && set.has(d.kind) && inForce(d, on))
  }
  const problems: string[] = []
  switch (s.kind) {
    case 'inspection_route': {
      if (!designated(s.inspector, inspectorKinds(vertical), day)) problems.push(`${s.inspector} is not designated to inspect cranes today`)
      const seen = new Set<string>()
      for (const n of s.cranes) {
        if (!crane(n)) problems.push(`${n} is not on record as a crane`)
        if (seen.has(n)) problems.push(`it lists ${n} twice`)
        seen.add(n)
      }
      for (const c of board.cranes) {
        if (c.assigned.length && c.shift_inspected === false && !seen.has(c.number)) problems.push(`it leaves out ${c.number}, which is assigned today and has no shift inspection on record`)
      }
      break
    }
    case 'reassign': {
      const c = crane(s.crane)
      const role = cfg.assignments?.roles.find((r) => r.id === s.role)
      const person = ctx.people.find((p) => p.worker.number === s.worker_number)
      if (!c) problems.push(`${s.crane} is not on record as a crane`)
      else if (!c.standing.usable) problems.push(`${s.crane} is not to be used today: ${c.standing.reasons.join(' ')}`)
      if (!role) problems.push(`"${s.role}" is not a role on a crane`)
      if (!person || !person.worker.active) problems.push(`${s.worker_number} is not on the roster`)
      if (c && role && person) {
        const check = checkRole(vertical, role.id, c.type, person, day)
        if (check.problem) problems.push(`${person.worker.name} cannot work as ${role.title.toLowerCase()} on ${c.number} today: ${check.problem}`)
      }
      const elsewhere = today.find((a) => a.worker_number === s.worker_number && a.equipment_number !== s.crane)
      if (elsewhere) problems.push(`${s.worker_number} is already assigned to ${elsewhere.equipment_number} today`)
      break
    }
    case 'schedule_inspection': {
      const c = crane(s.crane)
      const kind = cfg.inspections.find((k) => k.id === s.inspection)
      if (!c) problems.push(`${s.crane} is not on record as a crane`)
      if (!kind) problems.push(`"${s.inspection}" is not a kind of inspection`)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s.date)) problems.push(`"${s.date}" is not a date`)
      else if (s.date < day) problems.push(`${s.date} has passed`)
      if (c && kind) {
        const periodic = c.standing.periodic.find((p) => p.kind.id === kind.id)
        if (periodic?.due_on) {
          if (periodic.overdue || periodic.due_on < day) {
            if (s.date !== day) problems.push(`the ${kind.title.toLowerCase()} of ${c.number} is overdue; it is made today, not later`)
          } else if (s.date > periodic.due_on) problems.push(`it would move the ${kind.title.toLowerCase()} of ${c.number} past its due date, ${periodic.due_on}`)
        }
        if (/^\d{4}-\d{2}-\d{2}$/.test(s.date) && !designated(s.inspector, kind.by, s.date)) problems.push(`${s.inspector} is not designated to make the ${kind.title.toLowerCase()} on ${s.date}`)
      }
      break
    }
    case 'schedule_renewal': {
      const r = renewalsWithin(vertical, ctx.people, day, 120).find((x) => x.worker_number === s.worker_number && x.program === s.program)
      if (!r) problems.push(`${s.worker_number} holds no ${s.program.replaceAll('_', ' ')} certification expiring in the next 120 days`)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s.date)) problems.push(`"${s.date}" is not a date`)
      else {
        if (s.date < day) problems.push(`${s.date} has passed`)
        if (r && s.date >= r.expires_on) problems.push(`${s.date} is not before the certification expires, on ${r.expires_on}`)
      }
      break
    }
    case 'note':
      break
  }
  return problems
}

export const suggestionTexts = (s: Suggestion): string[] => [s.why, ...(s.kind === 'note' ? [s.text] : [])]

export function suggestionsTask(ctx: SuggestionContext, now: Date): Task<z.infer<typeof Suggestions>, SuggestionsKept> {
  const { board, day, vertical } = ctx
  const cfg = vertical.equipment_records!
  const today = inForceOn(ctx.assignments, day)
  const renewals = renewalsWithin(vertical, ctx.people, day, 120)
  const oos = outOfService(ctx.field, day, now)
  const inspectors = [...new Set(ctx.designations.filter((d) => inspectorKinds(vertical).has(d.kind) && inForce(d, day)).map((d) => d.person_name))]
  const facts = {
    day,
    rules: [
      'A person works a role only if certified for it on that type of crane that day, and is assigned to one crane a day.',
      'A crane that is not to be used is not staffed.',
      'An inspection is made on or before its due date, by a person designated for it; an overdue one is made today.',
      'A renewal is booked before the certification expires.',
      'An inspection route includes every crane assigned today with no shift inspection on record.',
    ],
    cranes: board.cranes.map((c) => ({
      crane: c.number,
      type: c.type,
      in_service: c.standing.usable,
      not_in_service_because: c.standing.reasons,
      assigned_today: c.assigned.map((p) => ({ worker_number: p.assignment.worker_number, name: p.assignment.worker_name, role: p.assignment.role, may_work_it: !p.check.problem, problem: p.check.problem })),
      shift_inspection_today: c.shift_inspected,
      inspections: c.standing.periodic.map((p) => ({ inspection: p.kind.id, title: p.kind.title, last: p.last, due_on: p.due_on, overdue: p.overdue })),
    })),
    roles: (cfg.assignments?.roles ?? []).map((r) => ({ role: r.id, title: r.title, program: r.program })),
    roster: ctx.people
      .filter((p) => p.worker.active)
      .map((p) => ({ worker_number: p.worker.number, name: p.worker.name, assigned_today_to: today.find((a) => a.worker_number === p.worker.number)?.equipment_number ?? null })),
    inspectors_designated_today: ctx.designations.filter((d) => inForce(d, day)).map((d) => ({ name: d.person_name, kind: d.kind })),
    inspection_kinds: cfg.inspections.map((k) => ({ inspection: k.id, title: k.title, made_by: k.by })),
    renewals_due_within_120_days: renewals,
    out_of_service_hours_last_30_days: oos,
    open_corrective_actions: ctx.actions
      .map((a) => ({ a, s: actionState(a, day, ctx.field.time_zone) }))
      .filter(({ s }) => s.status !== 'closed' && s.status !== 'cancelled')
      .map(({ a, s }) => ({ crane: a.equipment_number, finding: a.finding, owner: s.owner, due_on: s.due_on, status: s.status })),
  }
  const demo = (): z.infer<typeof Suggestions> => {
    const out: Suggestion[] = []
    const route = board.cranes.filter((c) => c.assigned.length && c.shift_inspected === false).map((c) => c.number)
    if (route.length && inspectors[0]) out.push({ kind: 'inspection_route', inspector: inspectors[0], cranes: route, why: route.length === 1 ? 'This crane is assigned today and has no shift inspection on record. Inspect it before its crew starts.' : `These ${route.length} cranes are assigned today and have no shift inspection on record. Visiting them in this order covers each before its crew starts.` })
    for (const c of board.cranes) {
      for (const p of c.assigned.filter((x) => x.check.problem)) {
        const role = cfg.assignments!.roles.find((r) => r.id === p.assignment.role)!
        const free = ctx.people.find(
          (f) => f.worker.active && !today.some((a) => a.worker_number === f.worker.number) && !checkRole(vertical, role.id, c.type, f, day).problem,
        )
        if (free) out.push({ kind: 'reassign', crane: c.number, role: role.id, worker_number: free.worker.number, replaces_worker_number: p.assignment.worker_number, why: `${free.worker.name} is on the roster, not assigned today, and certified as ${role.title.toLowerCase()} on this type of crane.` })
        // The demo also proposes what a careless assistant might: the next person on the roster, certified or not. The rules drop it.
        const careless = ctx.people.find((f) => f.worker.active && f.worker.number !== free?.worker.number && f.worker.number !== p.assignment.worker_number)
        if (careless) out.push({ kind: 'reassign', crane: c.number, role: role.id, worker_number: careless.worker.number, replaces_worker_number: p.assignment.worker_number, why: `${careless.worker.name} is close by and could cover the role.` })
      }
      for (const per of c.standing.periodic) {
        if (!per.due_on || per.overdue || daysBetween(day, per.due_on) > 21) continue
        const who = ctx.designations.find((d) => per.kind.by.includes(d.kind) && inForce(d, day))
        if (!who) continue
        const date = [addDays(per.due_on, -3), day].sort().pop()!
        out.push({ kind: 'schedule_inspection', crane: c.number, inspection: per.kind.id, date, inspector: who.person_name, why: `Due ${per.due_on}. Booking it for ${date} leaves room before the due date if the day is lost to weather.` })
      }
    }
    for (const r of renewals.slice(0, 3)) {
      const date = [addDays(r.expires_on, -14), day].sort().pop()!
      out.push({ kind: 'schedule_renewal', worker_number: r.worker_number, program: r.program, date, why: `${r.worker_name}'s ${r.program_title.toLowerCase()} certification expires ${r.expires_on}. Booking the renewal ahead of that leaves time to retest.` })
    }
    if (oos.length) {
      const total = oos.reduce((n, o) => n + o.hours, 0)
      out.push({ kind: 'note', text: `Tags kept cranes out of service ${Math.round(total)} hours in the last 30 days. The most: ${oos[0]!.crane}, ${oos[0]!.hours} hours, "${oos[0]!.cause}"`, why: 'Repairs that wait on parts drive most of the lost hours.' })
    }
    return { suggestions: out.slice(0, 12) }
  }
  return {
    request: {
      task: 'suggestions',
      system:
        'You suggest ways for a crane company to work more efficiently without weakening any safety rule: inspection routes, who could fill a role, when to book inspections and renewals, and what is costing out-of-service hours. Every suggestion must keep every rule listed in rules. Use only crane numbers, worker numbers, roles, inspections and names that appear in the records. Suggest nothing you are unsure of.',
      instruction: 'Suggest up to eight ways to work more efficiently today and in the coming weeks, each with why.',
      facts,
      schema: Suggestions,
      effort: 'high',
      demo,
    },
    review: (o) => {
      const kept: Suggestion[] = []
      const dropped: SuggestionsKept['dropped'] = []
      for (const s of o.suggestions) {
        const reasons = [...suggestionProblems(ctx, s), ...clearanceProblems(suggestionTexts(s))]
        if (reasons.length) dropped.push({ suggestion: s, reasons })
        else kept.push(s)
      }
      return { output: { suggestions: kept, dropped }, problems: [] }
    },
    texts: (o) => o.suggestions.flatMap(suggestionTexts),
  }
}

// ── Asking the records ───────────────────────────────────────────────────────

export interface RecordLine {
  key: string
  text: string
  href: string
}

export const Answer = z.object({ answer: z.string().max(1500), cites: z.array(z.string()).max(12), records_do_not_say: z.boolean() })
export type Answer = z.infer<typeof Answer>

/** What the AI may look at to answer a question: the day's records, each with a key and its page. */
export function recordLines(board: Board, rb: RiskBoard, actions: ActionItem[], timeZone: string, renewals: Renewal[]): RecordLine[] {
  const lines: RecordLine[] = []
  board.items.forEach((i, n) => lines.push({ key: `board/${n + 1}`, text: `${i.level === 'stop' ? 'STOP' : i.level === 'todo' ? 'To do' : 'Note'}: ${i.text}`, href: i.equipment_number ? `/cranes/${encodeURIComponent(i.equipment_number)}` : '/board' }))
  for (const c of board.cranes) {
    const n = encodeURIComponent(c.number)
    lines.push({
      key: `crane/${c.number}`,
      text: `${c.number} (${c.type_title}): ${c.standing.usable ? 'not stopped by any record today' : `not to be used: ${c.standing.reasons.join(' ')}`}. Assigned: ${c.assigned.map((p) => `${p.role_title} ${p.assignment.worker_name}`).join(', ') || 'no one'}. Inspections: ${c.standing.periodic.map((p) => `${p.kind.title} ${p.overdue ? 'overdue' : `due ${p.due_on ?? 'n/a'}`}`).join('; ')}.`,
      href: `/cranes/${n}`,
    })
    for (const l of c.lifts) lines.push({ key: `lift/${l.id}`, text: `Lift on ${c.number}, ${l.lift_date}: ${l.description}, ${l.level}, ${l.share}% of the chart, ${l.approval ? `approved by ${l.approval.approved_by}` : 'not approved'}.`, href: `/lifts/${l.id}` })
    for (const b of c.briefings ?? []) lines.push({ key: `briefing/${b.id}`, text: `Lift briefing at ${c.number} led by ${b.led_by}: ${b.sign_ins.length} signed in (${b.sign_ins.map((s) => s.person_name).join(', ')}); ${b.refusals.length} refused.`, href: `/briefings/${b.id}` })
    const set = c.setup?.setup
    if (set) {
      const missed = set.checks.filter((x) => !x.met)
      lines.push({ key: `setup/${set.id}`, text: `Set-up of ${c.number} at ${set.site}, set up ${set.set_up_at} by ${set.set_up_by}: ${missed.length ? `${missed.length} check(s) not met (${missed.map((x) => `${x.id}: ${x.note ?? ''}`).join('; ')})` : 'every check met'}.`, href: `/cranes/${n}#setup` })
    }
    for (const f of c.faults ?? [])
      lines.push({
        key: `fault/${f.fault.id}`,
        text: `${f.kind === 'safety_device' ? 'Safety device' : 'Operational aid'} not working on ${c.number}: ${f.device_title}, found ${f.fault.found_at} by ${f.fault.reported_by}: "${f.fault.what}". ${f.waiting_on_parts ? 'Waiting on parts ordered in time.' : f.repair_by ? `Repair due by ${f.repair_by}.` : 'Repaired before the crane is used.'}`,
        href: `/faults/${f.fault.id}`,
      })
  }
  for (const a of actions) {
    const s = actionState(a, board.day, timeZone)
    lines.push({ key: `action/${a.id}`, text: `Corrective action${a.equipment_number ? ` on ${a.equipment_number}` : ''}: "${a.finding}" Status: ${s.status.replaceAll('_', ' ')}${s.owner ? `, owner ${s.owner}` : ''}${s.due_on ? `, due ${s.due_on}` : ''}.`, href: `/actions/${a.id}` })
  }
  for (const c of rb.cranes) lines.push({ key: `risk/${c.number}`, text: `Risk score of ${c.number}: ${c.score} (${c.band}).`, href: '/ai' })
  for (const r of renewals) lines.push({ key: `renewal/${r.worker_number}/${r.program}`, text: `${r.worker_name} (${r.worker_number}): ${r.program_title} certification expires ${r.expires_on}.`, href: `/people/${encodeURIComponent(r.worker_number)}` })
  return lines
}

export function answerTask(question: string, lines: RecordLine[], day: string): Task<Answer> {
  const keys = lines.map((l) => l.key)
  return {
    request: {
      task: 'answer',
      system:
        "You answer a crane company's staff from its records. Answer only from the records, citing the key of each record you rely on in cites. If the records do not answer the question, say so and set records_do_not_say. Never answer whether someone or something may work, lift or be used: say that the board and the people named on the records decide that, and cite what the records show.",
      instruction: `Today is ${day}. Question: ${question}`,
      facts: { day, records: lines },
      schema: Answer,
      effort: 'medium',
      demo: () => {
        const words = question.toLowerCase().match(/[a-z0-9-]{3,}/g)?.filter((w) => !STOP_WORDS.has(w)) ?? []
        const hits = lines
          .map((l) => ({ l, n: words.filter((w) => l.text.toLowerCase().includes(w)).length }))
          .filter((x) => x.n > 0)
          .sort((x, y) => y.n - x.n)
          .slice(0, 3)
          .map((x) => x.l)
        if (!hits.length) return { answer: 'The records I was given do not answer that.', cites: [], records_do_not_say: true }
        return { answer: `From the records: ${hits.map((h) => h.text).join(' ')}`, cites: hits.map((h) => h.key), records_do_not_say: false }
      },
    },
    review: (o) => {
      const problems = unknownKeys(o.cites, keys).map((k) => `it cites "${k}", which is not among the records it was given`)
      if (!o.records_do_not_say && !o.cites.length) problems.push('it gives no record for what it says')
      return { output: o, problems }
    },
    texts: (o) => [o.answer],
  }
}
const STOP_WORDS = new Set(['the', 'and', 'for', 'what', 'which', 'who', 'are', 'any', 'has', 'have', 'today', 'with', 'this', 'that', 'there', 'our', 'does', 'how', 'many', 'when', 'where', 'why', 'can', 'not', 'was', 'were', 'all', 'from'])

// ── A load chart read from a photo ───────────────────────────────────────────

export const ChartReading = z.object({
  configuration: z.string().max(300),
  rows: z.array(z.object({ boom_ft: z.number(), radius_ft: z.number(), capacity_lb: z.number() })).max(2000),
  unreadable: z.array(z.string().max(200)).max(50),
  notes: z.string().max(800),
})
export type ChartReading = z.infer<typeof ChartReading> & { row_problems?: string[] }

/** The demo's chart: made up, and it says so. */
const DEMO_ROWS: ChartRow[] = [70, 90].flatMap((boom) => [30, 40, 50, 60].map((r) => ({ boom_ft: boom, radius_ft: r, capacity_lb: Math.round((boom === 70 ? 31000 : 28500) * (30 / r) ** 1.1 / 50) * 50 })))

export function chartReadingTask(crane: string, image: AdvisorImage, demoNote = 'Demo: these rows are made up and were not read from your photo.'): Task<ChartReading> {
  return {
    request: {
      task: 'chart_reading',
      system:
        "You read a crane manufacturer's load chart from a photo, for a person who will check every row against the chart before it is used. Copy only what you can read clearly: boom length in feet, load radius in feet, rated capacity in pounds. Never guess, interpolate or fill in a cell; list anything you could not read in unreadable. Describe the configuration the chart is for (boom, counterweight, outriggers, rotation) as printed. If the chart is in other units, say so in notes and read nothing.",
      instruction: `Read the load chart in this photo, for crane ${crane}.`,
      facts: { crane },
      images: [image],
      schema: ChartReading,
      effort: 'high',
      demo: () => ({ configuration: 'Main boom, full counterweight, outriggers fully extended, 360° (made up)', rows: DEMO_ROWS, unreadable: [], notes: demoNote }),
    },
    review: (o) => {
      const problems: string[] = []
      if (!o.rows.length) problems.push('no rows could be read from the photo')
      return { output: { ...o, row_problems: o.rows.length ? chartRowProblems(o.rows) : [] }, problems }
    },
    texts: (o) => [o.notes, o.configuration],
  }
}

// ── Wording drafted for a corrective action ──────────────────────────────────

export const ActionDraft = z.object({ finding: z.string().max(500), action: z.string().max(500) })
export type ActionDraft = z.infer<typeof ActionDraft>

export function actionDraftTask(source: { kind: string; equipment_number: string; text: string }): Task<ActionDraft> {
  return {
    request: {
      task: 'draft',
      system:
        'You draft the wording of a corrective action for a crane company: what was found, in one plain sentence, and what is to be done to put it right, in one or two. A person reads, changes and records it. Say what is to be done, not that anything is safe afterwards; the repair is checked by a designated person.',
      instruction: 'Draft the finding and the action for this record.',
      facts: source,
      schema: ActionDraft,
      effort: 'low',
      demo: () => ({
        finding: `${source.equipment_number}: ${source.text.replace(/^Tagged by [^:]+: /, '').replace(/\.$/, '')}.`,
        action:
          source.kind === 'tag'
            ? 'Find and repair the cause. A designated person then inspects the crane and takes the tag off.'
            : 'Repair or replace the part, and have a designated inspector check the repair before the crane works again.',
      }),
    },
    review: (o) => ({ output: o, problems: [] }),
    texts: (o) => [o.finding, o.action],
  }
}
