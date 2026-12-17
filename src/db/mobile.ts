import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { dateIn } from '../export/dates.ts'
import { type CraneSetup, type DeviceFault, type FaultStep, type MobileRecords, devicesOnCrane, faultProblems, faultStepProblems, fitmentProblems, questionsFor, setupChecksFor, setupOn, setupProblems } from '../equipment/mobile.ts'
import type { Db } from './client.ts'
import { FITMENT_COLUMNS, fitmentRow, loadEquipmentFiles } from './equipment.ts'
import { asTenant, insert, loadDesignations, reading } from './held.ts'

/**
 * Mobile crane set-ups and device faults, as the database holds them
 * (migration 0014). Anything wrong writes nothing; a set-up check not met is
 * not wrong, it is what the record is for.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
const owner = (scope: Scope) => ({ tenant_id: scope.tenant.tenant_id, vertical_id: scope.vertical.identity.vertical_id })
const zoneOf = (scope: Scope) => scope.tenant.time_zone ?? 'UTC'
const at = (column: string) => `to_json(${column}) #>> '{}' as ${column.split('.').pop()}`
const refuse = (problems: string[]): never => {
  throw new Error(`${problems.map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join('; ')}. Nothing was recorded.`)
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SOON = 5 * 60_000

function records(scope: Scope) {
  const cfg = scope.vertical.equipment_records
  if (!cfg) refuse([`${scope.vertical.identity.industry_name} keeps no equipment records`])
  return cfg!
}

async function craneFile(db: Db, scope: Scope, number: string) {
  const [file] = number.trim() ? await loadEquipmentFiles(db, scope.tenant.tenant_id, { equipment_numbers: [number.trim()] }) : []
  return file
}

export interface SetupDraft {
  equipment_number: string
  site: string
  set_up_at?: Date
  set_up_by: string
  support: string
  mats?: string
  /** The counterweight on the crane, in pounds, and the mat under the most loaded outrigger or track, in feet: what a lift plan is checked against. */
  counterweight_lb?: number | null
  mat_length_ft?: number | null
  mat_width_ft?: number | null
  checks: { id: string; met: boolean | null; note?: string | null }[]
  note?: string
  recorded_by: string
  now?: Date
}

/** Record a crane set up at a site. A set-up already in place on the crane ends when the new one is recorded only by recording its end; two in place at once are refused. */
export async function recordSetup(db: Db, scope: Scope, d: SetupDraft): Promise<string> {
  const cfg = records(scope)
  const tz = zoneOf(scope)
  const now = d.now ?? new Date()
  const when = d.set_up_at ?? now
  const file = await craneFile(db, scope, d.equipment_number)
  const problems = setupProblems(cfg, file ? file.equipment.type : null, { ...d, set_up_on: dateIn(tz, when), today: dateIn(tz, now) })
  if (when.getTime() > now.getTime() + SOON && !problems.some((p) => p.includes('not before'))) problems.push('a set-up is recorded once it is made, not before')
  if (file && !problems.length) {
    const mobile = await loadMobileRecords(db, scope, { equipment_numbers: [file.equipment.number] })
    const current = setupOn(mobile, file.equipment.number, dateIn(tz, when))
    if (current && !current.ended) problems.push(`${file.equipment.number} is on record as set up at ${current.site} since ${dateIn(tz, current.set_up_at)}; record that set-up's end (rigged down or moved) first`)
  }
  if (problems.length) refuse(problems)
  const order = setupChecksFor(cfg, file!.equipment.type).map((c) => c.id)
  const checks = order.map((id) => {
    const a = d.checks.find((x) => x.id === id)!
    return { id, met: a.met, note: a.note?.trim() || null }
  })
  const counterweight = d.counterweight_lb ?? null
  const mat = d.mat_length_ft != null && d.mat_width_ft != null ? { mat_length_ft: d.mat_length_ft, mat_width_ft: d.mat_width_ft } : null
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, async () => {
    const id = await insert(db, 'crane_setup', {
      ...owner(scope),
      equipment_id: file!.id,
      site: d.site.trim().replace(/\s+/g, ' '),
      set_up_at: when.toISOString(),
      set_up_by: d.set_up_by.trim(),
      support: d.support,
      mats: d.mats?.trim() || undefined,
      checks: JSON.stringify(checks),
      note: d.note?.trim() || undefined,
      recorded_by: d.recorded_by,
    })
    // The figures go in with the set-up, or neither does.
    if (counterweight !== null || mat) {
      await insert(db, 'crane_setup_figures', { ...owner(scope), setup_id: id, counterweight_lb: counterweight ?? undefined, ...(mat ?? {}), recorded_by: d.recorded_by })
    }
    return id
  })
}

