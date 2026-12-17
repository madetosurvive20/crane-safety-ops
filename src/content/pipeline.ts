import { randomUUID } from 'node:crypto'
import { type PromptScope, type SourceSop, renderPrompt } from '../prompt/render.ts'
import { type ValidationIssue, correctiveInstruction, validateContent } from './validate.ts'

/** One call to a model. The second attempt carries the failed draft and the correction. */
export interface GenerationRequest {
  template_id: string
  attempt: 1 | 2
  system: string
  user: string
  correction?: { previous_output: string; instruction: string }
}
export type Generator = (request: GenerationRequest) => Promise<string>

export type ContentStatus = 'draft' | 'approved' | 'rejected'

export interface ContentRecord {
  id: string
  tenant_id: string
  vertical_id: string
  template_id: string
  /** Always "draft" when first saved. Only an administrator's decision changes it. */
  status: ContentStatus
  /** Set when the content failed its checks twice. It is still a draft. */
  review: 'none' | 'needs_human_review'
  body: string
  source_sop_reference: string
  source_sop_title: string
  validation: {
    passed: boolean
    /** One entry per generation, in order: what each attempt failed on. */
    attempts: { attempt: 1 | 2; issues: ValidationIssue[] }[]
  }
  requested_by: string
  created_at: string
  decided_by?: string
  decided_at?: string
  decision_note?: string
}

export interface ContentStore {
  /** Inserts a new record. Refuses anything that is not a draft. */
  insert(record: ContentRecord): Promise<void>
  get(id: string): Promise<ContentRecord | undefined>
  /** Records an administrator's decision on an existing record. */
  decide(record: ContentRecord): Promise<void>
  /** What everyone other than administrators may see: approved content only. */
  published(tenantId: string): Promise<ContentRecord[]>
}

export class ContentRuleError extends Error {}

export function createMemoryStore(): ContentStore & { all(): ContentRecord[] } {
  const rows = new Map<string, ContentRecord>()
  return {
    async insert(record) {
      if (record.status !== 'draft') throw new ContentRuleError('Generated content can only be saved as a draft.')
      if (rows.has(record.id)) throw new ContentRuleError(`Content ${record.id} already exists.`)
      rows.set(record.id, structuredClone(record))
    },
    async get(id) {
      const row = rows.get(id)
      return row && structuredClone(row)
    },
    async decide(record) {
      const current = rows.get(record.id)
      if (!current) throw new ContentRuleError(`Content ${record.id} does not exist.`)
      if (current.status !== 'draft') throw new ContentRuleError(`Content ${record.id} has already been ${current.status}.`)
      if (record.body !== current.body) throw new ContentRuleError('A decision cannot change the content.')
      rows.set(record.id, structuredClone(record))
    },
    async published(tenantId) {
      return [...rows.values()].filter((r) => r.tenant_id === tenantId && r.status === 'approved').map((r) => structuredClone(r))
    },
    all: () => [...rows.values()].map((r) => structuredClone(r)),
  }
}

/**
 * The only way generated content reaches storage.
 *
 *   render (source document required) → generate → validate (terms, citations, and the module's shape where one is asked for)
 *     → pass: save as draft
 *     → fail: generate once more with a corrective instruction → validate
 *         → pass: save as draft
 *         → fail: save as draft flagged needs_human_review
 *
 * Nothing is saved before validation has run, and nothing is saved in any
 * status other than draft. If the model call itself fails, nothing is saved.
 */
