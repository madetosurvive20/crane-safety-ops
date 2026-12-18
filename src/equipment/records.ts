import { refreshStops, refreshText, retrainingIndicated } from '../certification/requirements.ts'
import { classStanding, programStandings } from '../certification/standing.ts'
import type { CertificationFile, DeficiencyRef, Designation, EquipmentFile } from '../compliance/records.ts'
import { inForce } from '../compliance/records.ts'
import type { EquipmentRecords, VerticalConfig } from '../config/schema.ts'
import { addMonths, daysBetween } from '../export/dates.ts'

/**
 * What a line of work's equipment records ask, read from its configuration
 * (`equipment_records`) and checked the same way for any kind of equipment:
 *
 *   - an inspection answers each item of its kind, once, and says of each
 *     deficiency whether it is a hazard, to be watched, or not a hazard. It is
 *     made by a person holding, that day, a designation the kind names;
 *   - a deficiency that is a hazard keeps the equipment out of service until
 *     an inspection of a kind that returns equipment to service records it
 *     corrected. One to be watched is checked again in each inspection of a
 *     kind that checks what is watched, until it is corrected;
 *   - assembly work (for a crane: erecting, climbing, dismantling) is directed
 *     by a person certified, for that type of equipment, under the program the
 *     configuration names, on the first and the last day of the work; each
 *     crew member is instructed before it begins, and a crew role tied to a
 *     program is filled only by a person certified under it; the procedures
 *     are reviewed first unless the director has used them before on that type
 *     and configuration; each check that applies is answered; an inspection the
 *     configuration requires before the work is on record;
 *   - equipment is usable on a day when it is up (where it is put up and taken
 *     down), no hazard is open, each inspection required after assembly work is
 *     on record, and no inspection made on a schedule is overdue.
 *
 * The rules are the platform's; what is inspected, by whom, how often and
 * under what authority is the configuration's.
 */

export type Inspection = EquipmentFile['inspections'][number]
export type Assembly = EquipmentFile['assemblies'][number]
type Kind = EquipmentRecords['inspections'][number]
type WorkKind = NonNullable<EquipmentRecords['assembly']>['kinds'][number]

export const appliesTo = (list: string[] | undefined, value: string): boolean => !list || list.includes(value)
const refKey = (r: DeficiencyRef) => `${r.inspection_id}/${r.item}`
const byDayThenWritten = <T extends { id: string; recorded_at: string | null }>(dayOf: (r: T) => string) => (a: T, b: T): number =>
  dayOf(a) !== dayOf(b) ? (dayOf(a) < dayOf(b) ? -1 : 1) : (a.recorded_at ?? '') !== (b.recorded_at ?? '') ? ((a.recorded_at ?? '') < (b.recorded_at ?? '') ? -1 : 1) : a.id < b.id ? -1 : 1
/** Oldest first. */
export const inspectionsInOrder = (list: Inspection[]) => [...list].sort(byDayThenWritten<Inspection>((i) => i.inspected_on))
/** Oldest first, by the day the work was completed. */
export const assembliesInOrder = (list: Assembly[]) => [...list].sort(byDayThenWritten<Assembly>((a) => a.completed_on))

export const kindOf = (cfg: EquipmentRecords, id: string): Kind | undefined => cfg.inspections.find((k) => k.id === id)
export const workOf = (cfg: EquipmentRecords, id: string): WorkKind | undefined => cfg.assembly?.kinds.find((k) => k.id === id)
export const typeOf = (cfg: EquipmentRecords, id: string) => cfg.types.find((t) => t.id === id)
export const itemLabel = (cfg: EquipmentRecords, kind: string, item: string) => kindOf(cfg, kind)?.items.find((x) => x.id === item)?.label ?? item

export interface Deficiency {
  ref: DeficiencyRef
  label: string
  found_on: string
  found_in: string
  note: string | null
  /** A hazard keeps the equipment out of service; one to be watched is checked again. */
  status: 'monitor' | 'hazard'
  /** Each later check of it. */
  checks: { on: string; note: string; disposition: 'monitor' | 'hazard' }[]
}

