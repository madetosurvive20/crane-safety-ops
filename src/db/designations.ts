import { createHash } from 'node:crypto'
import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import {
  type DesignationDraft,
  type DesignationRecord,
  type EndDraft,
  type EvidenceDraft,
  type EvidenceOnFile,
  designationProblems,
  endProblems,
  evidenceProblems,
  evidenceType,
} from '../certification/designations.ts'
import { dateIn } from '../export/dates.ts'
import type { Db } from './client.ts'
import { DESIGNATION_FROM, asTenant, endDesignation, insert, loadDesignations, reading } from './held.ts'

/**
 * Designations as the screen writes them (migration 0015): the rules in
 * src/certification/designations.ts first, then one sealed row. Anything
 * wrong writes nothing.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
const owner = (scope: Scope) => ({ tenant_id: scope.tenant.tenant_id, vertical_id: scope.vertical.identity.vertical_id })
const at = (column: string, as: string) => `to_json(${column}) #>> '{}' as ${as}`
const refuse = (problems: string[]): never => {
  throw new Error(`${problems.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join('; ')}. Nothing was recorded.`)
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const tidy = (s: string) => s.trim().replace(/\s+/g, ' ')

/** The company's active accounts, by name: a designation of an account holder is tied to the account. */
export async function activeAccounts(db: Db, tenantId: string): Promise<{ id: string; display_name: string; role: string }[]> {
  return reading(db, { tenant_id: tenantId }, () =>
    db.query<{ id: string; display_name: string; role: string }>('select id::text as id, display_name, role from app_account where tenant_id = $1 and active order by display_name, id', [tenantId]),
  )
}

export interface DesignationEntry extends DesignationDraft {
  /** The account of the person, where they have one; their name is then the account's. */
  user_id?: string | null
  recorded_by: string
  /** The account of the manager recording it, so that a manager is not the only one to vouch for themselves. */
  recorder_id?: string
  /** Papers the designation rests on, kept with it in the same transaction. */
  evidence?: EvidenceDraft[]
  /** What the papers are, in a few words. */
  evidence_caption?: string
  /** The app's clock, for when it is written down. */
  now?: Date
}

/** Writes papers beside a designation, inside the transaction that writes it. Checked first by `evidenceProblems`. */
async function insertEvidence(db: Db, scope: Scope, designationId: string, files: EvidenceDraft[], caption: string | undefined, recordedBy: string): Promise<string[]> {
  const ids: string[] = []
  const [{ last }] = (await db.query<{ last: number }>('select coalesce(max(position), 0)::int as last from designation_evidence where tenant_id = $1 and designation_id = $2', [
    scope.tenant.tenant_id,
    designationId,
  ])) as [{ last: number }]
  for (const [i, f] of files.entries()) {
    ids.push(
      await insert(db, 'designation_evidence', {
        ...owner(scope),
        designation_id: designationId,
        position: last + i + 1,
        content_type: evidenceType(f.bytes)!,
        byte_size: f.bytes.length,
        sha256: createHash('sha256').update(f.bytes).digest('hex'),
        content: Buffer.from(f.bytes),
        file_name: f.name?.trim() || undefined,
        caption: caption?.trim() ? tidy(caption) : undefined,
        recorded_by: recordedBy,
      }),
    )
  }
  return ids
}

/** Adds papers to a designation already on record, ended or not: what it rested on can be filed later, and says when it was. */
export async function addDesignationEvidence(db: Db, scope: Scope, e: { designation_id: string; files: EvidenceDraft[]; caption?: string; recorded_by: string }): Promise<string[]> {
  const found = UUID.test(e.designation_id) ? (await loadDesignations(db, scope.tenant.tenant_id)).find((d) => d.id === e.designation_id) : undefined
  if (!found) refuse(['there is no such designation'])
  const problems = e.files.length ? evidenceProblems(e.files) : ['a file is chosen to keep']
  if (problems.length) refuse(problems)
  try {
    return await asTenant(db, scope.tenant, () => insertEvidence(db, scope, found!.id, e.files, e.caption, e.recorded_by))
  } catch (err) {
    // Two people filing papers for one designation at once: the second is asked to send them again.
    if (/designation_evidence_designation_id_position_key|duplicate key/.test((err as Error).message)) refuse(['someone filed papers for this designation a moment ago; send yours again'])
    throw err
  }
}

/** One paper with its bytes, for showing it to managers and inspectors. */
export async function loadEvidence(db: Db, tenantId: string, id: string): Promise<(EvidenceOnFile & { content: Uint8Array }) | null> {
  if (!UUID.test(id)) return null
  const [row] = await reading(db, { tenant_id: tenantId }, () =>
    db.query<EvidenceOnFile & { content: Uint8Array }>(
      `select id::text as id, designation_id::text as designation_id, content_type, byte_size, sha256, file_name, caption, recorded_by, ${at('recorded_at', 'recorded_at')}, content
       from designation_evidence where tenant_id = $1 and id = $2`,
      [tenantId, id],
    ),
  )
  return row ?? null
}

/** Every account of the company, closed ones too: a closed account's name stays its own. */
async function allAccounts(db: Db, tenantId: string) {
  return reading(db, { tenant_id: tenantId }, () =>
    db.query<{ id: string; display_name: string; role: string; active: boolean }>('select id::text as id, display_name, role, active from app_account where tenant_id = $1 order by display_name, id', [tenantId]),
  )
}

