import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { type ActionItem, type ActionPhoto, type ActionSource, type ActionUpdate, PHOTO_UPDATES, type RaiseDraft, type UpdateDraft, type UpdateKind, UPDATE_TITLES, raiseProblems, updateProblems } from '../equipment/actions.ts'
import { type PhotoDraft, photoProblems } from '../equipment/field.ts'
import { itemLabel } from '../equipment/records.ts'
import type { Db } from './client.ts'
import { loadEquipmentFiles } from './equipment.ts'
import { asTenant, insert, loadDesignations, reading } from './held.ts'
import { insertActionPhotos } from './photos.ts'

/**
 * Corrective actions and their updates, as the database holds them
 * (migration 0012). An action names where it came from (an inspection's
 * deficiency, a tag, a briefing, a lift plan, or something seen on site), and
 * for all but the last the crane is the source's own. Anything wrong writes
 * nothing.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
const owner = (scope: Scope) => ({ tenant_id: scope.tenant.tenant_id, vertical_id: scope.vertical.identity.vertical_id })
const at = (column: string) => `to_json(${column}) #>> '{}' as ${column.split('.').pop()}`
const refuse = (problems: string[]): never => {
  throw new Error(`${problems.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join('; ')}. Nothing was recorded.`)
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function configured(scope: Scope) {
  const ca = scope.vertical.equipment_records?.corrective_actions
  if (!ca) refuse([`${scope.vertical.identity.industry_name} keeps no corrective actions`])
  return ca!
}

/** The names an action may be owned by: everyone on the roster, every account holder, and every person the company has designated. */
export async function ownerNames(db: Db, tenantId: string): Promise<string[]> {
  const rows = await reading(db, { tenant_id: tenantId }, () =>
    db.query<{ name: string }>(
      `select w.display_name as name from worker w left join certification_holder h on h.tenant_id = w.tenant_id and h.worker_id = w.id
       where w.tenant_id = $1 and coalesce(h.active, true)
       union select display_name from app_account where tenant_id = $1 and active
       union select d.person_name from designation d where d.tenant_id = $1 and not exists (select 1 from designation_end e where e.designation_id = d.id) order by 1`,
      [tenantId],
    ),
  )
  return rows.map((r) => r.name)
}

/** The crane a source belongs to, and the source in words; null where there is no such source. */
async function sourceOf(db: Db, scope: Scope, kind: ActionSource, id: string): Promise<{ equipment_number: string; note: string } | null> {
  const tenantId = scope.tenant.tenant_id
  const one = (sql: string, params: unknown[]) => reading(db, { tenant_id: tenantId }, () => db.query<Record<string, unknown>>(sql, params)).then((r) => r[0])
  if (kind === 'deficiency') {
    const [inspection, item] = id.split(':')
    if (!inspection || !item || !UUID.test(inspection)) return null
    const r = await one(
      `select e.equipment_number, i.kind, i.inspected_on::text as on, exists (select 1 from jsonb_array_elements(i.items) x where x->>'item' = $3 and x->>'result' = 'deficiency') as found
       from equipment_inspection i join equipment e on e.tenant_id = i.tenant_id and e.id = i.equipment_id where i.tenant_id = $1 and i.id::text = $2`,
      [tenantId, inspection, item],
    )
    if (!r || !r.found) return null
    return { equipment_number: r.equipment_number as string, note: `${itemLabel(scope.vertical.equipment_records!, r.kind as string, item)}, found ${r.on as string}` }
  }
  if (!UUID.test(id)) return null
  if (kind === 'tag') {
    const r = await one(`select e.equipment_number, t.reason from crane_tag t join equipment e on e.tenant_id = t.tenant_id and e.id = t.equipment_id where t.tenant_id = $1 and t.id::text = $2`, [tenantId, id])
    return r ? { equipment_number: r.equipment_number as string, note: `Tag: ${r.reason as string}` } : null
  }
  if (kind === 'lift_plan') {
    const r = await one(`select e.equipment_number, p.description, p.lift_date::text as on from lift_plan p join equipment e on e.tenant_id = p.tenant_id and e.id = p.equipment_id where p.tenant_id = $1 and p.id::text = $2`, [tenantId, id])
    return r ? { equipment_number: r.equipment_number as string, note: `Lift plan: ${r.description as string} (${r.on as string})` } : null
  }
  if (kind === 'briefing') {
    const r = await one(`select e.equipment_number, b.briefing_date::text as on, b.led_by from lift_briefing b join equipment e on e.tenant_id = b.tenant_id and e.id = b.equipment_id where b.tenant_id = $1 and b.id::text = $2`, [tenantId, id])
    return r ? { equipment_number: r.equipment_number as string, note: `Lift briefing on ${r.on as string}, led by ${r.led_by as string}` } : null
  }
  return null
}

