import { createHash } from 'node:crypto'
import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { type Advisor, AdvisorError, type AdvisorRequest, type AiTask } from '../ai/advisor.ts'
import { clearanceProblems } from '../ai/guard.ts'
import type { Db } from './client.ts'
import { asTenant, insert, reading } from './held.ts'

/**
 * The AI record (migration 0013): every question put to the AI, what it was
 * shown, what it said, what the rules did with it, and what a person then did
 * with it. Written once; nothing here is ever changed.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
const owner = (scope: Scope) => ({ tenant_id: scope.tenant.tenant_id, vertical_id: scope.vertical.identity.vertical_id })
const at = (column: string) => `to_json(${column}) #>> '{}' as ${column.split('.').pop()}`

export type AiOutcome = 'shown' | 'withheld' | 'failed'
export const AI_OUTCOME_TITLES: Readonly<Record<AiOutcome, string>> = { shown: 'Shown', withheld: 'Withheld by the rules', failed: 'No answer' }

export interface AiDecision {
  item: number
  decision: 'accepted' | 'dismissed'
  reason: string
  decided_by: string
  decided_at: string
}

export interface AiRecord<T = unknown> {
  id: string
  task: AiTask
  subject: string
  /** What it was shown: the instruction, the records, and the SHA-256 of any image. Its hash is over canonicalJson(input). */
  input: { advisor: string; instruction: string; facts: unknown; images: { sha256: string; photo_id?: string }[] }
  input_sha256: string
  model: string | null
  output: T | null
  outcome: AiOutcome
  problems: string[]
  requested_by: string
  requested_at: string
  decisions: AiDecision[]
}

/**
 * JSON with every object's keys in order, so the hash of what the AI saw can
 * be checked again from the stored record, whatever order the database keeps
 * the keys in.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

export interface Reviewed<T> {
  /** What is kept and shown: the answer, less anything the rules dropped. */
  output: T
  /** Why the whole answer is withheld; empty when it may be shown. */
  problems: string[]
}

/**
 * Asks the advisor, checks the answer, and records all of it. `review` holds
 * the rules for this task: it drops what may not be shown, or withholds the
 * whole answer. `texts` is every sentence of the answer, each checked for
 * words that clear or approve. A failure is recorded too.
 */
export async function adviseAndRecord<T, S = T>(
  db: Db,
  scope: Scope,
  advisor: Advisor,
  request: AdvisorRequest<T> & { subject: string; requested_by: string; now?: Date; outside?: <R>(work: () => Promise<R>) => Promise<R> },
  review: (output: T) => Reviewed<S>,
  texts: (output: S) => string[],
): Promise<AiRecord<S>> {
  const input = {
    advisor: advisor.name,
    instruction: request.instruction,
    facts: request.facts,
    images: (request.images ?? []).map((i) => ({ sha256: i.sha256, ...(i.photo_id ? { photo_id: i.photo_id } : {}) })),
  }
  let model: string | null = null
  let output: S | null = null
  let problems: string[]
  try {
    const reply = await (request.outside ?? ((work) => work()))(() => advisor.ask(request))
    model = reply.model
    const reviewed = review(reply.output)
    output = reviewed.output
    problems = [...reviewed.problems, ...clearanceProblems(texts(reviewed.output))]
  } catch (e) {
    if (!(e instanceof AdvisorError)) throw e
    problems = [e.message]
  }
  const outcome: AiOutcome = output === null ? 'failed' : problems.length ? 'withheld' : 'shown'
  const json = JSON.stringify(input)
  const id = await asTenant(db, { tenant_id: scope.tenant.tenant_id }, () =>
    insert(db, 'ai_output', {
      ...owner(scope),
      task: request.task,
      subject: request.subject.trim() || request.task,
      input: json,
      input_sha256: createHash('sha256').update(canonicalJson(input)).digest('hex'),
      model: model ?? undefined,
      output: output === null ? undefined : JSON.stringify(output),
      outcome,
      problems: JSON.stringify(problems),
      requested_by: request.requested_by,
      requested_at: request.now?.toISOString(),
    }).then(async (id) => {
      for (const [i, image] of (request.images ?? []).entries()) {
        const bytes = Buffer.from(image.data, 'base64')
        await insert(db, 'ai_image', { ...owner(scope), ai_output_id: id, position: i + 1, content_type: image.media_type, byte_size: bytes.length, sha256: image.sha256, content: bytes })
      }
      return id
    }),
  )
  return (await loadAi<S>(db, scope, { id }))[0]!
}

