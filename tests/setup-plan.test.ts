import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadBoard } from '../src/db/assignments.ts'
import type { Db } from '../src/db/client.ts'
import { loadLiftRecords, planLift } from '../src/db/lifts.ts'
import { endSetup, loadMobileRecords, recordSetup } from '../src/db/mobile.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { type LiftInputs, type LiftPlan, liftWorking, setupAgainstPlan } from '../src/equipment/lifts.ts'
import { type CraneSetup, setupChecksFor } from '../src/equipment/mobile.ts'
import { createAccount } from '../src/web/accounts.ts'
import { createApp } from '../src/web/server.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * A lift is made on the set-up its plan was worked out for. The plan of a
 * crane set up at each site says the support and counterweight its load chart
 * is read for, beside the mats its ground figure uses; the set-up recorded at
 * the site records the counterweight and mats it has. On the day of the lift
 * they are held to each other: another support or counterweight, or smaller
 * mats, stops that lift; a figure not on record, or a site written another
 * way, is a to-do. Made-up records of the fictional Pilot Lift & Rigging Co.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z')
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const cfg = p.vertical.equipment_records!
const lp = cfg.lift_planning!
const supports = cfg.setups!.supports
const PASSWORD = 'correct horse battery'
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)

// ── the rule, on made-up records ────────────────────────────────────────────

const inputs: LiftInputs = {
  equipment_number: 'MC-1',
  chart_id: 'c',
  lift_date: DAY,
  site: 'North Yard',
  description: 'Generator',
  load_lb: 7000,
  rigging_lb: 300,
  hook_block_lb: 700,
  boom_ft: 70,
  radius_ft: 40,
  personnel: false,
  multi_crane: false,
  support: 'outriggers',
  support_load_lb: 40_000,
  support_load_source: 'the outrigger load table',
  mat_length_ft: 4,
  mat_width_ft: 4,
  allowable_psf: 4000,
  allowable_source: 'soils report',
  power_lines: 'none_in_reach',
  setup_support: 'outriggers_full',
  counterweight_lb: 13_200,
}
const planOf = (o: Partial<LiftInputs> = {}): LiftPlan => {
  const i = { ...inputs, ...o }
  return {
    id: 'plan',
    equipment_number: 'MC-1',
    chart_id: 'c',
    lift_date: DAY,
    site: i.site,
    description: i.description,
    level: 'standard',
    share: 0.5,
    inputs: i,
    // 40,000 lb on 16 sq ft: 2,500 lb per sq ft, 62.5% of 4,000.
    results: { cautions: [], critical_reasons: [], level: 'standard', total_lb: 8000, capacity_lb: 16000, share: 0.5, ground: { pressure_psf: 2500, share: 0.625, estimated: false }, power: null, working: [] },
    planned_by: 'Lou Competent',
    planned_at: `${DAY}T15:00:00Z`,
    attestation: 'x',
    recorded_at: `${DAY}T15:00:00Z`,
    recorded_by: 'Lou Competent',
    approval: null,
  }
}
const setupOf = (o: Partial<CraneSetup> = {}): CraneSetup => ({
  id: 's',
  equipment_number: 'MC-1',
  site: 'North Yard',
  set_up_at: `${DAY}T12:30:00Z`,
  set_up_by: 'Morgan Operator',
  support: 'outriggers_full',
  mats: null,
  checks: [],
  note: null,
  recorded_at: `${DAY}T12:35:00Z`,
  recorded_by: 'Morgan Operator',
  ended: null,
  figures: { counterweight_lb: 13_200, mat_length_ft: 4, mat_width_ft: 4 },
  ...o,
})
const match = (plan: LiftPlan, setup: CraneSetup | null) => setupAgainstPlan(lp, supports, plan, setup, 'America/Chicago')
const AUTH = "the manufacturer's load chart for the configuration; 29 CFR 1926.1417(a) and (o), and 1926.1402"