/** The deficiencies open at the end of `asOf`, oldest first. */
export function openDeficiencies(cfg: EquipmentRecords, file: EquipmentFile, asOf: string): Deficiency[] {
  const open = new Map<string, Deficiency>()
  for (const i of inspectionsInOrder(file.inspections).filter((x) => x.inspected_on <= asOf)) {
    for (const c of i.corrects) open.delete(refKey(c))
    for (const m of i.monitored) {
      const d = open.get(refKey(m))
      if (!d) continue
      d.checks.push({ on: i.inspected_on, note: m.note, disposition: m.disposition })
      if (m.disposition === 'hazard') d.status = 'hazard'
    }
    for (const a of i.items) {
      if (a.result !== 'deficiency' || (a.disposition !== 'monitor' && a.disposition !== 'hazard')) continue
      const ref = { inspection_id: i.id, item: a.item }
      open.set(refKey(ref), { ref, label: itemLabel(cfg, i.kind, a.item), found_on: i.inspected_on, found_in: kindOf(cfg, i.kind)?.title ?? i.kind, note: a.note, status: a.disposition, checks: [] })
    }
  }
  return [...open.values()]
}

/** Whether equipment that is put up and taken down is up at the end of `asOf`, and the work that left it so. */
export function upState(cfg: EquipmentRecords, file: EquipmentFile, asOf: string): { up: boolean; by: Assembly | null } {
  const last = assembliesInOrder(file.assemblies)
    .filter((a) => a.completed_on <= asOf)
    .filter((a) => workOf(cfg, a.work)?.puts_up || workOf(cfg, a.work)?.takes_down)
    .pop()
  return { up: last ? workOf(cfg, last.work)!.puts_up : false, by: last ?? null }
}

export interface Periodic {
  kind: Kind
  last: string | null
  due_on: string | null
  overdue: boolean
}

export interface EquipmentStanding {
  usable: boolean
  /** Up or down, for equipment that is put up and taken down; null for any other. */
  up: boolean | null
  /** Why it is not to be used, each with its authority. Empty when usable. */
  reasons: string[]
  /** The same reasons, each with what kind of reason it is. */
  blocks: { kind: 'not_up' | 'hazard' | 'after_work' | 'no_record' | 'overdue' | 'tagged' | 'wind' | 'setup' | 'device'; text: string }[]
  /** What is coming due. */
  notes: string[]
  /** The same notes, each with what kind of note it is. */
  notices: { kind: 'due_soon' | 'watched' | 'wind' | 'device' | 'device_note'; text: string }[]
  open: Deficiency[]
  periodic: Periodic[]
}

const lastOf = (file: EquipmentFile, kind: string, asOf: string) =>
  inspectionsInOrder(file.inspections)
    .filter((i) => i.kind === kind && i.inspected_on <= asOf)
    .pop() ?? null

