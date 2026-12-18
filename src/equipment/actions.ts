import type { Designation } from '../compliance/records.ts'
import { inForce } from '../compliance/records.ts'
import type { EquipmentRecords } from '../config/schema.ts'
import { dateIn, daysBetween } from '../export/dates.ts'
import { designationWord } from './lifts.ts'

/**
 * Corrective actions: something found wrong, what is to be done about it, who
 * owns it and by when, and a second person's check that it was done.
 *
 * An action is raised once and never changed. What happens to it after is a
 * series of updates, each written once: an owner and due date given, progress
 * noted, the due date moved (only with the reason, and every move is counted),
 * the work done, then verified (or not) by a designated person other than the
 * one who did it, or cancelled with the reason. Its status is read from those
 * updates, never stored.
 *
 * An action does not stop a crane. A crane that is not safe to use is tagged
 * out, or its deficiency recorded as a hazard; those are what the board stops
 * on. The tracker makes sure the fix is owned, done on time and checked.
 */

export type CorrectiveActions = NonNullable<EquipmentRecords['corrective_actions']>

export const ACTION_SOURCES = ['deficiency', 'tag', 'briefing', 'lift_plan', 'observation'] as const
export type ActionSource = (typeof ACTION_SOURCES)[number]
export const SOURCE_TITLES: Readonly<Record<ActionSource, string>> = {
  deficiency: 'An inspection deficiency',
  tag: 'A tag on a crane',
  briefing: 'A lift briefing',
  lift_plan: 'A lift plan',
  observation: 'Something seen on site',
}

export const UPDATE_KINDS = ['assigned', 'progress', 'due_changed', 'done', 'verified', 'not_verified', 'cancelled'] as const
export type UpdateKind = (typeof UPDATE_KINDS)[number]
export const UPDATE_TITLES: Readonly<Record<UpdateKind, string>> = {
  assigned: 'Owner and due date given',
  progress: 'Progress',
  due_changed: 'Due date moved',
  done: 'Done',
  verified: 'Verified',
  not_verified: 'Not verified: reopened',
  cancelled: 'Cancelled',
}

export interface ActionUpdate {
  id: string
  action_id: string
  kind: UpdateKind
  note: string | null
  owner: string | null
  due_on: string | null
  action: string | null
  by_name: string
  by_title: string | null
  at: string
  recorded_by: string
}

export interface ActionItem {
  id: string
  raised_on: string
  raised_by: string
  raised_at: string
  equipment_number: string | null
  source_kind: ActionSource
  source_id: string | null
  /** What the source was, in words: the deficiency's item, the tag's reason. */
  source_note: string | null
  finding: string
  action: string | null
  owner: string | null
  due_on: string | null
  recorded_by: string
  updates: ActionUpdate[]
  /** The photos kept with it, without the photos themselves. */
  photos?: ActionPhoto[]
}

/** A photo kept with an action: taken when it was raised (`update_id` null) or with one of its updates. */
export interface ActionPhoto {
  id: string
  update_id: string | null
  position: number
  content_type: string
  byte_size: number
  sha256: string
  caption: string | null
  recorded_at: string
  recorded_by: string
}

/** The updates a photo may be taken with: of the work, not of a change of owner or due date. */
export const PHOTO_UPDATES: readonly UpdateKind[] = ['progress', 'done', 'verified', 'not_verified']

export type ActionStatus = 'needs_owner' | 'open' | 'awaiting_verification' | 'closed' | 'cancelled'
export const STATUS_TITLES: Readonly<Record<ActionStatus, string>> = {
  needs_owner: 'Needs an owner',
  open: 'Open',
  awaiting_verification: 'Done: to be verified',
  closed: 'Closed: verified',
  cancelled: 'Cancelled',
}

export interface ActionState {
  status: ActionStatus
  owner: string | null
  due_on: string | null
  action: string | null
  /** The update that marked it done, while it waits for (or after) verification. */
  done: ActionUpdate | null
  verified: ActionUpdate | null
  cancelled: ActionUpdate | null
  /** How many times the due date was moved. */
  due_changes: number
  /** Days past due, for an open action past its due date; null otherwise. */
  overdue_days: number | null
  /** Days until due, for an open action not yet past it. */
  due_in_days: number | null
  /** Done after the due date in force when it was done. */
  done_late: boolean
}

