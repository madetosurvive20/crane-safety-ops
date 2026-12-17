import type { Designation, EquipmentFile } from '../compliance/records.ts'
import { inForce } from '../compliance/records.ts'
import type { EquipmentRecords } from '../config/schema.ts'
import { addDays, dateIn, printTime } from '../export/dates.ts'
import type { EquipmentStanding } from './records.ts'

/**
 * Mobile cranes move from site to site, and are set up at each one; and every
 * crane carries safety devices and operational aids that can stop working.
 * What is recorded, and what the records say:
 *
 *   - a set-up: a crane of a type that is set up at each site
 *     (`equipment_records.setups.applies_to`) is set up, at the site it is
 *     assigned to, before it is used there. The set-up says where, when, by
 *     whom, on what support (outriggers fully or partly extended, on rubber,
 *     on crawlers), on what mats, and answers each check met or not met. A
 *     check not met keeps the crane from being used on that set-up until it
 *     is set up again. A set-up ends when the crane is rigged down or moved;
 *   - a device fault: a safety device that does not work keeps the crane from
 *     being used until a person designated to record repairs records the
 *     repair. An operational aid that does not work is recorded with the
 *     temporary alternative measures taken, and is repaired within its number
 *     of days; where parts were ordered within the configured days of the
 *     fault, the window starts when they arrive. Past the window, the board
 *     shows what the company chose (`devices.overdue`).
 *
 * Nothing here decides that a crane may work; the records and the rules do,
 * and each line says which.
 */

export interface SetupCheck {
  id: string
  met: boolean
  note: string | null
}

export interface SetupEnd {
  id: string
  ended_at: string
  ended_by: string
  note: string | null
  recorded_by: string
}

/**
 * The figures of a set-up that a lift plan is checked against: the
 * counterweight on the crane, and the mat under the most loaded outrigger or
 * track. Kept as a record of its own beside the set-up; a set-up recorded
 * before they were kept has none.
 */
export interface SetupFigures {
  counterweight_lb: number | null
  mat_length_ft: number | null
  mat_width_ft: number | null
}

export interface CraneSetup {
  id: string
  equipment_number: string
  site: string
  set_up_at: string
  set_up_by: string
  support: string
  mats: string | null
  checks: SetupCheck[]
  note: string | null
  recorded_at: string
  recorded_by: string
  ended: SetupEnd | null
  figures?: SetupFigures | null
}

export const FAULT_STEPS = ['parts_ordered', 'parts_received', 'repaired'] as const
export type FaultStep = (typeof FAULT_STEPS)[number]
export const FAULT_STEP_TITLES: Readonly<Record<FaultStep, string>> = { parts_ordered: 'Parts ordered', parts_received: 'Parts received', repaired: 'Repaired' }

export interface FaultUpdate {
  id: string
  kind: FaultStep
  happened_on: string
  note: string
  by_name: string
  by_title: string | null
  recorded_at: string
  recorded_by: string
}

export interface DeviceFault {
  id: string
  equipment_number: string
  device: string
  found_at: string
  what: string
  measures: string | null
  reported_by: string
  recorded_at: string
  recorded_by: string
  updates: FaultUpdate[]
}

/**
 * Which devices a crane has, and when it was made, as surveyed on a day. The
 * newest survey on or before a day is the one in force; an earlier one stays
 * on record. `made` is a year, a month (YYYY-MM) or a day, or null when not
 * known.
 */
export interface DeviceFitment {
  id: string
  equipment_number: string
  surveyed_on: string
  surveyed_by: string
  made: string | null
  answers: { id: string; yes: boolean }[]
  devices: { id: string; fitted: boolean }[]
  note: string | null
  recorded_at: string
  recorded_by: string
}

export interface MobileRecords {
  setups: CraneSetup[]
  faults: DeviceFault[]
  fitments?: DeviceFitment[]
  time_zone: string
}

export const noMobileRecords = (time_zone = 'UTC'): MobileRecords => ({ setups: [], faults: [], fitments: [], time_zone })

