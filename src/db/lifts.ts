import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import {
  ENTERED_HOW,
  type ChartRow,
  type EnteredHow,
  type LiftInputs,
  type LiftPlan,
  type LiftRecords,
  type LiftWorking,
  type LoadChart,
  type SetUpFor,
  approvalProblems,
  chartCheckProblems,
  chartRowProblems,
  liftWorking,
} from '../equipment/lifts.ts'
import { setUpAtSites } from '../equipment/mobile.ts'
import { dateIn } from '../export/dates.ts'
import type { Db } from './client.ts'
import { loadEquipmentFiles } from './equipment.ts'
import { asTenant, insert, loadDesignations, reading } from './held.ts'

/**
 * Load charts and lift plans, as the database holds them (migration 0011).
 * Each record is written once and sealed. What a record must say, and every
 * rule a plan is held to, is checked before it is written; a refusal writes
 * nothing.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
const owner = (scope: Scope) => ({ tenant_id: scope.tenant.tenant_id, vertical_id: scope.vertical.identity.vertical_id })
const at = (column: string) => `to_json(${column}) #>> '{}' as ${column.split('.').pop()}`
const zoneOf = (scope: Scope) => scope.tenant.time_zone ?? 'UTC'
const refuse = (problems: string[]): never => {
  throw new Error(`${problems.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join('; ')}. Nothing was recorded.`)
}

/** A refused plan, with the working that refused it, for the screen to show. */
export class LiftRefused extends Error {
  constructor(readonly working: LiftWorking) {
    super(`${working.problems.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join('; ')}. Nothing was recorded.`)
  }
}

function planning(scope: Scope) {
  const lp = scope.vertical.equipment_records?.lift_planning
  if (!lp) refuse([`${scope.vertical.identity.industry_name} keeps no lift plans`])
  return lp!
}

async function equipmentIdOf(db: Db, scope: Scope, number: string): Promise<string> {
  const [file] = await loadEquipmentFiles(db, scope.tenant.tenant_id, { equipment_numbers: [number] })
  if (!file) refuse([`there is no ${scope.vertical.equipment_records?.word.singular ?? 'equipment'} "${number}" on record`])
  return file!.id
}

/** Enters a crane's load chart, with all its rows, in one transaction. It is used in a plan only once a second person has checked it. */
export async function enterLoadChart(
  db: Db,
  scope: Scope,
  c: { equipment_number: string; title: string; source: string; entered_how: EnteredHow; rows: ChartRow[]; entered_by: string; recorded_by: string; now?: Date },
): Promise<string> {
  planning(scope)
  const problems: string[] = []
  if (!c.title?.trim()) problems.push('a load chart says which configuration it is for (boom, counterweight, outriggers or tracks, area of operation)')
  if (!c.source?.trim()) problems.push("a load chart says where it comes from (the manufacturer's chart, its number and page)")
  if (!(ENTERED_HOW as readonly string[]).includes(c.entered_how)) problems.push(`a load chart says how it was entered: ${ENTERED_HOW.join(' or ')}`)
  if (!c.entered_by?.trim()) problems.push('a load chart says who entered it')
  problems.push(...chartRowProblems(c.rows))
  if (problems.length) refuse(problems)
  const equipmentId = await equipmentIdOf(db, scope, c.equipment_number)
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, async () => {
    const id = await insert(db, 'load_chart', {
      ...owner(scope),
      equipment_id: equipmentId,
      title: c.title.trim(),
      source: c.source.trim(),
      entered_how: c.entered_how,
      entered_by: c.entered_by.trim(),
      entered_at: c.now?.toISOString(),
      recorded_by: c.recorded_by,
    })
    for (const r of c.rows) await insert(db, 'load_chart_row', { ...owner(scope), chart_id: id, boom_ft: r.boom_ft, radius_ft: r.radius_ft, capacity_lb: r.capacity_lb, recorded_by: c.recorded_by })
    return id
  })
}

/**
 * A second person's check of an entered chart against the manufacturer's.
 * Refused, with nothing written, when the chart is already checked, when the
 * person checking entered it, or is not designated to check charts that day,
 * or when a chart found not to match does not say where.
 */
export async function checkLoadChart(
  db: Db,
  scope: Scope,
  c: { chart_id: string; result: 'matches' | 'does_not_match'; note?: string; checked_by: string; checked_by_title?: string; recorded_by: string; now?: Date },
): Promise<string> {
  const lp = planning(scope)
  const { charts } = await loadLiftRecords(db, scope)
  const chart = charts.find((x) => x.id === c.chart_id)
  const problems = chartCheckProblems(lp, chart, { result: c.result, note: c.note, checked_by: c.checked_by, on: dateIn(zoneOf(scope), c.now ?? new Date()), at: c.now ?? new Date() }, await loadDesignations(db, scope.tenant.tenant_id))
  if (problems.length) refuse(problems)
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, () =>
    insert(db, 'load_chart_check', {
      ...owner(scope),
      chart_id: c.chart_id,
      result: c.result,
      note: c.note?.trim() || undefined,
      checked_by: c.checked_by,
      checked_by_title: c.checked_by_title?.trim() || undefined,
      checked_at: c.now?.toISOString(),
      recorded_by: c.recorded_by,
    }),
  )
}

