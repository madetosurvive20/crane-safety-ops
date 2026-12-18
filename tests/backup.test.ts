import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readBackupFolder, writeBackupFolder } from '../src/db/backup-folder.ts'
import { type BackupFile, type BackupManifest, RestoreRefused, backupProblems, makeBackup, restoreBackup } from '../src/db/backup.ts'
import type { Db } from '../src/db/client.ts'
import * as held from '../src/db/held.ts'
import { verifySeal } from '../src/db/held.ts'
import { seedDemo, seedSecondCompany } from '../src/demo/seed.ts'
import { createAccount, signIn } from '../src/web/accounts.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * A backup of the made-up demo companies, restored into an empty database:
 * every row comes back, the kept documents and photos byte for byte, and each
 * company's chain of seals is re-done to the same head. A restore that cannot
 * be trusted is refused before anything is written.
 */

const SLOW = 240_000
const DAY = '2026-12-17'
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const other = boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))
const text = (f: BackupFile) => new TextDecoder().decode(f.content)
const manifestOf = (files: BackupFile[]) => JSON.parse(text(files.find((f) => f.name === 'manifest.json')!)) as BackupManifest
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => `${e instanceof RestoreRefused ? 'refused' : 'failed'}: ${e.message}`)
const bytesOf = (db: Db, table: string, column: string) =>
  db.query<{ id: string; h: string }>(`select id::text as id, encode(sha256(${column}), 'hex') as h from ${table} order by id`)

let source: Db
let target: Db
let backup: { manifest: BackupManifest; files: BackupFile[] }

beforeAll(async () => {
  source = await platformDb()
  await seedDemo(source, pilot, DAY)
  await seedSecondCompany(source, other, DAY)
  await createAccount(source, { tenant_id: pilot.tenant.tenant_id, username: 'sam', display_name: 'Sam Supervisor', role: 'manager', password: 'correct horse battery', created_by: 'test', same_person: true })
  expect(await signIn(source, pilot.tenant.tenant_id, 'sam', 'correct horse battery')).not.toBeNull()
  backup = await makeBackup(source, { made_by: 'Sam Supervisor', now: new Date('2026-12-18T02:00:00Z') })
  target = await platformDb()
}, SLOW)
afterAll(async () => {
  await source.close()
  await target.close()
})

