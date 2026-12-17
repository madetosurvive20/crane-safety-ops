import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client.ts'
import { tagOut } from '../src/db/field.ts'
import { seedDemo, seedSecondCompany } from '../src/demo/seed.ts'
import { createAccount } from '../src/web/accounts.ts'
import { createApp } from '../src/web/server.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The lift briefing and corrective action screens over HTTP: a sign-in the
 * rules refuse is refused and kept on record; a person stopped from service
 * does not lead a briefing; an action is reported by anyone, given an owner by
 * staff, marked done by its owner and verified by a second, designated person.
 * The same fictional companies as the other web tests.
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
  // A tag with no corrective action yet, for the tracker's "not tracked" list.
  await tagOut(db, pilot, { equipment_number: 'MC-310', tagged_at: new Date('2026-12-17T14:00:00Z'), reason: 'Swing brake slips under load.', tag_location: 'Cab controls', tagged_by: 'Pat Inspector', recorded_by: 'Pat Inspector', now: NOON })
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
/** The briefing held at `crane` today, from the briefings list. */
async function briefingAt(crane: string, cookie: string): Promise<string> {
  const { html } = await page('/briefings', cookie)
  const card = html.split('<article').find((x) => x.includes(`>${crane}</a></h3>`))!
  return /href="\/briefings\/([0-9a-f-]{36})"/.exec(card)![1]!
}
const idFrom = (res: Response, kind: string) => new RegExp(`/${kind}/([0-9a-f-]{36})`).exec(res.headers.get('location') ?? '')![1]!

describe('lift briefings on the web', () => {
  it('shows the briefings to everyone, and does not let a person stopped from service lead one', async () => {
    const casey = await signIn('pilot_lift', 'casey')
    const t = text((await page('/briefings', casey)).html)
    expect(t).toContain('Held 06:54 AM CST by Avery Director')
    expect(t).toContain('1 refused')
    expect(t).toContain('Not signed in: Drew Signal (signal person)')
    // Casey is assigned to MC-204 as its rigger, but is stopped from service.
    expect((await page('/briefings', casey)).html).not.toContain('/briefings/new?crane=MC-204')
    expect((await get('/briefings/new?crane=MC-204', casey)).status).toBe(403)
    const me = text((await page('/me', casey)).html)
    expect(me).toContain('was refused: Casey Rigger cannot work as rigger on MC-204 today')
  })

  it('refuses a sign-in the rules refuse, and keeps the refusal', async () => {
    const casey = await signIn('pilot_lift', 'casey')
    const id = await briefingAt('MC-204', casey)
    const { csrf } = await page(`/briefings/${id}`, casey)
    const [signIns, refusals] = [await count(db, 'lift_briefing_sign_in'), await count(db, 'lift_briefing_refusal')]
    const res = await post(`/briefings/${id}/sign-in`, { csrf, who: 'me', role: 'rigger', attest: 'yes' }, casey)
    expect(res.status).toBe(422)
    const t = text(await res.text())
    expect(t).toContain('cannot work as rigger on MC-204 today')
    expect(t).toContain('the refusal is on record')
    expect(await count(db, 'lift_briefing_sign_in')).toBe(signIns)
    expect(await count(db, 'lift_briefing_refusal')).toBe(refusals + 1)
    // Signing in for someone else is the leader's, and writes nothing.
    const other = await post(`/briefings/${id}/sign-in`, { csrf, who: 'other', person_name: 'Someone Else', employer: 'Made Up Co', role: 'in_area', attest: 'yes' }, casey)
    expect(other.status).toBe(422)
    expect(await count(db, 'lift_briefing_sign_in')).toBe(signIns)
    expect(await count(db, 'lift_briefing_refusal')).toBe(refusals + 1)
  })

  it('lets the leader sign in a person working near the load, once', async () => {
    const lou = await signIn('pilot_lift', 'lou')
    const id = await briefingAt('MC-204', lou)
    const { html, csrf } = await page(`/briefings/${id}`, lou)
    expect(text(html)).toContain('Casey Rigger')
    const before = await count(db, 'lift_briefing_sign_in')
    const fields = { csrf, who: 'other', person_name: 'Morgan Glazier', employer: 'Example Glass (made up)', role: 'in_area', attest: 'yes' }
    const res = await post(`/briefings/${id}/sign-in`, fields, lou)
    expect(res.status).toBe(303)
    expect(text((await page(`/briefings/${id}`, lou)).html)).toContain('Morgan Glazier')
    expect((await post(`/briefings/${id}/sign-in`, { ...fields, person_name: 'morgan glazier ' }, lou)).status).toBe(422)
    expect(await count(db, 'lift_briefing_sign_in')).toBe(before + 1)
  })

  it('holds a briefing only with every topic answered, and the statement confirmed', async () => {
    const pat = await signIn('pilot_lift', 'pat')
    const { html } = await page('/briefings', pat)
    const crane = /href="\/briefings\/new\?crane=([^"&]+)"/.exec(html)![1]!
    const form = await page(`/briefings/new?crane=${crane}`, pat)
    const topics = [...new Set([...form.html.matchAll(/name="(topic_[a-z_]+)"/g)].map((m) => m[1]!))]
    expect(topics.length).toBeGreaterThan(5)
    const before = await count(db, 'lift_briefing')
    const all = Object.fromEntries(topics.map((t) => [t, 'covered']))
    const missing = await post(`/briefings/new?crane=${crane}`, { csrf: form.csrf, ...all, topic_weather: '', attest: 'yes' }, pat)
    expect(missing.status).toBe(422)
    expect(text(await missing.text())).toContain('Nothing was recorded')
    expect((await post(`/briefings/new?crane=${crane}`, { csrf: form.csrf, ...all }, pat)).status).toBe(422)
    expect(await count(db, 'lift_briefing')).toBe(before)
    const res = await post(`/briefings/new?crane=${crane}`, { csrf: form.csrf, ...all, attest: 'yes' }, pat)
    expect(res.status).toBe(303)
    expect(await count(db, 'lift_briefing')).toBe(before + 1)
    expect(text((await page(`/briefings/${idFrom(res, 'briefings')}`, pat)).html)).toContain('Pat Inspector')
  })
})

