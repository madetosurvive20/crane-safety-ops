import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client.ts'
import * as held from '../src/db/held.ts'
import { seedDemo, seedSecondCompany } from '../src/demo/seed.ts'
import { createAccount } from '../src/web/accounts.ts'
import { createApp } from '../src/web/server.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The decision screen, the certificate issued on a certification, and the
 * printed card. A decision is recorded only by a person designated to sign
 * for the company, never about themselves; the file is checked again when it
 * is recorded, and a refused form writes nothing.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z') // noon in Chicago
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const other = boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))
const PASSWORD = 'correct horse battery'
const signed = { attestation: 'I have seen the record this entry is made from, and this entry is true.', recorded_by: 'Sam Supervisor' }

let db: Db
let server: Server
let base: string

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, pilot, DAY)
  await seedSecondCompany(db, other, DAY)
  for (const [p, username, display_name, role, worker_number] of [
    [pilot, 'sam', 'Sam Supervisor', 'manager', undefined],
    [pilot, 'pat', 'Pat Inspector', 'inspector', undefined],
    [pilot, 'avery', 'Avery Director', 'manager', 'E-201'],
    [pilot, 'casey', 'Casey Rigger', 'crew', 'E-208'],
  ] as const) {
    await createAccount(db, { tenant_id: p.tenant.tenant_id, username, display_name, role, worker_number, password: PASSWORD, created_by: 'test', same_person: true })
  }
  // Avery Director is a signer too, so that the rule against deciding about oneself is what stops them.
  await held.designate(db, pilot, { kind: 'certificate_signer', person_name: 'Avery Director', title: 'Superintendent', designated_on: '2026-01-05', recorded_by: 'Sam Supervisor' })
  // What Casey Rigger's file needs to be certified as a crane operator, swing cab: a certification limited to 40 tons, an evaluation, training.
  const o = { worker_number: 'E-208', program: 'crane_operator', result: 'pass' as const, summary: 'On the record.', ...signed }
  await held.recordEvidence(db, pilot, { ...o, kind: 'training', event_date: '2026-11-02', conducted_by: 'Sam Trainer' })
  await held.recordEvidence(db, pilot, { ...o, kind: 'power_line_training', event_date: '2026-11-03', conducted_by: 'Sam Trainer' })
  await held.recordEvidence(db, pilot, { ...o, kind: 'crane_certification', event_date: '2026-11-10', valid_until: '2031-11-10', details: { issuer: 'Example Crane Certification Board', number: 'ECCB-2080', type: 'telescopic_swing_cab', capacity: '40 tons' } })
  await held.recordEvidence(db, pilot, { ...o, kind: 'operator_evaluation', event_date: '2026-11-20', conducted_by: 'Lee Evaluator', details: { type: 'telescopic_swing_cab', make: 'Example Cranes', model: 'TS-40', configuration: '110 ft main boom' } })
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


const CHECK = 'crane_operator:telescopic_swing_cab'
const decisions = async (n: string) => (await held.loadCertificationFiles(db, pilot.tenant.tenant_id, { worker_numbers: [n] }))[0]!.decisions

