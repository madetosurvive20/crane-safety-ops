import type { BriefingAttendance, BriefingRecord, CertificationFile, Designation } from '../compliance/records.ts'
import { inForce } from '../compliance/records.ts'
import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { checkRequirements, detailProblems, missingWords, retrainingIndicated } from '../certification/requirements.ts'
import { CERTIFIES, NEEDS_BASIS, notOpen } from '../certification/decisions.ts'
import { classStanding } from '../certification/standing.ts'
import { addDays, dayAfter, daysBetween, startOfDay } from '../export/dates.ts'
import { type Db, transaction } from './client.ts'

/**
 * Shift briefings and their sign-ins, certification files and designations,
 * as the database holds them.
 *
 * Every function names the tenant and runs with the tenant set on the
 * connection, so the database's own row rules apply whoever is connected.
 * What may not be changed afterwards is refused by the database, not here:
 * see migration 0005.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
type Row = Record<string, unknown>
type Range = { from: string; to: string }
/** Who is acting: the tenant, and the account where the database decides by it. */
export type Actor = { tenant_id: string; user_id?: string }

/** Runs `work` in one transaction with the tenant, and the account acting, set on the connection for its length. */
export async function asTenant<T>(db: Db, who: Actor, work: () => Promise<T>): Promise<T> {
  return transaction(db, async () => {
    await db.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", [who.tenant_id, who.user_id ?? ''])
    await actAs(db)
    return work()
  })
}

/** Takes on the connection's acting account, if it has one, for the rest of the transaction. */
async function actAs(db: Db): Promise<void> {
  if (db.actingRole) await db.exec(`set local role "${db.actingRole.replaceAll('"', '""')}"`)
}

/** The same, for reading: one snapshot, nothing written, and times in UTC so that a time reads the same whoever asks. */
export async function reading<T>(db: Db, who: Actor, work: () => Promise<T>): Promise<T> {
  await db.exec('begin transaction isolation level repeatable read read only')
  try {
    await db.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)", [who.tenant_id, who.user_id ?? ''])
    await db.exec("set local time zone 'UTC'")
    await actAs(db)
    return await work()
  } finally {
    await db.exec('rollback')
  }
}

/** Column names come from the code below, never from a caller. */
export async function insert(db: Db, table: string, row: Row): Promise<string> {
  const keys = Object.keys(row).filter((k) => row[k] !== undefined)
  const [r] = await db.query<{ id: string }>(`insert into ${table} (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')}) returning id::text as id`, keys.map((k) => row[k]))
  return r!.id
}
const owner = (scope: Scope) => ({ tenant_id: scope.tenant.tenant_id, vertical_id: scope.vertical.identity.vertical_id })
/** A time as the database writes it, to the microsecond. */
const at = (column: string) => `to_json(${column}) #>> '{}' as ${column.split('.').pop()}`

export async function workerId(db: Db, tenantId: string, workerNumber: string): Promise<string> {
  const [row] = await db.query<{ id: string }>('select id::text as id from worker where tenant_id = $1 and worker_number = $2', [tenantId, workerNumber])
  if (!row) throw new Error(`There is no worker "${workerNumber}" on the roster of tenant "${tenantId}".`)
  return row.id
}

// ── Shift briefings ──────────────────────────────────────────────────────────

export interface BriefingDetails {
  briefing_date: string
  published?: boolean
  intro?: string
  items: BriefingRecord['items']
  approved_by?: string
  approved_at?: string
}

export async function saveBriefing(db: Db, scope: Scope, briefing: BriefingDetails): Promise<string> {
  return asTenant(db, scope.tenant, () => insert(db, 'briefing', { ...owner(scope), ...briefing, items: JSON.stringify(briefing.items) }))
}

/** One person's sign-in. It is written once; the time is the database's own. */
export async function recordSignIn(db: Db, scope: Scope, signIn: { briefing_date: string; worker_name?: string; worker_number?: string; job?: string; worksite?: string; crew?: string }): Promise<string> {
  return asTenant(db, scope.tenant, () => insert(db, 'briefing_attendance', { ...owner(scope), ...signIn }))
}

export async function loadBriefings(db: Db, tenantId: string, range: Range): Promise<BriefingRecord[]> {
  return reading(db, { tenant_id: tenantId }, async () =>
    db.query<BriefingRecord>(
      `select id::text as id, tenant_id, vertical_id, briefing_date::text as briefing_date, published, intro, items, approved_by, ${at('approved_at')}
       from briefing where tenant_id = $1 and briefing_date >= $2::date and briefing_date <= $3::date order by briefing_date, id`,
      [tenantId, range.from, range.to],
    ),
  )
}

