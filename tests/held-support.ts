import { createHash } from 'node:crypto'
import type { Db } from '../src/db/client.ts'

/**
 * Puts the export fixtures into the database as they stand, with the ids and
 * times they carry, so that what is read back can be held against them.
 *
 * The fixtures name their records "d-1", "ex-21"; the database keeps UUIDs.
 * `uuidOf` gives each name the same UUID every time, and `withUuids` rewrites
 * a fixture to use them, so a fixture and the rows stored from it agree.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export function uuidOf(name: string): string {
  if (UUID.test(name)) return name
  const h = createHash('md5').update(name).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}
const ID_KEYS = new Set(['id', 'target_id', 'decision_id', 'examination_id'])
export function withUuids<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withUuids) as T
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, typeof v === 'string' && ID_KEYS.has(k) ? uuidOf(v) : k === 'relied_on' ? (v as string[]).map(uuidOf) : withUuids(v)]),
  ) as T
}

type Row = Record<string, unknown>
const ATTESTATION = 'I certify that this entry is true and that I made it.'

async function put(db: Db, table: string, row: Row): Promise<void> {
  const keys = Object.keys(row)
  await db.query(`insert into ${table} (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, keys.map((k) => row[k]))
}

export async function storeBriefings(db: Db, briefings: Row[], signIns: Row[]): Promise<void> {
  for (const b of withUuids(briefings)) await put(db, 'briefing', { ...b, items: JSON.stringify(b.items) })
  for (const s of withUuids(signIns)) await put(db, 'briefing_attendance', s)
}

export async function storeDesignations(db: Db, designations: Row[]): Promise<void> {
  // A designation is written once; its end is a record of its own beside it (migration 0015).
  for (const { ended_on, ended_by, ...d } of withUuids(designations)) {
    await put(db, 'designation', d)
    if (ended_on) await put(db, 'designation_end', { tenant_id: d.tenant_id, vertical_id: d.vertical_id, designation_id: d.id, ended_on, reason: 'Ended.', recorded_by: ended_by ?? 'test' })
  }
}

/** Stores certification files; `results` are the examinations themselves, by the file they belong to. */
export async function storeCertificationFiles(db: Db, files: Row[], results: Record<string, Row[]> = {}): Promise<void> {
  for (const raw of files) {
    const file = withUuids(raw)
    const who = { tenant_id: file.tenant_id, vertical_id: file.vertical_id }
    const worker = file.worker as Row
    const [found] = await db.query<{ id: string }>('select id::text as id from worker where tenant_id = $1 and worker_number = $2', [file.tenant_id, worker.number])
    if (!found) await put(db, 'worker', { id: file.id, ...who, worker_number: worker.number, display_name: worker.name, hire_date: worker.hire_date })
    const worker_id = found?.id ?? file.id
    const mine = { ...who, worker_id }
    await put(db, 'certification_holder', { ...mine, physical_description: worker.physical_description, active: worker.active, employer_issued_device: worker.employer_issued_device })
    const exams = new Map(withUuids(results[raw.id as string] ?? []).map((x) => [x.id as string, x]))
    for (const s of file.examination_summaries as Row[]) {
      const x = exams.get(s.examination_id as string)
      await put(db, 'medical_examination', { id: s.examination_id, ...mine, exam_date: s.exam_date, standard_met: s.standard_met, restrictions: s.restrictions, attestation: ATTESTATION, recorded_at: x?.recorded_at ?? null, recorded_by: x?.recorded_by ?? null, source_table: 'fixture' })
      if (x) await put(db, 'medical_examination_result', { id: x.id, ...who, examiner: x.examiner, vision: x.vision, hearing: x.hearing, results: x.results, examiner_opinion: x.examiner_opinion })
    }
    const signed = { ...mine, attestation: ATTESTATION, source_table: 'fixture' }
    for (const e of file.evidence as Row[]) await put(db, 'certification_evidence', { ...signed, ...e })
    for (const d of file.decisions as Row[]) await put(db, 'certification_decision', { ...signed, ...d })
    for (const c of file.certificates as Row[]) await put(db, 'certificate', { ...signed, ...c })
    for (const a of file.amendments as Row[]) await put(db, 'certification_amendment', { ...signed, ...a })
    for (const f of file.attachments as Row[]) await put(db, 'certification_attachment', { ...mine, recorded_at: null, source_table: 'fixture', ...f })
  }
}
