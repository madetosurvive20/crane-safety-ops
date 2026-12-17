import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runExport } from '../src/compliance/adapter.ts'
import { ADAPTERS } from '../src/compliance/registry.ts'
import type { Db } from '../src/db/client.ts'
import { exportRecordFamily, loadRecordSets } from '../src/db/records.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The records export carries the papers behind each record, not only the
 * rows: a designation's certificate, a photo of a fault, an image given to
 * the AI. Each is a file of its own, named in its row, hashed in the
 * manifest and checked against the hash recorded when it was kept. Made-up
 * records of the fictional Pilot Lift & Rigging Co.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const range = { from: '2024-01-01', to: DAY }
let db: Db

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, p, DAY)
}, SLOW)
afterAll(async () => {
  await db?.close()
})

const manifestOf = (files: { name: string; content: string | Uint8Array }[]) =>
  JSON.parse(String(files.find((f) => f.name.endsWith('-manifest.json'))!.content)) as {
    files: { table: string; rows: number; files?: { record_id: string; filename: string; media_type: string; bytes: number; sha256: string; matches_recorded_hash: boolean }[] }[]
  }

describe('papers in the records export', () => {
  it("puts Pat Inspector's certificate in the operator certification records as a file of its own, named in its row and hashed in the manifest", async () => {
    const { result } = await exportRecordFamily(db, p, ADAPTERS, { family: 'operator_certification', ...range, exported_by: 'Sam Supervisor' })
    const manifest = manifestOf(result.files)
    const evidence = manifest.files.find((f) => f.table === 'designation_evidence')!
    expect(evidence.rows).toBeGreaterThan(0)
    expect(evidence.files).toHaveLength(evidence.rows)
    const paper = evidence.files![0]!
    expect(paper).toMatchObject({ media_type: 'application/pdf', matches_recorded_hash: true })
    expect(paper.filename).toBe(`records-operator_certification-${range.from}_${range.to}-designation_evidence-${paper.record_id}.pdf`)

    const file = result.files.find((f) => f.name === paper.filename)!
    expect(file.content).toBeInstanceOf(Uint8Array)
    const bytes = file.content as Uint8Array
    expect(Buffer.from(bytes).subarray(0, 5).toString()).toBe('%PDF-')
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(paper.sha256)
    expect(bytes.length).toBe(paper.bytes)

    const csv = String(result.files.find((f) => f.name.endsWith('-designation_evidence.csv'))!.content)
    const header = csv.split('\r\n')[0]!
    expect(header.split(',')).toContain('file')
    expect(header.split(',')).not.toContain('content')
    expect(csv).toContain(paper.filename)
    expect(result.files.find((f) => f.name.endsWith('-designation_evidence.csv'))!.notes).toContain(
      `Each row's file is a file of its own in this export, named in the column "file" and hashed in the manifest.`,
    )
  }, SLOW)

  it('puts every crane table in the crane equipment records, the device surveys among them, and leaves none out', async () => {
    const { result } = await exportRecordFamily(db, p, ADAPTERS, { family: 'crane_equipment', ...range, exported_by: 'Sam Supervisor' })
    const tables = manifestOf(result.files).files.map((f) => f.table)
    for (const t of ['device_fitment', 'device_fault', 'device_fault_update', 'record_photo', 'crane_setup', 'crane_setup_figures', 'crane_tag', 'wind_reading', 'load_chart', 'lift_plan', 'action_item'])
      expect(tables).toContain(t)
    expect(manifestOf(result.files).files.find((f) => f.table === 'device_fitment')!.rows).toBe(5)
  }, SLOW)

  it('says so, on the file and in its table, when a paper does not match the hash recorded when it was kept, and still exports it as the platform holds it', async () => {
    const sets = await loadRecordSets(db, p, 'operator_certification', range)
    const evidence = sets.find((s) => s.table === 'designation_evidence')!
    const first = evidence.files![0]!
    const altered = Buffer.from(first.base64, 'base64')
    altered[altered.length - 2]! ^= 1
    evidence.files![0] = { ...first, base64: altered.toString('base64') }

    const result = runExport(p, ADAPTERS, { formatId: 'records_export', recordSets: sets, options: { family: 'operator_certification', ...range, exported_by: 'Sam Supervisor' } })
    const paper = manifestOf(result.files).files.find((f) => f.table === 'designation_evidence')!.files![0]!
    expect(paper.matches_recorded_hash).toBe(false)
    const file = result.files.find((f) => f.name === paper.filename)!
    expect(file.notes?.[0]).toMatch(/^Its SHA-256 \([0-9a-f]{64}\) does not match the hash recorded when it was kept \([0-9a-f]{64}\)\. It is exported as the platform holds it\.$/)
    expect(result.files.find((f) => f.name.endsWith('-designation_evidence.csv'))!.notes).toContain('1 of the files does not match the hash recorded when it was kept; the manifest marks which.')
  }, SLOW)

  it('refuses a file handed over for a row that is not in the export', async () => {
    const sets = await loadRecordSets(db, p, 'operator_certification', range)
    const evidence = sets.find((s) => s.table === 'designation_evidence')!
    evidence.files = [...evidence.files!, { ...evidence.files![0]!, record_id: 'not-a-row' }]
    expect(() => runExport(p, ADAPTERS, { formatId: 'records_export', recordSets: sets, options: { family: 'operator_certification', ...range, exported_by: 'Sam Supervisor' } })).toThrow(
      /a file of "designation_evidence" belongs to a row that was not handed over, "not-a-row"/,
    )
  }, SLOW)
})