/** Record a set-up's end: the crane rigged down or moved off it. */
export async function endSetup(db: Db, scope: Scope, e: { setup_id: string; ended_at?: Date; ended_by: string; note?: string; recorded_by: string; now?: Date }): Promise<string> {
  records(scope)
  const now = e.now ?? new Date()
  const when = e.ended_at ?? now
  const setup = UUID.test(e.setup_id) ? (await loadMobileRecords(db, scope, { setup_id: e.setup_id })).setups[0] : undefined
  const problems: string[] = []
  if (!setup) problems.push('there is no such set-up')
  else {
    if (setup.ended) problems.push(`that set-up already ended ${dateIn(zoneOf(scope), setup.ended.ended_at)}, recorded by ${setup.ended.recorded_by}`)
    if (when.getTime() < Date.parse(setup.set_up_at)) problems.push('a set-up ends after it was made')
  }
  if (!e.ended_by?.trim()) problems.push('say who rigged the crane down or moved it')
  if (when.getTime() > now.getTime() + SOON) problems.push('an end is recorded once it has happened, not before')
  if (problems.length) refuse(problems)
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, () =>
    insert(db, 'crane_setup_end', { ...owner(scope), setup_id: setup!.id, ended_at: when.toISOString(), ended_by: e.ended_by.trim(), note: e.note?.trim() || undefined, recorded_by: e.recorded_by }),
  )
}

/** Record a safety device or operational aid found not working. */
export async function reportFault(
  db: Db,
  scope: Scope,
  f: { equipment_number: string; device: string; found_at?: Date; what: string; measures?: string; reported_by: string; recorded_by: string; now?: Date },
): Promise<string> {
  const cfg = records(scope)
  const tz = zoneOf(scope)
  const now = f.now ?? new Date()
  const when = f.found_at ?? now
  const file = await craneFile(db, scope, f.equipment_number)
  const problems = faultProblems(cfg, file ? file.equipment.type : null, { ...f, found_on: dateIn(tz, when), today: dateIn(tz, now) })
  if (when.getTime() > now.getTime() + SOON && !problems.some((p) => p.includes('not before'))) problems.push('a fault is recorded once it is found, not before')
  if (file && !problems.length) {
    const mobile = await loadMobileRecords(db, scope, { equipment_numbers: [file.equipment.number] })
    const same = mobile.faults.find((x) => x.device === f.device && !x.updates.some((u) => u.kind === 'repaired'))
    if (same) problems.push(`that device is already on record as not working on ${file.equipment.number} (found ${dateIn(tz, same.found_at)}); add to that record instead`)
  }
  if (problems.length) refuse(problems)
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, () =>
    insert(db, 'device_fault', {
      ...owner(scope),
      equipment_id: file!.id,
      device: f.device,
      found_at: when.toISOString(),
      what: f.what.trim(),
      measures: f.measures?.trim() || undefined,
      reported_by: f.reported_by.trim(),
      recorded_by: f.recorded_by,
    }),
  )
}

/** Record parts ordered, parts received, or the repair, on a fault. */
export async function faultStep(
  db: Db,
  scope: Scope,
  u: { fault_id: string; kind: string; happened_on: string; note: string; by_name: string; by_title?: string; today: string; recorded_by: string },
): Promise<string> {
  const cfg = records(scope)
  const mobile = UUID.test(u.fault_id) ? await loadMobileRecords(db, scope, { fault_id: u.fault_id }) : undefined
  const fault = mobile?.faults[0]
  const problems = faultStepProblems(cfg, mobile ?? { setups: [], faults: [], time_zone: zoneOf(scope) }, fault, u, await loadDesignations(db, scope.tenant.tenant_id))
  if (problems.length) refuse(problems)
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, () =>
    insert(db, 'device_fault_update', {
      ...owner(scope),
      fault_id: fault!.id,
      kind: u.kind as FaultStep,
      happened_on: u.happened_on,
      note: u.note.trim(),
      by_name: u.by_name.trim(),
      by_title: u.by_title?.trim() || undefined,
      recorded_by: u.recorded_by,
    }),
  )
}

