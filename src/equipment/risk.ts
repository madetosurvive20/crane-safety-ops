import { type EquipmentRecords, RISK_FACTOR_IDS } from '../config/schema.ts'
import { type ActionItem, actionState } from './actions.ts'
import type { Board, CraneRow } from './board.ts'

/**
 * The risk score: a published, weighted count of what is open on each crane
 * today. Each open item adds its factor's points, and the working is kept so
 * the score can be read line by line. It ranks where to look first.
 *
 * It decides nothing. A crane with a low score is not thereby fit to use; the
 * board's stop lines, and the people named on the records, decide that. The
 * AI may explain a score; it never computes or changes one.
 */

export type RiskFactor = (typeof RISK_FACTOR_IDS)[number]
export type RiskBand = 'low' | 'elevated' | 'high'

/** Each factor's title, default points, and what one item of it is. */
export const RISK_FACTORS: Record<RiskFactor, { title: string; points: number; per: string }> = {
  tagged: { title: 'Tagged out', points: 30, per: 'each tag on the crane' },
  hazard: { title: 'Open hazard', points: 25, per: 'each open deficiency that is a hazard' },
  inspection_overdue: { title: 'Inspection overdue or never recorded', points: 25, per: 'each periodic inspection' },
  wind_over: { title: 'Wind at or over the limit', points: 20, per: "today's latest reading" },
  wind_caution: { title: 'Wind near the limit, or no limit on record', points: 8, per: "today's latest reading" },
  person_not_cleared: { title: 'Person assigned who cannot work the role', points: 25, per: 'each assignment' },
  critical_lift_unapproved: { title: 'Critical lift today, not approved', points: 25, per: 'each lift' },
  critical_lift_approved: { title: 'Critical lift today, approved', points: 5, per: 'each lift' },
  no_shift_inspection: { title: 'No shift inspection today', points: 8, per: 'each crane assigned today' },
  no_briefing: { title: 'No lift briefing today', points: 10, per: 'each crane assigned and in service' },
  not_signed_in: { title: 'Assigned person not signed in to the briefing', points: 4, per: 'each person' },
  sign_in_refused: { title: 'Sign-in to the briefing refused', points: 6, per: 'each refusal today' },
  action_overdue: { title: 'Corrective action overdue', points: 8, per: 'each action, plus 1 a day overdue up to 12 more' },
  action_no_owner: { title: 'Corrective action with no owner', points: 5, per: 'each action' },
  inspection_due_soon: { title: 'Inspection coming due', points: 3, per: 'each inspection due within 7 days' },
  deficiency_watched: { title: 'Deficiency being watched', points: 2, per: 'each deficiency' },
  certification_expiring: { title: 'Assigned person whose certification expires within 30 days', points: 3, per: 'each assignment' },
  setup_missing: { title: 'Mobile crane assigned with no set-up at its site', points: 8, per: 'each crane assigned today' },
  setup_not_met: { title: 'Set-up with a check not met', points: 25, per: 'each set-up in place' },
  safety_device_out: { title: 'Safety device not working', points: 25, per: 'each device' },
  aid_out: { title: 'Operational aid not working, within its repair window', points: 6, per: 'each aid' },
  aid_overdue: { title: 'Operational aid past its repair window', points: 20, per: 'each aid, plus 1 a day past up to 10 more' },
}

export interface RiskItem {
  /** A stable key, used by the AI to point at an item. */
  key: string
  factor: RiskFactor
  points: number
  text: string
  /** The page holding the record behind it. */
  href: string
}

export interface CraneRisk {
  number: string
  type_title: string
  score: number
  band: RiskBand
  usable: boolean
  assigned: boolean
  /** Highest points first. */
  items: RiskItem[]
}

export interface RiskBoard {
  day: string
  authority: string
  weights: Record<RiskFactor, number>
  bands: { elevated: number; high: number }
  /** Highest score first. */
  cranes: CraneRisk[]
  total: number
}

export function riskWeights(cfg: EquipmentRecords): Record<RiskFactor, number> {
  return Object.fromEntries(RISK_FACTOR_IDS.map((f) => [f, cfg.risk?.weights[f] ?? RISK_FACTORS[f].points])) as Record<RiskFactor, number>
}

const DEFAULT_AUTHORITY = "the company's risk ranking; it ranks what to look at first and clears nothing"

export function riskBoard(cfg: EquipmentRecords, board: Board, actions: ActionItem[], timeZone = 'UTC'): RiskBoard {
  const weights = riskWeights(cfg)
  const bands = cfg.risk?.bands ?? { elevated: 10, high: 30 }
  const states = actions.map((a) => ({ a, s: actionState(a, board.day, timeZone) }))
  const cranes = board.cranes.map((c) => craneRisk(c, weights, bands, states.filter((x) => x.a.equipment_number === c.number)))
  cranes.sort((x, y) => y.score - x.score || x.number.localeCompare(y.number))
  return { day: board.day, authority: cfg.risk?.authority ?? DEFAULT_AUTHORITY, weights, bands, cranes, total: cranes.reduce((n, c) => n + c.score, 0) }
}

