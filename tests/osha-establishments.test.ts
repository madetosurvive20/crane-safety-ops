import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ADAPTERS } from '../src/compliance/registry.ts'
import { exportHeld } from '../src/db/exports.ts'
import { saveIncident } from '../src/db/records.ts'
import { syncTenant, syncVertical } from '../src/db/sync.ts'
import { platformDb } from './db-support.ts'
import { pdfText } from '../src/export/pdf.ts'
import { createIncident } from '../src/incidents/record.ts'
import { exportAt, fileNamed, refusal } from './export-support.ts'
import { boot, exportOptions, sampleFall } from './support.ts'

/**
 * One log per establishment (29 CFR 1904.30), and the annual summary, Form
 * 300A (1904.32), from the same log. The pilot tenant lists three
 * establishments: the Harbor Street project, expected to run a year or longer,
 * with its own log; one log for two short-term sites; and the main office and
 * yard.
 */

const pilotFile = () => JSON.parse(readFileSync('tenants/pilot-construction.json', 'utf8'))
const pilot = (change: (t: any) => void = () => {}) => {
  const t = pilotFile()
  change(t)
  return boot(t)
}
const p = pilot()
const fall = (id: string, extra: Record<string, unknown> = {}, scope = p) => createIncident(scope, { ...sampleFall, ...extra } as any, { newId: () => id })
const csvLines = (content: unknown) => (content as string).trim().split('\r\n')