/** The set-ups and device faults in one crane's file, as the rules here read them. */
export function mobileOfFile(file: EquipmentFile, time_zone: string): MobileRecords {
  const number = file.equipment.number
  return {
    time_zone,
    setups: (file.setups ?? []).map((s) => ({ ...s, equipment_number: number, recorded_at: s.recorded_at ?? '', recorded_by: s.recorded_by ?? '' })),
    faults: (file.device_faults ?? []).map((f) => ({
      ...f,
      equipment_number: number,
      recorded_at: f.recorded_at ?? '',
      recorded_by: f.recorded_by ?? '',
      updates: f.updates.map((u) => ({ ...u, recorded_at: u.recorded_at ?? '', recorded_by: u.recorded_by ?? '' })),
    })),
    fitments: (file.device_fitments ?? []).map((x) => ({ ...x, equipment_number: number, recorded_at: x.recorded_at ?? '', recorded_by: x.recorded_by ?? '' })),
  }
}

const byTime = <T>(key: (x: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)

/** Whether a crane of this type is set up at each site. */
export const setUpAtSites = (cfg: EquipmentRecords, type: string) => Boolean(cfg.setups?.applies_to.includes(type))

/** The checks a set-up of a crane of this type answers. */
export const setupChecksFor = (cfg: EquipmentRecords, type: string) => (cfg.setups?.checks ?? []).filter((c) => !c.applies_to || c.applies_to.includes(type))

/** The devices on a crane of this type. */
export const devicesFor = (cfg: EquipmentRecords, type: string) => (cfg.devices?.list ?? []).filter((d) => !d.applies_to || d.applies_to.includes(type))

/** The questions about how a crane of this type is built. */
export const questionsFor = (cfg: EquipmentRecords, type: string) => (cfg.devices?.questions ?? []).filter((q) => !q.applies_to || q.applies_to.includes(type))

/** The survey of the crane's devices in force at the end of `day`: the newest made that day or before. */
export function fitmentOn(mobile: MobileRecords, equipmentNumber: string, day: string): DeviceFitment | null {
  return (
    (mobile.fitments ?? [])
      .filter((f) => f.equipment_number === equipmentNumber && f.surveyed_on <= day)
      .sort((a, b) => (a.surveyed_on !== b.surveyed_on ? (a.surveyed_on < b.surveyed_on ? -1 : 1) : a.recorded_at < b.recorded_at ? -1 : a.recorded_at > b.recorded_at ? 1 : 0))
      .pop() ?? null
  )
}

const MADE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/

/** Whether `made` is a year, a month or a day that is real and not after `today`. */
export function madeProblem(made: string | null, today: string): string | null {
  if (made === null) return null
  const m = MADE.exec(made)
  if (!m) return 'when it was made is a year (2014), a month (2014-06) or a day (2014-06-30)'
  const month = m[2] ? Number(m[2]) : 1
  const dayOf = m[3] ? Number(m[3]) : 1
  const d = new Date(Date.UTC(Number(m[1]), month - 1, dayOf))
  if (Number(m[1]) < 1900 || month < 1 || month > 12 || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== dayOf) return `${made} is not a real date`
  if (made > today.slice(0, made.length)) return 'a crane is made before it is surveyed'
  return null
}

/**
 * Whether a crane made in `made` may have been made after `date`. Read
 * cautiously: a crane made in 2011 may have been made after November 8,
 * 2011, and one whose making is not on record may have been made after any
 * day, so the rule for the newer cranes is applied to it.
 */
export function mayBeMadeAfter(made: string | null, date: string): boolean {
  if (made === null) return true
  const m = MADE.exec(made)
  if (!m) return true
  const y = Number(m[1])
  const last = m[3] ? made : m[2] ? new Date(Date.UTC(y, Number(m[2]), 0)).toISOString().slice(0, 10) : `${y}-12-31`
  return last > date
}

export interface DeviceOnCrane {
  device: NonNullable<EquipmentRecords['devices']>['list'][number]
  /** The crane is built with it: its question, if it has one, is answered yes. */
  on_crane: boolean
  /** The rule requires it fitted on this crane. */
  required: boolean
  /** Whether the survey records it fitted; null where it is not on the crane. */
  fitted: boolean | null
}

const longDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

/** Each device of a crane of this type, read against a survey of the crane. */
export function devicesOnCrane(cfg: EquipmentRecords, type: string, fitment: DeviceFitment | null): DeviceOnCrane[] {
  const yes = (q: string) => fitment?.answers.find((a) => a.id === q)?.yes === true
  const no = (q: string) => fitment?.answers.find((a) => a.id === q)?.yes === false
  return devicesFor(cfg, type).map((device) => {
    const on_crane = !device.only_if || yes(device.only_if)
    const required =
      on_crane &&
      (!device.required ||
        device.required.some(
          (r) =>
            (!r.applies_to || r.applies_to.includes(type)) &&
            (!r.made_after || mayBeMadeAfter(fitment?.made ?? null, r.made_after)) &&
            (!r.if || yes(r.if)) &&
            (!r.unless || no(r.unless)),
        ))
    const listed = fitment?.devices.find((d) => d.id === device.id)
    return { device, on_crane, required, fitted: on_crane ? (listed?.fitted ?? null) : null }
  })
}

/** What is wrong with a survey of a crane's devices before it is recorded. */
export function fitmentProblems(
  cfg: EquipmentRecords,
  type: string | null,
  f: { surveyed_on: string; surveyed_by: string; made: string | null; answers: { id: string; yes: boolean | null }[]; devices: { id: string; fitted: boolean | null }[]; today: string },
  designations: Designation[],
): string[] {
  if (!cfg.devices) return ['this line of work keeps no device records']
  if (type === null) return ['there is no such crane']
  if (!devicesFor(cfg, type).length) return ['no devices are kept for a crane of this type']
  const problems: string[] = []
  if (!f.surveyed_by?.trim()) problems.push('say who surveyed the crane')
  if (f.surveyed_on > f.today) problems.push('a survey is recorded once it is made, not before')
  const made = madeProblem(f.made, f.today)
  if (made) problems.push(made)
  const questions = questionsFor(cfg, type)
  for (const q of questions) {
    const a = f.answers.find((x) => x.id === q.id)
    if (!a || a.yes === null) problems.push(`"${q.text}" is answered yes or no`)
  }
  for (const a of f.answers) if (!questions.some((q) => q.id === a.id)) problems.push(`"${a.id}" is not one of the questions for this crane`)
  const answered = { id: '', equipment_number: '', surveyed_on: f.surveyed_on, surveyed_by: '', made: f.made, note: null, recorded_at: '', recorded_by: '', devices: [], answers: f.answers.filter((a): a is { id: string; yes: boolean } => a.yes !== null) }
  for (const d of devicesOnCrane(cfg, type, answered)) {
    const a = f.devices.find((x) => x.id === d.device.id)
    if (d.on_crane && (!a || a.fitted === null)) problems.push(`${d.device.title} is answered fitted or not fitted`)
  }
  for (const a of f.devices) if (!devicesFor(cfg, type).some((d) => d.id === a.id)) problems.push(`"${a.id}" is not one of the devices of this crane's type`)
  const by = cfg.devices.repaired_by
  if (f.surveyed_by?.trim() && !designations.some((d) => by.includes(d.kind) && d.person_name === f.surveyed_by.trim() && inForce(d, f.surveyed_on))) {
    problems.push(`a survey of the devices is made by a person designated, on the day, as one of: ${by.map((k) => k.replaceAll('_', ' ')).join(' or ')}, and ${f.surveyed_by.trim()} is not designated so on ${f.surveyed_on}`)
  }
  return problems
}

export interface FitmentStanding {
  fitment: FitmentLine['fitment']
  lines: FitmentLine[]
}
interface FitmentLine {
  fitment: DeviceFitment | null
  level: 'stop' | 'todo' | 'note'
  text: string
}

/** What the survey of a crane's devices says about using it on `day`. */
export function fitmentStanding(cfg: EquipmentRecords, mobile: MobileRecords, equipmentNumber: string, type: string, day: string): FitmentStanding {
  const devices = cfg.devices!
  const fitment = fitmentOn(mobile, equipmentNumber, day)
  if (!devicesFor(cfg, type).length) return { fitment, lines: [] }
  if (!fitment) {
    return {
      fitment,
      lines: [
        {
          fitment,
          level: devices.fitment_missing,
          text: `Which safety devices and operational aids it has, and when it was made, are not on record, so the records cannot show that it has each one the rules require; a person designated to record repairs surveys it (${devices.authority}).`,
        },
      ],
    }
  }
  const lines: FitmentLine[] = []
  const madeWords = fitment.made ? `made ${fitment.made}` : 'when it was made not on record'
  for (const d of devicesOnCrane(cfg, type, fitment)) {
    if (!d.on_crane || d.fitted !== false) continue
    const authority = d.device.authority ?? devices.authority
    if (d.required) {
      const dated = d.device.required?.find((r) => r.made_after && (!r.applies_to || r.applies_to.includes(type)))
      const why = dated && fitment.made === null ? ' When it was made is not on record, so it is read as made after the date the rule names.' : ''
      lines.push({ fitment, level: 'stop', text: `${d.device.title} is required on this crane and is recorded as not fitted (survey of ${fitment.surveyed_on} by ${fitment.surveyed_by}; ${madeWords}). It is not used until it is fitted (${authority}).${why}` })
    } else if (d.device.not_required_note) {
      lines.push({ fitment, level: 'note', text: `${d.device.title}: not fitted, and not required on it (${madeWords}). ${d.device.not_required_note.trim().replace(/[.\s]*$/, '.')}` })
    }
  }
  return { fitment, lines }
}

/** Whether the crane's survey says it does not have this device. */
export function notOnCrane(cfg: EquipmentRecords, mobile: MobileRecords, equipmentNumber: string, type: string, deviceId: string, day: string): DeviceFitment | null {
  const fitment = fitmentOn(mobile, equipmentNumber, day)
  if (!fitment) return null
  const d = devicesOnCrane(cfg, type, fitment).find((x) => x.device.id === deviceId)
  return d && (!d.on_crane || d.fitted === false) ? fitment : null
}

/** The crane's set-up in place at the end of `day`: the newest made that day or before and not ended by then. */
export function setupOn(mobile: MobileRecords, equipmentNumber: string, day: string): CraneSetup | null {
  return (
    mobile.setups
      .filter((s) => s.equipment_number === equipmentNumber && dateIn(mobile.time_zone, s.set_up_at) <= day)
      .filter((s) => !s.ended || dateIn(mobile.time_zone, s.ended.ended_at) > day)
      .sort(byTime((s) => s.set_up_at))
      .pop() ?? null
  )
}

/** The same site, whatever the case and spacing. */
export const sameSite = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').trim().toLowerCase().replace(/\s+/g, ' ') === (b ?? '').trim().toLowerCase().replace(/\s+/g, ' ')

/** What is wrong with a set-up before it is recorded. A check not met is recorded, not refused: it is what the record is for. */
export function setupProblems(
  cfg: EquipmentRecords,
  type: string | null,
  s: {
    site: string
    set_up_by: string
    support: string
    checks: { id: string; met: boolean | null; note?: string | null }[]
    set_up_on: string
    today: string
    counterweight_lb?: number | null
    mat_length_ft?: number | null
    mat_width_ft?: number | null
  },
): string[] {
  const set = cfg.setups
  if (!set) return ['this line of work keeps no set-up records']
  if (type === null) return ['there is no such crane']
  if (!set.applies_to.includes(type)) return ['a crane of this type is not set up at each site']
  const problems: string[] = []
  if (!s.site?.trim()) problems.push('a set-up says the site')
  if (!s.set_up_by?.trim()) problems.push('a set-up says who set the crane up')
  if (!set.supports.some((x) => x.id === s.support)) problems.push(`a set-up says what the crane stands on: ${set.supports.map((x) => x.title.toLowerCase()).join(', ')}`)
  if (s.set_up_on > s.today) problems.push('a set-up is recorded once it is made, not before')
  for (const c of setupChecksFor(cfg, type)) {
    const answer = s.checks.find((x) => x.id === c.id)
    if (!answer || answer.met === null) problems.push(`"${c.label}" is answered met or not met`)
    else if (!answer.met && !answer.note?.trim()) problems.push(`"${c.label}" is not met, so the set-up says why`)
  }
  for (const x of s.checks) if (!setupChecksFor(cfg, type).some((c) => c.id === x.id)) problems.push(`"${x.id}" is not one of the set-up checks`)
  const cw = s.counterweight_lb
  if (cw !== undefined && cw !== null && !(Number.isInteger(cw) && cw >= 0 && cw <= 10_000_000)) problems.push('the counterweight is a whole number of pounds, 0 where the crane carries none')
  const hasLength = s.mat_length_ft !== undefined && s.mat_length_ft !== null
  const hasWidth = s.mat_width_ft !== undefined && s.mat_width_ft !== null
  if (hasLength !== hasWidth) problems.push('a mat is given by its length and its width')
  for (const [label, v] of [['length', s.mat_length_ft], ['width', s.mat_width_ft]] as const) {
    if (v !== undefined && v !== null && !(Number.isFinite(v) && v > 0 && v <= 200)) problems.push(`the mat's ${label} is in feet, more than 0 and at most 200`)
  }
  return problems
}

export interface SetupStanding {
  /** The set-up in place at the end of the day, or null when none is. */
  setup: CraneSetup | null
  /** stop: a check not met; todo: assigned with no set-up in place, or set up at another site; null: nothing to say. */
  level: 'stop' | 'todo' | null
  text: string | null
}

/** Where a crane that is set up at each site stands on its set-up on `day`, for the site it is assigned to (null when it is not assigned). */
export function setupStanding(cfg: EquipmentRecords, mobile: MobileRecords, equipmentNumber: string, type: string, day: string, assignedSite: string | null | undefined): SetupStanding {
  const setup = setupOn(mobile, equipmentNumber, day)
  const set = cfg.setups!
  const authority = set.authority
  if (setup) {
    const missed = setup.checks.filter((c) => !c.met)
    if (missed.length) {
      const labels = missed.map((c) => `${setupChecksFor(cfg, type).find((x) => x.id === c.id)?.label ?? c.id}${c.note ? ` (${c.note})` : ''}`)
      return { setup, level: 'stop', text: `Set up at ${setup.site} ${printTime(setup.set_up_at, mobile.time_zone)} by ${setup.set_up_by} with ${missed.length === 1 ? 'a check' : `${missed.length} checks`} not met: ${labels.join('; ')}. It is not to be used on this set-up; set it up again once ${missed.length === 1 ? 'it is' : 'they are'} met (${authority}).` }
    }
  }
  if (assignedSite === undefined) return { setup, level: null, text: null }
  if (!setup) return { setup, level: 'todo', text: `No set-up on record${assignedSite ? ` at ${assignedSite}` : ''}; the crane is set up, and each check recorded, before it is used there (${authority}).` }
  if (assignedSite && !sameSite(setup.site, assignedSite)) {
    return { setup, level: 'todo', text: `Assigned at ${assignedSite} but set up at ${setup.site}; it is set up at ${assignedSite}, and each check recorded, before it is used there (${authority}).` }
  }
  return { setup, level: null, text: null }
}

export interface FaultState {
  fault: DeviceFault
  device_title: string
  kind: 'safety_device' | 'operational_aid'
  /** open: not repaired by the end of the day. */
  open: boolean
  /** For an operational aid: the last day of the repair window, or null while it waits on parts ordered in time. */
  repair_by: string | null
  /** Days left in the window (negative once past it); null when there is no window. */
  days_left: number | null
  waiting_on_parts: boolean
  repaired: FaultUpdate | null
}

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)

