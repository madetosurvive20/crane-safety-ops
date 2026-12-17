import type { Designation } from '../compliance/records.ts'
import { inForce } from '../compliance/records.ts'
import type { EquipmentRecords } from '../config/schema.ts'
import { printTime } from '../export/dates.ts'
import { type CraneSetup, sameSite } from './mobile.ts'

/**
 * Load charts and lift plans.
 *
 * A load chart is entered from the manufacturer's chart: rows of boom (or jib)
 * length, radius and rated capacity, for one configuration of one crane. It is
 * used in a plan only once a second person, designated to, has checked it
 * against the manufacturer's chart and found that it matches. The rows may be
 * typed or, later, read from a scan by AI. The check by a person is the same
 * either way.
 *
 * A lift plan is worked out here, with the working shown, by fixed rules:
 *
 *   - the total load is everything the crane holds up: the load, the rigging,
 *     the hook block, and anything else the chart says to deduct, each entered;
 *   - the capacity is read from the chart and never interpolated. A radius
 *     between two listed radii is read at the next one out. A boom length
 *     between two listed lengths is read at both lengths on either side, and
 *     the lower capacity is used. A boom or radius outside the chart cannot be
 *     planned;
 *   - a load over the chart cannot be planned. A load of people over the
 *     share the rule allows cannot be planned. A load at or over the company's
 *     critical share, or hoisting people, or with more than one crane, or near
 *     power lines, makes the lift critical, and a critical lift is approved
 *     by a designated person other than its planner before it is made;
 *   - the ground: the highest load on one support (the manufacturer's figure,
 *     or for outriggers an estimate, shown as one) over the area of the mat
 *     under it, against what the ground is known to bear and how that is known.
 *     A pressure over what the ground bears cannot be planned;
 *   - power lines: the clearance the rule asks, from the line's voltage, against
 *     the closest the crane, load line or load is planned to come. Closer than
 *     that cannot be planned;
 *   - the set-up: for a crane set up at each site, the plan says the set-up its
 *     chart is read for, the support and the counterweight, beside the mats
 *     its ground figure uses. On the day of the lift the set-up recorded at the
 *     site is held to it (`setupAgainstPlan`): another support or counterweight,
 *     or smaller mats, and the lift is not made on that set-up. A site written
 *     differently is for a person to confirm.
 *
 * Nothing here decides that a lift may be made. It shows the arithmetic and
 * which rule each figure is held to; a person plans, and a person approves.
 */

type LiftPlanning = NonNullable<EquipmentRecords['lift_planning']>

export interface ChartRow {
  boom_ft: number
  radius_ft: number
  capacity_lb: number
}

export const ENTERED_HOW = ['by_hand', 'read_by_ai'] as const
export type EnteredHow = (typeof ENTERED_HOW)[number]
export const ENTERED_HOW_TITLES: Readonly<Record<EnteredHow, string>> = { by_hand: 'typed in by hand', read_by_ai: 'read from a scan by AI' }

export interface ChartCheck {
  id: string
  result: 'matches' | 'does_not_match'
  note: string | null
  checked_by: string
  checked_by_title: string | null
  checked_at: string
  recorded_by: string
}

export interface LoadChart {
  id: string
  equipment_number: string
  title: string
  source: string
  entered_how: EnteredHow
  entered_by: string
  entered_at: string
  recorded_at: string
  recorded_by: string
  rows: ChartRow[]
  check: ChartCheck | null
}

export const LIMITS = { rows: 2000, boom_ft: 2000, radius_ft: 1000, capacity_lb: 10_000_000, load_lb: 10_000_000 } as const

