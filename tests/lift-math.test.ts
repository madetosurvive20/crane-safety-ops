import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { type LiftInputs, type LoadChart, chartCapacity, chartRowProblems, liftWorking, parseChartRows, pct } from '../src/equipment/lifts.ts'
import { boot } from './support.ts'

/**
 * The arithmetic of a lift plan, on a made-up chart: the capacity read from
 * the chart with nothing interpolated, the share of the chart, what makes a
 * lift critical, the ground pressure, and the distance from power lines. Each
 * figure here is worked out by hand in the comments.
 */

const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const lp = p.vertical.equipment_records!.lift_planning!
const TODAY = '2026-12-17'

// A made-up chart: two boom lengths, capacity falling as the radius grows.
const ROWS = parseChartRows(`
# boom ft, radius ft, capacity lb
60 20 30000
60 30 20000
60 40 14000
80 20 26000
80 30 18000
80 40 12000
80 50 9000
`).rows
const chart: LoadChart = {
  id: 'c1',
  equipment_number: 'MC-1',
  title: 'Main boom, full counterweight, outriggers fully extended, 360°',
  source: 'a made-up chart, page 1',
  entered_how: 'by_hand',
  entered_by: 'Lou Competent',
  entered_at: '2026-12-01T00:00:00Z',
  recorded_at: '2026-12-01T00:00:00Z',
  recorded_by: 'Lou Competent',
  rows: ROWS,
  check: { id: 'k1', result: 'matches', note: null, checked_by: 'Pat Inspector', checked_by_title: null, checked_at: '2026-12-02T00:00:00Z', recorded_by: 'Pat Inspector' },
}
const plan = (o: Partial<LiftInputs> = {}): LiftInputs => ({
  equipment_number: 'MC-1',
  chart_id: 'c1',
  lift_date: TODAY,
  site: 'Riverside',
  description: 'Rooftop unit',
  load_lb: 9000,
  rigging_lb: 400,
  hook_block_lb: 600,
  boom_ft: 70,
  radius_ft: 25,
  personnel: false,
  multi_crane: false,
  support: 'outriggers',
  support_load_lb: 30000,
  support_load_source: "the manufacturer's outrigger load chart",
  mat_length_ft: 5,
  mat_width_ft: 4,
  allowable_psf: 2500,
  allowable_source: 'soils report, page 4',
  power_lines: 'none_in_reach',
  ...o,
})

describe('reading the chart', () => {
  it('takes an exact row as it is', () => {
    expect(chartCapacity(ROWS, 80, 30).capacity_lb).toBe(18000)
  })
  it('reads a radius between two at the next one out, and never interpolates', () => {
    const r = chartCapacity(ROWS, 80, 31)
    expect(r.capacity_lb).toBe(12000) // 40 ft, not anything between 18,000 and 12,000
    expect(r.working.join(' ')).toContain('a radius of 31 ft is read at 40 ft, the next radius out')
  })
  it('reads a boom between two at both lengths, and uses the lower', () => {
    // 70 ft boom, 25 ft radius: 60 ft at 30 ft gives 20,000, 80 ft at 30 ft gives 18,000.
    const r = chartCapacity(ROWS, 70, 25)
    expect(r.capacity_lb).toBe(18000)
    expect(r.used).toEqual([{ boom_ft: 60, radius_ft: 30, capacity_lb: 20000 }, { boom_ft: 80, radius_ft: 30, capacity_lb: 18000 }])
  })
  it('refuses a boom or a radius outside the chart', () => {
    expect(chartCapacity(ROWS, 90, 30).problem).toBe('a boom length of 90 ft is outside the chart, which lists 60 ft to 80 ft')
    expect(chartCapacity(ROWS, 80, 15).problem).toBe('a radius of 15 ft is closer in than the chart lists at 80 ft boom (from 20 ft)')
    // 45 ft is on the chart at 80 ft but not at 60 ft: a 70 ft boom cannot be read there.
    expect(chartCapacity(ROWS, 70, 45).problem).toBe('a radius of 45 ft is beyond the chart at 60 ft boom (to 40 ft)')
  })
})