/** Where a device fault stands at the end of `day`. */
export function faultState(cfg: EquipmentRecords, mobile: MobileRecords, fault: DeviceFault, day: string): FaultState {
  const device = cfg.devices?.list.find((d) => d.id === fault.device)
  const kind = device?.kind ?? 'safety_device'
  const done = (k: FaultStep) => fault.updates.find((u) => u.kind === k && u.happened_on <= day) ?? null
  const repaired = done('repaired')
  const base = { fault, device_title: device?.title ?? fault.device, kind, open: !repaired, repaired }
  if (kind === 'safety_device' || !device?.repair_within_days) return { ...base, repair_by: null, days_left: null, waiting_on_parts: false }
  // The rule's own words (1926.1416(d) and (e); 1926.1435(e)(5) and (6)): repaired within the
  // window of the fault; where the parts were ordered within 7 days of it and arrive too late
  // to finish in the window, within 7 days of their arrival. So the later of the two, and
  // while parts ordered in time are awaited past the window, no day yet.
  const found = dateIn(mobile.time_zone, fault.found_at)
  const ordered = done('parts_ordered')
  const inTime = ordered && daysBetween(found, ordered.happened_on) <= (cfg.devices?.parts_order_days ?? 7)
  const received = done('parts_received')
  const window = addDays(found, device.repair_within_days)
  if (inTime && !received && day > window) return { ...base, repair_by: null, days_left: null, waiting_on_parts: true }
  const afterParts = inTime && received ? addDays(received.happened_on, cfg.devices?.after_parts_days ?? 7) : window
  const repair_by = afterParts > window ? afterParts : window
  return { ...base, repair_by, days_left: daysBetween(day, repair_by), waiting_on_parts: false }
}