export async function loadBriefingAttendance(db: Db, tenantId: string, range: Range): Promise<BriefingAttendance[]> {
  return reading(db, { tenant_id: tenantId }, async () =>
    db.query<BriefingAttendance>(
      `select id::text as id, tenant_id, vertical_id, briefing_date::text as briefing_date, worker_name, worker_number, job, worksite, crew, ${at('submitted_at')}
       from briefing_attendance where tenant_id = $1 and briefing_date >= $2::date and briefing_date <= $3::date order by submitted_at, id`,
      [tenantId, range.from, range.to],
    ),
  )
}

// ── Designations ─────────────────────────────────────────────────────────────

export async function designate(
  db: Db,
  scope: Scope,
  d: { kind: string; person_name: string; user_id?: string; title?: string; designated_on: string; note?: string; recorded_by: string; /** For an import or the demo: when it was first written down. */ recorded_at?: string },
): Promise<string> {
  const kinds = scope.vertical.certification_file?.designation_kinds
  if (kinds && !kinds.includes(d.kind)) throw new Error(`"${d.kind}" is not a kind of designation ${scope.vertical.identity.industry_name} makes (it makes: ${kinds.join(', ')}). Nothing was recorded.`)
  return asTenant(db, scope.tenant, () => insert(db, 'designation', { ...owner(scope), ...d }))
}

/**
 * Ends a designation: written beside it, once, with the day and the reason
 * (migration 0015). It is no longer in force on the day it ends. The rules of
 * when an end may be recorded are in recordDesignationEnd (src/db/designations.ts);
 * this writes what it is handed.
 */
export async function endDesignation(db: Db, scope: Scope, ended: { designation_id: string; ended_on: string; reason: string; recorded_by: string; /** For an import or the demo: when it was first written down. */ recorded_at?: string }): Promise<string> {
  return asTenant(db, scope.tenant, () => insert(db, 'designation_end', { ...owner(scope), ...ended }))
}

const DESIGNATION_COLUMNS = `d.id::text as id, d.tenant_id, d.vertical_id, d.kind, d.user_id, d.person_name, d.title, d.designated_on::text as designated_on, e.ended_on::text as ended_on`
/** A designation with its end, if it has one. */
export const DESIGNATION_FROM = 'designation d left join designation_end e on e.tenant_id = d.tenant_id and e.designation_id = d.id'

export async function loadDesignations(db: Db, tenantId: string): Promise<Designation[]> {
  return reading(db, { tenant_id: tenantId }, async () => db.query<Designation>(`select ${DESIGNATION_COLUMNS} from ${DESIGNATION_FROM} where d.tenant_id = $1 order by d.designated_on, d.id`, [tenantId]))
}

// ── Certification files ──────────────────────────────────────────────────────

/** What every certification record carries: who wrote it, and the statement they made in writing it. */
type Signed = { attestation: string; recorded_by: string }

/** Opens a certification file for a person on the roster. */
export async function enrolCertificationHolder(
  db: Db,
  scope: Scope,
  holder: { worker_number: string; physical_description?: string; birth_year?: number; active?: boolean; employer_issued_device?: boolean; recorded_by: string },
): Promise<void> {
  const { worker_number, ...rest } = holder
  await asTenant(db, scope.tenant, async () => {
    const keys = Object.keys(rest).filter((k) => (rest as Row)[k] !== undefined)
    await db.query(
      `insert into certification_holder (tenant_id, vertical_id, worker_id, ${keys.join(', ')}) values ($1, $2, $3, ${keys.map((_, i) => `$${i + 4}`).join(', ')})`,
      [scope.tenant.tenant_id, scope.vertical.identity.vertical_id, await workerId(db, scope.tenant.tenant_id, worker_number), ...keys.map((k) => (rest as Row)[k])],
    )
  })
}

/** Whether the person is still on the certification roster, whether they carry the employer's device, their description and year of birth can change; nothing else in the file can. A certificate already issued keeps what it said. */
export async function updateCertificationHolder(db: Db, tenantId: string, workerNumber: string, change: { active?: boolean; employer_issued_device?: boolean; physical_description?: string; birth_year?: number }): Promise<void> {
  await asTenant(db, { tenant_id: tenantId }, async () => {
    const rows = await db.query(
      `update certification_holder set active = coalesce($3, active), employer_issued_device = coalesce($4, employer_issued_device), physical_description = coalesce($5, physical_description), birth_year = coalesce($6, birth_year)
       where tenant_id = $1 and worker_id = $2 returning worker_id`,
      [tenantId, await workerId(db, tenantId, workerNumber), change.active ?? null, change.employer_issued_device ?? null, change.physical_description ?? null, change.birth_year ?? null],
    )
    if (!rows.length) throw new Error(`Worker "${workerNumber}" has no certification file.`)
  })
}