describe('who records a decision', () => {
  it('is a person designated as certificate signer, and nobody else', async () => {
    const pat = await signIn('pat')
    const page0 = await page('/people/E-206', pat)
    expect(page0.text).toContain('Decisions and certificates')
    expect(page0.text).toContain('Decisions are recorded by a person designated, today, as Certificate signer or Fall protection trainer.')
    expect(page0.html).not.toContain('href="/people/E-206/decision"')
    expect((await get('/people/E-206/decision', pat)).status).toBe(403)
    expect((await get('/people/E-206/decision', await signIn('casey'))).status).toBe(403)
  })

  it('is never the person the decision is about', async () => {
    const avery = await signIn('avery')
    expect((await get('/people/E-201/decision', avery)).status).toBe(403)
    expect((await page('/people/E-201', avery)).text).toContain('Decisions about you are made by someone else: no one certifies themselves.')
    expect((await page('/people/E-206', avery)).html).toContain('href="/people/E-206/decision"')
    // And the store says the same, whoever calls it.
    await expect(held.recordDecision(db, pilot, { ...signed, recorded_by: 'Avery Director', worker_number: 'E-201', program: 'crane_operator', service_class: 'tower_crane', decision: 'suspended', decision_date: DAY, basis: 'x' })).rejects.toThrow(/not recorded by the person it is about/)
    await expect(held.recordDecision(db, pilot, { ...signed, recorded_by: 'Pat Inspector', worker_number: 'E-206', program: 'crane_operator', service_class: 'telescopic_swing_cab', decision: 'suspended', decision_date: DAY, basis: 'x' })).rejects.toThrow(
      'A decision under Crane operator is made by a person designated, on the day of the decision, as one of: Certificate signer. Pat Inspector is not designated so on 2026-12-17. Nothing was recorded.',
    )
  })
})