/** The faults on a crane not repaired by the end of `day`, found that day or before. Oldest first. */
export function openFaults(cfg: EquipmentRecords, mobile: MobileRecords, equipmentNumber: string, day: string): FaultState[] {
  return mobile.faults
    .filter((f) => f.equipment_number === equipmentNumber && dateIn(mobile.time_zone, f.found_at) <= day)
    .sort(byTime((f) => f.found_at))
    .map((f) => faultState(cfg, mobile, f, day))
    .filter((s) => s.open)
}

/** What is wrong with a device fault before it is recorded. */
export function faultProblems(cfg: EquipmentRecords, type: string | null, f: { device: string; what: string; measures?: string | null; reported_by: string; found_on: string; today: string }): string[] {
  if (!cfg.devices) return ['this line of work keeps no device records']
  if (type === null) return ['there is no such crane']
  const device = devicesFor(cfg, type).find((d) => d.id === f.device)
  const problems: string[] = []
  if (!device) problems.push('choose one of the devices on this crane')
  if (!f.what?.trim()) problems.push('say what is wrong with it')
  if (!f.reported_by?.trim()) problems.push('say who found it')
  if (f.found_on > f.today) problems.push('a fault is recorded once it is found, not before')
  if (device?.kind === 'operational_aid' && !f.measures?.trim()) problems.push(`while ${device.title.toLowerCase()} does not work, temporary alternative measures are taken; say what they are (${device.authority ?? cfg.devices.authority})`)
  return problems
}