describe('making a backup', () => {
  it('writes each table as a file, with a manifest of row counts, hashes, migrations and seal heads', () => {
    const { manifest, files } = backup
    expect(manifest.made_by).toBe('Sam Supervisor')
    expect(manifest.made_at).toBe('2026-12-18T02:00:00.000Z')
    expect(manifest.migrations.length).toBeGreaterThanOrEqual(20)
    expect(files.map((f) => f.name)).toEqual([...manifest.tables.map((t) => t.file), 'manifest.json'])
    expect(manifest.seals.map((s) => s.tenant_id).sort()).toEqual([other.tenant.tenant_id, pilot.tenant.tenant_id].sort())
    for (const s of manifest.seals) expect(s.head_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(backupProblems(files).problems).toEqual([])
  })

  it('carries the kept documents and photos, and leaves out sign-in sessions', async () => {
    const rows = (table: string) => backup.manifest.tables.find((t) => t.table === table)?.rows
    expect(rows('certification_document')).toBe(await count(source, 'certification_document'))
    expect(rows('certification_document')).toBeGreaterThan(0)
    const photos = backup.manifest.tables.filter((t) => t.table.includes('photo'))
    expect(photos.length).toBeGreaterThan(0)
    expect(photos.reduce((n, t) => n + t.rows, 0)).toBeGreaterThan(0)
    expect(await count(source, 'app_session')).toBe(1)
    expect(rows('app_session')).toBeUndefined()
    expect(backup.manifest.left_out).toEqual(['app_session', 'schema_migration'])
    expect(backup.files.some((f) => text(f).includes('correct horse battery'))).toBe(false)
  })
})

describe('restoring it', () => {
  it('is refused, with nothing written, when a file was changed', async () => {
    const files = backup.files.map((f) => (f.name === 'tables/certification_document.ndjson' ? { ...f, content: new TextEncoder().encode(text(f).replace('"byte_size": ', '"byte_size":  ')) } : f))
    expect(backupProblems(files).problems).toEqual(['tables/certification_document.ndjson is not the file the backup wrote: its size or SHA-256 differs'])
    expect(await refused(restoreBackup(target, files))).toMatch(/^refused: The backup does not match its manifest: .*Nothing was restored\.$/)
    expect(await count(target, 'record_seal')).toBe(0)
  })

  it('is refused when a file is missing', async () => {
    const files = backup.files.filter((f) => f.name !== 'tables/record_seal.ndjson')
    expect(await refused(restoreBackup(target, files))).toContain('tables/record_seal.ndjson is missing')
  })

  it('is refused when the database is not at the backup’s migrations', async () => {
    const m = manifestOf(backup.files)
    const changed = { ...m, migrations: [...m.migrations, '0099_not_yet_written'] }
    const files = backup.files.map((f) => (f.name === 'manifest.json' ? { ...f, content: new TextEncoder().encode(JSON.stringify(changed)) } : f))
    expect(await refused(restoreBackup(target, files))).toBe(
      "refused: The database is not at the backup's version: it lacks 0099_not_yet_written. Migrate it to exactly the backup's migrations first. Nothing was restored.",
    )
  })

  it('puts every row back, and the chains of seals end where they ended', async () => {
    const report = await restoreBackup(target, backup.files)
    expect(report.problems).toEqual([])
    expect(report.ok).toBe(true)
    expect(report.tables).toBe(backup.manifest.tables.length)
    expect(report.rows).toBe(backup.manifest.tables.reduce((n, t) => n + t.rows, 0))
    expect(report.seals.map((s) => [s.tenant_id, s.matches_backup, s.problems])).toEqual(backup.manifest.seals.map((s) => [s.tenant_id, true, 0]))
    for (const t of backup.manifest.tables) expect([t.table, await count(target, t.table)]).toEqual([t.table, t.rows])
    expect(await count(target, 'app_session')).toBe(0)
  }, SLOW)

  it('gives back each document and photo byte for byte', async () => {
    expect(await bytesOf(target, 'certification_document', 'content')).toEqual(await bytesOf(source, 'certification_document', 'content'))
    const photoTables = (await source.query<{ t: string; c: string }>("select table_name as t, column_name as c from information_schema.columns where table_schema = 'public' and data_type = 'bytea' order by 1, 2"))
    expect(photoTables.length).toBeGreaterThan(1)
    for (const { t, c } of photoTables) expect([t, await bytesOf(target, t, c)]).toEqual([t, await bytesOf(source, t, c)])
  })

  it('leaves a database whose seals check out as the source’s did', async () => {
    for (const p of [pilot, other]) {
      const was = await verifySeal(source, { tenant_id: p.tenant.tenant_id })
      const now = await verifySeal(target, { tenant_id: p.tenant.tenant_id })
      expect(now.problems).toEqual([])
      expect(now.sealed_records).toBe(was.sealed_records)
    }
  })

  it('a backup of the restored database is the same backup, file for file', async () => {
    const again = await makeBackup(target, { made_by: 'Sam Supervisor', now: new Date('2026-12-18T02:00:00Z') })
    expect(again.files.map((f) => [f.name, f.content.length])).toEqual(backup.files.map((f) => [f.name, f.content.length]))
    expect(again.manifest.tables).toEqual(backup.manifest.tables)
    expect(again.manifest.seals).toEqual(backup.manifest.seals)
  }, SLOW)

  it('goes on sealing new records from where the chain stopped', async () => {
    const head = backup.manifest.seals.find((s) => s.tenant_id === pilot.tenant.tenant_id)!
    await held.designate(target, pilot, { kind: 'certificate_signer', person_name: 'Avery Director', title: 'Superintendent', designated_on: '2026-12-18', recorded_by: 'Sam Supervisor' })
    const [next] = await target.query<{ previous_hash: string; seq: number; max_before: number }>(
      'select previous_hash, seq::int as seq, (select max(seq)::int from record_seal s2 where s2.seq < s.seq) as max_before from record_seal s where tenant_id = $1 order by seq desc limit 1',
      [pilot.tenant.tenant_id],
    )
    expect(next!.previous_hash).toBe(head.head_hash)
    expect(next!.seq).toBe(next!.max_before + 1)
    const now = await verifySeal(target, { tenant_id: pilot.tenant.tenant_id })
    expect(now.problems).toEqual([])
    expect(now.sealed_records).toBe(head.sealed_records + 1)
  })

  it('is refused into a database that already has rows', async () => {
    expect(await refused(restoreBackup(target, backup.files))).toMatch(/^refused: A backup is restored only into an empty database, and .* already have rows\. Nothing was restored\.$/)
  })
})

describe('a backup on disk', () => {
  it('reads back as written, and gives the manifest’s SHA-256 to write down elsewhere', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crane-backup-'))
    try {
      const folder = join(dir, 'backup')
      const hash = writeBackupFolder(folder, backup.files)
      expect(hash).toBe(createHash('sha256').update(backup.files.find((f) => f.name === 'manifest.json')!.content).digest('hex'))
      const read = readBackupFolder(folder)
      expect(read.manifest_sha256).toBe(hash)
      expect(read.extra).toEqual([])
      expect(read.files.map((f) => [f.name, Buffer.from(f.content).toString('base64')]).sort()).toEqual(backup.files.map((f) => [f.name, Buffer.from(f.content).toString('base64')]).sort())
      expect(backupProblems(read.files).problems).toEqual([])
      writeFileSync(join(folder, 'tables', 'slipped_in.ndjson'), '{}\n')
      expect(readBackupFolder(folder).extra).toEqual(['tables/slipped_in.ndjson'])
      expect(() => writeBackupFolder(folder, backup.files)).toThrow(/is not empty\. A backup goes into a folder of its own/)
      expect(() => writeBackupFolder(join(dir, 'other'), [{ name: '../escape.ndjson', content: new Uint8Array() }, ...backup.files])).toThrow('The backup named a file "../escape.ndjson", which is not one a backup writes. Nothing was written.')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
