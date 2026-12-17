import type { EquipmentFile } from '../compliance/records.ts'
import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { type PhotoDraft, photoProblems } from '../equipment/field.ts'
import { type AssemblyDraft, type InspectionDraft, assemblyProblems, inspectionProblems } from '../equipment/records.ts'
import type { Db } from './client.ts'
import { asTenant, insert, loadCertificationFiles, loadDesignations, reading, workerId } from './held.ts'
import { insertPhotos } from './photos.ts'

/**
 * Equipment, its inspections and its assembly work, as the database holds
 * them. Each record is written once and sealed (migration 0007). What a record
 * must answer is checked before it is written, from the vertical's
 * `equipment_records`, by equipment/records.ts; a refusal writes nothing.
 *
 * Each check reads the records and then writes, in two steps, like the checks
 * on certification decisions: two people writing about the same equipment at
 * the same moment are not kept apart by it.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
type Signed = { attestation: string; recorded_by: string }

const owner = (scope: Scope) => ({ tenant_id: scope.tenant.tenant_id, vertical_id: scope.vertical.identity.vertical_id })
const at = (column: string) => `to_json(${column}) #>> '{}' as ${column.split('.').pop()}`
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
const refuse = (problems: string[]): never => {
  throw new Error(`${capitalize(problems.join('; '))}. Nothing was recorded.`)
}

function records(scope: Scope) {
  const cfg = scope.vertical.equipment_records
  if (!cfg) throw new Error(`${scope.vertical.identity.industry_name} keeps no equipment records. Nothing was recorded.`)
  return cfg
}

/** Puts a piece of equipment on record. Its number, type, make, model and serial number are written once. */
export async function registerEquipment(
  db: Db,
  scope: Scope,
  e: Signed & { equipment_number: string; equipment_type: string; make?: string; model?: string; serial_number?: string; description?: string },
): Promise<string> {
  const cfg = records(scope)
  if (!cfg.types.some((t) => t.id === e.equipment_type)) refuse([`"${e.equipment_type}" is not a type of ${cfg.word.singular} kept (types: ${cfg.types.map((t) => t.id).join(', ')})`])
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, () => insert(db, 'equipment', { ...owner(scope), ...e }))
}

/** Everything on record about each piece of equipment, or about those numbered. */
export async function loadEquipmentFiles(db: Db, tenantId: string, which: { equipment_numbers?: string[] } = {}): Promise<EquipmentFile[]> {
  return reading(db, { tenant_id: tenantId }, async () => {
    const equipment = await db.query<Record<string, unknown> & { id: string }>(
      `select id::text as id, tenant_id, vertical_id, equipment_number, equipment_type, make, model, serial_number, description, recorded_by, ${at('recorded_at')}
       from equipment where tenant_id = $1 and ($2::text[] is null or equipment_number = any($2::text[])) order by equipment_number`,
      [tenantId, which.equipment_numbers ?? null],
    )
    if (!equipment.length) return []
    const ids = equipment.map((e) => e.id)
    const inspections = await db.query<Record<string, unknown> & { equipment_id: string }>(
      `select id::text as id, equipment_id::text as equipment_id, kind, inspected_on::text as inspected_on, inspected_by, inspector_title, site, items, monitored, corrects, load_test, summary, attestation, recorded_by, ${at('recorded_at')}
       from equipment_inspection where tenant_id = $1 and equipment_id = any($2::uuid[]) order by inspected_on, recorded_at, id`,
      [tenantId, ids],
    )
    const assemblies = await db.query<Record<string, unknown> & { equipment_id: string }>(
      `select id::text as id, equipment_id::text as equipment_id, work, site, started_on::text as started_on, completed_on::text as completed_on, director_number, director_name,
              procedures, procedures_reviewed, used_before, configuration, crew, checks, summary, attestation, recorded_by, ${at('recorded_at')}
       from equipment_assembly where tenant_id = $1 and equipment_id = any($2::uuid[]) order by started_on, recorded_at, id`,
      [tenantId, ids],
    )
    return equipment.map((e) => ({
      id: e.id,
      tenant_id: e.tenant_id as string,
      vertical_id: e.vertical_id as string,
      equipment: {
        number: e.equipment_number as string,
        type: e.equipment_type as string,
        make: (e.make as string | null) ?? null,
        model: (e.model as string | null) ?? null,
        serial_number: (e.serial_number as string | null) ?? null,
        description: (e.description as string | null) ?? null,
        recorded_at: e.recorded_at as string,
        recorded_by: e.recorded_by as string,
      },
      inspections: inspections.filter((i) => i.equipment_id === e.id).map(({ equipment_id: _, ...i }) => i as unknown as EquipmentFile['inspections'][number]),
      assemblies: assemblies.filter((a) => a.equipment_id === e.id).map(({ equipment_id: _, ...a }) => a as unknown as EquipmentFile['assemblies'][number]),
    }))
  })
}

