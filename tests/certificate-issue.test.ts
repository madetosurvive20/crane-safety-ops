import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ADAPTERS } from '../src/compliance/registry.ts'
import type { Db } from '../src/db/client.ts'
import { exportHeld } from '../src/db/exports.ts'
import * as held from '../src/db/held.ts'
import { pdfText } from '../src/export/pdf.ts'
import { platformDb } from './db-support.ts'
import { boot } from './support.ts'

// An in-process PostgreSQL takes a moment to start and to migrate.
const SLOW = 60_000

const builders = boot({ tenant_id: 'pilot_builders', vertical_id: 'construction', display_name: 'Pilot Builders Inc.', product_name: 'Crane Safety Ops', time_zone: 'America/Denver', enabled_features: ['operator_certification_card'] })
const other = boot({ tenant_id: 'other_contractor', vertical_id: 'construction', display_name: 'Other Crane Service', product_name: 'Crane Safety Ops', enabled_features: ['operator_certification_card'] })
const by = { attestation: 'I certify that this entry is true and that I made it.', recorded_by: 'Sam Supervisor' }
const refusedWith = async (work: Promise<unknown>): Promise<string> => work.then(() => 'nothing refused it', (e: Error) => e.message)
const now = () => new Date('2026-12-15T15:00:00Z')

describe('a certificate issued through the platform', () => {
  let db: Db
  let decision = ''
  beforeAll(async () => {
    db = await platformDb()
    await db.exec(`
      insert into vertical (vertical_id, industry_name) values ('construction', 'Construction') on conflict do nothing;
      insert into tenant (tenant_id, vertical_id, display_name) values ('pilot_builders', 'construction', 'Pilot Builders Inc.'), ('other_contractor', 'construction', 'Other Crane Service') on conflict do nothing;
      insert into worker (tenant_id, vertical_id, worker_number, display_name) values ('pilot_builders', 'construction', 'B-204', 'Devon Sample');`)
    await held.designate(db, builders, { kind: 'certificate_signer', person_name: 'Sam Supervisor', title: 'Site Safety Manager', designated_on: '2026-01-05', recorded_by: 'Sam Supervisor' })
    await held.enrolCertificationHolder(db, builders, { worker_number: 'B-204', recorded_by: 'Sam Supervisor' })
    await held.recordEvidence(db, builders, { ...by, worker_number: 'B-204', program: 'powered_industrial_truck', kind: 'training', event_date: '2026-10-01', result: 'pass', conducted_by: 'Sam Trainer', summary: 'Formal and practical training.' })
    await held.recordEvidence(db, builders, { ...by, worker_number: 'B-204', program: 'powered_industrial_truck', kind: 'evaluation', event_date: '2026-10-07', result: 'pass', conducted_by: 'Lee Evaluator', summary: 'Observed on site.' })
    decision = await held.recordDecision(db, builders, { ...by, worker_number: 'B-204', program: 'powered_industrial_truck', service_class: 'telescopic_handler', decision: 'certified', decision_date: '2026-10-08', expires_on: '2029-10-07' })
  }, SLOW)
  afterAll(() => db.close())

  const card = () => ({ ...by, worker_number: 'B-204', decision_id: decision, certificate_number: 'PB-PIT-0042', issued_on: '2026-10-08', signed_by: 'Sam Supervisor', signer_title: 'Site Safety Manager' })

  it('refuses a certificate on anything but the certification in force, signed by anyone but a designated signer', async () => {
    const refused = async (change: Record<string, unknown>) => refusedWith(held.issueCertificate(db, builders, { ...card(), certificate_number: 'X-1', ...change }))
    expect(await refused({ signed_by: 'Someone Else' })).toContain('Someone Else is not.')
    expect(await refused({ issued_on: '2026-10-07' })).toContain('A certificate is not issued before the certification it carries (2026-10-08).')
    expect(await refused({ issued_on: '2029-10-08' })).toContain('expired on 2029-10-08')
    expect(await refused({ service_class: 'counterbalanced' })).toContain('The certificate gives service_class as "counterbalanced"; the certification it is issued on says "telescopic_handler".')
    expect(await refused({ form: 'electronic' })).toContain('An electronic certificate is for a person with a device issued by the employer.')
    expect(await refused({ temporary: true })).toContain('Powered industrial truck operator has no temporary certificates.')
    const [file] = await held.loadCertificationFiles(db, 'pilot_builders')
    expect(file!.certificates).toEqual([])
  })

  it('issues and prints an operator card from the store, as it was issued', async () => {
    await held.issueCertificate(db, builders, card())
    const { result } = await exportHeld(db, builders, ADAPTERS, { format_id: 'certificate_card', exported_by: 'Sam Supervisor' }, { now })
    const text = pdfText(result.files[0]!.content as Uint8Array)
    expect(text).toContain('POWERED INDUSTRIAL TRUCK OPERATOR')
    expect(text).toContain('BADGE B-204')
    expect(text).toContain('Telescopic handler')
    expect(text).toContain('Lee Evaluator')
    expect(text).not.toContain('BORN')
    expect(result.files[0]!.notes).toBeUndefined()
  })

  it("never issues a certificate on another company's file", async () => {
    expect(await refusedWith(held.issueCertificate(db, other, { ...card(), certificate_number: 'OC-1' }))).toBe('Worker "B-204" has no certification file. Nothing was recorded.')
  })
})
