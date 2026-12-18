import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { createAccount } from '../src/web/accounts.ts'
import { createApp } from '../src/web/server.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * Entries taken on a phone with no signal and sent later: the server's side.
 * The phone's helper (src/web/phone/sw.js) sends a tag, a wind reading or an
 * inspection with a reference, the time Save was pressed and, when it kept it,
 * the phone's clock as it sends it. Each is recorded once, under the person
 * who took it, at the time it was taken; the receipt keeps the phone's times.
 * Made-up company and people, as in the other web tests.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z') // noon in Chicago
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const PASSWORD = 'correct horse battery'
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 1, 2, 3, 4])
const minutes = (n: number) => n * 60_000

let db: Db
let server: Server
let base: string

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, pilot, DAY)
  for (const [username, display_name, role, worker_number] of [
    ['manager', 'Sam Supervisor', 'manager', undefined],
    ['pat', 'Pat Inspector', 'inspector', undefined],
    ['casey', 'Casey Rigger', 'crew', 'E-208'],
  ] as const) {
    await createAccount(db, { tenant_id: pilot.tenant.tenant_id, username, display_name, role, worker_number, password: PASSWORD, created_by: 'test', same_person: true })
  }
  db.actingRole = 'crane_app'
  server = createServer(createApp([pilot], db, { now: () => NOON }))
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, SLOW)
afterAll(async () => {
  server.close()
  await db.close()
})

interface Who {
  cookie: string
  id: string
  csrf: string
}
async function signIn(username: string): Promise<Who> {
  const res = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ company: 'pilot_lift', username, password: PASSWORD }) })
  expect(res.status).toBe(303)
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!
  const token = (await (await fetch(base + '/outbox/token', { headers: { cookie, accept: 'application/json' } })).json()) as { account_id: string; csrf: string }
  return { cookie, id: token.account_id, csrf: token.csrf }
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
const cranePage = async (n: string, who: Who) => text(await (await fetch(`${base}/cranes/${n}`, { headers: { cookie: who.cookie } })).text())

interface Sent {
  ref?: string
  taken?: Date
  /** The phone's clock as it sends a kept entry; leave out for one sent straight away. */
  phoneNow?: Date
  json?: boolean
}
function headersFor(who: Who, s: Sent): Record<string, string> {
  const h: Record<string, string> = { cookie: who.cookie, 'x-entry-ref': s.ref ?? randomUUID(), 'x-taken-at': (s.taken ?? NOON).toISOString() }
  if (s.phoneNow) Object.assign(h, { 'x-entry-late': '1', 'x-phone-now': s.phoneNow.toISOString() })
  if (s.json ?? true) h.accept = 'application/json'
  return h
}
const wind = (who: Who, s: Sent, fields: Record<string, string> = {}) =>
  fetch(base + '/wind', {
    method: 'POST',
    redirect: 'manual',
    headers: { ...headersFor(who, s), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: who.csrf, taken_by: who.id, crane: 'MC-310', speed_mph: '12', source: 'handheld', ...fields }),
  })
const multipart = (path: string, who: Who, s: Sent, fields: Record<string, string>, photos: Uint8Array[] = []) => {
  const form = new FormData()
  for (const [k, v] of Object.entries({ csrf: who.csrf, taken_by: who.id, ...fields })) form.append(k, v)
  photos.forEach((bytes, i) => form.append('photos', new Blob([Buffer.from(bytes)], { type: 'image/jpeg' }), `photo-${i + 1}.jpg`))
  return fetch(base + path, { method: 'POST', redirect: 'manual', headers: headersFor(who, s), body: form })
}
const receipt = async (ref: string) =>
  (
    await db.query<{ record_table: string; sent_late: boolean; taken_at: string; phone_now: string | null; received_at: string; record_time: string; recorded_by: string }>(
      `select record_table, sent_late, to_json(taken_at) #>> '{}' as taken_at, to_json(phone_now) #>> '{}' as phone_now, to_json(received_at) #>> '{}' as received_at,
              to_json(record_time) #>> '{}' as record_time, recorded_by from entry_receipt where ref = $1`,
      [ref],
    )
  )[0]
const iso = (s: string) => new Date(s).toISOString()

