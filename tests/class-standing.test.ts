import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { programStandings } from '../src/certification/standing.ts'
import { ADAPTERS } from '../src/compliance/registry.ts'
import type { Db } from '../src/db/client.ts'
import { exportHeld } from '../src/db/exports.ts'
import * as held from '../src/db/held.ts'
import { syncTenant, syncVertical } from '../src/db/sync.ts'
import { notCertified } from '../src/equipment/records.ts'
import { platformDb } from './db-support.ts'
import { pdfLines } from './export-support.ts'
import { boot } from './support.ts'

/**
 * A crane operator certified on two types of crane holds both (29 CFR
 * 1926.1427 certifies by type): each class of a construction program stands on
 * its own, with its own certification, end date, suspension and card.
 */

const SLOW = 60_000
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const signed = { attestation: 'I certify that this entry is true and that I made it.', recorded_by: 'Sam Supervisor' }
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)
const NOW = () => new Date('2026-12-15T15:00:00Z')

let db: Db
const evidence = (e: Record<string, unknown>) => held.recordEvidence(db, p, { ...signed, result: 'pass', summary: 'On the record.', ...e } as Parameters<typeof held.recordEvidence>[2])
const decide = (d: Record<string, unknown>) => held.recordDecision(db, p, { ...signed, decision: 'certified', ...d } as Parameters<typeof held.recordDecision>[2])
const fileOf = async () => (await held.loadCertificationFiles(db, 'pilot_lift', { worker_numbers: ['K-1'] }))[0]!
const decisionOf = async (cls: string) => (await fileOf()).decisions.find((d) => d.service_class === cls && d.decision === 'certified')!
const print = async () => {
  const { result } = await exportHeld(db, p, ADAPTERS, { format_id: 'operator_certification_file', exported_by: 'Sam Supervisor', options: { documents: ['files', 'list'], employee_numbers: ['K-1'] } }, { now: NOW })
  return result.files.map((f) => pdfLines(f.content as Uint8Array))
}
const cards = async () => (await exportHeld(db, p, ADAPTERS, { format_id: 'certificate_card', exported_by: 'Sam Supervisor', options: {} }, { now: NOW })).result
const issue = async (number: string, cls: string, on: string) =>
  held.issueCertificate(db, p, { ...signed, worker_number: 'K-1', certificate_number: number, decision_id: (await decisionOf(cls)).id, issued_on: on, signed_by: 'Sam Supervisor', signer_title: 'Safety Director' })

const crane = { worker_number: 'K-1', program: 'crane_operator' }
const types = [
  { type: 'telescopic_swing_cab', number: 'ECCB-70001', capacity: '40 US tons', make: 'Example Cranes', model: 'TS-40', configuration: '110 ft main boom' },
  { type: 'lattice_boom_crawler', number: 'ECCB-70002', capacity: '150 US tons', make: 'Example Cranes', model: 'LC-150', configuration: '200 ft main boom, luffing jib' },
]

beforeAll(async () => {
  db = await platformDb()
  await syncVertical(db, p.vertical)
  await syncTenant(db, p.tenant)
  await db.query("insert into worker (tenant_id, vertical_id, worker_number, display_name) values ('pilot_lift', 'construction', 'K-1', 'Kim Twotypes')")
  await held.enrolCertificationHolder(db, p, { worker_number: 'K-1', recorded_by: 'Sam Supervisor' })
  await held.designate(db, p, { kind: 'certificate_signer', person_name: 'Sam Supervisor', title: 'Safety Director', designated_on: '2025-01-01', recorded_by: 'Sam Supervisor' })
  await evidence({ ...crane, kind: 'training', event_date: '2026-03-02', conducted_by: 'Sam Trainer' })
  await evidence({ ...crane, kind: 'power_line_training', event_date: '2026-03-03', conducted_by: 'Sam Trainer' })
  for (const t of types) {
    await evidence({ ...crane, kind: 'crane_certification', event_date: '2026-03-20', valid_until: '2031-03-19', details: { issuer: 'Example Crane Certification Board', number: t.number, type: t.type, capacity: t.capacity } })
    await evidence({ ...crane, kind: 'operator_evaluation', event_date: '2026-04-01', conducted_by: 'Lee Evaluator', details: { type: t.type, make: t.make, model: t.model, configuration: t.configuration } })
  }
}, SLOW)
afterAll(() => db.close())

