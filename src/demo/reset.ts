import { ConfigError } from '../config/errors.ts'
import { type Db, transaction } from '../db/client.ts'

/**
 * Empties the demo's own database so the demo can fill it with made-up data
 * again, every time it starts.
 *
 * The in-memory database needs about 400 MB, more than a free host gives
 * (Render's free plan stops at 512 MB). With DATABASE_URL, the demo keeps its
 * made-up data in a small PostgreSQL of its own instead (a free Neon or
 * Render database) and the app itself stays small.
 *
 * Wiping a database is the one thing here that could destroy real records, so
 * it is guarded. The demo marks a database it has made, in a schema of its own
 * (crane_demo, kept out of `public` so no export or backup ever sees it). It
 * wipes only a database that is empty or carries that mark. A database with
 * tables and no mark, such as a company's real database given by mistake, is
 * refused before anything is changed.
 */
export async function resetDemoDatabase(db: Db): Promise<void> {
  const [state] = await db.query<{ tables: number; marked: boolean }>(
    `select (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')) as tables,
            to_regclass('crane_demo.made_by_demo') is not null as marked`,
  )
  if (state!.tables > 0 && !state!.marked) {
    throw new ConfigError([
      {
        source: 'environment',
        path: 'DATABASE_URL',
        message:
          'points at a database the demo did not make: it has tables and no demo mark. The demo wipes its database every time it starts, so it will not touch this one. Give the demo an empty database of its own.',
      },
    ])
  }
  await transaction(db, async () => {
    await db.exec(`create schema if not exists crane_demo;
      create table if not exists crane_demo.made_by_demo (marked_at timestamptz not null default now(), note text not null);
      insert into crane_demo.made_by_demo (note) values ('Made-up demo data. This database is wiped every time the demo starts.');
      drop schema public cascade;
      create schema public;
      grant usage on schema public to public;`)
  })
}