/** The statement the person surveying a crane's devices makes. */
export const FITMENT_ATTEST = 'I surveyed this crane, and the questions answered and the devices recorded here are what I found.'

export interface FitmentDraft {
  equipment_number: string
  surveyed_on: string
  surveyed_by: string
  made: string | null
  answers: { id: string; yes: boolean | null }[]
  devices: { id: string; fitted: boolean | null }[]
  note?: string
  attested: boolean
  today: string
  recorded_by: string
}

/** Record a survey of which devices a crane has, and when it was made. */
export async function recordFitment(db: Db, scope: Scope, f: FitmentDraft): Promise<string> {
  const cfg = records(scope)
  const file = await craneFile(db, scope, f.equipment_number)
  const made = f.made?.trim() || null
  const problems = fitmentProblems(cfg, file ? file.equipment.type : null, { ...f, made }, await loadDesignations(db, scope.tenant.tenant_id))
  if (!f.attested) problems.push(`a survey is recorded with the statement ticked: "${FITMENT_ATTEST}"`)
  if (problems.length) refuse(problems)
  const type = file!.equipment.type
  // Kept in the order of the configuration, and only what this crane is asked and built with.
  const answers = questionsFor(cfg, type).map((q) => ({ id: q.id, yes: f.answers.find((a) => a.id === q.id)!.yes as boolean }))
  const surveyed = { id: '', equipment_number: '', surveyed_on: f.surveyed_on, surveyed_by: '', made, answers, devices: [], note: null, recorded_at: '', recorded_by: '' }
  const devices = devicesOnCrane(cfg, type, surveyed)
    .filter((d) => d.on_crane)
    .map((d) => ({ id: d.device.id, fitted: f.devices.find((x) => x.id === d.device.id)!.fitted as boolean }))
  return asTenant(db, { tenant_id: scope.tenant.tenant_id }, () =>
    insert(db, 'device_fitment', {
      ...owner(scope),
      equipment_id: file!.id,
      surveyed_on: f.surveyed_on,
      surveyed_by: f.surveyed_by.trim(),
      made: made ?? undefined,
      answers: JSON.stringify(answers),
      devices: JSON.stringify(devices),
      note: f.note?.trim() || undefined,
      attestation: FITMENT_ATTEST,
      recorded_by: f.recorded_by,
    }),
  )
}


