import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ADAPTERS } from '../src/compliance/registry.ts'
import type { Db } from '../src/db/client.ts'
import { keepDocuments } from '../src/db/documents.ts'
import { loadCertificationFiles, verifySeal } from '../src/db/held.ts'
import { exportRecordFamily } from '../src/db/records.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { createAccount } from '../src/web/accounts.ts'
import { DOCUMENT_ATTEST } from '../src/web/document-pages.ts'
import { createApp } from '../src/web/server.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The documents behind certification evidence and decisions, filed from the
 * screens: kept in the records with their SHA-256, sealed, never changed,
 * served only while they still match that hash, and carried in the records
 * export. Made-up records of the fictional Pilot Lift & Rigging Co.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOON = new Date('2026-12-17T18:00:00Z')
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const tenantId = pilot.tenant.tenant_id
const PASSWORD = 'correct horse battery'

let db: Db
let server: Server
let base: string

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, pilot, DAY)
  for (const [username, display_name, role, worker_number] of [
    ['manager', 'Sam Supervisor', 'manager', undefined],
    ['pat', 'Pat Inspector', 'inspector', undefined],
    ['morgan', 'Morgan Operator', 'inspector', 'E-206'],
    ['casey', 'Casey Rigger', 'crew', 'E-208'],
  ] as const) {
    await createAccount(db, { tenant_id: tenantId, username, display_name, role, worker_number, password: PASSWORD, created_by: 'test', same_person: true })
  }
  db.actingRole = 'crane_app'
  server = createServer(createApp([pilot], db, { now: () => NOON }))
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, SLOW)
afterAll(async () => {
  server?.close()
  await db?.close()
})

const get = (path: string, cookie: string) => fetch(base + path, { redirect: 'manual', headers: { cookie } })
const postFiles = (path: string, fields: Record<string, string>, files: { name: string; bytes: Uint8Array }[], cookie: string) => {
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  for (const f of files) form.append('document', new Blob([new Uint8Array(f.bytes)], { type: 'application/octet-stream' }), f.name)
  return fetch(base + path, { method: 'POST', redirect: 'manual', headers: { cookie }, body: form })
}
async function signIn(username: string): Promise<string> {
  const res = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ company: 'pilot_lift', username, password: PASSWORD }) })
  expect(res.status).toBe(303)
  return res.headers.get('set-cookie')!.split(';')[0]!
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
async function page(path: string, cookie: string, status = 200) {
  const res = await get(path, cookie)
  expect(res.status).toBe(status)
  const html = await res.text()
  return { html, text: text(html), csrf: /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '' }
}
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82, 1, 2, 3])
const PDF = new TextEncoder().encode('%PDF-1.4\n% made-up signed decision for a test\n%%EOF\n')
const fileOf = async (n: string) => (await loadCertificationFiles(db, tenantId, { worker_numbers: [n] }))[0]!