describe('entering a chart', () => {
  it('refuses a row that is not three plain numbers', () => {
    expect(parseChartRows('60, 20, 30,000').problems).toEqual(['line 1 ("60, 20, 30,000") is not three numbers: boom length, radius and capacity, with no thousands separators'])
  })
  it('refuses a capacity that rises as the radius grows, as an entry error', () => {
    const rows = parseChartRows('60 20 30000\n60 30 31000').rows
    expect(chartRowProblems(rows)).toEqual([
      "at 60 ft boom the capacity rises from 30,000 lb at 20 ft to 31,000 lb at 30 ft; capacity does not rise as the radius grows, so check the entry against the manufacturer's chart",
    ])
    expect(chartRowProblems([...rows.slice(0, 1), rows[0]!])).toContain('the row 60 ft boom, 20 ft radius is given twice')
  })
})

describe('a lift plan', () => {
  it('adds up the load, reads the chart and the ground, and shows the working', () => {
    const w = liftWorking(lp, chart, plan(), TODAY)
    expect(w.problems).toEqual([])
    expect(w.total_lb).toBe(10000)
    expect(w.capacity_lb).toBe(18000)
    expect(pct(w.share!)).toBe('55.6%') // 10,000 / 18,000 = 55.56%, shown rounded up
    expect(w.level).toBe('standard')
    // 30,000 lb on 20 sq ft = 1,500 psf, 60% of 2,500.
    expect(w.ground).toEqual({ pressure_psf: 1500, share: 0.6, estimated: false })
    expect(w.working.map((s) => s.heading)).toEqual(['Total load', `Chart capacity (${chart.title})`, 'Share of the chart', 'Ground (29 CFR 1926.1402)', 'Power lines (29 CFR 1926.1408 and its Table A)', 'Critical or standard'])
  })

  it('is critical at 75% of the chart, and refused over the chart', () => {
    // 13,500 / 18,000 = 75.0%.
    expect(liftWorking(lp, chart, plan({ load_lb: 12500 }), TODAY).level).toBe('critical')
    // 13,490 / 18,000 = 74.94%, shown rounded up as 75.0%, and so critical: a lift shown at the critical share is critical.
    expect(liftWorking(lp, chart, plan({ load_lb: 12490 }), TODAY).level).toBe('critical')
    // 13,480 / 18,000 = 74.89%, shown as 74.9%: standard.
    expect(liftWorking(lp, chart, plan({ load_lb: 12480 }), TODAY).level).toBe('standard')
    const over = liftWorking(lp, chart, plan({ load_lb: 17010 }), TODAY) // 18,010 lb
    expect(over.problems).toEqual(["the total load, 18,010 lb, is 100.1% of the chart capacity of 18,000 lb: over the chart (the manufacturer's load chart; 29 CFR 1926.1417(o))"])
  })

  it('holds a load of people to half the chart, and makes it critical', () => {
    const w = liftWorking(lp, chart, plan({ personnel: true }), TODAY) // 55.6%
    expect(w.problems).toEqual(['a load with people on it is at most 50.0% of the chart, and this one is 55.6% (29 CFR 1926.1431)'])
    const ok = liftWorking(lp, chart, plan({ personnel: true, load_lb: 7000 }), TODAY) // 8,000 / 18,000 = 44.5%
    expect(ok.problems).toEqual([])
    expect(ok.critical_reasons).toEqual(['people are hoisted'])
  })

  it('refuses a chart that has not been checked by a second person, or one found not to match', () => {
    expect(liftWorking(lp, { ...chart, check: null }, plan(), TODAY).problems).toEqual([
      `the load chart "${chart.title}" has not been checked against the manufacturer's chart by a second person, and a plan uses only a checked chart`,
    ])
    expect(liftWorking(lp, { ...chart, check: { ...chart.check!, result: 'does_not_match', note: '80 ft row at 40 ft reads 11,000' } }, plan(), TODAY).problems[0]).toContain('was found not to match')
  })

  it('estimates the outrigger load where no figure is given, and says it is an estimate', () => {
    // 75% × (40,000 + 10,000) = 37,500 lb on 20 sq ft = 1,875 psf, 75% of 2,500.
    const w = liftWorking(lp, chart, plan({ support_load_lb: undefined, crane_weight_lb: 40000 }), TODAY)
    expect(w.ground).toEqual({ pressure_psf: 1875, share: 0.75, estimated: true })
    expect(w.cautions[0]).toContain('is an estimate')
  })

  it('refuses ground pressure over what the ground bears, and needs to know how that is known', () => {
    const w = liftWorking(lp, chart, plan({ mat_length_ft: 3, mat_width_ft: 3 }), TODAY) // 30,000 / 9 = 3,333 psf
    expect(w.problems).toEqual(['the pressure under the most loaded outrigger, 3,333 lb per sq ft, is over the 2,500 lb per sq ft the ground bears (29 CFR 1926.1402); a larger mat spreads the load'])
    expect(liftWorking(lp, chart, plan({ allowable_source: ' ' }), TODAY).problems).toEqual(["a plan says how what the ground will bear is known (a soils report, the site's engineer)"])
    expect(liftWorking(lp, chart, plan({ support: 'crawler_tracks', support_load_lb: undefined, crane_weight_lb: 40000 }), TODAY).problems).toEqual([
      'a plan gives the load on the most loaded track, from the manufacturer or the planning software',
    ])
  })

  it('keeps 50 ft from a line whose voltage the utility has not confirmed, and the Table A distance from one it has', () => {
    const near = { power_lines: 'clearance' as const, closest_ft: 30, measures: 'Planning meeting; dedicated spotter' }
    const unconfirmed = liftWorking(lp, chart, plan({ ...near, line_kv: 13.8 }), TODAY)
    expect(unconfirmed.problems).toEqual(['the crane, load line or load is planned to come within 30 ft of the line, closer than the 50 ft required (29 CFR 1926.1408 and its Table A)'])
    expect(unconfirmed.level).toBe('critical')
    expect(liftWorking(lp, chart, plan({ ...near, line_kv: 13.8, utility_confirmed_by: 'Utility dispatcher, ticket 44 (fictional)' }), TODAY).problems).toEqual([])
    // Table A: 13.8 kV is up to 50 kV, 10 ft.
    const tableA = liftWorking(lp, chart, plan({ ...near, power_lines: 'table_a', closest_ft: 12, line_kv: 13.8, utility_confirmed_by: 'Utility dispatcher' }), TODAY)
    expect(tableA.problems).toEqual([])
    expect(tableA.power).toEqual({ required_ft: 10, closest_ft: 12 })
    expect(liftWorking(lp, chart, plan({ ...near, power_lines: 'table_a', closest_ft: 12, line_kv: 230 }), TODAY).problems).toEqual([
      'a Table A distance needs the voltage confirmed by the utility, and the plan says who confirmed it',
      'the crane, load line or load is planned to come within 12 ft of the line, closer than the 20 ft required (29 CFR 1926.1408 and its Table A)',
    ])
    expect(liftWorking(lp, chart, plan({ ...near, measures: '' }), TODAY).problems).toContain(
      'working near a power line says what keeps the crane at the distance (the planning meeting, a dedicated spotter, warning lines, a range limiter or proximity alarm)',
    )
  })

  it('is made before its lift, for the crane the chart is for', () => {
    expect(liftWorking(lp, chart, plan({ lift_date: '2026-12-16' }), TODAY).problems).toEqual(['a plan is made before its lift, and 2026-12-16 has passed'])
    expect(liftWorking(lp, chart, plan({ equipment_number: 'MC-2' }), TODAY).problems).toEqual([`the load chart "${chart.title}" is for MC-1, not MC-2`])
  })
})
