import { ConfigError, issuesFromZod, type ConfigIssue } from './errors.ts'
import { SHARED_TEMPLATES, sharedTemplate, templateProblems } from '../prompt/templates.ts'
import { overrideProblem } from '../compliance/retention.ts'
import { TenantConfig, VerticalConfig } from './schema.ts'

/**
 * Validation with no file access, so the browser can use it on bundled or
 * fetched JSON exactly as the server does on files.
 */

export function checkVertical(raw: unknown, source: string): { config?: VerticalConfig; issues: ConfigIssue[] } {
  const result = VerticalConfig.safeParse(raw)
  if (!result.success) return { issues: issuesFromZod(result.error, source) }
  const issues = promptIssues(result.data, source)
  return issues.length ? { issues } : { config: result.data, issues: [] }
}

/** The vertical's prompt settings checked against the shared template registry. */
function promptIssues(config: VerticalConfig, source: string): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  const p = config.prompt_context
  const ownIds = new Set(p.vertical_prompts.map((v) => v.id))
  for (const key of Object.keys(p.task_examples)) {
    if (!sharedTemplate(key) && !ownIds.has(key)) {
      issues.push({ source, path: `prompt_context.task_examples.${key}`, message: `"${key}" is not a prompt template (known: ${SHARED_TEMPLATES.map((t) => t.id).join(', ')})` })
    }
  }
  p.vertical_prompts.forEach((v, i) => {
    const path = `prompt_context.vertical_prompts.${i}`
    if (sharedTemplate(v.id)) issues.push({ source, path, message: `"${v.id}" is already a shared template; pick another id` })
    for (const problem of templateProblems(v)) issues.push({ source, path, message: problem })
  })
  return issues
}

export function parseVertical(raw: unknown, source: string): VerticalConfig {
  const { config, issues } = checkVertical(raw, source)
  if (!config) throw new ConfigError(issues)
  return config
}

export function checkTenant(
  raw: unknown,
  source: string,
  verticals: ReadonlyMap<string, VerticalConfig>,
): { tenant?: TenantConfig; issues: ConfigIssue[] } {
  const result = TenantConfig.safeParse(raw)
  if (!result.success) return { issues: issuesFromZod(result.error, source) }
  const tenant = result.data
  const issues: ConfigIssue[] = []
  const vertical = verticals.get(tenant.vertical_id)
  if (!vertical) {
    const known = [...verticals.keys()].join(', ') || 'none'
    issues.push({ source, path: 'vertical_id', message: `unknown vertical "${tenant.vertical_id}" (loaded: ${known})` })
    return { issues }
  }
  const { default_locale, locales } = vertical.terminology
  if (tenant.locale && !locales[tenant.locale]) {
    issues.push({ source, path: 'locale', message: `vertical "${vertical.identity.vertical_id}" has no locale "${tenant.locale}"` })
  }
  const base = locales[default_locale]!
  for (const [locale, terms] of Object.entries(tenant.terminology_overrides)) {
    if (!locales[locale]) {
      issues.push({ source, path: `terminology_overrides.${locale}`, message: `vertical has no locale "${locale}"` })
    }
    for (const key of Object.keys(terms)) {
      if (!base.concepts[key] && !base.extensions[key]) {
        issues.push({ source, path: `terminology_overrides.${locale}.${key}`, message: `"${key}" is not a term of vertical "${vertical.identity.vertical_id}"` })
      }
    }
  }
  for (const family of Object.keys(tenant.record_retention_overrides)) {
    const problem = overrideProblem(vertical, family)
    if (problem) issues.push({ source, path: `record_retention_overrides.${family}`, message: problem })
  }
  return issues.length ? { issues } : { tenant, issues }
}

export function parseTenant(raw: unknown, source: string, verticals: ReadonlyMap<string, VerticalConfig>): TenantConfig {
  const { tenant, issues } = checkTenant(raw, source, verticals)
  if (!tenant) throw new ConfigError(issues)
  return tenant
}