describe('the document behind a record, on the person page', () => {
  it("shows Riley's signed evaluation form under the evaluation, with its SHA-256, and serves it unchanged", async () => {
    const sam = await signIn('manager')
    const { html, text: t } = await page('/people/E-207', sam)
    const riley = await fileOf('E-207')
    const kept = riley.attachments.find((a) => a.file_name === 'Riley Operator evaluation form.pdf')!
    expect(kept).toMatchObject({ target: 'evidence', kept_in_records: true })
    expect(riley.evidence.find((e) => e.id === kept.target_id)!.kind).toBe('operator_evaluation')
    expect(t).toContain(`Documents: Riley Operator evaluation form.pdf`)
    expect(t).toContain(`SHA-256 ${kept.sha256}`)
    expect(html).toContain(`href="/people/E-207/documents/${kept.id}"`)

    const res = await get(`/people/E-207/documents/${kept.id}`, sam)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/pdf')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="Riley Operator evaluation form.pdf"')
    expect(res.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
    const bytes = new Uint8Array(await res.arrayBuffer())
    expect(sha(bytes)).toBe(kept.sha256)
    expect(Buffer.from(bytes).subarray(0, 5).toString()).toBe('%PDF-')
    // A document is served under its own person only.
    expect((await get(`/people/E-206/documents/${kept.id}`, sam)).status).toBe(404)
  })

  it('lets an inspector file the document behind a decision; it is kept, sealed and listed', async () => {
    const pat = await signIn('pat')
    const decision = (await fileOf('E-206')).decisions[0]!
    const before = await count(db, 'certification_document')
    const form = await page(`/people/E-206/documents/new?target=decision&id=${decision.id}`, pat)
    expect(form.text).toContain('Add the document for Morgan Operator')
    expect(form.text).toContain('Kept with Certified')
    expect(form.text).toContain(DOCUMENT_ATTEST)

    const res = await postFiles('/people/E-206/documents', { csrf: form.csrf, target: 'decision', target_id: decision.id, attest: 'yes' }, [{ name: 'signed decision.pdf', bytes: PDF }, { name: 'card photo.png', bytes: PNG }], pat)
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/people/E-206?done=document#decisions')
    expect(await count(db, 'certification_document')).toBe(before + 2)

    const kept = (await fileOf('E-206')).attachments.filter((a) => a.target === 'decision' && a.target_id === decision.id)
    expect(kept.map((a) => [a.file_name, a.sha256, a.kept_in_records, a.size_bytes])).toEqual(
      expect.arrayContaining([
        ['signed decision.pdf', sha(PDF), true, PDF.length],
        ['card photo.png', sha(PNG), true, PNG.length],
      ]),
    )
    const after = await page('/people/E-206?done=document', pat)
    expect(after.text).toContain('Document kept in the records with its SHA-256 and sealed.')
    expect(after.text).toContain(`signed decision.pdf`)
    expect(after.text).toContain(`SHA-256 ${sha(PNG)}`)
    const png = kept.find((a) => a.file_name === 'card photo.png')!
    const shown = await get(`/people/E-206/documents/${png.id}`, pat)
    expect(shown.headers.get('content-disposition')).toBe('inline; filename="card photo.png"')
    expect(sha(new Uint8Array(await shown.arrayBuffer()))).toBe(sha(PNG))
    expect((await verifySeal(db, { tenant_id: tenantId })).problems).toEqual([])
  })

  it('refuses what is not kept, and writes nothing', async () => {
    const sam = await signIn('manager')
    const evidence = (await fileOf('E-206')).evidence.find((e) => e.kind === 'operator_evaluation')!
    const form = await page(`/people/E-206/documents/new?target=evidence&id=${evidence.id}`, sam)
    const send = (fields: Record<string, string>, files: { name: string; bytes: Uint8Array }[]) =>
      postFiles('/people/E-206/documents', { csrf: form.csrf, target: 'evidence', target_id: evidence.id, ...fields }, files, sam)
    const before = [await count(db, 'certification_document'), await count(db, 'certification_attachment')]

    const unticked = await send({}, [{ name: 'form.pdf', bytes: PDF }])
    expect(unticked.status).toBe(422)
    expect(text(await unticked.text())).toContain('A document is kept with the statement at the end ticked. Nothing was recorded.')
    const notes = await send({ attest: 'yes' }, [{ name: 'notes.txt', bytes: new TextEncoder().encode('just some words') }])
    expect(notes.status).toBe(422)
    expect(text(await notes.text())).toContain('File 1 (notes.txt) is not a PDF or a JPEG, PNG, WebP or HEIC image. Nothing was recorded.')
    const none = await send({ attest: 'yes' }, [])
    expect(none.status).toBe(422)
    expect(text(await none.text())).toContain('A file is chosen to keep. Nothing was recorded.')
    // A record of someone else, or none at all.
    const riley = (await fileOf('E-207')).evidence[0]!
    expect((await send({ attest: 'yes', target_id: riley.id }, [{ name: 'form.pdf', bytes: PDF }])).status).toBe(404)
    expect((await get('/people/E-206/documents/new?target=certificate&id=x', sam)).status).toBe(404)
    expect([await count(db, 'certification_document'), await count(db, 'certification_attachment')]).toEqual(before)
  })

  it('keeps the screen to managers and inspectors, and a person from filing in their own file', async () => {
    const casey = await signIn('casey')
    expect((await get('/people/E-206/documents/new?target=evidence&id=x', casey)).status).toBe(403)
    const morgan = await signIn('morgan')
    const own = await page('/people/E-206', morgan)
    expect(own.html).not.toContain('/people/E-206/documents/new')
    const evidence = (await fileOf('E-206')).evidence[0]!
    expect((await get(`/people/E-206/documents/new?target=evidence&id=${evidence.id}`, morgan)).status).toBe(403)
    // Someone else's file is theirs to file in.
    expect((await page('/people/E-207', morgan)).html).toContain('/people/E-207/documents/new?target=evidence')
  })
})