export const lb = (n: number) => `${Math.round(n).toLocaleString('en-US')} lb`
export const ft = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(1)} ft`
/** A share in tenths of a percent, rounded up: 100.04% is shown as 100.1%, never as 100.0%. */
export const tenths = (share: number) => Math.ceil(share * 1000 - 1e-9)
export const pct = (share: number) => `${(tenths(share) / 10).toFixed(1)}%`
const psf = (n: number) => `${Math.round(n).toLocaleString('en-US')} lb per sq ft`

/**
 * The rows of a chart from text: one row a line, boom length, radius and
 * capacity, separated by commas, tabs, semicolons or spaces. Blank lines and
 * lines starting with # are skipped. A number is written without thousands
 * separators, so that "18,400" is never read as two numbers.
 */
export function parseChartRows(text: string): { rows: ChartRow[]; problems: string[] } {
  const rows: ChartRow[] = []
  const problems: string[] = []
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    const parts = line.split(/[\s,;]+/).filter(Boolean)
    const nums = parts.map(Number)
    if (parts.length !== 3 || nums.some((n) => !Number.isFinite(n))) {
      problems.push(`line ${i + 1} ("${line.slice(0, 40)}") is not three numbers: boom length, radius and capacity, with no thousands separators`)
      return
    }
    rows.push({ boom_ft: nums[0]!, radius_ft: nums[1]!, capacity_lb: nums[2]! })
  })
  return { rows, problems }
}

/** What is wrong with the rows of a chart: none, too many, out of range, a row given twice, or a capacity that rises as the radius grows (an entry error). */
export function chartRowProblems(rows: ChartRow[]): string[] {
  const problems: string[] = []
  if (!rows.length) problems.push('a load chart has at least one row')
  if (rows.length > LIMITS.rows) problems.push(`a load chart has at most ${LIMITS.rows} rows, and ${rows.length} were given`)
  const seen = new Set<string>()
  for (const r of rows) {
    const which = `the row ${ft(r.boom_ft)} boom, ${ft(r.radius_ft)} radius`
    if (!(r.boom_ft > 0 && r.boom_ft <= LIMITS.boom_ft)) problems.push(`${which}: a boom length is more than 0 and at most ${LIMITS.boom_ft} ft`)
    if (!(r.radius_ft > 0 && r.radius_ft <= LIMITS.radius_ft)) problems.push(`${which}: a radius is more than 0 and at most ${LIMITS.radius_ft} ft`)
    if (!(Number.isInteger(r.capacity_lb) && r.capacity_lb > 0 && r.capacity_lb <= LIMITS.capacity_lb)) problems.push(`${which}: a capacity is a whole number of pounds, more than 0 and at most ${LIMITS.capacity_lb.toLocaleString('en-US')}`)
    const key = `${r.boom_ft}|${r.radius_ft}`
    if (seen.has(key)) problems.push(`${which} is given twice`)
    seen.add(key)
  }
  for (const boom of [...new Set(rows.map((r) => r.boom_ft))]) {
    const at = rows.filter((r) => r.boom_ft === boom).sort((a, b) => a.radius_ft - b.radius_ft)
    for (let i = 1; i < at.length; i++) {
      if (at[i]!.capacity_lb > at[i - 1]!.capacity_lb) {
        problems.push(`at ${ft(boom)} boom the capacity rises from ${lb(at[i - 1]!.capacity_lb)} at ${ft(at[i - 1]!.radius_ft)} to ${lb(at[i]!.capacity_lb)} at ${ft(at[i]!.radius_ft)}; capacity does not rise as the radius grows, so check the entry against the manufacturer's chart`)
      }
    }
  }
  return problems
}

export interface CapacityReading {
  capacity_lb: number | null
  /** The rows the capacity was read from. */
  used: ChartRow[]
  working: string[]
  problem: string | null
}

/** The capacity for a boom length and radius, read from the chart by the rules above, with the working. */
export function chartCapacity(rows: ChartRow[], boom_ft: number, radius_ft: number): CapacityReading {
  const fail = (problem: string, working: string[] = []): CapacityReading => ({ capacity_lb: null, used: [], working, problem })
  const lengths = [...new Set(rows.map((r) => r.boom_ft))].sort((a, b) => a - b)
  if (!lengths.length) return fail('the chart has no rows')
  if (boom_ft < lengths[0]! || boom_ft > lengths.at(-1)!) return fail(`a boom length of ${ft(boom_ft)} is outside the chart, which lists ${ft(lengths[0]!)} to ${ft(lengths.at(-1)!)}`)
  const bounding = lengths.includes(boom_ft) ? [boom_ft] : [lengths.filter((l) => l < boom_ft).at(-1)!, lengths.find((l) => l > boom_ft)!]
  const working: string[] = []
  if (bounding.length === 2) working.push(`A boom length of ${ft(boom_ft)} lies between ${ft(bounding[0]!)} and ${ft(bounding[1]!)} on the chart; both are read and the lower capacity is used.`)
  const used: ChartRow[] = []
  for (const length of bounding) {
    const at = rows.filter((r) => r.boom_ft === length).sort((a, b) => a.radius_ft - b.radius_ft)
    if (radius_ft < at[0]!.radius_ft) return fail(`a radius of ${ft(radius_ft)} is closer in than the chart lists at ${ft(length)} boom (from ${ft(at[0]!.radius_ft)})`, working)
    const row = at.find((r) => r.radius_ft >= radius_ft)
    if (!row) return fail(`a radius of ${ft(radius_ft)} is beyond the chart at ${ft(length)} boom (to ${ft(at.at(-1)!.radius_ft)})`, working)
    working.push(
      row.radius_ft === radius_ft
        ? `At ${ft(length)} boom and ${ft(radius_ft)} radius the chart gives ${lb(row.capacity_lb)}.`
        : `At ${ft(length)} boom, a radius of ${ft(radius_ft)} is read at ${ft(row.radius_ft)}, the next radius out on the chart: ${lb(row.capacity_lb)}.`,
    )
    used.push(row)
  }
  const capacity = Math.min(...used.map((r) => r.capacity_lb))
  working.push(`Capacity used: ${lb(capacity)}. No value is interpolated.`)
  return { capacity_lb: capacity, used, working, problem: null }
}

