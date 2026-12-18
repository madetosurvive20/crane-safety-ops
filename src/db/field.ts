import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { type FieldRecords, type PhotoDraft, type Tag, type WindReading, type WindSource, WIND_SOURCES, clearanceProblems, photoProblems } from '../equipment/field.ts'
import { dateIn, startOfDay } from '../export/dates.ts'
import type { Db } from './client.ts'
import { loadEquipmentFiles } from './equipment.ts'
import { asTenant, insert, loadDesignations, reading } from './held.ts'
import { type EntryReceipt, keepReceipt } from './entries.ts'
import { insertPhotos } from './photos.ts'

/**
 * Tags, wind and photos, as the database holds them (migration 0010). Each
 * record is written once and sealed. What a record must say is checked before
 * it is written; a refusal writes nothing.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
const owner = (scope: Scope) => ({ tenant_id: scope.tenant.tenant_id, vertical_id: scope.vertical.identity.vertical_id })
const at = (column: string) => `to_json(${column}) #>> '{}' as ${column.split('.').pop()}`
const zoneOf = (scope: Scope) => scope.tenant.time_zone ?? 'UTC'
const refuse = (problems: string[]): never => {
  throw new Error(`${problems.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join('; ')}. Nothing was recorded.`)
}

async function equipmentIdOf(db: Db, scope: Scope, number: string): Promise<string> {
  const [file] = await loadEquipmentFiles(db, scope.tenant.tenant_id, { equipment_numbers: [number] })
  if (!file) refuse([`there is no ${scope.vertical.equipment_records?.word.singular ?? 'equipment'} "${number}" on record`])
  return file!.id
}

export interface TagDraft {
  equipment_number: string
  reason: string
  tag_location?: string
  /** The person who put the tag on. */
  tagged_by: string
  /** When the tag went on, where it is written up afterwards; now when left out. */
  tagged_at?: Date
  now?: Date
  recorded_by: string
  photos?: PhotoDraft[]
  /** How it reached the app, when a phone sent it with a reference of its own. */
  entry?: EntryReceipt
}

/** Tags a crane out of service. Anyone may: it needs only a reason. */
export async function tagOut(db: Db, scope: Scope, d: TagDraft): Promise<string> {
  const problems: string[] = []
  if (!d.reason?.trim()) problems.push('a tag says why the crane is stopped')
  if (!d.tagged_by?.trim()) problems.push('a tag says who put it on')
  if (d.tagged_at && (Number.isNaN(d.tagged_at.getTime()) || d.tagged_at.getTime() > (d.now ?? new Date()).getTime() + 5 * 60_000)) problems.push('a tag is not put on in the future')
  problems.push(...photoProblems(d.photos ?? []))
  if (problems.length) refuse(problems)
  const equipmentId = await equipmentIdOf(db, scope, d.equipment_number)
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, async () => {
    const id = await insert(db, 'crane_tag', {
      ...owner(scope),
      equipment_id: equipmentId,
      tagged_at: (d.tagged_at ?? d.now)?.toISOString(),
      reason: d.reason.trim(),
      tag_location: d.tag_location?.trim() || undefined,
      tagged_by: d.tagged_by.trim(),
      recorded_by: d.recorded_by,
    })
    await insertPhotos(db, scope, equipmentId, { tag_id: id }, d.photos ?? [], d.recorded_by)
    if (d.entry) await keepReceipt(db, scope, 'crane_tag', id, d.entry)
    return id
  })
}

/**
 * Takes a tag off. Refused, with nothing written, when the tag is not on
 * record or is already off, when it does not say what was done, or when the
 * person taking it off is not designated, today, as one the configuration
 * names. The tag stays on record.
 */
export async function clearTag(db: Db, scope: Scope, c: { tag_id: string; what_was_done: string; cleared_by: string; cleared_by_title?: string; recorded_by: string; now?: Date }): Promise<string> {
  const cfg = scope.vertical.equipment_records
  if (!cfg) refuse([`${scope.vertical.identity.industry_name} keeps no equipment records`])
  const field = await loadFieldRecords(db, scope)
  const tag = field.tags.find((t) => t.id === c.tag_id)
  const today = dateIn(zoneOf(scope), c.now ?? new Date())
  const problems = clearanceProblems(cfg!, tag, { what_was_done: c.what_was_done, cleared_by: c.cleared_by, cleared_on: today }, await loadDesignations(db, scope.tenant.tenant_id))
  if (problems.length) refuse(problems)
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, () =>
    insert(db, 'crane_tag_clearance', {
      ...owner(scope),
      tag_id: c.tag_id,
      cleared_at: c.now?.toISOString(),
      what_was_done: c.what_was_done.trim(),
      cleared_by: c.cleared_by,
      cleared_by_title: c.cleared_by_title?.trim() || undefined,
      recorded_by: c.recorded_by,
    }),
  )
}

