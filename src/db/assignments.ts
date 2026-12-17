import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { type Assignment, type Board, checkRole, morningBoard } from '../equipment/board.ts'
import type { Db } from './client.ts'
import { loadEquipmentFiles } from './equipment.ts'
import { loadFieldRecords } from './field.ts'
import { loadActions } from './actions.ts'
import { loadMobileRecords } from './mobile.ts'
import { loadBriefingRecords } from './briefings.ts'
import { loadLiftRecords } from './lifts.ts'
import { asTenant, insert, loadCertificationFiles, reading } from './held.ts'

/**
 * The day's crane assignments, as the database holds them, and the morning
 * board read from them.
 *
 * An assignment is refused, with nothing written, when the role is not one
 * the configuration names, the crane or the person is not on record, or the
 * person is not certified for that role on that type of crane on that day by
 * the records as they stand. A crane that is out of service may still be
 * assigned (it may be repaired by then); the board shows it as a stop until
 * it is.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
const owner = (scope: Scope) => ({ tenant_id: scope.tenant.tenant_id, vertical_id: scope.vertical.identity.vertical_id })
const at = (column: string) => `to_json(${column}) #>> '{}' as ${column.split('.').pop()}`
const refuse = (problems: string[]): never => {
  throw new Error(`${problems.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join('; ')}. Nothing was recorded.`)
}
const DAY = /^\d{4}-\d{2}-\d{2}$/

export interface AssignmentDraft {
  work_date: string
  equipment_number: string
  worker_number: string
  role: string
  site?: string
  note?: string
  recorded_by: string
}

export async function assignCrane(db: Db, scope: Scope, d: AssignmentDraft): Promise<string> {
  const tenantId = scope.tenant.tenant_id
  if (!DAY.test(d.work_date)) refuse([`"${d.work_date}" is not a day (YYYY-MM-DD)`])
  if (!d.recorded_by?.trim()) refuse(['the record says who made it'])
  const [equipment] = await loadEquipmentFiles(db, tenantId, { equipment_numbers: [d.equipment_number] })
  if (!equipment) refuse([`there is no ${scope.vertical.equipment_records?.word.singular ?? 'equipment'} "${d.equipment_number}" on record`])
  const [person] = await loadCertificationFiles(db, tenantId, { worker_numbers: [d.worker_number] })
  const roster = await reading(db, { tenant_id: tenantId }, () =>
    db.query<{ id: string; display_name: string }>('select id::text as id, display_name from worker where tenant_id = $1 and worker_number = $2', [tenantId, d.worker_number]),
  )
  if (!roster[0]) refuse([`there is no one numbered "${d.worker_number}" on the roster`])
  const check = checkRole(scope.vertical, d.role, equipment!.equipment.type, person, d.work_date)
  if (check.problem) refuse([`${roster[0]!.display_name} (${d.worker_number}) cannot be assigned as ${d.role.replaceAll('_', ' ')} on ${d.equipment_number}: ${check.problem}`])
  const same = (await loadAssignments(db, tenantId, { from: d.work_date, to: d.work_date })).find(
    (a) => !a.cancelled && a.equipment_number === d.equipment_number && a.worker_number === d.worker_number && a.role === d.role,
  )
  if (same) refuse([`${roster[0]!.display_name} is already assigned as ${d.role.replaceAll('_', ' ')} on ${d.equipment_number} on ${d.work_date}`])
  return asTenant(db, { tenant_id: tenantId }, () =>
    insert(db, 'crane_assignment', {
      ...owner(scope),
      work_date: d.work_date,
      equipment_id: equipment!.id,
      worker_id: roster[0]!.id,
      role: d.role,
      site: d.site?.trim() || undefined,
      note: d.note?.trim() || undefined,
      recorded_by: d.recorded_by,
    }),
  )
}

/** Takes an assignment back. The assignment stays on record; this says it no longer holds, and why. */
export async function cancelAssignment(db: Db, scope: Scope, c: { assignment_id: string; reason: string; recorded_by: string }): Promise<string> {
  if (!c.reason?.trim()) refuse(['a cancellation says why'])
  const tenantId = scope.tenant.tenant_id
  const found = await reading(db, { tenant_id: tenantId }, () =>
    db.query<{ cancelled: boolean }>(
      `select exists (select 1 from crane_assignment_cancellation x where x.tenant_id = a.tenant_id and x.assignment_id = a.id) as cancelled
       from crane_assignment a where a.tenant_id = $1 and a.id::text = $2`,
      [tenantId, c.assignment_id],
    ),
  )
  if (!found[0]) refuse(['there is no such assignment'])
  if (found[0]!.cancelled) refuse(['that assignment is already cancelled'])
  return asTenant(db, { tenant_id: tenantId }, () => insert(db, 'crane_assignment_cancellation', { ...owner(scope), assignment_id: c.assignment_id, reason: c.reason.trim(), recorded_by: c.recorded_by }))
}

export async function loadAssignments(db: Db, tenantId: string, range: { from: string; to: string }): Promise<Assignment[]> {
  const rows = await reading(db, { tenant_id: tenantId }, () =>
    db.query<Record<string, unknown>>(
      `select a.id::text as id, a.work_date::text as work_date, e.equipment_number, w.worker_number, w.display_name as worker_name, a.role, a.site, a.note,
              a.recorded_by, ${at('a.recorded_at')}, x.reason as cancel_reason, x.recorded_by as cancel_by, to_json(x.recorded_at) #>> '{}' as cancel_at
       from crane_assignment a
       join equipment e on e.tenant_id = a.tenant_id and e.id = a.equipment_id
       join worker w on w.tenant_id = a.tenant_id and w.id = a.worker_id
       left join crane_assignment_cancellation x on x.tenant_id = a.tenant_id and x.assignment_id = a.id
       where a.tenant_id = $1 and a.work_date between $2::date and $3::date
       order by a.work_date, e.equipment_number, a.recorded_at, a.id`,
      [tenantId, range.from, range.to],
    ),
  )
  return rows.map((r) => ({
    id: r.id as string,
    work_date: r.work_date as string,
    equipment_number: r.equipment_number as string,
    worker_number: r.worker_number as string,
    worker_name: r.worker_name as string,
    role: r.role as string,
    site: (r.site as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    recorded_at: r.recorded_at as string,
    recorded_by: r.recorded_by as string,
    cancelled: r.cancel_reason ? { reason: r.cancel_reason as string, recorded_at: r.cancel_at as string, recorded_by: r.cancel_by as string } : null,
  }))
}

/** The morning board for `day`, read from everything on record. */
export async function loadBoard(db: Db, scope: Scope, day: string): Promise<Board> {
  const tenantId = scope.tenant.tenant_id
  const [equipment, people, assignments] = [await loadEquipmentFiles(db, tenantId), await loadCertificationFiles(db, tenantId), await loadAssignments(db, tenantId, { from: day, to: day })]
  const field = await loadFieldRecords(db, scope, { readings_from: day })
  const lifts = scope.vertical.equipment_records?.lift_planning ? await loadLiftRecords(db, scope, { plans_from: day }) : undefined
  const cfg = scope.vertical.equipment_records
  const briefings = cfg?.lift_briefing ? await loadBriefingRecords(db, scope, { from: day, to: day }) : undefined
  const actions = cfg?.corrective_actions ? await loadActions(db, scope) : undefined
  const mobile = cfg?.setups || cfg?.devices ? await loadMobileRecords(db, scope) : undefined
  return morningBoard(scope.vertical, day, { equipment, people, assignments, field, lifts, briefings, actions, mobile })
}
