import type { IncomingMessage, ServerResponse } from 'node:http'

/**
 * What the app's server needs of HTTP: reading a form, plain or with photos,
 * and answering with the same security headers on every page.
 */

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export interface FilePart {
  /** The form field it came in. */
  field: string
  /** The file's name as the browser sent it; used only to say which photo a problem is about. */
  filename: string
  bytes: Uint8Array
}

export interface Posted {
  /** Set once a signed-in person's form has been taken: the company whose records it may have changed. */
  changed_tenant?: string
  fields: Record<string, string>
  files: FilePart[]
}

export const LIMITS = {
  /** A form without files. */
  form: 64 * 1024,
  /** A form with photos: six of at most 8 MB, and the rest of the form. */
  upload: 6 * 8 * 1024 * 1024 + 256 * 1024,
  parts: 200,
  field: 16 * 1024,
} as const

export function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) {
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
      } catch {
        // A cookie that is not percent-encoded properly is not ours.
      }
    }
  }
  return out
}

async function bodyOf(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? 0)
  if (declared > limit) throw new HttpError(413, 'The form is too large.')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) throw new HttpError(413, 'The form is too large.')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

/**
 * Reads a posted form. A form with files (multipart/form-data) is taken only
 * where `uploads` says so; anywhere else, only a plain form is.
 */
export async function readForm(req: IncomingMessage, uploads: boolean): Promise<Posted> {
  const type = req.headers['content-type'] ?? ''
  if (type.startsWith('application/x-www-form-urlencoded')) {
    const body = await bodyOf(req, LIMITS.form)
    return { fields: Object.fromEntries(new URLSearchParams(body.toString('utf8'))), files: [] }
  }
  if (uploads && type.startsWith('multipart/form-data')) {
    const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(type)
    if (!boundary) throw new HttpError(400, 'The form has no boundary.')
    return parseMultipart(await bodyOf(req, LIMITS.upload), boundary[1] ?? boundary[2]!)
  }
  throw new HttpError(415, uploads ? 'Forms are sent as application/x-www-form-urlencoded or multipart/form-data.' : 'Forms are sent as application/x-www-form-urlencoded.')
}

/** A multipart/form-data body: its fields and its files. A file input left empty sends nothing kept. */
export function parseMultipart(body: Buffer, boundary: string): Posted {
  if (!/^[\w'()+,./:=?-]{1,70}$/.test(boundary)) throw new HttpError(400, 'The form has a boundary that is not allowed.')
  const fields: Record<string, string> = {}
  const files: FilePart[] = []
  const delimiter = Buffer.from(`--${boundary}`)
  let at = body.indexOf(delimiter)
  if (at < 0) throw new HttpError(400, 'The form could not be read.')
  let parts = 0
  for (;;) {
    at += delimiter.length
    if (body.subarray(at, at + 2).toString() === '--') break
    if (body.subarray(at, at + 2).toString() !== '\r\n') throw new HttpError(400, 'The form could not be read.')
    at += 2
    const headEnd = body.indexOf('\r\n\r\n', at)
    if (headEnd < 0) throw new HttpError(400, 'The form could not be read.')
    const head = body.subarray(at, headEnd).toString('utf8')
    const next = body.indexOf(Buffer.concat([Buffer.from('\r\n'), delimiter]), headEnd + 4)
    if (next < 0) throw new HttpError(400, 'The form could not be read.')
    const content = body.subarray(headEnd + 4, next)
    if (++parts > LIMITS.parts) throw new HttpError(413, 'The form has too many parts.')
    const disposition = /^content-disposition:\s*form-data(.*)$/im.exec(head)?.[1] ?? ''
    const name = /;\s*name="([^"]*)"/i.exec(disposition)?.[1]
    const filename = /;\s*filename="([^"]*)"/i.exec(disposition)?.[1]
    if (name !== undefined) {
      if (filename !== undefined) {
        if (content.length) files.push({ field: name, filename: filename.replace(/[^\w .()-]/g, '_').slice(0, 120), bytes: new Uint8Array(content) })
      } else {
        if (content.length > LIMITS.field) throw new HttpError(413, 'A field of the form is too long.')
        fields[name] = content.toString('utf8')
      }
    }
    at = next + 2
  }
  return { fields, files }
}

const SECURITY_HEADERS = {
  // Scripts only from the app itself: the phone's helper for working with no signal (src/web/phone). No page needs them.
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; manifest-src 'self'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
}

export function send(res: ServerResponse, status: number, body: string | Uint8Array, type = 'text/html; charset=utf-8', extra: Record<string, string | string[]> = {}): void {
  res.writeHead(status, {
    'Content-Type': type,
    ...SECURITY_HEADERS,
    'Cache-Control': type.startsWith('text/css') ? 'public, max-age=3600' : 'no-store',
    ...extra,
  })
  res.end(body)
}

export const redirect = (res: ServerResponse, to: string, extra: Record<string, string | string[]> = {}) => send(res, 303, '', 'text/plain; charset=utf-8', { Location: to, ...extra })