/** Where the equipment stands at the end of `asOf`. `soonDays`: an inspection due within this many days is noted. */
export function equipmentStanding(cfg: EquipmentRecords, file: EquipmentFile, asOf: string, soonDays = 7): EquipmentStanding {
  const type = typeOf(cfg, file.equipment.type)
  const blocks: EquipmentStanding['blocks'] = []
  const notices: EquipmentStanding['notices'] = []
  const block = (kind: EquipmentStanding['blocks'][number]['kind'], text: string) => blocks.push({ kind, text })
  const word = cfg.word.singular
  let up: boolean | null = null
  let since: string | null = null
  if (type?.erected) {
    const state = upState(cfg, file, asOf)
    up = state.up
    if (state.up) since = state.by!.completed_on
    else block('not_up', state.by ? `Not up: ${workOf(cfg, state.by.work)!.title.toLowerCase()} completed ${state.by.completed_on}.` : `Not up: no ${(cfg.assembly?.kinds ?? []).filter((k) => k.puts_up && appliesTo(k.applies_to, file.equipment.type)).map((k) => k.title.toLowerCase()).join(' or ') || 'work'} on record puts it up.`)
  }

  const open = openDeficiencies(cfg, file, asOf)
  for (const d of open.filter((x) => x.status === 'hazard')) {
    const corrected = cfg.inspections.filter((k) => k.returns_to_service).map((k) => k.title.toLowerCase())
    block('hazard', `Out of service: ${d.label} (found ${d.found_on}, ${d.found_in.toLowerCase()}) is a hazard until corrected and recorded in ${an(corrected.join(' or '))}.`)
  }

  // Each inspection required after assembly work, for the work since the equipment was last taken down.
  const sinceDown = assembliesInOrder(file.assemblies).filter((a) => a.completed_on <= asOf)
  const lastDown = sinceDown.map((a, i) => (workOf(cfg, a.work)?.takes_down ? i : -1)).reduce((x, y) => Math.max(x, y), -1)
  for (const a of sinceDown.slice(lastDown + 1)) {
    for (const k of cfg.inspections.filter((x) => x.after_work.includes(a.work) && appliesTo(x.applies_to, file.equipment.type))) {
      const after = file.inspections.filter((i) => i.kind === k.id && i.inspected_on >= a.completed_on && i.inspected_on <= asOf)
      const work = workOf(cfg, a.work)?.title.toLowerCase() ?? a.work
      if (!after.length) block('after_work', `Not to be used until the ${k.title.toLowerCase()} after the ${work} completed ${a.completed_on} (${k.authority}).`)
      else if (k.load_test && !after.some((i) => i.load_test?.result === 'pass')) block('after_work', `Not to be used: the load test after the ${work} completed ${a.completed_on} has not been passed (${k.authority}).`)
    }
  }

  const periodic: Periodic[] = []
  if (up !== false) {
    for (const k of cfg.inspections.filter((x) => x.every && appliesTo(x.applies_to, file.equipment.type))) {
      const last = lastOf(file, k.id, asOf)?.inspected_on ?? null
      const base = last ?? since
      const due_on = base ? addMonths(base, k.every!.months) : null
      const overdue = due_on === null || due_on < asOf
      periodic.push({ kind: k, last, due_on, overdue })
      if (!base) block('no_record', `No ${k.title.toLowerCase()} on record (${k.authority}).`)
      else if (overdue) block('overdue', `${k.title} overdue since ${due_on} (${k.authority}).`)
      else if (daysBetween(asOf, due_on!) <= soonDays) notices.push({ kind: 'due_soon', text: `${k.title} due by ${due_on}.` })
    }
  }
  if (open.some((d) => d.status === 'monitor')) notices.push({ kind: 'watched', text: `${open.filter((d) => d.status === 'monitor').length} deficienc${open.filter((d) => d.status === 'monitor').length === 1 ? 'y is' : 'ies are'} being watched on this ${word}.` })
  const reasons = blocks.map((b) => b.text)
  const notes = notices.map((n) => n.text)
  return { usable: reasons.length === 0, up, reasons, blocks, notes, notices, open, periodic }
}

// ── what a record must answer before it is written ──────────────────────────

export interface InspectionDraft {
  kind: string
  inspected_on: string
  inspected_by: string
  inspector_title?: string
  site?: string
  items: { item: string; result: 'ok' | 'deficiency' | 'not_applicable'; note?: string; disposition?: 'not_a_hazard' | 'monitor' | 'hazard' }[]
  monitored?: (DeficiencyRef & { note: string; disposition: 'monitor' | 'hazard' })[]
  corrects?: (DeficiencyRef & { note: string })[]
  load_test?: { weights: string; test_load: string; procedure: string; result: 'pass' | 'fail' }
  summary?: string
}

/** "a" or "an", by the sound of the first letter. */
const an = (text: string) => `${/^[aeiou]/i.test(text) ? 'an' : 'a'} ${text}`
const words = (ids: string[]) => ids.map((x) => x.replaceAll('_', ' ')).join(', ')
const blank = (v: string | undefined | null) => !v || !v.trim()

