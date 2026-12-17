import { resolve } from 'node:path'
import { ConfigError } from './config/errors.ts'
import { initPlatform } from './startup.ts'

/**
 * Entry point. `npm start` boots with the tenant file named by TENANT_FILE;
 * `npm run validate` does the same checks and exits. A malformed file prints
 * every problem and exits non-zero, so a deploy or a container start fails.
 */
const verticalsDir = resolve(process.env.VERTICALS_DIR ?? 'verticals')
const tenantFile = resolve(process.env.TENANT_FILE ?? 'tenants/example-rail.json')

try {
  const platform = initPlatform({ verticalsDir, tenantFile })
  const { identity } = platform.vertical
  console.log(`Loaded ${platform.verticals.size} vertical(s): ${[...platform.verticals.keys()].join(', ')}`)
  console.log(`Tenant "${platform.tenant.display_name}" runs vertical "${identity.vertical_id}" (${identity.industry_name}; ${identity.primary_regulator}).`)
  console.log(`${platform.terminology.term('worker', { article: true, casing: 'sentence' })} reports ${platform.terminology.term('incident', { article: true })} to the ${platform.terminology.term('supervisor')}.`)
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(e.message)
    process.exit(1)
  }
  throw e
}