export async function raiseAction(db: Db, scope: Scope, d: RaiseDraft & { today: string; recorded_by: string; now?: Date; photos?: PhotoDraft[] }): Promise<string> {
  configured(scope)
  const tenantId = scope.tenant.tenant_id
  const word = scope.vertical.equipment_records!.word.singular
  const kind = d.source_kind as ActionSource
  const source = d.source_kind !== 'observation' && d.source_id ? await sourceOf(db, scope, kind, d.source_id) : null
  const number = source?.equipment_number ?? (d.equipment_number?.trim() || undefined)
  const [file] = number ? await loadEquipmentFiles(db, tenantId, { equipment_numbers: [number] }) : []
  const problems = raiseProblems(
    { ...d, equipment_number: number },
    {
      today: d.today,
      crane_known: number ? !!file : null,
      source_known: d.source_kind === 'observation' || !d.source_id ? null : !!source,
      people: await ownerNames(db, tenantId),
      word,
    },
  )
  if (source && d.equipment_number?.trim() && d.equipment_number.trim() !== source.equipment_number) problems.push(`that ${d.source_kind.replaceAll('_', ' ')} is on ${source.equipment_number}, not ${d.equipment_number.trim()}`)
  problems.push(...photoProblems(d.photos ?? []))
  if (problems.length) refuse(problems)
  return asTenant(db, { tenant_id: tenantId }, async () => {
    const id = await insert(db, 'action_item', {
      ...owner(scope),
      raised_on: d.raised_on,
      raised_by: d.raised_by.trim(),
      raised_at: d.now?.toISOString(),
      equipment_id: file?.id,
      source_kind: d.source_kind,
      source_id: d.source_kind === 'observation' ? undefined : d.source_id,
      source_note: source?.note,
      finding: d.finding.trim(),
      action: d.action?.trim() || undefined,
      owner: d.owner?.trim() || undefined,
      due_on: d.owner?.trim() ? d.due_on : undefined,
      recorded_by: d.recorded_by,
    })
    await insertActionPhotos(db, scope, id, null, d.photos ?? [], d.recorded_by)
    return id
  })
}

export async function updateAction(
  db: Db,
  scope: Scope,
  u: UpdateDraft & { action_id: string; by_title?: string; today: string; recorded_by: string; now?: Date; photos?: PhotoDraft[] },
): Promise<string> {
  const cfg = configured(scope)
  const tenantId = scope.tenant.tenant_id
  const item = UUID.test(u.action_id) ? (await loadActions(db, scope, { id: u.action_id }))[0] : undefined
  const problems = updateProblems(cfg, item, u, { today: u.today, people: await ownerNames(db, tenantId), designations: await loadDesignations(db, tenantId) })
  const photos = u.photos ?? []
  if (photos.length && !PHOTO_UPDATES.includes(u.kind as UpdateKind)) {
    problems.push(`photos are kept with the work (${PHOTO_UPDATES.map((k) => UPDATE_TITLES[k].toLowerCase().replace(/:.*/, '')).join(', ')}), not with ${(UPDATE_TITLES[u.kind as UpdateKind] ?? u.kind).toLowerCase()}`)
  }
  problems.push(...photoProblems(photos))
  if (problems.length) refuse(problems)
  const kind = u.kind as UpdateKind
  return asTenant(db, { tenant_id: tenantId }, async () => {
    const id = await insert(db, 'action_update', {
      ...owner(scope),
      action_id: item!.id,
      kind,
      note: u.note?.trim() || undefined,
      owner: kind === 'assigned' ? u.owner?.trim() : undefined,
      due_on: kind === 'assigned' || kind === 'due_changed' ? u.due_on : undefined,
      action: kind === 'assigned' ? u.action?.trim() : undefined,
      by_name: u.by_name.trim(),
      by_title: u.by_title?.trim() || undefined,
      at: u.now?.toISOString(),
      recorded_by: u.recorded_by,
    })
    await insertActionPhotos(db, scope, item!.id, id, photos, u.recorded_by)
    return id
  })
}

