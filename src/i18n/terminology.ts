import { ConfigError, type ConfigIssue } from '../config/errors.ts'
import type { TenantConfig, TermForms, VerticalConfig } from '../config/schema.ts'

/**
 * The terminology layer.
 *
 * Screens never write a domain word. They ask for a label by key, and the
 * label's template names generic concepts; this layer fills in what the
 * active vertical (and the tenant, if it overrides) calls them.
 *
 * Template syntax:
 *   {@incident}                the term, singular, as written in the file
 *   {@incident.plural|title}   plural, Title Case
 *   {@incident.count|lower}    singular or plural by the "count" variable
 *   {name}                     a variable passed by the caller
 * Casings: as_is (default), lower, upper, sentence, title.
 */

export type Casing = 'as_is' | 'lower' | 'upper' | 'sentence' | 'title'
export type Vars = Record<string, string | number>
/** locale → label key → template. The platform's own labels, shared by all verticals. */
export type LabelCatalog = Record<string, Record<string, string>>

const CASINGS: readonly string[] = ['as_is', 'lower', 'upper', 'sentence', 'title']
const SMALL_WORDS = new Set(['a', 'an', 'and', 'for', 'in', 'of', 'or', 'the', 'to'])
const TOKEN = /\{(@?)([a-z][a-z0-9_]*)(?:\.(singular|plural|count|a))?(?:\|([a-z_]+))?\}/g

function capitalise(word: string): string {
  // A word that already carries a capital (OSHA, eCFR) is left alone.
  return /[A-Z]/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)
}

export function applyCasing(value: string, casing: Casing): string {
  switch (casing) {
    case 'lower':
      return value.toLowerCase()
    case 'upper':
      return value.toUpperCase()
    case 'sentence':
      return capitalise(value)
    case 'title':
      return value
        .split(' ')
        .map((w, i) => (i > 0 && SMALL_WORDS.has(w) ? w : capitalise(w)))
        .join(' ')
    default:
      return value
  }
}

export interface TermOptions {
  plural?: boolean
  /** Chooses singular for exactly 1, plural otherwise. Overrides `plural`. */
  count?: number
  casing?: Casing
  /** The singular with "a" or "an" in front. Overrides `plural` and `count`. */
  article?: boolean
}

export interface Terminology {
  readonly verticalId: string
  readonly locale: string
  term(key: string, options?: TermOptions): string
  label(key: string, vars?: Vars): string
  hasLabel(key: string): boolean
  roleLabel(roleId: string): string
}

/** "a yard", "an incident". The vertical may set the article where the first letter misleads ("an hour"). */
function withArticle(forms: TermForms): string {
  return `${forms.indefinite_article ?? (/^[aeiou]/i.test(forms.singular) ? 'an' : 'a')} ${forms.singular}`
}

export class MissingTermError extends Error {}
export class MissingLabelError extends Error {}

interface Sources {
  vertical: VerticalConfig
  tenant?: TenantConfig
  platformLabels: LabelCatalog
  locale: string
}

function lookupForms(s: Sources, key: string): TermForms | undefined {
  const { default_locale, locales } = s.vertical.terminology
  for (const locale of s.locale === default_locale ? [default_locale] : [s.locale, default_locale]) {
    const override = s.tenant?.terminology_overrides[locale]?.[key]
    if (override) return override
    const loc = locales[locale]
    const found = loc?.concepts[key] ?? loc?.extensions[key]
    if (found) return found
  }
  return undefined
}

function lookupTemplate(s: Sources, key: string): string | undefined {
  const { default_locale, locales } = s.vertical.terminology
  for (const locale of s.locale === default_locale ? [default_locale] : [s.locale, default_locale]) {
    const found = locales[locale]?.labels[key] ?? s.platformLabels[locale]?.[key]
    if (found !== undefined) return found
  }
  return undefined
}

