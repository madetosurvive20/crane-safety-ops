import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client.ts'
import { seedDemo, seedSecondCompany } from '../src/demo/seed.ts'
import { createAccount } from '../src/web/accounts.ts'
import { createApp } from '../src/web/server.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The lift planning screens over HTTP: a load chart entered by one person and
 * checked by another; a plan shown with its working before it is recorded,
 * refused when it breaks a rule; a critical plan approved only by a designated
 * person who did not plan it. The same fictional companies as the other web
 * tests.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z') // noon in Chicago
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const other = boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))
const PASSWORD = 'correct horse battery'

let db: Db
let server: Server
let base: string

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, pilot, DAY)
  await seedSecondCompany(db, other, DAY)
  for (const [p, username, display_name, role, worker_number] of [
    [pilot, 'manager', 'Sam Supervisor', 'manager', undefined],
    [pilot, 'lou', 'Lou Competent', 'inspector', undefined],
    [pilot, 'pat', 'Pat Inspector', 'inspector', undefined],
    [pilot, 'casey', 'Casey Rigger', 'crew', 'E-208'],
    [other, 'manager', 'Kim Owner', 'manager', undefined],
  ] as const) {
    await createAccount(db, { tenant_id: p.tenant.tenant_id, username, display_name, role, worker_number, password: PASSWORD, created_by: 'test', same_person: true })
  }
  db.actingRole = 'crane_app'
  server = createServer(createApp([pilot, other], db, { now: () => NOON }))
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, SLOW)
afterAll(async () => {
  server.close()
  await db.close()
})

const post = (path: string, fields: Record<string, string>, cookie: string) =>
  fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: new URLSearchParams(fields) })
const get = (path: string, cookie: string) => fetch(base + path, { redirect: 'manual', headers: { cookie } })
async function signIn(company: string, username: string): Promise<string> {
  const res = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ company, username, password: PASSWORD }) })
  expect(res.status).toBe(303)
  return res.headers.get('set-cookie')!.split(';')[0]!
}
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
async function page(path: string, cookie: string): Promise<{ html: string; csrf: string }> {
  const res = await get(path, cookie)
  expect(res.status).toBe(200)
  const html = await res.text()
  return { html, csrf: csrfOf(html) }
}

// A chart for MC-310 (60-ton), entered here: at 70 ft boom, 40 ft is 19,000 lb.
const ROWS = ['70 30 22850', '70 40 19000', '70 50 15600', '90 30 21000', '90 40 17450', '90 50 14350'].join('\n')

