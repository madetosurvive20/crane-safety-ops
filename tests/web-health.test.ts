import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client.ts'
import { type AppOptions, createApp } from '../src/web/server.ts'
import { platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * What a host sees of the app before anyone signs in: the health check it
 * polls, and the headers that keep a browser on HTTPS once the app is behind
 * it.
 */

const SLOW = 120_000
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const servers: Server[] = []
const dbs: Db[] = []

async function serve(db: Db, opts: AppOptions = {}): Promise<string> {
  const server = createServer(createApp([pilot], db, opts))
  servers.push(server)
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
const health = async (base: string) => {
  const res = await fetch(`${base}/health`)
  return [res.status, await res.text()]
}

let db: Db
let plain: string
let secure: string
beforeAll(async () => {
  db = await platformDb()
  dbs.push(db)
  plain = await serve(db)
  secure = await serve(db, { secureCookies: true })
}, SLOW)
afterAll(async () => {
  for (const s of servers) s.close()
  for (const d of dbs) await d.close().catch(() => {})
})

describe('the health check', () => {
  it('is ok when the database answers and has exactly the app’s migrations', async () => {
    expect(await health(plain)).toEqual([200, 'ok\n'])
  })

  it('is not ready while a migration is not applied, without naming it', async () => {
    const [last] = await db.query<{ version: string; name: string; checksum: string }>('select version, name, checksum from schema_migration order by version desc limit 1')
    await db.query('delete from schema_migration where version = $1', [last!.version])
    try {
      expect(await health(plain)).toEqual([503, 'not ready: 1 migration not applied\n'])
    } finally {
      await db.query('insert into schema_migration (version, name, checksum) values ($1, $2, $3)', [last!.version, last!.name, last!.checksum])
    }
    expect(await health(plain)).toEqual([200, 'ok\n'])
  })

  it('is not ready when the database is ahead of the app, or a migration was changed after it was applied', async () => {
    await db.query("insert into schema_migration (version, name, checksum) values ('9999', 'from_a_newer_app', 'x')")
    await db.query("update schema_migration set checksum = 'changed' where version = '0001'")
    try {
      expect(await health(plain)).toEqual([503, 'not ready: 1 applied migration this version of the app does not have; 1 migration changed since applied\n'])
    } finally {
      await db.query("delete from schema_migration where version = '9999'")
    }
    // Put back as it was: the checksum of 0001 as the file gives it.
    const { readMigrations } = await import('../src/db/migrate.ts')
    await db.query("update schema_migration set checksum = $1 where version = '0001'", [readMigrations('db/migrations')[0]!.checksum])
    expect(await health(plain)).toEqual([200, 'ok\n'])
  })

  it('is not ready when the database does not answer, and says nothing of why', async () => {
    const gone = await platformDb()
    dbs.push(gone)
    const base = await serve(gone)
    await gone.close()
    expect(await health(base)).toEqual([503, 'not ready: the database does not answer\n'])
  }, SLOW)
})

describe('behind HTTPS', () => {
  it('tells the browser to come back only over HTTPS, on every answer', async () => {
    for (const path of ['/health', '/login', '/app.css', '/no-such-page']) {
      const res = await fetch(secure + path, { redirect: 'manual' })
      expect([path, res.headers.get('strict-transport-security')]).toEqual([path, 'max-age=31536000'])
    }
  })

  it('says nothing of HTTPS when the app is not behind it', async () => {
    const res = await fetch(`${plain}/login`)
    expect(res.headers.get('strict-transport-security')).toBeNull()
  })
})