/** Records the manufacturer's highest wind speed for working a crane. A later limit replaces an earlier one, which stays on record. */
export async function setWindLimit(
  db: Db,
  scope: Scope,
  l: { equipment_number: string; max_mph: number; source: string; recorded_by: string; /** The app's clock: a limit is in force from when it is recorded. */ now?: Date },
): Promise<string> {
  const problems: string[] = []
  if (!Number.isFinite(l.max_mph) || l.max_mph <= 0 || l.max_mph >= 200) problems.push('a wind limit is a speed in miles per hour, more than 0 and under 200')
  if (!l.source?.trim()) problems.push("a wind limit says where it comes from (the manufacturer's manual or load chart, and the page)")
  if (problems.length) refuse(problems)
  const equipmentId = await equipmentIdOf(db, scope, l.equipment_number)
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, () =>
    insert(db, 'crane_wind_limit', { ...owner(scope), equipment_id: equipmentId, max_mph: Math.round(l.max_mph * 10) / 10, source: l.source.trim(), recorded_by: l.recorded_by, recorded_at: l.now?.toISOString() }),
  )
}

/** A wind reading at a crane. */
export async function logWind(
  db: Db,
  scope: Scope,
  w: { equipment_number: string; read_at?: Date; speed_mph: number; gust_mph?: number; source: WindSource; note?: string; recorded_by: string; now?: Date; entry?: EntryReceipt },
): Promise<string> {
  const problems: string[] = []
  if (!Number.isFinite(w.speed_mph) || w.speed_mph < 0 || w.speed_mph >= 250) problems.push('a wind speed is in miles per hour, 0 or more and under 250')
  if (w.gust_mph !== undefined && (!Number.isFinite(w.gust_mph) || w.gust_mph < w.speed_mph || w.gust_mph >= 250)) problems.push('a gust is at least the steady speed, and under 250 miles per hour')
  if (!(WIND_SOURCES as readonly string[]).includes(w.source)) problems.push(`a reading is from one of: ${WIND_SOURCES.join(', ')}`)
  const now = w.now ?? new Date()
  if (w.read_at && w.read_at.getTime() > now.getTime() + 5 * 60_000) problems.push('a reading is not taken in the future')
  if (problems.length) refuse(problems)
  const equipmentId = await equipmentIdOf(db, scope, w.equipment_number)
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, async () => {
    const id = await insert(db, 'wind_reading', {
      ...owner(scope),
      equipment_id: equipmentId,
      read_at: (w.read_at ?? now).toISOString(),
      speed_mph: Math.round(w.speed_mph * 10) / 10,
      gust_mph: w.gust_mph === undefined ? undefined : Math.round(w.gust_mph * 10) / 10,
      source: w.source,
      note: w.note?.trim() || undefined,
      recorded_by: w.recorded_by,
    })
    if (w.entry) await keepReceipt(db, scope, 'wind_reading', id, w.entry)
    return id
  })
}

/**
 * The company's tags (each with its clearance), wind limits, and the wind
 * readings taken from the start of `readings_from` on (in the company's time
 * zone), or all of them.
 */