/** Writes one certification record for one person. */
async function certificationRecord(db: Db, scope: Scope, table: string, workerNumber: string, row: Row, actor?: string): Promise<string> {
  return asTenant(db, { tenant_id: scope.tenant.tenant_id, user_id: actor }, async () => insert(db, table, { ...owner(scope), worker_id: await workerId(db, scope.tenant.tenant_id, workerNumber), ...row }))
}

/**
 * A piece of evidence: training, an evaluation, a credential, a notice. Where
 * the vertical's evidence_details describe the kind, what it says (who issued
 * a credential, the type of crane, the equipment an evaluation was done on)
 * and the day it runs out are written beside it in the same transaction, and
 * it is refused without what the kind requires.
 */
export function recordEvidence(
  db: Db,
  scope: Scope,
  e: Signed & {
    worker_number: string
    program?: string
    kind: string
    event_date: string
    result?: CertificationFile['evidence'][number]['result']
    score?: number
    source?: string
    conducted_by?: string
    summary: string
    entered_late?: boolean
    valid_until?: string
    details?: Record<string, string>
  },
): Promise<string> {
  const wording = scope.vertical.certification_file
  if (wording && !Object.hasOwn(wording.evidence_kinds, e.kind)) {
    return Promise.reject(new Error(`"${e.kind}" is not a kind of evidence ${scope.vertical.identity.industry_name} keeps (it keeps: ${Object.keys(wording.evidence_kinds).join(', ')}). Nothing was recorded.`))
  }
  if (e.program !== undefined && !scope.vertical.certification_programs.some((p) => p.id === e.program)) {
    return Promise.reject(new Error(`"${e.program}" is not a certification program of ${scope.vertical.identity.industry_name}. Nothing was recorded.`))
  }
  const problems = detailProblems(scope.vertical, e)
  if (problems.length) return Promise.reject(new Error(`${capitalize(problems.join('; '))}. Nothing was recorded.`))
  const { worker_number, valid_until, details, ...row } = e
  const detailed = valid_until !== undefined || (details !== undefined && Object.keys(details).length > 0)
  return returnAllowed(db, scope, e).then(() => asTenant(db, { tenant_id: scope.tenant.tenant_id }, async () => {
    const id = await insert(db, 'certification_evidence', { ...owner(scope), worker_id: await workerId(db, scope.tenant.tenant_id, worker_number), ...row })
    if (detailed) await insert(db, 'certification_evidence_detail', { id, ...owner(scope), valid_until, details: JSON.stringify(details ?? {}) })
    return id
  }))
}

/**
 * A return to service is recorded only by a person holding, on the day of the
 * return, a designation the vertical names for it (`returned_to_service_by`).
 * Stopping a person from service needs no designation: anyone who may write
 * the records may stop a person, and only a designated person may let them
 * back.
 */