function craneRisk(
  c: CraneRow,
  weights: Record<RiskFactor, number>,
  bands: { elevated: number; high: number },
  actions: { a: ActionItem; s: ReturnType<typeof actionState> }[],
): CraneRisk {
  const n = encodeURIComponent(c.number)
  const items: RiskItem[] = []
  const add = (factor: RiskFactor, key: string, text: string, href: string, extra = 0) => {
    const points = weights[factor] === 0 ? 0 : weights[factor] + extra
    if (points > 0) items.push({ key: `${c.number}/${key}`, factor, points, text, href })
  }
  const assigned = c.assigned.length > 0

  for (const t of c.tags) add('tagged', `tag/${t.id}`, `Tagged out by ${t.tagged_by}: ${t.reason}`, `/cranes/${n}`)
  for (const d of c.standing.open) {
    const key = `deficiency/${d.ref.inspection_id}:${d.ref.item}`
    if (d.status === 'hazard') add('hazard', key, `${d.label}, found ${d.found_on}${d.note ? `: ${d.note}` : ''}`, `/cranes/${n}`)
    else add('deficiency_watched', key, `${d.label}, found ${d.found_on}, being watched${d.note ? `: ${d.note}` : ''}`, `/cranes/${n}`)
  }
  for (const b of c.standing.blocks) {
    if (b.kind === 'overdue' || b.kind === 'no_record') add('inspection_overdue', `inspection/${items.length}`, b.text, `/cranes/${n}`)
  }
  for (const note of c.standing.notices) if (note.kind === 'due_soon') add('inspection_due_soon', `due/${items.length}`, note.text, `/cranes/${n}`)
  if (c.wind.level === 'stop') add('wind_over', 'wind', c.wind.text ?? 'Wind at or over the limit.', `/cranes/${n}`)
  else if (c.wind.level === 'caution') add('wind_caution', 'wind', c.wind.text ?? 'Wind near the limit.', `/cranes/${n}`)

  for (const p of c.assigned) {
    const who = `${p.assignment.worker_name} (${p.assignment.worker_number}), ${p.role_title.toLowerCase()}`
    const href = `/people/${encodeURIComponent(p.assignment.worker_number)}`
    if (p.check.problem) add('person_not_cleared', `person/${p.assignment.id}`, `${who}: ${p.check.problem}`, href)
    else if (p.check.days_left !== null && p.check.days_left <= 30) add('certification_expiring', `expiring/${p.assignment.id}`, `${who}: certification expires ${p.check.expires_on}`, href)
  }
  for (const l of c.lifts.filter((x) => x.level === 'critical')) {
    if (l.approval) add('critical_lift_approved', `lift/${l.id}`, `${l.description}: critical, ${l.share}% of the chart, approved by ${l.approval.approved_by}`, `/lifts/${l.id}`)
    else add('critical_lift_unapproved', `lift/${l.id}`, `${l.description}: critical, ${l.share}% of the chart, not approved`, `/lifts/${l.id}`)
  }
  if (c.setup?.level === 'stop') add('setup_not_met', `setup/${c.setup.setup!.id}`, c.setup.text!, `/cranes/${n}#setup`)
  else if (c.setup?.level === 'todo' && c.standing.usable) add('setup_missing', 'setup', c.setup.text!, `/cranes/${n}/setup`)
  for (const f of c.faults) {
    const text = `${f.device_title}: ${f.fault.what}`
    if (f.kind === 'safety_device') add('safety_device_out', `fault/${f.fault.id}`, text, `/faults/${f.fault.id}`)
    else if (f.days_left !== null && f.days_left < 0) add('aid_overdue', `fault/${f.fault.id}`, `${text} (repair due ${f.repair_by})`, `/faults/${f.fault.id}`, Math.min(10, -f.days_left))
    else add('aid_out', `fault/${f.fault.id}`, text, `/faults/${f.fault.id}`)
  }
  if (assigned && c.shift_inspected === false) add('no_shift_inspection', 'shift', 'No shift inspection on record today.', `/cranes/${n}`)
  if (c.briefings !== null && assigned && c.standing.usable) {
    const held = c.briefings
    if (!held.length) add('no_briefing', 'briefing', 'No lift briefing on record today.', '/briefings')
    else {
      for (const p of c.assigned.filter((x) => !x.check.problem)) {
        if (!held.some((b) => b.sign_ins.some((s) => s.worker_number === p.assignment.worker_number))) {
          add('not_signed_in', `signin/${p.assignment.id}`, `${p.assignment.worker_name}, ${p.role_title.toLowerCase()}, has not signed in.`, `/briefings/${held[0]!.id}`)
        }
      }
    }
  }
  for (const b of c.briefings ?? []) for (const r of b.refusals) add('sign_in_refused', `refusal/${r.id}`, `${r.person_name} was refused: ${r.reasons.join('; ')}`, `/briefings/${b.id}`)
  for (const { a, s } of actions) {
    if (s.status === 'needs_owner') add('action_no_owner', `action/${a.id}`, `"${a.finding}" has no owner.`, `/actions/${a.id}`)
    else if (s.overdue_days !== null && s.overdue_days > 0) {
      add('action_overdue', `action/${a.id}`, `"${a.finding}" is ${s.overdue_days} day${s.overdue_days === 1 ? '' : 's'} overdue (owner ${s.owner}).`, `/actions/${a.id}`, Math.min(12, s.overdue_days))
    }
  }

  items.sort((x, y) => y.points - x.points || x.key.localeCompare(y.key))
  const score = items.reduce((t, i) => t + i.points, 0)
  return { number: c.number, type_title: c.type_title, score, band: score >= bands.high ? 'high' : score >= bands.elevated ? 'elevated' : 'low', usable: c.standing.usable, assigned, items }
}
