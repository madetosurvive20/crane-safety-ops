import { type RefreshDue, refreshesDue, spanWords } from '../certification/requirements.ts'
import { classStanding, programStandings, type ProgramStanding } from '../certification/standing.ts'
import type { CertificationFile, EquipmentFile } from '../compliance/records.ts'
import type { VerticalConfig } from '../config/schema.ts'
import { type FieldRecords, type Tag, type WindStanding, noFieldRecords, withFieldRecords } from './field.ts'
import { type ActionItem, actionLine } from './actions.ts'
import { type BriefingRecords, type LiftBriefing, briefingsOn, noBriefingRecords } from './briefings.ts'
import { type LiftPlan, type LiftRecords, liftLine, liftsOn, noLiftRecords, setupAgainstPlan } from './lifts.ts'
import { type FaultState, type MobileRecords, type SetupStanding, noMobileRecords, setUpAtSites, setupOn, withMobileRecords } from './mobile.ts'
import { type EquipmentStanding, equipmentStanding, notCertified, typeOf } from './records.ts'

/**
 * The morning board: for one day, each crane and the people assigned to it,
 * checked against the records as they stand.
 *
 * Nothing here is a guess or a score. Each line is a rule applied to a record,
 * and says which record and which rule:
 *
 *   stop  the crane or the person is not to work until it is put right: an open
 *         critical lift planned today with no approval,
 *         hazard, a tag on the crane, wind at or over its limit, an overdue or
 *         missing periodic inspection, a crane assigned
 *         today that is not to be used, a person assigned to a role they are
 *         not certified for, on that type of crane, that day;
 *   todo  to be done before or soon: the shift inspection of a crane assigned
 *         today, an inspection coming due, a certification about to expire,
 *         wind near the limit or a reading with no limit to judge it by; the
 *         lift briefing at a crane assigned today, and each person assigned
 *         to it who has not signed in; a corrective action with no owner, or
 *         past its due date;
 *   (a mobile crane: a set-up check not met, or a safety device not working,
 *   is a stop; a crane assigned with no set-up at its site, or an operational
 *   aid not working, is a to-do; a lift planned today on a set-up other than
 *   the one in place is a stop for that lift, and one that cannot be checked
 *   for want of a figure is what `set_up_as_planned.missing` says)
 *   note  worth knowing: a deficiency being watched; a person refused at a
 *         lift briefing; a corrective action coming due.
 *
 * A check a program has done again every so often (an operator's evaluation)
 * is, for a person assigned today, a note as it comes due and a to-do once
 * past due, or a stop where a rule and not only the company sets the
 * interval. The board lists everyone's coming due or past due as well.
 *
 * The board advises nothing and clears nothing; it shows what the records say.
 */

export type Level = 'stop' | 'todo' | 'note'
export const LEVEL_ORDER: Readonly<Record<Level, number>> = { stop: 0, todo: 1, note: 2 }

export interface Assignment {
  id: string
  work_date: string
  equipment_number: string
  worker_number: string
  worker_name: string
  role: string
  site: string | null
  note: string | null
  recorded_at: string
  recorded_by: string
  cancelled: { reason: string; recorded_at: string; recorded_by: string } | null
}

export interface RoleCheck {
  /** Why the person may not fill the role on that crane that day, or null when they may. */
  problem: string | null
  /** The class the role asks for on that crane, or null for any class. */
  service_class: string | null
  expires_on: string | null
  days_left: number | null
}

export interface AssignedPerson {
  assignment: Assignment
  role_title: string
  check: RoleCheck
}

export interface BoardItem {
  level: Level
  equipment_number: string | null
  worker_number: string | null
  text: string
}

export interface CraneRow {
  number: string
  type: string
  type_title: string
  description: string | null
  standing: EquipmentStanding
  /** The tags on it at the end of the day. */
  tags: Tag[]
  wind: WindStanding
  /** The lifts planned on it for the day. */
  lifts: LiftPlan[]
  /** The lift briefings held at it that day; null where the company keeps none. */
  briefings: LiftBriefing[] | null
  assigned: AssignedPerson[]
  /** Its set-up at a site, for a crane set up at each site; null for any other. */
  setup: SetupStanding | null
  /** Its safety devices and operational aids not working at the end of the day. */
  faults: FaultState[]
  /** Whether today's shift inspection is on record; null where none is asked (not assigned today, or not to be used). */
  shift_inspected: boolean | null
  level: Level | 'ok'
}

export interface Expiring {
  worker_number: string
  worker_name: string
  program: string
  program_title: string
  service_class: string | null
  class_title: string | null
  expires_on: string
  days_left: number
}

/** A check due again, for one person under one program and class. */
export interface RefreshRow extends RefreshDue {
  worker_number: string
  worker_name: string
  program_title: string
  class_title: string | null
}

