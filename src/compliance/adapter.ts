import { createHash } from 'node:crypto'
import type { ConfigIssue } from '../config/errors.ts'
import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import type { Terminology } from '../i18n/terminology.ts'
import type { IncidentRecord } from '../incidents/record.ts'
import { type BriefingAttendance, type BriefingRecord, type CertificationFile, type Designation, type EquipmentFile, RECORD_SHAPES, type RecordSet } from './records.ts'

export interface ExportFile {
  name: string
  media_type: string
  content: string | Uint8Array
  /** Anything a reader of this file must be told that the file's name does not say, e.g. that it was cut at a row limit. */
  notes?: string[]
}

export interface AdapterOutput {
  files: ExportFile[]
  /** Ids of the records that are in the export. */
  included: string[]
  /** Records left out, each with the reason. */
  excluded: { record_id: string; reason: string }[]
}

export interface ExportResult extends AdapterOutput {
  format_id: string
  adapter_id: string
  tenant_id: string
  generated_at: string
  /** A SHA-256 hash and size for every file, so a copy can be proved unaltered, with the file's notes. */
  manifest: { name: string; sha256: string; bytes: number; notes?: string[] }[]
}

/** A signed training record as the platform holds it: one module completion, or one exam covering several modules. */
export interface TrainingRecord {
  id: string
  tenant_id: string
  vertical_id: string
  record_kind: 'module_completion' | 'exam'
  worker_number: string
  worker_name: string
  module_code: string | null
  module_title: string | null
  module_version: number | null
  /** True when the version was assigned by an import and is not proof of the wording the worker saw. */
  version_backfilled: boolean
  covered_modules: { code: string | null; title: string; version: number }[]
  completed_on: string
  score: number | null
  passed: boolean | null
  exam_code: string | null
  instructor_name: string | null
  instructor_number: string | null
  signed_name: string | null
  signed_at: string | null
  notes: string | null
}

/** Every kind of record an export can be handed. */
export interface ExportRecords {
  incidents: IncidentRecord[]
  training_records: TrainingRecord[]
  briefings: BriefingRecord[]
  briefing_attendance: BriefingAttendance[]
  certification_files: CertificationFile[]
  designations: Designation[]
  record_sets: RecordSet[]
  equipment_files: EquipmentFile[]
}
export type RecordKind = keyof ExportRecords

const KIND_WORDS: Record<RecordKind, string> = {
  incidents: 'incidents',
  training_records: 'training records',
  briefings: 'briefings',
  briefing_attendance: 'briefing sign-ins',
  certification_files: 'certification files',
  designations: 'designations',
  record_sets: 'record sets',
  equipment_files: 'equipment files',
}

export interface AdapterInput extends ExportRecords {
  vertical: VerticalConfig
  tenant: TenantConfig
  terminology: Terminology
  /** What the format needs beyond the records, e.g. the year and the establishment. */
  options: Record<string, unknown>
  /** The moment the export was asked for. An adapter prints this and never reads the clock itself. */
  generated_at: string
}

/**
 * What the platform's own store knows about the records it hands over. A
 * caller cannot assert these; only an export made from the store carries them.
 */
export interface StoreFacts {
  /** Who asked for the export, as it reads on it. */
  exported_by: string
  /** The account of the person asking. */
  user_id?: string
  /** The head of the hash chain the records are sealed into, where the store seals them and found the chain whole just now. */
  seal?: { sealed_records: number; last_sealed_at: string | null; head_hash: string }
  /** The files handed over are those of everyone who has one. */
  whole_roster: boolean
  /** The results of medical examinations were asked for, and read for the account above. */
  medical_results: boolean
}

/**
 * A compliance adapter turns the platform's records into one regulator's own
 * format. Adapters are the one place industry-specific code is allowed: each
 * names the vertical it serves and what it needs that vertical's file to
 * contain, and startup fails if the file does not contain it.
 */