describe('a construction program holds each class on its own', () => {
  it('certifies two crane types on the same day, which one class at a time could not say which came last', async () => {
    for (const t of types) await decide({ ...crane, service_class: t.type, decision_date: '2026-04-02', expires_on: '2031-03-19', restrictions: `Up to ${t.capacity}.` })
    const standings = programStandings(await fileOf(), p.vertical.certification_programs.find((x) => x.id === 'crane_operator')!, '2026-12-15', [], 'Crane operator')
    // In the order the configuration lists the classes, each current.
    expect(standings.map((s) => [s.service_class, s.standing, s.certified?.restrictions])).toEqual([
      ['lattice_boom_crawler', 'current', 'Up to 150 US tons.'],
      ['telescopic_swing_cab', 'current', 'Up to 40 US tons.'],
    ])
  })

  it('issues a card on each, and prints both on the file and the list', async () => {
    await issue('PLR-CO-0101', 'telescopic_swing_cab', '2026-04-02')
    await issue('PLR-CO-0102', 'lattice_boom_crawler', '2026-04-02')
    expect((await cards()).files.map((f) => f.name).sort()).toEqual(['certificate_PLR-CO-0101.pdf', 'certificate_PLR-CO-0102.pdf'])
    const [file, list] = await print()
    expect(file!.filter((l) => l.startsWith('Crane operator (1926.1427): '))).toEqual(['Crane operator (1926.1427): Current', 'Crane operator (1926.1427): Current'])
    expect(file).toContain('Lattice boom crawler crane. Decided Apr 2, 2026; authorized until Mar 19, 2031.')
    expect(file).toContain('Certificate PLR-CO-0102, issued Apr 2, 2026 (paper).')
    expect(file).toContain('Certificate PLR-CO-0101, issued Apr 2, 2026 (paper).')
    expect(list!.filter((l) => l === 'Kim Twotypes')).toHaveLength(2)
  }, SLOW)

  it('suspends one type and leaves the other in force', async () => {
    await decide({ ...crane, service_class: 'lattice_boom_crawler', decision: 'suspended', decision_date: '2026-11-02', basis: 'Load moment indicator bypassed on the Oak Street job.' })
    const result = await cards()
    expect(result.files.map((f) => f.name)).toEqual(['certificate_PLR-CO-0101.pdf'])
    expect(result.excluded.map((e) => e.reason)).toEqual(['PLR-CO-0102, Kim Twotypes (K-1): the Crane operator certification is suspended'])
    const [file, list] = await print()
    expect(file!.filter((l) => l.startsWith('Crane operator (1926.1427): '))).toEqual(['Crane operator (1926.1427): Suspended', 'Crane operator (1926.1427): Current'])
    expect(list!.some((l) => l.endsWith('(suspended)'))).toBe(true)
    // The suspended type is not one the person may be put on; the other still is.
    expect(notCertified(p.vertical, await fileOf(), 'crane_operator', 'lattice_boom_crawler', '2026-12-15')).toBe('Crane operator, lattice boom crawler crane is suspended on 2026-12-15')
    expect(notCertified(p.vertical, await fileOf(), 'crane_operator', 'telescopic_swing_cab', '2026-12-15')).toBeNull()
  }, SLOW)

  it('stops service under the whole program, on every type', async () => {
    await evidence({ ...crane, kind: 'service_stopped', event_date: '2026-12-01', summary: 'Taken off cranes pending a drug test result.' })
    const [file] = await print()
    expect(file!.filter((l) => l === 'Not in certified service since Dec 1, 2026.')).toHaveLength(2)
    expect(notCertified(p.vertical, await fileOf(), 'crane_operator', 'telescopic_swing_cab', '2026-12-15')).toBe('stopped from Crane operator service since 2026-12-01')
  }, SLOW)
})

