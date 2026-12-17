import { loadAi } from '../db/ai.ts'
import type { ChartReading } from '../ai/tasks.ts'
import { loadEquipmentFiles } from '../db/equipment.ts'
import { loadDesignations } from '../db/held.ts'
import { LiftRefused, approveLiftPlan, checkLoadChart, enterLoadChart, loadLiftRecords, planLift, previewLift, setUpFor } from '../db/lifts.ts'
import { loadMobileRecords } from '../db/mobile.ts'
import { setupOn } from '../equipment/mobile.ts'
import { type LiftInputs, type LiftWorking, POWER_LINE_OPTIONS, SUPPORTS, designationWord, setupAgainstPlan, mayApprove, mayCheckCharts, parseChartRows } from '../equipment/lifts.ts'
import { HttpError, redirect, send } from './http.ts'
import type { FieldContext } from './field-routes.ts'
import { LIFT_ATTEST, chartNewPage, chartPage, liftNewPage, liftPage, liftsPage } from './lift-pages.ts'

/**
 * The routes of the lift planning screens. Who may do what:
 *
 *   anyone signed in   see the lifts planned, each plan with its working, and
 *                      the load charts
 *   manager, inspector enter a load chart, plan a lift; check a chart (the
 *                      rules ask a designated person other than the one who
 *                      entered it); approve a plan (a designated person other
 *                      than its planner)
 */

