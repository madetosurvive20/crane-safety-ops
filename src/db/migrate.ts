import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { type Db, transaction } from './client.ts'

export interface Migration {
  version: string
  name: string
  up: string
  down: string
  checksum: string
}

export class MigrationError extends Error {}

/** Every migration in the folder, in order. A migration without an undo file is refused. */
export function readMigrations(dir: string): Migration[] {
  const ups = readdirSync(dir).filter((f) => f.endsWith('.up.sql')).sort()
  return ups.map((file) => {
    const match = /^(\d{4})_([a-z0-9_]+)\.up\.sql$/.exec(file)
    if (!match) throw new MigrationError(`${file}: migration files are named NNNN_name.up.sql`)
    const downFile = join(dir, file.replace('.up.sql', '.down.sql'))
    if (!existsSync(downFile)) throw new MigrationError(`${file} has no undo file (${match[1]}_${match[2]}.down.sql). Every migration must be reversible.`)
    const up = readFileSync(join(dir, file), 'utf8')
    return { version: match[1]!, name: match[2]!, up, down: readFileSync(downFile, 'utf8'), checksum: createHash('sha256').update(up).digest('hex') }
  })
}

type Applied = { version: string; name: string; checksum: string }

async function applied(db: Db): Promise<Applied[]> {
  await db.exec('create table if not exists schema_migration (version text primary key, name text not null, checksum text not null, applied_at timestamptz not null default now())')
  return db.query<Applied>('select version, name, checksum from schema_migration order by version')
}

/** Refuses to go on if a migration that already ran has since been edited. */
function checkHistory(done: Applied[], files: Migration[]) {
  for (const row of done) {
    const file = files.find((f) => f.version === row.version)
    if (!file) throw new MigrationError(`Migration ${row.version}_${row.name} was applied to this database but its file is missing.`)
    if (file.checksum !== row.checksum) throw new MigrationError(`Migration ${row.version}_${row.name} was changed after it was applied. Write a new migration instead.`)
  }
}

export async function migrateUp(db: Db, dir: string): Promise<string[]> {
  const files = readMigrations(dir)
  const done = await applied(db)
  checkHistory(done, files)
  const ran: string[] = []
  for (const m of files.filter((f) => !done.some((d) => d.version === f.version))) {
    await transaction(db, async () => {
      await db.exec(m.up)
      await db.query('insert into schema_migration (version, name, checksum) values ($1, $2, $3)', [m.version, m.name, m.checksum])
    })
    ran.push(`${m.version}_${m.name}`)
  }
  return ran
}

/** Undoes the most recent `steps` migrations, newest first. */
export async function migrateDown(db: Db, dir: string, steps = 1): Promise<string[]> {
  const files = readMigrations(dir)
  const done = await applied(db)
  checkHistory(done, files)
  const undone: string[] = []
  for (const row of done.reverse().slice(0, steps)) {
    const m = files.find((f) => f.version === row.version)!
    await transaction(db, async () => {
      await db.exec(m.down)
      await db.query('delete from schema_migration where version = $1', [m.version])
    })
    undone.push(`${m.version}_${m.name}`)
  }
  return undone
}

export async function migrationStatus(db: Db, dir: string): Promise<{ migration: string; applied: boolean }[]> {
  const done = await applied(db)
  return readMigrations(dir).map((m) => ({ migration: `${m.version}_${m.name}`, applied: done.some((d) => d.version === m.version) }))
}

/**
 * Why the database is not ready to serve, read without writing anything: a
 * migration not applied, one applied that is not in `dir`, or one changed
 * since it was applied. Counts only, so that it can be shown to anyone.
 */
export async function schemaProblems(db: Db, files: Migration[]): Promise<string[]> {
  const done = await db.query<Applied>('select version, name, checksum from schema_migration order by version')
  const problems: string[] = []
  const pending = files.filter((f) => !done.some((d) => d.version === f.version)).length
  const unknown = done.filter((d) => !files.some((f) => f.version === d.version)).length
  const changed = done.filter((d) => files.some((f) => f.version === d.version && f.checksum !== d.checksum)).length
  if (pending) problems.push(`${pending} migration${pending === 1 ? '' : 's'} not applied`)
  if (unknown) problems.push(`${unknown} applied migration${unknown === 1 ? '' : 's'} this version of the app does not have`)
  if (changed) problems.push(`${changed} migration${changed === 1 ? '' : 's'} changed since applied`)
  return problems
}