// ── power lines ─────────────────────────────────────────────────────────────

export const POWER_LINE_OPTIONS = ['none_in_reach', 'deenergized', 'clearance', 'table_a'] as const
export type PowerLineOption = (typeof POWER_LINE_OPTIONS)[number]
export const POWER_LINE_TITLES: Readonly<Record<PowerLineOption, string>> = {
  none_in_reach: 'No power line within 20 ft of the work zone (50 ft for a line over 350 kV)',
  deenergized: 'The line is de-energized and visibly grounded at the worksite, as the utility confirms',
  clearance: 'Kept 20 ft from the line (50 ft over 350 kV, or where the voltage is not confirmed)',
  table_a: 'Kept to the Table A distance for the voltage the utility confirms',
}

/** Table A: the voltage up to which each minimum clearance applies, in kV and feet. Over 1,000 kV the distance is set by the utility or a registered professional engineer. */
export const TABLE_A: readonly { up_to_kv: number; feet: number }[] = [
  { up_to_kv: 50, feet: 10 },
  { up_to_kv: 200, feet: 15 },
  { up_to_kv: 350, feet: 20 },
  { up_to_kv: 500, feet: 25 },
  { up_to_kv: 750, feet: 35 },
  { up_to_kv: 1000, feet: 45 },
]

// ── the plan ────────────────────────────────────────────────────────────────

export const SUPPORTS = ['outriggers', 'crawler_tracks', 'fixed_base'] as const
export type Support = (typeof SUPPORTS)[number]
export const SUPPORT_TITLES: Readonly<Record<Support, string>> = { outriggers: 'Outriggers', crawler_tracks: 'Crawler tracks', fixed_base: 'Fixed base (tower crane foundation)' }

/** What a lift plan says, as entered. Weights in pounds, lengths in feet. */
export interface LiftInputs {
  equipment_number: string
  chart_id: string
  lift_date: string
  site: string
  description: string
  load_lb: number
  rigging_lb: number
  hook_block_lb: number
  other_lb?: number
  other_label?: string
  boom_ft: number
  /** The greatest radius the load reaches during the lift. */
  radius_ft: number
  personnel: boolean
  /** More than one crane holds the load; `load_lb` is this crane's share, from the plan's own calculation. */
  multi_crane: boolean
  support: Support
  /** The highest load on one support, from the manufacturer or lift-planning software. */
  support_load_lb?: number
  support_load_source?: string
  /** For an estimate of the highest outrigger load, where the figure above is not given: the crane's weight as rigged. */
  crane_weight_lb?: number
  mat_length_ft?: number
  mat_width_ft?: number
  allowable_psf?: number
  allowable_source?: string
  power_lines: PowerLineOption
  line_kv?: number
  /** Who at the utility confirmed the voltage, or that the line is de-energized and grounded. */
  utility_confirmed_by?: string
  closest_ft?: number
  /** What keeps the crane at the distance: the planning meeting, a spotter, warning lines, a range limiter. */
  measures?: string
  /** For a crane set up at each site: the set-up the load chart is read for (one of `setups.supports`). */
  setup_support?: string
  /** For a crane set up at each site: the counterweight the load chart is read for, in pounds; 0 where it carries none. */
  counterweight_lb?: number
}

/** The set-ups a crane set up at each site may stand on, given to the working of its plans; none for a crane that is not set up at each site. */
export type SetUpFor = { supports: readonly { id: string; title: string; ground?: 'outriggers' | 'crawler_tracks' }[] }

export interface WorkingSection {
  heading: string
  lines: string[]
}

export interface LiftWorking {
  /** Why the plan cannot be recorded: something missing, or a rule it breaks. Empty when it can. */
  problems: string[]
  /** Worth knowing before the lift; none stops it. */
  cautions: string[]
  critical_reasons: string[]
  level: 'standard' | 'critical'
  total_lb: number | null
  capacity_lb: number | null
  share: number | null
  ground: { pressure_psf: number; share: number; estimated: boolean } | null
  power: { required_ft: number | null; closest_ft: number | null } | null
  working: WorkingSection[]
}

const positive = (n: number | undefined) => typeof n === 'number' && Number.isFinite(n) && n > 0
const weight = (n: number | undefined) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= LIMITS.load_lb
const filled = (s: string | undefined) => !!s?.trim()

