import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError } from '../src/config/errors.ts'
import { loadVerticals } from '../src/config/loader.ts'
import { parseTenant, parseVertical } from '../src/config/parse.ts'
import { REQUIRED_CONCEPTS } from '../src/config/schema.ts'
import { createTerminology } from '../src/i18n/terminology.ts'
import { missingIntakeFields, notificationsFor } from '../src/incidents/rules.ts'
import { buildPromptPreamble, findForbiddenTerms } from '../src/prompt/context.ts'
import { initPlatform, loadPlatformLabels } from '../src/startup.ts'

const shippedRaw = () => JSON.parse(readFileSync('verticals/construction.json', 'utf8'))
const fixtureRaw = () => JSON.parse(readFileSync('tests/fixtures/construction.json', 'utf8'))
const labels = loadPlatformLabels()
const TENANT = 'tenants/example-construction.json'

/** A scratch configuration directory holding the shipped file, optionally altered, plus extra files. */
function scratch(mutate?: (raw: any) => void, extra: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'verticals-'))
  const raw = shippedRaw()
  mutate?.(raw)
  writeFileSync(join(dir, 'construction.json'), JSON.stringify(raw))
  for (const [name, content] of Object.entries(extra)) writeFileSync(join(dir, name), content)
  return dir
}
function failure(fn: () => unknown): ConfigError {
  try {
    fn()
  } catch (e) {
    if (e instanceof ConfigError) return e
    throw e
  }
  throw new Error('expected a ConfigError, but nothing was thrown')
}
const messages = (e: ConfigError) => e.issues.map((i) => `${i.path}: ${i.message}`).join('\n')

