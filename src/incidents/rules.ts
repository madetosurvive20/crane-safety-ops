import type { VerticalConfig } from '../config/schema.ts'

export interface IncidentFacts {
  severity: string
  category?: string
  /** Flags set on the record, e.g. ["admin_only"]. */
  flags?: string[]
}

/**
 * Which roles to notify, and how, for an incident. A rule that names a flag
 * applies only to records carrying it, and then replaces the unflagged rules
 * (a restricted incident is not also announced to everyone else).
 */
function rulesFor(vertical: VerticalConfig, facts: IncidentFacts) {
  const flags = new Set(facts.flags ?? [])
  const matching = vertical.incidents.notification_rules.filter(
    (r) =>
      r.when.severities.includes(facts.severity) &&
      (!r.when.categories || (facts.category !== undefined && r.when.categories.includes(facts.category))),
  )
  const flagged = matching.filter((r) => r.when.flag && flags.has(r.when.flag))
  return flagged.length ? flagged : matching.filter((r) => !r.when.flag)
}

export function notificationsFor(vertical: VerticalConfig, facts: IncidentFacts): { role: string; channels: string[] }[] {
  const chosen = rulesFor(vertical, facts)

  const byRole = new Map<string, Set<string>>()
  for (const rule of chosen) {
    for (const role of rule.notify_roles) {
      const set = byRole.get(role) ?? new Set<string>()
      rule.channels.forEach((c) => set.add(c))
      byRole.set(role, set)
    }
  }
  return [...byRole].map(([role, channels]) => ({ role, channels: [...channels] }))
}

/** Intake fields a submission is missing. Empty strings count as missing. */
export function missingIntakeFields(vertical: VerticalConfig, submission: Record<string, unknown>): string[] {
  return vertical.incidents.required_intake_fields
    .filter((f) => f.required)
    .filter((f) => {
      const v = submission[f.id]
      return v === undefined || v === null || (typeof v === 'string' && v.trim() === '')
    })
    .map((f) => f.id)
}

export interface Obligation {
  rule_id: string
  id: string
  action: string
  to: string
  deadline_hours: number
  clock_starts: string
  regulation_ref: string
  /** Present when the caller says when the clock started. */
  due_at?: string
}

/**
 * What must be reported or recorded, to whom and by when, for an incident.
 * Chosen by the same rules as notifications. Where two rules give the same
 * obligation, the shorter deadline is kept.
 */
export function obligationsFor(vertical: VerticalConfig, facts: IncidentFacts, clockStartedAt?: Date): Obligation[] {
  const byId = new Map<string, Obligation>()
  for (const rule of rulesFor(vertical, facts)) {
    for (const d of rule.deadlines) {
      const current = byId.get(d.id)
      if (current && current.deadline_hours <= d.deadline_hours) continue
      byId.set(d.id, {
        rule_id: rule.id,
        ...d,
        ...(clockStartedAt ? { due_at: new Date(clockStartedAt.getTime() + d.deadline_hours * 3_600_000).toISOString() } : {}),
      })
    }
  }
  return [...byId.values()].sort((a, b) => a.deadline_hours - b.deadline_hours)
}
