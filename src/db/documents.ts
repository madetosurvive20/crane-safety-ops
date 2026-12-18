import { createHash } from 'node:crypto'
import { type EvidenceDraft, type EvidenceType, evidenceProblems, evidenceType } from '../certification/designations.ts'
import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import type { Db } from './client.ts'
import { asTenant, insert, keeperOnly, loadCertificationFiles, reading, workerId } from './held.ts'

/**
 * The documents behind certification records (migration 0020): the signed
 * evaluation form, the operator's card, the training roster, the letter a
 * decision rests on. Each file is noted beside its record in
 * certification_attachment (its name, size and SHA-256) and its bytes are
 * kept in certification_document, both in one transaction, both sealed. The
 * database refuses bytes that are not the file the note describes.
 *
 * A file is kept with a record of the person it is filed for, and only with
 * one: a decision or a piece of evidence in that person's file, or a medical
 * examination, which only an account designated to keep medical records may
 * file a document with.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
export type DocumentTarget = 'decision' | 'evidence' | 'examination'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const refuse = (problems: string[]): never => {
  throw new Error(`${problems.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join('; ')}. Nothing was recorded.`)
}
export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export interface DocumentDraft {
  worker_number: string
  target: DocumentTarget
  target_id: string
  files: EvidenceDraft[]
  recorded_by: string
  /** The account filing it: a document kept with a medical examination needs an account that keeps medical records. */
  user_id?: string
}

/** Keeps the files sent with a record of a person's file. Returns the ids of their notes, in the order sent. */
export async function keepDocuments(db: Db, scope: Scope, d: DocumentDraft): Promise<string[]> {
  const tenantId = scope.tenant.tenant_id
  if (!['decision', 'evidence', 'examination'].includes(d.target)) refuse(['a document is kept with a decision, a piece of evidence or a medical examination'])
  if (d.target === 'examination') await keeperOnly(db, scope, d.user_id, 'A document kept with a medical examination is')
  const [file] = await loadCertificationFiles(db, tenantId, { worker_numbers: [d.worker_number], results_for_user_id: d.target === 'examination' ? d.user_id : undefined })
  if (!file) refuse([`there is no "${d.worker_number}" with a certification file`])
  const found =
    UUID.test(d.target_id) &&
    (d.target === 'decision'
      ? file!.decisions.some((x) => x.id === d.target_id)
      : d.target === 'evidence'
        ? file!.evidence.some((x) => x.id === d.target_id)
        : file!.examination_summaries.some((x) => x.examination_id === d.target_id))
  if (!found) refuse([`there is no such ${d.target === 'examination' ? 'medical examination' : d.target} in the file of ${file!.worker.name}`])
  const problems = d.files.length ? evidenceProblems(d.files) : ['a file is chosen to keep']
  if (problems.length) refuse(problems)
  const owner = { tenant_id: tenantId, vertical_id: scope.vertical.identity.vertical_id }
  return asTenant(db, { tenant_id: tenantId, user_id: d.user_id }, async () => {
    const worker_id = await workerId(db, tenantId, d.worker_number)
    const ids: string[] = []
    for (const [i, f] of d.files.entries()) {
      const hash = sha256(f.bytes)
      const type = evidenceType(f.bytes)!
      const id = await insert(db, 'certification_attachment', {
        ...owner,
        worker_id,
        target: d.target,
        target_id: d.target_id,
        file_name: f.name?.trim() || `Document ${i + 1}${type === 'application/pdf' ? '.pdf' : ''}`,
        media_type: type,
        size_bytes: f.bytes.length,
        sha256: hash,
        storage_path: 'certification_document',
        recorded_by: d.recorded_by,
      })
      await insert(db, 'certification_document', {
        ...owner,
        attachment_id: id,
        target: d.target,
        content_type: type,
        byte_size: f.bytes.length,
        sha256: hash,
        content: Buffer.from(f.bytes),
        recorded_by: d.recorded_by,
      })
      ids.push(id)
    }
    return ids
  })
}

export interface KeptDocument {
  /** The id of its note in certification_attachment. */
  id: string
  worker_number: string
  target: DocumentTarget
  target_id: string
  file_name: string
  content_type: EvidenceType
  byte_size: number
  /** The SHA-256 its note was written with. */
  sha256: string
  recorded_at: string
  recorded_by: string
  content: Uint8Array
  /** The bytes still hash to what the note says. */
  intact: boolean
}

/** One document with its bytes, by the id of its note. Read as `user_id`, so that a medical one is read only by a keeper of medical records. */
export async function loadDocument(db: Db, tenantId: string, id: string, userId?: string): Promise<KeptDocument | null> {
  if (!UUID.test(id)) return null
  const [row] = await reading(db, { tenant_id: tenantId, user_id: userId }, () =>
    db.query<Omit<KeptDocument, 'intact'>>(
      `select a.id::text as id, w.worker_number, a.target, a.target_id::text as target_id, a.file_name, d.content_type, d.byte_size, a.sha256,
              to_json(d.recorded_at) #>> '{}' as recorded_at, d.recorded_by, d.content
       from certification_attachment a
       join certification_document d on d.tenant_id = a.tenant_id and d.attachment_id = a.id
       join worker w on w.tenant_id = a.tenant_id and w.id = a.worker_id
       where a.tenant_id = $1 and a.id = $2`,
      [tenantId, id],
    ),
  )
  if (!row) return null
  const content = new Uint8Array(row.content)
  return { ...row, content, intact: content.length === row.byte_size && sha256(content) === row.sha256 }
}