describe('loader', () => {
  it('loads the shipped configuration and boots the example company', () => {
    const platform = initPlatform({ verticalsDir: 'verticals', tenantFile: TENANT })
    expect([...platform.verticals.keys()]).toEqual(['construction'])
    expect(platform.vertical.identity.primary_regulator).toMatch(/Occupational Safety and Health Administration/)
  })

  it('accepts a second file written to the same schema', () => {
    expect(parseVertical(fixtureRaw(), 'construction.json').identity.vertical_id).toBe('construction')
  })

  const broken: [string, (r: any) => void, RegExp][] = [
    ['a missing required concept', (r) => delete r.terminology.locales.en.concepts.supervisor, /missing required concept "supervisor"/],
    ['a missing identity field', (r) => delete r.identity.primary_regulator, /identity\.primary_regulator/],
    ['a misspelt key', (r) => (r.identity.regulator = 'OSHA'), /identity: Unrecognized key/],
    ['a term without a plural', (r) => delete r.terminology.locales.en.concepts.worker.plural, /concepts\.worker\.plural/],
    ['a wrong schema version', (r) => (r.schema_version = 2), /schema_version/],
    ['a rule naming an unknown severity', (r) => r.incidents.notification_rules[0].when.severities.push('severe'), /"severe" is not a severity tier/],
    ['a rule naming an unknown role', (r) => r.incidents.notification_rules[0].notify_roles.push('dispatcher'), /"dispatcher" is not a role/],
    ['a duplicate severity id', (r) => r.incidents.severity_tiers.push({ id: 'first_aid', label: 'x', rank: 9, color: 'gray' }), /duplicate id "first_aid"/],
    ['two tiers with one rank', (r) => (r.incidents.severity_tiers[1].rank = r.incidents.severity_tiers[0].rank), /share rank/],
    ['an unknown default severity', (r) => (r.incidents.default_severity = 'none'), /"none" is not a severity tier/],
    ['a term both approved and forbidden', (r) => r.prompt_context.forbidden_terms.push({ term: 'competent person', reason: 'x' }), /both approved and forbidden/],
    ['forbidding its own term', (r) => r.prompt_context.forbidden_terms.push({ term: 'foreman', reason: 'x' }), /this vertical's own term for "supervisor"/],
    ['no example scenarios', (r) => (r.prompt_context.example_scenarios = []), /at least one example scenario/],
    ['a label using an unknown term', (r) => (r.terminology.locales.en.labels['nav.rulebook'] = '{@rulbook}'), /unknown term "rulbook"/],
    ['a role whose label is not defined', (r) => (r.roles[0].label_key = 'role.nobody'), /label "role\.nobody" is not defined/],
    ['a translation of a term the default locale lacks', (r) => (r.terminology.locales.es.extensions.jib_crane = { singular: 'grúa de pluma', plural: 'grúas de pluma' }), /"jib_crane" is not defined in the default locale/],
    ['an unknown export file type', (r) => (r.compliance_export_formats[0].file_types = ['docx']), /compliance_export_formats\.0\.file_types/],
  ]
  for (const [name, mutate, expected] of broken) {
    it(`refuses to start with ${name}`, () => {
      const dir = scratch(mutate)
      const e = failure(() => initPlatform({ verticalsDir: dir, tenantFile: TENANT }))
      expect(messages(e)).toMatch(expected)
      expect(e.message).toContain('Startup stopped')
    })
  }

  it('refuses a file that is not JSON, and names it', () => {
    const e = failure(() => loadVerticals(scratch(undefined, { 'mining.json': '{ "schema_version": 1,' })))
    expect(e.issues[0]!.source).toMatch(/mining\.json$/)
    expect(e.issues[0]!.message).toMatch(/not valid JSON/)
  })

  it('refuses a file whose name and vertical_id disagree', () => {
    const e = failure(() => loadVerticals(scratch(undefined, { 'building.json': JSON.stringify(fixtureRaw()) })))
    expect(messages(e)).toMatch(/is "construction" but the file is named "building\.json"/)
  })

  it('reports every problem at once, across files', () => {
    const dir = scratch((r) => {
      r.incidents.default_severity = 'none'
      r.incidents.notification_rules[0].notify_roles.push('dispatcher')
    }, { 'mining.json': 'nope' })
    const e = failure(() => loadVerticals(dir))
    expect(e.issues.length).toBe(3)
    expect(new Set(e.issues.map((i) => i.source.split('/').pop()))).toEqual(new Set(['mining.json', 'construction.json']))
  })

  it('refuses an empty directory, a company on an unknown configuration, and a term that does not exist', () => {
    expect(failure(() => loadVerticals(mkdtempSync(join(tmpdir(), 'empty-')))).message).toMatch(/no vertical configuration files/)
    const verticals = loadVerticals('verticals')
    const tenant = { tenant_id: 't', vertical_id: 'aviation', display_name: 'T', product_name: 'P' }
    expect(messages(failure(() => parseTenant(tenant, 'tenant', verticals)))).toMatch(/unknown vertical "aviation"/)
    const bad = { ...tenant, vertical_id: 'construction', terminology_overrides: { en: { jib_crane: { singular: 'a', plural: 'b' } } } }
    expect(messages(failure(() => parseTenant(bad, 'tenant', verticals)))).toMatch(/"jib_crane" is not a term/)
  })

  it('exits non-zero from the command line on a malformed file', async () => {
    const { spawnSync } = await import('node:child_process')
    const dir = scratch((r) => delete r.terminology.locales.en.concepts.incident)
    const run = spawnSync('npx', ['tsx', 'src/main.ts', '--check'], { env: { ...process.env, VERTICALS_DIR: dir }, encoding: 'utf8' })
    expect(run.status).toBe(1)
    expect(run.stderr).toMatch(/missing required concept "incident"/)
  })
})

describe('terminology', () => {
  const v = parseVertical(shippedRaw(), 'construction.json')
  const verticals = new Map([['construction', v]])
  const tenant = parseTenant({ tenant_id: 'example', vertical_id: 'construction', display_name: 'Example Crane Service', product_name: 'Crane Safety Ops' }, 'tenant', verticals)
  const t = createTerminology({ vertical: v, tenant, platformLabels: labels })

  it('words every screen from generic keys', () => {
    const shown: Record<string, string> = {
      'nav.dashboard': 'Dashboard',
      'nav.incidents': 'Recordable Injuries and Near Misses',
      'nav.shift_briefing': 'Toolbox Talk',
      'nav.rulebook': 'Site Safety Plans',
      'nav.certification': 'Training Certification',
      'nav.equipment': 'Equipment',
      'nav.worksites': 'Job Sites',
      'incident.singular': 'Recordable Injury or Near Miss',
      'worksite.pick': 'Choose a job site',
    }
    for (const [key, expected] of Object.entries(shown)) expect(t.label(key), key).toBe(expected)
  })

  it('names the roles', () => {
    expect(v.roles.map((r) => t.roleLabel(r.id))).toEqual(['Safety Director', 'Project Manager', 'Superintendent', 'Foreman', 'Craft Worker', 'Subcontractor'])
  })

  it('handles plural, count and casing', () => {
    expect(t.term('worker')).toBe('craft worker')
    expect(t.term('worker', { count: 3, casing: 'title' })).toBe('Craft Workers')
    expect(t.term('shift_briefing', { plural: true, casing: 'title' })).toBe('Toolbox Talks')
    for (const concept of REQUIRED_CONCEPTS) expect(t.term(concept)).toBeTruthy()
  })

  it('falls back to the default locale where Spanish has no entry', () => {
    const es = createTerminology({ vertical: v, tenant, platformLabels: labels, locale: 'es' })
    expect(es.term('worksite')).toBe('obra')
    expect(es.term('supervisor')).toBe('capataz')
    expect(es.label('nav.incidents')).toBe('Lesiones registrables y casi accidentes')
  })

  it('lets a company rename a term without touching the configuration', () => {
    const renamed = parseTenant({ ...tenant, terminology_overrides: { en: { worksite: { singular: 'lift site', plural: 'lift sites' } } } }, 'tenant', verticals)
    const r = createTerminology({ vertical: v, tenant: renamed, platformLabels: labels })
    expect(r.label('nav.worksites')).toBe('Lift Sites')
    expect(t.label('nav.worksites')).toBe('Job Sites')
  })

  it('throws on an unknown label, term or missing variable instead of showing a blank', () => {
    expect(() => t.label('nav.nothing')).toThrow(/no label "nav\.nothing"/)
    expect(() => t.term('jib_crane')).toThrow(/unknown term "jib_crane"/)
    expect(() => t.label('incident.count')).toThrow(/needs variable "count"/)
  })
})

describe('incidents and prompts read the configuration, not code', () => {
  const v = parseVertical(shippedRaw(), 'construction.json')
  const fixture = parseVertical(fixtureRaw(), 'c')

  it('notifies by severity as the configuration says', () => {
    const roles = (f: Parameters<typeof notificationsFor>[1]) => notificationsFor(v, f).map((n) => n.role)
    expect(roles({ severity: 'near_miss' })).toEqual(['foreman', 'safety_director'])
    expect(roles({ severity: 'first_aid' })).toEqual(['foreman', 'superintendent'])
    expect(roles({ severity: 'serious_injury_or_fatality' })).toEqual(['safety_director', 'superintendent', 'project_manager'])
  })

  it('applies category rules for a configuration that has them', () => {
    expect(notificationsFor(fixture, { severity: 'first_aid', category: 'fall' })).toEqual([{ role: 'foreman', channels: ['in_app'] }])
    expect(notificationsFor(fixture, { severity: 'first_aid', category: 'struck_by' })).toEqual([])
  })

  it('requires what the configuration requires at intake', () => {
    expect(missingIntakeFields(v, { title: 'Fall' })).toEqual(['occurred_at', 'category', 'severity', 'job_site', 'description'])
    expect(missingIntakeFields(fixture, { title: 'Fall' })).toEqual(['category', 'jobsite'])
  })

  it('builds the prompt preamble from the file and catches forbidden terms', () => {
    const preamble = buildPromptPreamble(v)
    expect(preamble).toMatch(/Occupational Safety and Health Administration/)
    expect(findForbiddenTerms(v, 'This lift plan is OSHA-approved and guaranteed compliant.')).toEqual(['OSHA-approved', 'guaranteed compliant'])
    expect(findForbiddenTerms(v, 'No deficiency found in the records.')).toEqual([])
  })
})