/**
 * The working of a lift plan against a chart. `today` is the day the plan is
 * made, in the company's time zone. Everything wrong is reported at once.
 */
export function liftWorking(lp: LiftPlanning, chart: LoadChart | undefined, d: LiftInputs, today: string, setUp?: SetUpFor): LiftWorking {
  const problems: string[] = []
  const cautions: string[] = []
  const critical: string[] = []
  const working: WorkingSection[] = []
  let total: number | null = null
  let capacity: number | null = null
  let share: number | null = null
  let ground: LiftWorking['ground'] = null
  let power: LiftWorking['power'] = null

  // What the plan is.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.lift_date ?? '')) problems.push('a plan gives the day of the lift')
  else if (d.lift_date < today) problems.push(`a plan is made before its lift, and ${d.lift_date} has passed`)
  if (!filled(d.description)) problems.push('a plan says what is lifted')
  if (!filled(d.site)) problems.push('a plan says where the lift is')

  // The chart.
  if (!chart) problems.push('a plan names a load chart on record')
  else {
    if (chart.equipment_number !== d.equipment_number) problems.push(`the load chart "${chart.title}" is for ${chart.equipment_number}, not ${d.equipment_number}`)
    if (!chart.check) problems.push(`the load chart "${chart.title}" has not been checked against the manufacturer's chart by a second person, and a plan uses only a checked chart`)
    else if (chart.check.result !== 'matches') problems.push(`the load chart "${chart.title}" was found not to match the manufacturer's chart (${chart.check.checked_by}: ${chart.check.note ?? 'no note'}), and cannot be used`)
  }

  // The load.
  const parts: [string, number | undefined][] = [
    [d.multi_crane ? "Load (this crane's share)" : 'Load', d.load_lb],
    ['Rigging', d.rigging_lb],
    ['Hook block', d.hook_block_lb],
  ]
  if (d.other_lb !== undefined && d.other_lb !== 0) parts.push([filled(d.other_label) ? d.other_label!.trim() : 'Other', d.other_lb])
  const badWeights = parts.filter(([, n]) => !weight(n))
  for (const [label] of badWeights) problems.push(`${label.toLowerCase()} is a weight in pounds, 0 or more`)
  if (!positive(d.load_lb)) problems.push('a plan gives the weight of the load')
  if (d.other_lb && !filled(d.other_label)) problems.push('another deduction says what it is')
  if (!badWeights.length) {
    total = parts.reduce((s, [, n]) => s + (n ?? 0), 0)
    working.push({
      heading: 'Total load',
      lines: [...parts.map(([label, n]) => `${label}: ${lb(n!)}`), `Total: ${lb(total)}. Everything the crane holds up is counted, as the chart's notes require.`],
    })
  }

  // The capacity.
  if (!positive(d.boom_ft)) problems.push('a plan gives the boom length')
  if (!positive(d.radius_ft)) problems.push('a plan gives the greatest radius the load reaches')
  if (chart && positive(d.boom_ft) && positive(d.radius_ft)) {
    const reading = chartCapacity(chart.rows, d.boom_ft, d.radius_ft)
    working.push({ heading: `Chart capacity (${chart.title})`, lines: [`From ${chart.source}.`, ...reading.working] })
    if (reading.problem) problems.push(reading.problem)
    capacity = reading.capacity_lb
  }
  if (total !== null && capacity !== null) {
    share = total / capacity
    const lines = [`${lb(total)} ÷ ${lb(capacity)} = ${pct(share)} of the chart.`]
    if (share > 1) problems.push(`the total load, ${lb(total)}, is ${pct(share)} of the chart capacity of ${lb(capacity)}: over the chart (${lp.authority})`)
    // Judged as shown, rounded up, so that a share shown as the critical share is critical.
    if (tenths(share) >= tenths(lp.critical.at_share)) {
      critical.push(`${pct(share)} of the chart, at or over the company's ${pct(lp.critical.at_share)}`)
      lines.push(`At or over ${pct(lp.critical.at_share)}: a critical lift (${lp.critical.authority}).`)
    }
    if (d.personnel && share > lp.personnel.max_share) problems.push(`a load with people on it is at most ${pct(lp.personnel.max_share)} of the chart, and this one is ${pct(share)} (${lp.personnel.authority})`)
    working.push({ heading: 'Share of the chart', lines })
  }
  if (d.personnel && lp.critical.personnel) critical.push('people are hoisted')
  if (d.multi_crane && lp.critical.multi_crane) critical.push("more than one crane holds the load; each crane's share comes from the plan's own calculation")

  // The ground.
  const g: string[] = []
  if (d.support === 'fixed_base') {
    g.push('A fixed base: the foundation is designed for the crane by its engineer, and is not worked out here.')
  } else if (!(SUPPORTS as readonly string[]).includes(d.support)) {
    problems.push(`a plan says what the crane stands on: ${SUPPORTS.join(', ')}`)
  } else {
    let load: number | null = null
    let estimated = false
    const where = d.support === 'outriggers' ? 'the most loaded outrigger' : 'the most loaded track'
    if (positive(d.support_load_lb)) {
      if (!filled(d.support_load_source)) problems.push(`the load on ${where} says where it comes from (the manufacturer's figure or the planning software)`)
      load = d.support_load_lb!
      g.push(`Load on ${where}: ${lb(load)}, from ${d.support_load_source?.trim() || 'no source given'}.`)
    } else if (d.support === 'outriggers' && positive(d.crane_weight_lb) && total !== null) {
      load = lp.ground.outrigger_share * (d.crane_weight_lb! + total)
      estimated = true
      g.push(`Load on ${where}, estimated: ${pct(lp.ground.outrigger_share)} × (crane ${lb(d.crane_weight_lb!)} + load ${lb(total)}) = ${lb(load)}.`)
      cautions.push(`The outrigger load is an estimate (${pct(lp.ground.outrigger_share)} of the crane's weight and the load); the manufacturer's figure for this configuration gives the actual load.`)
    } else {
      problems.push(d.support === 'outriggers' ? "a plan gives the load on the most loaded outrigger, or the crane's weight as rigged to estimate it" : 'a plan gives the load on the most loaded track, from the manufacturer or the planning software')
    }
    if (!positive(d.mat_length_ft) || !positive(d.mat_width_ft)) problems.push(`a plan gives the length and width of the mat or pad under ${where}`)
    if (!positive(d.allowable_psf)) problems.push('a plan gives what the ground will bear, in pounds per square foot')
    if (!filled(d.allowable_source)) problems.push("a plan says how what the ground will bear is known (a soils report, the site's engineer)")
    if (load !== null && positive(d.mat_length_ft) && positive(d.mat_width_ft) && positive(d.allowable_psf)) {
      const area = d.mat_length_ft! * d.mat_width_ft!
      const pressure = load / area
      const s = pressure / d.allowable_psf!
      ground = { pressure_psf: pressure, share: s, estimated }
      g.push(`Mat: ${ft(d.mat_length_ft!)} × ${ft(d.mat_width_ft!)} = ${area.toFixed(1)} sq ft.`)
      g.push(`Pressure: ${lb(load)} ÷ ${area.toFixed(1)} sq ft = ${psf(pressure)}.`)
      g.push(`The ground bears ${psf(d.allowable_psf!)}, from ${d.allowable_source?.trim() || 'no source given'}: ${pct(s)} of it.`)
      if (s > 1) problems.push(`the pressure under ${where}, ${psf(pressure)}, is over the ${psf(d.allowable_psf!)} the ground bears (${lp.ground.authority}); a larger mat spreads the load`)
      else if (s >= lp.ground.caution_at) cautions.push(`The pressure under ${where} is ${pct(s)} of what the ground bears; the company marks ${pct(lp.ground.caution_at)} and over as a caution.`)
    }
  }
  working.push({ heading: `Ground (${lp.ground.authority})`, lines: g })

  // The set-up, for a crane set up at each site.
  if (setUp) {
    const u: string[] = []
    const chosen = setUp.supports.find((x) => x.id === d.setup_support)
    if (!chosen) problems.push(`a plan for a crane set up at each site says what it is set up on for the lift, as the load chart is read for: ${setUp.supports.map((x) => x.title.toLowerCase()).join(', ')}`)
    else {
      u.push(`Set up: ${chosen.title}.`)
      if (chosen.ground && (SUPPORTS as readonly string[]).includes(d.support) && chosen.ground !== d.support) {
        problems.push(`the crane is to be set up ${chosen.title.toLowerCase()}, and the ground is worked out for ${SUPPORT_TITLES[d.support].toLowerCase()}`)
      }
    }
    const cw = d.counterweight_lb
    if (!(typeof cw === 'number' && Number.isInteger(cw) && cw >= 0 && cw <= LIMITS.load_lb)) problems.push('a plan for a crane set up at each site gives the counterweight the load chart is read for, a whole number of pounds (0 where it carries none)')
    else u.push(`Counterweight: ${lb(cw)}, as the load chart for this configuration says.`)
    if (positive(d.mat_length_ft) && positive(d.mat_width_ft)) u.push(`Mats under the most loaded support: ${ft(d.mat_length_ft!)} × ${ft(d.mat_width_ft!)}, or larger.`)
    u.push('On the day of the lift, the set-up recorded at the site is held to these: another support or counterweight, or smaller mats, and the lift is not made on it; a set-up recorded under another site name is confirmed to be the same place before the lift.')
    working.push({ heading: 'Set-up the chart is read for', lines: u })
  }

  // Power lines.
  const p: string[] = []
  const option = d.power_lines
  if (!(POWER_LINE_OPTIONS as readonly string[]).includes(option)) problems.push('a plan says how power lines are dealt with')
  else {
    p.push(POWER_LINE_TITLES[option] + '.')
    if (option !== 'none_in_reach' && lp.critical.near_power_lines) critical.push('power lines are near the work')
    if (option === 'deenergized') {
      if (!filled(d.utility_confirmed_by)) problems.push('a de-energized line is confirmed de-energized and grounded by the utility, and the plan says who confirmed it')
      else p.push(`Confirmed by ${d.utility_confirmed_by!.trim()}.`)
      power = { required_ft: null, closest_ft: null }
    }
    if (option === 'clearance' || option === 'table_a') {
      let required: number | null = null
      const kv = d.line_kv
      if (option === 'clearance') {
        if (positive(kv) && filled(d.utility_confirmed_by)) {
          required = kv! > 350 ? 50 : 20
          p.push(`${kv} kV, as ${d.utility_confirmed_by!.trim()} confirmed: ${required} ft.`)
        } else {
          required = 50
          p.push(`The line's voltage is not confirmed by the utility${positive(kv) ? ` (${kv} kV is given)` : ''}: 50 ft is kept, as for a line over 350 kV, until the utility confirms it.`)
        }
      } else {
        if (!positive(kv)) problems.push("a Table A distance needs the line's voltage")
        if (!filled(d.utility_confirmed_by)) problems.push('a Table A distance needs the voltage confirmed by the utility, and the plan says who confirmed it')
        if (positive(kv)) {
          const row = TABLE_A.find((r) => kv! <= r.up_to_kv)
          if (!row) problems.push('over 1,000 kV the distance is set by the utility or a registered professional engineer, and is not planned here')
          else {
            required = row.feet
            p.push(`${kv} kV, as ${d.utility_confirmed_by?.trim() || 'no one'} confirmed: Table A gives ${row.feet} ft (up to ${row.up_to_kv} kV).`)
          }
        }
      }
      if (!(typeof d.closest_ft === 'number' && Number.isFinite(d.closest_ft) && d.closest_ft >= 0)) problems.push('a plan gives the closest the crane, load line or load comes to the line')
      else {
        p.push(`Closest planned: ${ft(d.closest_ft)}.`)
        if (required !== null && d.closest_ft < required) problems.push(`the crane, load line or load is planned to come within ${ft(d.closest_ft)} of the line, closer than the ${ft(required)} required (${lp.power_lines.authority})`)
      }
      if (!filled(d.measures)) problems.push('working near a power line says what keeps the crane at the distance (the planning meeting, a dedicated spotter, warning lines, a range limiter or proximity alarm)')
      else p.push(`Kept by: ${d.measures!.trim()}.`)
      power = { required_ft: required, closest_ft: typeof d.closest_ft === 'number' && Number.isFinite(d.closest_ft) ? d.closest_ft : null }
    }
  }
  working.push({ heading: `Power lines (${lp.power_lines.authority})`, lines: p })

  const level = critical.length ? 'critical' : 'standard'
  working.push({
    heading: 'Critical or standard',
    lines: critical.length
      ? [`Critical: ${critical.join('; ')}.`, `A critical lift is approved before it is made, by a person designated as ${lp.critical.approved_by.map(designationWord).join(' or ')}, not by its planner (${lp.critical.authority}).`]
      : [`Standard: under ${pct(lp.critical.at_share)} of the chart, no people hoisted, one crane, no power lines near.`],
  })
  return { problems, cautions, critical_reasons: critical, level, total_lb: total, capacity_lb: capacity, share, ground, power, working }
}