/** The working of a plan, as it would be recorded, without recording anything. */
export async function previewLift(db: Db, scope: Scope, inputs: LiftInputs, now = new Date()): Promise<{ working: LiftWorking; chart: LoadChart | undefined }> {
  const lp = planning(scope)
  const { charts } = await loadLiftRecords(db, scope, { plans: false })
  const chart = charts.find((c) => c.id === inputs.chart_id)
  return { working: liftWorking(lp, chart, inputs, dateIn(zoneOf(scope), now), await setUpFor(db, scope, inputs.equipment_number)), chart }
}

/** For a crane set up at each site, the set-ups it may stand on; undefined for any other. */
export async function setUpFor(db: Db, scope: Scope, equipmentNumber: string): Promise<SetUpFor | undefined> {
  const cfg = scope.vertical.equipment_records
  if (!cfg?.setups || !equipmentNumber?.trim()) return undefined
  const [file] = await loadEquipmentFiles(db, scope.tenant.tenant_id, { equipment_numbers: [equipmentNumber.trim()] })
  return file && setUpAtSites(cfg, file.equipment.type) ? { supports: cfg.setups.supports } : undefined
}

/**
 * Records a lift plan, worked out against its chart. Refused, with nothing
 * written, when anything is missing or the plan breaks any rule: over the
 * chart, people over the share allowed, ground pressure over what the ground
 * bears, closer to a power line than allowed, an unchecked chart. The refusal
 * carries the working.
 */
export async function planLift(db: Db, scope: Scope, d: { inputs: LiftInputs; planned_by: string; attestation: string; recorded_by: string; now?: Date }): Promise<{ id: string; working: LiftWorking }> {
  const { working } = await previewLift(db, scope, d.inputs, d.now)
  if (!d.planned_by?.trim()) working.problems.push('a plan says who planned it')
  if (!d.attestation?.trim()) working.problems.push('a plan carries the statement its planner signs')
  if (working.problems.length) throw new LiftRefused(working)
  const equipmentId = await equipmentIdOf(db, scope, d.inputs.equipment_number)
  const { problems: _, ...results } = working
  const id = await asTenant(db, { tenant_id: scope.tenant.tenant_id }, () =>
    insert(db, 'lift_plan', {
      ...owner(scope),
      equipment_id: equipmentId,
      chart_id: d.inputs.chart_id,
      lift_date: d.inputs.lift_date,
      site: d.inputs.site.trim(),
      description: d.inputs.description.trim(),
      level: working.level,
      share: Math.round(working.share! * 1e6) / 1e6 || 1e-6,
      inputs: JSON.stringify(d.inputs),
      results: JSON.stringify(results),
      planned_by: d.planned_by.trim(),
      planned_at: d.now?.toISOString(),
      attestation: d.attestation.trim(),
      recorded_by: d.recorded_by,
    }),
  )
  return { id, working }
}

/**
 * Approves a plan. Refused, with nothing written, when it is already approved,
 * when the person approving planned it or is not designated to approve plans
 * that day, or when the day of the lift has passed.
 */
export async function approveLiftPlan(
  db: Db,
  scope: Scope,
  a: { plan_id: string; approved_by: string; approved_by_title?: string; note?: string; recorded_by: string; now?: Date },
): Promise<string> {
  const lp = planning(scope)
  const { plans } = await loadLiftRecords(db, scope)
  const plan = plans.find((p) => p.id === a.plan_id)
  const problems = approvalProblems(lp, plan, { approved_by: a.approved_by, on: dateIn(zoneOf(scope), a.now ?? new Date()), at: a.now ?? new Date() }, await loadDesignations(db, scope.tenant.tenant_id))
  if (problems.length) refuse(problems)
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, () =>
    insert(db, 'lift_plan_approval', {
      ...owner(scope),
      plan_id: a.plan_id,
      approved_by: a.approved_by,
      approved_by_title: a.approved_by_title?.trim() || undefined,
      note: a.note?.trim() || undefined,
      approved_at: a.now?.toISOString(),
      recorded_by: a.recorded_by,
    }),
  )
}