export async function generateContent(
  scope: PromptScope,
  request: { templateId: string; inputs?: Record<string, string>; sourceSop: SourceSop | undefined; requestedBy: string },
  deps: { generate: Generator; store: ContentStore; now?: () => Date; newId?: () => string },
): Promise<ContentRecord> {
  const prompt = renderPrompt(scope, request)
  const sop = request.sourceSop!
  const attempts: ContentRecord['validation']['attempts'] = []

  let body = await deps.generate({ template_id: prompt.template_id, attempt: 1, system: prompt.system, user: prompt.user })
  const expected = { structure: prompt.structure }
  let result = validateContent(scope.vertical, body, expected)
  attempts.push({ attempt: 1, issues: result.issues })

  if (!result.passed) {
    body = await deps.generate({
      template_id: prompt.template_id,
      attempt: 2,
      system: prompt.system,
      user: prompt.user,
      correction: { previous_output: body, instruction: correctiveInstruction(scope.vertical, result.issues) },
    })
    result = validateContent(scope.vertical, body, expected)
    attempts.push({ attempt: 2, issues: result.issues })
  }

  const record: ContentRecord = {
    id: (deps.newId ?? randomUUID)(),
    tenant_id: scope.tenant.tenant_id,
    vertical_id: scope.vertical.identity.vertical_id,
    template_id: prompt.template_id,
    status: 'draft',
    review: result.passed ? 'none' : 'needs_human_review',
    body,
    source_sop_reference: sop.reference.trim(),
    source_sop_title: sop.title.trim(),
    validation: { passed: result.passed, attempts },
    requested_by: request.requestedBy,
    created_at: (deps.now ?? (() => new Date()))().toISOString(),
  }
  await deps.store.insert(record)
  return record
}

export interface Actor {
  user_id: string
  role_id: string
}

function requireAdministrator(scope: Pick<PromptScope, 'vertical'>, actor: Actor): void {
  const role = scope.vertical.roles.find((r) => r.id === actor.role_id)
  if (!role?.is_administrator) {
    throw new ContentRuleError('Only an administrator can approve or reject generated content.')
  }
}

async function draftFor(scope: Pick<PromptScope, 'tenant' | 'vertical'>, store: ContentStore, id: string): Promise<ContentRecord> {
  const record = await store.get(id)
  if (!record || record.tenant_id !== scope.tenant.tenant_id || record.vertical_id !== scope.vertical.identity.vertical_id) throw new ContentRuleError(`Content ${id} does not exist.`)
  if (record.status !== 'draft') throw new ContentRuleError(`Content ${id} has already been ${record.status}.`)
  return record
}

/**
 * An administrator approves a draft. Content that failed its checks twice can
 * still be approved, but only with a written reason, which is kept on the
 * record alongside the checks it failed.
 */
export async function approveContent(
  scope: Pick<PromptScope, 'vertical' | 'tenant'>,
  store: ContentStore,
  id: string,
  actor: Actor,
  options: { overrideReason?: string; now?: () => Date } = {},
): Promise<ContentRecord> {
  requireAdministrator(scope, actor)
  const record = await draftFor(scope, store, id)
  const reason = options.overrideReason?.trim()
  if (record.review === 'needs_human_review' && !reason) {
    throw new ContentRuleError('This content failed its checks and is flagged for human review. Approving it needs a written reason.')
  }
  const decided: ContentRecord = {
    ...record,
    status: 'approved',
    decided_by: actor.user_id,
    decided_at: (options.now ?? (() => new Date()))().toISOString(),
    ...(reason ? { decision_note: reason } : {}),
  }
  await store.decide(decided)
  return decided
}

export async function rejectContent(
  scope: Pick<PromptScope, 'vertical' | 'tenant'>,
  store: ContentStore,
  id: string,
  actor: Actor,
  options: { reason: string; now?: () => Date },
): Promise<ContentRecord> {
  requireAdministrator(scope, actor)
  const record = await draftFor(scope, store, id)
  if (!options.reason?.trim()) throw new ContentRuleError('Rejecting content needs a reason.')
  const decided: ContentRecord = {
    ...record,
    status: 'rejected',
    decided_by: actor.user_id,
    decided_at: (options.now ?? (() => new Date()))().toISOString(),
    decision_note: options.reason.trim(),
  }
  await store.decide(decided)
  return decided
}