/** Every set-up and device fault on record (or only those of some cranes, or one set-up or fault). */
export async function loadMobileRecords(db: Db, scope: Scope, o: { equipment_numbers?: string[]; setup_id?: string; fault_id?: string } = {}): Promise<MobileRecords> {
  const tenantId = scope.tenant.tenant_id
  const numbers = o.equipment_numbers ?? null
  return reading(db, { tenant_id: tenantId }, async () => {
    const setups = o.fault_id
      ? []
      : await db.query<Record<string, unknown>>(
          `select s.id::text as id, e.equipment_number, s.site, ${at('s.set_up_at')}, s.set_up_by, s.support, s.mats, s.checks, s.note, ${at('s.recorded_at')}, s.recorded_by,
                  x.id::text as end_id, ${at('x.ended_at')}, x.ended_by, x.note as end_note, x.recorded_by as end_by, g.counterweight_lb, g.mat_length_ft::float8 as mat_length_ft, g.mat_width_ft::float8 as mat_width_ft, g.id::text as figures_id
           from crane_setup s join equipment e on e.tenant_id = s.tenant_id and e.id = s.equipment_id
           left join crane_setup_end x on x.tenant_id = s.tenant_id and x.setup_id = s.id
           left join crane_setup_figures g on g.tenant_id = s.tenant_id and g.setup_id = s.id
           where s.tenant_id = $1 and ($2::text[] is null or e.equipment_number = any($2::text[])) and ($3::text is null or s.id::text = $3)
           order by s.set_up_at, s.recorded_at, s.id`,
          [tenantId, numbers, o.setup_id ?? null],
        )
    const faults = o.setup_id
      ? []
      : await db.query<Record<string, unknown>>(
          `select f.id::text as id, e.equipment_number, f.device, ${at('f.found_at')}, f.what, f.measures, f.reported_by, ${at('f.recorded_at')}, f.recorded_by
           from device_fault f join equipment e on e.tenant_id = f.tenant_id and e.id = f.equipment_id
           where f.tenant_id = $1 and ($2::text[] is null or e.equipment_number = any($2::text[])) and ($3::text is null or f.id::text = $3)
           order by f.found_at, f.recorded_at, f.id`,
          [tenantId, numbers, o.fault_id ?? null],
        )
    const fitments =
      o.setup_id || o.fault_id
        ? []
        : await db.query<Record<string, unknown>>(
            `select ${FITMENT_COLUMNS}, e.equipment_number
             from device_fitment f join equipment e on e.tenant_id = f.tenant_id and e.id = f.equipment_id
             where f.tenant_id = $1 and ($2::text[] is null or e.equipment_number = any($2::text[]))
             order by f.surveyed_on, f.recorded_at, f.id`,
            [tenantId, numbers],
          )
    const updates = faults.length
      ? await db.query<Record<string, unknown>>(
          `select u.id::text as id, u.fault_id::text as fault_id, u.kind, u.happened_on::text as happened_on, u.note, u.by_name, u.by_title, ${at('u.recorded_at')}, u.recorded_by
           from device_fault_update u where u.tenant_id = $1 and u.fault_id::text = any($2::text[]) order by u.happened_on, u.recorded_at, u.id`,
          [tenantId, faults.map((f) => f.id as string)],
        )
      : []
    return {
      time_zone: zoneOf(scope),
      fitments: fitments.map((x) => fitmentRow(x, x.equipment_number as string)),
      setups: setups.map(
        (s): CraneSetup => ({
          id: s.id as string,
          equipment_number: s.equipment_number as string,
          site: s.site as string,
          set_up_at: s.set_up_at as string,
          set_up_by: s.set_up_by as string,
          support: s.support as string,
          mats: (s.mats as string | null) ?? null,
          checks: (s.checks as { id: string; met: boolean; note: string | null }[]).map((c) => ({ id: c.id, met: c.met, note: c.note ?? null })),
          note: (s.note as string | null) ?? null,
          recorded_at: s.recorded_at as string,
          recorded_by: s.recorded_by as string,
          ended: s.end_id ? { id: s.end_id as string, ended_at: s.ended_at as string, ended_by: s.ended_by as string, note: (s.end_note as string | null) ?? null, recorded_by: s.end_by as string } : null,
          figures: s.figures_id ? { counterweight_lb: (s.counterweight_lb as number | null) ?? null, mat_length_ft: (s.mat_length_ft as number | null) ?? null, mat_width_ft: (s.mat_width_ft as number | null) ?? null } : null,
        }),
      ),
      faults: faults.map(
        (f): DeviceFault => ({
          id: f.id as string,
          equipment_number: f.equipment_number as string,
          device: f.device as string,
          found_at: f.found_at as string,
          what: f.what as string,
          measures: (f.measures as string | null) ?? null,
          reported_by: f.reported_by as string,
          recorded_at: f.recorded_at as string,
          recorded_by: f.recorded_by as string,
          updates: updates
            .filter((u) => u.fault_id === f.id)
            .map((u) => ({
              id: u.id as string,
              kind: u.kind as FaultStep,
              happened_on: u.happened_on as string,
              note: u.note as string,
              by_name: u.by_name as string,
              by_title: (u.by_title as string | null) ?? null,
              recorded_at: u.recorded_at as string,
              recorded_by: u.recorded_by as string,
            })),
        }),
      ),
    }
  })
}
