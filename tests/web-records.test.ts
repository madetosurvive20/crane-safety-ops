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
 * The screens for certification evidence and for assembly and disassembly
 * work: what is on file, a check of the file toward a certification, entering
 * evidence in two steps, and recording A/D work with the director and crew
 * held to their certifications. A refused form writes nothing.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z') // noon in Chicago
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const other = boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))
const PASSWORD = 'correct horse battery'
const cfg = pilot.vertical.equipment_records!

let db: Db
let server: Server
let base: string

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, pilot, DAY)
  await seedSecondCompany(db, other, DAY)
  for (const [p, username, display_name, role, worker_number] of [
    [pilot, 'pat', 'Pat Inspector', 'inspector', undefined],
    [pilot, 'drew', 'Drew Signal', 'inspector', 'E-203'],
    [pilot, 'casey', 'Casey Rigger', 'crew', 'E-208'],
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
async function signIn(username: string): Promise<string> {
  const res = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ company: 'pilot_lift', username, password: PASSWORD }) })
  expect(res.status).toBe(303)
  return res.headers.get('set-cookie')!.split(';')[0]!
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
async function page(path: string, cookie: string): Promise<{ html: string; text: string; csrf: string }> {
  const res = await get(path, cookie)
  expect(res.status).toBe(200)
  const html = await res.text()
  return { html, text: text(html), csrf: /name="csrf" value="([^"]+)"/.exec(html)![1]! }
}

describe('certification evidence', () => {
  it('shows what is on file, with what each piece says', async () => {
    const pat = await signIn('pat')
    const drew = await page('/people/E-203', pat)
    expect(drew.text).toContain('Evidence on file')
    expect(drew.text).toContain('Signal person practical test · May 30, 2026 · Passed')
    expect(drew.text).toContain('conducted by Lee Evaluator')
    expect(drew.html).toContain('href="/people/E-203/evidence"')
  })

  it('reads the file toward a certification, and says it certifies no one', async () => {
    const pat = await signIn('pat')
    const ready = await page('/people/E-206?check=crane_operator:telescopic_swing_cab', pat)
    // Certified in May on an evaluation from May: certifying again needs a new one.
    expect(ready.text).toContain('Not yet: Crane operator, telescopic boom crane, swing cab.')
    expect(ready.text).toContain('This would follow the certification of May 21, 2026, so it rests on a new evaluation by the employer on this type of crane, dated after it.')
    expect(ready.text).toContain('What it would rely on: Crane operator certification by an accredited testing organization')
    expect(ready.text).toContain('This reads the file; it certifies no one.')
    const notYet = await page('/people/E-208?check=crane_operator:telescopic_swing_cab', pat)
    expect(notYet.text).toContain('Not yet: Crane operator, telescopic boom crane, swing cab.')
    expect(notYet.text).toContain('There is no certification by an accredited crane operator testing organization, licence, or audited employer program qualification for this type of crane, good on the day on file')
    expect((await page('/people/E-208?check=crane_operator:no_such_class', pat)).text).toContain('There is no such program or class.')
  })

  it('is entered in two steps, the second asking only for what the kind says', async () => {
    const pat = await signIn('pat')
    const first = await page('/people/E-208/evidence', pat)
    expect(first.html).toContain('<option value="crane_certification">')
    expect(first.html).not.toContain('<option value="service_stopped">')
    const second = await page('/people/E-208/evidence?kind=crane_certification&program=crane_operator', pat)
    expect(second.text).toContain('Testing organization')
    expect(second.html).toContain('<select name="d_type" required>')
    expect(second.html).toContain('<option value="telescopic_swing_cab">Telescopic boom crane, swing cab</option>')
    expect(second.html).toContain('<input type="date" name="valid_until" required')
  })

  it('refuses what the kind needs and does not have, a date after today, or an entry not attested, and writes nothing', async () => {
    const pat = await signIn('pat')
    const { csrf } = await page('/people/E-208/evidence', pat)
    const before = await count(db, 'certification_evidence')
    const base0 = { csrf, kind: 'crane_certification', program: 'crane_operator', event_date: '2026-12-10', result: 'pass', summary: 'Card seen.', attest: 'yes', d_issuer: 'Example Crane Certification Board', d_type: 'telescopic_swing_cab', valid_until: '2031-12-10' }
    const noNumber = await post('/people/E-208/evidence', base0, pat)
    expect(noNumber.status).toBe(422)
    expect(text(await noNumber.text())).toContain('Crane operator certification by an accredited testing organization needs its certificate number. Nothing was recorded.')
    const later = await post('/people/E-208/evidence', { ...base0, d_number: 'ECCB-9999', event_date: '2026-12-20' }, pat)
    expect(text(await later.text())).toContain('The evidence is dated 2026-12-20, after today: it is entered once it exists. Nothing was recorded.')
    const unsigned = await post('/people/E-208/evidence', { ...base0, d_number: 'ECCB-9999', attest: '' }, pat)
    expect(text(await unsigned.text())).toContain('The entry is made only by someone who has seen the record it comes from, and says so. Nothing was recorded.')
    expect(await count(db, 'certification_evidence')).toBe(before)

    const res = await post('/people/E-208/evidence', { ...base0, d_number: 'ECCB-9999', d_capacity: '40 tons' }, pat)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/people/E-208?done=evidence#evidence')
    const after = await page('/people/E-208?done=evidence&check=crane_operator:telescopic_swing_cab', pat)
    expect(after.text).toContain('Evidence entered. It is written once')
    expect(after.text).toContain('Certificate number: ECCB-9999.')
    expect(after.text).toContain('Expires: Dec 10, 2031.')
    expect(after.text).toMatch(/Card seen\. Entered \w{3} \d+, \d{4}, [\d:]+ [AP]M C[SD]T by Pat Inspector/)
    // Now the certification is on file; the evaluation and the training are still not.
    expect(after.text).not.toContain('There is no certification by an accredited')
    expect(after.text).toContain('There is no evaluation by the employer on this type of crane on file')
    const [{ n }] = (await db.query("select count(*)::int as n from certification_evidence_detail d join certification_evidence e on e.id = d.id where e.summary = 'Card seen.'")) as [{ n: number }]
    expect(n).toBe(1)
  })

  it('is not entered by the person it is about, nor by crew', async () => {
    const drew = await signIn('drew')
    expect((await get('/people/E-203/evidence', drew)).status).toBe(403)
    expect((await page('/people/E-203', drew)).text).toContain('Evidence about you is entered by someone else')
    expect((await page('/people/E-206/evidence', drew)).text).toContain('Enter evidence')
    expect((await get('/people/E-208/evidence', await signIn('casey'))).status).toBe(403)
  })
})

