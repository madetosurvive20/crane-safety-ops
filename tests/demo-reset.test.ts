import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError } from '../src/config/errors.ts'
import { memoryDb } from '../src/db/client.ts'
import { migrateUp } from '../src/db/migrate.ts'
import { resetDemoDatabase } from '../src/demo/reset.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { initPlatform } from '../src/startup.ts'
import { MIGRATIONS, count, platformDb } from './db-support.ts'

/**
 * The demo in a database of its own: wiped and filled again at every start,
 * and never a database it did not make.
 */
const SLOW = 120_000
const publicTables = async (db: Awaited<ReturnType<typeof memoryDb>>) =>
  (await db.query<{ n: number }>("select count(*)::int as n from pg_tables where schemaname = 'public'"))[0]!.n

describe('the demo database reset', () => {
  it(
    'takes an empty database, marks it, and wipes it again on the next start',
    async () => {
      const db = await memoryDb()
      const platform = initPlatform({ verticalsDir: resolve('verticals'), tenantFile: resolve('tenants/pilot-crane.json') })
      try {
        await resetDemoDatabase(db)
        expect(await count(db, 'crane_demo.made_by_demo')).toBe(1)
        expect(await publicTables(db)).toBe(0)

        await migrateUp(db, MIGRATIONS)
        await seedDemo(db, platform, '2026-12-18')
        expect(await count(db, 'crane_assignment')).toBeGreaterThan(0)

        // The next start: yesterday's made-up records are gone, and the schema comes back whole.
        await resetDemoDatabase(db)
        expect(await publicTables(db)).toBe(0)
        expect(await count(db, 'crane_demo.made_by_demo')).toBe(2)
        await migrateUp(db, MIGRATIONS)
        await seedDemo(db, platform, '2026-12-19')
        expect(await count(db, 'crane_assignment')).toBeGreaterThan(0)
      } finally {
        await db.close()
      }
    },
    SLOW,
  )

  it(
    'refuses a database with tables it did not make, and changes nothing in it',
    async () => {
      const db = await platformDb()
      try {
        const before = await publicTables(db)
        expect(before).toBeGreaterThan(0)
        await expect(resetDemoDatabase(db)).rejects.toThrow(ConfigError)
        await expect(resetDemoDatabase(db)).rejects.toThrow(/did not make/)
        expect(await publicTables(db)).toBe(before)
        expect(await count(db, 'schema_migration')).toBeGreaterThan(0)
        expect((await db.query<{ s: string | null }>("select to_regclass('crane_demo.made_by_demo')::text as s"))[0]!.s).toBeNull()
      } finally {
        await db.close()
      }
    },
    SLOW,
  )
})