describe('an entry sent with its reference', () => {
  it('is recorded once, however often the phone sends it', async () => {
    const casey = await signIn('casey')
    const ref = randomUUID()
    const before = await count(db, 'wind_reading')
    const first = await wind(casey, { ref })
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ ok: true, message: 'Wind reading recorded.', location: '/wind?done=wind' })
    const again = await wind(casey, { ref })
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ ok: true, message: 'Already recorded; nothing was recorded twice.', location: '/wind?done=wind' })
    expect(await count(db, 'wind_reading')).toBe(before + 1)
    expect(await receipt(ref)).toMatchObject({ record_table: 'wind_reading', sent_late: false, phone_now: null, recorded_by: 'Casey Rigger' })
    expect(iso((await receipt(ref))!.record_time)).toBe(NOON.toISOString())
  })

  it('is answered with the page, as before, when it did not ask for JSON', async () => {
    const casey = await signIn('casey')
    const res = await wind(casey, { json: false })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/wind?done=wind')
  })

  it('is refused under another person’s reference, and as someone else’s entry', async () => {
    const casey = await signIn('casey')
    const pat = await signIn('pat')
    const ref = randomUUID()
    expect((await wind(casey, { ref })).status).toBe(200)
    const before = await count(db, 'wind_reading')
    const theirs = await wind(pat, { ref })
    expect(theirs.status).toBe(409)
    expect((await theirs.json()) as object).toMatchObject({ ok: false })
    const takenByCasey = await wind(pat, {}, { taken_by: casey.id })
    expect(takenByCasey.status).toBe(409)
    expect(((await takenByCasey.json()) as { error: string }).error).toContain('entered on this phone by someone else')
    expect(await count(db, 'wind_reading')).toBe(before)
  })

  it('is refused with a reference or a time that is not one', async () => {
    const casey = await signIn('casey')
    const bad = await fetch(base + '/wind', {
      method: 'POST',
      headers: { cookie: casey.cookie, accept: 'application/json', 'x-entry-ref': 'not-a-uuid', 'x-taken-at': NOON.toISOString(), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: casey.csrf, crane: 'MC-310', speed_mph: '12', source: 'handheld' }),
    })
    expect(bad.status).toBe(400)
    const noTime = await fetch(base + '/wind', {
      method: 'POST',
      headers: { cookie: casey.cookie, accept: 'application/json', 'x-entry-ref': randomUUID(), 'x-taken-at': 'yesterday', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: casey.csrf, crane: 'MC-310', speed_mph: '12', source: 'handheld' }),
    })
    expect(noTime.status).toBe(400)
  })
})