/** Where an action stands, read from its updates in the order they were made. Days are the company's (`timeZone`). */
export function actionState(a: ActionItem, today: string, timeZone = 'UTC'): ActionState {
  let status: ActionStatus = a.owner ? 'open' : 'needs_owner'
  let owner = a.owner
  let due_on = a.due_on
  let action = a.action
  let done: ActionUpdate | null = null
  let verified: ActionUpdate | null = null
  let cancelled: ActionUpdate | null = null
  let due_changes = 0
  let done_late = false
  for (const u of [...a.updates].sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0))) {
    if (u.kind === 'assigned') {
      owner = u.owner
      due_on = u.due_on
      action = u.action
      status = 'open'
    } else if (u.kind === 'due_changed') {
      due_on = u.due_on
      due_changes++
    } else if (u.kind === 'done') {
      status = 'awaiting_verification'
      done = u
      done_late = due_on !== null && dateIn(timeZone, u.at) > due_on
    } else if (u.kind === 'not_verified') {
      status = 'open'
      done = null
      done_late = false
    } else if (u.kind === 'verified') {
      status = 'closed'
      verified = u
    } else if (u.kind === 'cancelled') {
      status = 'cancelled'
      cancelled = u
    }
  }
  const left = status === 'open' && due_on ? daysBetween(today, due_on) : null
  return {
    status,
    owner,
    due_on,
    action,
    done,
    verified,
    cancelled,
    due_changes,
    overdue_days: left !== null && left < 0 ? -left : null,
    due_in_days: left !== null && left >= 0 ? left : null,
    done_late,
  }
}

const DAY = /^\d{4}-\d{2}-\d{2}$/

export interface RaiseDraft {
  raised_on: string
  raised_by: string
  equipment_number?: string
  source_kind: string
  source_id?: string
  finding: string
  action?: string
  owner?: string
  due_on?: string
}

/** What is wrong with a new action before it is recorded. `people` are the names an owner may be. */
export function raiseProblems(
  d: RaiseDraft,
  ctx: { today: string; crane_known: boolean | null; source_known: boolean | null; people: string[]; word: string },
): string[] {
  const problems: string[] = []
  if (d.raised_on !== ctx.today) problems.push(`an action is raised on the day it is recorded, and today is ${ctx.today}`)
  if (!d.raised_by?.trim()) problems.push('an action says who raised it')
  if (!d.finding?.trim()) problems.push('an action says what was found wrong')
  if (!(ACTION_SOURCES as readonly string[]).includes(d.source_kind)) problems.push(`an action says where it came from: ${ACTION_SOURCES.join(', ')}`)
  else if (d.source_kind !== 'observation' && !d.source_id) problems.push(`an action from ${SOURCE_TITLES[d.source_kind as ActionSource].toLowerCase()} names it`)
  else if (ctx.source_known === false) problems.push(`there is no such ${d.source_kind.replaceAll('_', ' ')} on record`)
  if (d.equipment_number && ctx.crane_known === false) problems.push(`there is no ${ctx.word} "${d.equipment_number}" on record`)
  if (d.owner?.trim() || d.due_on) problems.push(...ownerProblems(d, ctx))
  return problems
}

function ownerProblems(d: { owner?: string; due_on?: string; action?: string }, ctx: { today: string; people: string[] }): string[] {
  const problems: string[] = []
  if (!d.owner?.trim()) problems.push('an action with a due date has an owner')
  else if (!ctx.people.includes(d.owner.trim())) problems.push(`${d.owner.trim()} is not on the roster, an account holder or a designated person`)
  if (!d.due_on || !DAY.test(d.due_on)) problems.push('an action with an owner has a due date (YYYY-MM-DD)')
  else if (d.due_on < ctx.today) problems.push(`the due date ${d.due_on} has already passed`)
  if (!d.action?.trim()) problems.push('an action with an owner says what is to be done')
  return problems
}

export interface UpdateDraft {
  kind: string
  note?: string
  owner?: string
  due_on?: string
  action?: string
  by_name: string
  on: string
}

