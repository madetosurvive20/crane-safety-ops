import type { VerticalConfig } from '../config/schema.ts'
import { type Designation, inForce } from '../compliance/records.ts'

/**
 * Designations: the people a company names to do what only a named person may
 * do (inspect a crane as a qualified person, take a tag off, approve a
 * critical lift plan, sign certificates). The rules everywhere else ask
 * "was this person designated so, on that day?"; this file decides what may
 * be written down about a designation in the first place.
 *
 *   - A designation is written once and sealed (migration 0015). It names the
 *     kind, the person, the day it takes effect, and the basis: what
 *     qualifies the person. A qualified or competent person is one who meets
 *     a definition in the rule; the basis is the company's record of why it
 *     decided this person does.
 *   - The same person is not designated the same kind twice at once.
 *   - A designation ends by a record of its own: the day and the reason. The
 *     day is today or later. Records made under the designation up to the
 *     day the end is written stand as they were made; an end written back to
 *     an earlier day would make them look unauthorized after the fact.
 *   - A designation may take effect on an earlier day than the day it is
 *     written (a designation made on paper before the company used this). The
 *     record keeps both days, and the screen shows the gap.
 *
 * What a kind of designation lets a person do is not written here: it is read
 * from the same configuration the rules are read from, so the screen cannot
 * say one thing while the rules do another.
 */

export interface DesignationEnd {
  ended_on: string
  reason: string
  recorded_at: string
  recorded_by: string
}

/** A designation as the screen shows it: with its basis, who wrote it, when, and its end. */
export interface DesignationRecord extends Designation {
  note: string | null
  recorded_at: string
  recorded_by: string | null
  end: DesignationEnd | null
  /** The papers kept behind it: a certificate, a card, a letter (migration 0016). */
  evidence?: EvidenceOnFile[]
}

/** A paper kept behind a designation, without its bytes. */
export interface EvidenceOnFile {
  id: string
  designation_id: string
  content_type: EvidenceType
  byte_size: number
  sha256: string
  file_name: string | null
  caption: string | null
  recorded_at: string
  recorded_by: string
}

export const EVIDENCE_LIMITS = { count: 6, bytes: 8 * 1024 * 1024 } as const
export type EvidenceType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic' | 'application/pdf'

/** What a file is, by its first bytes rather than by its name or what the browser says: a photo or scan, or a PDF. */
export function evidenceType(bytes: Uint8Array): EvidenceType | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to))
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b)) return 'image/png'
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp' && ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'].includes(ascii(8, 12))) return 'image/heic'
  if (bytes.length >= 5 && ascii(0, 5) === '%PDF-') return 'application/pdf'
  return null
}

export interface EvidenceDraft {
  bytes: Uint8Array
  /** The file's name as sent. */
  name?: string
}

/** What is wrong with the papers sent: too many, too large, empty, or not a photo, scan or PDF. */
export function evidenceProblems(files: EvidenceDraft[]): string[] {
  const problems: string[] = []
  if (files.length > EVIDENCE_LIMITS.count) problems.push(`at most ${EVIDENCE_LIMITS.count} files are kept at a time, and ${files.length} were sent`)
  files.forEach((p, i) => {
    const which = p.name ? `file ${i + 1} (${p.name})` : `file ${i + 1}`
    if (!p.bytes.length) problems.push(`${which} is empty`)
    else if (p.bytes.length > EVIDENCE_LIMITS.bytes) problems.push(`${which} is ${(p.bytes.length / 1024 / 1024).toFixed(1)} MB, over the ${EVIDENCE_LIMITS.bytes / 1024 / 1024} MB a file may be`)
    else if (!evidenceType(p.bytes)) problems.push(`${which} is not a PDF or a JPEG, PNG, WebP or HEIC image`)
  })
  return problems
}

export interface DesignationDraft {
  kind: string
  person_name: string
  title?: string | null
  designated_on: string
  basis: string
}

export interface EndDraft {
  ended_on: string
  reason: string
}

export interface Permit {
  what: string
  authority?: string
}

const DAY = /^\d{4}-\d{2}-\d{2}$/
const isDay = (s: string) => DAY.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s)
const same = (a: string, b: string) => a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase()

export const designationKinds = (v: VerticalConfig): string[] => v.certification_file?.designation_kinds ?? []

export function guideOf(v: VerticalConfig, kind: string): { title: string; who: string | null; authority: string | null } {
  const g = v.certification_file?.designation_guide.find((x) => x.kind === kind)
  if (g) return { title: g.title, who: g.who, authority: g.authority ?? null }
  const words = kind.replaceAll('_', ' ')
  return { title: words.charAt(0).toUpperCase() + words.slice(1), who: null, authority: null }
}

export const kindTitle = (v: VerticalConfig, kind: string): string => guideOf(v, kind).title

/** Something only a designated person may do, the rule behind it, and the kinds of designation any one of which will do. */
export interface Need extends Permit {
  kinds: string[]
}

