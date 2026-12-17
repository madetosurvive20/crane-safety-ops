import { randomUUID } from 'node:crypto'
import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { type IncidentFacts, missingIntakeFields } from './rules.ts'

export type FieldValue = string | number | boolean | null

/** One incident. Its fields are whatever the tenant's vertical asks for at intake. */
export interface IncidentRecord {
  id: string
  tenant_id: string
  vertical_id: string
  status: string
  /** Keyed by the intake field ids of the vertical. */
  fields: Record<string, FieldValue>
  flags: string[]
  created_at: string
}

export class IntakeError extends Error {
  constructor(public problems: string[]) {
    super(`The submission cannot be saved:\n${problems.map((p) => `- ${p}`).join('\n')}`)
  }
}

/** The choices a select field offers, wherever the vertical keeps them. */
export function optionsFor(vertical: VerticalConfig, fieldId: string): { id: string; label: string }[] {
  const field = vertical.incidents.required_intake_fields.find((f) => f.id === fieldId)
  if (!field) return []
  if (field.options) return field.options
  return field.options_from ? vertical.incidents[field.options_from] : []
}

/** Checks a submission against the vertical's intake form and builds the record. */
export function createIncident(
  scope: { vertical: VerticalConfig; tenant: TenantConfig },
  submission: Record<string, FieldValue>,
  deps: { now?: () => Date; newId?: () => string } = {},
): IncidentRecord {
  const { vertical } = scope
  const form = vertical.incidents.required_intake_fields
  const problems = missingIntakeFields(vertical, submission).map((id) => `"${form.find((f) => f.id === id)!.label}" is required`)
  const known = new Set(form.map((f) => f.id))
  for (const key of Object.keys(submission)) if (!known.has(key)) problems.push(`"${key}" is not a field on this form`)

  const fields: Record<string, FieldValue> = {}
  for (const f of form) {
    let value = submission[f.id] ?? null
    if (f.options_from === 'severity_tiers' && value === null) value = vertical.incidents.default_severity
    if (value !== null && value !== '') {
      if (f.type === 'select' && !optionsFor(vertical, f.id).some((o) => o.id === value)) problems.push(`"${f.label}": "${value}" is not one of the choices`)
      if (f.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) problems.push(`"${f.label}" must be a number, zero or more`)
      if (f.type === 'boolean' && typeof value !== 'boolean') problems.push(`"${f.label}" must be yes or no`)
      if ((f.type === 'datetime' || f.type === 'date') && Number.isNaN(Date.parse(String(value)))) problems.push(`"${f.label}" is not a date`)
    }
    fields[f.id] = value
  }
  if (problems.length) throw new IntakeError(problems)

  return {
    id: (deps.newId ?? randomUUID)(),
    tenant_id: scope.tenant.tenant_id,
    vertical_id: vertical.identity.vertical_id,
    status: vertical.incidents.incident_statuses[0]!.id,
    fields,
    // A yes/no intake field that is "yes" is a flag of the same name, so rules can key on it.
    flags: form.filter((f) => f.type === 'boolean' && fields[f.id] === true).map((f) => f.id),
    created_at: (deps.now ?? (() => new Date()))().toISOString(),
  }
}

/** The facts the notification rules look at, read off the record by field role, not by name. */
export function factsOf(vertical: VerticalConfig, record: IncidentRecord): IncidentFacts {
  const form = vertical.incidents.required_intake_fields
  const value = (from: 'severity_tiers' | 'incident_categories') => {
    const field = form.find((f) => f.options_from === from)
    const v = field ? record.fields[field.id] : null
    return typeof v === 'string' && v ? v : undefined
  }
  const category = value('incident_categories')
  return { severity: value('severity_tiers') ?? vertical.incidents.default_severity, ...(category ? { category } : {}), flags: record.flags }
}