export const designationWord = (kind: string) => kind.replaceAll('_', ' ')

/** What stops a chart being checked: already checked, checked by the person who entered it, by a person not designated that day, or found not to match without saying how. */
export function chartCheckProblems(lp: LiftPlanning, chart: LoadChart | undefined, c: { result: string; note?: string; checked_by: string; on: string; at?: Date }, designations: Designation[]): string[] {
  if (!chart) return ['there is no such load chart']
  if (chart.check) return [`that chart was already checked, by ${chart.check.checked_by}`]
  const problems: string[] = []
  if (c.result !== 'matches' && c.result !== 'does_not_match') problems.push('a check says whether the entered chart matches the manufacturer\'s')
  if (c.result === 'does_not_match' && !filled(c.note)) problems.push('a chart found not to match says where it differs')
  if (c.at && c.at.getTime() < new Date(chart.entered_at).getTime()) problems.push('a chart is checked after it is entered, not before')
  if (c.checked_by === chart.entered_by) problems.push(`a chart is checked by a second person, and ${c.checked_by} entered it`)
  else if (!designations.some((d) => lp.chart_checked_by.includes(d.kind) && d.person_name === c.checked_by && inForce(d, c.on))) {
    problems.push(`a chart is checked only by a person designated, on the day, as ${lp.chart_checked_by.map(designationWord).join(' or ')}, and ${c.checked_by} is not designated so on ${c.on}`)
  }
  return problems
}