/** Every corrective action (or the one numbered `id`), each with its updates. */
export async function loadActions(db: Db, scope: Scope, o: { id?: string } = {}): Promise<ActionItem[]> {
  const tenantId = scope.tenant.tenant_id
  return reading(db, { tenant_id: tenantId }, async () => {
    const items = await db.query<Record<string, unknown>>(
      `select a.id::text as id, a.raised_on::text as raised_on, a.raised_by, ${at('a.raised_at')}, e.equipment_number, a.source_kind, a.source_id, a.source_note,
              a.finding, a.action, a.owner, a.due_on::text as due_on, a.recorded_by
       from action_item a left join equipment e on e.tenant_id = a.tenant_id and e.id = a.equipment_id
       where a.tenant_id = $1 and ($2::text is null or a.id::text = $2) order by a.raised_at, a.recorded_at, a.id`,
      [tenantId, o.id ?? null],
    )
    if (!items.length) return []
    const updates = await db.query<Record<string, unknown>>(
      `select u.id::text as id, u.action_id::text as action_id, u.kind, u.note, u.owner, u.due_on::text as due_on, u.action, u.by_name, u.by_title, ${at('u.at')}, u.recorded_by
       from action_update u where u.tenant_id = $1 and u.action_id::text = any($2::text[]) order by u.at, u.recorded_at, u.id`,
      [tenantId, items.map((i) => i.id as string)],
    )
    const photos = await db.query<ActionPhoto & { action_id: string }>(
      `select p.id::text as id, p.action_id::text as action_id, p.update_id::text as update_id, p.position, p.content_type, p.byte_size, p.sha256, p.caption, ${at('p.recorded_at')}, p.recorded_by
       from action_photo p where p.tenant_id = $1 and p.action_id::text = any($2::text[]) order by p.recorded_at, p.position, p.id`,
      [tenantId, items.map((i) => i.id as string)],
    )
    return items.map(
      (a): ActionItem => ({
        id: a.id as string,
        raised_on: a.raised_on as string,
        raised_by: a.raised_by as string,
        raised_at: a.raised_at as string,
        equipment_number: (a.equipment_number as string | null) ?? null,
        source_kind: a.source_kind as ActionSource,
        source_id: (a.source_id as string | null) ?? null,
        source_note: (a.source_note as string | null) ?? null,
        finding: a.finding as string,
        action: (a.action as string | null) ?? null,
        owner: (a.owner as string | null) ?? null,
        due_on: (a.due_on as string | null) ?? null,
        recorded_by: a.recorded_by as string,
        updates: updates
          .filter((u) => u.action_id === a.id)
          .map(
            (u): ActionUpdate => ({
              id: u.id as string,
              action_id: u.action_id as string,
              kind: u.kind as UpdateKind,
              note: (u.note as string | null) ?? null,
              owner: (u.owner as string | null) ?? null,
              due_on: (u.due_on as string | null) ?? null,
              action: (u.action as string | null) ?? null,
              by_name: u.by_name as string,
              by_title: (u.by_title as string | null) ?? null,
              at: u.at as string,
              recorded_by: u.recorded_by as string,
            }),
          ),
        photos: photos.filter((ph) => ph.action_id === a.id).map(({ action_id: _, ...ph }) => ph),
      }),
    )
  })
}

/** One action photo, if it is the company's. */
export async function loadActionPhoto(db: Db, tenantId: string, id: string): Promise<{ content_type: string; content: Uint8Array; sha256: string } | null> {
  if (!UUID.test(id)) return null
  const [row] = await reading(db, { tenant_id: tenantId }, () =>
    db.query<{ content_type: string; content: Uint8Array; sha256: string }>('select content_type, content, sha256 from action_photo where tenant_id = $1 and id = $2::uuid', [tenantId, id]),
  )
  return row ?? null
}