/** What is wrong with a step on a fault before it is recorded. A repair is recorded by a person designated to, that day. */
export function faultStepProblems(
  cfg: EquipmentRecords,
  mobile: MobileRecords,
  fault: DeviceFault | undefined,
  u: { kind: string; happened_on: string; note: string; by_name: string; today: string },
  designations: Designation[],
): string[] {
  if (!fault) return ['there is no such device fault']
  const problems: string[] = []
  const kind = u.kind as FaultStep
  if (!FAULT_STEPS.includes(kind)) return ['a step is parts ordered, parts received, or repaired']
  const state = faultState(cfg, mobile, fault, u.today)
  if (!state.open) problems.push(`it was already repaired, by ${state.repaired!.by_name}`)
  if (fault.updates.some((x) => x.kind === kind)) problems.push(`"${FAULT_STEP_TITLES[kind].toLowerCase()}" is already on record for it`)
  if (!u.note?.trim()) problems.push(kind === 'repaired' ? 'a repair says what was done' : 'say what was ordered or received, and from whom')
  if (u.happened_on > u.today) problems.push('a step is recorded once it has happened, not before')
  if (u.happened_on < dateIn(mobile.time_zone, fault.found_at)) problems.push('a step comes after the fault was found')
  if (kind === 'parts_received' && !fault.updates.some((x) => x.kind === 'parts_ordered')) problems.push('parts are received after they are on record as ordered')
  if (kind === 'parts_ordered' && state.kind !== 'operational_aid') problems.push('a safety device is repaired before the crane is used; ordering parts does not change that, so it is not recorded as a step')
  if (kind === 'repaired') {
    const by = cfg.devices?.repaired_by ?? []
    if (!designations.some((d) => by.includes(d.kind) && d.person_name === u.by_name && inForce(d, u.happened_on))) {
      problems.push(`a repair is recorded by a person designated, on the day, as one of: ${by.map((k) => k.replaceAll('_', ' ')).join(' or ')}, and ${u.by_name} is not designated so on ${u.happened_on}`)
    }
  }
  return problems
}