/** The company's load charts, each with its rows and check, and its lift plans (from `plans_from` on, or all), each with its approval. */
export async function loadLiftRecords(db: Db, scope: Scope, o: { plans_from?: string; plans?: boolean } = {}): Promise<LiftRecords> {
  return reading(db, { tenant_id: scope.tenant.tenant_id }, () => liftRecordsIn(db, scope.tenant.tenant_id, o))
}

/** The same, read inside a snapshot already begun: for a print that reads several kinds of record at one moment. */
export async function liftRecordsIn(db: Db, tenantId: string, o: { plans_from?: string; plans?: boolean } = {}): Promise<LiftRecords> {
  const charts = await db.query<Record<string, unknown>>(
    `select c.id::text as id, e.equipment_number, c.title, c.source, c.entered_how, c.entered_by, ${at('c.entered_at')}, ${at('c.recorded_at')}, c.recorded_by,
            k.id::text as k_id, k.result, k.note, k.checked_by, k.checked_by_title, to_json(k.checked_at) #>> '{}' as k_at, k.recorded_by as k_by
     from load_chart c join equipment e on e.tenant_id = c.tenant_id and e.id = c.equipment_id
     left join load_chart_check k on k.tenant_id = c.tenant_id and k.chart_id = c.id
     where c.tenant_id = $1 order by e.equipment_number, c.recorded_at, c.id`,
    [tenantId],
  )
  const rows = await db.query<{ chart_id: string; boom_ft: number; radius_ft: number; capacity_lb: number }>(
    'select chart_id::text as chart_id, boom_ft::float8 as boom_ft, radius_ft::float8 as radius_ft, capacity_lb from load_chart_row where tenant_id = $1 order by chart_id, boom_ft, radius_ft',
    [tenantId],
  )
  const plans =
    o.plans === false
      ? []
      : await db.query<Record<string, unknown>>(
          `select p.id::text as id, e.equipment_number, p.chart_id::text as chart_id, p.lift_date::text as lift_date, p.site, p.description, p.level, p.share::float8 as share,
                  p.inputs, p.results, p.planned_by, ${at('p.planned_at')}, p.attestation, ${at('p.recorded_at')}, p.recorded_by,
                  a.id::text as a_id, a.approved_by, a.approved_by_title, a.note as a_note, to_json(a.approved_at) #>> '{}' as a_at, a.recorded_by as a_by
           from lift_plan p join equipment e on e.tenant_id = p.tenant_id and e.id = p.equipment_id
           left join lift_plan_approval a on a.tenant_id = p.tenant_id and a.plan_id = p.id
           where p.tenant_id = $1 and ($2::date is null or p.lift_date >= $2::date) order by p.lift_date, p.recorded_at, p.id`,
          [tenantId, o.plans_from ?? null],
        )
  const rowsOf = new Map<string, ChartRow[]>()
  for (const r of rows) {
    const list = rowsOf.get(r.chart_id) ?? []
    list.push({ boom_ft: Number(r.boom_ft), radius_ft: Number(r.radius_ft), capacity_lb: Number(r.capacity_lb) })
    rowsOf.set(r.chart_id, list)
  }
  const json = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T
  return {
    charts: charts.map(
      (c): LoadChart => ({
        id: c.id as string,
        equipment_number: c.equipment_number as string,
        title: c.title as string,
        source: c.source as string,
        entered_how: c.entered_how as EnteredHow,
        entered_by: c.entered_by as string,
        entered_at: c.entered_at as string,
        recorded_at: c.recorded_at as string,
        recorded_by: c.recorded_by as string,
        rows: rowsOf.get(c.id as string) ?? [],
        check: c.k_id
          ? { id: c.k_id as string, result: c.result as 'matches' | 'does_not_match', note: (c.note as string | null) ?? null, checked_by: c.checked_by as string, checked_by_title: (c.checked_by_title as string | null) ?? null, checked_at: c.k_at as string, recorded_by: c.k_by as string }
          : null,
      }),
    ),
    plans: plans.map(
      (p): LiftPlan => ({
        id: p.id as string,
        equipment_number: p.equipment_number as string,
        chart_id: p.chart_id as string,
        lift_date: p.lift_date as string,
        site: p.site as string,
        description: p.description as string,
        level: p.level as 'standard' | 'critical',
        share: Number(p.share),
        inputs: json(p.inputs),
        results: json(p.results),
        planned_by: p.planned_by as string,
        planned_at: p.planned_at as string,
        attestation: p.attestation as string,
        recorded_at: p.recorded_at as string,
        recorded_by: p.recorded_by as string,
        approval: p.a_id
          ? { id: p.a_id as string, approved_by: p.approved_by as string, approved_by_title: (p.approved_by_title as string | null) ?? null, note: (p.a_note as string | null) ?? null, approved_at: p.a_at as string, recorded_by: p.a_by as string }
          : null,
      }),
    ),
  }
}