async function returnAllowed(db: Db, scope: Scope, e: { kind: string; event_date: string; recorded_by: string }): Promise<void> {
  const by = scope.vertical.certification_file?.returned_to_service_by
  if (e.kind !== 'service_returned' || !by) return
  const designations = await loadDesignations(db, scope.tenant.tenant_id)
  if (!designations.some((d) => by.includes(d.kind) && d.person_name === e.recorded_by && inForce(d, e.event_date))) {
    throw new Error(`A person is returned to service only by a person designated, on the day, as one of: ${by.map((k) => k.replaceAll('_', ' ')).join(' or ')}, and ${e.recorded_by} is not designated so on ${e.event_date}. Nothing was recorded.`)
  }
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * A medical examination. What everyone who may see the file is told (that it
 * took place, whether the standard was met) and the results themselves are
 * written together, and the results only for an account designated to keep
 * medical records: the database refuses them for any other.
 */
export async function recordExamination(
  db: Db,
  scope: Scope,
  x: Signed & { worker_number: string; exam_date: string; standard_met: boolean; restrictions?: string; examiner: string; vision: string; hearing: string; results: string; examiner_opinion?: string; user_id: string },
): Promise<string> {
  if (scope.vertical.certification_file && !scope.vertical.certification_file.medical_examinations) {
    throw new Error(`The certification programs of ${scope.vertical.identity.industry_name} rely on no medical examination, so none is recorded. Nothing was recorded.`)
  }
  const { worker_number, examiner, vision, hearing, results, examiner_opinion, user_id, ...summary } = x
  return asTenant(db, { tenant_id: scope.tenant.tenant_id, user_id }, async () => {
    const [keeper] = await db.query<{ ok: boolean }>('select keeps_medical_records($1) as ok', [scope.tenant.tenant_id])
    if (!keeper?.ok) throw new Error('The results of a medical examination are recorded only by an account designated to keep medical records, in force today. Nothing was recorded.')
    const id = await insert(db, 'medical_examination', { ...owner(scope), worker_id: await workerId(db, scope.tenant.tenant_id, worker_number), ...summary })
    await insert(db, 'medical_examination_result', { id, ...owner(scope), examiner, vision, hearing, results, examiner_opinion })
    return id
  })
}

/**
 * A decision on a person's certification under a program. Refused, with
 * nothing written:
 *   - a program or class this line of work does not have;
 *   - a certification or recertification the file does not support: a
 *     requirement of the program with nothing on file to meet it, a decision
 *     past the day what it relies on runs out, or a credential's limit (a
 *     capacity) missing from the decision's conditions;
 *   - a certification or recertification while retraining is indicated.
 *   - a decision recorded by a person not designated, on the day of the
 *     decision, as one of the program's signers, or by the person it is
 *     about (an entry carried forward from an earlier paper file, which
 *     remains the record, is exempt from the first);
 *   - a suspension or revocation with no certification in the class to act
 *     on, or a reinstatement of one that is not suspended;
 *   - a denial, suspension, reinstatement or revocation that does not say why;
 *   - a reinstatement while retraining is indicated.
 * Where the decision does not name what it relied on, it is written down as
 * relying on the evidence that met each requirement.
 *
 * The check reads the file and then writes, in two steps, like the check on
 * issuing a certificate.
 */
export async function recordDecision(
  db: Db,
  scope: Scope,
  d: Signed & {
    worker_number: string
    program: string
    service_class: string
    decision: CertificationFile['decisions'][number]['decision']
    decision_date: string
    expires_on?: string
    restrictions?: string
    basis?: string
    ineligible_until?: string
    relied_on?: string[]
    examination_id?: string
    relies_on_other_employer?: boolean
    carried_forward?: boolean
  },
): Promise<string> {
  const refuse = (why: string): never => {
    throw new Error(`${why} Nothing was recorded.`)
  }
  const industry = scope.vertical.identity.industry_name
  const program = scope.vertical.certification_programs.find((p) => p.id === d.program)
  if (!program) return refuse(`"${d.program}" is not a certification program of ${industry}.`)
  if (!program.service_classes.some((c) => c.id === d.service_class)) return refuse(`${program.title} has no class "${d.service_class}" (it has: ${program.service_classes.map((c) => c.id).join(', ')}).`)
  const row = { ...d }
  const [file] = await loadCertificationFiles(db, scope.tenant.tenant_id, { worker_numbers: [d.worker_number] })
  if (!file) return refuse(`Worker "${d.worker_number}" has no certification file.`)
  const designations = await loadDesignations(db, scope.tenant.tenant_id)
  if (file.worker.name === d.recorded_by) return refuse(`A decision on a person's certification is not recorded by the person it is about, and ${d.recorded_by} is.`)
  const problems: string[] = []
  const standing = classStanding(file, program, d.service_class, d.decision_date, problems, program.title)
  if (!d.carried_forward) {
    if (!designations.some((x) => program.signers.includes(x.kind) && x.person_name === d.recorded_by && inForce(x, d.decision_date))) {
      const kinds = program.signers.map((k) => scope.vertical.certification_file?.designation_guide?.find((g) => g.kind === k)?.title ?? k.replaceAll('_', ' '))
      return refuse(`A decision under ${program.title} is made by a person designated, on the day of the decision, as one of: ${kinds.join(', ')}. ${d.recorded_by} is not designated so on ${d.decision_date}.`)
    }
    if (problems.length) return refuse(`The file cannot say where ${file.worker.name} stands: ${problems.join('; ')}.`)
    const closed = notOpen(d.decision, standing?.standing ?? null)
    if (closed) return refuse(`${capitalize(closed)}.`)
  }
  if (NEEDS_BASIS.has(d.decision) && !d.basis?.trim()) return refuse(`A decision to ${d.decision === 'denied' ? 'deny' : d.decision === 'suspended' ? 'suspend' : d.decision === 'reinstated' ? 'reinstate' : 'revoke'} says why.`)
  if (d.decision === 'reinstated' && program.retraining) {
    const owed = retrainingIndicated(scope.vertical, program, file, d.decision_date)
    if (owed) {
      const trigger = scope.vertical.certification_file?.evidence_kinds[owed.trigger.kind] ?? owed.trigger.kind
      return refuse(`${file.worker.name} is to be retrained under ${program.title} (${program.retraining.authority}) before a reinstatement: ${trigger.toLowerCase()} on ${owed.trigger.event_date}, and since then no ${missingWords(owed.missing).toLowerCase()}.`)
    }
  }
  if (CERTIFIES.has(d.decision) && (program.requirements.length || program.retraining)) {
    const owed = retrainingIndicated(scope.vertical, program, file, d.decision_date)
    if (owed) {
      const trigger = scope.vertical.certification_file?.evidence_kinds[owed.trigger.kind] ?? owed.trigger.kind
      return refuse(`${file.worker.name} is to be retrained under ${program.title} (${program.retraining!.authority}): ${trigger.toLowerCase()} on ${owed.trigger.event_date}, and since then no ${missingWords(owed.missing).toLowerCase()}.`)
    }
    // A certification that follows another in the class rests on new evidence where the program says so; one carried forward from paper is the paper's.
    const replaces = d.carried_forward ? null : (standing?.certified?.decision_date ?? null)
    const check = checkRequirements(scope.vertical, program, file, { ...d, replaces }, designations)
    if (check.problems.length) return refuse(`${program.title}: ${check.problems.join('; ')}.`)
    if (!d.relied_on?.length) row.relied_on = check.relied_on
  }
  const { worker_number, ...rest } = row
  return certificationRecord(db, scope, 'certification_decision', worker_number, rest)
}

/**
 * Issues a certificate on the certification in force, and keeps on it what it
 * said that day: the employer's name, the holder's name, number and
 * description, the year of birth where the card carries it, and the statement
 * of the determination. Everything program-specific (the programs, their
 * classes, who may sign, how long a temporary certificate lasts, the wording)
 * comes from the vertical's `certification_programs`.
 *
 * Refused, with nothing written:
 *   - a program this line of work does not have, or a decision that is not a
 *     certification or recertification;
 *   - a certification that is not the one in force on the day of issue;
 *   - a signer who does not hold, that day, a designation the program names;
 *   - no physical description, where the card carries one;
 *   - an electronic certificate for a person without the employer's device;
 *   - a temporary certificate the program does not have, without the year of
 *     birth where it must carry it, or valid for longer than the program
 *     allows or past the certification itself;
 *   - a class, restriction or date that differs from the decision's.
 *
 * The check of the certification in force reads the file and then writes, in
 * two steps: two people issuing on the same file at the same moment are not
 * kept apart by it.
 */
export async function issueCertificate(
  db: Db,
  scope: Scope,
  c: Signed & {
    worker_number: string
    certificate_number: string
    decision_id: string
    form?: 'paper' | 'electronic' | 'both'
    temporary?: boolean
    issued_on: string
    valid_until?: string
    signed_by: string
    signer_title: string
    /** Each of these is taken from the decision; given, it must say the same. */
    program?: string
    service_class?: string
    restrictions?: string | null
    effective_date?: string
    expires_on?: string
  },
): Promise<string> {
  const refuse = (why: string): never => {
    throw new Error(`${why} Nothing was recorded.`)
  }
  const [file] = await loadCertificationFiles(db, scope.tenant.tenant_id, { worker_numbers: [c.worker_number] })
  if (!file) return refuse(`Worker "${c.worker_number}" has no certification file.`)
  const decision = file.decisions.find((d) => d.id === c.decision_id)
  if (!decision) return refuse(`Decision ${c.decision_id} is not in the certification file of ${c.worker_number}.`)
  if (decision.decision !== 'certified' && decision.decision !== 'recertified') return refuse('A certificate is issued on a certification or recertification.')
  const program = scope.vertical.certification_programs.find((p) => p.id === decision.program)
  if (!program) return refuse(`"${decision.program}" is not one of the certification programs of the ${scope.vertical.identity.industry_name} configuration.`)
  const serviceClass = program.service_classes.find((k) => k.id === decision.service_class)
  if (!serviceClass) return refuse(`${program.title} has no class "${decision.service_class}".`)

  if (c.issued_on < decision.decision_date) return refuse(`A certificate is not issued before the certification it carries (${decision.decision_date}).`)
  const problems: string[] = []
  const now = classStanding(file, program, decision.service_class, c.issued_on, problems, program.title)
  if (problems.length) return refuse(`The file cannot say which certification is in force: ${problems.join('; ')}.`)
  if (now?.certified?.id !== decision.id) return refuse('A certificate is issued on the certification in force. This one is not the latest.')
  if (now.standing !== 'current') return refuse(`A certificate is issued on the certification in force. This one is ${now.standing} on ${c.issued_on}.`)
  if (now.out_of_service_since) return refuse(`${file.worker.name} is stopped from ${program.title} service since ${now.out_of_service_since}, so no certificate is issued until a return to service is on record.`)
  const owed = retrainingIndicated(scope.vertical, program, file, c.issued_on)
  if (owed) return refuse(`${file.worker.name} is to be retrained under ${program.title} (${program.retraining!.authority}) before going on, so no certificate is issued: ${(scope.vertical.certification_file?.evidence_kinds[owed.trigger.kind] ?? owed.trigger.kind).toLowerCase()} on ${owed.trigger.event_date}, and since then no ${missingWords(owed.missing).toLowerCase()}.`)

  const taken = { program: decision.program, service_class: decision.service_class, restrictions: decision.restrictions, effective_date: decision.decision_date, expires_on: decision.expires_on }
  for (const [key, value] of Object.entries(taken)) {
    const given = (c as Row)[key]
    if (given !== undefined && (given ?? null) !== value) return refuse(`The certificate gives ${key} as "${given ?? ''}"; the certification it is issued on says "${value ?? ''}".`)
  }
  if (!taken.expires_on) return refuse('The certification has no expiry date.')

  const worker = file.worker
  if (worker.name === c.signed_by) return refuse(`A certificate is not signed by the person it is for, and ${c.signed_by} is.`)
  const employer = scope.tenant.display_name
  if (program.card.physical_description && !worker.physical_description?.trim()) return refuse('The certificate carries a physical description of the person. Enter it in their certification file.')
  if ((c.form === 'electronic' || c.form === 'both') && !worker.employer_issued_device) return refuse('An electronic certificate is for a person with a device issued by the employer. Without one, the certificate is the printed card.')

  const temporary = c.temporary ?? false
  let validUntil: string | null = null
  if (temporary) {
    if (!program.temporary) return refuse(`${program.title} has no temporary certificates.`)
    if (program.temporary.requires_birth_year && worker.birth_year === null) return refuse(`A temporary certificate carries the year of birth (${program.temporary.authority}). Enter it in the person's certification file.`)
    const longest = [addDays(c.issued_on, program.temporary.max_days), taken.expires_on].sort()[0]!
    if (c.valid_until && c.valid_until > longest) return refuse(`A temporary certificate is good for ${program.temporary.max_days} days at most and not past the certification (${program.temporary.authority}): until ${longest} at the latest.`)
    validUntil = c.valid_until ?? longest
  } else if (c.valid_until) {
    return refuse('Only a temporary certificate has a valid-until date; this one runs to the certification\'s expiry.')
  }

  const birthYear = program.card.birth_year === 'always' || (program.card.birth_year === 'temporary' && temporary) ? worker.birth_year : null
  const statement = program.statement.replaceAll('{employer}', employer).replaceAll('{service_class}', serviceClass.statement_name ?? serviceClass.title)

  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, async () => {
    const [signer] = await db.query(
      `select 1 from ${DESIGNATION_FROM} where d.tenant_id = $1 and d.kind = any($2::text[]) and d.person_name = $3 and d.designated_on <= $4::date and (e.ended_on is null or e.ended_on > $4::date)`,
      [scope.tenant.tenant_id, program.signers, c.signed_by, c.issued_on],
    )
    if (!signer) refuse(`A certificate of ${program.title} is signed by a person designated, on the day of issue, as one of: ${program.signers.join(', ')}. ${c.signed_by} is not.`)
    return insert(db, 'certificate', {
      ...owner(scope),
      worker_id: file.id,
      certificate_number: c.certificate_number,
      decision_id: decision.id,
      form: c.form,
      temporary,
      issued_on: c.issued_on,
      valid_until: validUntil,
      issued_late: !temporary && !decision.carried_forward && daysBetween(decision.decision_date, c.issued_on) > 30,
      ...taken,
      signed_by: c.signed_by,
      signer_title: c.signer_title,
      employer_name: employer,
      holder_name: worker.name,
      holder_number: worker.number,
      holder_description: worker.physical_description,
      holder_birth_year: birthYear,
      statement,
      attestation: c.attestation,
      recorded_by: c.recorded_by,
    })
  })
}