/** Why the inspection cannot be written, or nothing. */
export function inspectionProblems(cfg: EquipmentRecords, file: EquipmentFile, d: InspectionDraft, designations: Designation[]): string[] {
  const kind = kindOf(cfg, d.kind)
  if (!kind) return [`"${d.kind}" is not a kind of inspection kept (kinds: ${cfg.inspections.map((k) => k.id).join(', ')})`]
  const type = typeOf(cfg, file.equipment.type)
  const problems: string[] = []
  const title = kind.title.toLowerCase()
  if (!appliesTo(kind.applies_to, file.equipment.type)) return [`${an(title)} is not made on ${an(type?.title.toLowerCase() ?? file.equipment.type)}`]
  if (!designations.some((x) => kind.by.includes(x.kind) && x.person_name === d.inspected_by && inForce(x, d.inspected_on))) {
    problems.push(`${an(title)} is made by a person designated, on the day, as one of: ${words(kind.by)}, and ${d.inspected_by} is not designated so on ${d.inspected_on} (${kind.authority})`)
  }

  const items = kind.items.filter((x) => appliesTo(x.applies_to, file.equipment.type))
  const seen = new Set<string>()
  for (const a of d.items) {
    const item = items.find((x) => x.id === a.item)
    if (!item) {
      problems.push(`${an(title)} of ${an(type?.title.toLowerCase() ?? file.equipment.type)} has no item "${a.item}"`)
      continue
    }
    if (seen.has(a.item)) problems.push(`${item.label} is answered twice`)
    seen.add(a.item)
    if (a.result === 'deficiency') {
      if (blank(a.note)) problems.push(`${item.label}: the deficiency found is not described`)
      if (!a.disposition) problems.push(`${item.label}: the record does not say whether the deficiency is ${kind.dispositions.map((x) => DISPOSITION[x]).join(', or ')}`)
      else if (!kind.dispositions.includes(a.disposition)) problems.push(`${item.label}: ${an(title)} does not find a deficiency ${DISPOSITION[a.disposition]} (it finds one ${kind.dispositions.map((x) => DISPOSITION[x]).join(', or ')})`)
    } else {
      if (a.disposition) problems.push(`${item.label}: only a deficiency is found a hazard, to be watched or not a hazard`)
      if (a.result === 'not_applicable' && blank(a.note)) problems.push(`${item.label}: says why it does not apply`)
    }
  }
  for (const item of items) if (!seen.has(item.id)) problems.push(`${item.label} is not answered`)

  const open = openDeficiencies(cfg, file, d.inspected_on)
  const isOpen = (r: DeficiencyRef) => open.find((x) => x.ref.inspection_id === r.inspection_id && x.ref.item === r.item)
  const monitored = d.monitored ?? []
  if (!kind.checks_monitored && monitored.length) problems.push(`${an(title)} does not check again the deficiencies being watched`)
  if (kind.checks_monitored) {
    for (const m of monitored) {
      const o = isOpen(m)
      if (!o) problems.push(`${itemLabel(cfg, file.inspections.find((i) => i.id === m.inspection_id)?.kind ?? '', m.item)} (${m.inspection_id}) is not a deficiency open on ${d.inspected_on}`)
      else {
        if (blank(m.note)) problems.push(`${o.label} (found ${o.found_on}): says what was found on checking it again`)
        if (m.disposition !== 'monitor' && m.disposition !== 'hazard') problems.push(`${o.label} (found ${o.found_on}): says whether it is still to be watched or is now a hazard`)
      }
    }
    for (const o of open.filter((x) => x.status === 'monitor')) {
      if (!monitored.some((m) => m.inspection_id === o.ref.inspection_id && m.item === o.ref.item)) {
        problems.push(`${o.label}, found ${o.found_on} in the ${o.found_in.toLowerCase()} and being watched, is checked again in this ${title} (${kind.authority})`)
      }
    }
  }
  const corrects = d.corrects ?? []
  if (!kind.returns_to_service && corrects.length) {
    problems.push(`${an(title)} does not record a correction (a correction is recorded in ${an(cfg.inspections.filter((k) => k.returns_to_service).map((k) => k.title.toLowerCase()).join(' or '))})`)
  }
  if (kind.returns_to_service && !corrects.length) problems.push(`${an(title)} names the deficiencies it found corrected, and this one names none`)
  for (const c of corrects) {
    const o = isOpen(c)
    if (!o) problems.push(`${itemLabel(cfg, file.inspections.find((i) => i.id === c.inspection_id)?.kind ?? '', c.item)} (${c.inspection_id}) is not a deficiency open on ${d.inspected_on}`)
    else if (blank(c.note)) problems.push(`${o.label} (found ${o.found_on}): says how it was corrected`)
  }
  if (kind.load_test && (!d.load_test || [d.load_test.weights, d.load_test.test_load, d.load_test.procedure].some(blank) || (d.load_test.result !== 'pass' && d.load_test.result !== 'fail'))) {
    problems.push(`${an(title)} records the load test: the weights used, the test load, the procedure followed and the result (${kind.authority})`)
  }
  if (!kind.load_test && d.load_test) problems.push(`${an(title)} has no load test`)
  return problems
}

export const DISPOSITION: Record<'not_a_hazard' | 'monitor' | 'hazard', string> = {
  not_a_hazard: 'not a hazard',
  monitor: 'to be watched in later inspections',
  hazard: 'a hazard (out of service until corrected)',
}

export interface AssemblyDraft {
  work: string
  site: string
  started_on: string
  completed_on: string
  director_number: string
  procedures: string
  procedures_reviewed: boolean
  used_before?: string
  configuration: string
  crew: { name: string; worker_number?: string; role: string; briefed: boolean }[]
  checks: { check: string; result: 'done' | 'not_applicable'; note?: string }[]
  summary?: string
}