/** What the board says of a check due again, after the person and crane. */
export function refreshText(r: RefreshDue): string {
  const every = `done again every ${spanWords(r.every_days)} (${r.authority})`
  if (r.last_on === null) return `no ${r.label} is on file; it is ${every}`
  if (r.days_left! < 0) return `the last ${r.label} on file is from ${r.last_on}, and was due again ${r.due_on}; it is ${every}`
  return `the ${r.label} is due again ${r.days_left === 0 ? 'today' : `by ${r.due_on}`}; it is ${every}`
}

export interface Board {
  day: string
  authority: string
  items: BoardItem[]
  cranes: CraneRow[]
  expiring: Expiring[]
  /** Checks due again within the warning window, or past due, for everyone active. */
  refreshes: RefreshRow[]
  counts: Record<Level, number>
}

function assignmentsOf(vertical: VerticalConfig) {
  const a = vertical.equipment_records?.assignments
  if (!a) throw new Error(`${vertical.identity.industry_name} keeps no daily assignments.`)
  return a
}

/**
 * Whether `person` may fill `roleId` on a crane of `equipmentType` on `day`:
 * certified under the role's program, for the class the role asks on that type
 * (or any class where it asks none), in force, not stopped from service, and
 * owing no retraining.
 */
export function checkRole(vertical: VerticalConfig, roleId: string, equipmentType: string, person: CertificationFile | undefined, day: string): RoleCheck {
  const asg = assignmentsOf(vertical)
  const none = { service_class: null, expires_on: null, days_left: null }
  const role = asg.roles.find((r) => r.id === roleId)
  if (!role) return { ...none, problem: `"${roleId}" is not a role on a ${vertical.equipment_records!.word.singular} (roles: ${asg.roles.map((r) => r.id).join(', ')})` }
  const program = vertical.certification_programs.find((p) => p.id === role.program)!
  const typeTitle = typeOf(vertical.equipment_records!, equipmentType)?.title ?? equipmentType
  const cls = role.service_class ?? (role.classes ? role.classes[equipmentType] : undefined) ?? null
  if (role.classes && !cls) return { ...none, problem: `no class of ${program.title} covers a ${typeTitle.toLowerCase()}` }
  if (!person) return { ...none, service_class: cls, problem: `not in the certification records` }
  if (!person.worker.active) return { ...none, service_class: cls, problem: `no longer on the roster` }
  const problem = notCertified(vertical, person, program.id, cls ?? undefined, day)
  const problems: string[] = []
  const asOfDay = { ...person, decisions: person.decisions.filter((x) => x.decision_date <= day) }
  const standing: ProgramStanding | null = cls
    ? classStanding(asOfDay, program, cls, day, problems, program.title)
    : (programStandings(asOfDay, program, day, problems, program.title).find((s) => s.standing === 'current') ?? null)
  return { problem, service_class: cls, expires_on: standing?.certified?.expires_on ?? null, days_left: problem ? null : (standing?.days_left ?? null) }
}

/** The assignments in force on `day`: on that day and not cancelled. */
export const inForceOn = (assignments: Assignment[], day: string) => assignments.filter((a) => a.work_date === day && !a.cancelled)

