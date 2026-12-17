import { z } from 'zod'
import type { Establishment } from '../../config/schema.ts'
import { addDays, dateIn } from '../../export/dates.ts'
import { textPdf } from '../../export/pdf.ts'
import type { FieldValue, IncidentRecord } from '../../incidents/record.ts'
import { type AdapterInput, type AdapterOutput, type ComplianceAdapter, ExportError } from '../adapter.ts'

/**
 * OSHA injury and illness recordkeeping (29 CFR Part 1904): Form 300, the
 * Log of Work-Related Injuries and Illnesses; Form 301, the Injury and
 * Illness Incident Report; and Form 300A, the Summary of Work-Related
 * Injuries and Illnesses.
 *
 * The output carries the same information as the official forms, in their
 * column letters and item numbers, as data files and as a plain printable
 * equivalent. It is not the official form artwork, it does not decide whether
 * a case is recordable (that is the tier the contractor chose), and it does
 * not submit anything to OSHA.
 *
 * One log per establishment (29 CFR 1904.30). Where the tenant lists its
 * establishments, each export is for one of them, and holds that
 * establishment's cases alone, numbered on its own log. A case is placed by
 * the establishment its report says the worker is linked to (1904.30(b)(3)),
 * or else by its job site. A recordable case of the year that cannot be
 * placed refuses the export: a case left off every log is the error this
 * exists to prevent. Where the tenant lists none, the log holds every
 * recordable case of the year and says it was not checked.
 *
 * The 300A totals the same log. It is printed unsigned: a company executive
 * certifies it (1904.32(b)(3)), never the software. The summary of a year is
 * made only once that year is over.
 */

