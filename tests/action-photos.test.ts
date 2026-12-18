import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadActions, updateAction } from '../src/db/actions.ts'
import type { Db } from '../src/db/client.ts'
import * as held from '../src/db/held.ts'
import { seedDemo, seedSecondCompany } from '../src/demo/seed.ts'
import { createAccount } from '../src/web/accounts.ts'
import { createApp } from '../src/web/server.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * Photos kept with a corrective action: of what was found when it is raised,
 * and of the work with a progress note, with the work marked done, and with
 * its verification. Written once and sealed, served only to the company, and
 * refused (with nothing written) when a file is not a photo.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z') // noon in Chicago
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const other = boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))
const PASSWORD = 'correct horse battery'
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 1, 2, 3, 4])
const NOT_A_PHOTO = new TextEncoder().encode('%PDF-1.4 not a photo')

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
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
async function page(path: string, cookie: string): Promise<{ html: string; csrf: string }> {
  const res = await get(path, cookie)
  expect(res.status).toBe(200)
  const html = await res.text()
  return { html, csrf: /name="csrf" value="([^"]+)"/.exec(html)![1]! }
}
const photoIds = (html: string) => [...html.matchAll(/src="\/action-photos\/([0-9a-f-]{36})"/g)].map((m) => m[1]!)
const rustAction = async () => (await loadActions(db, pilot)).find((a) => a.finding.startsWith('Surface rust'))!

describe('photos on a corrective action', () => {
  it('are taken by anyone reporting something, kept with the action, and served only to the company', async () => {
    const casey = await signIn('pilot_lift', 'casey')
    const form = await page('/actions/new', casey)
    expect(form.html).toContain('enctype="multipart/form-data"')
    expect(text(form.html)).toContain('Photos of what is wrong (up to 6, 8 MB each)')
    const res = await upload('/actions/new', { csrf: form.csrf, equipment_number: 'MC-204', finding: 'Sling eye worn through the cover.' }, [JPEG, JPEG], casey)
    expect(res.status).toBe(303)
    const id = /^\/actions\/([0-9a-f-]{36})\?done=raised$/.exec(res.headers.get('location')!)![1]!
    const shown = await page(`/actions/${id}`, casey)
    const ids = photoIds(shown.html)
    expect(ids).toHaveLength(2)
    const img = await get(`/action-photos/${ids[0]}`, casey)
    expect(img.headers.get('content-type')).toBe('image/jpeg')
    expect(img.headers.get('x-content-type-options')).toBe('nosniff')
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(JPEG)
    expect((await get(`/action-photos/${ids[0]}`, await signIn('example_contractor', 'manager'))).status).toBe(404)
    expect((await get('/action-photos/not-a-photo', casey)).status).toBe(404)
  })

  it('refuses a file that is not a photo, and writes neither the action nor any photo', async () => {
    const casey = await signIn('pilot_lift', 'casey')
    const form = await page('/actions/new', casey)
    const [actions, photos] = [await count(db, 'action_item'), await count(db, 'action_photo')]
    const res = await upload('/actions/new', { csrf: form.csrf, finding: 'Something else.' }, [NOT_A_PHOTO], casey)
    expect(res.status).toBe(422)
    expect(text(await res.text())).toContain('Photo 1 (photo-1.jpg) is not a JPEG, PNG, WebP or HEIC image. Nothing was recorded.')
    expect([await count(db, 'action_item'), await count(db, 'action_photo')]).toEqual([actions, photos])
  })

  it('shows the photos of what was found and of the work, and tells the verifier a photo is not a verification', async () => {
    const pat = await signIn('pilot_lift', 'pat')
    const rust = await rustAction()
    const shown = await page(`/actions/${rust.id}`, pat)
    expect(photoIds(shown.html)).toHaveLength(2)
    expect(shown.html).toContain('alt="Made up: a drawing standing in for a photo of slab 3 painted."')
    expect(text(shown.html)).toContain('A photo was kept with the work; it is on the history below. Look at the work itself: a photo supports a verification, it is not one.')

    const res = await upload(`/actions/${rust.id}/update`, { csrf: shown.csrf, kind: 'verified', note: 'Looked at slab 3 on the crane: painted, no rust showing.' }, [JPEG], pat)
    expect(res.status).toBe(303)
    const after = await rustAction()
    const verified = after.updates.find((u) => u.kind === 'verified')!
    expect(after.photos!.map((ph) => [ph.update_id, ph.position, ph.recorded_by])).toEqual([
      [null, 1, 'Lou Competent'],
      [after.updates.find((u) => u.kind === 'done')!.id, 1, 'Sam Supervisor'],
      [verified.id, 1, 'Pat Inspector'],
    ])
    expect(photoIds((await page(`/actions/${rust.id}`, pat)).html)).toHaveLength(3)
  })

  it('are kept with the work, not with a change of owner or due date', async () => {
    const hose = (await loadActions(db, pilot)).find((a) => a.finding.startsWith('Hydraulic hose'))!
    const photos = await count(db, 'action_photo')
    await expect(
      updateAction(db, pilot, { action_id: hose.id, kind: 'due_changed', due_on: '2026-12-20', note: 'Hose arrives late.', by_name: 'Sam Supervisor', on: DAY, today: DAY, recorded_by: 'Sam Supervisor', photos: [{ bytes: JPEG }] }),
    ).rejects.toThrow('Photos are kept with the work (progress, done, verified, not verified), not with due date moved. Nothing was recorded.')
    expect(await count(db, 'action_photo')).toBe(photos)
  })

  it('are written once and sealed, and cannot be put on another action’s update', async () => {
    const who = { tenant_id: pilot.tenant.tenant_id }
    await expect(held.asTenant(db, who, () => db.query("update action_photo set caption = 'changed'"))).rejects.toThrow()
    await expect(held.asTenant(db, who, () => db.query('delete from action_photo'))).rejects.toThrow()
    const seal = await held.verifySeal(db, who)
    expect(seal.problems).toEqual([])
    expect((await db.query<{ n: number }>("select count(*)::int as n from record_seal where tenant_id = 'pilot_lift' and table_name = 'action_photo'"))[0]!.n).toBe(await count(db, 'action_photo'))

    const actions = await loadActions(db, pilot)
    const rust = actions.find((a) => a.finding.startsWith('Surface rust'))!
    const hose = actions.find((a) => a.finding.startsWith('Hydraulic hose'))!
    await expect(
      held.asTenant(db, who, () =>
        db.query(
          `insert into action_photo (tenant_id, vertical_id, action_id, update_id, position, content_type, byte_size, sha256, content, recorded_by)
           values ($1, $2, $3, $4, 1, 'image/jpeg', 3, repeat('a', 64), '\\x010203', 'test')`,
          [pilot.tenant.tenant_id, pilot.vertical.identity.vertical_id, hose.id, rust.updates[0]!.id],
        ),
      ),
    ).rejects.toThrow(/foreign key/)
  })
})