/** A correction. It sits beside the record it corrects and leaves that record as it was. */
export async function amendRecord(
  db: Db,
  scope: Scope,
  a: Signed & { worker_number: string; target: CertificationFile['amendments'][number]['target']; target_id: string; amendment: string; reason: string; user_id?: string },
): Promise<string> {
  const { worker_number, user_id, ...row } = a
  if (a.target === 'examination') await keeperOnly(db, scope, user_id, 'A correction to a medical examination is')
  return certificationRecord(db, scope, 'certification_amendment', worker_number, row, user_id)
}

/** What concerns a medical examination is written only by an account that keeps medical records. */
export async function keeperOnly(db: Db, scope: Scope, userId: string | undefined, what: string): Promise<void> {
  const ok = await asTenant(db, { tenant_id: scope.tenant.tenant_id, user_id: userId }, async () => (await db.query<{ ok: boolean }>('select keeps_medical_records($1) as ok', [scope.tenant.tenant_id]))[0]?.ok)
  if (!ok) throw new Error(`${what} recorded only by an account designated to keep medical records, in force today. Nothing was recorded.`)
}

/** Notes a file kept with a record: its name, size and the hash it was stored under. The file itself is stored elsewhere. */
export async function attachFile(
  db: Db,
  scope: Scope,
  f: { worker_number: string; target: CertificationFile['attachments'][number]['target']; target_id: string; file_name: string; media_type?: string; size_bytes: number; sha256: string; storage_path?: string; recorded_by: string; user_id?: string },
): Promise<string> {
  const { worker_number, user_id, ...row } = f
  if (f.target === 'examination') await keeperOnly(db, scope, user_id, 'A file kept with a medical examination is')
  return certificationRecord(db, scope, 'certification_attachment', worker_number, row, user_id)
}

