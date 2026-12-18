import type { EvidenceDraft } from '../certification/designations.ts'
import { activeAccounts, addDesignationEvidence, loadDesignationRecords, loadEvidence, recordDesignation, recordDesignationEnd } from '../db/designations.ts'
import type { Posted } from './http.ts'
import { designationsPage } from './designation-pages.ts'
import type { FieldContext } from './field-routes.ts'
import { HttpError, redirect, send } from './http.ts'

/**
 * The designations screen. Who may do what:
 *
 *   manager    see every designation and the papers behind it; designate
 *              someone (with papers); add papers; end a designation
 *   inspector  see every designation and the papers behind it
 *   crew       nothing here (the People pages are not theirs either)
 *
 * The rules in src/certification/designations.ts decide what is written.
 */

const DONE: Record<string, string> = {
  designated: 'Designation recorded and sealed.',
  ended: 'Designation ended. It and its end stay on record.',
  filed: 'Papers kept with the designation and sealed.',
}

export const EVIDENCE_ATTEST = 'This is a true copy of the document the designation rests on.'
const papersFrom = (body: Posted): EvidenceDraft[] => body.files.filter((f) => f.field === 'evidence').map((f) => ({ bytes: f.bytes, name: f.filename }))
/** A file name safe to put in a header. */
const headerName = (name: string | null, id: string, type: string) => (name ?? `designation-paper-${id}`).replace(/[^\w .()-]/g, '_').slice(0, 120) + (name ? '' : type === 'application/pdf' ? '.pdf' : '')

export async function designationRoute(c: FieldContext): Promise<boolean> {
  const { db, p, s, method, path, body, res } = c
  if (path !== '/designations' && !/^\/designations\/[^/]+\/(end|evidence)$/.test(path) && !/^\/designations\/evidence\/[^/]+$/.test(path)) return false
  if (!p.vertical.certification_file) return false
  if (!c.staff) throw new HttpError(403, 'Designations are for managers and inspectors.')

  // ── a paper on file ─────────────────────────────────────────────────────────
  const paper = /^\/designations\/evidence\/([^/]+)$/.exec(path)
  if (paper) {
    if (method !== 'GET') return false
    const found = await loadEvidence(c.db, p.tenant.tenant_id, paper[1]!)
    if (!found) throw new HttpError(404, 'There is no such paper.')
    // A PDF is downloaded, never shown in the app's own page; a photo or scan is shown as an image.
    const pdf = found.content_type === 'application/pdf'
    send(res, 200, found.content, found.content_type, {
      'Cache-Control': 'private, max-age=86400',
      ETag: `"${found.sha256}"`,
      'Content-Disposition': `${pdf ? 'attachment' : 'inline'}; filename="${headerName(found.file_name, found.id, found.content_type)}"`,
      'Content-Security-Policy': "sandbox; default-src 'none'",
    })
    return true
  }
  const manager = s.account.role === 'manager'
  const f = body.fields
  const me = s.account.display_name
  const tenantId = p.tenant.tenant_id

  const view = async (status: number, o: { error?: string; values?: Record<string, string>; ending?: string; filing?: string } = {}) =>
    send(
      res,
      status,
      designationsPage(c.frame('Designations', 'designations'), {
        vertical: p.vertical,
        designations: await loadDesignationRecords(db, tenantId),
        accounts: await activeAccounts(db, tenantId),
        today: c.today,
        timeZone: p.tenant.time_zone ?? 'UTC',
        canManage: manager,
        done: DONE[c.url.searchParams.get('done') ?? ''],
        ...o,
      }),
    )

  if (path === '/designations') {
    if (method === 'GET') return (await view(200)), true
    if (method !== 'POST') return false
    if (!manager) throw new HttpError(403, 'Only a manager makes a designation.')
    try {
      if (f.account && f.person_name?.trim()) throw new Error('Choose a person with an account, or type the name of someone without one, not both. Nothing was recorded.')
      if (f.attest !== 'yes') throw new Error('A designation is recorded with the statement at the end ticked. Nothing was recorded.')
      await recordDesignation(db, p, {
        kind: f.kind ?? '',
        user_id: f.account || null,
        person_name: f.person_name ?? '',
        title: f.title,
        designated_on: f.designated_on ?? '',
        basis: f.basis ?? '',
        recorded_by: me,
        recorder_id: s.account.id,
        evidence: papersFrom(body),
        evidence_caption: f.evidence_caption,
        now: c.now(),
      })
    } catch (e) {
      return (await view(422, { error: (e as Error).message, values: f })), true
    }
    redirect(res, `/designations?done=designated#k-${encodeURIComponent(f.kind ?? '')}`)
    return true
  }

  const filing = /^\/designations\/([0-9a-f-]{36})\/evidence$/.exec(path)
  if (filing) {
    if (method !== 'POST') return false
    if (!manager) throw new HttpError(403, 'Only a manager files papers with a designation.')
    const found = (await loadDesignationRecords(db, tenantId)).find((d) => d.id === filing[1])
    if (!found) throw new HttpError(404, 'There is no such designation.')
    try {
      if (f.attest !== 'yes') throw new Error('Papers are kept with the statement at the end ticked. Nothing was recorded.')
      await addDesignationEvidence(db, p, { designation_id: found.id, files: papersFrom(body), caption: f.evidence_caption, recorded_by: me })
    } catch (e) {
      return (await view(422, { error: (e as Error).message, values: f, filing: found.id })), true
    }
    redirect(res, `/designations?done=filed#k-${encodeURIComponent(found.kind)}`)
    return true
  }

  const end = /^\/designations\/([0-9a-f-]{36})\/end$/.exec(path)
  if (!end) throw new HttpError(404, 'There is no such designation.')
  if (method !== 'POST') return false
  if (!manager) throw new HttpError(403, 'Only a manager ends a designation.')
  const found = (await loadDesignationRecords(db, tenantId)).find((d) => d.id === end[1])
  if (!found) throw new HttpError(404, 'There is no such designation.')
  try {
    if (f.attest !== 'yes') throw new Error('An end is recorded with the statement at the end ticked. Nothing was recorded.')
    await recordDesignationEnd(db, p, { designation_id: found.id, ended_on: f.ended_on ?? '', reason: f.reason ?? '', recorded_by: me, now: c.now() })
  } catch (e) {
    return (await view(422, { error: (e as Error).message, values: f, ending: found.id })), true
  }
  redirect(res, `/designations?done=ended#k-${encodeURIComponent(found.kind)}`)
  return true
}