async function fileOf(db: Db, scope: Scope, number: string): Promise<EquipmentFile> {
  const [file] = await loadEquipmentFiles(db, scope.tenant.tenant_id, { equipment_numbers: [number] })
  if (!file) refuse([`there is no ${records(scope).word.singular} "${number}" on record`])
  return file!
}

/**
 * An inspection. Refused, with nothing written, when it does not answer each
 * item of its kind once, leaves a deficiency without a description or a
 * decision on it, is made by a person not designated for it that day, leaves
 * out a deficiency being watched that it is to check again, corrects what is
 * not open, or lacks the load test its kind includes. Photos sent with it are
 * written with it, in the same transaction, or not at all.
 */
export async function recordInspection(db: Db, scope: Scope, d: Signed & InspectionDraft & { equipment_number: string; photos?: PhotoDraft[] }): Promise<string> {
  const cfg = records(scope)
  const file = await fileOf(db, scope, d.equipment_number)
  const problems = [...inspectionProblems(cfg, file, d, await loadDesignations(db, scope.tenant.tenant_id)), ...photoProblems(d.photos ?? [])]
  if (problems.length) refuse(problems)
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, async () => {
    const id = await insert(db, 'equipment_inspection', {
      ...owner(scope),
      equipment_id: file.id,
      kind: d.kind,
      inspected_on: d.inspected_on,
      inspected_by: d.inspected_by,
      inspector_title: d.inspector_title,
      site: d.site,
      items: JSON.stringify(d.items.map((a) => ({ item: a.item, result: a.result, note: a.note ?? null, disposition: a.disposition ?? null }))),
      monitored: JSON.stringify((d.monitored ?? []).map((m) => ({ inspection_id: m.inspection_id, item: m.item, note: m.note, disposition: m.disposition }))),
      corrects: JSON.stringify((d.corrects ?? []).map((c) => ({ inspection_id: c.inspection_id, item: c.item, note: c.note }))),
      load_test: d.load_test ? JSON.stringify(d.load_test) : null,
      summary: d.summary,
      attestation: d.attestation,
      recorded_by: d.recorded_by,
    })
    await insertPhotos(db, scope, file.id, { inspection_id: id }, d.photos ?? [], d.recorded_by)
    return id
  })
}

/**
 * Assembly work: for a crane, an erecting, a climb or a dismantling. Refused,
 * with nothing written, when the director is not certified for it on the first
 * and last day, a crew member was not instructed or is not certified for the
 * role, the procedures were neither reviewed nor used before, a check that
 * applies is not answered, an inspection required before the work is not on
 * record, or a hazard is open on equipment that is not being taken down.
 */
export async function recordAssembly(db: Db, scope: Scope, d: Signed & AssemblyDraft & { equipment_number: string }): Promise<string> {
  const file = await fileOf(db, scope, d.equipment_number)
  const numbers = [...new Set([d.director_number, ...d.crew.map((m) => m.worker_number).filter((n): n is string => !!n)])]
  const people = await loadCertificationFiles(db, scope.tenant.tenant_id, { worker_numbers: numbers })
  const problems = assemblyProblems(scope.vertical, file, d, people)
  if (problems.length) refuse(problems)
  const director = people.find((p) => p.worker.number === d.director_number)!
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, async () =>
    insert(db, 'equipment_assembly', {
      ...owner(scope),
      equipment_id: file.id,
      work: d.work,
      site: d.site,
      started_on: d.started_on,
      completed_on: d.completed_on,
      director_worker_id: await workerId(db, scope.tenant.tenant_id, d.director_number),
      director_number: d.director_number,
      director_name: director.worker.name,
      procedures: d.procedures,
      procedures_reviewed: d.procedures_reviewed,
      used_before: d.used_before,
      configuration: d.configuration,
      crew: JSON.stringify(d.crew.map((m) => ({ name: m.name, worker_number: m.worker_number ?? null, role: m.role, briefed: m.briefed }))),
      checks: JSON.stringify(d.checks.map((c) => ({ check: c.check, result: c.result, note: c.note ?? null }))),
      summary: d.summary,
      attestation: d.attestation,
      recorded_by: d.recorded_by,
    }),
  )
}