/**
 * The certification file of everyone who has one, or of the workers named.
 *
 * Medical results are read only when `results_for_user_id` names an account
 * designated to keep medical records, in force today; for anyone else the
 * files come back with what everyone is told of an examination and no more.
 * The check is made here, in the query, and again by the database's own rule.
 */
export async function loadCertificationFiles(db: Db, tenantId: string, options: { worker_numbers?: string[]; results_for_user_id?: string } = {}): Promise<CertificationFile[]> {
  return reading(db, { tenant_id: tenantId, user_id: options.results_for_user_id }, async () => {
    const holders = await db.query<Row>(
      `select h.worker_id::text as id, h.tenant_id, h.vertical_id, w.worker_number, w.display_name, h.physical_description, h.birth_year, w.hire_date::text as hire_date, h.active, h.employer_issued_device
       from certification_holder h join worker w on w.tenant_id = h.tenant_id and w.id = h.worker_id
       where h.tenant_id = $1 and ($2::text[] is null or w.worker_number = any($2::text[])) order by w.worker_number, h.worker_id`,
      [tenantId, options.worker_numbers ?? null],
    )
    const of = async (sql: string): Promise<Map<string, Row[]>> => {
      const byWorker = new Map<string, Row[]>()
      for (const { worker_id, ...row } of await db.query<Row>(sql, [tenantId])) byWorker.set(worker_id as string, [...(byWorker.get(worker_id as string) ?? []), row])
      return byWorker
    }
    const recorded = `${at('t.recorded_at')}, t.recorded_by`
    // What concerns a medical examination is read with its results or not at all.
    const medical = options.results_for_user_id ? 'keeps_medical_records(t.tenant_id)' : 'false'
    const decisions = await of(
      `select t.worker_id::text as worker_id, t.id::text as id, t.program, t.service_class, t.decision, t.decision_date::text as decision_date, t.expires_on::text as expires_on, t.restrictions, t.basis,
              t.ineligible_until::text as ineligible_until, to_jsonb(t.relied_on) as relied_on, t.examination_id::text as examination_id, t.relies_on_other_employer, t.carried_forward, ${recorded}
       from certification_decision t where t.tenant_id = $1 order by t.decision_date, t.recorded_at, t.id`,
    )
    const evidence = await of(
      `select t.worker_id::text as worker_id, t.id::text as id, t.program, t.kind, t.event_date::text as event_date, t.result, t.score::float8 as score, t.source, t.conducted_by, t.summary, t.entered_late,
              x.valid_until::text as valid_until, coalesce(x.details, '{}'::jsonb) as details, ${recorded}
       from certification_evidence t left join certification_evidence_detail x on x.tenant_id = t.tenant_id and x.id = t.id
       where t.tenant_id = $1 order by t.event_date, t.recorded_at, t.id`,
    )
    const certificates = await of(
      `select t.worker_id::text as worker_id, t.id::text as id, t.certificate_number, t.decision_id::text as decision_id, t.program, t.form, t.temporary, t.issued_on::text as issued_on, t.valid_until::text as valid_until,
              t.issued_late, t.service_class, t.restrictions, t.effective_date::text as effective_date, t.expires_on::text as expires_on, t.signed_by, t.signer_title,
              t.employer_name, t.holder_name, t.holder_number, t.holder_description, t.holder_birth_year, t.statement, ${at('t.recorded_at')}
       from certificate t where t.tenant_id = $1 order by t.issued_on, t.recorded_at, t.id`,
    )
    const amendments = await of(
      `select t.worker_id::text as worker_id, t.id::text as id, t.target, t.target_id::text as target_id, t.amendment, t.reason, ${recorded}
       from certification_amendment t where t.tenant_id = $1 and (t.target <> 'examination' or ${medical}) order by t.recorded_at, t.id`,
    )
    const attachments = await of(
      `select t.worker_id::text as worker_id, t.id::text as id, t.target, t.target_id::text as target_id, t.file_name, t.size_bytes::float8 as size_bytes, t.sha256, ${at('t.recorded_at')},
              exists (select 1 from certification_document d where d.tenant_id = t.tenant_id and d.attachment_id = t.id) as kept_in_records
       from certification_attachment t where t.tenant_id = $1 and (t.target <> 'examination' or ${medical}) order by t.recorded_at, t.id`,
    )
    const summaries = await of(
      `select t.worker_id::text as worker_id, t.id::text as examination_id, t.exam_date::text as exam_date, t.standard_met, t.restrictions
       from medical_examination t where t.tenant_id = $1 order by t.exam_date, t.id`,
    )
    const examinations = options.results_for_user_id
      ? await of(
          `select t.worker_id::text as worker_id, t.id::text as id, t.exam_date::text as exam_date, r.examiner, r.vision, r.hearing, r.results, r.examiner_opinion, t.restrictions, ${recorded}
           from medical_examination t join medical_examination_result r on r.tenant_id = t.tenant_id and r.id = t.id
           where t.tenant_id = $1 and keeps_medical_records(t.tenant_id) order by t.exam_date, t.id`,
        )
      : new Map<string, Row[]>()
    return holders.map((h) => {
      const id = h.id as string
      return {
        id,
        tenant_id: h.tenant_id,
        vertical_id: h.vertical_id,
        worker: { number: h.worker_number, name: h.display_name, physical_description: h.physical_description, birth_year: h.birth_year, hire_date: h.hire_date, active: h.active, employer_issued_device: h.employer_issued_device },
        decisions: decisions.get(id) ?? [],
        evidence: evidence.get(id) ?? [],
        certificates: certificates.get(id) ?? [],
        amendments: amendments.get(id) ?? [],
        attachments: attachments.get(id) ?? [],
        examination_summaries: summaries.get(id) ?? [],
        examinations: examinations.get(id) ?? [],
      } as unknown as CertificationFile
    })
  })
}

