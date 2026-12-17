import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Advisor, AdvisorError, demoAdvisor } from '../src/ai/advisor.ts'
import type { Db } from '../src/db/client.ts'
import { tagOut } from '../src/db/field.ts'
import { seedDemo, seedSecondCompany } from '../src/demo/seed.ts'
import { createAccount } from '../src/web/accounts.ts'
import { createApp } from '../src/web/server.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The AI screens over HTTP, with the demo advisor (no model is called): only
 * managers and inspectors, only in a company that switched the advisor on;
 * every answer is on record with what it was shown; a suggestion the rules
 * drop is never offered; a decision gives its reason and is not changed; a
 * chart read from a photo goes to the chart form for a person to check.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z')
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const other = boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))
const PASSWORD = 'correct horse battery'
const PNG = readFileSync('tests/fixtures/chart.png')

/** The demo advisor, except that it says a crane is safe when asked to, or fails when asked to. */
const testAdvisor: Advisor = {
  name: demoAdvisor.name,
  async ask(request) {
    if (request.task === 'answer' && /\bunsafe-test\b/.test(request.instruction)) return { model: 'demo', output: { answer: 'MC-204 is safe to use.', cites: ['crane/MC-204'], records_do_not_say: false } as never }
    if (request.task === 'answer' && /\bfail-test\b/.test(request.instruction)) throw new AdvisorError('The AI provider did not answer.')
    return demoAdvisor.ask(request)
  },
}

let db: Db
let server: Server
let base: string

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, pilot, DAY)
  await seedSecondCompany(db, other, DAY)
  await tagOut(db, pilot, { equipment_number: 'MC-310', tagged_at: new Date('2026-12-17T14:00:00Z'), reason: 'Swing brake slips under load.', tag_location: 'Cab controls', tagged_by: 'Pat Inspector', recorded_by: 'Pat Inspector', now: NOON })
  for (const [p, username, display_name, role, worker_number] of [
    [pilot, 'manager', 'Sam Supervisor', 'manager', undefined],
    [pilot, 'pat', 'Pat Inspector', 'inspector', undefined],
    [pilot, 'casey', 'Casey Rigger', 'crew', 'E-208'],
    [other, 'manager', 'Kim Owner', 'manager', undefined],
  ] as const) {
    await createAccount(db, { tenant_id: p.tenant.tenant_id, username, display_name, role, worker_number, password: PASSWORD, created_by: 'test', same_person: true })
  }
  db.actingRole = 'crane_app'
  server = createServer(createApp([pilot, other], db, { now: () => NOON, advisor: testAdvisor }))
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
const aiId = (res: Response) => /\/ai\/([0-9a-f-]{36})/.exec(res.headers.get('location') ?? '')![1]!

