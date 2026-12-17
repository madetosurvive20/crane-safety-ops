import { type AdapterRegistry, type ExportResult, type TrainingRecord, runExport } from '../compliance/adapter.ts'
import type { RecordSet } from '../compliance/records.ts'
import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { type ContentRecord, ContentRuleError, type ContentStore } from '../content/pipeline.ts'
import { dayAfter, startOfDay } from '../export/dates.ts'
import type { Terminology } from '../i18n/terminology.ts'
import type { FieldValue, IncidentRecord } from '../incidents/record.ts'
import type { TrainingModuleDraft } from '../training/module.ts'
import { type Db, transaction } from './client.ts'
import { EXPORTABLE_TABLES, EXPORT_ROW_CAP } from './exportable.ts'

/**
 * Reading and writing the platform's records. Every function takes the tenant
 * explicitly and puts it in every statement; none can reach another tenant's rows.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v))
const day = (v: unknown): string => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10))

// ── Incidents ────────────────────────────────────────────────────────────────

/** The intake fields that have a column of their own; the rest are kept together, keyed by field id. */
const COLUMN_FIELDS = ['title', 'description', 'category', 'severity']

export async function saveIncident(db: Db, record: IncidentRecord): Promise<void> {
  const { title, description, category, severity } = record.fields
  const rest = Object.fromEntries(Object.entries(record.fields).filter(([k]) => !COLUMN_FIELDS.includes(k)))
  await transaction(db, async () => {
    await db.query(
      `insert into incident_record (id, tenant_id, vertical_id, title, description, status, fields, flags, reported_at, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::text[], $9, $9, $9)`,
      [record.id, record.tenant_id, record.vertical_id, String(title ?? ''), description ?? null, record.status, JSON.stringify(rest), record.flags, record.created_at],
    )
    await db.query('insert into incident_classification (tenant_id, vertical_id, incident_id, category, severity, classified_at) values ($1, $2, $3, $4, $5, $6)', [
      record.tenant_id,
      record.vertical_id,
      record.id,
      category ?? null,
      severity,
      record.created_at,
    ])
  })
}

export async function loadIncidents(db: Db, tenantId: string): Promise<IncidentRecord[]> {
  const rows = await db.query<Record<string, unknown>>(
    `select i.id::text as id, i.tenant_id, i.vertical_id, i.status, i.title, i.description, i.fields, i.flags, i.created_at, c.category, c.severity
     from incident_record i join incident_classification c on c.incident_id = i.id and c.is_current
     where i.tenant_id = $1 order by i.created_at, i.id`,
    [tenantId],
  )
  return rows.map((r) => {
    const fields: Record<string, FieldValue> = { ...(r.fields as Record<string, FieldValue>), title: r.title as string, severity: r.severity as string }
    if (r.description !== null) fields.description = r.description as string
    if (r.category !== null) fields.category = r.category as string
    return { id: r.id as string, tenant_id: r.tenant_id as string, vertical_id: r.vertical_id as string, status: r.status as string, fields, flags: r.flags as string[], created_at: iso(r.created_at) }
  })
}

/** A corrective action on an incident, optionally pointing at the training module that answers it. */
export async function addCorrectiveAction(
  db: Db,
  action: { tenant_id: string; vertical_id: string; incident_id: string; description: string; assigned_to?: string; due_on?: string; linked_training_module_id?: string },
): Promise<string> {
  const [row] = await db.query<{ id: string }>(
    `insert into corrective_action (tenant_id, vertical_id, incident_id, description, assigned_to, due_on, linked_training_module_id)
     values ($1, $2, $3, $4, $5, $6, $7) returning id::text as id`,
    [action.tenant_id, action.vertical_id, action.incident_id, action.description, action.assigned_to ?? null, action.due_on ?? null, action.linked_training_module_id ?? null],
  )
  return row!.id
}

// ── Training ─────────────────────────────────────────────────────────────────

export interface ModuleDetails {
  /** Leave out to create a module; give it to publish a new version of that module. */
  module_id?: string
  source_sop_reference: string
  regulatory_citations: string[]
  /** Percent, 0 to 100. */
  passing_threshold: number
  recertification_interval_days?: number
  approved_by: string
}

