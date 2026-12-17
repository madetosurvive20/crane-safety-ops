import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { type DesignationDraft, type DesignationRecord, type EndDraft, designationProblems, endProblems } from '../certification/designations.ts'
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
}

/** Record a designation. A name typed that is an account holder's name is tied to that account. */
export async function recordDesignation(db: Db, scope: Scope, d: DesignationEntry): Promise<string> {
  const tenantId = scope.tenant.tenant_id
  const accounts = await activeAccounts(db, tenantId)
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
  }
  const draft = { kind: d.kind, person_name: personName, title: d.title, designated_on: d.designated_on.trim(), basis: d.basis }
  const problems = designationProblems(scope.vertical, await loadDesignations(db, tenantId), draft)
  if (problems.length) refuse(problems)
  return asTenant(db, scope.tenant, () =>
    insert(db, 'designation', {
      ...owner(scope),
      kind: d.kind,
      user_id: userId ?? undefined,
      person_name: personName,
      title: d.title?.trim() ? tidy(d.title) : undefined,
      designated_on: draft.designated_on,
      note: d.basis.trim(),
      recorded_by: d.recorded_by,
    }),
  )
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
  return rows.map(({ end_reason, end_recorded_at, end_recorded_by, ...d }) => ({
    ...d,
    end: d.ended_on ? { ended_on: d.ended_on, reason: end_reason!, recorded_at: end_recorded_at!, recorded_by: end_recorded_by! } : null,
  }))
}