export async function loadFieldRecords(db: Db, scope: Scope, o: { readings_from?: string } = {}): Promise<FieldRecords> {
  const tenantId = scope.tenant.tenant_id
  const time_zone = zoneOf(scope)
  return reading(db, { tenant_id: tenantId }, async () => {
    const tags = await db.query<Record<string, unknown>>(
      `select t.id::text as id, e.equipment_number, ${at('t.tagged_at')}, t.reason, t.tag_location, t.tagged_by, ${at('t.recorded_at')}, t.recorded_by,
              c.id::text as c_id, to_json(c.cleared_at) #>> '{}' as c_at, c.what_was_done, c.cleared_by, c.cleared_by_title, c.recorded_by as c_by
       from crane_tag t join equipment e on e.tenant_id = t.tenant_id and e.id = t.equipment_id
       left join crane_tag_clearance c on c.tenant_id = t.tenant_id and c.tag_id = t.id
       where t.tenant_id = $1 order by t.tagged_at, t.id`,
      [tenantId],
    )
    const limits = await db.query<Record<string, unknown>>(
      `select l.id::text as id, e.equipment_number, l.max_mph::float8 as max_mph, l.source, ${at('l.recorded_at')}, l.recorded_by
       from crane_wind_limit l join equipment e on e.tenant_id = l.tenant_id and e.id = l.equipment_id
       where l.tenant_id = $1 order by l.recorded_at, l.id`,
      [tenantId],
    )
    const readings = await db.query<Record<string, unknown>>(
      `select r.id::text as id, e.equipment_number, ${at('r.read_at')}, r.speed_mph::float8 as speed_mph, r.gust_mph::float8 as gust_mph, r.source, r.note, ${at('r.recorded_at')}, r.recorded_by
       from wind_reading r join equipment e on e.tenant_id = r.tenant_id and e.id = r.equipment_id
       where r.tenant_id = $1 and ($2::timestamptz is null or r.read_at >= $2::timestamptz) order by r.read_at, r.id`,
      [tenantId, o.readings_from ? startOfDay(time_zone, o.readings_from).toISOString() : null],
    )
    return {
      time_zone,
      tags: tags.map(
        (t): Tag => ({
          id: t.id as string,
          equipment_number: t.equipment_number as string,
          tagged_at: t.tagged_at as string,
          reason: t.reason as string,
          tag_location: (t.tag_location as string | null) ?? null,
          tagged_by: t.tagged_by as string,
          recorded_at: t.recorded_at as string,
          recorded_by: t.recorded_by as string,
          cleared: t.c_id
            ? { id: t.c_id as string, cleared_at: t.c_at as string, what_was_done: t.what_was_done as string, cleared_by: t.cleared_by as string, cleared_by_title: (t.cleared_by_title as string | null) ?? null, recorded_by: t.c_by as string }
            : null,
        }),
      ),
      limits: limits.map((l) => ({ id: l.id as string, equipment_number: l.equipment_number as string, max_mph: Number(l.max_mph), source: l.source as string, recorded_at: l.recorded_at as string, recorded_by: l.recorded_by as string })),
      readings: readings.map(
        (r): WindReading => ({
          id: r.id as string,
          equipment_number: r.equipment_number as string,
          read_at: r.read_at as string,
          speed_mph: Number(r.speed_mph),
          gust_mph: r.gust_mph === null ? null : Number(r.gust_mph),
          source: r.source as WindSource,
          note: (r.note as string | null) ?? null,
          recorded_at: r.recorded_at as string,
          recorded_by: r.recorded_by as string,
        }),
      ),
    }
  })
}

export interface PhotoInfo {
  id: string
  equipment_number: string
  inspection_id: string | null
  tag_id: string | null
  position: number
  content_type: string
  byte_size: number
  sha256: string
  caption: string | null
  recorded_at: string
  recorded_by: string
}

/** What is on record about the photos of a crane, without the photos themselves. */
export async function photosOf(db: Db, tenantId: string, equipmentNumber: string): Promise<PhotoInfo[]> {
  return reading(db, { tenant_id: tenantId }, () =>
    db.query<PhotoInfo>(
      `select p.id::text as id, e.equipment_number, p.inspection_id::text as inspection_id, p.tag_id::text as tag_id, p.position, p.content_type, p.byte_size, p.sha256, p.caption, ${at('p.recorded_at')}, p.recorded_by
       from record_photo p join equipment e on e.tenant_id = p.tenant_id and e.id = p.equipment_id
       where p.tenant_id = $1 and e.equipment_number = $2 order by p.recorded_at, p.inspection_id, p.tag_id, p.position`,
      [tenantId, equipmentNumber],
    ),
  )
}

/** One photo, if it is the company's. */
export async function loadPhoto(db: Db, tenantId: string, id: string): Promise<{ content_type: string; content: Uint8Array; sha256: string } | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null
  const [row] = await reading(db, { tenant_id: tenantId }, () =>
    db.query<{ content_type: string; content: Uint8Array; sha256: string }>('select content_type, content, sha256 from record_photo where tenant_id = $1 and id = $2::uuid', [tenantId, id]),
  )
  return row ?? null
}
