import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { describeSources } from '../config/textchecks.ts'
import type { Terminology } from '../i18n/terminology.ts'
import { promptBlocks } from './context.ts'
import { type ContextPlaceholder, type PromptTemplate, SYSTEM_FRAME, USER_FRAME, sharedTemplate, templateProblems } from './templates.ts'

/** The customer's own procedure the generation is grounded in. Always required. */
export interface SourceSop {
  /** Document number, revision or URL: how the customer identifies it. */
  reference: string
  title: string
  text: string
}

export interface PromptScope {
  vertical: VerticalConfig
  tenant: TenantConfig
  terminology: Terminology
}

export interface RenderedPrompt {
  template_id: string
  output: 'content' | 'answer'
  /** The shape the draft must have, where the template asks for one. */
  structure?: PromptTemplate['structure']
  system: string
  user: string
}

export class PromptError extends Error {}

/** A shared template, or one the active vertical defines for itself. */
export function resolveTemplate(vertical: VerticalConfig, templateId: string): PromptTemplate {
  const shared = sharedTemplate(templateId)
  if (shared) return shared
  const own = vertical.prompt_context.vertical_prompts.find((p) => p.id === templateId)
  if (own) return own
  throw new PromptError(`No prompt template "${templateId}" for vertical "${vertical.identity.vertical_id}".`)
}

export function templateIdsFor(vertical: VerticalConfig, shared: readonly PromptTemplate[]): string[] {
  return [...shared.map((t) => t.id), ...vertical.prompt_context.vertical_prompts.map((p) => p.id)]
}

function contextValues(scope: PromptScope, templateId: string, sop: SourceSop): Record<ContextPlaceholder, string> {
  const { vertical, tenant, terminology: t } = scope
  const blocks = promptBlocks(vertical)
  const examples = vertical.prompt_context.task_examples[templateId]
  /** The term with the article it needs, "a" or "an"; with a capital when it starts a sentence. */
  const a = (key: string, startsSentence = false) => t.term(key, { article: true, ...(startsSentence ? { casing: 'sentence' as const } : {}) })
  return {
    product_name: tenant.product_name,
    tenant_name: tenant.display_name,
    tenant_term: t.term('tenant'),
    industry_name: vertical.identity.industry_name,
    industry_context_summary: vertical.prompt_context.industry_context_summary,
    regulatory_framework: vertical.identity.regulatory_framework,
    primary_regulator: vertical.identity.primary_regulator,
    regulatory_sources: describeSources(vertical.identity.regulatory_sources),
    rulebook_name: tenant.rulebook_name ?? t.term('rulebook'),
    worker: t.term('worker'),
    workers: t.term('worker', { plural: true }),
    supervisor: t.term('supervisor'),
    supervisors: t.term('supervisor', { plural: true }),
    worksite: t.term('worksite'),
    worksites: t.term('worksite', { plural: true }),
    incident: t.term('incident'),
    an_incident: t.term('incident', { article: true }),
    a_worker: a('worker'),
    a_worker_sentence: a('worker', true),
    a_supervisor: a('supervisor'),
    a_supervisor_sentence: a('supervisor', true),
    a_worksite: a('worksite'),
    a_worksite_sentence: a('worksite', true),
    a_tenant_term: a('tenant'),
    a_tenant_term_sentence: a('tenant', true),
    a_certification: a('certification'),
    a_certification_sentence: a('certification', true),
    incidents: t.term('incident', { plural: true }),
    equipment: t.term('equipment'),
    shift_briefing: t.term('shift_briefing'),
    certification: t.term('certification'),
    ...blocks,
    task_examples: examples ? examples.map((e) => `- ${e}`).join('\n') : '(none configured for this task)',
    sop_reference: sop.reference.trim(),
    sop_title: sop.title.trim(),
    source_sop: sop.text.trim(),
  }
}

/**
 * Fills a template for one tenant. Throws, rather than rendering a prompt
 * with a hole in it, when the source document or an input is missing.
 * Substitution is a single pass, so braces inside the source document or an
 * input are never treated as placeholders.
 */
export function renderPrompt(
  scope: PromptScope,
  request: { templateId: string; inputs?: Record<string, string>; sourceSop: SourceSop | undefined },
): RenderedPrompt {
  const template = resolveTemplate(scope.vertical, request.templateId)
  const problems = templateProblems(template)
  if (problems.length) throw new PromptError(`Template "${template.id}" ${problems.join('; ')}.`)

  const sop = request.sourceSop
  if (!sop || !sop.text?.trim() || !sop.reference?.trim() || !sop.title?.trim()) {
    throw new PromptError(
      `Template "${template.id}" was called without the customer's source document. A reference, a title and the text are all required; nothing is generated without them.`,
    )
  }
  const inputs = request.inputs ?? {}
  const missing = template.inputs.filter((name) => !inputs[name]?.trim())
  if (missing.length) throw new PromptError(`Template "${template.id}" is missing input(s): ${missing.join(', ')}.`)

  const values: Record<string, string> = contextValues(scope, template.id, sop)
  const fill = (text: string) =>
    text.replace(/\{\{\s*([a-z_]+(?:\.[a-z0-9_]+)?)\s*\}\}/g, (_, name: string) =>
      name.startsWith('input.') ? inputs[name.slice(6)]!.trim() : values[name]!,
    )
  return {
    template_id: template.id,
    output: template.output,
    ...(template.structure ? { structure: template.structure } : {}),
    system: fill(SYSTEM_FRAME + template.task),
    user: fill(USER_FRAME + template.user),
  }
}