/** An image the AI was shown, kept with its record. */
export async function loadAiImage(db: Db, scope: Scope, aiOutputId: string, position: number): Promise<{ content_type: string; content: Uint8Array } | null> {
  const [row] = await reading(db, { tenant_id: scope.tenant.tenant_id }, () =>
    db.query<{ content_type: string; content: Uint8Array }>('select content_type, content from ai_image where tenant_id = $1 and ai_output_id::text = $2 and position = $3', [scope.tenant.tenant_id, aiOutputId, position]),
  )
  return row ?? null
}

export async function loadAi<T = unknown>(db: Db, scope: Scope, o: { id?: string; task?: AiTask; limit?: number } = {}): Promise<AiRecord<T>[]> {
  const tenantId = scope.tenant.tenant_id
  return reading(db, { tenant_id: tenantId }, async () => {
    const rows = await db.query<Omit<AiRecord<T>, 'decisions'>>(
      `select id::text as id, task, subject, input, input_sha256, model, output, outcome, problems, requested_by, ${at('requested_at')}
       from ai_output where tenant_id = $1 and ($2::text is null or id::text = $2) and ($3::text is null or task = $3)
       order by requested_at desc, recorded_at desc, id limit $4`,
      [tenantId, o.id ?? null, o.task ?? null, o.limit ?? 200],
    )
    if (!rows.length) return []
    const decisions = await db.query<AiDecision & { ai_output_id: string }>(
      `select ai_output_id::text as ai_output_id, item, decision, reason, decided_by, ${at('decided_at')}
       from ai_decision where tenant_id = $1 and ai_output_id::text = any($2::text[]) order by decided_at, recorded_at, id`,
      [tenantId, rows.map((r) => r.id)],
    )
    return rows.map((r) => ({ ...r, decisions: decisions.filter((d) => d.ai_output_id === r.id).map(({ ai_output_id: _, ...d }) => d) }))
  })
}

/**
 * A person's decision on an AI answer, or on one item of it. Accepting
 * records that the person will act on it; the change itself is made on its
 * own screen, where the rules check it again.
 */
export async function decideAi(
  db: Db,
  scope: Scope,
  d: { ai_output_id: string; item: number; items: number; decision: string; reason: string; decided_by: string; now?: Date },
): Promise<void> {
  const [record] = await loadAi(db, scope, { id: d.ai_output_id })
  const problems: string[] = []
  if (!record) problems.push('there is no such AI record')
  else {
    if (record.outcome !== 'shown') problems.push('only an answer that was shown is accepted or dismissed')
    if (!Number.isInteger(d.item) || d.item < 0 || d.item >= Math.max(1, d.items)) problems.push('that item is not in the answer')
    if (record.decisions.some((x) => x.item === d.item)) problems.push('that item was already decided, and a decision is not changed')
  }
  if (d.decision !== 'accepted' && d.decision !== 'dismissed') problems.push('a decision is accepted or dismissed')
  if (!d.reason?.trim()) problems.push('a decision gives its reason')
  if (problems.length) throw new Error(`${problems.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join('; ')}. Nothing was recorded.`)
  await asTenant(db, { tenant_id: scope.tenant.tenant_id }, () =>
    insert(db, 'ai_decision', {
      ...owner(scope),
      ai_output_id: d.ai_output_id,
      item: d.item,
      decision: d.decision,
      reason: d.reason.trim(),
      decided_by: d.decided_by,
      decided_at: d.now?.toISOString(),
    }),
  )
}