export interface PlanApproval {
  id: string
  approved_by: string
  approved_by_title: string | null
  note: string | null
  approved_at: string
  recorded_by: string
}

export interface LiftPlan {
  id: string
  equipment_number: string
  chart_id: string
  lift_date: string
  site: string
  description: string
  level: 'standard' | 'critical'
  share: number
  inputs: LiftInputs
  results: Omit<LiftWorking, 'problems'>
  planned_by: string
  planned_at: string
  attestation: string
  recorded_at: string
  recorded_by: string
  approval: PlanApproval | null
}

export interface LiftRecords {
  charts: LoadChart[]
  plans: LiftPlan[]
}
export const noLiftRecords = (): LiftRecords => ({ charts: [], plans: [] })

/** What stops a plan being approved: already approved, by its planner, by a person not designated that day, before the plan was made, or after the day of the lift. */
export function approvalProblems(lp: LiftPlanning, plan: LiftPlan | undefined, a: { approved_by: string; on: string; at?: Date }, designations: Designation[]): string[] {
  if (!plan) return ['there is no such lift plan']
  if (plan.approval) return [`that plan was already approved, by ${plan.approval.approved_by}`]
  const problems: string[] = []
  if (a.on > plan.lift_date) problems.push(`a plan is approved before its lift, and the lift was on ${plan.lift_date}`)
  if (a.at && a.at.getTime() < new Date(plan.planned_at).getTime()) problems.push('a plan is approved after it is made, not before')
  if (a.approved_by === plan.planned_by) problems.push(`a plan is approved by a person other than its planner, and ${a.approved_by} planned it`)
  else if (!designations.some((d) => lp.critical.approved_by.includes(d.kind) && d.person_name === a.approved_by && inForce(d, a.on))) {
    problems.push(`a plan is approved only by a person designated, on the day, as ${lp.critical.approved_by.map(designationWord).join(' or ')}, and ${a.approved_by} is not designated so on ${a.on}`)
  }
  return problems
}

