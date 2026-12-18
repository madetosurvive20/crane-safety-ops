import { describe, expect, it } from 'vitest'
import { ConfigError } from '../src/config/errors.ts'
import { checkDatabaseUrl, connect } from '../src/db/client.ts'

/**
 * A database address pasted with something around it says so plainly, before
 * any connection is tried, and never repeats the password it holds.
 */
const good = 'postgresql://owner:made-up-secret@ep-example.us-east-2.aws.neon.tech/neondb?sslmode=verify-full'

describe('the database address', () => {
  it('takes a bare connection string', () => {
    expect(() => checkDatabaseUrl(good)).not.toThrow()
    expect(() => checkDatabaseUrl(good.replace('postgresql:', 'postgres:'))).not.toThrow()
  })

  it('refuses one pasted with something around it, without repeating it', async () => {
    for (const pasted of [` ${good}`, `${good}\n`, `'${good}'`, `psql '${good}'`, `DATABASE_URL=${good}`, 'made-up-secret']) {
      expect(() => checkDatabaseUrl(pasted)).toThrow(ConfigError)
      expect(() => checkDatabaseUrl(pasted)).toThrow(/must start with postgresql:\/\//)
      expect(() => checkDatabaseUrl(pasted)).not.toThrow(/made-up-secret/)
      await expect(connect(pasted)).rejects.toThrow(ConfigError)
    }
  })
})