describe('a set-up held to its plan', () => {
  it('finds nothing to say of a set-up made as planned, and lists what was compared', () => {
    const m = match(planOf(), setupOf({ figures: { counterweight_lb: 13_200, mat_length_ft: 5, mat_width_ft: 4 } }))
    expect(m.level).toBeNull()
    expect(m.same).toEqual(['Site: North Yard.', 'Set up on outriggers, fully extended, as planned.', 'Counterweight 13,200 lb, as planned.', 'Mats 5 ft × 4 ft, at least the 4 ft × 4 ft planned.'])
  })

  it('stops the lift on another support, another counterweight or smaller mats, saying each, and what the ground would carry on the smaller mats', () => {
    const m = match(planOf(), setupOf({ support: 'outriggers_partial', figures: { counterweight_lb: 9_800, mat_length_ft: 3, mat_width_ft: 3 } }))
    expect(m.level).toBe('stop')
    expect(m.text).toBe(
      'lift "Generator" at North Yard is not made on the set-up in place (set up Dec 17, 2026, 06:30 AM CST by Morgan Operator): ' +
        'it is set up on outriggers, partly extended as the load chart allows, and the chart was read for on outriggers, fully extended; ' +
        '9,800 lb of counterweight is on the crane, and the chart was read for 13,200 lb; ' +
        "its mats are 3 ft × 3 ft (9.0 sq ft), smaller than the 4 ft × 4 ft (16.0 sq ft) the plan's ground pressure was worked out on; on them the pressure is 4,444 lb per sq ft, 111.2% of what the ground bears. " +
        `The load chart, and the plan's capacity and ground figures, hold only for the set-up the plan was worked out on; set the crane up as planned, or plan the lift again for this set-up (${AUTH}).`,
    )
  })

  it('holds the counterweight to the pound: more is not as planned either', () => {
    expect(match(planOf(), setupOf({ figures: { counterweight_lb: 14_000, mat_length_ft: 4, mat_width_ft: 4 } })).differences).toEqual([
      '14,000 lb of counterweight is on the crane, and the chart was read for 13,200 lb',
    ])
  })

  it('is a to-do, not a pass, when a figure is not on record to compare, or there is no set-up', () => {
    const old = match(planOf(), setupOf({ figures: null }))
    expect(old.level).toBe('todo')
    expect(old.missing).toEqual(['the set-up does not record the counterweight on the crane', 'the set-up does not record the size of its mats'])
    expect(old.text).toMatch(/^lift "Generator" at North Yard cannot be checked against the set-up it is made on \(set up .*\): the set-up does not record the counterweight on the crane; the set-up does not record the size of its mats\. It is checked before the lift is made/)
    const unplanned = match(planOf({ setup_support: undefined, counterweight_lb: undefined }), setupOf())
    expect(unplanned.missing).toEqual(['the plan does not say what the crane is set up on', 'the plan does not give the counterweight'])
    expect(match(planOf(), null)).toMatchObject({ level: 'todo', missing: [`no set-up is on record on ${DAY}`] })
  })

  it('leaves a site written another way for a person to confirm, rather than stopping the lift', () => {
    const m = match(planOf(), setupOf({ site: 'North yard, gate 3' }))
    expect(m.level).toBe('todo')
    expect(m.missing).toEqual(['the set-up is recorded at "North yard, gate 3" and the plan is for "North Yard"; that they are the same place is not on record'])
    expect(match(planOf(), setupOf({ site: '  north   YARD ' })).level).toBeNull()
  })

  it('says what is also missing when it stops a lift', () => {
    const m = match(planOf(), setupOf({ support: 'crawlers', figures: { counterweight_lb: 13_200, mat_length_ft: null, mat_width_ft: null } }))
    expect(m.level).toBe('stop')
    expect(m.text).toMatch(/Also not on record to compare: the set-up does not record the size of its mats\.$/)
  })

  it('does not compare mats for a plan with none to compare', () => {
    expect(match(planOf({ mat_length_ft: undefined, mat_width_ft: undefined }), setupOf({ figures: { counterweight_lb: 13_200, mat_length_ft: null, mat_width_ft: null } })).level).toBeNull()
  })
})

