import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { blocked, designationProblems, endProblems, evidenceProblems, evidenceType, permits, standing, writtenLate } from '../src/certification/designations.ts'
import type { Designation } from '../src/compliance/records.ts'
import type { Db } from '../src/db/client.ts'
import { addDesignationEvidence, loadDesignationRecords, loadEvidence, recordDesignation, recordDesignationEnd } from '../src/db/designations.ts'
import * as held from '../src/db/held.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { mayRecordRepairs } from '../src/equipment/mobile.ts'
import { addDays } from '../src/export/dates.ts'
import { createAccount } from '../src/web/accounts.ts'
import { platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * Designations, on the fictional Pilot Lift & Rigging Co.: who the company
 * names to inspect, take tags off, approve lifts, record repairs and sign
 * certificates. A designation names its basis and is sealed; the same person
 * is not designated the same kind twice at once; it ends by a record of its
 * own, from today or later, never back-dated; and what a kind lets a person
 * do is read from the rules' own configuration.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z')
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const v = p.vertical
const cfg = v.equipment_records!
const d = (n: number) => addDays(DAY, n)
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)
const draft = { kind: 'qualified_crane_inspector', person_name: 'Casey Rigger', designated_on: DAY, basis: 'Crane inspector certification (made up).', recorded_by: 'Sam Supervisor' }

let db: Db
let casey: string
beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, p, DAY)
  casey = await createAccount(db, { tenant_id: p.tenant.tenant_id, username: 'casey', display_name: 'Casey Rigger', role: 'crew', worker_number: 'E-208', password: 'correct horse battery', created_by: 'test' }).then(async () => {
    const [row] = await db.query<{ id: string }>("select id::text as id from app_account where username = 'casey'")
    return row!.id
  })
  db.actingRole = 'crane_app'
}, SLOW)
afterAll(async () => {
  await db.close()
})

describe('what a designation lets a person do', () => {
  it('is read from the configuration the rules read, with the rule behind each', () => {
    const what = (kind: string) => permits(v, kind).map((x) => x.what)
    expect(what('qualified_crane_inspector')).toEqual(
      expect.arrayContaining([
        'Make the annual comprehensive inspection',
        'Take a tag off a crane, once the problem is fixed',
        'Check an entered load chart against the manufacturer\u2019s',
        'Record parts ordered and received, and the repair, of a safety device or operational aid',
      ]),
    )
    expect(what('competent_crane_inspector')).toContain('Make the monthly inspection')
    expect(what('competent_crane_inspector')).not.toContain('Make the annual comprehensive inspection')
    expect(what('lift_plan_approver')).toContain('Approve critical lift plans')
    expect(what('certificate_signer')).toEqual(expect.arrayContaining(['Sign certificates: Crane operator', 'Return a person to service after a stop']))
    expect(what('records_representative')).toEqual(['Certify that a printed certification file is a true and accurate copy of the records'])
    expect(permits(v, 'qualified_crane_inspector').find((x) => x.what.startsWith('Take a tag'))?.authority).toBe('29 CFR 1926.1417(f)')
    // Every kind the rules rely on says what it lets a person do.
    for (const k of v.certification_file!.designation_kinds) expect(permits(v, k).length, k).toBeGreaterThan(0)
  })
})

