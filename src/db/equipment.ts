import type { EquipmentFile } from '../compliance/records.ts'
import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { type PhotoDraft, photoProblems } from '../equipment/field.ts'
import type { DeviceFitment } from '../equipment/mobile.ts'
import { type AssemblyDraft, type InspectionDraft, assemblyProblems, inspectionProblems } from '../equipment/records.ts'
import type { Db } from './client.ts'
import { asTenant, insert, loadCertificationFiles, loadDesignations, reading, workerId } from './held.ts'
import { type EntryReceipt, keepReceipt } from './entries.ts'
import { insertPhotos } from './photos.ts'
import { briefingRecordsIn } from './briefings.ts'
import { liftRecordsIn } from './lifts.ts'

type EquipmentAction = NonNullable<EquipmentFile['actions']>[number]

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
export const fitmentRow = (x: Record<string, unknown>, equipment_number: string): DeviceFitment => ({
  id: x.id as string,
  equipment_number,
  surveyed_on: x.surveyed_on as string,
  surveyed_by: x.surveyed_by as string,
  made: (x.made as string | null) ?? null,
  answers: x.answers as { id: string; yes: boolean }[],
  devices: x.devices as { id: string; fitted: boolean }[],
  note: (x.note as string | null) ?? null,
  recorded_at: x.recorded_at as string,
  recorded_by: x.recorded_by as string,
})

/** The columns of a survey, as the rules read them. */
export const FITMENT_COLUMNS = `f.id::text as id, f.surveyed_on::text as surveyed_on, f.surveyed_by, f.made, f.answers, f.devices, f.note, ${at('f.recorded_at')}, f.recorded_by`

/**
 * The equipment files of the company, or of the cranes numbered. With `lifts`,
 * each also carries its load charts, lift plans and lift briefings, read in
 * the same snapshot: the printed crane record asks for them, the screens do not.
 */