const firstFailing = (days: string[], why: (day: string) => string | null): string | null => {
  for (const day of [...new Set(days)]) {
    const reason = why(day)
    if (reason) return reason
  }
  return null
}

/**
 * Why the person is not certified under `programId` (for `serviceClass`, where
 * given) on `day`, or null when they are: by the decisions of that day or
 * before, a certification of that class is in force (for a program that holds
 * one class at a time, the class in force is that class), they are not
 * stopped from service, and no retraining is owed.
 */
export function notCertified(vertical: VerticalConfig, person: CertificationFile, programId: string, serviceClass: string | undefined, day: string): string | null {
  const program = vertical.certification_programs.find((p) => p.id === programId)
  if (!program) return `"${programId}" is not a certification program`
  const classTitle = serviceClass ? (program.service_classes.find((c) => c.id === serviceClass)?.title ?? serviceClass) : null
  const what = `${program.title}${classTitle ? `, ${classTitle.toLowerCase()}` : ''}`
  // What was decided by that day; a decision made later says nothing of it.
  const asOfDay = { ...person, decisions: person.decisions.filter((x) => x.decision_date <= day) }
  const problems: string[] = []
  // Without a class asked for, any class in force will do.
  const every = serviceClass ? [] : programStandings(asOfDay, program, day, problems, program.title)
  const standing = serviceClass ? classStanding(asOfDay, program, serviceClass, day, problems, program.title) : (every.find((s) => s.standing === 'current') ?? every[0] ?? null)
  if (problems.length) return problems.join('; ')
  // Where the program holds one class at a time, the class in force must be the one asked for.
  if (!standing || !standing.certified || (serviceClass && standing.certified.service_class !== serviceClass)) return `no ${what} on record on ${day}`
  if (standing.standing !== 'current') return `${what} is ${standing.standing} on ${day}`
  if (standing.out_of_service_since) return `stopped from ${program.title} service since ${standing.out_of_service_since}`
  if (retrainingIndicated(vertical, program, person, day)) return `to be retrained under ${program.title} before going on (${program.retraining!.authority})`
  // A check the program has done again every so often, past due where its interval stops work.
  const stale = refreshStops(vertical, program, person, serviceClass ?? standing.certified.service_class ?? null, day)
  if (stale) return refreshText(stale)
  return null
}