describe('the rules of a designation', () => {
  const pat: Designation = { id: 'x', tenant_id: 't', vertical_id: 'v', kind: 'qualified_crane_inspector', user_id: null, person_name: 'Pat Inspector', title: null, designated_on: d(-30), ended_on: null }
  it('asks for a kind the company makes, a person, a day and the basis', () => {
    expect(designationProblems(v, [], { kind: '', person_name: ' ', designated_on: '17/12/2026', basis: '' })).toEqual([
      'the kind of designation is chosen',
      'the person designated is named',
      'the day it takes effect is a date',
      'the basis is written: the training, certificate, experience or authority that makes the person fit for it',
    ])
    expect(designationProblems(v, [], { ...draft, kind: 'crane_whisperer' })).toEqual(['"crane_whisperer" is not a kind of designation Commercial construction makes'])
    expect(designationProblems(v, [], { ...draft, designated_on: '2026-02-30' })).toEqual(['the day it takes effect is a date'])
  })
  it('refuses the same person the same kind twice at once, whatever the spacing or case of the name', () => {
    expect(designationProblems(v, [pat], { ...draft, person_name: ' pat  inspector ' })).toEqual([
      'Pat Inspector is already designated qualified person: crane inspections from 2026-11-17; end that designation first',
    ])
    const ending = { ...pat, ended_on: d(10) }
    expect(designationProblems(v, [ending], { ...draft, person_name: 'Pat Inspector', designated_on: d(5) })).toEqual([
      'Pat Inspector is already designated qualified person: crane inspections from 2026-11-17 until 2026-12-27; record this one from 2026-12-27 or later',
    ])
    expect(designationProblems(v, [ending], { ...draft, person_name: 'Pat Inspector', designated_on: d(10) })).toEqual([])
    expect(designationProblems(v, [pat], { ...draft, person_name: 'Pat Inspector', kind: 'lift_plan_approver' })).toEqual([])
  })
  it('ends from today or later, not before it took effect, with a reason, and once', () => {
    expect(endProblems(pat, { ended_on: d(-1), reason: 'Left.' }, DAY)).toEqual([
      'an end is recorded from today (2026-12-17) or a later day, not back-dated: what was done under the designation until today stands as it was recorded. Write in the reason the day the person actually stopped',
    ])
    expect(endProblems({ ...pat, designated_on: d(20) }, { ended_on: d(5), reason: '' }, DAY)).toEqual(['it ends on or after the day it took effect (2027-01-06)', 'the reason it ends is written'])
    expect(endProblems(pat, { ended_on: DAY, reason: 'Left.' }, DAY)).toEqual([])
    expect(endProblems({ ...pat, ended_on: d(3) }, { ended_on: d(5), reason: 'Left.' }, DAY)).toEqual(['this designation already ended on 2026-12-20'])
  })
  it('says where a designation stands, and how long after it took effect it was written', () => {
    expect(standing(pat, DAY)).toBe('in_force')
    expect(standing({ ...pat, ended_on: DAY }, DAY)).toBe('ended')
    expect(standing({ ...pat, ended_on: d(1) }, DAY)).toBe('in_force')
    expect(standing({ ...pat, designated_on: d(3) }, DAY)).toBe('starts')
    expect(writtenLate(pat, DAY)).toBe(30)
    expect(writtenLate(pat, d(-30))).toBe(0)
  })
  it('lists what nobody is designated to do, counting either kind where either will do, and never a lift briefing', () => {
    const none = blocked(v, [pat], DAY)
    expect(none.map((x) => x.what)).toEqual(expect.arrayContaining(['Sign certificates: Crane operator', 'Return a person to service after a stop', 'Approve critical lift plans']))
    // A tag comes off by a qualified or a competent person: Pat alone is enough.
    expect(none.map((x) => x.what)).not.toContain('Take a tag off a crane, once the problem is fixed')
    expect(none.find((x) => x.what === 'Approve critical lift plans')?.kinds).toEqual(['lift_plan_approver'])
    const nobody = blocked(v, [], DAY)
    expect(nobody.find((x) => x.what.startsWith('Take a tag'))?.kinds).toEqual(cfg.tags!.cleared_by)
    // Anyone assigned to the crane that day may lead its briefing, so it is never listed.
    expect(nobody.map((x) => x.what)).not.toContain('Lead a lift briefing at any crane')
    expect(blocked(v, [{ ...pat, ended_on: DAY }], DAY).map((x) => x.what)).toContain('Make the annual comprehensive inspection')
  })
})