/** Whether `name` may approve plans, or check charts, on `day`. */
export function mayApprove(lp: LiftPlanning, name: string, day: string, designations: Designation[]): boolean {
  return designations.some((d) => lp.critical.approved_by.includes(d.kind) && d.person_name === name && inForce(d, day))
}
export function mayCheckCharts(lp: LiftPlanning, name: string, day: string, designations: Designation[]): boolean {
  return designations.some((d) => lp.chart_checked_by.includes(d.kind) && d.person_name === name && inForce(d, day))
}

/** The plans for a crane's lifts on `day`. */
export const liftsOn = (lifts: LiftRecords, number: string, day: string) => lifts.plans.filter((p) => p.equipment_number === number && p.lift_date === day)

/** What a critical plan is and why it is critical, saying its share of the chart once. */
const why = (plan: LiftPlan) => {
  const reasons = plan.results.critical_reasons
  const head = `"${plan.description}" at ${plan.site}`
  return reasons[0]?.startsWith(pct(plan.share)) ? `${head}: ${reasons.join('; ')}` : `${head}, ${pct(plan.share)} of the chart: ${reasons.join('; ')}`
}

/** How the board reads a plan for today: a critical lift with no approval is a stop; any other is a note. */
export function liftLine(lp: LiftPlanning, plan: LiftPlan): { level: 'stop' | 'note'; text: string } {
  const what = `"${plan.description}" at ${plan.site}, ${pct(plan.share)} of the chart`
  if (plan.level === 'critical' && !plan.approval) {
    return {
      level: 'stop',
      text: `critical lift planned today (${why(plan)}) has no approval on record. It is approved before the lift by a person designated as ${lp.critical.approved_by.map(designationWord).join(' or ')}, not by its planner, ${plan.planned_by} (${lp.critical.authority}).`,
    }
  }
  if (plan.level === 'critical') return { level: 'note', text: `critical lift today (${what}), planned by ${plan.planned_by} and approved by ${plan.approval!.approved_by}.` }
  return { level: 'note', text: `lift planned today (${what}), by ${plan.planned_by}.` }
}

// ── the set-up a lift is made on ────────────────────────────────────────────