describe('an entry kept on the phone and sent later', () => {
  it('is recorded at the time it was taken, corrected for the phone’s clock, and says so on the crane', async () => {
    const casey = await signIn('casey')
    const ref = randomUUID()
    // The phone's clock is 10 minutes fast. By it, the reading was taken at 10:10 and sent at 12:10 (Chicago).
    const res = await wind(casey, { ref, taken: new Date(NOON.getTime() - minutes(110)), phoneNow: new Date(NOON.getTime() + minutes(10)) }, { speed_mph: '9' })
    expect(res.status).toBe(200)
    const r = (await receipt(ref))!
    expect(r.sent_late).toBe(true)
    expect(iso(r.record_time)).toBe('2026-12-17T16:00:00.000Z')
    expect(iso(r.received_at)).toBe(NOON.toISOString())
    expect(iso(r.taken_at)).toBe('2026-12-17T16:10:00.000Z')
    const [reading] = await db.query<{ read_at: string }>(`select to_json(read_at) #>> '{}' as read_at from wind_reading w join entry_receipt e on e.record_id = w.id where e.ref = $1`, [ref])
    expect(iso(reading!.read_at)).toBe('2026-12-17T16:00:00.000Z')
    const page = await cranePage('MC-310', casey)
    expect(page).toContain('Taken on a phone with no signal at Dec 17, 2026, 10:00 AM CST; reached the app at Dec 17, 2026, 12:00 PM CST.')
    expect(page).toContain("The phone's clock was 10 minutes ahead of the app's when it was sent (the phone said Dec 17, 2026, 10:10 AM CST); the time shown is corrected for it.")
  })

  it('is never recorded later than it arrived', async () => {
    const casey = await signIn('casey')
    const ref = randomUUID()
    // A phone 30 minutes slow, sending something it says was taken just now.
    const slow = new Date(NOON.getTime() - minutes(30))
    expect((await wind(casey, { ref, taken: slow, phoneNow: slow })).status).toBe(200)
    expect(iso((await receipt(ref))!.record_time)).toBe(NOON.toISOString())
  })

  it('is refused when kept more than seven days, or taken after it was sent by the phone’s own clock', async () => {
    const casey = await signIn('casey')
    const before = await count(db, 'wind_reading')
    const old = await wind(casey, { taken: new Date(NOON.getTime() - 8 * 86_400_000), phoneNow: NOON })
    expect(old.status).toBe(422)
    expect(((await old.json()) as { error: string }).error).toContain('enter it again by hand, as made now, and write in the note when it was really done')
    const backwards = await wind(casey, { taken: new Date(NOON.getTime() + minutes(5)), phoneNow: NOON })
    expect(backwards.status).toBe(422)
    expect(((await backwards.json()) as { error: string }).error).toContain('taken after it was sent')
    expect(await count(db, 'wind_reading')).toBe(before)
  })

  it('needs to say whose it is', async () => {
    const casey = await signIn('casey')
    const res = await wind(casey, { phoneNow: NOON }, { taken_by: '' })
    expect(res.status).toBe(400)
  })

  it('answers a refusal of the form itself in JSON, with nothing recorded', async () => {
    const casey = await signIn('casey')
    const before = await count(db, 'wind_reading')
    const res = await wind(casey, { phoneNow: NOON }, { speed_mph: '20', gust_mph: '15' })
    expect(res.status).toBe(422)
    expect(((await res.json()) as { ok: boolean; error: string }).error).toContain('A gust is at least the steady speed')
    expect(await count(db, 'wind_reading')).toBe(before)
  })

  it('puts a tag on at the time it was taken, with its photos, once', async () => {
    const casey = await signIn('casey')
    const ref = randomUUID()
    const sent = { ref, taken: new Date(NOON.getTime() - minutes(45)), phoneNow: NOON }
    const fields = { crane: 'MC-204', reason: 'Wire rope birdcaged at the drum.', tag_location: 'Cab door' }
    const [tags, photos] = [await count(db, 'crane_tag'), await count(db, 'record_photo')]
    const res = await multipart('/tag', casey, sent, fields, [JPEG])
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, location: '/cranes/MC-204?done=tagged' })
    expect((await multipart('/tag', casey, sent, fields, [JPEG])).status).toBe(200)
    expect([await count(db, 'crane_tag'), await count(db, 'record_photo')]).toEqual([tags + 1, photos + 1])
    const page = await cranePage('MC-204', casey)
    expect(page).toContain('Tagged out of service')
    expect(page).toContain('tagged Dec 17, 2026, 11:15 AM CST by Casey Rigger · tag at Cab door Taken on a phone with no signal at Dec 17, 2026, 11:15 AM CST; reached the app at Dec 17, 2026, 12:00 PM CST.')
  })

  it('records an inspection on the day it was made, checking the inspector’s designation on that day', async () => {
    const pat = await signIn('pat')
    const ref = randomUUID()
    const items = pilot.vertical.equipment_records!.inspections.find((k) => k.id === 'shift')!.items.filter((i) => !i.applies_to || i.applies_to.includes('telescopic_swing_cab'))
    const answers: Record<string, string> = { crane: 'MC-310', kind: 'shift', attest: 'yes' }
    for (const i of items) answers[`r_${i.id}`] = 'ok'
    // Taken at 4 PM in Chicago the day before, sent at noon today.
    const res = await multipart('/inspect', pat, { ref, taken: new Date('2026-12-16T22:00:00Z'), phoneNow: NOON }, answers, [JPEG])
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, location: '/cranes/MC-310?done=inspected' })
    const [row] = await db.query<{ inspected_on: string }>(`select inspected_on::text as inspected_on from equipment_inspection i join entry_receipt e on e.record_id = i.id where e.ref = $1`, [ref])
    expect(row!.inspected_on).toBe('2026-12-16')
    expect(await cranePage('MC-310', pat)).toContain('Shift inspection · Dec 16, 2026 · Pat Inspector Taken on a phone with no signal at Dec 16, 2026, 04:00 PM CST; reached the app at Dec 17, 2026, 12:00 PM CST.')

    // The manager is not designated to inspect: on any day, kept or not.
    const sam = await signIn('manager')
    const refused = await multipart('/inspect', sam, { taken: new Date('2026-12-16T22:00:00Z'), phoneNow: NOON }, answers)
    expect(refused.status).toBe(422)
    expect(((await refused.json()) as { error: string }).error).toContain('designated')
  })
})