function render(s: Sources, labelKey: string, template: string, vars: Vars): string {
  return template.replace(TOKEN, (_m, at: string, name: string, form: string | undefined, casing: string | undefined) => {
    const c = (casing ?? 'as_is') as Casing
    if (!at) {
      if (!(name in vars)) throw new MissingLabelError(`label "${labelKey}" needs variable "${name}"`)
      return applyCasing(String(vars[name]), c)
    }
    const forms = lookupForms(s, name)
    if (!forms) throw new MissingTermError(`label "${labelKey}" uses unknown term "${name}"`)
    let plural = form === 'plural'
    if (form === 'count') {
      if (typeof vars.count !== 'number') throw new MissingLabelError(`label "${labelKey}" needs a numeric "count"`)
      plural = vars.count !== 1
    }
    if (form === 'a') return applyCasing(withArticle(forms), c)
    return applyCasing(plural ? forms.plural : forms.singular, c)
  })
}

export function createTerminology(input: {
  vertical: VerticalConfig
  tenant?: TenantConfig
  platformLabels: LabelCatalog
  locale?: string
}): Terminology {
  const locale = input.locale ?? input.tenant?.locale ?? input.vertical.terminology.default_locale
  if (!input.vertical.terminology.locales[locale]) {
    throw new MissingTermError(`vertical "${input.vertical.identity.vertical_id}" has no locale "${locale}"`)
  }
  const s: Sources = { vertical: input.vertical, tenant: input.tenant, platformLabels: input.platformLabels, locale }
  const baseVars: Vars = input.tenant
    ? { tenant_name: input.tenant.display_name, product_name: input.tenant.product_name }
    : {}

  const self: Terminology = {
    verticalId: input.vertical.identity.vertical_id,
    locale,
    term(key, options = {}) {
      const forms = lookupForms(s, key)
      if (!forms) throw new MissingTermError(`unknown term "${key}" for vertical "${self.verticalId}"`)
      if (options.article) return applyCasing(withArticle(forms), options.casing ?? 'as_is')
      const plural = options.count !== undefined ? options.count !== 1 : !!options.plural
      return applyCasing(plural ? forms.plural : forms.singular, options.casing ?? 'as_is')
    },
    label(key, vars = {}) {
      const template = lookupTemplate(s, key)
      if (template === undefined) throw new MissingLabelError(`no label "${key}" for vertical "${self.verticalId}"`)
      return render(s, key, template, { ...baseVars, ...vars })
    },
    hasLabel: (key) => lookupTemplate(s, key) !== undefined,
    roleLabel(roleId) {
      const role = input.vertical.roles.find((r) => r.id === roleId)
      if (!role) throw new MissingLabelError(`unknown role "${roleId}" for vertical "${self.verticalId}"`)
      return self.label(role.label_key)
    },
  }
  return self
}

/**
 * Startup check: every label template (the platform's and the vertical's, in
 * every locale) may only name terms the vertical defines and casings that
 * exist, and every role's label must resolve. Returns problems; throws nothing.
 */
export function checkLabels(vertical: VerticalConfig, platformLabels: LabelCatalog, source: string): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  const { default_locale, locales } = vertical.terminology
  const base = locales[default_locale]
  if (!base) return issues // already reported by the schema
  const known = new Set([...Object.keys(base.concepts), ...Object.keys(base.extensions)])

  const scan = (where: string, key: string, template: string) => {
    for (const m of template.matchAll(TOKEN)) {
      const [, at, name, , casing] = m
      if (at && !known.has(name!)) issues.push({ source, path: `${where}.${key}`, message: `uses unknown term "${name}"` })
      if (casing && !CASINGS.includes(casing)) issues.push({ source, path: `${where}.${key}`, message: `uses unknown casing "${casing}"` })
    }
  }
  for (const [locale, table] of Object.entries(platformLabels)) {
    for (const [key, template] of Object.entries(table)) scan(`platform labels (${locale})`, key, template)
  }
  for (const [locale, loc] of Object.entries(locales)) {
    for (const [key, template] of Object.entries(loc.labels)) scan(`terminology.locales.${locale}.labels`, key, template)
  }
  vertical.roles.forEach((role, i) => {
    const found = base.labels[role.label_key] ?? platformLabels[default_locale]?.[role.label_key]
    if (found === undefined) {
      issues.push({ source, path: `roles.${i}.label_key`, message: `label "${role.label_key}" is not defined in locale "${default_locale}"` })
    }
  })
  return issues
}

export function assertLabels(vertical: VerticalConfig, platformLabels: LabelCatalog, source: string): void {
  const issues = checkLabels(vertical, platformLabels, source)
  if (issues.length) throw new ConfigError(issues)
}