describe('corrective actions on the web', () => {
  let action = ''

  it('lets anyone report what needs putting right, and only staff give it an owner', async () => {
    const casey = await signIn('pilot_lift', 'casey')
    const list = text((await page('/actions', casey)).html)
    expect(list).toContain('Overdue')
    expect(list).toContain('Hydraulic hose weeping')
    expect(list).not.toContain('Not tracked yet')
    const form = await page('/actions/new', casey)
    expect(form.html).not.toContain('name="owner"')
    // An owner sent by a crew member is not recorded.
    const res = await post('/actions/new', { csrf: form.csrf, equipment_number: 'MC-204', finding: 'Outrigger pad cracked on the left rear.', owner: 'Casey Rigger', due_on: DAY, action: 'Mine' }, casey)
    expect(res.status).toBe(303)
    action = idFrom(res, 'actions')
    const t = text((await page(`/actions/${action}`, casey)).html)
    expect(t).toContain('Needs an owner')
    expect(t).not.toContain('Owner Casey Rigger')
    const { csrf } = await page(`/actions/${action}`, casey)
    expect((await post(`/actions/${action}/update`, { csrf, kind: 'assigned', owner: 'Casey Rigger', due_on: DAY, action: 'Mine' }, casey)).status).toBe(403)
  })

  it('takes an action from owner to done to verified, with a second person verifying', async () => {
    const pat = await signIn('pilot_lift', 'pat')
    let { csrf } = await page(`/actions/${action}`, pat)
    const assign = await post(`/actions/${action}/update`, { csrf, kind: 'assigned', owner: 'Pat Inspector', due_on: '2026-12-19', action: 'Replace the pad before the crane sets up again.' }, pat)
    expect(assign.status).toBe(303)
    const casey = await signIn('pilot_lift', 'casey')
    const c = await page(`/actions/${action}`, casey)
    expect((await post(`/actions/${action}/update`, { csrf: c.csrf, kind: 'done', note: 'Done.' }, casey)).status).toBe(403)
    ;({ csrf } = await page(`/actions/${action}`, pat))
    expect((await post(`/actions/${action}/update`, { csrf, kind: 'done', note: '' }, pat)).status).toBe(422)
    expect((await post(`/actions/${action}/update`, { csrf, kind: 'done', note: 'New pad fitted; old one scrapped.' }, pat)).status).toBe(303)
    const mine = await page(`/actions/${action}`, pat)
    expect(text(mine.html)).toContain('You marked this done; a second person verifies it.')
    const self = await post(`/actions/${action}/update`, { csrf: mine.csrf, kind: 'verified', note: 'Looks fine.' }, pat)
    expect(self.status).toBe(422)
    expect(text(await self.text())).toContain('Nothing was recorded')
    const lou = await signIn('pilot_lift', 'lou')
    const l = await page(`/actions/${action}`, lou)
    expect((await post(`/actions/${action}/update`, { csrf: l.csrf, kind: 'verified', note: 'Saw the new pad under the outrigger.' }, lou)).status).toBe(303)
    const t = text((await page(`/actions/${action}`, lou)).html)
    expect(t).toContain('Closed')
    expect(t).toContain('Saw the new pad under the outrigger.')
  })

  it('lists open deficiencies and tags with no action yet for staff, and raises one from them', async () => {
    const sam = await signIn('pilot_lift', 'manager')
    const { html } = await page('/actions', sam)
    expect(text(html)).toContain('Not tracked yet')
    const link = /href="(\/actions\/new\?source=(?:deficiency|tag)&amp;id=[^"]+)"/.exec(html)![1]!.replace(/&amp;/g, '&')
    const form = await page(link, sam)
    const res = await post(link, { csrf: form.csrf, finding: 'Raised from the tracker.', owner: 'Lou Competent', due_on: '2026-12-20', action: 'Repair and re-inspect.' }, sam)
    expect(res.status).toBe(303)
    // Once tracked, it leaves the list.
    expect((await page('/actions', sam)).html).not.toContain(link.replace(/&/g, '&amp;'))
    const casey = await signIn('pilot_lift', 'casey')
    expect((await get(link, casey)).status).toBe(403)
  })

  it('keeps each company to its own briefings and actions', async () => {
    const kim = await signIn('example_contractor', 'manager')
    const pat = await signIn('pilot_lift', 'pat')
    const briefing = await briefingAt('MC-204', pat)
    expect((await get(`/briefings/${briefing}`, kim)).status).toBe(404)
    expect((await get(`/actions/${action}`, kim)).status).toBe(404)
    expect(text((await page('/actions', kim)).html)).not.toContain('Outrigger pad')
  })
})