describe('the phone’s helper', () => {
  it('gets who is signed in, the form token and the forms to keep, and nothing without a session', async () => {
    const pat = await signIn('pat')
    const token = (await (await fetch(base + '/outbox/token', { headers: { cookie: pat.cookie, accept: 'application/json' } })).json()) as { name: string; forms: string[] }
    expect(token.name).toBe('Pat Inspector')
    expect(token.forms).toEqual(expect.arrayContaining(['/tag', '/wind', '/inspect?crane=MC-310&kind=shift']))
    const casey = await signIn('casey')
    const crew = (await (await fetch(base + '/outbox/token', { headers: { cookie: casey.cookie, accept: 'application/json' } })).json()) as { forms: string[] }
    expect(crew.forms).toEqual(['/tag', '/wind'])

    const none = await fetch(base + '/outbox/token', { redirect: 'manual', headers: { accept: 'application/json' } })
    expect(none.status).toBe(401)
    expect(await none.json()).toEqual({ ok: false, error: 'Sign in to send it.' })
    expect((await fetch(base + '/outbox/token', { redirect: 'manual' })).status).toBe(303)
  })

  it('is served from the app, which lets only its own scripts run', async () => {
    for (const path of ['/sw.js', '/page.js', '/outbox.js']) {
      const res = await fetch(base + path)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
      expect(res.headers.get('cache-control')).toBe('no-cache')
    }
    const outbox = await fetch(base + '/outbox')
    expect(outbox.status).toBe(200)
    const csp = outbox.headers.get('content-security-policy')!
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("default-src 'none'")
    expect(csp).not.toContain('unsafe')
    expect(text(await outbox.text())).toContain('The outbox needs a browser with scripts switched on.')
  })

  it('finds on each form whose entry it is, and on each page where to say what is kept', async () => {
    const pat = await signIn('pat')
    for (const path of ['/tag', '/wind', '/inspect?crane=MC-310&kind=shift']) {
      const html = await (await fetch(base + path, { headers: { cookie: pat.cookie } })).text()
      expect(html).toContain(`<input type="hidden" name="taken_by" value="${pat.id}">`)
      expect(html).toContain('<p id="outbox-note" role="status" hidden></p>')
      expect(html).toContain('<script src="/page.js" defer></script>')
    }
  })
})

describe('putting the app on the home screen', () => {
  const pngSize = (b: Uint8Array) => {
    const v = new DataView(b.buffer, b.byteOffset)
    return [v.getUint32(16), v.getUint32(20)]
  }

  it('has a manifest and icons, served without signing in', async () => {
    const res = await fetch(base + '/manifest.webmanifest')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8')
    const m = (await res.json()) as { start_url: string; scope: string; display: string; icons: { src: string; sizes: string; type: string; purpose: string }[]; shortcuts: { url: string }[] }
    expect(m).toMatchObject({ start_url: '/', scope: '/', display: 'standalone' })
    expect(m.shortcuts.map((s) => s.url)).toEqual(['/tag', '/wind', '/outbox'])
    for (const icon of m.icons) {
      const file = await fetch(base + icon.src)
      expect(file.status).toBe(200)
      expect(file.headers.get('content-type')).toBe(icon.type)
      if (icon.type === 'image/png') expect(pngSize(new Uint8Array(await file.arrayBuffer())).join('x')).toBe(icon.sizes)
    }
    expect(m.icons.some((i) => i.purpose === 'maskable' && i.sizes === '512x512')).toBe(true)
    const touch = new Uint8Array(await (await fetch(base + '/apple-touch-icon.png')).arrayBuffer())
    expect(pngSize(touch)).toEqual([180, 180])
    expect(res.headers.get('content-security-policy')).toContain("manifest-src 'self'")
  })

  it('is named on every page, the sign-in page too', async () => {
    const pat = await signIn('pat')
    for (const [path, cookie] of [['/login', ''], ['/board', pat.cookie], ['/outbox', '']] as const) {
      const html = await (await fetch(base + path, { headers: cookie ? { cookie } : {} })).text()
      expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest">')
      expect(html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png">')
      expect(html).toContain('<meta name="theme-color" content="#141a22">')
    }
  })
})
