import type { Designation } from '../compliance/records.ts'
import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import type { Assignment } from '../equipment/board.ts'
import {
  type BriefingRecords,
  type BriefingRefusal,
  type BriefingSignIn,
  type LiftBriefing,
  type SignedHow,
  type TopicAnswer,
  briefingProblems,
  clearedAssignments,
  signInCheck,
} from '../equipment/briefings.ts'
import { loadAssignments } from './assignments.ts'
import type { Db } from './client.ts'
import { loadEquipmentFiles } from './equipment.ts'
import { asTenant, insert, loadCertificationFiles, loadDesignations, reading } from './held.ts'
import { loadLiftRecords } from './lifts.ts'

/**
 * Lift briefings and who signed in to them, as the database holds them
 * (migration 0012). A briefing or sign-in with something wrong in it writes
 * nothing. A sign-in the rules refuse (the person is not certified for the
 * role, not assigned to it, not on the roster) writes the refusal, with its
 * reasons, and nothing else.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
const owner = (scope: Scope) => ({ tenant_id: scope.tenant.tenant_id, vertical_id: scope.vertical.identity.vertical_id })
const at = (column: string) => `to_json(${column}) #>> '{}' as ${column.split('.').pop()}`
const sentence = (problems: string[]) => problems.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join('; ')
const refuse = (problems: string[]): never => {
  throw new Error(`${sentence(problems)}. Nothing was recorded.`)
}

/** A sign-in the rules refused. The refusal is on record. */
export class SignInRefused extends Error {
  constructor(readonly reasons: string[]) {
    super(`${sentence(reasons)}. The sign-in was refused, and the refusal is on record.`)
  }
}

export interface BriefingHeld {
  equipment_number: string
  briefing_date: string
  /** The person who led it; a briefing is recorded by the person who led it. */
  led_by: string
  led_by_title?: string
  topics: Record<string, string>
  note?: string
  attestation: string
  recorded_by: string
  /** The day it is recorded, in the company's time zone: a briefing is recorded on the day it is held. */
  today: string
  now?: Date
}

/**
 * What decides who may lead a briefing on `day`: the designations, and the
 * assignments that day of people still cleared for them.
 */
export async function leaderContext(db: Db, scope: Scope, day: string): Promise<{ designations: Designation[]; assignments: Assignment[] }> {
  const tenantId = scope.tenant.tenant_id
  const files = await loadEquipmentFiles(db, tenantId)
  const people = new Map((await loadCertificationFiles(db, tenantId)).map((f) => [f.worker.number, f]))
  const assignments = await loadAssignments(db, tenantId, { from: day, to: day })
  return {
    designations: await loadDesignations(db, tenantId),
    assignments: clearedAssignments(scope.vertical, assignments, new Map(files.map((f) => [f.equipment.number, f.equipment.type])), people),
  }
}

export async function holdBriefing(db: Db, scope: Scope, d: BriefingHeld): Promise<string> {
  const tenantId = scope.tenant.tenant_id
  const [file] = await loadEquipmentFiles(db, tenantId, { equipment_numbers: [d.equipment_number] })
  const plans = scope.vertical.equipment_records?.lift_planning
    ? (await loadLiftRecords(db, scope, { plans_from: d.briefing_date })).plans.filter((p) => p.equipment_number === d.equipment_number && p.lift_date === d.briefing_date)
    : []
  const problems = briefingProblems(scope.vertical, d, {
    today: d.today,
    crane_known: !!file,
    plans,
    ...(await leaderContext(db, scope, d.briefing_date)),
  })
  if (d.recorded_by !== d.led_by) problems.push('a briefing is recorded by the person who led it')
  if (problems.length) refuse(problems)
  return asTenant(db, { tenant_id: tenantId }, () =>
    insert(db, 'lift_briefing', {
      ...owner(scope),
      equipment_id: file!.id,
      briefing_date: d.briefing_date,
      led_by: d.led_by.trim(),
      led_by_title: d.led_by_title?.trim() || undefined,
      topics: JSON.stringify(d.topics),
      plan_ids: JSON.stringify(plans.map((p) => p.id)),
      note: d.note?.trim() || undefined,
      attestation: d.attestation.trim(),
      held_at: d.now?.toISOString(),
      recorded_by: d.recorded_by,
    }),
  )
}

export interface SignInMade {
  briefing_id: string
  /** For a person on the roster, the name on the roster is the one recorded. */
  person_name: string
  worker_number?: string
  employer?: string
  role: string
  signed_how: SignedHow
  statement: string
  recorded_by: string
  /** The day it is made, in the company's time zone. */
  on: string
  now?: Date
}