type Fields = Record<string, FieldValue>
const str = (v: FieldValue | undefined) => (typeof v === 'string' ? v.trim() : v === null || v === undefined ? '' : String(v))
const num = (v: FieldValue | undefined) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0)
const yes = (v: FieldValue | undefined) => v === true
const mmdd = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}`
const usDate = (iso: string) => (iso ? `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}` : '')
const clock = (iso: string) => iso.slice(11, 16)

/** Severity tiers that put a case on the log. Near misses and first-aid cases are not recordable. */
const RECORDABLE_TIERS = ['recordable', 'lost_time', 'serious_injury_or_fatality']
/** 29 CFR 1904.7(b)(3)(vii): counting may stop at 180 days. */
const DAY_CAP = 180

const INJURY_TYPE_COLUMNS = [
  ['injury', 'M1', 'Injury'],
  ['skin_disorder', 'M2', 'Skin disorder'],
  ['respiratory_condition', 'M3', 'Respiratory condition'],
  ['poisoning', 'M4', 'Poisoning'],
  ['hearing_loss', 'M5', 'Hearing loss'],
  ['other_illness', 'M6', 'All other illnesses'],
] as const

interface Case {
  case_number: string
  record: IncidentRecord
  f: Fields
  classification: 'G' | 'H' | 'I' | 'J'
}

/**
 * Form 300, column by column: the official column, its official heading, the
 * incident field(s) it is filled from, and how.
 */
export const OSHA_300_COLUMNS: { column: string; official_label: string; from: string[]; value: (c: Case) => string }[] = [
  { column: 'A', official_label: 'Case no.', from: ['(assigned)'], value: (c) => c.case_number },
  { column: 'B', official_label: "Employee's name", from: ['employee_name', 'privacy_case'], value: (c) => (yes(c.f.privacy_case) ? 'Privacy Case' : str(c.f.employee_name)) },
  { column: 'C', official_label: 'Job title (e.g., Welder)', from: ['job_title'], value: (c) => str(c.f.job_title) },
  { column: 'D', official_label: 'Date of injury or onset of illness (mo./day)', from: ['occurred_at'], value: (c) => mmdd(str(c.f.occurred_at)) },
  { column: 'E', official_label: 'Where the event occurred (e.g., Loading dock north end)', from: ['job_site', 'location_detail'], value: (c) => [str(c.f.job_site), str(c.f.location_detail)].filter(Boolean).join(', ') },
  {
    column: 'F',
    official_label: 'Describe injury or illness, parts of body affected, and object/substance that directly injured or made person ill',
    from: ['injury_description', 'harmful_object'],
    value: (c) => `${str(c.f.injury_description)}; ${str(c.f.harmful_object)}`,
  },
  { column: 'G', official_label: 'Death', from: ['fatality'], value: (c) => (c.classification === 'G' ? 'X' : '') },
  { column: 'H', official_label: 'Days away from work', from: ['days_away'], value: (c) => (c.classification === 'H' ? 'X' : '') },
  { column: 'I', official_label: 'Job transfer or restriction', from: ['days_restricted'], value: (c) => (c.classification === 'I' ? 'X' : '') },
  { column: 'J', official_label: 'Other recordable cases', from: ['severity'], value: (c) => (c.classification === 'J' ? 'X' : '') },
  { column: 'K', official_label: 'Away from work (days)', from: ['days_away'], value: (c) => String(Math.min(num(c.f.days_away), DAY_CAP)) },
  { column: 'L', official_label: 'On job transfer or restriction (days)', from: ['days_restricted'], value: (c) => String(Math.min(num(c.f.days_restricted), DAY_CAP)) },
  ...INJURY_TYPE_COLUMNS.map(([id, column, label]) => ({
    column,
    official_label: label,
    from: ['injury_type'],
    value: (c: Case) => (c.f.injury_type === id ? 'X' : ''),
  })),
]

interface Extra {
  completed_by: { name: string; title: string; phone: string }
  generated_on: string
}

/** Form 301, item by item. */
export const OSHA_301_ITEMS: { item: string; official_label: string; from: string[]; value: (c: Case, x: Extra) => string }[] = [
  { item: '1', official_label: 'Full name', from: ['employee_name'], value: (c) => str(c.f.employee_name) },
  { item: '2', official_label: 'Street, City, State, ZIP', from: ['employee_street', 'employee_city', 'employee_state', 'employee_zip'], value: (c) => `${str(c.f.employee_street)}, ${str(c.f.employee_city)}, ${str(c.f.employee_state)} ${str(c.f.employee_zip)}` },
  { item: '3', official_label: 'Date of birth', from: ['employee_date_of_birth'], value: (c) => usDate(str(c.f.employee_date_of_birth)) },
  { item: '4', official_label: 'Date hired', from: ['employee_date_hired'], value: (c) => usDate(str(c.f.employee_date_hired)) },
  { item: '5', official_label: 'Male / Female', from: ['employee_sex'], value: (c) => (c.f.employee_sex === 'male' ? 'Male' : c.f.employee_sex === 'female' ? 'Female' : '') },
  { item: '6', official_label: 'Name of physician or other health care professional', from: ['physician_name'], value: (c) => str(c.f.physician_name) },
  { item: '7', official_label: 'If treatment was given away from the worksite, where was it given? (Facility; Street, City, State, ZIP)', from: ['treatment_facility', 'treatment_facility_address'], value: (c) => [str(c.f.treatment_facility), str(c.f.treatment_facility_address)].filter(Boolean).join('; ') },
  { item: '8', official_label: 'Was employee treated in an emergency room?', from: ['treated_in_emergency_room'], value: (c) => (yes(c.f.treated_in_emergency_room) ? 'Yes' : 'No') },
  { item: '9', official_label: 'Was employee hospitalized overnight as an in-patient?', from: ['hospitalized_overnight'], value: (c) => (yes(c.f.hospitalized_overnight) ? 'Yes' : 'No') },
  { item: '10', official_label: 'Case number from the Log', from: ['(assigned)'], value: (c) => c.case_number },
  { item: '11', official_label: 'Date of injury or illness', from: ['occurred_at'], value: (c) => usDate(str(c.f.occurred_at)) },
  { item: '12', official_label: 'Time employee began work', from: ['time_began_work'], value: (c) => str(c.f.time_began_work) },
  { item: '13', official_label: 'Time of event (or check if time cannot be determined)', from: ['occurred_at', 'event_time_unknown'], value: (c) => (yes(c.f.event_time_unknown) ? 'Time cannot be determined' : clock(str(c.f.occurred_at))) },
  { item: '14', official_label: 'What was the employee doing just before the incident occurred?', from: ['activity_before'], value: (c) => str(c.f.activity_before) },
  { item: '15', official_label: 'What happened?', from: ['description'], value: (c) => str(c.f.description) },
  { item: '16', official_label: 'What was the injury or illness?', from: ['injury_description'], value: (c) => str(c.f.injury_description) },
  { item: '17', official_label: 'What object or substance directly harmed the employee?', from: ['harmful_object'], value: (c) => str(c.f.harmful_object) },
  { item: '18', official_label: 'If the employee died, when did death occur? Date of death', from: ['fatality', 'date_of_death'], value: (c) => (yes(c.f.fatality) ? usDate(str(c.f.date_of_death)) : '') },
  { item: 'Completed by', official_label: 'Completed by', from: ['(export option)'], value: (_c, x) => x.completed_by.name },
  { item: 'Title', official_label: 'Title', from: ['(export option)'], value: (_c, x) => x.completed_by.title },
  { item: 'Phone', official_label: 'Phone', from: ['(export option)'], value: (_c, x) => x.completed_by.phone },
  { item: 'Date', official_label: 'Date', from: ['(export date)'], value: (_c, x) => usDate(x.generated_on) },
]

const year = z.number().int().min(2000).max(2100)
const person = z.strictObject({ name: z.string().min(1), title: z.string().min(1), phone: z.string().min(7) })
const Options = z.strictObject({
  year,
  /** Which of the tenant's establishments, by id. Required where the tenant lists its establishments. */
  establishment_id: z.string().min(1).optional(),
  /** Where the tenant lists none: the establishment as the log is headed. */
  establishment: z.strictObject({ name: z.string().min(1), city: z.string().min(1), state: z.string().length(2) }).optional(),
  completed_by: person,
  /** The date written on the forms; defaults to today. */
  generated_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
})
const SummaryOptions = z.strictObject({
  year,
  establishment_id: z.string().min(1),
  /** From payroll, which the platform does not hold. */
  annual_average_employees: z.number().int().min(0),
  total_hours_worked: z.number().int().min(0),
  /** The most employees at the establishment at any one time in the year, to say whether an electronic submission is due. */
  peak_employees: z.number().int().min(0).optional(),
  /** Printed under the certification, which stays unsigned. */
  company_executive: person.optional(),
  generated_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
})

/** The log an export is for: one of the tenant's establishments, or, where it lists none, a heading only. */
interface Log {
  name: string
  city: string
  state: string
  establishment: Establishment | null
  /** For file names: the establishment's id, or nothing. */
  suffix: string
  notes: string[]
}

const siteKey = (name: string) => name.trim().toLowerCase()

function logFor(input: AdapterInput, o: { establishment_id?: string; establishment?: { name: string; city: string; state: string } }, year: number): Log {
  const listed = input.tenant.establishments
  if (!listed.length) {
    if (o.establishment_id) throw new ExportError('invalid_options', `The tenant lists no establishments, so there is no "${o.establishment_id}". List them in the tenant file, or head the log with "establishment".`)
    if (!o.establishment) throw new ExportError('invalid_options', 'The export needs the year, the establishment and who completed it.', ['establishment: Required'])
    return {
      ...o.establishment,
      establishment: null,
      suffix: '',
      notes: ['Not checked against 29 CFR 1904.30: the tenant lists no establishments, so this log holds every recordable case of the year, wherever it happened. An employer with more than one establishment lists them in the tenant file, and each gets its own log.'],
    }
  }
  if (o.establishment) throw new ExportError('invalid_options', 'This tenant lists its establishments: name one by establishment_id, so that the log holds that establishment\'s cases alone (29 CFR 1904.30).')
  const e = listed.find((x) => x.id === o.establishment_id)
  if (!e) throw new ExportError('invalid_options', `${o.establishment_id ? `"${o.establishment_id}" is not one of this tenant's establishments` : 'Name the establishment by establishment_id'} (it has: ${listed.map((x) => x.id).join(', ')}).`)
  const notes = [
    e.log === 'short_term_sites'
      ? `One log for the short-term sites ${e.job_sites.map((x) => x.name).join('; ') || '(none listed)'} (29 CFR 1904.30(b)(1)). Holds their cases alone.`
      : `The log of ${e.name} alone (29 CFR 1904.30(a)).`,
    "A case is on this log because its report names this establishment as the one the worker is linked to, or else because its job site is this establishment's (29 CFR 1904.30(b)(3)). Where a worker is linked to another of the employer's establishments, the report says so.",
  ]
  // The rule turns on what is expected. A short-term site that has run a year is a question for the employer, not an answer for the software.
  const end = `${year}-12-31` < dateIn(input.tenant.time_zone ?? 'UTC', input.generated_at) ? `${year}-12-31` : dateIn(input.tenant.time_zone ?? 'UTC', input.generated_at)
  for (const site of e.job_sites) {
    if (site.expected === 'under_a_year' && site.started_on && addDays(site.started_on, 365) <= end) {
      notes.push(`${site.name} began on ${site.started_on} and had run a year by ${addDays(site.started_on, 365)}. If it is now expected to run a year or longer, it keeps its own log (29 CFR 1904.30(a)): give it an establishment of its own in the tenant file.`)
    }
  }
  return { name: e.name, city: e.city, state: e.state, establishment: e, suffix: `-${e.id}`, notes }
}

const REQUIRED_300 = ['job_title', 'occurred_at', 'job_site', 'injury_description', 'harmful_object', 'injury_type']
const REQUIRED_301 = [...REQUIRED_300, 'employee_name', 'employee_street', 'employee_city', 'employee_state', 'employee_zip', 'employee_date_of_birth', 'employee_date_hired', 'employee_sex', 'time_began_work', 'activity_before', 'description']

function classify(f: Fields): Case['classification'] {
  // The single most serious outcome, in the form's own order.
  if (yes(f.fatality)) return 'G'
  if (num(f.days_away) > 0) return 'H'
  if (num(f.days_restricted) > 0) return 'I'
  return 'J'
}

function casesFor(input: AdapterInput, formatId: string, year: number, log: Log) {
  const label = (id: string) => input.vertical.incidents.required_intake_fields.find((x) => x.id === id)?.label ?? id
  const excluded: AdapterOutput['excluded'] = []
  const problems: string[] = []
  const kept: IncidentRecord[] = []
  const listed = input.tenant.establishments
  const unplaced: string[] = []
  for (const record of input.incidents) {
    const f = record.fields
    if (!RECORDABLE_TIERS.includes(str(f.severity))) {
      excluded.push({ record_id: record.id, reason: `severity "${str(f.severity)}" is not a recordable case` })
    } else if (str(f.occurred_at).slice(0, 4) !== String(year)) {
      excluded.push({ record_id: record.id, reason: `occurred in ${str(f.occurred_at).slice(0, 4)}, not ${year}` })
    } else if (log.establishment) {
      const what = `"${str(f.title)}" (${record.id})`
      const home = str(f.home_establishment)
      const site = str(f.job_site)
      const placed = home ? listed.find((e) => e.id === home) : listed.find((e) => e.job_sites.some((x) => siteKey(x.name) === siteKey(site)))
      if (!placed) {
        unplaced.push(
          home
            ? `${what}: "${label('home_establishment')}" names "${home}", which is not one of this employer's establishments (it has: ${listed.map((e) => e.id).join(', ')})`
            : `${what}: the job site "${site}" is on no establishment's log; add it to one in the tenant file`,
        )
      } else if (placed.id !== log.establishment.id) excluded.push({ record_id: record.id, reason: `on the log of ${placed.name}` })
      else kept.push(record)
    } else kept.push(record)
  }
  if (unplaced.length) {
    throw new ExportError(
      'invalid_records',
      `${unplaced.length} recordable case${unplaced.length === 1 ? '' : 's'} of ${year} cannot be placed on any establishment's log (29 CFR 1904.30). Nothing was produced: a case left off every log is not a complete log.`,
      unplaced,
    )
  }
  kept.sort((a, b) => str(a.fields.occurred_at).localeCompare(str(b.fields.occurred_at)) || a.id.localeCompare(b.id))
  const cases = kept.map((record, i): Case => ({ case_number: `${year}-${String(i + 1).padStart(3, '0')}`, record, f: record.fields, classification: classify(record.fields) }))

  for (const c of cases) {
    const what = `"${str(c.f.title)}" (${c.record.id})`
    const required = formatId === 'osha_301' ? REQUIRED_301 : [...REQUIRED_300, ...(yes(c.f.privacy_case) ? [] : ['employee_name'])]
    for (const id of required) if (!str(c.f[id])) problems.push(`${what}: "${label(id)}" is blank`)
    if (yes(c.f.fatality) && !str(c.f.date_of_death)) problems.push(`${what}: "${label('date_of_death')}" is blank although the case is a death`)
    if (str(c.f.severity) === 'lost_time' && num(c.f.days_away) === 0 && !yes(c.f.fatality)) problems.push(`${what}: severity is lost time but "${label('days_away')}" is 0`)
  }
  if (problems.length) {
    throw new ExportError('invalid_records', `The ${formatId === 'osha_301' ? 'OSHA 301' : 'OSHA 300'} export was not produced because ${problems.length} required entr${problems.length === 1 ? 'y is' : 'ies are'} missing.`, problems)
  }
  return { cases, excluded }
}