/** What is wrong with an update before it is recorded. */
export function updateProblems(
  cfg: CorrectiveActions,
  item: ActionItem | undefined,
  u: UpdateDraft,
  ctx: { today: string; people: string[]; designations: Designation[] },
): string[] {
  if (!item) return ['there is no such action']
  const state = actionState(item, ctx.today)
  if (state.status === 'closed') return ['that action is closed; if more is needed, a new action is raised']
  if (state.status === 'cancelled') return ['that action was cancelled; if it is needed after all, a new action is raised']
  if (!(UPDATE_KINDS as readonly string[]).includes(u.kind)) return [`"${u.kind}" is not an update to an action`]
  if (!u.by_name?.trim()) return ['an update says who made it']
  const problems: string[] = []
  const note = u.note?.trim()
  const verifier = () => {
    if (!ctx.designations.some((d) => cfg.verified_by.includes(d.kind) && d.person_name === u.by_name && inForce(d, u.on))) {
      problems.push(`an action is ${u.kind === 'cancelled' ? 'cancelled' : 'verified'} only by a person designated, on the day, as ${cfg.verified_by.map(designationWord).join(' or ')}, and ${u.by_name} is not designated so on ${u.on}`)
    }
  }
  switch (u.kind as UpdateKind) {
    case 'assigned':
      if (state.status === 'awaiting_verification') problems.push('that action is done and waiting to be verified')
      problems.push(...ownerProblems(u, ctx))
      break
    case 'progress':
      if (!note) problems.push('a progress note says what was done so far')
      break
    case 'due_changed':
      if (state.status !== 'open') problems.push(state.status === 'needs_owner' ? 'that action has no owner yet; give it an owner and a due date' : 'that action is done and waiting to be verified')
      if (!u.due_on || !DAY.test(u.due_on)) problems.push('a new due date is given (YYYY-MM-DD)')
      else if (u.due_on < ctx.today) problems.push(`the due date ${u.due_on} has already passed`)
      else if (u.due_on === state.due_on) problems.push(`the action is already due ${u.due_on}`)
      if (!note) problems.push('a due date is moved only with the reason')
      break
    case 'done':
      if (state.status !== 'open') problems.push(state.status === 'needs_owner' ? 'that action has no owner yet; give it an owner and a due date first' : 'that action is already marked done, and waiting to be verified')
      if (!note) problems.push('the record of the work says what was done')
      break
    case 'verified':
    case 'not_verified':
      if (state.status !== 'awaiting_verification') problems.push('an action is verified once it is marked done')
      else if (state.done && state.done.by_name === u.by_name) problems.push(`the person who did the work does not verify it, and ${u.by_name} marked it done`)
      verifier()
      if (!note) problems.push(u.kind === 'verified' ? 'a verification says how it was checked' : 'a failed verification says what is still wrong')
      break
    case 'cancelled':
      verifier()
      if (!note) problems.push('a cancellation says why')
      break
  }
  return problems
}

/** Whether `name` may verify or cancel actions on `day`. */
export const mayVerify = (cfg: CorrectiveActions, name: string, day: string, designations: Designation[]) =>
  designations.some((d) => cfg.verified_by.includes(d.kind) && d.person_name === name && inForce(d, day))

/** The text of a board line for an action, or null where it needs none. */
export function actionLine(cfg: CorrectiveActions, a: ActionItem, today: string, timeZone = 'UTC'): { level: 'todo' | 'note'; text: string } | null {
  const s = actionState(a, today, timeZone)
  const what = `"${a.finding.trim().replace(/[.\s]+$/, '')}"`
  if (s.status === 'needs_owner') return { level: 'todo', text: `corrective action raised ${a.raised_on} by ${a.raised_by} has no owner yet: ${what}.` }
  if (s.status !== 'open') return null
  if (s.overdue_days !== null) {
    return { level: 'todo', text: `corrective action overdue ${s.overdue_days} day${s.overdue_days === 1 ? '' : 's'} (due ${s.due_on}, owner ${s.owner}${s.due_changes ? `, due date moved ${s.due_changes} time${s.due_changes === 1 ? '' : 's'}` : ''}): ${what}.` }
  }
  if (s.due_in_days !== null && s.due_in_days <= cfg.due_soon_days) {
    return { level: 'note', text: `corrective action due ${s.due_in_days === 0 ? 'today' : `in ${s.due_in_days} day${s.due_in_days === 1 ? '' : 's'}`} (owner ${s.owner}): ${what}.` }
  }
  return null
}
