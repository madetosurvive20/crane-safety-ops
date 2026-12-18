import { createHash } from 'node:crypto'
import { type Db, transaction } from './client.ts'
import { verifySeal } from './held.ts'

/**
 * A backup of the whole platform database that proves itself on restore.
 *
 * `makeBackup` reads every table at one moment (one read-only snapshot) and
 * writes each as a file of its own, one row a line, the row as PostgreSQL
 * gives it in JSON: the documents, photos and papers kept in the records are
 * in it, byte for byte. The manifest lists each file with its row count and
 * SHA-256, the migrations the database had, and for each company the number
 * of sealed records and the head of its chain of seals.
 *
 * `restoreBackup` puts a backup into an empty database migrated to the same
 * version, in one transaction: everything, or nothing. It checks every file
 * against the manifest first, and afterwards counts every table again and
 * re-does each company's chain of seals, which must come out at the head the
 * manifest gives. A restore that does not is reported as failed.
 *
 * Left out: sign-in sessions (a backup that leaks should not let anyone in;
 * everyone signs in again after a restore), and the migrations' own
 * bookkeeping, which the target already has.
 */

export const BACKUP_FORMAT = 'crane-safety-ops-backup'
const LEFT_OUT = new Set(['schema_migration', 'app_session'])
const BATCH = 500

export interface BackupManifest {
  format: typeof BACKUP_FORMAT
  version: 1
  made_at: string
  made_by: string
  /** The migrations applied to the database backed up, oldest first, as version_name. */
  migrations: string[]
  tables: { table: string; rows: number; file: string; bytes: number; sha256: string }[]
  /** For each company with sealed records: how many, and the chain's head when the backup was made. */
  seals: { tenant_id: string; sealed_records: number; head_hash: string | null }[]
  left_out: string[]
}