export async function loadEquipmentFiles(db: Db, tenantId: string, which: { equipment_numbers?: string[]; lifts?: boolean } = {}): Promise<EquipmentFile[]> {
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
    const setups = await db.query<Record<string, unknown> & { equipment_id: string }>(
      `select s.id::text as id, s.equipment_id::text as equipment_id, s.site, ${at('s.set_up_at')}, s.set_up_by, s.support, s.mats, s.checks, s.note, s.recorded_by, ${at('s.recorded_at')},
              x.id::text as end_id, ${at('x.ended_at')}, x.ended_by, x.note as end_note, x.recorded_by as end_by, g.counterweight_lb, g.mat_length_ft::float8 as mat_length_ft, g.mat_width_ft::float8 as mat_width_ft, g.id::text as figures_id
       from crane_setup s left join crane_setup_end x on x.tenant_id = s.tenant_id and x.setup_id = s.id
       left join crane_setup_figures g on g.tenant_id = s.tenant_id and g.setup_id = s.id
       where s.tenant_id = $1 and s.equipment_id = any($2::uuid[]) order by s.set_up_at, s.recorded_at, s.id`,
      [tenantId, ids],
    )
    const faults = await db.query<Record<string, unknown> & { equipment_id: string }>(
      `select id::text as id, equipment_id::text as equipment_id, device, ${at('found_at')}, what, measures, reported_by, recorded_by, ${at('recorded_at')}
       from device_fault where tenant_id = $1 and equipment_id = any($2::uuid[]) order by found_at, recorded_at, id`,
      [tenantId, ids],
    )
    const fitments = await db.query<Record<string, unknown> & { equipment_id: string }>(
      `select ${FITMENT_COLUMNS}, f.equipment_id::text as equipment_id from device_fitment f
       where f.tenant_id = $1 and f.equipment_id = any($2::uuid[]) order by f.surveyed_on, f.recorded_at, f.id`,
      [tenantId, ids],
    )
    const steps = faults.length
      ? await db.query<Record<string, unknown>>(
          `select id::text as id, fault_id::text as fault_id, kind, happened_on::text as happened_on, note, by_name, by_title, recorded_by, ${at('recorded_at')}
           from device_fault_update where tenant_id = $1 and fault_id::text = any($2::text[]) order by happened_on, recorded_at, id`,
          [tenantId, faults.map((f) => f.id as string)],
        )
      : []
    const tags = await db.query<Record<string, unknown>>(
      `select t.id::text as id, t.equipment_id::text as equipment_id, ${at('t.tagged_at')}, t.reason, t.tag_location, t.tagged_by, ${at('t.recorded_at')}, t.recorded_by,
              c.id::text as c_id, to_json(c.cleared_at) #>> '{}' as c_at, c.what_was_done, c.cleared_by, c.cleared_by_title, c.recorded_by as c_by
       from crane_tag t left join crane_tag_clearance c on c.tenant_id = t.tenant_id and c.tag_id = t.id
       where t.tenant_id = $1 and t.equipment_id = any($2::uuid[]) order by t.tagged_at, t.id`,
      [tenantId, ids],
    )
    const limits = await db.query<Record<string, unknown>>(
      `select id::text as id, equipment_id::text as equipment_id, max_mph::float8 as max_mph, source, ${at('recorded_at')}, recorded_by
       from crane_wind_limit where tenant_id = $1 and equipment_id = any($2::uuid[]) order by recorded_at, id`,
      [tenantId, ids],
    )
    const readings = await db.query<Record<string, unknown>>(
      `select id::text as id, equipment_id::text as equipment_id, ${at('read_at')}, speed_mph::float8 as speed_mph, gust_mph::float8 as gust_mph, source, note, ${at('recorded_at')}, recorded_by
       from wind_reading where tenant_id = $1 and equipment_id = any($2::uuid[]) order by read_at, recorded_at, id`,
      [tenantId, ids],
    )
    const photos = await db.query<Record<string, unknown>>(
      `select id::text as id, equipment_id::text as equipment_id, inspection_id::text as inspection_id, tag_id::text as tag_id, position, content_type, byte_size, sha256, caption, ${at('recorded_at')}, recorded_by
       from record_photo where tenant_id = $1 and equipment_id = any($2::uuid[]) order by recorded_at, inspection_id, tag_id, position`,
      [tenantId, ids],
    )
    const actions = await db.query<Record<string, unknown>>(
      `select id::text as id, equipment_id::text as equipment_id, raised_on::text as raised_on, raised_by, ${at('raised_at')}, source_kind, source_id, source_note,
              finding, action, owner, due_on::text as due_on, recorded_by
       from action_item where tenant_id = $1 and equipment_id = any($2::uuid[]) order by raised_at, recorded_at, id`,
      [tenantId, ids],
    )
    const actionIds = actions.map((x) => x.id as string)
    const actionUpdates = actionIds.length
      ? await db.query<Record<string, unknown>>(
          `select id::text as id, action_id::text as action_id, kind, note, owner, due_on::text as due_on, action, by_name, by_title, ${at('at')}, recorded_by
           from action_update where tenant_id = $1 and action_id::text = any($2::text[]) order by at, recorded_at, id`,
          [tenantId, actionIds],
        )
      : []
    const actionPhotos = actionIds.length
      ? await db.query<Record<string, unknown>>(
          `select id::text as id, action_id::text as action_id, update_id::text as update_id, position, content_type, byte_size, sha256, caption, ${at('recorded_at')}, recorded_by
           from action_photo where tenant_id = $1 and action_id::text = any($2::text[]) order by recorded_at, position, id`,
          [tenantId, actionIds],
        )
      : []
    const lifts = which.lifts ? await liftRecordsIn(db, tenantId) : null
    const briefings = which.lifts ? await briefingRecordsIn(db, tenantId) : null
    const orNull = (v: unknown) => (v as string | null) ?? null
    const liftsOf = (number: string): Pick<EquipmentFile, 'load_charts' | 'lift_plans' | 'lift_briefings'> =>
      lifts && briefings
        ? {
            load_charts: lifts.charts.filter((c) => c.equipment_number === number).map(({ equipment_number: _, ...c }) => c),
            lift_plans: lifts.plans
              .filter((x) => x.equipment_number === number)
              .map(({ equipment_number: _, inputs, results, ...x }) => ({ ...x, inputs: inputs as unknown as Record<string, unknown>, results: results as unknown as Record<string, unknown> })),
            lift_briefings: briefings.briefings
              .filter((b) => b.equipment_number === number)
              .map(({ equipment_number: _, sign_ins, refusals, ...b }) => ({
                ...b,
                sign_ins: sign_ins.map(({ briefing_id: _b, statement: _s, ...x }) => x),
                refusals: refusals.map(({ briefing_id: _b, ...x }) => x),
              })),
          }
        : {}
    return equipment.map((e) => ({
      ...liftsOf(e.equipment_number as string),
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
      setups: setups
        .filter((x) => x.equipment_id === e.id)
        .map((x) => ({
          id: x.id as string,
          site: x.site as string,
          set_up_at: x.set_up_at as string,
          set_up_by: x.set_up_by as string,
          support: x.support as string,
          mats: (x.mats as string | null) ?? null,
          checks: (x.checks as { id: string; met: boolean; note: string | null }[]).map((c) => ({ id: c.id, met: c.met, note: c.note ?? null })),
          note: (x.note as string | null) ?? null,
          ended: x.end_id ? { id: x.end_id as string, ended_at: x.ended_at as string, ended_by: x.ended_by as string, note: (x.end_note as string | null) ?? null, recorded_by: x.end_by as string } : null,
          figures: x.figures_id ? { counterweight_lb: (x.counterweight_lb as number | null) ?? null, mat_length_ft: (x.mat_length_ft as number | null) ?? null, mat_width_ft: (x.mat_width_ft as number | null) ?? null } : null,
          recorded_at: x.recorded_at as string,
          recorded_by: x.recorded_by as string,
        })),
      device_faults: faults
        .filter((f) => f.equipment_id === e.id)
        .map((f) => ({
          id: f.id as string,
          device: f.device as string,
          found_at: f.found_at as string,
          what: f.what as string,
          measures: (f.measures as string | null) ?? null,
          reported_by: f.reported_by as string,
          updates: steps
            .filter((u) => u.fault_id === f.id)
            .map((u) => ({
              id: u.id as string,
              kind: u.kind as 'parts_ordered' | 'parts_received' | 'repaired',
              happened_on: u.happened_on as string,
              note: u.note as string,
              by_name: u.by_name as string,
              by_title: (u.by_title as string | null) ?? null,
              recorded_at: u.recorded_at as string,
              recorded_by: u.recorded_by as string,
            })),
          recorded_at: f.recorded_at as string,
          recorded_by: f.recorded_by as string,
        })),
      device_fitments: fitments
        .filter((x) => x.equipment_id === e.id)
        .map((x) => {
          const { equipment_number: _, ...rest } = fitmentRow(x, '')
          return rest
        }),
      tags: tags
        .filter((t) => t.equipment_id === e.id)
        .map((t) => ({
          id: t.id as string,
          tagged_at: t.tagged_at as string,
          reason: t.reason as string,
          tag_location: orNull(t.tag_location),
          tagged_by: t.tagged_by as string,
          cleared: t.c_id
            ? { id: t.c_id as string, cleared_at: t.c_at as string, what_was_done: t.what_was_done as string, cleared_by: t.cleared_by as string, cleared_by_title: orNull(t.cleared_by_title), recorded_by: t.c_by as string }
            : null,
          recorded_at: t.recorded_at as string,
          recorded_by: t.recorded_by as string,
        })),
      wind_limits: limits
        .filter((l) => l.equipment_id === e.id)
        .map((l) => ({ id: l.id as string, max_mph: Number(l.max_mph), source: l.source as string, recorded_at: l.recorded_at as string, recorded_by: l.recorded_by as string })),
      wind_readings: readings
        .filter((r) => r.equipment_id === e.id)
        .map((r) => ({
          id: r.id as string,
          read_at: r.read_at as string,
          speed_mph: Number(r.speed_mph),
          gust_mph: r.gust_mph === null ? null : Number(r.gust_mph),
          source: r.source as 'crane_anemometer' | 'handheld' | 'forecast',
          note: orNull(r.note),
          recorded_at: r.recorded_at as string,
          recorded_by: r.recorded_by as string,
        })),
      photos: photos
        .filter((x) => x.equipment_id === e.id)
        .map((x) => ({
          id: x.id as string,
          inspection_id: orNull(x.inspection_id),
          tag_id: orNull(x.tag_id),
          position: Number(x.position),
          content_type: x.content_type as string,
          byte_size: Number(x.byte_size),
          sha256: x.sha256 as string,
          caption: orNull(x.caption),
          recorded_at: x.recorded_at as string,
          recorded_by: x.recorded_by as string,
        })),
      actions: actions
        .filter((a) => a.equipment_id === e.id)
        .map((a) => ({
          id: a.id as string,
          raised_on: a.raised_on as string,
          raised_by: a.raised_by as string,
          raised_at: a.raised_at as string,
          source_kind: a.source_kind as EquipmentAction['source_kind'],
          source_id: orNull(a.source_id),
          source_note: orNull(a.source_note),
          finding: a.finding as string,
          action: orNull(a.action),
          owner: orNull(a.owner),
          due_on: orNull(a.due_on),
          recorded_by: a.recorded_by as string,
          updates: actionUpdates
            .filter((u) => u.action_id === a.id)
            .map((u) => ({
              id: u.id as string,
              kind: u.kind as EquipmentAction['updates'][number]['kind'],
              note: orNull(u.note),
              owner: orNull(u.owner),
              due_on: orNull(u.due_on),
              action: orNull(u.action),
              by_name: u.by_name as string,
              by_title: orNull(u.by_title),
              at: u.at as string,
              recorded_by: u.recorded_by as string,
            })),
          photos: actionPhotos
            .filter((x) => x.action_id === a.id)
            .map((x) => ({
              id: x.id as string,
              update_id: orNull(x.update_id),
              position: Number(x.position),
              content_type: x.content_type as string,
              byte_size: Number(x.byte_size),
              sha256: x.sha256 as string,
              caption: orNull(x.caption),
              recorded_at: x.recorded_at as string,
              recorded_by: x.recorded_by as string,
            })),
        })),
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
export async function recordInspection(db: Db, scope: Scope, d: Signed & InspectionDraft & { equipment_number: string; photos?: PhotoDraft[]; entry?: EntryReceipt }): Promise<string> {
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
    if (d.entry) await keepReceipt(db, scope, 'equipment_inspection', id, d.entry)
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