describe('one log per establishment', () => {
  const harbor = fall('inc-harbor')
  const elm = fall('inc-elm', { job_site: 'Elm Street Clinic Renovation', occurred_at: '2026-04-20T08:15:00' })
  const linked = fall('inc-linked', { home_establishment: 'main_office', occurred_at: '2026-05-02T13:00:00' })
  const log = (establishment_id: string, incidents = [harbor, elm, linked], format = 'osha_300') => exportAt(p, { formatId: format, incidents, options: { ...exportOptions, establishment_id } })

  it("puts each case on its establishment's log alone, numbered on that log", () => {
    const result = log('harbor_street')
    expect(result.included).toEqual(['inc-harbor'])
    expect(result.excluded).toEqual([
      { record_id: 'inc-elm', reason: 'on the log of Pilot Builders Inc., short-term sites, central Illinois' },
      { record_id: 'inc-linked', reason: 'on the log of Pilot Builders Inc., main office and yard' },
    ])
    const short = log('short_term_central')
    expect(short.included).toEqual(['inc-elm'])
    expect(csvLines(short.files[0]!.content)[1]!.split(',').slice(0, 2)).toEqual(['2026-001', 'Jordan Example'])
    expect(short.files.map((f) => f.name)).toEqual(['osha-300-log-2026-short_term_central.csv', 'osha-300-log-2026-short_term_central.json', 'osha-300-log-2026-short_term_central.pdf'])
    expect(JSON.parse(short.files[1]!.content as string)).toMatchObject({ establishment_name: 'Pilot Builders Inc., short-term sites, central Illinois', city: 'Springfield', state: 'IL' })
    expect(short.files[0]!.notes![0]).toBe('One log for the short-term sites Elm Street Clinic Renovation; Lakeview School Roof (29 CFR 1904.30(b)(1)). Holds their cases alone.')
  })

  it('places a case by the establishment the worker is linked to, where the report names one, wherever it happened', () => {
    expect(log('main_office').included).toEqual(['inc-linked'])
    expect(log('harbor_street').included).not.toContain('inc-linked')
  })

  it("numbers the 301 reports on the same log, so item 10 is that log's case number", () => {
    const reports = JSON.parse(log('main_office', [harbor, elm, linked], 'osha_301').files[0]!.content as string).reports
    expect(reports.map((r: any) => [r.incident_id, r.items.find((i: any) => i.item === '10').value])).toEqual([['inc-linked', '2026-001']])
  })

  it('refuses the export when a recordable case of the year cannot be placed on any log, naming it', () => {
    const lost = fall('inc-lost', { job_site: 'Riverside Parking Deck' })
    const wrong = fall('inc-wrong', { home_establishment: 'north_branch' })
    const e = refusal(() => log('harbor_street', [harbor, lost, wrong]))
    expect([e.code, e.message.split('\n')[0], e.problems]).toEqual([
      'invalid_records',
      "2 recordable cases of 2026 cannot be placed on any establishment's log (29 CFR 1904.30). Nothing was produced: a case left off every log is not a complete log.",
      [
        `"${sampleFall.title}" (inc-lost): the job site "Riverside Parking Deck" is on no establishment's log; add it to one in the tenant file`,
        `"${sampleFall.title}" (inc-wrong): "Establishment the worker reports to, if not this job site" names "north_branch", which is not one of this employer's establishments (it has: harbor_street, short_term_central, main_office)`,
      ],
    ])
    // A near miss is no case for any log, so where it happened does not matter.
    const nearMiss = createIncident(p, { title: 'Dropped wrench', occurred_at: '2026-04-02T09:00:00', category: 'near_miss', severity: 'near_miss', job_site: 'Riverside Parking Deck', description: 'A wrench fell from a deck.' }, { newId: () => 'inc-near' })
    expect(log('harbor_street', [harbor, nearMiss]).included).toEqual(['inc-harbor'])
  })

  it('names an establishment by its id, and only where the tenant lists them', () => {
    expect(refusal(() => exportAt(p, { formatId: 'osha_300', incidents: [harbor], options: { ...exportOptions, establishment_id: 'nowhere' } })).message).toBe(
      '"nowhere" is not one of this tenant\'s establishments (it has: harbor_street, short_term_central, main_office).',
    )
    const free = { ...exportOptions, establishment_id: undefined, establishment: { name: 'Pilot Builders Inc.', city: 'Springfield', state: 'IL' } }
    expect(refusal(() => exportAt(p, { formatId: 'osha_300', incidents: [harbor], options: free })).message).toBe(
      "This tenant lists its establishments: name one by establishment_id, so that the log holds that establishment's cases alone (29 CFR 1904.30).",
    )
    // A tenant that lists none gets one log of every case, and is told it was not checked.
    const unlisted = pilot((t) => delete t.establishments)
    const all = exportAt(unlisted, { formatId: 'osha_300', incidents: [fall('a', {}, unlisted), fall('b', { job_site: 'Elm Street Clinic Renovation' }, unlisted)], options: free })
    expect(all.included).toEqual(['a', 'b'])
    expect(all.files.map((f) => f.name)[0]).toBe('osha-300-log-2026.csv')
    expect(all.files[0]!.notes).toEqual([
      'Not checked against 29 CFR 1904.30: the tenant lists no establishments, so this log holds every recordable case of the year, wherever it happened. An employer with more than one establishment lists them in the tenant file, and each gets its own log.',
    ])
    expect(refusal(() => exportAt(unlisted, { formatId: 'osha_300', incidents: [], options: exportOptions })).message).toBe(
      'The tenant lists no establishments, so there is no "harbor_street". List them in the tenant file, or head the log with "establishment".',
    )
  })

  it('asks about a short-term site that has run a year, without deciding for the employer', () => {
    const older = pilot((t) => (t.establishments[1].job_sites[0].started_on = '2025-11-03'))
    const notes = exportAt(older, { formatId: 'osha_300', incidents: [], options: { ...exportOptions, establishment_id: 'short_term_central' } }).files[0]!.notes!
    expect(notes.at(-1)).toBe(
      'Elm Street Clinic Renovation began on 2025-11-03 and had run a year by 2026-11-03. If it is now expected to run a year or longer, it keeps its own log (29 CFR 1904.30(a)): give it an establishment of its own in the tenant file.',
    )
  })

  it('stops startup for establishments that break the rule, naming the place', () => {
    const stops = (change: (t: any) => void) => {
      try {
        pilot(change)
      } catch (e) {
        return String((e as Error).message)
      }
      return 'started'
    }
    expect(stops((t) => (t.establishments[1].job_sites[0].expected = 'year_or_longer'))).toContain(
      '"Elm Street Clinic Renovation" is expected to run a year or longer, so it keeps its own log, not the log of short-term sites',
    )
    expect(stops((t) => t.establishments[0].job_sites.push({ name: 'Lakeview School Roof', expected: 'under_a_year' }))).toContain('"Lakeview School Roof" is already on the log of')
    expect(stops((t) => t.establishments[2].job_sites.push({ name: 'Second Yard', expected: 'year_or_longer' }))).toContain('an establishment with its own log is one place')
  })
})