describe('the decision form', () => {
  it('shows what is decided now and what the file holds, and offers only what can follow', async () => {
    const sam = await signIn('sam')
    const first = await page('/people/E-208/decision', sam)
    expect(first.html).toContain(`<option value="${CHECK}">`)
    expect(first.html).not.toContain('name="decision"')
    const e206 = await page(`/people/E-206/decision?check=${CHECK}`, sam)
    expect(e206.text).toMatch(/Now: Current, runs to \w{3} \d+, \d{4} \(certified/)
    expect(e206.html).toContain('value="recertified"')
    expect(e206.html).toContain('value="suspended"')
    expect(e206.html).not.toContain('value="reinstated"')
    const e208 = await page(`/people/E-208/decision?check=${CHECK}`, sam)
    expect(e208.text).toContain('Nothing is decided in this class yet.')
    expect(e208.text).toContain('Every requirement of Crane operator, telescopic boom crane, swing cab, is met by what is on file.')
    expect(e208.text).not.toContain('This would follow the certification')
    expect(e208.text).toContain('A credential relied on is limited to 40 tons (capacity covered): a certification carries that limit in its conditions.')
    expect(e208.html).toContain('Limited to 40 tons (capacity covered).</textarea>')
    expect(e208.html).toContain('name="expires_on" min="2026-12-17" max="2031-11-10" value="2031-11-10"')
    expect(e208.html).toMatch(/value="certified" required checked/)
  })

  it('refuses a certification the file does not support, past what it relies on, without the limit, dated after today or not attested, and writes nothing', async () => {
    const sam = await signIn('sam')
    const { csrf } = await page(`/people/E-208/decision?check=${CHECK}`, sam)
    const before = await count(db, 'certification_decision')
    const good = { csrf, check: CHECK, decision: 'certified', decision_date: DAY, expires_on: '2031-11-10', restrictions: 'Limited to 40 tons (capacity covered).', attest: 'yes' }
    const cases: [Record<string, string>, string][] = [
      [{ ...good, restrictions: '' }, 'the crane operator certification by an accredited testing organization relied on is limited to 40 tons (capacity covered); the decision\'s conditions and limitations say so'],
      [{ ...good, expires_on: '2032-01-01' }, 'the decision runs to 2032-01-01, past 2031-11-10, when what it relies on runs out'],
      [{ ...good, decision_date: '2026-12-18' }, 'The decision is dated 2026-12-18, after today: it is recorded once it is made.'],
      [{ ...good, expires_on: '' }, 'A certification gives its end date.'],
      [{ ...good, attest: '' }, 'A decision is recorded only by the person who makes it, and says so. Nothing was recorded.'],
      [{ ...good, decision: 'reinstated' }, 'Choose one of the decisions that can follow where Casey Rigger stands: certified, denied'],
    ]
    for (const [fields, message] of cases) {
      const res = await post('/people/E-208/decision', fields, sam)
      expect(res.status).toBe(422)
      expect(text(await res.text())).toContain(message)
    }
    // Another person's file is checked as it stands: E-205 has no crane operator evidence.
    const e205 = await post('/people/E-205/decision', { ...good }, sam)
    expect(text(await e205.text())).toContain('There is no certification by an accredited crane operator testing organization')
    expect(await count(db, 'certification_decision')).toBe(before)
  })

  it('records a certification, with its conditions and what it relied on, and the certificate and card on it', async () => {
    const sam = await signIn('sam')
    const { csrf } = await page(`/people/E-208/decision?check=${CHECK}`, sam)
    const res = await post('/people/E-208/decision', { csrf, check: CHECK, decision: 'certified', decision_date: DAY, expires_on: '2031-11-10', restrictions: 'Limited to 40 tons (capacity covered). Example Cranes TS-40 only.', basis: 'Rode along for a week.', attest: 'yes' }, sam)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/people/E-208?done=decision#decisions')
    const after = await page('/people/E-208?done=decision', sam)
    expect(after.text).toContain('Decision recorded. It is written once')
    expect(after.text).toContain('Certified · Dec 17, 2026 · Crane operator, telescopic boom crane, swing cab Runs to Nov 10, 2031')
    expect(after.text).toContain('Conditions and limitations: Limited to 40 tons (capacity covered). Example Cranes TS-40 only.')
    expect(after.text).toContain("Relied on: Crane operator certification by an accredited testing organization, Nov 10, 2026; Employer's evaluation of a crane operator, Nov 20, 2026; Formal instruction, Nov 2, 2026; Power line safety training, Nov 3, 2026")
    expect(after.text).toMatch(/Recorded \w{3} \d+, \d{4}, [\d:]+ [AP]M C[SD]T by Sam Supervisor/)
    const decision = (await decisions('E-208')).find((d) => d.program === 'crane_operator')!
    expect(decision.relied_on).toHaveLength(4)

    // The certificate: issued by a signer, not on oneself, numbered and attested.
    expect(after.html).toContain('Issue the certificate')
    const pat = await signIn('pat')
    expect((await post('/people/E-208/certificates', { csrf: (await page('/people/E-208', pat)).csrf, decision_id: decision.id, certificate_number: 'X', attest: 'yes' }, pat)).status).toBe(403)
    const noNumber = await post('/people/E-208/certificates', { csrf, decision_id: decision.id, certificate_number: '', attest: 'yes' }, sam)
    expect(noNumber.status).toBe(422)
    expect(await count(db, 'certificate')).toBe(0)
    const issued = await post('/people/E-208/certificates', { csrf, decision_id: decision.id, certificate_number: 'B-2081', form: 'paper', attest: 'yes' }, sam)
    expect(issued.status).toBe(303)
    const withCard = await page('/people/E-208?done=certificate', sam)
    expect(withCard.text).toContain('Certificate issued.')
    expect(withCard.text).toContain('Certificate B-2081 · issued Dec 17, 2026 · Printed card · signed by Sam Supervisor, Safety Director')
    expect(withCard.html).not.toContain('Issue the certificate')
    const card = await get('/people/E-208/certificates/B-2081/card', sam)
    expect(card.status).toBe(200)
    expect(card.headers.get('content-type')).toBe('application/pdf')
    expect(Buffer.from(await card.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-')
    // Printing is on record like any export.
    expect(await count(db, 'regulatory_export')).toBe(1)
    expect((await get('/people/E-208/certificates/NOPE/card', sam)).status).toBe(404)
    expect((await get('/people/E-208/certificates/B-2081/card', await signIn('casey'))).status).toBe(403)
  })

  it('recertifies only on a new evaluation, dated after the certification it follows', async () => {
    const sam = await signIn('sam')
    const before = await page(`/people/E-206/decision?check=${CHECK}`, sam)
    expect(before.text).toContain('This would follow the certification of May 21, 2026, so it rests on a new evaluation by the employer on this type of crane, dated after it.')
    expect(before.html).toMatch(/value="recertified" required disabled/)
    const count0 = await count(db, 'certification_decision')
    const tried = await post('/people/E-206/decision', { csrf: before.csrf, check: CHECK, decision: 'recertified', decision_date: DAY, expires_on: '2030-10-17', attest: 'yes' }, sam)
    expect(text(await tried.text())).toContain('does not count: it is not dated after the certification this one follows (2026-05-21): a recertification rests on a new one (29 CFR 1926.1427). Nothing was recorded.')
    expect(await count(db, 'certification_decision')).toBe(count0)
    await held.recordEvidence(db, pilot, { worker_number: 'E-206', program: 'crane_operator', kind: 'operator_evaluation', event_date: '2026-12-15', conducted_by: 'Lee Evaluator', result: 'pass', summary: 'Evaluated again on the TS-40.', details: { type: 'telescopic_swing_cab', make: 'Example Cranes', model: 'TS-40', configuration: '110 ft main boom' }, ...signed })
    const after = await page(`/people/E-206/decision?check=${CHECK}`, sam)
    expect(after.text).toContain('Every requirement of Crane operator, telescopic boom crane, swing cab, is met by what is on file.')
    const ok = await post('/people/E-206/decision', { csrf: after.csrf, check: CHECK, decision: 'recertified', decision_date: DAY, expires_on: '2030-10-17', basis: 'Annual review.', attest: 'yes' }, sam)
    expect(ok.status).toBe(303)
    expect((await page('/people/E-206', sam)).text).toContain("Recertified · Dec 17, 2026 · Crane operator, telescopic boom crane, swing cab Runs to Oct 17, 2030 Why: Annual review. Relied on: Crane operator certification by an accredited testing organization, May 16, 2026; Employer's evaluation of a crane operator, Dec 15, 2026")
  })

  it('suspends only with a reason, and then offers reinstatement or revocation', async () => {
    const sam = await signIn('sam')
    const { csrf } = await page(`/people/E-207/decision?check=${CHECK}`, sam)
    const before = await count(db, 'certification_decision')
    const bare = await post('/people/E-207/decision', { csrf, check: CHECK, decision: 'suspended', decision_date: DAY, attest: 'yes' }, sam)
    expect(text(await bare.text())).toContain('A decision to suspend says why. Nothing was recorded.')
    expect(await count(db, 'certification_decision')).toBe(before)
    const ok = await post('/people/E-207/decision', { csrf, check: CHECK, decision: 'suspended', decision_date: DAY, basis: 'Swung over the crew on the 16th; pending review.', attest: 'yes' }, sam)
    expect(ok.status).toBe(303)
    const person = await page('/people/E-207', sam)
    expect(person.text).toContain('Suspended · Dec 17, 2026 · Crane operator, telescopic boom crane, swing cab Why: Swung over the crew on the 16th; pending review.')
    const next = await page(`/people/E-207/decision?check=${CHECK}`, sam)
    expect(next.text).toContain('Now: Suspended')
    expect(next.html).toContain('value="reinstated"')
    expect(next.html).toContain('value="revoked"')
    expect(next.html).not.toContain('value="recertified"')
  })

  it('does not reinstate while retraining is owed', async () => {
    await held.recordEvidence(db, pilot, { worker_number: 'E-207', program: 'crane_operator', kind: 'unsafe_operation', event_date: DAY, result: 'noted', summary: 'Swung over the crew.', ...signed })
    const sam = await signIn('sam')
    const { csrf } = await page(`/people/E-207/decision?check=${CHECK}`, sam)
    const res = await post('/people/E-207/decision', { csrf, check: CHECK, decision: 'reinstated', decision_date: DAY, basis: 'Reviewed.', attest: 'yes' }, sam)
    expect(res.status).toBe(422)
    expect(text(await res.text())).toMatch(/is to be retrained under Crane operator .* before a reinstatement/)
  })
})