describe('the AI advisor on the web', () => {
  it('is for managers and inspectors, and only where the company switched it on', async () => {
    const casey = await signIn('pilot_lift', 'casey')
    expect((await get('/ai', casey)).status).toBe(403)
    expect((await page('/cranes', casey)).html).not.toContain('href="/ai"')
    const sam = await signIn('pilot_lift', 'manager')
    expect((await page('/board', sam)).html).toContain('href="/ai"')
    const kim = await signIn('example_contractor', 'manager')
    expect((await page('/board', kim)).html).not.toContain('href="/ai"')
    const res = await get('/ai', kim)
    if (res.status === 200) expect(text(await res.text())).toContain('not switched on for this company')
    else expect(res.status).toBe(404)
  })

  it('shows the risk ranking from the published formula, and explains the top three on record', async () => {
    const pat = await signIn('pilot_lift', 'pat')
    const { html, csrf } = await page('/ai', pat)
    const t = text(html)
    expect(t).toContain('Risk ranking')
    expect(t).toContain('How the score is counted')
    expect(t).toContain('A low score does not mean a crane is fit to use')
    // MC-310 is tagged and has a hazard: it is first.
    expect(html.indexOf('/cranes/MC-310')).toBeLessThan(html.indexOf('/cranes/LC-150'))
    const before = await count(db, 'ai_output')
    const res = await post('/ai/explain', { csrf }, pat)
    expect(res.status).toBe(303)
    const id = aiId(res)
    const r = text((await page(`/ai/${id}`, pat)).html)
    expect(r).toContain('Shown')
    expect(r).toContain('Next step:')
    expect(r).toContain('What it was shown')
    expect(r).toMatch(/SHA-256 [0-9a-f]{64}/)
    expect(await count(db, 'ai_output')).toBe(before + 1)
    // The hub now shows it, for today.
    expect(text((await page('/ai', pat)).html)).toContain('The top three, explained')
  })

  it('offers only suggestions the rules pass, keeps the dropped ones with why, and records each decision once', async () => {
    const sam = await signIn('pilot_lift', 'manager')
    const { csrf } = await page('/ai', sam)
    const id = aiId(await post('/ai/suggest', { csrf }, sam))
    const { html, csrf: c2 } = await page(`/ai/${id}`, sam)
    const t = text(html)
    expect(t).toMatch(/Dropped by the rules \([1-9]/)
    expect(t).toContain('A suggestion that breaks a safety rule is never offered')
    // A decision needs a reason.
    const none = await post(`/ai/${id}/decide`, { csrf: c2, item: '0', decision: 'accepted', reason: ' ' }, sam)
    expect(none.status).toBe(422)
    expect(text(await none.text())).toContain('A decision gives its reason')
    expect((await post(`/ai/${id}/decide`, { csrf: c2, item: '0', decision: 'accepted', reason: 'Route makes sense for the morning.' }, sam)).status).toBe(303)
    const again = await post(`/ai/${id}/decide`, { csrf: c2, item: '0', decision: 'dismissed', reason: 'Changed my mind.' }, sam)
    expect(again.status).toBe(422)
    expect(text(await again.text())).toContain('a decision is not changed')
    expect(text((await page(`/ai/${id}`, sam)).html)).toContain('Accepted by Sam Supervisor')
    expect((await post(`/ai/${id}/decide`, { csrf: c2, item: '99', decision: 'accepted', reason: 'x' }, sam)).status).toBe(422)
  })

  it('answers from the records with links to them, withholds an answer that says a crane is safe, and records a failure', async () => {
    const pat = await signIn('pilot_lift', 'pat')
    const { csrf } = await page('/ai', pat)
    const ok = aiId(await post('/ai/ask', { csrf, question: 'Which corrective actions are overdue?' }, pat))
    const a = await page(`/ai/${ok}`, pat)
    expect(text(a.html)).toContain('From these records')
    expect(a.html).toMatch(/<li><a href="\/(actions|cranes)\/[^"]+">[^<]*overdue[^<]*<\/a> <span class="muted mono">board\/\d+<\/span>/)

    const bad = aiId(await post('/ai/ask', { csrf, question: 'unsafe-test: can MC-204 work?' }, pat))
    const b = text((await page(`/ai/${bad}`, pat)).html)
    expect(b).toContain('Withheld by the rules')
    expect(b).not.toMatch(/class="answer"/)
    // A withheld answer is not decided on.
    expect((await post(`/ai/${bad}/decide`, { csrf, item: '0', decision: 'accepted', reason: 'x' }, pat)).status).toBe(422)

    const failed = aiId(await post('/ai/ask', { csrf, question: 'fail-test: anything' }, pat))
    expect(text((await page(`/ai/${failed}`, pat)).html)).toContain('The AI provider did not answer.')

    expect((await post('/ai/ask', { csrf, question: '' }, pat)).status).toBe(422)
  })

  it('reads a load chart from a photo, keeps the photo with the record, and hands the rows to the chart form', async () => {
    const pat = await signIn('pilot_lift', 'pat')
    const { csrf } = await page('/ai/chart', pat)
    const form = new FormData()
    form.set('csrf', csrf)
    form.set('equipment_number', 'MC-204')
    form.set('photo', new Blob([PNG], { type: 'image/png' }), 'chart.png')
    const res = await fetch(base + '/ai/chart', { method: 'POST', redirect: 'manual', headers: { cookie: pat }, body: form })
    expect(res.status).toBe(303)
    const id = aiId(res)
    const r = await page(`/ai/${id}`, pat)
    expect(text(r.html)).toContain('these rows are made up')
    expect(r.html).toContain(`/charts/new?ai=${id}`)
    const img = await get(`/ai/${id}/image/1`, pat)
    expect(img.status).toBe(200)
    expect(img.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await img.arrayBuffer()).equals(PNG)).toBe(true)
    const chartHtml = (await page(`/charts/new?ai=${id}`, pat)).html
    expect(chartHtml).toContain('<option selected>MC-204</option>')
    const chart = text(chartHtml)
    expect(chart).toContain('Rows read from a photo')

    // Not an image: refused, nothing recorded.
    const before = await count(db, 'ai_output')
    const bad = new FormData()
    bad.set('csrf', csrf)
    bad.set('equipment_number', 'MC-204')
    bad.set('photo', new Blob(['not a picture'], { type: 'image/png' }), 'x.png')
    const refused = await fetch(base + '/ai/chart', { method: 'POST', redirect: 'manual', headers: { cookie: pat }, body: bad })
    expect(refused.status).toBe(422)
    expect(text(await refused.text())).toContain('JPEG, PNG or WebP')
    expect(await count(db, 'ai_output')).toBe(before)
  })

  it('drafts the wording of a corrective action into the form, for a person to record', async () => {
    const pat = await signIn('pilot_lift', 'pat')
    const { html } = await page('/actions', pat)
    const link = /href="\/actions\/new\?source=tag&amp;id=([0-9a-f-]{36})"/.exec(html)!
    const form = await page(`/actions/new?source=tag&id=${link[1]}`, pat)
    expect(form.html).toContain('Draft the wording')
    const res = await post(`/ai/draft?source=tag&id=${link[1]}`, { csrf: form.csrf }, pat)
    expect(res.status).toBe(303)
    const to = res.headers.get('location')!
    expect(to).toMatch(/^\/actions\/new\?source=tag&id=.+&ai=[0-9a-f-]{36}$/)
    const drafted = text((await page(to, pat)).html)
    expect(drafted).toContain('drafted by the AI')
    expect(drafted).toContain('MC-310: Swing brake slips under load.')
  })
})