describe('the annual summary, Form 300A', () => {
  const lastYear = [
    fall('inc-1', { occurred_at: '2025-03-12T10:40:00' }),
    fall('inc-2', { occurred_at: '2025-08-01T09:00:00', days_away: 0, severity: 'recordable', injury_type: 'skin_disorder' }),
    fall('inc-3', { occurred_at: '2025-10-01T09:00:00', days_away: 0, days_restricted: 0, severity: 'recordable', injury_type: 'hearing_loss' }),
    fall('inc-elsewhere', { occurred_at: '2025-06-01T09:00:00', job_site: 'Elm Street Clinic Renovation' }),
  ]
  const asked = { year: 2025, establishment_id: 'harbor_street', annual_average_employees: 42, total_hours_worked: 84_000 }
  const summary = (options: Record<string, unknown> = {}, incidents = lastYear) => exportAt(p, { formatId: 'osha_300a', incidents, options: { ...asked, ...options } })

  it("totals the establishment's log for the year, with its employment information", () => {
    const result = summary({ company_executive: { name: 'Pat Owner', title: 'President', phone: '555-0101' } })
    expect(result.files.map((f) => f.name)).toEqual(['osha-300a-summary-2025-harbor_street.json', 'osha-300a-summary-2025-harbor_street.pdf', 'osha-300a-submission-worksheet-2025-harbor_street.csv'])
    expect(result.included).toEqual(['inc-1', 'inc-2', 'inc-3'])
    expect(result.excluded).toEqual([{ record_id: 'inc-elsewhere', reason: 'on the log of Pilot Builders Inc., short-term sites, central Illinois' }])
    expect(JSON.parse(result.files[0]!.content as string)).toEqual({
      form: "OSHA's Form 300A (Rev. 04/2004)",
      title: 'Summary of Work-Related Injuries and Illnesses',
      year: 2025,
      establishment: { name: 'Pilot Builders Inc., Harbor Street project', street: '400 Harbor Street', city: 'Springfield', state: 'IL', zip: '62701', industry_description: 'Commercial and institutional building construction', naics_code: '236220' },
      employment: { annual_average_employees: 42, total_hours_worked: 84000 },
      number_of_cases: { G: 0, H: 1, I: 1, J: 1 },
      number_of_days: { K: 12, L: 40 },
      injury_and_illness_types: { M1: 1, M2: 1, M3: 0, M4: 0, M5: 1, M6: 0 },
      certification: { company_executive: { name: 'Pat Owner', title: 'President', phone: '555-0101' }, signed: false },
      posting: { from: '2026-02-01', to: '2026-04-30' },
    })
    // The PDF wraps long lines, indenting what follows; read it as running text.
    const pdf = pdfText(result.files[1]!.content as Uint8Array).replace(/\n {4}/g, ' ')
    for (const line of [
      '(H) Total number of cases with days away from work: 1',
      '(L) Total number of days of job transfer or restriction: 40',
      '(M)(2) Skin disorders: 1',
      '(M)(5) Hearing loss: 1',
      'Total hours worked by all employees last year: 84,000',
      'Company executive: Pat Owner    Title: President    Phone: 555-0101',
      'Unsigned, this summary is not certified and is not to be posted. A company executive certifies it (29 CFR 1904.32(b)(3)-(4)).',
      'Post this summary from February 1, 2026 to April 30, 2026 where notices to employees are customarily posted (29 CFR 1904.32(b)(6)).',
    ]) expect(pdf).toContain(line)
    expect(result.files[0]!.notes![0]).toBe(
      'Unsigned: a company executive certifies the summary (29 CFR 1904.32(b)(3)), and it is posted from 2026-02-01 to 2026-04-30 (1904.32(b)(6)). It totals the log as handed over: review the log for completeness and accuracy first (1904.32(a)(1)).',
    )
  })

  it('is made even for a year with no case, with zeros', () => {
    const result = summary({}, [])
    const json = JSON.parse(result.files[0]!.content as string)
    expect([json.number_of_cases, json.number_of_days]).toEqual([{ G: 0, H: 0, I: 0, J: 0 }, { K: 0, L: 0 }])
    expect(csvLines(result.files[2]!.content)).toContain('Any recordable injuries or illnesses in the year,No')
  })

  it("writes what OSHA's online submission asks, in words, and does not guess OSHA's file", () => {
    const sheet = csvLines(fileNamed(summary({ peak_employees: 57 }), 'osha-300a-submission-worksheet-2025-harbor_street.csv').content)
    expect(sheet.slice(0, 4)).toEqual(['What OSHA asks,Value', 'Establishment name,"Pilot Builders Inc., Harbor Street project"', 'Company name,Pilot Builders Inc.', 'Employer identification number (EIN),00-0000000'])
    expect(sheet).toContain('Peak employment in the year,57')
    expect(sheet).toContain('Total number of days of job transfer or restriction (L),40')
  })

  it('says whether the summary is to be submitted electronically, and that the reading is unconfirmed', () => {
    const note = (peak?: number) => fileNamed(summary(peak === undefined ? {} : { peak_employees: peak, annual_average_employees: Math.min(42, peak), total_hours_worked: Math.min(42, peak) * 2_000 }), 'osha-300a-submission-worksheet-2025-harbor_street.csv').notes![0]!
    const check = 'Read from 29 CFR 1904.41 and its appendices without access to the current text: confirm before relying on it.'
    expect(note()).toBe(`Whether this summary is to be submitted to OSHA electronically turns on the most employees the establishment had at any one time in 2025; give peak_employees and the export says. ${check}`)
    expect(note(15)).toBe(`With 15 employees at its peak, the establishment does not submit electronically unless OSHA asks in writing (29 CFR 1904.41(a)(3)). ${check}`)
    expect(note(57)).toBe(`With 57 employees at its peak, in construction, the establishment submits this summary's data to OSHA electronically by March 2, 2026 (29 CFR 1904.41(a)(1)). ${check}`)
    expect(note(140)).toMatch(/^With 140 employees at its peak, in construction, the establishment submits this summary's data, and its 300 and 301 case data, to OSHA electronically by March 2, 2026 .* This export makes the summary worksheet only, not the case data\./)
    expect(note(300)).toMatch(/^With 300 employees at its peak, the establishment submits this summary's data to OSHA electronically by March 2, 2026 \(29 CFR 1904.41\(a\)\(1\)\)/)
  })

  it('refuses a summary of a year not yet over, employment figures that do not agree, and a tenant with no establishments', () => {
    expect(refusal(() => summary({ year: 2026 })).message).toBe("The summary of 2026 is made once the year is over: it totals the year's log (29 CFR 1904.32(a)). Today is 2026-12-15. Nothing was produced.")
    expect(refusal(() => summary({ total_hours_worked: 0 })).message).toBe('The employment information does not agree with itself: 42 employees on average and 0 hours worked. Nothing was produced.')
    expect(refusal(() => summary({ annual_average_employees: undefined })).code).toBe('invalid_options')
    expect(refusal(() => summary({ annual_average_employees: 2, total_hours_worked: 20_000 })).message).toBe('The employment information does not agree with itself: 20,000 hours worked is more than 2 employees could work in 2025, even around the clock. Nothing was produced.')
    expect(refusal(() => summary({ peak_employees: 30 })).message).toBe('The employment information does not agree with itself: the most employees at any one time (30) is fewer than the yearly average (42). Nothing was produced.')
    const unlisted = pilot((t) => delete t.establishments)
    expect(refusal(() => exportAt(unlisted, { formatId: 'osha_300a', incidents: [], options: asked })).message).toBe(
      "The summary is headed with the establishment's street, ZIP code and industry, which only the tenant file's establishments give. List them there.",
    )
  })

  it('is refused, like the log, when a case of the year cannot be placed', () => {
    expect(refusal(() => summary({}, [...lastYear, fall('inc-lost', { occurred_at: '2025-02-01T09:00:00', job_site: 'Riverside Parking Deck' })])).code).toBe('invalid_records')
  })

  it('is off until the tenant turns the OSHA export on', () => {
    expect(refusal(() => exportAt(pilot((t) => (t.enabled_features = [])), { formatId: 'osha_300a', incidents: [], options: asked })).code).toBe('feature_off')
  })
})

describe('the OSHA forms from what the platform stores', () => {
  it('makes the log and the summary from the stored incidents, and records the export', async () => {
    const db = await platformDb()
    await syncVertical(db, p.vertical)
    await syncTenant(db, p.tenant)
    const stored = [createIncident(p, { ...sampleFall, occurred_at: '2025-03-12T10:40:00' } as any), createIncident(p, { ...sampleFall, occurred_at: '2025-06-01T09:00:00', job_site: 'Elm Street Clinic Renovation' } as any)]
    for (const r of stored) await saveIncident(db, r)
    const now = () => new Date('2026-01-20T15:00:00Z')
    const { result } = await exportHeld(db, p, ADAPTERS, { format_id: 'osha_300a', exported_by: 'Sam Reviewer', options: { year: 2025, establishment_id: 'harbor_street', annual_average_employees: 42, total_hours_worked: 84_000 } }, { now })
    expect(result.included).toEqual([stored[0]!.id])
    expect(JSON.parse(result.files[0]!.content as string).number_of_cases).toEqual({ G: 0, H: 1, I: 0, J: 0 })
    expect(await db.query("select format_id, adapter_id, requested_by from regulatory_export")).toEqual([{ format_id: 'osha_300a', adapter_id: 'osha_recordkeeping', requested_by: 'Sam Reviewer' }])
    await db.close()
  }, 60_000)
})
