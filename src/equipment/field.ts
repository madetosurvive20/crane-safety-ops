import type { Designation, EquipmentFile } from '../compliance/records.ts'
import { inForce } from '../compliance/records.ts'
import type { EquipmentRecords } from '../config/schema.ts'
import { dateIn, printTime } from '../export/dates.ts'
import type { EquipmentStanding } from './records.ts'

/**
 * What is recorded in the field, and what the records say about it:
 *
 *   - a tag: anyone who sees a reason to stop a crane tags it out of service.
 *     While a tag is on, the crane is not to be used, whoever is assigned to
 *     it. A tag comes off only when a person designated, that day, as one of
 *     the kinds the configuration names (`equipment_records.tags.cleared_by`)
 *     records what was done. The tag and its clearance both stay on record;
 *   - wind: each crane has a highest wind speed for working it, from its
 *     manufacturer, with where that figure comes from. A reading at or over
 *     the limit (the higher of the steady speed and the gust) stops the crane;
 *     one at or over the caution share of the limit is shown as a caution; a
 *     reading for a crane with no limit on record cannot be judged, and says
 *     so.
 *
 * Nothing here decides that a crane may work. It shows what the records say,
 * and which rule says it.
 */

export interface TagClearance {
  id: string
  cleared_at: string
  what_was_done: string
  cleared_by: string
  cleared_by_title: string | null
  recorded_by: string
}

export interface Tag {
  id: string
  equipment_number: string
  tagged_at: string
  reason: string
  tag_location: string | null
  tagged_by: string
  recorded_at: string
  recorded_by: string
  cleared: TagClearance | null
}

export interface WindLimit {
  id: string
  equipment_number: string
  max_mph: number
  source: string
  recorded_at: string
  recorded_by: string
}

export const WIND_SOURCES = ['crane_anemometer', 'handheld', 'forecast'] as const
export type WindSource = (typeof WIND_SOURCES)[number]
export const WIND_SOURCE_TITLES: Readonly<Record<WindSource, string>> = {
  crane_anemometer: "the crane's anemometer",
  handheld: 'a handheld anemometer',
  forecast: 'a forecast',
}

export interface WindReading {
  id: string
  equipment_number: string
  read_at: string
  speed_mph: number
  gust_mph: number | null
  source: WindSource
  note: string | null
  recorded_at: string
  recorded_by: string
}

/** The field records of one company, and the time zone its days are counted in. */
export interface FieldRecords {
  tags: Tag[]
  limits: WindLimit[]
  readings: WindReading[]
  time_zone: string
}

export const noFieldRecords = (time_zone = 'UTC'): FieldRecords => ({ tags: [], limits: [], readings: [], time_zone })

/** The field records kept in one equipment file, read as a company's field records. */
export function fieldOfFile(file: EquipmentFile, time_zone: string): FieldRecords {
  const number = file.equipment.number
  return {
    time_zone,
    tags: (file.tags ?? []).map((t) => ({ ...t, equipment_number: number, recorded_at: t.recorded_at ?? '', recorded_by: t.recorded_by ?? '' })),
    limits: (file.wind_limits ?? []).map((l) => ({ ...l, equipment_number: number, recorded_at: l.recorded_at ?? '', recorded_by: l.recorded_by ?? '' })),
    readings: (file.wind_readings ?? []).map((r) => ({ ...r, equipment_number: number, recorded_at: r.recorded_at ?? '', recorded_by: r.recorded_by ?? '' })),
  }
}

/** The tags on a crane at the end of `day`: put on that day or before, and not taken off by then. Oldest first. */
export function openTags(field: FieldRecords, equipmentNumber: string, day: string): Tag[] {
  return field.tags
    .filter((t) => t.equipment_number === equipmentNumber && dateIn(field.time_zone, t.tagged_at) <= day)
    .filter((t) => !t.cleared || dateIn(field.time_zone, t.cleared.cleared_at) > day)
    .sort((a, b) => (a.tagged_at < b.tagged_at ? -1 : a.tagged_at > b.tagged_at ? 1 : 0))
}

