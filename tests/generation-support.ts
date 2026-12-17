import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseTenant, parseVertical } from '../src/config/parse.ts'
import { createTerminology } from '../src/i18n/terminology.ts'
import { type PromptScope, type SourceSop, resolveTemplate } from '../src/prompt/render.ts'
import { loadPlatformLabels } from '../src/startup.ts'

/**
 * What the generation tests share: the built-in check that runs on every
 * `npm test`, and the same check against the real model (`npm run test:live`).
 */

const platformLabels = loadPlatformLabels()

/** Every configured vertical: the shipped ones, plus the sample used by tests. */
export const sources: [string, string][] = [
  ...readdirSync('verticals').filter((f) => f.endsWith('.json')).map((f): [string, string] => [f.replace('.json', ''), join('verticals', f)]),
  ['construction', 'tests/fixtures/construction.json'],
]

export function scopeFor(file: string, tenantExtra: Record<string, unknown> = {}): PromptScope {
  const vertical = parseVertical(JSON.parse(readFileSync(file, 'utf8')), file)
  const verticals = new Map([[vertical.identity.vertical_id, vertical]])
  const tenant = parseTenant(
    { tenant_id: 'sample_tenant', vertical_id: vertical.identity.vertical_id, display_name: 'Sample Operating Company', product_name: 'Crane Safety Ops', ...tenantExtra },
    'test tenant',
    verticals,
  )
  return { vertical, tenant, terminology: createTerminology({ vertical, tenant, platformLabels }) }
}

export const sop: SourceSop = {
  reference: 'SOP-014 rev C',
  title: 'Securing equipment before leaving it unattended',
  text: 'Step 1. Stop and tell the person in charge. Step 2. Apply the securement the procedure lists. Step 3. Test that it holds before walking away. Step 4. Record it.',
}

export const inputsFor = (scope: PromptScope, templateId: string) =>
  Object.fromEntries(resolveTemplate(scope.vertical, templateId).inputs.map((name) => [name, `sample ${name}`]))