/** Why the assembly work cannot be written, or nothing. */
export function assemblyProblems(vertical: VerticalConfig, file: EquipmentFile, d: AssemblyDraft, people: CertificationFile[]): string[] {
  const cfg = vertical.equipment_records!
  const a = cfg.assembly
  const type = typeOf(cfg, file.equipment.type)
  const typeWords = type?.title.toLowerCase() ?? file.equipment.type
  if (!a) return [`${vertical.identity.industry_name} keeps no record of assembly work`]
  const work = workOf(cfg, d.work)
  if (!work) return [`"${d.work}" is not a kind of ${a.title.toLowerCase()} (kinds: ${a.kinds.map((k) => k.id).join(', ')})`]
  if (!appliesTo(work.applies_to, file.equipment.type)) return [`${work.title.toLowerCase()} is not done on ${an(typeWords)}`]
  const problems: string[] = []
  if (d.completed_on < d.started_on) problems.push(`the work is completed (${d.completed_on}) before it starts (${d.started_on})`)
  if (blank(d.site)) problems.push('the record names the site')
  if (blank(d.configuration)) problems.push(`the record says how the ${cfg.word.singular} is configured`)

  if (type?.erected) {
    const before = upState(cfg, file, d.started_on)
    if (work.puts_up && before.up) problems.push(`the ${cfg.word.singular} is already up (${workOf(cfg, before.by!.work)!.title.toLowerCase()} completed ${before.by!.completed_on})`)
    if (!work.puts_up && !before.up) problems.push(`the ${cfg.word.singular} is not up on ${d.started_on}`)
  }

  // The director.
  const director = vertical.certification_programs.find((p) => p.id === a.director.program)!
  const cls = a.director.classes[file.equipment.type]
  const lead = people.find((p) => p.worker.number === d.director_number)
  if (!cls) problems.push(`no class of ${director.title} is set for ${an(typeWords)}, so nobody can be shown qualified to direct this work`)
  else if (!lead) problems.push(`the ${a.director.title} (${d.director_number}) has no certification file`)
  else {
    // On the first day and on the last; the first day it fails is enough to say.
    const why = firstFailing([d.started_on, d.completed_on], (day) => notCertified(vertical, lead, director.id, cls, day))
    if (why) problems.push(`${lead.worker.name} (${d.director_number}) cannot direct this work as ${a.director.title}: ${why}`)
  }

  // The procedures.
  if (!Object.hasOwn(a.procedures, d.procedures)) problems.push(`procedures "${d.procedures}" are not one of: ${Object.keys(a.procedures).join(', ')}`)
  if (!d.procedures_reviewed && blank(d.used_before)) problems.push(`the ${a.director.title} reviews the procedures before the work begins, unless ${a.review.instead}, and the record says neither (${a.review.authority})`)

  // The crew.
  if (!d.crew.length) problems.push('the record names the crew')
  for (const m of d.crew) {
    const role = a.crew_roles.find((r) => r.id === m.role)
    if (!role) {
      problems.push(`${m.name}: "${m.role}" is not a crew role (roles: ${a.crew_roles.map((r) => r.id).join(', ')})`)
      continue
    }
    if (!m.briefed) problems.push(`${m.name} is not recorded as instructed before the work began (${a.briefing.authority})`)
    if (!role.program) continue
    const person = m.worker_number ? people.find((p) => p.worker.number === m.worker_number) : undefined
    if (!person) {
      problems.push(`${m.name} is on the crew as ${role.title.toLowerCase()}, which needs a person certified under ${vertical.certification_programs.find((p) => p.id === role.program)?.title ?? role.program}, and ${m.worker_number ? `${m.worker_number} has no certification file` : 'the record gives no number to find their file'}`)
      continue
    }
    const program = role.program
    const why = firstFailing([d.started_on, d.completed_on], (day) => notCertified(vertical, person, program, role.service_class, day))
    if (why) problems.push(`${m.name} (${m.worker_number}) cannot be on the crew as ${role.title.toLowerCase()}: ${why}`)
  }

  // What is addressed.
  const checks = a.checks.filter((c) => appliesTo(c.applies_to, file.equipment.type) && appliesTo(c.work, d.work))
  const seen = new Set<string>()
  for (const answer of d.checks) {
    const check = checks.find((c) => c.id === answer.check)
    if (!check) {
      problems.push(`${work.title.toLowerCase()} of ${an(typeWords)} has no check "${answer.check}"`)
      continue
    }
    if (seen.has(answer.check)) problems.push(`${check.label} is answered twice`)
    seen.add(answer.check)
    if (answer.result === 'done' && check.note_required && blank(answer.note)) problems.push(`${check.label}: says what was done (${check.authority})`)
    if (answer.result === 'not_applicable' && !check.may_be_not_applicable) problems.push(`${check.label} always applies to ${work.title.toLowerCase()} of ${an(typeWords)} (${check.authority})`)
    else if (answer.result === 'not_applicable' && blank(answer.note)) problems.push(`${check.label}: says why it does not apply`)
  }
  for (const check of checks) if (!seen.has(check.id)) problems.push(`${check.label} is not answered (${check.authority})`)

  // Inspections required before the work, made since the equipment was last taken down.
  const lastDown = upState(cfg, file, d.started_on)
  const downOn = lastDown.by && workOf(cfg, lastDown.by.work)?.takes_down ? lastDown.by.completed_on : null
  for (const k of cfg.inspections.filter((x) => x.before_work.includes(d.work) && appliesTo(x.applies_to, file.equipment.type))) {
    const made = file.inspections.filter((i) => i.kind === k.id && i.inspected_on <= d.started_on && (downOn === null || i.inspected_on >= downOn))
    if (!made.length) problems.push(`${an(k.title.toLowerCase())} is made before ${work.title.toLowerCase()} (${k.authority}), and there is none on record ${downOn ? `since the ${cfg.word.singular} was taken down on ${downOn}` : `on or before ${d.started_on}`}`)
  }
  if (!work.takes_down) {
    for (const h of openDeficiencies(cfg, file, d.started_on).filter((x) => x.status === 'hazard')) {
      problems.push(`${h.label}, found ${h.found_on} in the ${h.found_in.toLowerCase()}, is a hazard not yet corrected: the ${cfg.word.singular} is out of service`)
    }
  }
  return problems
}