/** The limit in force at the end of `day`: the newest recorded by then. */
export function windLimitOn(field: FieldRecords, equipmentNumber: string, day: string): WindLimit | null {
  return (
    field.limits
      .filter((l) => l.equipment_number === equipmentNumber && dateIn(field.time_zone, l.recorded_at) <= day)
      .sort((a, b) => (a.recorded_at < b.recorded_at ? -1 : a.recorded_at > b.recorded_at ? 1 : 0))
      .pop() ?? null
  )
}

/** The higher of the steady speed and the gust. */
export const peakOf = (r: Pick<WindReading, 'speed_mph' | 'gust_mph'>): number => Math.max(r.speed_mph, r.gust_mph ?? 0)

export interface WindStanding {
  limit: WindLimit | null
  /** The latest reading on the day, or null when none was taken. */
  latest: WindReading | null
  /** stop: at or over the limit; caution: at or over the caution share of it, or no limit to judge by; null otherwise. */
  level: 'stop' | 'caution' | null
  text: string | null
}

const mph = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(1)} mph`

/** Where a crane stands on wind on `day`, from the latest reading taken that day. */
export function windStanding(cfg: EquipmentRecords, field: FieldRecords, equipmentNumber: string, day: string): WindStanding {
  const limit = windLimitOn(field, equipmentNumber, day)
  const latest =
    field.readings
      .filter((r) => r.equipment_number === equipmentNumber && dateIn(field.time_zone, r.read_at) === day)
      .sort((a, b) => (a.read_at < b.read_at ? -1 : a.read_at > b.read_at ? 1 : a.recorded_at < b.recorded_at ? -1 : 1))
      .pop() ?? null
  if (!latest) return { limit, latest, level: null, text: null }
  const peak = peakOf(latest)
  const speed = latest.gust_mph !== null && latest.gust_mph > latest.speed_mph ? `${mph(latest.speed_mph)} gusting ${mph(latest.gust_mph)}` : mph(latest.speed_mph)
  const what = `wind read ${printTime(latest.read_at, field.time_zone)} from ${WIND_SOURCE_TITLES[latest.source]}: ${speed}`
  const authority = cfg.wind?.authority ?? "the manufacturer's limit"
  if (!limit) return { limit, latest, level: 'caution', text: `${what}, and no wind limit is on record for this crane, so the reading cannot be judged against one (${authority}).` }
  if (peak >= limit.max_mph) return { limit, latest, level: 'stop', text: `${what}, at or over its limit of ${mph(limit.max_mph)} (${limit.source}). It is not to be used until a reading under the limit is on record (${authority}).` }
  const caution = cfg.wind?.caution_at ?? 0.8
  if (peak >= caution * limit.max_mph) return { limit, latest, level: 'caution', text: `${what}, ${Math.round((peak / limit.max_mph) * 100)}% of its limit of ${mph(limit.max_mph)} (${limit.source}); the company marks ${Math.round(caution * 100)}% and over as a caution.` }
  return { limit, latest, level: null, text: null }
}

/** What stops a tag coming off: an empty account of what was done, or a person not designated to take it off that day. */
export function clearanceProblems(cfg: EquipmentRecords, tag: Tag | undefined, c: { what_was_done: string; cleared_by: string; cleared_on: string }, designations: Designation[]): string[] {
  if (!tag) return ['there is no such tag']
  if (tag.cleared) return [`that tag was already taken off, by ${tag.cleared.cleared_by}`]
  const problems: string[] = []
  if (!c.what_was_done?.trim()) problems.push('taking a tag off says what was done about the reason it was put on')
  const by = cfg.tags?.cleared_by ?? []
  if (!by.length) problems.push('the configuration names nobody who may take a tag off (equipment_records.tags.cleared_by)')
  else if (!designations.some((d) => by.includes(d.kind) && d.person_name === c.cleared_by && inForce(d, c.cleared_on))) {
    problems.push(`a tag is taken off only by a person designated, on the day, as one of: ${by.map((k) => k.replaceAll('_', ' ')).join(' or ')}, and ${c.cleared_by} is not designated so on ${c.cleared_on} (${cfg.tags?.authority ?? 'the company procedure'})`)
  }
  return problems
}

/** Each kind of designation that may take a tag off, and whether `name` holds one on `day`. */
export function mayClearTags(cfg: EquipmentRecords, name: string, day: string, designations: Designation[]): boolean {
  const by = cfg.tags?.cleared_by ?? []
  return designations.some((d) => by.includes(d.kind) && d.person_name === name && inForce(d, day))
}

/**
 * The crane's standing with its field records added: each open tag, and wind
 * at or over the limit, is a reason it is not to be used; wind near the limit,
 * or a reading that cannot be judged, is a notice.
 */
export function withFieldRecords(cfg: EquipmentRecords, standing: EquipmentStanding, field: FieldRecords, equipmentNumber: string, day: string): { standing: EquipmentStanding; tags: Tag[]; wind: WindStanding } {
  const tags = openTags(field, equipmentNumber, day)
  const wind = windStanding(cfg, field, equipmentNumber, day)
  const blocks = [...standing.blocks]
  const notices = [...standing.notices]
  for (const t of tags) {
    blocks.push({
      kind: 'tagged',
      text: `Tagged out of service ${printTime(t.tagged_at, field.time_zone)} by ${t.tagged_by}: "${t.reason}"${t.tag_location ? ` (tag at ${t.tag_location})` : ''}. Only a person designated to take tags off may remove it (${cfg.tags?.authority ?? 'the company procedure'}).`,
    })
  }
  if (wind.level === 'stop') blocks.push({ kind: 'wind', text: `${capitalize(wind.text!)}` })
  else if (wind.level === 'caution') notices.push({ kind: 'wind', text: capitalize(wind.text!) })
  if (blocks.length === standing.blocks.length && notices.length === standing.notices.length) return { standing, tags, wind }
  return {
    standing: { ...standing, usable: blocks.length === 0, blocks, notices, reasons: blocks.map((b) => b.text), notes: notices.map((n) => n.text) },
    tags,
    wind,
  }
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

// ── photos ──────────────────────────────────────────────────────────────────

export const PHOTO_LIMITS = { count: 6, bytes: 8 * 1024 * 1024 } as const
export const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'] as const
export type PhotoType = (typeof PHOTO_TYPES)[number]

/** The type of an image from its first bytes, whatever name or type it was sent with; null when it is none of the four kept. */
export function photoType(bytes: Uint8Array): PhotoType | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to))
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b)) return 'image/png'
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp' && ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'].includes(ascii(8, 12))) return 'image/heic'
  return null
}

export interface PhotoDraft {
  bytes: Uint8Array
  caption?: string
  /** The file's name as sent, used only to say which photo a problem is about. */
  name?: string
}

/** What is wrong with the photos sent with a record: too many, too large, empty, or not a photo of a kind kept. */
export function photoProblems(photos: PhotoDraft[]): string[] {
  const problems: string[] = []
  if (photos.length > PHOTO_LIMITS.count) problems.push(`a record keeps at most ${PHOTO_LIMITS.count} photos, and ${photos.length} were sent`)
  photos.forEach((p, i) => {
    const which = p.name ? `photo ${i + 1} (${p.name})` : `photo ${i + 1}`
    if (!p.bytes.length) problems.push(`${which} is empty`)
    else if (p.bytes.length > PHOTO_LIMITS.bytes) problems.push(`${which} is ${(p.bytes.length / 1024 / 1024).toFixed(1)} MB, over the ${PHOTO_LIMITS.bytes / 1024 / 1024} MB a photo may be`)
    else if (!photoType(p.bytes)) problems.push(`${which} is not a JPEG, PNG, WebP or HEIC image`)
  })
  return problems
}
