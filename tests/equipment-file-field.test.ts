import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client.ts'
import { exportHeld } from '../src/db/exports.ts'
import { logWind } from '../src/db/field.ts'
import { ADAPTERS } from '../src/compliance/registry.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { platformDb } from './db-support.ts'
import { pdfLines } from './export-support.ts'
import { boot } from './support.ts'

const DAY = '2026-12-17'
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
let db: Db
beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, p, DAY)
}, 60_000)
afterAll(async () => db?.close())

const print = async (number: string) => {
  const { result } = await exportHeld(db, p, ADAPTERS, { format_id: 'equipment_file', exported_by: 'Sam Supervisor', options: { equipment_numbers: [number] } }, { now: () => new Date(`${DAY}T18:00:00Z`) })
  return pdfLines(result.files[0]!.content as Uint8Array)
}

/** The lines of one section: from its heading to the next heading. */
const section = (lines: string[], heading: string) => {
  const from = lines.indexOf(heading)
  expect(from, `no section ${heading}`).toBeGreaterThan(-1)
  const next = lines.findIndex((l, i) => i > from && /^[A-Z][A-Z ,/'-]+$/.test(l) && l !== 'CRANE RECORD')
  return lines.slice(from + 1, next).filter((l) => !/^(CRANE RECORD|Page \d+|Printed from the employer's own)/.test(l))
}
const NOW_ENTERED = /^Entered by .*\. Not changed since\.$/

describe('the printed crane record: tags, wind, corrective actions and photos', () => {
  it('prints a tag on the crane, and puts it under where the crane stands, as the board does', async () => {
    const lines = await print('LC-150')
    expect(section(lines, 'WHERE IT STANDS').join(' ')).toContain('Tagged out of service Dec 16, 2026, 03:30 PM CST by Jesse Operator: "Boom hoist rope: broken wires at the drum end."')
    const tags = section(lines, 'TAGS')
    expect(tags.slice(0, 3)).toEqual([
      'Newest first. A tag keeps it out of service until a person designated to take tags off removes it (29 CFR 1926.1417(f)).',
      'Dec 16, 2026, 03:30 PM CST · on it when printed',
      'Put on by Jesse Operator. Reason: Boom hoist rope: broken wires at the drum end. Tag at cab door and boom hoist drum.',
    ])
    expect(tags[3]).toMatch(NOW_ENTERED)
  })

  it('prints a tag taken off: who took it off, under what title, and what was done', async () => {
    const tags = section(await print('TC-1'), 'TAGS')
    expect(tags.slice(1, 5)).toEqual([
      'Nov 27, 2026, 07:30 AM CST · taken off Nov 28, 2026, 10:00 AM CST',
      'Put on by Avery Director. Reason: Anti-two-block alarm does not sound when tested. Tag at cab controls.',
      'Taken off by Pat Inspector, Crane Inspector. What was done: Replaced the anti-two-block limit switch; tested three times,',
      'alarm and lockout work. Entered by Pat Inspector. Not changed since.',
    ])
  })

  it('prints its wind limit with its source, each reading at or near the limit, and how many others there are', async () => {
    const wind = section(await print('MC-204'), 'WIND')
    expect(wind.slice(2)).toEqual([
      'Limit 30 mph · from ' + wind[2]!.split(' · from ')[1],
      'Source: Example Cranes TS-40 load chart, wind notes, page 2.',
      wind[4],
      'Dec 17, 2026, 07:06 AM CST · 22 mph gusting 26 mph · 87% of its limit of 30 mph',
      'Read from a handheld anemometer.',
      'Read at the setup, roof level.',
      wind[8],
      '1 reading on record in all.',
    ])
    expect(section(await print('TC-1'), 'WIND').at(-1)).toBe('1 reading on record, under 80% of the limit in force (each is in the records export).')
  })

  it('prints each corrective action with its source, owner, due date, every step and the fingerprint of each photo', async () => {
    const lines = await print('TC-1')
    const actions = section(lines, 'CORRECTIVE ACTIONS').join('\n')
    expect(actions).toContain('Raised Dec 7, 2026 · Done: to be verified\nAn inspection deficiency: Counterweight and ballast blocks, found Oct 13, 2026.\nFound: Surface rust on counterweight slab 3, no section loss.')
    expect(actions).toMatch(/Photo 1: Made up: a drawing standing in for a photo of slab 3 with surface rust\. PNG, \d+ KB\.\nSHA-256 [0-9a-f]{64}\n/)
    expect(actions).toContain('Done Dec 16, 2026, 04:00 PM CST by Avery Director: Brushed to bare metal and painted with two coats of primer.')
    expect(actions).toContain('Raised Nov 28, 2026 · Closed: verified')
    expect(actions).toContain('Verified Dec 03, 2026, 09:00 AM CST by Pat Inspector, Crane Inspector: Saw the new switch fitted and tested it three times')
    expect(lines.join(' ')).toContain('Photos are not printed here. Each is a file of its own, given by the records export')
    // An action past its due date says so.
    expect(section(await print('MC-310'), 'CORRECTIVE ACTIONS')[2]).toBe('Raised Dec 15, 2026 · Open, 1 day past due')
  })

  it('prints a reading at or over the limit, and says the crane is not to be used that day', async () => {
    await logWind(db, p, { equipment_number: 'MC-310', read_at: new Date(`${DAY}T16:30:00Z`), speed_mph: 28, gust_mph: 34, source: 'crane_anemometer', recorded_by: 'Jesse Operator', now: new Date(`${DAY}T17:00:00Z`) })
    const lines = await print('MC-310')
    expect(section(lines, 'WHERE IT STANDS').join(' ')).toContain('Wind read Dec 17, 2026, 10:30 AM CST from the crane\'s anemometer: 28 mph gusting 34 mph, at or over its limit of 30 mph')
    expect(section(lines, 'WIND')).toContain('Dec 17, 2026, 10:30 AM CST · 28 mph gusting 34 mph · at or over its limit of 30 mph')
  })
})

describe('the printed crane record: lift plans, lift briefings and load charts', () => {
  it('prints each lift planned on the crane with its figures, why it is critical, and whether it was approved', async () => {
    const plans = section(await print('MC-204'), 'LIFT PLANS')
    expect(plans[0]).toMatch(/^Newest first\. Each lift as planned, worked out against a load chart a second person checked \(the manufacturer's load chart; 29 CFR$/)
    // The newest first: tomorrow's lift, not yet approved; then today's, approved the day before.
    const tomorrow = plans.indexOf('Dec 18, 2026 · Critical lift · Riverside Rooftop Unit Lift')
    const today = plans.indexOf('Dec 17, 2026 · Critical lift · Riverside Rooftop Unit Lift')
    expect(tomorrow).toBeGreaterThan(0)
    expect(today).toBeGreaterThan(tomorrow)
    expect(plans.slice(today + 1).join(' ')).toContain('Load 7,200 lb, rigging 450 lb, hook block 650 lb: 8,300 lb in all.')
    expect(plans.slice(today + 1)).toContain('At 48 ft radius on 70 ft of boom the chart allows 10,400 lb: the load is 79.9% of it.')
    expect(plans.slice(today + 1)).toContain("Critical because 79.9% of the chart, at or over the company's 75.0%; power lines are near the work.")
    expect(plans.slice(today + 1)).toContain('Approved Dec 16, 2026, 02:00 PM CST by Sam Supervisor, Safety Director: Reviewed with the crew lead at the site.')
    expect(plans.slice(tomorrow + 1, today)).toContain('Not approved. A critical lift is not made until it is.')
    expect(plans.filter((l) => NOW_ENTERED.test(l))).toHaveLength(2)
  })

  it('prints each briefing: the lifts it was for, each topic as answered, who signed in and who was refused', async () => {
    const briefings = section(await print('MC-204'), 'LIFT BRIEFINGS')
    const text = briefings.join(' ')
    expect(briefings).toContain('Dec 17, 2026, 07:15 AM CST · Led by Lou Competent, Lift Supervisor')
    expect(briefings).toContain('For the lifts planned that day: Rooftop air handling unit 1, set on its curb (critical).')
    expect(briefings).toContain('Power lines: where they are, the distance kept, and who watches it: Covered.')
    expect(briefings).toContain('Hoisting people: the platform, its trial lift, and fall protection: Does not apply.')
    expect(text).toContain('Signed in (3): Morgan Operator (E-206), operator, Dec 17, 2026, 07:18 AM CST, signed in by the leader;')
    expect(text).toContain('Quinn Roofer, Example Roofing (made up), works in the swing area or near the load')
    expect(text).toContain('Refused Dec 17, 2026, 07:21 AM CST: Casey Rigger (E-208), rigger. Casey Rigger cannot work as rigger on MC-204 today: stopped from Qualified rigger service since Dec 16, 2026.')
    expect(text).toContain('Leader\'s statement: "I led this briefing and covered what is marked covered."')
    // A briefing with no lift planned that day says so.
    expect(section(await print('TC-1'), 'LIFT BRIEFINGS')).toContain('No lift was planned on it that day.')
  })

  it("prints each load chart's rows by boom length, and the second person's check, or that it was not checked", async () => {
    const charts = section(await print('MC-204'), 'LOAD CHARTS')
    expect(charts).toContain("Main boom, full counterweight, outriggers fully extended, 360° · Checked: matches")
    expect(charts).toContain('Typed in by hand by Lou Competent, Dec 06, 2026, 03:00 PM CST.')
    expect(charts).toContain('Boom 38 ft: 10 ft 41,050 lb; 12 ft 36,500 lb; 15 ft 31,300 lb; 20 ft 25,250 lb; 25 ft 21,200 lb; 30 ft 18,250 lb.')
    expect(charts).toContain("Checked against the manufacturer's chart by Pat Inspector, Crane Inspector, Dec 07, 2026, 10:00 AM CST: it matches.")
    const unchecked = section(await print('MC-310'), 'LOAD CHARTS')
    expect(unchecked).toContain('Main boom, full counterweight, outriggers fully extended, 360° · Not checked')
    expect(unchecked).toContain("Not yet checked against the manufacturer's chart: no plan may use it until a second person does.")
    expect(section(await print('MC-310'), 'LIFT PLANS')).toContain('None on record.')
  })
})