describe('lift planning on the web', () => {
  let chart = ''
  let plan = ''

  it('shows everyone the lifts planned and the charts, and lets only staff plan', async () => {
    const casey = await signIn('pilot_lift', 'casey')
    const t = text((await page('/lifts', casey)).html)
    expect(t).toContain('Rooftop air handling unit 1, set on its curb')
    expect(t).toContain('Critical · approved')
    expect(t).toContain('Rooftop air handling unit 2, set on its curb')
    expect(t).toContain('Critical · not approved')
    expect(t).not.toContain('Plan a lift')
    expect((await get('/lifts/new', casey)).status).toBe(403)
    expect((await get('/charts/new', casey)).status).toBe(403)
    // Another company sees none of it.
    const kim = await signIn('example_contractor', 'manager')
    expect(text((await page('/lifts', kim)).html)).toContain('No lifts planned from today.')
  })

  it('takes a chart from one person and its check from a designated other', async () => {
    const lou = await signIn('pilot_lift', 'lou')
    const form = await page('/charts/new?crane=MC-310', lou)
    const fields = { csrf: form.csrf, equipment_number: 'MC-310', title: 'Main boom, 360°, outriggers fully extended (second entry)', source: 'Example Cranes TS-60 load chart, page 5 (made up)', rows: ROWS, attest: 'yes' }
    const bad = await post('/charts/new', { ...fields, rows: '70 30 22,850' }, lou)
    expect(bad.status).toBe(422)
    expect(text(await bad.text())).toContain('Line 1 ("70 30 22,850") is not three numbers')
    const res = await post('/charts/new', fields, lou)
    expect(res.status).toBe(303)
    chart = /\/charts\/([^?]+)/.exec(res.headers.get('location')!)![1]!
    const mine = text((await page(`/charts/${chart}`, lou)).html)
    expect(mine).toContain('Not checked yet')
    expect(mine).toContain('You entered this chart; a second person checks it.')

    const pat = await signIn('pilot_lift', 'pat')
    const theirs = await page(`/charts/${chart}`, pat)
    expect(text(theirs.html)).toContain("Check it against the manufacturer's chart")
    expect((await post(`/charts/${chart}/check`, { csrf: theirs.csrf, result: 'matches', attest: 'yes' }, pat)).status).toBe(303)
    expect(text((await page(`/charts/${chart}`, pat)).html)).toContain("Checked: matches")
  })

  it('shows the working before recording, records nothing that breaks a rule, and records a plan that keeps them', async () => {
    const lou = await signIn('pilot_lift', 'lou')
    const form = await page('/lifts/new', lou)
    expect(form.html).toContain(chart)
    const fields = {
      csrf: form.csrf,
      chart_id: chart,
      lift_date: DAY,
      site: 'North Yard',
      description: 'Generator skid',
      load_lb: '20000',
      rigging_lb: '300',
      hook_block_lb: '700',
      boom_ft: '70',
      radius_ft: '38',
      support: 'outriggers',
      crane_weight_lb: '90000',
      mat_length_ft: '5',
      mat_width_ft: '5',
      allowable_psf: '4000',
      allowable_source: 'yard soils report (made up)',
      power_lines: 'none_in_reach',
      setup_support: 'outriggers_full',
      counterweight_lb: '22000',
    }
    const before = await count(db, 'lift_plan')
    const preview = await post('/lifts/new', { ...fields, do: 'preview' }, lou)
    expect(preview.status).toBe(200)
    const shown = text(await preview.text())
    expect(shown).toContain('Cannot be planned as it is')
    expect(shown).toContain('The total load, 21,000 lb, is 110.6% of the chart capacity of 19,000 lb: over the chart')
    expect(shown).toContain('At 70 ft boom, a radius of 38 ft is read at 40 ft, the next radius out on the chart: 19,000 lb.')
    const over = await post('/lifts/new', { ...fields, do: 'record', attest: 'yes' }, lou)
    expect(over.status).toBe(422)
    expect(text(await over.text())).toContain('Nothing was recorded.')
    expect(await count(db, 'lift_plan')).toBe(before)

    // 15,000 + 300 + 700 = 16,000 lb, 84.3% of 19,000: critical.
    const ok = { ...fields, load_lb: '15,000' }
    expect((await post('/lifts/new', { ...ok, do: 'record' }, lou)).status).toBe(422)
    const res = await post('/lifts/new', { ...ok, do: 'record', attest: 'yes' }, lou)
    expect(res.status).toBe(303)
    plan = /\/lifts\/([^?]+)/.exec(res.headers.get('location')!)![1]!
    const t = text((await page(`/lifts/${plan}`, lou)).html)
    expect(t).toContain('Critical · not approved')
    expect(t).toContain('84.3% of the chart, at or over the company\'s 75.0%')
    expect(t).toContain('You planned this lift; a plan is approved by someone else.')
    expect(await count(db, 'lift_plan')).toBe(before + 1)
  })

  it('stops the board until a designated person other than the planner approves the critical plan', async () => {
    const sam = await signIn('pilot_lift', 'manager')
    expect(text((await page('/board', sam)).html)).toContain('critical lift planned today ("Generator skid" at North Yard: 84.3% of the chart')
    const pat = await signIn('pilot_lift', 'pat')
    const seen = await page(`/lifts/${plan}`, pat)
    expect(text(seen.html)).toContain('A plan is approved by a person designated as lift plan approver.')
    const refused = await post(`/lifts/${plan}/approve`, { csrf: seen.csrf, attest: 'yes' }, pat)
    expect(refused.status).toBe(422)
    expect(text(await refused.text())).toContain('Pat Inspector is not designated so on 2026-12-17. Nothing was recorded.')

    const mine = await page(`/lifts/${plan}`, sam)
    expect((await post(`/lifts/${plan}/approve`, { csrf: mine.csrf, note: 'Reviewed the ground with the yard lead.', attest: 'yes' }, sam)).status).toBe(303)
    const t = text((await page(`/lifts/${plan}`, sam)).html)
    expect(t).toContain('Critical · approved')
    expect(t).toContain('Reviewed the ground with the yard lead.')
    expect(text((await page('/board', sam)).html)).toContain('critical lift today ("Generator skid" at North Yard, 84.3% of the chart), planned by Lou Competent and approved by Sam Supervisor.')
  })
})