/**
 * Stores an approved module as Module → Sections → Content Blocks and
 * Knowledge Checks, and records the version. Publishing again replaces the
 * content and raises the version by one; earlier versions stay on record,
 * and completions made against them keep pointing at them.
 */
export async function publishTrainingModule(db: Db, scope: Scope, draft: TrainingModuleDraft, details: ModuleDetails): Promise<{ module_id: string; version: number }> {
  const t = scope.tenant.tenant_id
  const v = scope.vertical.identity.vertical_id
  return transaction(db, async () => {
    let moduleId = details.module_id
    let version = 1
    const values = [draft.title, draft.summary, details.source_sop_reference, details.regulatory_citations, details.passing_threshold, details.recertification_interval_days ?? null, details.approved_by]
    if (moduleId) {
      const [row] = await db.query<{ version: number }>(
        `update training_module set title = $3, summary = $4, source_sop_reference = $5, regulatory_citations = $6::text[], passing_threshold = $7,
                recertification_interval_days = $8, approved_by = $9, approved_at = now(), status = 'approved', version = version + 1
         where tenant_id = $1 and id = $2 returning version`,
        [t, moduleId, ...values],
      )
      if (!row) throw new Error(`Module ${moduleId} does not exist for ${scope.tenant.display_name}.`)
      version = row.version
      await db.query('delete from training_section where tenant_id = $1 and module_id = $2', [t, moduleId])
    } else {
      const [row] = await db.query<{ id: string }>(
        `insert into training_module (tenant_id, vertical_id, title, summary, source_sop_reference, regulatory_citations, passing_threshold,
                                      recertification_interval_days, approved_by, approved_at, status, version)
         values ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9, now(), 'approved', 1) returning id::text as id`,
        [t, v, ...values],
      )
      moduleId = row!.id
    }
    for (const section of draft.sections) {
      const [s] = await db.query<{ id: string }>(
        'insert into training_section (tenant_id, vertical_id, module_id, section_order, learning_objective) values ($1, $2, $3, $4, $5) returning id::text as id',
        [t, v, moduleId, section.section_order, section.learning_objective],
      )
      for (const block of section.content_blocks) {
        await db.query('insert into content_block (tenant_id, vertical_id, section_id, block_order, block_type, body) values ($1, $2, $3, $4, $5, $6)', [t, v, s!.id, block.block_order, block.block_type, block.body])
      }
      for (const [i, check] of section.knowledge_checks.entries()) {
        await db.query(
          `insert into knowledge_check (tenant_id, vertical_id, section_id, check_order, question_prompt, answer_options, correct_answer, explanation, rule_citation)
           values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
          [t, v, s!.id, i + 1, check.question_prompt, JSON.stringify(check.answer_options), check.correct_answer_index, check.explanation, check.linked_rule_citation],
        )
      }
    }
    await db.query('insert into training_module_version (module_id, version, tenant_id, content) values ($1, $2, $3, training_module_content($1))', [moduleId, version, t])
    return { module_id: moduleId!, version }
  })
}

/** Records that a worker completed a module. The version stored is the one in force now; it is never chosen by the caller. */
export async function recordCompletion(
  db: Db,
  completion: { tenant_id: string; worker_number: string; module_id: string; completed_on: string; score?: number; passed?: boolean; instructor_name?: string; instructor_number?: string; signed_name?: string },
): Promise<{ id: string; module_version: number }> {
  const [row] = await db.query<{ id: string; module_version: number }>(
    `insert into completion_record (tenant_id, vertical_id, record_kind, worker_id, worker_number, worker_name, module_id, module_version, completed_on,
                                    score, passed, instructor_name, instructor_number, signed_name, signed_at)
     select m.tenant_id, m.vertical_id, 'module_completion', w.id, w.worker_number, w.display_name, m.id, m.version, $4::date, $5, $6, $7, $8, $9,
            case when $9::text is null then null else now() end
     from training_module m join worker w on w.tenant_id = m.tenant_id and w.worker_number = $2
     where m.tenant_id = $1 and m.id = $3
     returning id::text as id, module_version`,
    [completion.tenant_id, completion.worker_number, completion.module_id, completion.completed_on, completion.score ?? null, completion.passed ?? null, completion.instructor_name ?? null, completion.instructor_number ?? null, completion.signed_name ?? null],
  )
  if (!row) throw new Error(`No completion was recorded: worker "${completion.worker_number}" or module ${completion.module_id} does not exist for tenant "${completion.tenant_id}".`)
  return row
}

export async function loadTrainingRecords(db: Db, tenantId: string): Promise<TrainingRecord[]> {
  const rows = await db.query<Record<string, unknown>>(
    `select r.id::text as id, r.tenant_id, r.vertical_id, r.record_kind, r.worker_number, r.worker_name, m.module_code, m.title as module_title, r.module_version,
            r.version_backfilled, r.completed_on::text as completed_on, r.score, r.passed, r.exam_code, r.instructor_name, r.instructor_number, r.signed_name,
            r.signed_at, r.notes,
            coalesce((select jsonb_agg(jsonb_build_object('code', cm.module_code, 'title', cm.title, 'version', c.module_version) order by c.element_index)
                      from completion_record_module c join training_module cm on cm.id = c.module_id where c.completion_id = r.id), '[]'::jsonb) as covered_modules
     from completion_record r left join training_module m on m.id = r.module_id
     where r.tenant_id = $1 order by r.completed_on, r.worker_number, r.id`,
    [tenantId],
  )
  return rows.map((r) => ({ ...(r as unknown as TrainingRecord), completed_on: day(r.completed_on), signed_at: r.signed_at === null ? null : iso(r.signed_at) }))
}

// ── Compliance exports ───────────────────────────────────────────────────────

/** Writes down that an export was produced: which format, for whom, which records, and the hash of every file. */
export async function logExport(db: Db, result: ExportResult, verticalId: string, by: { requested_by: string; options?: Record<string, unknown> }): Promise<string> {
  const [row] = await db.query<{ id: string }>(
    `insert into regulatory_export (tenant_id, vertical_id, format_id, adapter_id, generated_at, requested_by, options, included, excluded, manifest)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb) returning id::text as id`,
    [result.tenant_id, verticalId, result.format_id, result.adapter_id, result.generated_at, by.requested_by, JSON.stringify(by.options ?? {}), JSON.stringify(result.included), JSON.stringify(result.excluded), JSON.stringify(result.manifest)],
  )
  return row!.id
}

// ── Records exports ──────────────────────────────────────────────────────────

/** A day written YYYY-MM-DD that is on the calendar: 30 February is not. */
function isDay(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const at = new Date(`${v}T00:00:00Z`)
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === v
}

/**
 * Reads every table of one family on the retention schedule, for one tenant
 * and one period. All the tables are read in a single read-only snapshot, so
 * a record and the rows attached to it are never caught half-written.
 *
 * A day runs from midnight to midnight in the tenant's time zone, or in UTC
 * when the tenant names none. A table with no date of its own is read whole
 * and marked. A table that cannot be read comes back with the reason and no
 * rows; the others are still read. One row more than an export carries is
 * asked for, so a table that is cut is known to be cut.
 */
export async function loadRecordSets(db: Db, scope: Scope, familyId: string, range: { from: string; to: string }, actor: { user_id?: string } = {}): Promise<RecordSet[]> {
  const family = scope.vertical.record_retention.find((f) => f.family === familyId)
  if (!family) throw new Error(`"${familyId}" is not a family on the retention schedule of vertical "${scope.vertical.identity.vertical_id}".`)
  if (!isDay(range.from) || !isDay(range.to)) throw new Error('The period is given as two days, each written YYYY-MM-DD.')
  const tenantId = scope.tenant.tenant_id
  const zone = scope.tenant.time_zone ?? 'UTC'
  // The two instants the period runs between, worked out here and not by the database: the days an export covers are
  // then counted by the same clock that prints its times, whatever time zones the database happens to know.
  const starts = startOfDay(zone, range.from).toISOString()
  const ends = startOfDay(zone, dayAfter(range.to)).toISOString()
  const sets: RecordSet[] = []
  await db.exec('begin transaction isolation level repeatable read read only')
  try {
    await db.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", [tenantId, actor.user_id ?? ''])
    await db.exec("set local time zone 'UTC'")
    for (const table of family.tables) {
      const spec = EXPORTABLE_TABLES[table]
      const set = {
        tenant_id: tenantId,
        vertical_id: scope.vertical.identity.vertical_id,
        table,
        from: range.from,
        to: range.to,
        time_zone: zone,
        whole_table: !spec?.date,
        ...(spec?.date && spec.named_by ? { also_named_by: spec.named_by.table } : {}),
      }
      if (!spec) {
        sets.push({ ...set, rows: [], truncated: false, error: `"${table}" is not a table a records export can read.` })
        continue
      }
      if (spec.restricted === 'medical_records') {
        // Asked of the database, which is where the rule is kept.
        const [keeper] = await db.query<{ ok: boolean }>('select keeps_medical_records($1) as ok', [tenantId])
        if (!keeper?.ok) {
          const reason = 'This table holds the results of medical examinations. It is read only for the account of a person designated to keep medical records, in force today, and this export was not asked for by one.'
          sets.push({ ...set, rows: [], truncated: false, error: reason })
          continue
        }
      }
      const where = [`${spec.tenant} = $1`]
      let leftOut: string | undefined
      if (spec.restricted_rows) {
        const [keeper] = await db.query<{ ok: boolean }>('select keeps_medical_records($1) as ok', [tenantId])
        if (!keeper?.ok) {
          where.push(`(${spec.restricted_rows.open})`)
          leftOut = `${spec.restricted_rows.left_out} are not in this file. They are read only for the account of a person designated to keep medical records, in force today, and this export was not asked for by one.`
        }
      }
      const params: unknown[] = [tenantId]
      /** "column is in the period", with the period's two ends added to the parameters. */
      const inPeriod = (date: { column: string; type: 'date' | 'instant' }): string => {
        params.push(...(date.type === 'date' ? [range.from, dayAfter(range.to)] : [starts, ends]))
        const cast = date.type === 'date' ? 'date' : 'timestamptz'
        return `${date.column} >= $${params.length - 1}::${cast} and ${date.column} < $${params.length}::${cast}`
      }
      if (spec.date) {
        const dated = spec.date.nullable ? `(${spec.date.column} is null or (${inPeriod(spec.date)}))` : inPeriod(spec.date)
        // A row is also in the period when a record of the period names it, for the same tenant.
        const by = spec.named_by
        const named = by && `exists (select 1 from ${by.table} n where n.tenant_id = $1 and n.${by.key} = t.id and ${inPeriod({ column: `n.${by.date.column}`, type: by.date.type })})`
        where.push(named ? `((${dated}) or ${named})` : dated)
      }
      await db.exec('savepoint one_table')
      try {
        const fileColumns = spec.file ? `(row_to_json(t)::jsonb - '${spec.file.column}')::text as row, encode(t.${spec.file.column}, 'base64') as file` : 'row_to_json(t)::text as row'
        const found = await db.query<{ row: string; file?: string }>(`select ${fileColumns} from ${spec.from} where ${where.join(' and ')} order by ${spec.order} limit ${EXPORT_ROW_CAP + 1}`, params)
        await db.exec('release savepoint one_table')
        const rows = found.slice(0, EXPORT_ROW_CAP).map((r) => JSON.parse(r.row) as Record<string, unknown>)
        const file = spec.file
        const files = file
          ? found.slice(0, EXPORT_ROW_CAP).map((r, i) => ({
              record_id: String(rows[i]!.id),
              media_type: String(rows[i]![file.media_type]),
              recorded_sha256: String(rows[i]![file.sha256]),
              base64: (r.file ?? '').replace(/\s+/g, ''),
            }))
          : undefined
        const dateKey = spec.date?.nullable ? spec.date.column.split('.').pop()! : undefined
        const undated = dateKey ? rows.filter((r) => r[dateKey] === null).length : 0
        sets.push({ ...set, rows, truncated: found.length > EXPORT_ROW_CAP, ...(undated ? { undated_rows: undated } : {}), ...(leftOut ? { left_out: leftOut } : {}), ...(files ? { files } : {}) })
      } catch (error) {
        await db.exec('rollback to savepoint one_table')
        sets.push({ ...set, rows: [], truncated: false, error: (error as Error).message })
      }
    }
  } finally {
    // Nothing was written, so there is nothing to keep.
    await db.exec('rollback')
  }
  return sets
}

/**
 * A records export from the database: reads the family's tables for the
 * period, exports them, and writes the export down with the hash of every
 * file, the manifest's included. An export that cannot be written down is not
 * returned.
 */
export async function exportRecordFamily(
  db: Db,
  scope: Scope & { terminology: Terminology },
  registry: AdapterRegistry,
  request: { family: string; from: string; to: string; exported_by: string; user_id?: string },
  deps: { now?: () => Date } = {},
): Promise<{ result: ExportResult; export_id: string }> {
  // An unknown family or a malformed period is left for the export itself to refuse, in its own words.
  const readable = scope.vertical.record_retention.some((f) => f.family === request.family) && isDay(request.from) && isDay(request.to)
  const { user_id, ...options } = request
  const recordSets = readable ? await loadRecordSets(db, scope, request.family, request, { user_id }) : []
  const result = runExport(scope, registry, { formatId: 'records_export', recordSets, options }, deps)
  const export_id = await transaction(db, async () => {
    await db.query("select set_config('app.tenant_id', $1, true)", [scope.tenant.tenant_id])
    return logExport(db, result, scope.vertical.identity.vertical_id, { requested_by: request.exported_by, options: request })
  })
  return { result, export_id }
}

// ── Generated content awaiting approval ──────────────────────────────────────

const toContent = (r: Record<string, unknown>): ContentRecord => ({
  id: r.id as string,
  tenant_id: r.tenant_id as string,
  vertical_id: r.vertical_id as string,
  template_id: r.template_id as string,
  status: r.status as ContentRecord['status'],
  review: r.review as ContentRecord['review'],
  body: r.body as string,
  source_sop_reference: r.source_sop_reference as string,
  source_sop_title: r.source_sop_title as string,
  validation: r.validation as ContentRecord['validation'],
  requested_by: r.requested_by as string,
  created_at: iso(r.created_at),
  ...(r.decided_by ? { decided_by: r.decided_by as string, decided_at: iso(r.decided_at) } : {}),
  ...(r.decision_note ? { decision_note: r.decision_note as string } : {}),
})

/** The database-backed store for generated content. The database itself refuses anything that does not arrive as a draft. */
export function databaseContentStore(db: Db): ContentStore {
  const rule = (error: unknown): never => {
    throw new ContentRuleError((error as Error).message)
  }
  return {
    async insert(record) {
      await db
        .query(
          `insert into content_draft (id, tenant_id, vertical_id, template_id, status, review, body, source_sop_reference, source_sop_title, validation, requested_by, created_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)`,
          [record.id, record.tenant_id, record.vertical_id, record.template_id, record.status, record.review, record.body, record.source_sop_reference, record.source_sop_title, JSON.stringify(record.validation), record.requested_by, record.created_at],
        )
        .catch(rule)
    },
    async get(id) {
      const [row] = await db.query<Record<string, unknown>>('select * from content_draft where id = $1', [id])
      return row ? toContent(row) : undefined
    },
    async decide(record) {
      const rows = await db
        .query('update content_draft set status = $2, body = $3, decided_by = $4, decided_at = $5, decision_note = $6 where id = $1 returning id', [
          record.id,
          record.status,
          record.body,
          record.decided_by ?? null,
          record.decided_at ?? null,
          record.decision_note ?? null,
        ])
        .catch(rule)
      if (!rows.length) throw new ContentRuleError(`Content ${record.id} does not exist.`)
    },
    async published(tenantId) {
      return (await db.query<Record<string, unknown>>("select * from content_draft where tenant_id = $1 and status = 'approved' order by created_at, id", [tenantId])).map(toContent)
    },
  }
}