/**
 * Record a designation. A name typed that is an account holder's name is tied
 * to that account; a closed account's name is refused, as it is someone who
 * can no longer act. A manager does not designate themselves while the
 * company has another manager who can: the other manager does it, so that
 * two people stand behind it. The only manager may, and the record shows it
 * was of themselves.
 */
export async function recordDesignation(db: Db, scope: Scope, d: DesignationEntry): Promise<string> {
  const tenantId = scope.tenant.tenant_id
  const everyone = await allAccounts(db, tenantId)
  const accounts = everyone.filter((a) => a.active)
  let personName = tidy(d.person_name)
  let userId: string | null = null
  if (d.user_id) {
    const account = UUID.test(d.user_id) ? accounts.find((a) => a.id === d.user_id) : undefined
    if (!account) refuse(['the account chosen is not an active account of this company'])
    personName = account!.display_name
    userId = account!.id
  } else if (personName) {
    const match = accounts.filter((a) => a.display_name.toLowerCase() === personName.toLowerCase())
    if (match.length === 1) {
      personName = match[0]!.display_name
      userId = match[0]!.id
    }
    const closed = everyone.find((a) => !a.active && a.display_name.toLowerCase() === personName.toLowerCase())
    if (!userId && closed) refuse([`${closed.display_name} is the name of a closed account: a person whose account is closed cannot act in the app, and the name is theirs alone`])
  }
  if (d.recorder_id) {
    const recorder = everyone.find((a) => a.id === d.recorder_id)
    const self = userId ? userId === d.recorder_id : !!recorder && recorder.display_name.toLowerCase() === personName.toLowerCase()
    const others = accounts.filter((a) => a.role === 'manager' && a.id !== d.recorder_id).map((a) => a.display_name)
    if (self && others.length) refuse([`a manager does not designate themselves while another manager can: ask ${others.join(' or ')} to record it, so that two people stand behind it`])
  }
  const draft = { kind: d.kind, person_name: personName, title: d.title, designated_on: d.designated_on.trim(), basis: d.basis }
  const problems = [...designationProblems(scope.vertical, await loadDesignations(db, tenantId), draft), ...evidenceProblems(d.evidence ?? [])]
  if (problems.length) refuse(problems)
  return asTenant(db, scope.tenant, async () => {
    const id = await insert(db, 'designation', {
      ...owner(scope),
      kind: d.kind,
      user_id: userId ?? undefined,
      person_name: personName,
      title: d.title?.trim() ? tidy(d.title) : undefined,
      designated_on: draft.designated_on,
      note: d.basis.trim(),
      recorded_by: d.recorded_by,
      recorded_at: d.now?.toISOString(),
    })
    await insertEvidence(db, scope, id, d.evidence ?? [], d.evidence_caption, d.recorded_by)
    return id
  })
}

/** Record the end of a designation: from today or a later day, with the reason. */
export async function recordDesignationEnd(db: Db, scope: Scope, e: EndDraft & { designation_id: string; recorded_by: string; now?: Date }): Promise<string> {
  const found = UUID.test(e.designation_id) ? (await loadDesignations(db, scope.tenant.tenant_id)).find((d) => d.id === e.designation_id) : undefined
  if (!found) refuse(['there is no such designation'])
  const today = dateIn(scope.tenant.time_zone ?? 'UTC', e.now ?? new Date())
  const problems = endProblems(found!, { ended_on: e.ended_on.trim(), reason: e.reason }, today)
  if (problems.length) refuse(problems)
  try {
    return await endDesignation(db, scope, { designation_id: found!.id, ended_on: e.ended_on.trim(), reason: e.reason.trim(), recorded_by: e.recorded_by })
  } catch (err) {
    // Two people ending the same designation at once: the second finds it ended.
    if (/designation_end_designation_id_key|duplicate key/.test((err as Error).message)) refuse(['this designation was ended a moment ago by someone else'])
    throw err
  }
}

/** Every designation of the company, with its basis, who recorded it and its end: oldest first. */
export async function loadDesignationRecords(db: Db, tenantId: string): Promise<DesignationRecord[]> {
  type Row = Omit<DesignationRecord, 'end'> & { end_reason: string | null; end_recorded_at: string | null; end_recorded_by: string | null }
  const rows = await reading(db, { tenant_id: tenantId }, () =>
    db.query<Row>(
      `select d.id::text as id, d.tenant_id, d.vertical_id, d.kind, d.user_id, d.person_name, d.title, d.designated_on::text as designated_on,
              d.note, d.recorded_by, ${at('d.recorded_at', 'recorded_at')},
              e.ended_on::text as ended_on, e.reason as end_reason, e.recorded_by as end_recorded_by, ${at('e.recorded_at', 'end_recorded_at')}
       from ${DESIGNATION_FROM} where d.tenant_id = $1 order by d.designated_on, d.recorded_at, d.id`,
      [tenantId],
    ),
  )
  const papers = await reading(db, { tenant_id: tenantId }, () =>
    db.query<EvidenceOnFile>(
      `select id::text as id, designation_id::text as designation_id, content_type, byte_size, sha256, file_name, caption, recorded_by, ${at('recorded_at', 'recorded_at')}
       from designation_evidence where tenant_id = $1 order by designation_id, position`,
      [tenantId],
    ),
  )
  return rows.map(({ end_reason, end_recorded_at, end_recorded_by, ...d }) => ({
    ...d,
    end: d.ended_on ? { ended_on: d.ended_on, reason: end_reason!, recorded_at: end_recorded_at!, recorded_by: end_recorded_by! } : null,
    evidence: papers.filter((e) => e.designation_id === d.id),
  }))
}
