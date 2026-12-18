import { loadDocument, keepDocuments } from '../db/documents.ts'
import { loadCertificationFiles } from '../db/held.ts'
import { type ScreenTarget, documentNewPage } from './document-pages.ts'
import type { FieldContext } from './field-routes.ts'
import { HttpError, redirect, send } from './http.ts'

/**
 * The documents behind certification evidence and decisions. Who may do what:
 *
 *   manager, inspector  see the documents in anyone's file; file the
 *                       document behind a decision or a piece of evidence of
 *                       anyone on the roster other than themselves
 *   crew                nothing here
 *
 * A document is served only while its bytes still hash to the SHA-256 its
 * note was written with. A document kept with a medical examination is read
 * only by an account designated to keep medical records (the database's own
 * rule); this screen files none.
 */

const name = (raw: string): string => {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(404, 'There is no such page.')
  }
}
/** A file name safe to put in a header. */
const headerName = (fileName: string) => fileName.replace(/[^\w .()-]/g, '_').slice(0, 120) || 'document'
const TARGETS: ScreenTarget[] = ['decision', 'evidence']

export async function documentRoute(c: FieldContext): Promise<boolean> {
  const { db, p, s, url, method, path, body, res } = c
  const m = /^\/people\/([^/]+)\/documents(?:\/([^/]+))?$/.exec(path)
  if (!m || !p.vertical.certification_file) return false
  if (!c.staff) throw new HttpError(403, 'The documents in a certification file are for managers and inspectors.')
  const n = name(m[1]!)
  const tenantId = p.tenant.tenant_id

  // ── a document on file ──────────────────────────────────────────────────────
  if (m[2] && m[2] !== 'new') {
    if (method !== 'GET') return false
    const found = await loadDocument(db, tenantId, m[2], s.account.id)
    if (!found || found.worker_number !== n) throw new HttpError(404, 'There is no such document.')
    if (!found.intact) throw new HttpError(409, 'This document no longer hashes to the SHA-256 it was filed with, so it is not served. Report it: the copy in the records is not the one that was filed.')
    const pdf = found.content_type === 'application/pdf'
    send(res, 200, found.content, found.content_type, {
      'Cache-Control': 'private, max-age=86400',
      ETag: `"${found.sha256}"`,
      // A PDF is downloaded, never shown in the app's own page; a photo or scan is shown as an image.
      'Content-Disposition': `${pdf ? 'attachment' : 'inline'}; filename="${headerName(found.file_name)}"`,
      'Content-Security-Policy': "sandbox; default-src 'none'",
    })
    return true
  }

  const [file] = await loadCertificationFiles(db, tenantId, { worker_numbers: [n] })
  if (!file) throw new HttpError(404, 'There is no such person on the roster.')
  if (s.account.worker_number === n) throw new HttpError(403, 'Documents about you are filed by someone else: the file is not kept by the person it is about.')
  const exists = (target: ScreenTarget, id: string) => (target === 'evidence' ? file.evidence.some((x) => x.id === id) : file.decisions.some((x) => x.id === id))
  const view = (status: number, target: ScreenTarget, id: string, error?: string) =>
    send(res, status, documentNewPage(c.frame(`Document for ${file.worker.name}`, 'people'), { file, vertical: p.vertical, target, id, error }))

  // ── the form ────────────────────────────────────────────────────────────────
  if (m[2] === 'new') {
    if (method !== 'GET') return false
    const target = url.searchParams.get('target') as ScreenTarget
    const id = url.searchParams.get('id') ?? ''
    if (!TARGETS.includes(target) || !exists(target, id)) throw new HttpError(404, 'There is no such record in this file.')
    return (await view(200, target, id)), true
  }

  // ── filing it ───────────────────────────────────────────────────────────────
  if (method !== 'POST') return false
  const f = body.fields
  const target = f.target as ScreenTarget
  const id = f.target_id ?? ''
  if (!TARGETS.includes(target) || !exists(target, id)) throw new HttpError(404, 'There is no such record in this file.')
  try {
    if (f.attest !== 'yes') throw new Error('A document is kept with the statement at the end ticked. Nothing was recorded.')
    await keepDocuments(db, p, {
      worker_number: n,
      target,
      target_id: id,
      files: body.files.filter((x) => x.field === 'document').map((x) => ({ bytes: x.bytes, name: x.filename })),
      recorded_by: s.account.display_name,
      user_id: s.account.id,
    })
  } catch (e) {
    return (await view(422, target, id, (e as Error).message)), true
  }
  redirect(res, `/people/${encodeURIComponent(n)}?done=document#${target === 'evidence' ? 'evidence' : 'decisions'}`)
  return true
}