/** Whether `name` may record a repair on `day`. */
export const mayRecordRepairs = (cfg: EquipmentRecords, name: string, day: string, designations: Designation[]) =>
  designations.some((d) => (cfg.devices?.repaired_by ?? []).includes(d.kind) && d.person_name === name && inForce(d, day))

/** One line about an open fault, and how serious it is. */
export function faultLine(cfg: EquipmentRecords, s: FaultState, timeZone: string): { level: 'stop' | 'todo'; text: string } {
  const device = cfg.devices!.list.find((d) => d.id === s.fault.device)
  const authority = device?.authority ?? cfg.devices!.authority
  const bare = (t: string) => t.trim().replace(/[.\s]+$/, '')
  const found = `${s.device_title} not working since ${printTime(s.fault.found_at, timeZone)} (found by ${s.fault.reported_by}): "${bare(s.fault.what)}"`
  if (s.kind === 'safety_device') return { level: 'stop', text: `${found}. A safety device that does not work is repaired before the crane is used (${authority}).` }
  const measures = s.fault.measures ? ` Temporary alternative measures: ${bare(s.fault.measures)}.` : ''
  const ordered = s.fault.updates.find((u) => u.kind === 'parts_ordered')
  if (s.waiting_on_parts) return { level: 'todo', text: `${found}.${measures} Parts ordered ${ordered?.happened_on ?? ''}, not yet received, past the ${device?.repair_within_days}-day window; it is repaired within ${cfg.devices!.after_parts_days} days of their arrival (${authority}).` }
  const left = s.days_left!
  if (left < 0) {
    const over = -left
    return {
      level: cfg.devices!.overdue,
      text: `${found}.${measures} Its repair was due by ${s.repair_by}, ${over} day${over === 1 ? '' : 's'} ago (${authority}).${cfg.devices!.overdue === 'stop' ? ' By the company procedure, the crane is not used until it is repaired.' : ''}`,
    }
  }
  return { level: 'todo', text: `${found}.${measures} To be repaired by ${s.repair_by}, ${left === 0 ? 'today' : `${left} day${left === 1 ? '' : 's'} from now`} (${authority}).` }
}