const DONE: Record<string, string> = {
  chart: "Load chart entered. A second person checks it against the manufacturer's chart before any plan uses it.",
  checked: 'Check recorded.',
  planned: 'Plan recorded.',
  approved: 'Plan approved.',
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const number = (text: string | undefined) => (text && text.trim() !== '' ? Number(text.trim().replaceAll(',', '')) : undefined)
const clean = (text: string | undefined) => (text?.trim() ? text.trim() : undefined)

/** A plan's inputs from its form. Numbers left empty are left out; the rules say which are needed. */
function inputsFrom(f: Record<string, string>, equipment_number: string): LiftInputs {
  return {
    equipment_number,
    chart_id: f.chart_id ?? '',
    lift_date: f.lift_date ?? '',
    site: f.site ?? '',
    description: f.description ?? '',
    load_lb: number(f.load_lb) ?? 0,
    rigging_lb: number(f.rigging_lb) ?? 0,
    hook_block_lb: number(f.hook_block_lb) ?? 0,
    other_lb: number(f.other_lb),
    other_label: clean(f.other_label),
    boom_ft: number(f.boom_ft) ?? 0,
    radius_ft: number(f.radius_ft) ?? 0,
    personnel: f.personnel === 'yes',
    multi_crane: f.multi_crane === 'yes',
    support: (SUPPORTS as readonly string[]).includes(f.support ?? '') ? (f.support as LiftInputs['support']) : ('' as LiftInputs['support']),
    support_load_lb: number(f.support_load_lb),
    support_load_source: clean(f.support_load_source),
    crane_weight_lb: number(f.crane_weight_lb),
    mat_length_ft: number(f.mat_length_ft),
    mat_width_ft: number(f.mat_width_ft),
    allowable_psf: number(f.allowable_psf),
    allowable_source: clean(f.allowable_source),
    power_lines: (POWER_LINE_OPTIONS as readonly string[]).includes(f.power_lines ?? '') ? (f.power_lines as LiftInputs['power_lines']) : ('' as LiftInputs['power_lines']),
    line_kv: number(f.line_kv),
    utility_confirmed_by: clean(f.utility_confirmed_by),
    closest_ft: number(f.closest_ft),
    measures: clean(f.measures),
    setup_support: clean(f.setup_support),
    counterweight_lb: number(f.counterweight_lb),
  }
}

export async function liftRoute(c: FieldContext): Promise<boolean> {
  const { db, p, s, url, method, path, body, res } = c
  const lp = p.vertical.equipment_records?.lift_planning
  if (!lp) return false
  const f = body.fields
  const me = s.account.display_name
  const done = DONE[url.searchParams.get('done') ?? '']
  const mustBeStaff = (what: string) => {
    if (!c.staff) throw new HttpError(403, `${what} is for managers and inspectors.`)
  }
  const designations = () => loadDesignations(db, p.tenant.tenant_id)

  if (method === 'GET' && path === '/lifts') {
    const lifts = await loadLiftRecords(db, p, { plans_from: c.today })
    send(res, 200, liftsPage(c.frame('Lifts', 'lifts'), { ...lifts, today: c.today, canPlan: c.staff, done }))
    return true
  }

  // ── charts ──────────────────────────────────────────────────────────────────
  if (path === '/charts/new') {
    mustBeStaff('Entering a load chart')
    const cranes = (await loadEquipmentFiles(db, p.tenant.tenant_id)).map((e) => e.equipment.number).sort()
    // Rows the AI read from a photo, for the person to check and enter. Only an answer that was shown is used.
    const aiId = method === 'POST' ? f.ai : url.searchParams.get('ai')
    const reading = aiId && /^[0-9a-f-]{36}$/i.test(aiId) ? (await loadAi<ChartReading>(db, p, { id: aiId }))[0] : undefined
    const read = reading && reading.task === 'chart_reading' && reading.outcome === 'shown' && reading.output ? { ...reading, output: reading.output } : undefined
    if (aiId && !read) throw new HttpError(404, 'There is no such chart reading.')
    const fromAi: Record<string, string> = read
      ? { ai: read.id, equipment_number: (read.input.facts as { crane?: string }).crane ?? '', title: read.output.configuration, rows: read.output.rows.map((r) => `${r.boom_ft} ${r.radius_ft} ${r.capacity_lb}`).join('\n') }
      : {}
    const view = (status: number, o: { error?: string; values?: Record<string, string> } = {}) =>
      send(res, status, chartNewPage(c.frame('Enter a load chart', 'lifts'), { cranes, values: { equipment_number: url.searchParams.get('crane') ?? '', ...fromAi }, read: read ? { id: read.id, unreadable: read.output.unreadable, notes: read.output.notes, row_problems: read.output.row_problems ?? [] } : undefined, ...o }))
    if (method === 'GET') return view(200), true
    if (method === 'POST') {
      let id: string
      try {
        if (f.attest !== 'yes') throw new Error('Confirm the statement at the end of the form. Nothing was recorded.')
        const parsed = parseChartRows(f.rows ?? '')
        if (parsed.problems.length) throw new Error(`${parsed.problems.map((x, i) => (i === 0 ? x.charAt(0).toUpperCase() + x.slice(1) : x)).join('; ')}. Nothing was recorded.`)
        id = await enterLoadChart(db, p, { equipment_number: f.equipment_number ?? '', title: f.title ?? '', source: f.source ?? '', entered_how: read ? 'read_by_ai' : 'by_hand', rows: parsed.rows, entered_by: me, recorded_by: me, now: c.now() })
      } catch (e) {
        return view(422, { error: (e as Error).message, values: f }), true
      }
      redirect(res, `/charts/${id}?done=chart`)
      return true
    }
  }

  const chartAt = /^\/charts\/([^/]+)(\/check)?$/.exec(path)
  if (chartAt) {
    const id = chartAt[1]!
    if (!UUID.test(id)) throw new HttpError(404, 'There is no such load chart.')
    const view = async (status: number, o: { error?: string; done?: string; values?: Record<string, string> } = {}) => {
      const chart = (await loadLiftRecords(db, p, { plans: false })).charts.find((x) => x.id === id)
      if (!chart) throw new HttpError(404, 'There is no such load chart.')
      const designated = mayCheckCharts(lp, me, c.today, await designations())
      const canCheck = c.staff && designated && chart.entered_by !== me
      const whyNot = !c.staff ? null : chart.entered_by === me ? 'You entered this chart; a second person checks it.' : !designated ? `A chart is checked by a person designated as ${lp.chart_checked_by.map(designationWord).join(' or ')}.` : null
      send(res, status, chartPage(c.frame(`${chart.equipment_number} load chart`, 'lifts'), { chart, lp, canCheck, whyNot, ...o }))
    }
    if (method === 'GET' && !chartAt[2]) return (await view(200, { done })), true
    if (method === 'POST' && chartAt[2]) {
      mustBeStaff('Checking a load chart')
      try {
        if (f.attest !== 'yes') throw new Error('Confirm the statement at the end of the form. Nothing was recorded.')
        await checkLoadChart(db, p, { chart_id: id, result: f.result as 'matches' | 'does_not_match', note: f.note, checked_by: me, recorded_by: me, now: c.now() })
      } catch (e) {
        return (await view(422, { error: (e as Error).message, values: f })), true
      }
      redirect(res, `/charts/${id}?done=checked`)
      return true
    }
  }

  // ── plans ───────────────────────────────────────────────────────────────────
  if (path === '/lifts/new') {
    mustBeStaff('Planning a lift')
    const { charts } = await loadLiftRecords(db, p, { plans: false })
    const view = (status: number, o: { error?: string; values?: Record<string, string>; preview?: LiftWorking } = {}) =>
      send(res, status, liftNewPage(c.frame('Plan a lift', 'lifts'), { charts, lp, values: { lift_date: c.today, ...(o.values ?? {}) }, error: o.error, preview: o.preview, supports: p.vertical.equipment_records?.setups?.supports }))
    if (method === 'GET') return view(200), true
    if (method === 'POST') {
      const chart = charts.find((x) => x.id === f.chart_id)
      const inputs = inputsFrom(f, chart?.equipment_number ?? '')
      if (f.do !== 'record') {
        const { working } = await previewLift(db, p, inputs, c.now())
        return view(200, { values: f, preview: working }), true
      }
      let id: string
      try {
        if (f.attest !== 'yes') {
          const { working } = await previewLift(db, p, inputs, c.now())
          return view(422, { error: 'Confirm the statement before recording the plan. Nothing was recorded.', values: f, preview: working }), true
        }
        id = (await planLift(db, p, { inputs, planned_by: me, attestation: LIFT_ATTEST.plan, recorded_by: me, now: c.now() })).id
      } catch (e) {
        return view(422, { error: (e as Error).message, values: f, preview: e instanceof LiftRefused ? e.working : undefined }), true
      }
      redirect(res, `/lifts/${id}?done=planned`)
      return true
    }
  }

  const planAt = /^\/lifts\/([^/]+)(\/approve)?$/.exec(path)
  if (planAt) {
    const id = planAt[1]!
    if (!UUID.test(id)) throw new HttpError(404, 'There is no such lift plan.')
    const view = async (status: number, o: { error?: string; done?: string; values?: Record<string, string> } = {}) => {
      const lifts = await loadLiftRecords(db, p)
      const plan = lifts.plans.find((x) => x.id === id)
      if (!plan) throw new HttpError(404, 'There is no such lift plan.')
      const designated = mayApprove(lp, me, c.today, await designations())
      const canApprove = c.staff && designated && plan.planned_by !== me && plan.lift_date >= c.today
      const whyNot = !c.staff
        ? null
        : plan.planned_by === me
          ? 'You planned this lift; a plan is approved by someone else.'
          : !designated
            ? `A plan is approved by a person designated as ${lp.critical.approved_by.map(designationWord).join(' or ')}.`
            : plan.lift_date < c.today
              ? 'The day of the lift has passed.'
              : null
      // The set-up in place on the day of the lift, held to the set-up the plan was worked out for.
      const setUp = lp.set_up_as_planned ? await setUpFor(db, p, plan.equipment_number) : undefined
      const match = setUp
        ? setupAgainstPlan(lp, setUp.supports, plan, setupOn(await loadMobileRecords(db, p, { equipment_numbers: [plan.equipment_number] }), plan.equipment_number, plan.lift_date), p.tenant.time_zone ?? 'UTC')
        : null
      send(res, status, liftPage(c.frame(plan.description, 'lifts'), { plan, chart: lifts.charts.find((x) => x.id === plan.chart_id), lp, canApprove, whyNot, match, canSetUp: true, ...o }))
    }
    if (method === 'GET' && !planAt[2]) return (await view(200, { done })), true
    if (method === 'POST' && planAt[2]) {
      mustBeStaff('Approving a lift plan')
      try {
        if (f.attest !== 'yes') throw new Error('Confirm the statement at the end of the form. Nothing was recorded.')
        await approveLiftPlan(db, p, { plan_id: id, approved_by: me, note: f.note, recorded_by: me, now: c.now() })
      } catch (e) {
        return (await view(422, { error: (e as Error).message, values: f })), true
      }
      redirect(res, `/lifts/${id}?done=approved`)
      return true
    }
  }
  return false
}
