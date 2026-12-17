import { readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { ConfigError, type ConfigIssue } from './errors.ts'
import { checkTenant, checkVertical } from './parse.ts'
import type { TenantConfig, VerticalConfig } from './schema.ts'

const SUFFIX = '.json'

function readJson(path: string): { raw?: unknown; issue?: ConfigIssue } {
  let textContent: string
  try {
    textContent = readFileSync(path, 'utf8')
  } catch (e) {
    return { issue: { source: path, path: '(file)', message: `cannot be read: ${(e as Error).message}` } }
  }
  try {
    return { raw: JSON.parse(textContent) }
  } catch (e) {
    return { issue: { source: path, path: '(file)', message: `is not valid JSON: ${(e as Error).message}` } }
  }
}

/**
 * Load every vertical file in a directory. All of them must be valid, not
 * only the one in use: a broken file is found at startup, not on the day a
 * tenant is switched to it. Throws one ConfigError listing every problem.
 */
export function loadVerticals(dir: string): Map<string, VerticalConfig> {
  let names: string[]
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(SUFFIX)).sort()
  } catch (e) {
    throw new ConfigError([{ source: dir, path: '(directory)', message: `cannot be read: ${(e as Error).message}` }])
  }
  if (names.length === 0) {
    throw new ConfigError([{ source: dir, path: '(directory)', message: 'contains no vertical configuration files' }])
  }

  const verticals = new Map<string, VerticalConfig>()
  const issues: ConfigIssue[] = []
  for (const name of names) {
    const path = join(dir, name)
    const { raw, issue } = readJson(path)
    if (issue) {
      issues.push(issue)
      continue
    }
    const checked = checkVertical(raw, path)
    issues.push(...checked.issues)
    if (!checked.config) continue
    const vid = checked.config.identity.vertical_id
    const expected = basename(name, SUFFIX)
    if (vid !== expected) {
      issues.push({ source: path, path: 'identity.vertical_id', message: `is "${vid}" but the file is named "${name}"; they must match` })
    }
    verticals.set(vid, checked.config)
  }
  if (issues.length) throw new ConfigError(issues)
  return verticals
}

export function loadTenant(path: string, verticals: ReadonlyMap<string, VerticalConfig>): TenantConfig {
  const { raw, issue } = readJson(path)
  if (issue) throw new ConfigError([issue])
  const { tenant, issues } = checkTenant(raw, path, verticals)
  if (!tenant) throw new ConfigError(issues)
  return tenant
}