// ── The seal ─────────────────────────────────────────────────────────────────

export interface Seal {
  sealed_records: number
  last_sealed_at: string | null
  head_hash: string
}

/** The head of the tenant's chain, or nothing when no record has been sealed yet. */
export async function sealHead(db: Db, tenantId: string): Promise<Seal | undefined> {
  return reading(db, { tenant_id: tenantId }, async () => {
    const [row] = await db.query<{ n: number; last: string | null; head: string | null }>(
      `select count(*)::int as n, to_json(max(sealed_at)) #>> '{}' as last, (select chain_hash from record_seal where tenant_id = $1 order by seq desc limit 1) as head from record_seal where tenant_id = $1`,
      [tenantId],
    )
    return row?.head ? { sealed_records: row.n, last_sealed_at: row.last, head_hash: row.head } : undefined
  })
}

export interface SealProblem {
  table: string
  record_id: string
  problem: 'contents altered' | 'record removed' | 'link broken' | 'never sealed'
}

/**
 * Re-does the arithmetic of the tenant's chain: every sealed record is still
 * there and hashes to what was sealed, every link follows from the one before,
 * and no record sits in a sealed table without a seal. Only hashes leave the
 * database, never a record.
 *
 * The records behind the second lock are checked with the rest, whoever asks:
 * the database hands over what each hashes to now and nothing of what it says.
 */
