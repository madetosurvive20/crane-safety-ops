/**
 * The one database interface the platform uses. Two implementations: a real
 * PostgreSQL connection, and an in-process PostgreSQL for tests.
 */
export interface Db {
  /** One statement, with parameters. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
  /** Any number of statements, no parameters. */
  exec(sql: string): Promise<void>
  close(): Promise<void>
  /**
   * The account each company-scoped transaction acts as (see asTenant), where
   * it is set: one that owns no table, so the row rules apply to it.
   */
  actingRole?: string
}

export async function connect(url: string): Promise<Db> {
  const { default: pg } = await import('pg')
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  return {
    query: async (sql, params = []) => (await client.query(sql, params as unknown[])).rows,
    exec: async (sql) => void (await client.query(sql)),
    close: () => client.end(),
  }
}

/** A private, in-memory PostgreSQL. Nothing outlives the process. */
export async function memoryDb(): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite')
  const db = new PGlite()
  return {
    query: async (sql, params = []) => (await db.query(sql, params as unknown[])).rows as never,
    exec: async (sql) => void (await db.exec(sql)),
    close: () => db.close(),
  }
}

/** PostgreSQL in-process, kept in a folder on disk: for running the app on one machine without a database server. */
export async function fileDb(dir: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite')
  const db = new PGlite(dir)
  return {
    query: async (sql, params = []) => (await db.query(sql, params as unknown[])).rows as never,
    exec: async (sql) => void (await db.exec(sql)),
    close: () => db.close(),
  }
}

/** Runs `work` in one transaction: everything it did is kept, or none of it. */
export async function transaction<T>(db: Db, work: () => Promise<T>): Promise<T> {
  await db.exec('begin')
  try {
    const result = await work()
    await db.exec('commit')
    return result
  } catch (error) {
    await db.exec('rollback')
    throw error
  }
}