const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)

interface Totals {
  G: number
  H: number
  I: number
  J: number
  K: number
  L: number
  M1: number
  M2: number
  M3: number
  M4: number
  M5: number
  M6: number
}

function totalsOf(cases: Case[]): Totals {
  const rows = cases.map((c) => OSHA_300_COLUMNS.map((col) => col.value(c)))
  const at = (col: string) => OSHA_300_COLUMNS.findIndex((c) => c.column === col)
  const count = (col: string) => rows.filter((r) => r[at(col)] === 'X').length
  const sum = (col: string) => rows.reduce((n, r) => n + Number(r[at(col)]), 0)
  return Object.fromEntries([...['G', 'H', 'I', 'J'].map((c) => [c, count(c)]), ['K', sum('K')], ['L', sum('L')], ...INJURY_TYPE_COLUMNS.map(([, c]) => [c, count(c)])]) as unknown as Totals
}

function build300(input: AdapterInput, o: z.infer<typeof Options>): AdapterOutput {
  const log = logFor(input, o, o.year)
  const { cases, excluded } = casesFor(input, 'osha_300', o.year, log)
  const header = OSHA_300_COLUMNS.map((c) => `(${c.column}) ${c.official_label}`)
  const rows = cases.map((c) => OSHA_300_COLUMNS.map((col) => col.value(c)))
  const page_totals = totalsOf(cases)
  const heading = { form: "OSHA's Form 300 (Rev. 04/2004)", title: 'Log of Work-Related Injuries and Illnesses', year: o.year, establishment_name: log.name, city: log.city, state: log.state }
  const base = `osha-300-log-${o.year}${log.suffix}`
  const pdf = textPdf([
    [
      `# ${heading.form}: ${heading.title}`,
      `Year ${o.year}    Establishment name: ${log.name}    City: ${log.city}    State: ${log.state}`,
      'Equivalent form under 29 CFR 1904.29(a). Attention: this form contains information relating to employee health and must be',
      'used in a manner that protects the confidentiality of employees to the extent possible.',
      '',
      ...cases.flatMap((c) => ['', `# Case ${c.case_number}`, ...OSHA_300_COLUMNS.map((col) => `(${col.column}) ${col.official_label}: ${col.value(c)}`)]),
      '',
      '# Page totals',
      Object.entries(page_totals).map(([k, v]) => `(${k}) ${v}`).join('   '),
    ],
  ])
  return {
    files: [
      { name: `${base}.csv`, media_type: 'text/csv', content: [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n', notes: log.notes },
      { name: `${base}.json`, media_type: 'application/json', content: JSON.stringify({ ...heading, cases: rows.map((r) => Object.fromEntries(OSHA_300_COLUMNS.map((c, i) => [c.column, r[i]]))), page_totals }, null, 2), notes: log.notes },
      { name: `${base}.pdf`, media_type: 'application/pdf', content: pdf, notes: log.notes },
    ],
    included: cases.map((c) => c.record.id),
    excluded,
  }
}

function build301(input: AdapterInput, o: z.infer<typeof Options>): AdapterOutput {
  const log = logFor(input, o, o.year)
  // The same cases as the log, so that item 10 is the case number on this establishment's log.
  const { cases, excluded } = casesFor(input, 'osha_301', o.year, log)
  const extra: Extra = { completed_by: o.completed_by, generated_on: o.generated_on ?? new Date().toISOString().slice(0, 10) }
  const reports = cases.map((c) => ({ case_number: c.case_number, incident_id: c.record.id, items: OSHA_301_ITEMS.map((i) => ({ item: i.item, label: i.official_label, value: i.value(c, extra) })) }))
  const base = `osha-301-incident-reports-${o.year}${log.suffix}`
  const establishment = { name: log.name, city: log.city, state: log.state }
  const pdf = textPdf(
    reports.map((r) => [
      "# OSHA's Form 301: Injury and Illness Incident Report",
      `${log.name}, ${log.city}, ${log.state}. Equivalent form under 29 CFR 1904.29(a).`,
      'Attention: this form contains information relating to employee health and must be used in a manner that protects',
      'the confidentiality of employees to the extent possible.',
      '',
      ...r.items.map((i) => `${/^\d+$/.test(i.item) ? `${i.item}) ` : ''}${i.label}: ${i.value}`),
    ]),
  )
  return {
    files: [
      { name: `${base}.json`, media_type: 'application/json', content: JSON.stringify({ form: "OSHA's Form 301 (Rev. 04/2004)", title: 'Injury and Illness Incident Report', establishment, year: o.year, reports }, null, 2), notes: log.notes },
      { name: `${base}.pdf`, media_type: 'application/pdf', content: pdf, notes: log.notes },
    ],
    included: cases.map((c) => c.record.id),
    excluded,
  }
}

const thousands = (n: number) => n.toLocaleString('en-US')

/**
 * Whether the summary is to be submitted electronically, by 29 CFR 1904.41 as
 * read from memory: every establishment of 250 or more employees that keeps
 * records; one of 20 to 249 in an industry in appendix A to subpart E; and,
 * from one of 100 or more in an industry in appendix B, the 300 and 301 too.
 * Construction (NAICS 23) is taken to be in both appendices. Other industries
 * are not looked up: the note says to check.
 */
function submissionNotes(e: Establishment, peak: number | undefined, year: number): string[] {
  const due = `March 2, ${year + 1}`
  const check = 'Read from 29 CFR 1904.41 and its appendices without access to the current text: confirm before relying on it.'
  if (peak === undefined) return [`Whether this summary is to be submitted to OSHA electronically turns on the most employees the establishment had at any one time in ${year}; give peak_employees and the export says. ${check}`]
  const construction = e.naics_code.startsWith('23')
  if (peak >= 250) return [`With ${peak} employees at its peak, the establishment submits this summary's data to OSHA electronically by ${due} (29 CFR 1904.41(a)(1)), and its 300 and 301 case data too where its industry is in appendix B (1904.41(a)(2)). ${check}`]
  if (!construction) return [`The export knows the designated industries for construction alone; NAICS ${e.naics_code} is not construction. Check appendices A and B to subpart E of 29 CFR Part 1904 for whether an establishment of ${peak} employees submits. ${check}`]
  if (peak >= 100) return [`With ${peak} employees at its peak, in construction, the establishment submits this summary's data, and its 300 and 301 case data, to OSHA electronically by ${due} (29 CFR 1904.41(a)(1)-(2)). This export makes the summary worksheet only, not the case data. ${check}`]
  if (peak >= 20) return [`With ${peak} employees at its peak, in construction, the establishment submits this summary's data to OSHA electronically by ${due} (29 CFR 1904.41(a)(1)). ${check}`]
  return [`With ${peak} employees at its peak, the establishment does not submit electronically unless OSHA asks in writing (29 CFR 1904.41(a)(3)). ${check}`]
}

function build300A(input: AdapterInput): AdapterOutput {
  const parsed = SummaryOptions.safeParse(input.options)
  if (!parsed.success) {
    throw new ExportError('invalid_options', 'The summary needs the year, the establishment, the annual average number of employees and the total hours they worked.', parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`))
  }
  const o = parsed.data
  if (!input.tenant.establishments.length) {
    throw new ExportError('invalid_options', "The summary is headed with the establishment's street, ZIP code and industry, which only the tenant file's establishments give. List them there.")
  }
  const today = dateIn(input.tenant.time_zone ?? 'UTC', input.generated_at)
  if (`${o.year}-12-31` >= today) {
    throw new ExportError('invalid_options', `The summary of ${o.year} is made once the year is over: it totals the year's log (29 CFR 1904.32(a)). Today is ${today}. Nothing was produced.`)
  }
  const hoursInYear = (o.year % 4 === 0 && (o.year % 100 !== 0 || o.year % 400 === 0) ? 366 : 365) * 24
  if (o.total_hours_worked > o.annual_average_employees * hoursInYear) {
    throw new ExportError('invalid_options', `The employment information does not agree with itself: ${thousands(o.total_hours_worked)} hours worked is more than ${thousands(o.annual_average_employees)} employees could work in ${o.year}, even around the clock. Nothing was produced.`)
  }
  if (o.peak_employees !== undefined && o.peak_employees < o.annual_average_employees) {
    throw new ExportError('invalid_options', `The employment information does not agree with itself: the most employees at any one time (${thousands(o.peak_employees)}) is fewer than the yearly average (${thousands(o.annual_average_employees)}). Nothing was produced.`)
  }
  if ((o.annual_average_employees > 0) !== (o.total_hours_worked > 0)) {
    throw new ExportError('invalid_options', `The employment information does not agree with itself: ${thousands(o.annual_average_employees)} employees on average and ${thousands(o.total_hours_worked)} hours worked. Nothing was produced.`)
  }
  const log = logFor(input, o, o.year)
  const e = log.establishment!
  const { cases, excluded } = casesFor(input, 'osha_300', o.year, log)
  const t = totalsOf(cases)
  const posting = { from: `${o.year + 1}-02-01`, to: `${o.year + 1}-04-30` }
  const x = o.company_executive
  const base = `osha-300a-summary-${o.year}${log.suffix}`
  const lines = [
    "# OSHA's Form 300A: Summary of Work-Related Injuries and Illnesses",
    `Year ${o.year}    ${e.name}`,
    'Equivalent form under 29 CFR 1904.29(a). All establishments covered by Part 1904 must complete this Summary page, even if no work-related injuries or illnesses occurred during the year. Remember to review the Log to verify that the entries are complete and accurate before completing this summary.',
    'Employees, former employees, and their representatives have the right to review the OSHA Form 300 in its entirety. They also have limited access to the OSHA Form 301 or its equivalent. See 29 CFR 1904.35.',
    '',
    '# Number of cases',
    `(G) Total number of deaths: ${t.G}`,
    `(H) Total number of cases with days away from work: ${t.H}`,
    `(I) Total number of cases with job transfer or restriction: ${t.I}`,
    `(J) Total number of other recordable cases: ${t.J}`,
    '',
    '# Number of days',
    `(K) Total number of days away from work: ${t.K}`,
    `(L) Total number of days of job transfer or restriction: ${t.L}`,
    '',
    '# Injury and illness types',
    // The summary's own labels: plural where the form has them so.
    ...(['Injuries', 'Skin disorders', 'Respiratory conditions', 'Poisonings', 'Hearing loss', 'All other illnesses'] as const).map((label, i) => `(M)(${i + 1}) ${label}: ${t[INJURY_TYPE_COLUMNS[i]![1]]}`),
    '',
    '# Establishment information',
    `Establishment name: ${e.name}`,
    `Street: ${e.street}    City: ${e.city}    State: ${e.state}    ZIP: ${e.zip}`,
    `Industry description: ${e.industry_description}`,
    `North American Industry Classification System (NAICS): ${e.naics_code}`,
    '',
    '# Employment information',
    `Annual average number of employees: ${thousands(o.annual_average_employees)}`,
    `Total hours worked by all employees last year: ${thousands(o.total_hours_worked)}`,
    '',
    '# Sign here',
    'Knowingly falsifying this document may result in a fine.',
    'I certify that I have examined this document and that to the best of my knowledge the entries are true, accurate, and complete.',
    `Company executive: ${x?.name ?? '________________'}    Title: ${x?.title ?? '________________'}    Phone: ${x?.phone ?? '________________'}`,
    'Signature: ______________________________    Date: ______________',
    'Unsigned, this summary is not certified and is not to be posted. A company executive certifies it (29 CFR 1904.32(b)(3)-(4)).',
    '',
    `Post this summary from February 1, ${o.year + 1} to April 30, ${o.year + 1} where notices to employees are customarily posted (29 CFR 1904.32(b)(6)).`,
  ]
  const summary = {
    form: "OSHA's Form 300A (Rev. 04/2004)",
    title: 'Summary of Work-Related Injuries and Illnesses',
    year: o.year,
    establishment: { name: e.name, street: e.street, city: e.city, state: e.state, zip: e.zip, industry_description: e.industry_description, naics_code: e.naics_code },
    employment: { annual_average_employees: o.annual_average_employees, total_hours_worked: o.total_hours_worked },
    number_of_cases: { G: t.G, H: t.H, I: t.I, J: t.J },
    number_of_days: { K: t.K, L: t.L },
    injury_and_illness_types: { M1: t.M1, M2: t.M2, M3: t.M3, M4: t.M4, M5: t.M5, M6: t.M6 },
    certification: { company_executive: x ?? null, signed: false },
    posting,
  }
  // What OSHA's online form asks, in words, to be typed in by whoever submits. OSHA's own file layout and codes are not guessed at.
  const worksheet: [string, string][] = [
    ['Establishment name', e.name],
    ['Company name', input.tenant.display_name],
    ['Employer identification number (EIN)', e.ein ?? ''],
    ['Street address', e.street],
    ['City', e.city],
    ['State', e.state],
    ['ZIP code', e.zip],
    ['NAICS code', e.naics_code],
    ['Industry description', e.industry_description],
    ['Ownership', { private: 'Private', state_government: 'State government', local_government: 'Local government' }[e.ownership]],
    ['Peak employment in the year', o.peak_employees === undefined ? '' : String(o.peak_employees)],
    ['Year filing for', String(o.year)],
    ['Annual average number of employees', String(o.annual_average_employees)],
    ['Total hours worked by all employees', String(o.total_hours_worked)],
    ['Any recordable injuries or illnesses in the year', cases.length ? 'Yes' : 'No'],
    ['Total number of deaths (G)', String(t.G)],
    ['Total number of cases with days away from work (H)', String(t.H)],
    ['Total number of cases with job transfer or restriction (I)', String(t.I)],
    ['Total number of other recordable cases (J)', String(t.J)],
    ['Total number of days away from work (K)', String(t.K)],
    ['Total number of days of job transfer or restriction (L)', String(t.L)],
    ['Injuries (M1)', String(t.M1)],
    ['Skin disorders (M2)', String(t.M2)],
    ['Respiratory conditions (M3)', String(t.M3)],
    ['Poisonings (M4)', String(t.M4)],
    ['Hearing loss (M5)', String(t.M5)],
    ['All other illnesses (M6)', String(t.M6)],
  ]
  const unsigned = `Unsigned: a company executive certifies the summary (29 CFR 1904.32(b)(3)), and it is posted from ${posting.from} to ${posting.to} (1904.32(b)(6)). It totals the log as handed over: review the log for completeness and accuracy first (1904.32(a)(1)).`
  const notes = [unsigned, ...log.notes]
  return {
    files: [
      { name: `${base}.json`, media_type: 'application/json', content: JSON.stringify(summary, null, 2), notes },
      { name: `${base}.pdf`, media_type: 'application/pdf', content: textPdf([lines]), notes },
      {
        name: `osha-300a-submission-worksheet-${o.year}${log.suffix}.csv`,
        media_type: 'text/csv',
        content: [['What OSHA asks', 'Value'], ...worksheet].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n',
        notes: [
          ...submissionNotes(e, o.peak_employees, o.year),
          "The values to type into OSHA's Injury Tracking Application, in words. It is not OSHA's upload file: the platform does not guess that file's layout or codes, and it submits nothing.",
        ],
      },
    ],
    included: cases.map((c) => c.record.id),
    excluded,
  }
}

const used = (maps: { from: string[] }[]) => [...new Set(maps.flatMap((m) => m.from).filter((f) => !f.startsWith('(')))]

export const oshaRecordkeepingAdapter: ComplianceAdapter = {
  id: 'osha_recordkeeping',
  vertical_id: 'construction',
  formats: ['osha_300', 'osha_301', 'osha_300a'],
  reads: ['incidents'],
  requires_intake_fields: [...new Set([...used(OSHA_300_COLUMNS), ...used(OSHA_301_ITEMS), 'title', 'home_establishment'])],
  requires_severity_tiers: RECORDABLE_TIERS,
  build(formatId, input) {
    if (formatId === 'osha_300a') return build300A(input)
    const options = Options.safeParse(input.options)
    if (!options.success) {
      throw new ExportError('invalid_options', 'The export needs the year, the establishment and who completed it.', options.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
    }
    return formatId === 'osha_301' ? build301(input, options.data) : build300(input, options.data)
  },
}
