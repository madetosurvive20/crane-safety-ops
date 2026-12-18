import { ConfigError } from '../config/errors.ts'
import { MIN_PASSWORD } from './accounts.ts'

/**
 * The demo's sign-in password, when the host fixes it.
 *
 * The demo makes up its data and, by default, a new random password for each
 * made-up account every time it starts. A host that sleeps when nobody visits
 * (Render's free plan) restarts it on every wake-up, so the passwords a
 * prospect was given would stop working. DEMO_PASSWORD keeps one password for
 * every made-up account across restarts.
 *
 * It is for the demo only. Set without DEMO=1 it stops the app before it
 * serves anything: real accounts get their own passwords from
 * `npm run account`, never a shared one from the environment.
 *
 * Returns the fixed password, or undefined to keep the random ones.
 */
export function fixedDemoPassword(env: NodeJS.ProcessEnv): string | undefined {
  const fixed = env.DEMO_PASSWORD
  if (fixed === undefined || fixed === '') return undefined
  if (env.DEMO !== '1') {
    throw new ConfigError([{ source: 'environment', path: 'DEMO_PASSWORD', message: 'is for the demo only (DEMO=1, made-up data). Remove it: real accounts get their own passwords from npm run account.' }])
  }
  if (fixed.length < MIN_PASSWORD) {
    throw new ConfigError([{ source: 'environment', path: 'DEMO_PASSWORD', message: `must be at least ${MIN_PASSWORD} characters. The demo is on a public address.` }])
  }
  return fixed
}