export interface BackupFile {
  name: string
  content: Uint8Array
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
const ident = (name: string) => `"${name.replaceAll('"', '""')}"`

/** The platform's tables, parents before children, so a restore can fill them in that order. */
async function tablesInOrder(db: Db): Promise<string[]> {
  const tables = (await db.query<{ t: string }>("select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' order by 1")).map(
    (r) => r.t,
  )
  const edges = await db.query<{ child: string; parent: string }>(
    `select c.relname as child, p.relname as parent from pg_constraint k
     join pg_class c on c.oid = k.conrelid join pg_class p on p.oid = k.confrelid join pg_namespace n on n.oid = c.relnamespace
     where k.contype = 'f' and n.nspname = 'public' and c.relname <> p.relname`,
  )
  const parents = new Map(tables.map((t) => [t, new Set(edges.filter((e) => e.child === t).map((e) => e.parent))]))
  const done: string[] = []
  const placed = new Set<string>()
  while (done.length < tables.length) {
    const next = tables.find((t) => !placed.has(t) && [...parents.get(t)!].every((p) => placed.has(p)))
    if (!next) throw new Error(`The tables refer to each other in a circle (${tables.filter((t) => !placed.has(t)).join(', ')}), so no order fills them.`)
    placed.add(next)
    done.push(next)
  }
  return done.filter((t) => !LEFT_OUT.has(t))
}

const primaryKey = async (db: Db, table: string): Promise<string[]> =>
  (
    await db.query<{ c: string }>(
      `select a.attname as c from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
       where i.indrelid = $1::regclass and i.indisprimary order by array_position(i.indkey, a.attnum)`,
      [`public.${ident(table)}`],
    )
  ).map((r) => r.c)

const appliedMigrations = async (db: Db): Promise<string[]> =>
  (await db.query<{ m: string }>("select version || '_' || name as m from schema_migration order by version")).map((r) => r.m)

/** Every company's chain head, as the database holds it now. */
async function sealHeads(db: Db): Promise<BackupManifest['seals']> {
  return db.query<BackupManifest['seals'][number]>(
    `select tenant_id, count(*)::int as sealed_records,
            (select s2.chain_hash from record_seal s2 where s2.tenant_id = s.tenant_id order by s2.seq desc limit 1) as head_hash
     from record_seal s group by tenant_id order by tenant_id`,
  )
}

/** Reads the whole database at one moment into files and a manifest. Run it as the account that owns the tables, so that every company's rows are read. */
export async function makeBackup(db: Db, o: { made_by: string; now?: Date }): Promise<{ manifest: BackupManifest; files: BackupFile[] }> {
  await db.exec("begin transaction isolation level repeatable read read only; set local timezone = 'UTC'")
  try {
    const files: BackupFile[] = []
    const tables: BackupManifest['tables'] = []
    for (const table of await tablesInOrder(db)) {
      const key = await primaryKey(db, table)
      const lines: string[] = []
      await db.exec(`declare backup_rows no scroll cursor for select to_jsonb(t)::text as j from public.${ident(table)} t${key.length ? ` order by ${key.map((k) => `t.${ident(k)}`).join(', ')}` : ''}`)
      for (;;) {
        const batch = await db.query<{ j: string }>(`fetch ${BATCH} from backup_rows`)
        for (const r of batch) lines.push(r.j)
        if (batch.length < BATCH) break
      }
      await db.exec('close backup_rows')
      const content = new TextEncoder().encode(lines.map((l) => `${l}\n`).join(''))
      const file = `tables/${table}.ndjson`
      files.push({ name: file, content })
      tables.push({ table, rows: lines.length, file, bytes: content.length, sha256: sha256(content) })
    }
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      version: 1,
      made_at: (o.now ?? new Date()).toISOString(),
      made_by: o.made_by,
      migrations: await appliedMigrations(db),
      tables,
      seals: await sealHeads(db),
      left_out: [...LEFT_OUT].sort(),
    }
    files.push({ name: 'manifest.json', content: new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`) })
    return { manifest, files }
  } finally {
    await db.exec('rollback')
  }
}

/** What is wrong with a backup's files against its manifest, without a database: a file missing, changed, or with a different number of rows. */
export function backupProblems(files: BackupFile[]): { manifest: BackupManifest | null; problems: string[] } {
  const m = files.find((f) => f.name === 'manifest.json')
  if (!m) return { manifest: null, problems: ['there is no manifest.json'] }
  let manifest: BackupManifest
  try {
    manifest = JSON.parse(new TextDecoder().decode(m.content)) as BackupManifest
  } catch {
    return { manifest: null, problems: ['manifest.json is not readable JSON'] }
  }
  if (manifest.format !== BACKUP_FORMAT || manifest.version !== 1) return { manifest: null, problems: [`manifest.json is not a ${BACKUP_FORMAT} manifest of version 1`] }
  const problems: string[] = []
  for (const t of manifest.tables) {
    const f = files.find((x) => x.name === t.file)
    if (!f) {
      problems.push(`${t.file} is missing`)
      continue
    }
    if (f.content.length !== t.bytes || sha256(f.content) !== t.sha256) problems.push(`${t.file} is not the file the backup wrote: its size or SHA-256 differs`)
    else {
      const rows = new TextDecoder().decode(f.content).split('\n').filter((l) => l !== '').length
      if (rows !== t.rows) problems.push(`${t.file} holds ${rows} rows, and the manifest says ${t.rows}`)
    }
  }
  return { manifest, problems }
}

export interface RestoreReport {
  ok: boolean
  tables: number
  rows: number
  /** Each company's chain of seals as re-done after the restore. */
  seals: { tenant_id: string; sealed_records: number; head_hash: string | null; matches_backup: boolean; problems: number }[]
  problems: string[]
}

/** Thrown when a restore is refused before anything is written. */
export class RestoreRefused extends Error {}

/**
 * Restores a backup into an empty database migrated to the backup's version,
 * then checks it. Refused, with nothing written, when a file does not match
 * the manifest, the migrations differ, or a table already has rows. Run it as
 * the account that owns the tables: it sets the triggers aside while the rows
 * go back in as they were (a record already sealed is not sealed again).
 */
export async function restoreBackup(db: Db, files: BackupFile[]): Promise<RestoreReport> {
  const { manifest, problems } = backupProblems(files)
  if (!manifest || problems.length) throw new RestoreRefused(`The backup does not match its manifest: ${problems.join('; ')}. Nothing was restored.`)
  const applied = await appliedMigrations(db)
  if (applied.join() !== manifest.migrations.join()) {
    const missing = manifest.migrations.filter((m) => !applied.includes(m))
    const extra = applied.filter((m) => !manifest.migrations.includes(m))
    throw new RestoreRefused(
      `The database is not at the backup's version${missing.length ? `: it lacks ${missing.join(', ')}` : ''}${extra.length ? `${missing.length ? ', and' : ':'} it has ${extra.join(', ')}, which the backup was made without` : ''}. Migrate it to exactly the backup's migrations first. Nothing was restored.`,
    )
  }
  const order = await tablesInOrder(db)
  const unknown = manifest.tables.filter((t) => !order.includes(t.table)).map((t) => t.table)
  if (unknown.length) throw new RestoreRefused(`The database has no table ${unknown.join(', ')}. Nothing was restored.`)
  const filled = []
  for (const t of order) if ((await db.query<{ n: number }>(`select count(*)::int as n from (select 1 from public.${ident(t)} limit 1) x`))[0]!.n) filled.push(t)
  if (filled.length) {
    const named = filled.length > 4 ? `${filled.length} tables, among them ${filled.slice(0, 3).join(', ')},` : filled.join(', ')
    throw new RestoreRefused(`A backup is restored only into an empty database, and ${named} already ${filled.length === 1 ? 'has' : 'have'} rows. Nothing was restored.`)
  }

  const byTable = new Map(manifest.tables.map((t) => [t.table, t]))
  await transaction(db, async () => {
    await db.exec("set local timezone = 'UTC'")
    for (const table of order) {
      const t = byTable.get(table)
      if (!t || !t.rows) continue
      const lines = new TextDecoder().decode(files.find((f) => f.name === t.file)!.content).split('\n').filter((l) => l !== '')
      const q = `public.${ident(table)}`
      await db.exec(`alter table ${q} disable trigger user`)
      for (let i = 0; i < lines.length; i += BATCH) {
        await db.query(`insert into ${q} overriding system value select * from jsonb_populate_recordset(null::${q}, $1::jsonb)`, [`[${lines.slice(i, i + BATCH).join(',')}]`])
      }
      await db.exec(`alter table ${q} enable trigger user`)
    }
    // A number the database hands out next continues after the highest restored.
    const sequences = await db.query<{ t: string; c: string; s: string }>(
      `select c.relname as t, a.attname as c, pg_get_serial_sequence(quote_ident(c.relname), a.attname) as s
       from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped and pg_get_serial_sequence(quote_ident(c.relname), a.attname) is not null`,
    )
    for (const x of sequences) await db.query(`select setval($1::regclass, coalesce((select max(${ident(x.c)}) from public.${ident(x.t)}), 1), (select count(*) > 0 from public.${ident(x.t)}))`, [x.s])
  })

  // Checked as it now stands: every table counted again, every chain of seals re-done.
  const report: RestoreReport = { ok: true, tables: manifest.tables.length, rows: 0, seals: [], problems: [] }
  for (const t of manifest.tables) {
    const n = (await db.query<{ n: number }>(`select count(*)::int as n from public.${ident(t.table)}`))[0]!.n
    report.rows += n
    if (n !== t.rows) report.problems.push(`${t.table} has ${n} rows after the restore, and the backup ${t.rows}`)
  }
  const heads = new Map((await sealHeads(db)).map((h) => [h.tenant_id, h]))
  for (const want of manifest.seals) {
    const got = heads.get(want.tenant_id)
    const verified = await verifySeal(db, { tenant_id: want.tenant_id })
    const matches = !!got && got.head_hash === want.head_hash && got.sealed_records === want.sealed_records
    report.seals.push({ tenant_id: want.tenant_id, sealed_records: got?.sealed_records ?? 0, head_hash: got?.head_hash ?? null, matches_backup: matches, problems: verified.problems.length })
    if (!matches) report.problems.push(`the chain of seals of ${want.tenant_id} ends at ${got?.head_hash ?? 'nothing'} after the restore, and at ${want.head_hash} in the backup`)
    if (verified.problems.length) report.problems.push(`${verified.problems.length} sealed record${verified.problems.length === 1 ? '' : 's'} of ${want.tenant_id} no longer agree with the chain after the restore`)
  }
  report.ok = report.problems.length === 0
  return report
}