export async function verifySeal(db: Db, who: Actor): Promise<{ sealed_records: number; problems: SealProblem[] }> {
  return reading(db, who, async () => {
    const tenantId = who.tenant_id
    const seals = await db.query<{ table_name: string; record_id: string; record_hash: string; previous_hash: string | null; chain_hash: string; follows: boolean }>(
      `select table_name, record_id, record_hash, previous_hash, chain_hash,
              chain_hash = encode(sha256(convert_to(coalesce(previous_hash, '') || record_hash, 'UTF8')), 'hex')
                and previous_hash is not distinct from lag(chain_hash) over (order by seq) as follows
       from record_seal where tenant_id = $1 order by seq`,
      [tenantId],
    )
    const now = new Map<string, string>()
    for (const r of await db.query<{ table_name: string; record_id: string; record_hash: string }>('select table_name, record_id, record_hash from sealed_record_hashes()')) now.set(`${r.table_name} ${r.record_id}`, r.record_hash)
    const problems: SealProblem[] = []
    for (const s of seals) {
      const record = { table: s.table_name, record_id: s.record_id }
      if (!s.follows) problems.push({ ...record, problem: 'link broken' })
      const hash = now.get(`${s.table_name} ${s.record_id}`)
      now.delete(`${s.table_name} ${s.record_id}`)
      if (hash === undefined) problems.push({ ...record, problem: 'record removed' })
      else if (hash !== s.record_hash) problems.push({ ...record, problem: 'contents altered' })
    }
    for (const key of now.keys()) problems.push({ table: key.split(' ')[0]!, record_id: key.split(' ')[1]!, problem: 'never sealed' })
    return { sealed_records: seals.length, problems }
  })
}