/**
 * The crane's standing with its set-up and device faults added: a set-up
 * check not met, a safety device not working, or an operational aid past its
 * repair window (where the company stops the crane for it) is a reason it is
 * not to be used; an operational aid within its window is a notice.
 */
export function withMobileRecords(
  cfg: EquipmentRecords,
  standing: EquipmentStanding,
  mobile: MobileRecords,
  equipmentNumber: string,
  type: string,
  day: string,
  assignedSite: string | null | undefined,
): { standing: EquipmentStanding; setup: SetupStanding | null; faults: FaultState[]; fitment: FitmentStanding | null } {
  const setup = cfg.setups && setUpAtSites(cfg, type) ? setupStanding(cfg, mobile, equipmentNumber, type, day, assignedSite) : null
  const faults = cfg.devices ? openFaults(cfg, mobile, equipmentNumber, day) : []
  const fitted = cfg.devices ? fitmentStanding(cfg, mobile, equipmentNumber, type, day) : null
  const blocks = [...standing.blocks]
  const notices = [...standing.notices]
  if (setup?.level === 'stop') blocks.push({ kind: 'setup', text: setup.text! })
  for (const l of fitted?.lines ?? []) {
    if (l.level === 'stop') blocks.push({ kind: 'device', text: l.text })
    else notices.push({ kind: l.level === 'note' ? 'device_note' : 'device', text: l.text })
  }
  for (const f of faults) {
    const line = faultLine(cfg, f, mobile.time_zone)
    const survey = notOnCrane(cfg, mobile, equipmentNumber, type, f.fault.device, day)
    const text = survey ? `${line.text} The survey of ${survey.surveyed_on} records the crane without this device; one of the two records is wrong, and the crane is surveyed again.` : line.text
    if (line.level === 'stop') blocks.push({ kind: 'device', text })
    else notices.push({ kind: 'device', text })
  }
  if (blocks.length === standing.blocks.length && notices.length === standing.notices.length) return { standing, setup, faults, fitment: fitted }
  return {
    standing: { ...standing, usable: blocks.length === 0, blocks, notices, reasons: blocks.map((b) => b.text), notes: notices.map((n) => n.text) },
    setup,
    faults,
    fitment: fitted,
  }
}
