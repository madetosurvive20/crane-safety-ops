import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkAdapters } from './compliance/adapter.ts'
import { ADAPTERS } from './compliance/registry.ts'
import { ConfigError, type ConfigIssue } from './config/errors.ts'
import { loadTenant, loadVerticals } from './config/loader.ts'
import type { TenantConfig, VerticalConfig } from './config/schema.ts'
import { SHARED_TEMPLATES, templateProblems } from './prompt/templates.ts'
import { checkLabels, createTerminology, type LabelCatalog, type Terminology } from './i18n/terminology.ts'

const here = dirname(fileURLToPath(import.meta.url))

export function loadPlatformLabels(dir = join(here, 'i18n', 'labels')): LabelCatalog {
  const catalog: LabelCatalog = {}
  for (const locale of ['en', 'es']) {
    catalog[locale] = JSON.parse(readFileSync(join(dir, `${locale}.json`), 'utf8'))
  }
  return catalog
}

export interface Platform {
  verticals: Map<string, VerticalConfig>
  tenant: TenantConfig
  vertical: VerticalConfig
  terminology: Terminology
  /** A terminology for another locale of the same tenant. */
  forLocale(locale: string): Terminology
}

/**
 * Everything is checked here, once, before the application serves anything:
 * every vertical file, every label template against every vertical, and the
 * tenant. Any problem throws a ConfigError listing all of them.
 */
export function initPlatform(options: { verticalsDir: string; tenantFile: string; platformLabels?: LabelCatalog }): Platform {
  const platformLabels = options.platformLabels ?? loadPlatformLabels()
  const verticals = loadVerticals(options.verticalsDir)

  const issues: ConfigIssue[] = []
  for (const template of SHARED_TEMPLATES) {
    for (const problem of templateProblems(template)) {
      issues.push({ source: 'src/prompt/templates.ts', path: template.id, message: problem })
    }
  }
  for (const [id, vertical] of verticals) {
    issues.push(...checkLabels(vertical, platformLabels, join(options.verticalsDir, `${id}.json`)))
    issues.push(...checkAdapters(vertical, ADAPTERS, join(options.verticalsDir, `${id}.json`)))
  }
  if (issues.length) throw new ConfigError(issues)

  const tenant = loadTenant(options.tenantFile, verticals)
  const vertical = verticals.get(tenant.vertical_id)!
  const forLocale = (locale: string) => createTerminology({ vertical, tenant, platformLabels, locale })
  return { verticals, tenant, vertical, terminology: createTerminology({ vertical, tenant, platformLabels }), forLocale }
}
