import { readFileSync } from 'node:fs'
import { type Db, memoryDb } from '../src/db/client.ts'
import { migrateUp } from '../src/db/migrate.ts'
import { boot } from './support.ts'

export const MIGRATIONS = 'db/migrations'
/** The example crane company. */
export const companyTenant = () => boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))

/** An empty platform database with every migration applied. */
export async function platformDb(): Promise<Db> {
  const db = await memoryDb()
  await migrateUp(db, MIGRATIONS)
  return db
}

export const count = async (db: Db, from: string): Promise<number> => (await db.query<{ n: number }>(`select count(*)::int as n from ${from}`))[0]!.n

/** Every table, view and function the platform owns, for comparing a database before and after. */
export const objects = async (db: Db): Promise<string[]> =>
  (
    await db.query<{ o: string }>(
      `select 'table ' || table_schema || '.' || table_name as o from information_schema.tables where table_schema not in ('pg_catalog', 'information_schema') and table_name <> 'schema_migration'
       union all select 'function ' || routine_name from information_schema.routines where routine_schema = 'public'
       order by 1`,
    )
  ).map((r) => r.o)