export interface ComplianceAdapter {
  id: string
  /** The vertical it serves, or null for an adapter that works from any vertical's configuration. */
  vertical_id: string | null
  formats: string[]
  /** The kinds of record it reads. Handing it any other kind is refused, so nothing supplied is silently left out. */
  reads: RecordKind[]
  /** Intake field ids the adapter reads. */
  requires_intake_fields: string[]
  /** Severity tier ids the adapter reads. */
  requires_severity_tiers: string[]
  /** Anything else the adapter needs the vertical's file to contain. Each problem returned fails startup. */
  check?(vertical: VerticalConfig): string[]
  /** Turns what the store knows into this format's own options. What the store knows wins over what the caller wrote. */
  fromStore?(facts: StoreFacts, options: Record<string, unknown>): Record<string, unknown>
  build(formatId: string, input: AdapterInput): AdapterOutput
}

export type ExportRefusal = 'unknown_format' | 'no_adapter' | 'feature_off' | 'wrong_tenant' | 'invalid_records' | 'invalid_options' | 'not_held' | 'nothing_to_export'

export class ExportError extends Error {
  constructor(
    public code: ExportRefusal,
    message: string,
    public problems: string[] = [],
  ) {
    super(problems.length ? `${message}\n${problems.map((p) => `- ${p}`).join('\n')}` : message)
  }
}

export type AdapterRegistry = ReadonlyMap<string, ComplianceAdapter>

/** Startup check: every export format that names an adapter gets one that fits this vertical's file. */
export function checkAdapters(vertical: VerticalConfig, registry: AdapterRegistry, source: string): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  const fields = new Set(vertical.incidents.required_intake_fields.map((f) => f.id))
  const tiers = new Set(vertical.incidents.severity_tiers.map((t) => t.id))
  vertical.compliance_export_formats.forEach((format, i) => {
    if (!format.adapter) return
    const path = `compliance_export_formats.${i}`
    const adapter = registry.get(format.adapter)
    if (!adapter) return void issues.push({ source, path, message: `adapter "${format.adapter}" does not exist (known: ${[...registry.keys()].join(', ') || 'none'})` })
    if (adapter.vertical_id !== null && adapter.vertical_id !== vertical.identity.vertical_id) issues.push({ source, path, message: `adapter "${adapter.id}" serves vertical "${adapter.vertical_id}", not "${vertical.identity.vertical_id}"` })
    if (!adapter.formats.includes(format.id)) issues.push({ source, path, message: `adapter "${adapter.id}" does not produce "${format.id}" (it produces: ${adapter.formats.join(', ')})` })
    for (const f of adapter.requires_intake_fields) {
      if (!fields.has(f)) issues.push({ source, path, message: `adapter "${adapter.id}" needs the intake field "${f}", which incidents.required_intake_fields does not define` })
    }
    for (const t of adapter.requires_severity_tiers) {
      if (!tiers.has(t)) issues.push({ source, path, message: `adapter "${adapter.id}" needs the severity tier "${t}", which incidents.severity_tiers does not define` })
    }
    for (const problem of adapter.check?.(vertical) ?? []) issues.push({ source, path, message: `adapter "${adapter.id}": ${problem}` })
  })
  return issues
}

/** Whether this tenant may run this export: the format exists, has an adapter, and its feature is on. */
export function exportAvailability(scope: { vertical: VerticalConfig; tenant: TenantConfig }, formatId: string): { available: boolean; reason?: ExportRefusal } {
  const format = scope.vertical.compliance_export_formats.find((f) => f.id === formatId)
  if (!format) return { available: false, reason: 'unknown_format' }
  if (!format.adapter) return { available: false, reason: 'no_adapter' }
  if (format.feature_flag && !scope.tenant.enabled_features.includes(format.feature_flag)) return { available: false, reason: 'feature_off' }
  return { available: true }
}

export interface ExportRequest {
  formatId: string
  incidents?: IncidentRecord[]
  trainingRecords?: TrainingRecord[]
  briefings?: unknown[]
  briefingAttendance?: unknown[]
  certificationFiles?: unknown[]
  designations?: unknown[]
  recordSets?: unknown[]
  equipmentFiles?: unknown[]
  options?: Record<string, unknown>
}