/** Signs a person in to a briefing, or records why they were refused and throws `SignInRefused`. */
export async function signIn(db: Db, scope: Scope, s: SignInMade): Promise<string> {
  const tenantId = scope.tenant.tenant_id
  const briefing = /^[0-9a-f-]{36}$/i.test(s.briefing_id) ? (await loadBriefingRecords(db, scope, { id: s.briefing_id })).briefings[0] : undefined
  const workerNumber = s.worker_number?.trim() || undefined
  const roster = workerNumber
    ? await reading(db, { tenant_id: tenantId }, () =>
        db.query<{ id: string; display_name: string }>('select id::text as id, display_name from worker where tenant_id = $1 and worker_number = $2', [tenantId, workerNumber]),
      )
    : []
  const person = workerNumber ? (await loadCertificationFiles(db, tenantId, { worker_numbers: [workerNumber] }))[0] : undefined
  const name = roster[0]?.display_name ?? s.person_name?.trim() ?? ''
  const [file] = briefing ? await loadEquipmentFiles(db, tenantId, { equipment_numbers: [briefing.equipment_number] }) : []
  const draft = { ...s, person_name: name, worker_number: workerNumber }
  const check = signInCheck(scope.vertical, briefing, draft, {
    person,
    on_roster: !!roster[0],
    crane_type: file?.equipment.type ?? '',
    assignments: briefing ? await loadAssignments(db, tenantId, { from: briefing.briefing_date, to: briefing.briefing_date }) : [],
  })
  if (check.problems.length) refuse(check.problems)
  if (check.refused.length) {
    await asTenant(db, { tenant_id: tenantId }, () =>
      insert(db, 'lift_briefing_refusal', {
        ...owner(scope),
        briefing_id: briefing!.id,
        person_name: name,
        worker_id: roster[0]?.id,
        role: s.role,
        reasons: JSON.stringify(check.refused),
        refused_at: s.now?.toISOString(),
        recorded_by: s.recorded_by,
      }),
    )
    throw new SignInRefused(check.refused)
  }
  return asTenant(db, { tenant_id: tenantId }, () =>
    insert(db, 'lift_briefing_sign_in', {
      ...owner(scope),
      briefing_id: briefing!.id,
      person_name: name,
      worker_id: roster[0]?.id,
      employer: roster[0] ? undefined : s.employer?.trim(),
      role: s.role,
      signed_how: s.signed_how,
      statement: s.statement.trim(),
      signed_at: s.now?.toISOString(),
      recorded_by: s.recorded_by,
    }),
  )
}

/** The briefings held from `from` to `to` (or the one numbered `id`), each with its sign-ins and refusals. */
export async function loadBriefingRecords(db: Db, scope: Scope, o: { from?: string; to?: string; id?: string } = {}): Promise<BriefingRecords> {
  return reading(db, { tenant_id: scope.tenant.tenant_id }, () => briefingRecordsIn(db, scope.tenant.tenant_id, o))
}

/** The same, read inside a snapshot already begun: for a print that reads several kinds of record at one moment. */
export async function briefingRecordsIn(db: Db, tenantId: string, o: { from?: string; to?: string; id?: string } = {}): Promise<BriefingRecords> {
  const rows = await db.query<Record<string, unknown>>(
    `select b.id::text as id, e.equipment_number, b.briefing_date::text as briefing_date, b.led_by, b.led_by_title, b.topics, b.plan_ids, b.note, b.attestation,
            ${at('b.held_at')}, ${at('b.recorded_at')}, b.recorded_by
     from lift_briefing b join equipment e on e.tenant_id = b.tenant_id and e.id = b.equipment_id
     where b.tenant_id = $1 and ($2::date is null or b.briefing_date >= $2::date) and ($3::date is null or b.briefing_date <= $3::date) and ($4::text is null or b.id::text = $4)
     order by b.briefing_date, b.held_at, b.recorded_at, b.id`,
    [tenantId, o.from ?? null, o.to ?? null, o.id ?? null],
  )
  if (!rows.length) return { briefings: [] }
  const ids = rows.map((r) => r.id as string)
  const signIns = await db.query<Record<string, unknown>>(
    `select s.id::text as id, s.briefing_id::text as briefing_id, s.person_name, w.worker_number, s.employer, s.role, s.signed_how, s.statement, ${at('s.signed_at')}, s.recorded_by
     from lift_briefing_sign_in s left join worker w on w.tenant_id = s.tenant_id and w.id = s.worker_id
     where s.tenant_id = $1 and s.briefing_id::text = any($2::text[]) order by s.signed_at, s.recorded_at, s.id`,
    [tenantId, ids],
  )
  const refusals = await db.query<Record<string, unknown>>(
    `select r.id::text as id, r.briefing_id::text as briefing_id, r.person_name, w.worker_number, r.role, r.reasons, ${at('r.refused_at')}, r.recorded_by
     from lift_briefing_refusal r left join worker w on w.tenant_id = r.tenant_id and w.id = r.worker_id
     where r.tenant_id = $1 and r.briefing_id::text = any($2::text[]) order by r.refused_at, r.recorded_at, r.id`,
    [tenantId, ids],
  )
  const json = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T
  return {
    briefings: rows.map(
      (b): LiftBriefing => ({
        id: b.id as string,
        equipment_number: b.equipment_number as string,
        briefing_date: b.briefing_date as string,
        led_by: b.led_by as string,
        led_by_title: (b.led_by_title as string | null) ?? null,
        topics: json<Record<string, TopicAnswer>>(b.topics),
        plan_ids: json<string[]>(b.plan_ids),
        note: (b.note as string | null) ?? null,
        attestation: b.attestation as string,
        held_at: b.held_at as string,
        recorded_at: b.recorded_at as string,
        recorded_by: b.recorded_by as string,
        sign_ins: signIns
          .filter((s) => s.briefing_id === b.id)
          .map(
            (s): BriefingSignIn => ({
              id: s.id as string,
              briefing_id: s.briefing_id as string,
              person_name: s.person_name as string,
              worker_number: (s.worker_number as string | null) ?? null,
              employer: (s.employer as string | null) ?? null,
              role: s.role as string,
              signed_how: s.signed_how as SignedHow,
              statement: s.statement as string,
              signed_at: s.signed_at as string,
              recorded_by: s.recorded_by as string,
            }),
          ),
        refusals: refusals
          .filter((r) => r.briefing_id === b.id)
          .map(
            (r): BriefingRefusal => ({
              id: r.id as string,
              briefing_id: r.briefing_id as string,
              person_name: r.person_name as string,
              worker_number: (r.worker_number as string | null) ?? null,
              role: r.role as string,
              reasons: json<string[]>(r.reasons),
              refused_at: r.refused_at as string,
              recorded_by: r.recorded_by as string,
            }),
          ),
      }),
    ),
  }
}