/** Everything the configuration says only a designated person may do. */
export function needs(v: VerticalConfig): Need[] {
  const out: Need[] = []
  const kinds = designationKinds(v)
  for (const p of v.certification_programs) {
    out.push({ what: `Sign certificates: ${p.title}`, kinds: p.signers })
    for (const r of p.requirements) if (r.conducted_by_designation) out.push({ what: `Give the training or evaluation a ${p.title} certification needs (${r.label})`, authority: r.authority, kinds: [r.conducted_by_designation] })
  }
  if (v.certification_file?.returned_to_service_by) out.push({ what: 'Return a person to service after a stop', kinds: v.certification_file.returned_to_service_by })
  // Two kinds the code itself asks for, where the company makes them.
  if (kinds.includes('records_representative')) out.push({ what: 'Certify that a printed certification file is a true and accurate copy of the records', kinds: ['records_representative'] })
  if (kinds.includes('medical_custodian')) out.push({ what: 'See and record vision and hearing results, which are medical records', authority: '29 CFR 1630.14(c)(1)', kinds: ['medical_custodian'] })
  const eq = v.equipment_records
  if (eq) {
    for (const k of eq.inspections) out.push({ what: `Make the ${k.title.toLowerCase()}`, authority: k.authority, kinds: k.by })
    if (eq.tags) out.push({ what: 'Take a tag off a crane, once the problem is fixed', authority: eq.tags.authority, kinds: eq.tags.cleared_by })
    if (eq.lift_planning) {
      out.push({ what: 'Check an entered load chart against the manufacturer\u2019s', authority: eq.lift_planning.authority, kinds: eq.lift_planning.chart_checked_by })
      out.push({ what: 'Approve critical lift plans', authority: eq.lift_planning.critical.authority, kinds: eq.lift_planning.critical.approved_by })
    }
    // Anyone assigned to the crane that day may lead its briefing too, so a briefing is never blocked for want of a designation.
    if (eq.lift_briefing) out.push({ what: 'Lead a lift briefing at any crane', authority: eq.lift_briefing.authority, kinds: eq.lift_briefing.led_by })
    if (eq.corrective_actions) out.push({ what: 'Verify, or cancel, a corrective action', authority: eq.corrective_actions.authority, kinds: eq.corrective_actions.verified_by })
    if (eq.devices) out.push({ what: 'Record parts ordered and received, and the repair, of a safety device or operational aid', authority: eq.devices.authority, kinds: eq.devices.repaired_by })
  }
  return out
}

/**
 * What holding a kind of designation lets a person do, read from the
 * configuration the rules use. A kind that permits nothing here is still a
 * record the company keeps; the screen says so.
 */
export function permits(v: VerticalConfig, kind: string): Permit[] {
  return needs(v)
    .filter((n) => n.kinds.includes(kind))
    .map(({ what, authority }) => (authority ? { what, authority } : { what }))
}

export type Standing = 'starts' | 'in_force' | 'ended'

/** Where a designation stands on a day: not yet in force, in force (perhaps with an end ahead), or ended. */
export function standing(d: Designation, on: string): Standing {
  if (inForce(d, on)) return 'in_force'
  return d.designated_on > on && (!d.ended_on || d.ended_on > d.designated_on) ? 'starts' : 'ended'
}

/** Days between the day a designation took effect and the day it was written, where it was written later. */
export function writtenLate(d: { designated_on: string }, recordedOn: string): number {
  const days = Math.round((Date.parse(`${recordedOn}T00:00:00Z`) - Date.parse(`${d.designated_on}T00:00:00Z`)) / 86_400_000)
  return days > 0 ? days : 0
}

/** What is wrong with a designation about to be written; nothing, where it may be. */
export function designationProblems(v: VerticalConfig, existing: Designation[], d: DesignationDraft): string[] {
  const problems: string[] = []
  const kinds = designationKinds(v)
  if (!kinds.includes(d.kind)) problems.push(d.kind.trim() ? `"${d.kind}" is not a kind of designation ${v.identity.industry_name} makes` : 'the kind of designation is chosen')
  const name = d.person_name.trim()
  if (!name) problems.push('the person designated is named')
  if (!isDay(d.designated_on)) problems.push('the day it takes effect is a date')
  if (!d.basis.trim()) problems.push('the basis is written: the training, certificate, experience or authority that makes the person fit for it')
  if (!problems.length) {
    const clash = existing.find((x) => x.kind === d.kind && same(x.person_name, name) && (!x.ended_on || x.ended_on > d.designated_on))
    if (clash) {
      problems.push(
        `${clash.person_name} is already designated ${kindTitle(v, d.kind).toLowerCase()} from ${clash.designated_on}${clash.ended_on ? ` until ${clash.ended_on}` : ''}; ` +
          (clash.ended_on ? `record this one from ${clash.ended_on} or later` : 'end that designation first'),
      )
    }
  }
  return problems
}

/** What is wrong with ending a designation as drafted; nothing, where it may end so. */
export function endProblems(d: Designation, e: EndDraft, today: string): string[] {
  if (d.ended_on) return [`this designation already ended on ${d.ended_on}`]
  const problems: string[] = []
  if (!isDay(e.ended_on)) problems.push('the day it ends is a date')
  else {
    if (e.ended_on < today) problems.push(`an end is recorded from today (${today}) or a later day, not back-dated: what was done under the designation until today stands as it was recorded. Write in the reason the day the person actually stopped`)
    if (e.ended_on < d.designated_on) problems.push(`it ends on or after the day it took effect (${d.designated_on})`)
  }
  if (!e.reason.trim()) problems.push('the reason it ends is written')
  return problems
}

/**
 * What nobody is designated to do on the day: each thing only a designated
 * person may do, where no one holds any of the kinds that would do. A lift
 * briefing is left out: a person assigned to the crane may lead it.
 */
export function blocked(v: VerticalConfig, designations: Designation[], on: string): Need[] {
  const held = new Set(designations.filter((d) => inForce(d, on)).map((d) => d.kind))
  const briefing = v.equipment_records?.lift_briefing
  return needs(v).filter((n) => !n.kinds.some((k) => held.has(k)) && !(briefing && n.kinds === briefing.led_by))
}
