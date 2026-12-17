import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import type { Db } from './client.ts'
import { asTenant, enrolCertificationHolder, insert, reading, recordEvidence } from './held.ts'

/**
 * The roster: putting a person on it, and stopping a person from service or
 * returning them to it.
 *
 * Stopping and returning are evidence in the person's certification file, so
 * every check that reads the file (the morning board, an assignment, a
 * certificate, a printed card) sees them. While a person is stopped, they are
 * refused for assignments, no certificate is issued to them and no card is
 * printed for them, until a return to service is on record.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
const DAY = /^\d{4}-\d{2}-\d{2}$/
const refuse = (problems: string[]): never => {
  throw new Error(`${problems.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join('; ')}. Nothing was recorded.`)
}

/** Puts a person on the roster and opens their certification file. Their number is theirs alone in the company. */
export async function addPerson(db: Db, scope: Scope, p: { worker_number: string; display_name: string; role_label?: string; hire_date?: string; recorded_by: string }): Promise<string> {
  const problems: string[] = []
  const number = p.worker_number?.trim() ?? ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(number)) problems.push('a roster number is 1 to 40 letters, digits, dots, dashes or underscores')
  if (!p.display_name?.trim()) problems.push('a person on the roster has a name')
  if (p.hire_date && !DAY.test(p.hire_date)) problems.push(`"${p.hire_date}" is not a day (YYYY-MM-DD)`)
  if (problems.length) refuse(problems)
  const tenantId = scope.tenant.tenant_id
  const taken = await reading(db, { tenant_id: tenantId }, () => db.query('select 1 from worker where tenant_id = $1 and worker_number = $2', [tenantId, number]))
  if (taken.length) refuse([`someone numbered "${number}" is already on the roster`])
  const id = await asTenant(db, { tenant_id: tenantId }, () =>
    insert(db, 'worker', {
      tenant_id: tenantId,
      vertical_id: scope.vertical.identity.vertical_id,
      worker_number: number,
      display_name: p.display_name.trim(),
      role_label: p.role_label?.trim() || undefined,
      hire_date: p.hire_date || undefined,
    }),
  )
  await enrolCertificationHolder(db, scope, { worker_number: number, recorded_by: p.recorded_by })
  return id
}

export interface ServiceChange {
  worker_number: string
  /** The program the change is about; every program when left out. */
  program?: string
  on: string
  reason: string
  attestation: string
  recorded_by: string
}

function serviceProblems(scope: Scope, c: ServiceChange): string[] {
  const problems: string[] = []
  if (!DAY.test(c.on)) problems.push(`"${c.on}" is not a day (YYYY-MM-DD)`)
  if (!c.reason?.trim()) problems.push('it says why')
  if (!c.attestation?.trim()) problems.push('it carries the statement of the person recording it')
  if (c.program && !scope.vertical.certification_programs.some((p) => p.id === c.program)) problems.push(`"${c.program}" is not a certification program`)
  return problems
}

/** Stops a person from service, under one program or all of them. */
export async function stopFromService(db: Db, scope: Scope, c: ServiceChange): Promise<string> {
  const problems = serviceProblems(scope, c)
  if (problems.length) refuse(problems.map((p) => (p === 'it says why' ? 'stopping a person from service says why' : p)))
  return recordEvidence(db, scope, { worker_number: c.worker_number, program: c.program, kind: 'service_stopped', event_date: c.on, summary: c.reason.trim(), attestation: c.attestation, recorded_by: c.recorded_by })
}

/** Returns a person to service, under one program or all of them. */
export async function returnToService(db: Db, scope: Scope, c: ServiceChange): Promise<string> {
  const problems = serviceProblems(scope, c)
  if (problems.length) refuse(problems.map((p) => (p === 'it says why' ? 'returning a person to service says why' : p)))
  return recordEvidence(db, scope, { worker_number: c.worker_number, program: c.program, kind: 'service_returned', event_date: c.on, summary: c.reason.trim(), attestation: c.attestation, recorded_by: c.recorded_by })
}