describe('a plan for a crane set up at each site', () => {
  const chart = {
    id: 'c',
    equipment_number: 'MC-1',
    title: 'Main boom',
    source: 'page 4',
    entered_how: 'by_hand' as const,
    entered_by: 'Lou',
    entered_at: `${DAY}T10:00:00Z`,
    recorded_at: '',
    recorded_by: 'Lou',
    rows: [{ boom_ft: 70, radius_ft: 40, capacity_lb: 16_000 }],
    check: { id: 'k', result: 'matches' as const, note: null, checked_by: 'Pat', checked_by_title: null, checked_at: '', recorded_by: 'Pat' },
  }
  it('says the support and counterweight its chart is read for, and is refused without them', () => {
    const w = liftWorking(lp, chart, { ...inputs, setup_support: undefined, counterweight_lb: undefined }, DAY, { supports })
    expect(w.problems).toEqual([
      'a plan for a crane set up at each site says what it is set up on for the lift, as the load chart is read for: on outriggers, fully extended, on outriggers, partly extended as the load chart allows, on rubber (tires), as the load chart allows, on crawlers',
      'a plan for a crane set up at each site gives the counterweight the load chart is read for, a whole number of pounds (0 where it carries none)',
    ])
    const ok = liftWorking(lp, chart, inputs, DAY, { supports })
    expect(ok.problems).toEqual([])
    expect(ok.working.find((s) => s.heading === 'Set-up the chart is read for')!.lines).toEqual([
      'Set up: On outriggers, fully extended.',
      'Counterweight: 13,200 lb, as the load chart for this configuration says.',
      'Mats under the most loaded support: 4 ft × 4 ft, or larger.',
      'On the day of the lift, the set-up recorded at the site is held to these: another support or counterweight, or smaller mats, and the lift is not made on it; a set-up recorded under another site name is confirmed to be the same place before the lift.',
    ])
  })

  it('is refused when its set-up stands on something other than its ground figure is worked out for', () => {
    expect(liftWorking(lp, chart, { ...inputs, setup_support: 'crawlers' }, DAY, { supports }).problems).toEqual([
      'the crane is to be set up on crawlers, and the ground is worked out for outriggers',
    ])
  })

  it('asks nothing of the kind of a crane that is not set up at each site', () => {
    expect(liftWorking(lp, chart, { ...inputs, setup_support: undefined, counterweight_lb: undefined }, DAY).problems).toEqual([])
  })
})

// ── on the demo records ─────────────────────────────────────────────────────

let db: Db
let server: Server
let base: string

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, p, DAY)
  for (const [username, display_name, role] of [
    ['manager', 'Sam Supervisor', 'manager'],
    ['lou', 'Lou Competent', 'inspector'],
  ] as const) {
    await createAccount(db, { tenant_id: p.tenant.tenant_id, username, display_name, role, password: PASSWORD, created_by: 'test', same_person: true })
  }
  db.actingRole = 'crane_app'
  server = createServer(createApp([p], db, { now: () => NOON }))
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, SLOW)
afterAll(async () => {
  server.close()
  await db.close()
})

const post = (path: string, fields: Record<string, string>, cookie: string) =>
  fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: new URLSearchParams(fields) })
async function signIn(username: string): Promise<string> {
  const res = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ company: 'pilot_lift', username, password: PASSWORD }) })
  expect(res.status).toBe(303)
  return res.headers.get('set-cookie')!.split(';')[0]!
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
async function page(path: string, cookie: string): Promise<{ html: string; csrf: string; text: string }> {
  const res = await fetch(base + path, { redirect: 'manual', headers: { cookie } })
  expect(res.status).toBe(200)
  const html = await res.text()
  return { html, csrf: /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '', text: text(html) }
}
const setupLines = async () =>
  (await loadBoard(db, p, DAY)).items.filter((i) => /is not made on the set-up in place|cannot be checked against the set-up/.test(i.text)).map((i) => `${i.level}: ${i.text}`)
const rooftop = async () => (await loadLiftRecords(db, p)).plans.find((x) => x.description.startsWith('Rooftop air handling unit 1'))!