export interface SetupMatch {
  /** stop: the set-up differs from the plan; todo or stop (`set_up_as_planned.missing`): a figure is not on record to compare, or the site is written differently; null: it is set up as planned. */
  level: 'stop' | 'todo' | null
  differences: string[]
  missing: string[]
  /** Each figure compared and found the same, for the plan's page. */
  same: string[]
  text: string
}

const area = (l: number, w: number) => l * w

/**
 * The set-up in place on the day of a lift, held to the set-up its plan was
 * worked out for. A load chart holds for one configuration, and the plan's
 * ground figure for the mats it names: a lift on a crane set up otherwise is
 * not the lift that was planned, whatever the arithmetic would say on the new
 * set-up. So any difference stops that lift; the crane may still be set up as
 * planned, or the lift planned again for the set-up there is.
 */
export function setupAgainstPlan(
  lp: LiftPlanning,
  supports: SetUpFor['supports'],
  plan: LiftPlan,
  setup: CraneSetup | null,
  timeZone: string,
): SetupMatch {
  const rule = lp.set_up_as_planned!
  const d = plan.inputs
  const head = `lift "${plan.description}" at ${plan.site}`
  const title = (id: string | undefined) => supports.find((x) => x.id === id)?.title.toLowerCase() ?? id ?? 'not said'
  const differences: string[] = []
  const missing: string[] = []
  const same: string[] = []
  if (!setup) {
    missing.push(`no set-up is on record on ${plan.lift_date}`)
  } else {
    // Sites are written by hand: a different name is for a person to confirm, not a finding that the crane is elsewhere.
    if (!sameSite(setup.site, plan.site)) missing.push(`the set-up is recorded at "${setup.site}" and the plan is for "${plan.site}"; that they are the same place is not on record`)
    else same.push(`Site: ${setup.site}.`)
    if (!d.setup_support) missing.push('the plan does not say what the crane is set up on')
    else if (setup.support !== d.setup_support) differences.push(`it is set up ${title(setup.support)}, and the chart was read for ${title(d.setup_support)}`)
    else same.push(`Set up ${title(setup.support)}, as planned.`)
    const cw = setup.figures?.counterweight_lb ?? null
    if (d.counterweight_lb === undefined || d.counterweight_lb === null) missing.push('the plan does not give the counterweight')
    else if (cw === null) missing.push('the set-up does not record the counterweight on the crane')
    else if (cw !== d.counterweight_lb) differences.push(`${lb(cw)} of counterweight is on the crane, and the chart was read for ${lb(d.counterweight_lb)}`)
    else same.push(`Counterweight ${lb(cw)}, as planned.`)
    if (d.support !== 'fixed_base' && positive(d.mat_length_ft) && positive(d.mat_width_ft)) {
      const ml = setup.figures?.mat_length_ft ?? null
      const mw = setup.figures?.mat_width_ft ?? null
      const planned = area(d.mat_length_ft!, d.mat_width_ft!)
      if (ml === null || mw === null) missing.push('the set-up does not record the size of its mats')
      else if (area(ml, mw) + 1e-9 < planned) {
        const actual = area(ml, mw)
        const g = plan.results.ground
        const pressure = g ? `; on them the pressure is ${psf((g.pressure_psf * planned) / actual)}, ${pct((g.share * planned) / actual)} of what the ground bears` : ''
        differences.push(`its mats are ${ft(ml)} × ${ft(mw)} (${actual.toFixed(1)} sq ft), smaller than the ${ft(d.mat_length_ft!)} × ${ft(d.mat_width_ft!)} (${planned.toFixed(1)} sq ft) the plan's ground pressure was worked out on${pressure}`)
      } else same.push(`Mats ${ft(ml)} × ${ft(mw)}, at least the ${ft(d.mat_length_ft!)} × ${ft(d.mat_width_ft!)} planned.`)
    }
  }
  const where = setup ? ` (set up ${printTime(setup.set_up_at, timeZone)} by ${setup.set_up_by})` : ''
  if (differences.length) {
    const also = missing.length ? ` Also not on record to compare: ${missing.join('; ')}.` : ''
    return {
      level: 'stop',
      differences,
      missing,
      same,
      text: `${head} is not made on the set-up in place${where}: ${differences.join('; ')}. The load chart, and the plan's capacity and ground figures, hold only for the set-up the plan was worked out on; set the crane up as planned, or plan the lift again for this set-up (${rule.authority}).${also}`,
    }
  }
  if (missing.length) {
    return {
      level: rule.missing,
      differences,
      missing,
      same,
      text: `${head} cannot be checked against the set-up it is made on${where}: ${missing.join('; ')}. It is checked before the lift is made (${rule.authority}).`,
    }
  }
  return { level: null, differences, missing, same, text: `${head}: set up as planned${where}. ${same.join(' ')}` }
}