describe('the papers behind a designation', () => {
  const bytes = (s: string) => new TextEncoder().encode(s)
  it('are known by their first bytes, not their names: a PDF or a photo or scan, nothing else', () => {
    expect(evidenceType(bytes('%PDF-1.7 ...'))).toBe('application/pdf')
    expect(evidenceType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(evidenceType(bytes('<html><script>'))).toBeNull()
    expect(evidenceType(bytes('PK\x03\x04 a word file'))).toBeNull()
  })
  it('are refused when empty, too large, too many, or not a kind kept, naming each', () => {
    const pdf = bytes('%PDF-1.4')
    expect(evidenceProblems([{ bytes: pdf, name: 'card.pdf' }])).toEqual([])
    expect(evidenceProblems([{ bytes: new Uint8Array(), name: 'a.pdf' }, { bytes: bytes('hello'), name: 'b.pdf' }, { bytes: new Uint8Array(8 * 1024 * 1024 + 1).fill(37) }])).toEqual([
      'file 1 (a.pdf) is empty',
      'file 2 (b.pdf) is not a PDF or a JPEG, PNG, WebP or HEIC image',
      'file 3 is 8.0 MB, over the 8 MB a file may be',
    ])
    expect(evidenceProblems(Array.from({ length: 7 }, () => ({ bytes: pdf })))).toEqual(['at most 6 files are kept at a time, and 7 were sent'])
  })
})

describe('designations in the database', () => {
  it('records a designation tied to the account of the same name, with its basis, and sealed', async () => {
    expect(mayRecordRepairs(cfg, 'Casey Rigger', DAY, await held.loadDesignations(db, p.tenant.tenant_id))).toBe(false)
    const id = await recordDesignation(db, p, { ...draft, person_name: 'casey  rigger', title: 'Lead Rigger' })
    const [rec] = (await loadDesignationRecords(db, p.tenant.tenant_id)).filter((x) => x.id === id)
    expect(rec).toMatchObject({ person_name: 'Casey Rigger', user_id: casey, title: 'Lead Rigger', designated_on: DAY, note: 'Crane inspector certification (made up).', recorded_by: 'Sam Supervisor', end: null })
    // The rules that ask for the designation now find it.
    expect(mayRecordRepairs(cfg, 'Casey Rigger', DAY, await held.loadDesignations(db, p.tenant.tenant_id))).toBe(true)
    expect(await refused(recordDesignation(db, p, { ...draft, person_name: 'Casey Rigger' }))).toBe(
      'Casey Rigger is already designated qualified person: crane inspections from 2026-12-17; end that designation first. Nothing was recorded.',
    )
    expect(await refused(recordDesignation(db, p, { ...draft, user_id: '00000000-0000-4000-8000-000000000000' }))).toBe('The account chosen is not an active account of this company. Nothing was recorded.')
    expect(await refused(recordDesignation(db, p, { ...draft, person_name: '', basis: ' ' }))).toBe(
      'The person designated is named; the basis is written: the training, certificate, experience or authority that makes the person fit for it. Nothing was recorded.',
    )
    expect((await held.verifySeal(db, { tenant_id: p.tenant.tenant_id })).problems).toEqual([])
  })
  it('ends a designation by a record of its own; the rules stop finding it that day; it cannot be ended twice or back-dated', async () => {
    const [pat] = (await loadDesignationRecords(db, p.tenant.tenant_id)).filter((x) => x.person_name === 'Pat Inspector' && x.kind === 'qualified_crane_inspector')
    expect(await refused(recordDesignationEnd(db, p, { designation_id: pat!.id, ended_on: d(-1), reason: 'Left.', recorded_by: 'Sam Supervisor', now: NOON }))).toMatch(/^An end is recorded from today \(2026-12-17\) or a later day, not back-dated/)
    expect(await refused(recordDesignationEnd(db, p, { designation_id: pat!.id, ended_on: DAY, reason: ' ', recorded_by: 'Sam Supervisor', now: NOON }))).toBe('The reason it ends is written. Nothing was recorded.')
    expect(mayRecordRepairs(cfg, 'Pat Inspector', DAY, await held.loadDesignations(db, p.tenant.tenant_id))).toBe(true)
    await recordDesignationEnd(db, p, { designation_id: pat!.id, ended_on: DAY, reason: 'Moved to the Denver office on 16 December.', recorded_by: 'Sam Supervisor', now: NOON })
    expect(mayRecordRepairs(cfg, 'Pat Inspector', DAY, await held.loadDesignations(db, p.tenant.tenant_id))).toBe(false)
    expect(mayRecordRepairs(cfg, 'Pat Inspector', d(-1), await held.loadDesignations(db, p.tenant.tenant_id))).toBe(true)
    const [after] = (await loadDesignationRecords(db, p.tenant.tenant_id)).filter((x) => x.id === pat!.id)
    expect(after!.end).toMatchObject({ ended_on: DAY, reason: 'Moved to the Denver office on 16 December.', recorded_by: 'Sam Supervisor' })
    expect(await refused(recordDesignationEnd(db, p, { designation_id: pat!.id, ended_on: d(2), reason: 'Again.', recorded_by: 'Sam Supervisor', now: NOON }))).toBe('This designation already ended on 2026-12-17. Nothing was recorded.')
    expect(await refused(recordDesignationEnd(db, p, { designation_id: 'not-an-id', ended_on: DAY, reason: 'x', recorded_by: 'Sam Supervisor', now: NOON }))).toBe('There is no such designation. Nothing was recorded.')
    expect((await held.verifySeal(db, { tenant_id: p.tenant.tenant_id })).problems).toEqual([])
  })
  it('keeps the designation and its end as written: the app cannot change or remove either', async () => {
    const tamper = (sql: string) => refused(held.asTenant(db, { tenant_id: p.tenant.tenant_id }, () => db.query(sql)))
    expect(await tamper("update designation set designated_on = '2020-01-01' where person_name = 'Pat Inspector'")).toMatch(/permission denied|written once/)
    expect(await tamper("delete from designation where person_name = 'Chris Former'")).toMatch(/permission denied|written once/)
    expect(await tamper('delete from designation_end')).toMatch(/permission denied|written once/)
    expect((await held.verifySeal(db, { tenant_id: p.tenant.tenant_id })).problems).toEqual([])
  })
  it('lets the only manager designate themselves, and keeps the papers with it in the order filed, sealed and unchangeable', async () => {
    const sam = await createAccount(db, { tenant_id: p.tenant.tenant_id, username: 'sam', display_name: 'Sam Supervisor', role: 'manager', password: 'correct horse battery', created_by: 'test', same_person: true })
    const pdf = new TextEncoder().encode('%PDF-1.4 letter (made up)')
    const id = await recordDesignation(db, p, {
      kind: 'records_representative',
      user_id: sam,
      person_name: '',
      designated_on: DAY,
      basis: 'Keeps the safety files (made up).',
      recorded_by: 'Sam Supervisor',
      recorder_id: sam,
      evidence: [{ bytes: pdf, name: 'letter.pdf' }],
    })
    await addDesignationEvidence(db, p, { designation_id: id, files: [{ bytes: pdf, name: 'second.pdf' }], caption: 'Again', recorded_by: 'Sam Supervisor' })
    const [rec] = (await loadDesignationRecords(db, p.tenant.tenant_id)).filter((x) => x.id === id)
    expect(rec).toMatchObject({ person_name: 'Sam Supervisor', recorded_by: 'Sam Supervisor', user_id: sam })
    expect(rec!.evidence!.map((e) => e.file_name)).toEqual(['letter.pdf', 'second.pdf'])
    expect((await loadEvidence(db, p.tenant.tenant_id, rec!.evidence![0]!.id))!.content).toEqual(pdf)
    expect(await loadEvidence(db, 'example_construction', rec!.evidence![0]!.id)).toBeNull()
    expect(await refused(addDesignationEvidence(db, p, { designation_id: id, files: [], recorded_by: 'Sam Supervisor' }))).toBe('A file is chosen to keep. Nothing was recorded.')
    const tamper = (sql: string) => refused(held.asTenant(db, { tenant_id: p.tenant.tenant_id }, () => db.query(sql)))
    expect(await tamper("update designation_evidence set caption = 'changed'")).toMatch(/permission denied|written once/)
    expect(await tamper('delete from designation_evidence')).toMatch(/permission denied|written once/)
    expect((await held.verifySeal(db, { tenant_id: p.tenant.tenant_id })).problems).toEqual([])
  })
  it('keeps the demo company apart: another company sees none of these', async () => {
    expect(await loadDesignationRecords(db, 'example_construction')).toEqual([])
  })
})
