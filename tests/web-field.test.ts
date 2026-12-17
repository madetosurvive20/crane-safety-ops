import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client.ts'
import { seedDemo, seedSecondCompany } from '../src/demo/seed.ts'
import { createAccount } from '../src/web/accounts.ts'
import { parseMultipart } from '../src/web/http.ts'
import { createApp } from '../src/web/server.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The field screens over HTTP: tagging a crane out and taking the tag off,
 * an inspection on the phone with photos, the wind log, registering a crane,
 * and the roster. The same fictional companies as the other web tests.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z') // noon in Chicago
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const other = boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))
const PASSWORD = 'correct horse battery'
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 1, 2, 3, 4])

let db: Db
let server: Server
let base: string

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, pilot, DAY)
  await seedSecondCompany(db, other, DAY)
  for (const [p, username, display_name, role, worker_number] of [
    [pilot, 'manager', 'Sam Supervisor', 'manager', undefined],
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
const upload = (path: string, fields: Record<string, string>, photos: Uint8Array[], cookie: string) => {
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  photos.forEach((bytes, i) => form.append('photos', new Blob([Buffer.from(bytes)], { type: 'image/jpeg' }), `photo-${i + 1}.jpg`))
  return fetch(base + path, { method: 'POST', redirect: 'manual', headers: { cookie }, body: form })
}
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

let tagId = ''

describe('a tag', () => {
  it('is put on from the phone by anyone, with photos, and stops the crane', async () => {
    const casey = await signIn('pilot_lift', 'casey')
    const form = await page('/tag?crane=MC-204', casey)
    expect(form.html).toContain('<option value="MC-204" selected>')
    expect(form.html).toContain('capture="environment"')
    expect(text((await upload('/tag', { csrf: form.csrf, crane: 'MC-204', reason: '' }, [], casey).then((r) => r.text())))).toContain('A tag says why the crane is stopped. Nothing was recorded.')

    const res = await upload('/tag', { csrf: form.csrf, crane: 'MC-204', reason: 'Outrigger pad cracked through.', tag_location: 'Cab controls' }, [JPEG], casey)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/cranes/MC-204?done=tagged')
    const crane = await page('/cranes/MC-204', casey)
    expect(text(crane.html)).toContain('Tagged out of service')
    expect(text(crane.html)).toContain('tagged Dec 17, 2026, 12:00 PM CST by Casey Rigger · tag at Cab controls Outrigger pad cracked through.')
    // Crew see the tag, and no form to take it off.
    expect(crane.html).not.toContain('Take the tag off')
    const photo = /src="\/photos\/([0-9a-f-]{36})"/.exec(crane.html)![1]!
    const img = await get(`/photos/${photo}`, casey)
    expect(img.headers.get('content-type')).toBe('image/jpeg')
    expect(img.headers.get('x-content-type-options')).toBe('nosniff')
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(JPEG)
    // Another company's account cannot see it, even with its address.
    expect((await get(`/photos/${photo}`, await signIn('example_contractor', 'manager'))).status).toBe(404)
    tagId = /action="\/tags\/([0-9a-f-]{36})\/clear"/.exec((await page('/cranes/MC-204', await signIn('pilot_lift', 'pat'))).html)![1]!
  })

  it('comes off only for a person designated to take tags off, who says what was done', async () => {
    const sam = await signIn('pilot_lift', 'manager')
    const asSam = await page('/cranes/MC-204', sam)
    // The manager is not designated to take tags off, so the page offers no form, and the server refuses one sent anyway.
    expect(asSam.html).not.toContain('Take the tag off')
    const refused = await post(`/tags/${tagId}/clear`, { csrf: asSam.csrf, what_was_done: 'Looks fine.' }, sam)
    expect(refused.status).toBe(422)
    expect(text(await refused.text())).toContain('A tag is taken off only by a person designated, on the day, as one of: qualified crane inspector or competent crane inspector, and Sam Supervisor is not designated so on 2026-12-17')
    const casey = await signIn('pilot_lift', 'casey')
    expect((await post(`/tags/${tagId}/clear`, { csrf: (await page('/tag', casey)).csrf, what_was_done: 'x' }, casey)).status).toBe(403)

    const pat = await signIn('pilot_lift', 'pat')
    const asPat = await page('/cranes/MC-204', pat)
    const ok = await post(`/tags/${tagId}/clear`, { csrf: asPat.csrf, what_was_done: 'Replaced the outrigger pad.' }, pat)
    expect(ok.headers.get('location')).toBe('/cranes/MC-204?done=cleared')
    const after = text((await page('/cranes/MC-204?done=cleared', pat)).html)
    expect(after).toContain('Tag taken off. It stays on record.')
    expect(after).toContain('Taken off Dec 17, 2026, 12:00 PM CST by Pat Inspector, Crane Inspector: Replaced the outrigger pad.')
  })
})

describe('an inspection on the phone', () => {
  const shiftItems = () => pilot.vertical.equipment_records!.inspections.find((k) => k.id === 'shift')!.items.filter((i) => !i.applies_to || i.applies_to.includes('telescopic_swing_cab'))

  it('asks every item with nothing chosen, and warns a person not designated for it', async () => {
    const pat = await signIn('pilot_lift', 'pat')
    const form = await page('/inspect?crane=MC-204&kind=shift', pat)
    for (const i of shiftItems()) expect(form.html).toContain(`name="r_${i.id}" value="ok">`)
    expect(form.html).not.toMatch(/type="radio"[^>]* checked/)
    expect(form.html).not.toContain('You are not designated')
    expect(text((await page('/inspect?crane=MC-204&kind=shift', await signIn('pilot_lift', 'manager'))).html)).toContain('You are not designated today as one of')
    expect((await get('/inspect?crane=MC-204&kind=shift', await signIn('pilot_lift', 'casey'))).status).toBe(403)
  })

  it('is refused, with nothing written, while an item is unanswered, and written with its photos once complete', async () => {
    const pat = await signIn('pilot_lift', 'pat')
    const { csrf } = await page('/inspect?crane=MC-204&kind=shift', pat)
    const items = shiftItems()
    const answers: Record<string, string> = { csrf, crane: 'MC-204', kind: 'shift', attest: 'yes' }
    for (const i of items.slice(1)) answers[`r_${i.id}`] = 'ok'
    const [inspections, photos] = [await count(db, 'equipment_inspection'), await count(db, 'record_photo')]
    const refused = await upload('/inspect', answers, [JPEG], pat)
    expect(refused.status).toBe(422)
    const body = text(await refused.text())
    expect(body).toContain(`${items[0]!.label} is not answered. Nothing was recorded.`)
    expect(body).toContain('Photos are not kept when a form is refused: add them again.')
    expect([await count(db, 'equipment_inspection'), await count(db, 'record_photo')]).toEqual([inspections, photos])

    answers[`r_${items[0]!.id}`] = 'deficiency'
    answers[`n_${items[0]!.id}`] = 'Hook latch spring weak.'
    answers[`d_${items[0]!.id}`] = 'not_a_hazard'
    const ok = await upload('/inspect', answers, [JPEG, JPEG], pat)
    expect(ok.headers.get('location')).toBe('/cranes/MC-204?done=inspected')
    expect([await count(db, 'equipment_inspection'), await count(db, 'record_photo')]).toEqual([inspections + 1, photos + 2])
    const crane = text((await page('/cranes/MC-204', pat)).html)
    expect(crane).toContain(`Shift inspection · Dec 17, 2026 · Pat Inspector ${items[0]!.label}: Hook latch spring weak.`)
  })

  it('takes photos only on the forms that carry them', async () => {
    const pat = await signIn('pilot_lift', 'pat')
    const { csrf } = await page('/wind', pat)
    expect((await upload('/wind', { csrf, crane: 'TC-1', speed_mph: '5', source: 'handheld' }, [JPEG], pat)).status).toBe(415)
    expect(parseMultipart(Buffer.from('--b\r\nContent-Disposition: form-data; name="photos"; filename=""\r\n\r\n\r\n--b--\r\n'), 'b')).toEqual({ fields: {}, files: [] })
  })
})

describe('the wind log', () => {
  it('takes a reading from anyone, and shows a crane over its limit as stopped', async () => {
    const casey = await signIn('pilot_lift', 'casey')
    const { csrf } = await page('/wind?crane=MC-310', casey)
    const bad = await post('/wind', { csrf, crane: 'MC-310', speed_mph: '20', gust_mph: '15', source: 'handheld' }, casey)
    expect(text(await bad.text())).toContain('A gust is at least the steady speed')
    expect((await post('/wind', { csrf, crane: 'MC-310', speed_mph: '24', gust_mph: '31', source: 'handheld' }, casey)).headers.get('location')).toBe('/wind?done=wind')
    const wind = text((await page('/wind', casey)).html)
    expect(wind).toContain('MC-310 24 / 31 mph 12:00 PM CST 30 mph Over limit')
    const board = text((await page('/board', await signIn('pilot_lift', 'manager'))).html)
    expect(board).toContain('MC-310 is assigned today (operator Riley Operator) and is not to be used. Wind read Dec 17, 2026, 12:00 PM CST from a handheld anemometer: 24 mph gusting 31 mph, at or over its limit of 30 mph')
  })
})

describe('registering a crane', () => {
  it('is for a manager, with its wind limit and where it comes from', async () => {
    const pat = await signIn('pilot_lift', 'pat')
    expect((await get('/cranes/new', pat)).status).toBe(403)
    const sam = await signIn('pilot_lift', 'manager')
    const { csrf } = await page('/cranes/new', sam)
    const half = await post('/cranes/new', { csrf, equipment_number: 'MC-55', equipment_type: 'telescopic_swing_cab', max_mph: '30', attest: 'yes' }, sam)
    expect(text(await half.text())).toContain('A wind limit is given with where it comes from, or both are left empty. Nothing was recorded.')
    const ok = await post('/cranes/new', { csrf, equipment_number: 'MC-55', equipment_type: 'telescopic_swing_cab', make: 'Example Cranes', model: 'TS-55', max_mph: '30', limit_source: 'TS-55 load chart, page 2', attest: 'yes' }, sam)
    expect(ok.headers.get('location')).toBe('/cranes/MC-55?done=registered')
    expect(text((await page('/cranes/MC-55', sam)).html)).toContain('Limit 30 mph · TS-55 load chart, page 2')
    expect(text(await (await post('/cranes/new', { csrf, equipment_number: 'MC-55', equipment_type: 'telescopic_swing_cab', attest: 'yes' }, sam)).text())).toContain('A crane numbered "MC-55" is already on record.')
  })
})

describe('the roster', () => {
  it('is for managers and inspectors; a manager adds a person; either stops or returns one, saying why', async () => {
    const casey = await signIn('pilot_lift', 'casey')
    expect((await get('/people', casey)).status).toBe(403)
    const pat = await signIn('pilot_lift', 'pat')
    const list = await page('/people', pat)
    expect(text(list.html)).toContain('Casey Rigger E-208 Qualified rigger, Rigging loads for hoisting: stopped since 2026-12-16')
    expect(list.html).not.toContain('Add a person')
    expect((await post('/people', { csrf: list.csrf, worker_number: 'E-400', display_name: 'X' }, pat)).status).toBe(403)

    const sam = await signIn('pilot_lift', 'manager')
    const asSam = await page('/people', sam)
    expect((await post('/people', { csrf: asSam.csrf, worker_number: 'E-400', display_name: 'Quinn Newhire' }, sam)).headers.get('location')).toBe('/people/E-400?done=added')

    const noStatement = await post('/people/E-206/stop', { csrf: list.csrf, program: 'crane_operator', on: DAY, reason: 'Pending a drug test.' }, pat)
    expect(text(await noStatement.text())).toContain('It carries the statement of the person recording it. Nothing was recorded.')
    expect((await post('/people/E-206/stop', { csrf: list.csrf, program: 'crane_operator', on: DAY, reason: 'Pending a drug test.', attest: 'yes' }, pat)).headers.get('location')).toBe('/people/E-206?done=stopped')
    const person = text((await page('/people/E-206', pat)).html)
    expect(person).toContain('Crane operator, Telescopic boom crane, swing cab stopped since 2026-12-17')
    expect(person).toContain('Stopped Dec 17, 2026 · Crane operator Pending a drug test. (Pat Inspector)')
    // The inspector may stop a person, and is not offered the return, nor allowed it.
    expect(person).toContain('A person is returned to service only by a person designated as certificate signer.')
    const notYours = await post('/people/E-206/return', { csrf: list.csrf, program: 'crane_operator', on: DAY, reason: 'Negative.', attest: 'yes' }, pat)
    expect(text(await notYours.text())).toContain('A person is returned to service only by a person designated, on the day, as one of: certificate signer, and Pat Inspector is not designated so on 2026-12-17. Nothing was recorded.')
    expect((await page('/people/E-206', sam)).html).toContain('action="/people/E-206/return"')
    // The board sees it: Morgan Operator is assigned to MC-204 today.
    expect(text((await page('/board', sam)).html)).toContain('Morgan Operator (E-206) is assigned as operator on MC-204 and cannot work as one today: stopped from Crane operator service since 2026-12-17.')
  })
})
