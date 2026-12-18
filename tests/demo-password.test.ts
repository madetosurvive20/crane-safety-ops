import { describe, expect, it } from 'vitest'
import { ConfigError } from '../src/config/errors.ts'
import { fixedDemoPassword } from '../src/web/demo-password.ts'

/**
 * DEMO_PASSWORD keeps the demo's sign-ins the same across restarts on a host
 * that sleeps. It must never reach the real app.
 */
describe('the fixed demo password', () => {
  it('is not used when it is not set, so the demo makes random ones', () => {
    expect(fixedDemoPassword({ DEMO: '1' })).toBeUndefined()
    expect(fixedDemoPassword({ DEMO: '1', DEMO_PASSWORD: '' })).toBeUndefined()
    expect(fixedDemoPassword({})).toBeUndefined()
  })

  it('is used in the demo', () => {
    expect(fixedDemoPassword({ DEMO: '1', DEMO_PASSWORD: 'made-up-lift-2026' })).toBe('made-up-lift-2026')
  })

  it('stops the real app', () => {
    for (const env of [{ DEMO_PASSWORD: 'made-up-lift-2026' }, { DEMO: '0', DEMO_PASSWORD: 'made-up-lift-2026' }]) {
      expect(() => fixedDemoPassword(env)).toThrow(ConfigError)
      expect(() => fixedDemoPassword(env)).toThrow(/for the demo only/)
    }
  })

  it('must be as long as any other password', () => {
    expect(() => fixedDemoPassword({ DEMO: '1', DEMO_PASSWORD: 'short' })).toThrow(/at least 12 characters/)
    expect(fixedDemoPassword({ DEMO: '1', DEMO_PASSWORD: 'twelve-chars' })).toBe('twelve-chars')
  })
})