/** Checks the records that arrive from outside the type system against their shapes, and fills in what a shape defaults. */
function shaped<K extends keyof typeof RECORD_SHAPES>(kind: K, values: unknown[] | undefined, problems: string[]): ExportRecords[K] {
  const out: unknown[] = []
  for (const [i, value] of (values ?? []).entries()) {
    const parsed = RECORD_SHAPES[kind].safeParse(value)
    if (parsed.success) out.push(parsed.data)
    else for (const issue of parsed.error.issues) problems.push(`${KIND_WORDS[kind]}[${i}]${issue.path.length ? `.${issue.path.join('.')}` : ''}: ${issue.message}`)
  }
  return out as ExportRecords[K]
}

/**
 * The only way a compliance export is produced. Refuses, with nothing
 * written, when the format is not this vertical's, its feature is not on for
 * this tenant, a record is malformed or belongs to another tenant, a kind of
 * record is handed over that the format does not read, or the adapter finds
 * the records incomplete.
 */
export function runExport(
  scope: { vertical: VerticalConfig; tenant: TenantConfig; terminology: Terminology },
  registry: AdapterRegistry,
  request: ExportRequest,
  deps: { now?: () => Date } = {},
): ExportResult {
  const { vertical, tenant } = scope
  const availability = exportAvailability(scope, request.formatId)
  if (availability.reason === 'unknown_format') throw new ExportError('unknown_format', `"${request.formatId}" is not an export format of vertical "${vertical.identity.vertical_id}".`)
  if (availability.reason === 'no_adapter') throw new ExportError('no_adapter', `Export "${request.formatId}" is declared but has no adapter yet.`)
  if (availability.reason === 'feature_off') throw new ExportError('feature_off', scope.terminology.label('export.not_enabled'))
  const format = vertical.compliance_export_formats.find((f) => f.id === request.formatId)!
  const adapter = registry.get(format.adapter!)
  if (!adapter) throw new ExportError('no_adapter', `Adapter "${format.adapter}" is not installed.`)

  const problems: string[] = []
  const records: ExportRecords = {
    incidents: request.incidents ?? [],
    training_records: request.trainingRecords ?? [],
    briefings: shaped('briefings', request.briefings, problems),
    briefing_attendance: shaped('briefing_attendance', request.briefingAttendance, problems),
    certification_files: shaped('certification_files', request.certificationFiles, problems),
    designations: shaped('designations', request.designations, problems),
    record_sets: shaped('record_sets', request.recordSets, problems),
    equipment_files: shaped('equipment_files', request.equipmentFiles, problems),
  }
  if (problems.length) throw new ExportError('invalid_records', `${problems.length} problem(s) in the records handed to "${request.formatId}"; nothing was exported.`, problems.slice(0, 25))

  const kinds = Object.keys(records) as RecordKind[]
  const unread = kinds.filter((k) => records[k].length && !adapter.reads.includes(k))
  if (unread.length) throw new ExportError('invalid_records', `"${request.formatId}" does not read ${unread.map((k) => KIND_WORDS[k]).join(' or ')}; nothing was exported.`)

  const mine = (r: { tenant_id: string; vertical_id?: string }) => r.tenant_id === tenant.tenant_id && (r.vertical_id === undefined || r.vertical_id === vertical.identity.vertical_id)
  const foreign = kinds.flatMap((k) => records[k] as { tenant_id: string; vertical_id: string }[]).filter((r) => !mine(r)).length
  // A row that names its own tenant is checked too, whatever the set it arrived in says.
  const foreignRows = records.record_sets.flatMap((s) => s.rows).filter((row) => typeof row.tenant_id === 'string' && !mine(row as { tenant_id: string })).length
  if (foreign + foreignRows) throw new ExportError('wrong_tenant', `${foreign + foreignRows} record(s) do not belong to ${tenant.display_name}; nothing was exported.`)

  const generatedAt = (deps.now ?? (() => new Date()))().toISOString()
  const output = adapter.build(request.formatId, { ...scope, ...records, options: request.options ?? {}, generated_at: generatedAt })
  return {
    format_id: request.formatId,
    adapter_id: adapter.id,
    tenant_id: tenant.tenant_id,
    generated_at: generatedAt,
    ...output,
    manifest: output.files.map((f) => {
      const bytes = typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : Buffer.from(f.content)
      return { name: f.name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, ...(f.notes?.length ? { notes: f.notes } : {}) }
    }),
  }
}
