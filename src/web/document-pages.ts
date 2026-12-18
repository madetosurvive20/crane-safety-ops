import { EVIDENCE_LIMITS } from '../certification/designations.ts'
import { RESULT_TITLES } from '../certification/readiness.ts'
import type { CertificationFile } from '../compliance/records.ts'
import type { VerticalConfig } from '../config/schema.ts'
import { printTime } from '../export/dates.ts'
import { DECISION_PAST } from '../certification/decisions.ts'
import { type Frame, day, esc, layout } from './pages.ts'
import { kindTitle, programTitle } from './record-pages.ts'

/**
 * The documents behind a decision or a piece of evidence, on a person's page,
 * and the page that files one. The document is kept in the records with its
 * SHA-256; what the screen shows of it is its name, its size and that hash.
 */

export const DOCUMENT_ATTEST = 'This is a true copy of the document this record rests on.'
export type ScreenTarget = 'decision' | 'evidence'
type Attachment = CertificationFile['attachments'][number]

const personHref = (n: string) => `/people/${encodeURIComponent(n)}`
export const documentHref = (n: string, id: string) => `${personHref(n)}/documents/${encodeURIComponent(id)}`
export const newDocumentHref = (n: string, target: ScreenTarget, id: string) => `${personHref(n)}/documents/new?target=${target}&amp;id=${encodeURIComponent(id)}`
const size = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)

/** The files kept with one record, newest first, and a link to file another where this account may. */
export function documentLines(file: CertificationFile, target: ScreenTarget, id: string, canFile: boolean, tz: string): string {
  const n = file.worker.number
  const kept = file.attachments
    .filter((a) => a.target === target && a.target_id === id)
    .sort((a, b) => (b.recorded_at ?? '').localeCompare(a.recorded_at ?? ''))
  const line = (a: Attachment) =>
    `<li>${a.kept_in_records ? `<a href="${documentHref(n, a.id)}" target="_blank" rel="noopener">${esc(a.file_name)}</a>` : `${esc(a.file_name)} <span class="muted">(noted; the file is kept elsewhere)</span>`} <span class="muted">${esc(size(a.size_bytes))}${a.recorded_at ? ` · filed ${esc(printTime(a.recorded_at, tz))}` : ''}</span><br><span class="muted mono">SHA-256 ${esc(a.sha256)}</span></li>`
  if (!kept.length && !canFile) return ''
  return `<div class="documents"><span class="muted">Documents:</span>${kept.length ? `<ul class="list">${kept.map(line).join('')}</ul>` : ' <span class="muted">none on file.</span>'}${canFile ? ` <a href="${newDocumentHref(n, target, id)}">Add the document</a>` : ''}</div>`
}

export interface DocumentForm {
  file: CertificationFile
  vertical: VerticalConfig
  target: ScreenTarget
  id: string
  error?: string
}

/** What the record is, in a line, so that the person filing sees what the document is kept with. */
function recordLine(o: DocumentForm): string {
  if (o.target === 'evidence') {
    const e = o.file.evidence.find((x) => x.id === o.id)!
    return `${esc(kindTitle(o.vertical, e.kind))} · ${esc(day(e.event_date))} · ${esc(RESULT_TITLES[e.result])} · ${esc(programTitle(o.vertical, e.program) ?? 'Not under one program')}`
  }
  const d = o.file.decisions.find((x) => x.id === o.id)!
  return `${esc(DECISION_PAST[d.decision])} · ${esc(day(d.decision_date))} · ${esc(programTitle(o.vertical, d.program) ?? d.program)}`
}

export function documentNewPage(f: Frame, o: DocumentForm): string {
  const n = o.file.worker.number
  const tz = f.time_zone ?? 'UTC'
  return layout(
    f,
    `<h1>Add the document <span class="muted">for ${esc(o.file.worker.name)}</span></h1>
<p class="muted"><a href="${personHref(n)}#${o.target === 'evidence' ? 'evidence' : 'decisions'}">Back to ${esc(o.file.worker.name)}</a></p>
${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}
<section class="card"><h2>Kept with</h2><p>${recordLine(o)}</p>
${documentLines(o.file, o.target, o.id, false, tz) || '<p class="muted">No document on file with it yet.</p>'}</section>
<section class="card"><form method="post" action="${personHref(n)}/documents" enctype="multipart/form-data" class="stack">
<input type="hidden" name="csrf" value="${esc(f.csrf)}">
<input type="hidden" name="target" value="${o.target}"><input type="hidden" name="target_id" value="${esc(o.id)}">
<label>The document<input type="file" name="document" accept="application/pdf,image/jpeg,image/png,image/webp,image/heic" multiple required></label>
<p class="muted">A PDF, or a photo or scan (JPEG, PNG, WebP or HEIC): up to ${EVIDENCE_LIMITS.count} files at a time, ${EVIDENCE_LIMITS.bytes / 1024 / 1024} MB each. It is kept in the records as sent, with its SHA-256, and is not changed or removed afterwards. A wrong file is answered by filing the right one beside it.</p>
<label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(DOCUMENT_ATTEST)}</span></label>
<button class="primary">Keep the document</button>
</form></section>`,
  )
}