describe('set-up from a plan, on the demo', () => {
  it('reads the demo: MC-204 set up at Riverside as its rooftop lift was planned, so the board says nothing of it, and the plan page says so', async () => {
    expect(await setupLines()).toEqual([])
    const mobile = await loadMobileRecords(db, p, { equipment_numbers: ['MC-204'] })
    expect(mobile.setups.at(-1)!.figures).toEqual({ counterweight_lb: 13_200, mat_length_ft: 4, mat_width_ft: 4 })
    const lou = await signIn('lou')
    const t = (await page(`/lifts/${(await rooftop()).id}`, lou)).text
    expect(t).toContain('Set-up at the site Set up as planned. Site: Riverside Rooftop Unit Lift. Set up on outriggers, fully extended, as planned. Counterweight 13,200 lb, as planned. Mats 4 ft × 4 ft, at least the 4 ft × 4 ft planned.')
  }, SLOW)

  it('shows the set-up form the set-up each lift planned today was worked out for', async () => {
    const lou = await signIn('lou')
    const form = await page('/cranes/MC-204/setup', lou)
    expect(form.text).toContain('Lifts planned on MC-204 today')
    expect(form.text).toContain('Rooftop air handling unit 1, set on its curb Riverside Rooftop Unit Lift On outriggers, fully extended 13,200 lb 4 ft × 4 ft or larger')
    expect(form.html).toContain('name="counterweight_lb"')
  }, SLOW)

  it('refuses figures that are not figures, writing nothing', async () => {
    const base = {
      equipment_number: 'MC-310',
      site: 'Yard',
      set_up_by: 'Riley Operator',
      support: 'outriggers_full',
      checks: setupChecksFor(cfg, 'telescopic_swing_cab').map((c) => ({ id: c.id, met: true })),
      recorded_by: 'Lou Competent',
      now: NOON,
    }
    const before = [await count(db, 'crane_setup'), await count(db, 'crane_setup_figures')]
    expect(await refused(recordSetup(db, p, { ...base, counterweight_lb: Number.NaN, mat_length_ft: 4 }))).toBe(
      'The counterweight is a whole number of pounds, 0 where the crane carries none; a mat is given by its length and its width. Nothing was recorded.',
    )
    expect(await refused(recordSetup(db, p, { ...base, counterweight_lb: 100, mat_length_ft: -1, mat_width_ft: 3 }))).toBe("The mat's length is in feet, more than 0 and at most 200. Nothing was recorded.")
    expect([await count(db, 'crane_setup'), await count(db, 'crane_setup_figures')]).toEqual(before)
  }, SLOW)

  it('stops the rooftop lift once MC-204 is set up again on outriggers partly extended, with less counterweight and smaller mats', async () => {
    const current = (await loadMobileRecords(db, p, { equipment_numbers: ['MC-204'] })).setups.at(-1)!
    await endSetup(db, p, { setup_id: current.id, ended_at: new Date('2026-12-17T16:00:00Z'), ended_by: 'Morgan Operator', note: 'Moved six feet to clear a delivery.', recorded_by: 'Lou Competent', now: NOON })
    const lou = await signIn('lou')
    const form = await page('/cranes/MC-204/setup', lou)
    const fields: Record<string, string> = {
      csrf: form.csrf,
      site: 'Riverside Rooftop Unit Lift',
      time: '10:30',
      set_up_by: 'Morgan Operator',
      support: 'outriggers_partial',
      mats: 'Four 3 ft x 3 ft timber mats',
      counterweight_lb: '9,800',
      mat_length_ft: '3',
      mat_width_ft: '3',
      attest: 'yes',
    }
    for (const c of setupChecksFor(cfg, 'telescopic_swing_cab')) fields[`c_${c.id}`] = 'met'
    expect((await post('/cranes/MC-204/setup', fields, lou)).status).toBe(303)
    expect(await setupLines()).toEqual([
      'stop: MC-204: lift "Rooftop air handling unit 1, set on its curb" at Riverside Rooftop Unit Lift is not made on the set-up in place (set up Dec 17, 2026, 10:30 AM CST by Morgan Operator): ' +
        'it is set up on outriggers, partly extended as the load chart allows, and the chart was read for on outriggers, fully extended; ' +
        '9,800 lb of counterweight is on the crane, and the chart was read for 13,200 lb; ' +
        "its mats are 3 ft × 3 ft (9.0 sq ft), smaller than the 4 ft × 4 ft (16.0 sq ft) the plan's ground pressure was worked out on; on them the pressure is 4,556 lb per sq ft, 113.9% of what the ground bears. " +
        `The load chart, and the plan's capacity and ground figures, hold only for the set-up the plan was worked out on; set the crane up as planned, or plan the lift again for this set-up (${AUTH}).`,
    ])
    const t = (await page(`/lifts/${(await rooftop()).id}`, lou)).text
    expect(t).toContain('Set-up at the site Record the set-up Lift "Rooftop air handling unit 1, set on its curb" at Riverside Rooftop Unit Lift is not made on the set-up in place')
  }, SLOW)

  it('keeps the figures written once and sealed with the set-up', async () => {
    db.actingRole = undefined
    const [row] = await db.query<{ id: string }>('select id::text as id from crane_setup_figures order by recorded_at desc limit 1')
    await expect(db.exec(`update crane_setup_figures set counterweight_lb = 13200 where id = '${row!.id}'`)).rejects.toThrow(/A crane setup figures record is written once/)
    expect(await count(db, 'record_seal')).toBeGreaterThan(0)
    const [sealed] = await db.query<{ n: number }>(`select count(*)::int as n from record_seal where table_name = 'crane_setup_figures' and record_id = '${row!.id}'`)
    expect(sealed!.n).toBe(1)
    db.actingRole = 'crane_app'
  }, SLOW)

  it('refuses a plan for MC-204 that does not say what it is set up on', async () => {
    const plan = await rooftop()
    expect(await refused(planLift(db, p, { inputs: { ...plan.inputs, lift_date: '2026-12-18', setup_support: undefined }, planned_by: 'Lou Competent', attestation: 'x', recorded_by: 'Lou Competent', now: NOON }))).toMatch(
      /^A plan for a crane set up at each site says what it is set up on for the lift/,
    )
  }, SLOW)
})