describe('the document in the database', () => {
  it('refuses bytes that are not the file the note describes, and a document kept with a medical examination for anyone but a keeper of medical records', async () => {
    const riley = await fileOf('E-207')
    const note = riley.attachments.find((a) => a.kept_in_records)!
    // Bytes that are not the file the note describes are refused, whatever hash is claimed for them.
    const put = (claimed: string) =>
      db.exec(`insert into certification_document (tenant_id, vertical_id, attachment_id, target, content_type, byte_size, sha256, content, recorded_by)
               values ('${tenantId}', 'construction', '${note.id}', 'evidence', 'application/pdf', 5, '${claimed}', '\\x255044462d'::bytea, 'test')`)
    await expect(put(note.sha256)).rejects.toThrow(/The document is not the file its note describes/)
    await expect(put(sha(new TextEncoder().encode('%PDF-')))).rejects.toThrow(/The document is not the file its note describes/)
    // And a note is kept with one kind of record: a document cannot claim another.
    await expect(db.exec(`insert into certification_document (tenant_id, vertical_id, attachment_id, target, content_type, byte_size, sha256, content, recorded_by)
               values ('${tenantId}', 'construction', '${note.id}', 'decision', 'application/pdf', 5, '${note.sha256}', '\\x255044462d'::bytea, 'test')`)).rejects.toThrow(/the kind of record its note names \(evidence\)/)
    await expect(db.exec(`update certification_document set recorded_by = 'someone' where attachment_id = '${note.id}'`)).rejects.toThrow(/written once/)
    await expect(
      keepDocuments(db, pilot, { worker_number: 'E-207', target: 'examination', target_id: note.target_id, files: [{ bytes: PDF }], recorded_by: 'Sam Supervisor' }),
    ).rejects.toThrow(/recorded only by an account designated to keep medical records/)
  })

  it('carries each document in the records export as a file of its own, checked against the hash it was filed with', async () => {
    const { result } = await exportRecordFamily(db, pilot, ADAPTERS, { family: 'operator_certification', from: '2024-01-01', to: new Date().toISOString().slice(0, 10), exported_by: 'Sam Supervisor' })
    const manifest = JSON.parse(String(result.files.find((f) => f.name.endsWith('-manifest.json'))!.content)) as {
      files: { table: string; rows: number; files?: { filename: string; sha256: string; matches_recorded_hash: boolean }[] }[]
    }
    const docs = manifest.files.find((f) => f.table === 'certification_document')!
    expect(docs.rows).toBe(3)
    expect(docs.files!.every((f) => f.matches_recorded_hash)).toBe(true)
    const riley = (await fileOf('E-207')).attachments.find((a) => a.kept_in_records)!
    const listed = docs.files!.find((f) => f.sha256 === riley.sha256)!
    const bytes = result.files.find((f) => f.name === listed.filename)!.content as Uint8Array
    expect(sha(bytes)).toBe(riley.sha256)
  })

  it('does not serve a document whose bytes no longer match its SHA-256', async () => {
    const sam = await signIn('manager')
    const note = (await fileOf('E-207')).attachments.find((a) => a.kept_in_records)!
    // Only someone going around the database's own rules could do this.
    db.actingRole = undefined
    await db.exec('alter table certification_document disable trigger written_once')
    await db.exec(`update certification_document set content = overlay(content placing '\\x58'::bytea from 10 for 1) where attachment_id = '${note.id}'`)
    await db.exec('alter table certification_document enable trigger written_once')
    db.actingRole = 'crane_app'
    const res = await get(`/people/E-207/documents/${note.id}`, sam)
    expect(res.status).toBe(409)
    expect(text(await res.text())).toContain('This document no longer hashes to the SHA-256 it was filed with, so it is not served.')
    expect((await verifySeal(db, { tenant_id: tenantId })).problems).not.toEqual([])
  })
})
