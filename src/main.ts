import { resolve } from 'node:path'
import { ConfigError } from './config/errors.ts'
import { initPlatform } from './startup.ts'

/**
 * Entry point.
 *
 *   npm start                 checks the configuration, then serves the app
 *   npm run validate          checks the configuration and exits
 *
 * The company is the tenant file named by TENANT_FILE (default: the fictional
 * Pilot Lift & Rigging Co.). A malformed file prints every problem and exits
 * non-zero, so a deploy or a container start fails before anyone signs in.
 */
const verticalsDir = resolve(process.env.VERTICALS_DIR ?? 'verticals')
const tenantFile = resolve(process.env.TENANT_FILE ?? 'tenants/pilot-crane.json')
const checkOnly = process.argv.includes('--check')

try {
  const platform = initPlatform({ verticalsDir, tenantFile })
  console.log(`Configuration checked: "${platform.tenant.display_name}" (${platform.vertical.identity.industry_name}; ${platform.vertical.identity.primary_regulator}).`)
  if (!checkOnly) {
    const { startServer } = await import('./web/server.ts')
    await startServer(platform)
  }
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(e.message)
    process.exit(1)
  }
  throw e
}