export function morningBoard(
  vertical: VerticalConfig,
  day: string,
  files: { equipment: EquipmentFile[]; people: CertificationFile[]; assignments: Assignment[]; field?: FieldRecords; lifts?: LiftRecords; briefings?: BriefingRecords; actions?: ActionItem[]; mobile?: MobileRecords },
): Board {
  const cfg = vertical.equipment_records
  if (!cfg) throw new Error(`${vertical.identity.industry_name} keeps no equipment records.`)
  const asg = assignmentsOf(vertical)
  const word = cfg.word.singular
  const people = new Map(files.people.map((f) => [f.worker.number, f]))
  const today = inForceOn(files.assignments, day)
  const field = files.field ?? noFieldRecords()
  const lifts = files.lifts ?? noLiftRecords()
  const briefingRecords = files.briefings ?? noBriefingRecords()
  const actions = cfg.corrective_actions ? (files.actions ?? []) : []
  const mobile = files.mobile ?? noMobileRecords(field.time_zone)
  const items: BoardItem[] = []
  const add = (level: Level, equipment_number: string | null, worker_number: string | null, text: string) => items.push({ level, equipment_number, worker_number, text })

  const cranes: CraneRow[] = files.equipment.map((file) => {
    const number = file.equipment.number
    const assigned: AssignedPerson[] = today
      .filter((a) => a.equipment_number === number)
      .map((a) => ({ assignment: a, role_title: asg.roles.find((r) => r.id === a.role)?.title ?? a.role, check: checkRole(vertical, a.role, file.equipment.type, people.get(a.worker_number), day) }))
    // The site it is assigned to today: undefined when it is not assigned, '' when the assignment names none.
    const site = assigned.length ? (assigned.map((p) => p.assignment.site).find((x) => x && x.trim()) ?? '') : undefined
    const fielded = withFieldRecords(cfg, equipmentStanding(cfg, file, day), field, number, day)
    const { tags, wind } = fielded
    const { standing, setup, faults } = withMobileRecords(cfg, fielded.standing, mobile, number, file.equipment.type, day, site)
    const first = items.length
    const isAssigned = assigned.length > 0
    const who = assigned.map((p) => `${p.role_title.toLowerCase()} ${p.assignment.worker_name}`).join(', ')

    // The crane's own record.
    for (const b of standing.blocks) {
      if (isAssigned) add('stop', number, null, `${number} is assigned today (${who}) and is not to be used. ${b.text}`)
      else if (b.kind === 'hazard' || b.kind === 'overdue' || b.kind === 'no_record' || b.kind === 'tagged' || b.kind === 'wind' || b.kind === 'setup' || b.kind === 'device') add('stop', number, null, `${number}: ${b.text}`)
      else if (b.kind === 'after_work') add('todo', number, null, `${number}: ${b.text}`)
      // A crane that is down and not assigned is in the yard: nothing to do about it today.
    }
    for (const n of standing.notices) add(n.kind === 'watched' || n.kind === 'device_note' ? 'note' : 'todo', number, null, `${number}: ${n.text}`)

    // A mobile crane assigned today, set up at its site before it is used there.
    if (setup?.level === 'todo' && standing.usable) add('todo', number, null, `${number}: ${setup.text}`)

    // The lifts planned on it today.
    const planned = cfg.lift_planning ? liftsOn(lifts, number, day) : []
    const heldToSetup = cfg.lift_planning?.set_up_as_planned && cfg.setups && setUpAtSites(cfg, file.equipment.type)
    for (const plan of planned) {
      const line = liftLine(cfg.lift_planning!, plan)
      add(line.level, number, null, `${number}: ${line.text}`)
      // Made on the set-up it was worked out for, or not made.
      if (heldToSetup) {
        const match = setupAgainstPlan(cfg.lift_planning!, cfg.setups!.supports, plan, setupOn(mobile, number, day), mobile.time_zone)
        if (match.level) add(match.level, number, null, `${number}: ${match.text}`)
      }
    }

    // Today's shift inspection, before a crane assigned today is used.
    let shift_inspected: boolean | null = null
    const shift = asg.shift_inspection ? cfg.inspections.find((k) => k.id === asg.shift_inspection) : undefined
    if (shift && isAssigned && standing.usable) {
      shift_inspected = file.inspections.some((i) => i.kind === shift.id && i.inspected_on === day)
      if (!shift_inspected) add('todo', number, null, `${number}: no ${shift.title.toLowerCase()} on record today; it is made before the ${word} is used (${shift.authority}).`)
    }

    // Today's lift briefing, and who has not signed in to it.
    const held = cfg.lift_briefing ? briefingsOn(briefingRecords, number, day) : []
    if (cfg.lift_briefing && isAssigned && standing.usable) {
      if (!held.length) add('todo', number, null, `${number}: no lift briefing on record today; it is held before the first lift, with everyone working it (${cfg.lift_briefing.authority}).`)
      else {
        const signed = new Set(held.flatMap((b) => b.sign_ins.map((x) => x.worker_number)))
        for (const p of assigned.filter((x) => !x.check.problem && !signed.has(x.assignment.worker_number))) {
          add('todo', number, p.assignment.worker_number, `${p.assignment.worker_name} (${p.assignment.worker_number}), ${p.role_title.toLowerCase()} on ${number}, has not signed in to today's lift briefing.`)
        }
      }
    }
    for (const r of held.flatMap((b) => b.refusals)) {
      add('note', number, r.worker_number, `${number}: a sign-in to the lift briefing was refused: ${r.reasons.join('; ')}.`)
    }

    // Its corrective actions that are unowned, overdue or coming due.
    for (const a of actions.filter((x) => x.equipment_number === number)) {
      const line = actionLine(cfg.corrective_actions!, a, day, field.time_zone)
      if (line) add(line.level, number, null, `${number}: ${line.text}`)
    }

    // Each person assigned to it.
    for (const p of assigned) {
      const a = p.assignment
      const name = `${a.worker_name} (${a.worker_number})`
      if (p.check.problem) add('stop', number, a.worker_number, `${name} is assigned as ${p.role_title.toLowerCase()} on ${number} and cannot work as one today: ${p.check.problem}.`)
      else if (p.check.days_left !== null && p.check.days_left <= asg.expiring_within_days) {
        add('todo', number, a.worker_number, `${name}, ${p.role_title.toLowerCase()} on ${number}: the ${p.role_title.toLowerCase()} certification expires ${p.check.expires_on} (${p.check.days_left === 0 ? 'today' : `in ${p.check.days_left} day${p.check.days_left === 1 ? '' : 's'}`}).`)
      }
      // The checks its program has done again every so often.
      const program = vertical.certification_programs.find((x) => x.id === asg.roles.find((r) => r.id === a.role)?.program)
      const person = people.get(a.worker_number)
      if (!p.check.problem && program && person) {
        for (const r of refreshesDue(vertical, program, person, p.check.service_class, day)) {
          const past = r.days_left === null || r.days_left < 0
          if (!past && r.days_left! > asg.expiring_within_days) continue
          add(past ? (r.stops ? 'stop' : 'todo') : 'note', number, a.worker_number, `${name}, ${p.role_title.toLowerCase()} on ${number}: ${refreshText(r)}.`)
        }
      }
    }

    const mine = items.slice(first)
    const level: CraneRow['level'] = mine.length ? mine.map((i) => i.level).sort((x, y) => LEVEL_ORDER[x] - LEVEL_ORDER[y])[0]! : 'ok'
    return {
      number,
      type: file.equipment.type,
      type_title: typeOf(cfg, file.equipment.type)?.title ?? file.equipment.type,
      description: file.equipment.description,
      standing,
      tags,
      wind,
      lifts: planned,
      briefings: cfg.lift_briefing ? held : null,
      setup,
      faults,
      assigned,
      shift_inspected,
      level,
    }
  })

  // An assignment to a crane that is not on record.
  const known = new Set(files.equipment.map((f) => f.equipment.number))
  // Corrective actions that are on no crane on the board.
  for (const a of actions.filter((x) => !x.equipment_number || !known.has(x.equipment_number))) {
    const line = actionLine(cfg.corrective_actions!, a, day, field.time_zone)
    if (line) add(line.level, a.equipment_number, null, `${a.equipment_number ? `${a.equipment_number}: ` : ''}${line.text.charAt(0).toUpperCase()}${line.text.slice(1)}`)
  }
  for (const a of today.filter((x) => !known.has(x.equipment_number))) add('stop', a.equipment_number, a.worker_number, `${a.worker_name} (${a.worker_number}) is assigned to ${a.equipment_number}, which is not on record as a ${word}.`)

  // Everyone's certifications under the programs the roles name, expiring soon.
  const programs = [...new Set(asg.roles.map((r) => r.program))].map((id) => vertical.certification_programs.find((p) => p.id === id)!)
  const expiring: Expiring[] = []
  for (const f of files.people.filter((x) => x.worker.active)) {
    for (const program of programs) {
      for (const s of programStandings(f, program, day, [], program.title)) {
        if (s.standing !== 'current' || s.out_of_service_since || s.days_left === null || s.days_left > asg.expiring_within_days) continue
        expiring.push({
          worker_number: f.worker.number,
          worker_name: f.worker.name,
          program: program.id,
          program_title: program.title,
          service_class: s.service_class,
          class_title: program.service_classes.find((c) => c.id === s.service_class)?.title ?? s.service_class,
          expires_on: s.certified!.expires_on!,
          days_left: s.days_left,
        })
      }
    }
  }
  expiring.sort((x, y) => x.days_left - y.days_left || x.worker_number.localeCompare(y.worker_number))

  // Everyone's checks due again under those programs, while the certification stands.
  const refreshes: RefreshRow[] = []
  for (const f of files.people.filter((x) => x.worker.active)) {
    for (const program of programs) {
      for (const s of programStandings(f, program, day, [], program.title)) {
        if (s.standing !== 'current' || s.out_of_service_since) continue
        for (const r of refreshesDue(vertical, program, f, s.service_class, day)) {
          if (r.days_left !== null && r.days_left > asg.expiring_within_days) continue
          refreshes.push({
            ...r,
            worker_number: f.worker.number,
            worker_name: f.worker.name,
            program_title: program.title,
            class_title: program.service_classes.find((c) => c.id === s.service_class)?.title ?? s.service_class,
          })
        }
      }
    }
  }
  refreshes.sort((x, y) => (x.days_left ?? -Infinity) - (y.days_left ?? -Infinity) || x.worker_number.localeCompare(y.worker_number))

  items.sort((x, y) => LEVEL_ORDER[x.level] - LEVEL_ORDER[y.level])
  cranes.sort((x, y) => (x.level === 'ok' ? 3 : LEVEL_ORDER[x.level]) - (y.level === 'ok' ? 3 : LEVEL_ORDER[y.level]) || x.number.localeCompare(y.number))
  const counts = { stop: 0, todo: 0, note: 0 }
  for (const i of items) counts[i.level]++
  return { day, authority: asg.authority, items, cranes, expiring, refreshes, counts }
}