describe('assembly and disassembly work', () => {
  const answers = (work: string, type: string) =>
    Object.fromEntries(
      cfg.assembly!.checks
        .filter((c) => (!c.applies_to || c.applies_to.includes(type)) && (!c.work || c.work.includes(work)))
        .flatMap((c) => [
          [`k_${c.id}`, 'done'],
          [`n_${c.id}`, 'Checked.'],
        ]),
    )
  const climb = (csrf: string, crew: Record<string, string>) => ({
    csrf,
    work: 'climbing',
    site: 'Harbor Street Steel Erection',
    started_on: DAY,
    completed_on: DAY,
    configuration: '9 mast sections, 60 m jib, free-standing at 46 m.',
    director_number: 'E-201',
    procedures: 'manufacturer',
    procedures_reviewed: 'yes',
    ...crew,
    ...answers('climbing', 'tower_crane'),
    attest: 'yes',
  })

  it("shows a tower crane's work on its page", async () => {
    const pat = await signIn('pat')
    const tc1 = await page('/cranes/TC-1', pat)
    expect(tc1.html).toContain('id="assembly"')
    expect(tc1.text).toContain('Erecting · Oct 16, 2026 to Oct 18, 2026 · Harbor Street Steel Erection')
    expect(tc1.text).toContain('Directed by Avery Director E-201')
    expect(tc1.text).toContain('Blake Rigger (rigger, instructed)')
    expect(tc1.html).toContain('href="/cranes/TC-1/assembly"')
  })

  it('is recorded in two steps, the second with only the checks that apply to the work', async () => {
    const pat = await signIn('pat')
    const first = await page('/cranes/TC-1/assembly', pat)
    expect(first.html).toContain('<option value="climbing">')
    expect(first.html).not.toContain('<option value="jib_counterweight">')
    const second = await page('/cranes/TC-1/assembly?work=climbing', pat)
    expect(second.html).toContain('name="k_host_structure"')
    expect(second.html).not.toContain('name="k_foundation"')
    expect(second.text).toContain('Avery Director (E-201) · certified')
  })

  it('refuses a crew member not certified for the role, or a check unanswered, and writes nothing', async () => {
    const pat = await signIn('pat')
    const { csrf } = await page('/cranes/TC-1/assembly?work=climbing', pat)
    const before = await count(db, 'equipment_assembly')
    const casey = await post('/cranes/TC-1/assembly', climb(csrf, { crew_0_person: 'E-208', crew_0_role: 'rigger', crew_0_briefed: 'yes' }), pat)
    expect(casey.status).toBe(422)
    expect(text(await casey.text())).toMatch(/Casey Rigger \(E-208\) cannot be on the crew as rigger: .*Nothing was recorded\./)
    const unanswered = climb(csrf, { crew_0_person: 'E-202', crew_0_role: 'rigger', crew_0_briefed: 'yes' }) as Record<string, string>
    delete unanswered.k_host_structure
    expect(text(await (await post('/cranes/TC-1/assembly', unanswered, pat)).text())).toContain('is not answered')
    expect(await count(db, 'equipment_assembly')).toBe(before)
  })

  it('is recorded with the director and crew certified, and shown on the crane', async () => {
    const pat = await signIn('pat')
    const { csrf } = await page('/cranes/TC-1/assembly?work=climbing', pat)
    const res = await post('/cranes/TC-1/assembly', climb(csrf, { crew_0_person: 'E-202', crew_0_role: 'rigger', crew_0_briefed: 'yes', crew_1_name: 'Jo Helper (made up)', crew_1_role: 'crew', crew_1_briefed: 'yes' }), pat)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/cranes/TC-1?done=assembly#assembly')
    const tc1 = await page('/cranes/TC-1', pat)
    expect(tc1.text).toContain('Climbing · Dec 17, 2026 · Harbor Street Steel Erection')
    expect(tc1.text).toContain('Jo Helper (made up) (crew member, instructed)')
    expect(tc1.text).toMatch(/Entered \w{3} \d+, \d{4}, [\d:]+ [AP]M C[SD]T by Pat Inspector Erecting/)
  })

  it('is not recorded by crew, nor after today', async () => {
    const casey = await signIn('casey')
    expect((await get('/cranes/TC-1/assembly', casey)).status).toBe(403)
    const pat = await signIn('pat')
    const { csrf } = await page('/cranes/TC-1/assembly?work=climbing', pat)
    const later = await post('/cranes/TC-1/assembly', { ...climb(csrf, { crew_0_person: 'E-202', crew_0_role: 'rigger', crew_0_briefed: 'yes' }), completed_on: '2026-12-19' }, pat)
    expect(text(await later.text())).toContain('The work is completed 2026-12-19, after today: it is recorded once it is done. Nothing was recorded.')
  })
})