describe('within one class, the newest certification is still the one in force', () => {
  it('issues no certificate on an earlier certification of the same type, nor on a suspended type', async () => {
    const again = { ...crane, service_class: 'telescopic_swing_cab', decision: 'recertified', decision_date: '2026-12-05', expires_on: '2031-03-19', restrictions: 'Up to 40 US tons.' }
    // Not on the evaluation the first certification rested on: a recertification rests on a new one.
    expect(await refused(decide(again))).toBe(
      "Crane operator: there is no evaluation by the employer on this type of crane on file (29 CFR 1926.1427); the newest that might have (employer's evaluation of a crane operator, 2026-04-01) does not count: it is not dated after the certification this one follows (2026-04-02): a recertification rests on a new one (29 CFR 1926.1427). Nothing was recorded.",
    )
    await evidence({ ...crane, kind: 'operator_evaluation', event_date: '2026-12-04', conducted_by: 'Lee Evaluator', details: { type: 'telescopic_swing_cab', make: 'Example Cranes', model: 'TS-40', configuration: '110 ft main boom' } })
    await decide(again)
    expect(await refused(issue('PLR-CO-0103', 'telescopic_swing_cab', '2026-12-05'))).toBe('A certificate is issued on the certification in force. This one is not the latest. Nothing was recorded.')
    expect(await refused(issue('PLR-CO-0104', 'lattice_boom_crawler', '2026-12-05'))).toBe('A certificate is issued on the certification in force. This one is suspended on 2026-12-05. Nothing was recorded.')
    // Neither card can be carried now: one rests on a replaced certification, the other on a suspended one.
    expect(await refused(cards())).toBe(
      [
        'No certificate in the files handed over can be carried on 2026-12-15.',
        '- PLR-CO-0101, Kim Twotypes (K-1): it was issued on an earlier certification',
        '- PLR-CO-0102, Kim Twotypes (K-1): the Crane operator certification is suspended',
      ].join('\n'),
    )
  }, SLOW)
})


describe('a person stopped from service', () => {
  const recertified = async (number: string, on: string) => {
    const decision = (await fileOf()).decisions.find((d) => d.service_class === 'telescopic_swing_cab' && d.decision === 'recertified')!
    return held.issueCertificate(db, p, { ...signed, worker_number: 'K-1', certificate_number: number, decision_id: decision.id, issued_on: on, signed_by: 'Sam Supervisor', signer_title: 'Safety Director' })
  }
  it('is issued no certificate and carries no card until a return to service is on record', async () => {
    // Stopped since 2026-12-01 (above), and recertified on 2026-12-05: the certification is current, the person still stopped.
    expect(await refused(recertified('PLR-CO-0105', '2026-12-06'))).toBe(
      'Kim Twotypes is stopped from Crane operator service since 2026-12-01, so no certificate is issued until a return to service is on record. Nothing was recorded.',
    )
    await evidence({ ...crane, kind: 'service_returned', event_date: '2026-12-10', summary: 'Drug test result negative; returned to cranes.' })
    await recertified('PLR-CO-0105', '2026-12-10')
    expect((await cards()).files.map((f) => f.name)).toEqual(['certificate_PLR-CO-0105.pdf'])
    // Stopped again: the card already issued is no longer printed.
    await evidence({ ...crane, kind: 'service_stopped', event_date: '2026-12-12', summary: 'Taken off cranes after a two-blocking incident, pending review.' })
    expect(await refused(cards())).toContain('- PLR-CO-0105, Kim Twotypes (K-1): the holder is stopped from Crane operator service since 2026-12-12, and not returned to it')
  }, SLOW)
})
