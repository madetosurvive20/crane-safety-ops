import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ExportError, checkAdapters, exportAvailability, runExport } from '../src/compliance/adapter.ts'
import { OSHA_300_COLUMNS, OSHA_301_ITEMS } from '../src/compliance/adapters/osha-recordkeeping.ts'
import { ADAPTERS } from '../src/compliance/registry.ts'
import { ConfigError } from '../src/config/errors.ts'
import { createMemoryStore, generateContent } from '../src/content/pipeline.ts'
import { createSampleGenerator } from '../src/content/sample.ts'
import { pdfText } from '../src/export/pdf.ts'
import { incidentReportPdf, trainingModulePdf } from '../src/export/reports.ts'
import { IntakeError, createIncident, factsOf } from '../src/incidents/record.ts'
import { notificationsFor, obligationsFor } from '../src/incidents/rules.ts'
import { findForbiddenTerms } from '../src/prompt/context.ts'
import { renderPrompt, resolveTemplate, templateIdsFor } from '../src/prompt/render.ts'
import { SHARED_TEMPLATES } from '../src/prompt/templates.ts'
import { loadPlatformLabels } from '../src/startup.ts'
import { parseTrainingModule } from '../src/training/module.ts'
import { boot, exportOptions, fallProtectionSop, leaks, sampleFall, shippedVerticalIds } from './support.ts'

const pilot = () => boot(JSON.parse(readFileSync('tenants/pilot-construction.json', 'utf8')))
const notPilot = () => boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))
/** Reads the CSV back the way a spreadsheet would: quoted cells, doubled quotes, empty cells kept. */
function csvRows(csv: string): string[][] {
  return csv.trim().split('\r\n').map((line) => {
    const cells: string[] = []
    let cell = ''
    let quoted = false
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!
      if (quoted) {
        if (c === '"' && line[i + 1] === '"') (cell += '"'), i++
        else if (c === '"') quoted = false
        else cell += c
      } else if (c === '"') quoted = true
      else if (c === ',') cells.push(cell), (cell = '')
      else cell += c
    }
    return [...cells, cell]
  })
}
/** PDF text is wrapped to the page; put wrapped lines back together before reading it. */
const unwrap = (text: string) => text.replace(/\n {4}/g, ' ')
/** Every source file outside the compliance adapters. */
function sharedSource(dir = 'src'): { file: string; text: string }[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`
    if (e.isDirectory()) return path === 'src/compliance/adapters' ? [] : sharedSource(path)
    return path.endsWith('.ts') ? [{ file: path, text: readFileSync(path, 'utf8') }] : []
  })
}

describe('construction vertical: what was asked for', () => {
  const p = pilot()
  const t = p.terminology
  it('maps the generic concepts to the construction terms', () => {
    expect(Object.fromEntries(['worker', 'supervisor', 'worksite', 'rulebook', 'shift_briefing', 'incident'].map((k) => [k, t.term(k, { casing: 'title' })]))).toEqual({
      worker: 'Craft Worker',
      supervisor: 'Foreman',
      worksite: 'Job Site',
      rulebook: 'Site Safety Plan',
      shift_briefing: 'Toolbox Talk',
      incident: 'Recordable Injury or Near Miss',
    })
    expect(p.vertical.identity.primary_regulator).toContain('OSHA')
    expect(p.vertical.identity.regulatory_framework).toContain('29 CFR Part 1926')
  })
  it('has the six categories and five severity tiers, in order', () => {
    expect(p.vertical.incidents.incident_categories.map((c) => c.label)).toEqual(['Fall', 'Struck-by', 'Caught-in or between', 'Electrical', 'Near miss', 'Property damage'])
    expect([...p.vertical.incidents.severity_tiers].sort((a, b) => a.rank - b.rank).map((s) => s.label)).toEqual(['Near miss', 'First aid', 'Recordable', 'Lost time', 'Serious injury or fatality'])
  })
  it('gives the 24-hour deadline for a serious injury and the 8-hour deadline for a death', () => {
    const known = new Date('2026-03-12T11:00:00Z')
    const serious = obligationsFor(p.vertical, { severity: 'serious_injury_or_fatality' }, known)
    expect(serious[0]).toMatchObject({ id: 'report_to_regulator', deadline_hours: 24, regulation_ref: '29 CFR 1904.39(a)(2)', due_at: '2026-03-13T11:00:00.000Z' })
    const death = obligationsFor(p.vertical, { severity: 'serious_injury_or_fatality', flags: ['fatality'] }, known)
    expect(death[0]).toMatchObject({ id: 'report_to_regulator', deadline_hours: 8, regulation_ref: '29 CFR 1904.39(a)(1)', due_at: '2026-03-12T19:00:00.000Z' })
    expect(death.filter((d) => d.id === 'report_to_regulator')).toHaveLength(1)
    // A death entered under a lower tier still gets the 8-hour deadline.
    expect(obligationsFor(p.vertical, { severity: 'recordable', flags: ['fatality'] })[0]!.deadline_hours).toBe(8)
    expect(obligationsFor(p.vertical, { severity: 'lost_time' }).map((d) => [d.id, d.deadline_hours])).toEqual([['enter_on_log', 168]])
    expect(obligationsFor(p.vertical, { severity: 'near_miss' })).toEqual([])
    expect(notificationsFor(p.vertical, { severity: 'serious_injury_or_fatality', flags: ['fatality'] }).map((n) => n.role)).toEqual(['safety_director', 'superintendent', 'project_manager'])
  })
  it('turns a "yes" on the death question into the flag the 8-hour rule keys on', () => {
    const record = createIncident(p, { ...sampleFall, fatality: true, date_of_death: '2026-03-12' })
    expect(record.flags).toContain('fatality')
    expect(obligationsFor(p.vertical, factsOf(p.vertical, record))[0]!.deadline_hours).toBe(8)
  })
})

describe('checklist 1: a fall-protection SOP generates a complete module', () => {
  it('produces sections, content blocks and knowledge checks, saved as a draft, with no forbidden term', async () => {
    const p = pilot()
    const sop = fallProtectionSop()
    const store = createMemoryStore()
    const record = await generateContent(
      p,
      { templateId: 'training_module_draft', inputs: { topic: 'Fall protection', audience: 'Craft workers new to the project' }, sourceSop: sop, requestedBy: 'u1' },
      { generate: createSampleGenerator(p), store },
    )
    const { module, problems } = parseTrainingModule(record.body)
    expect(problems).toEqual([])
    expect(module!.sections).toHaveLength(5)
    expect(module!.sections.every((s) => s.learning_objective && s.content_blocks.length >= 2 && s.knowledge_checks.length >= 1)).toBe(true)
    expect(new Set(module!.sections.flatMap((s) => s.content_blocks.map((b) => b.block_type)))).toEqual(new Set(['text', 'checklist', 'scenario']))
    for (const k of module!.sections.flatMap((s) => s.knowledge_checks)) {
      expect(k.answer_options).toHaveLength(4)
      expect(k.linked_rule_citation).toMatch(/^29 CFR 1926\.50[123]/)
      expect(sop.text).toContain(k.answer_options[k.correct_answer_index]!)
    }
    expect(leaks(p.vertical, p.verticals, record.body)).toEqual([])
    expect(findForbiddenTerms(pilot().vertical, record.body)).toEqual([])
    expect(findForbiddenTerms(p.vertical, record.body)).toEqual([])
    expect(record).toMatchObject({ status: 'draft', review: 'none', vertical_id: 'construction' })
    expect(record.validation.attempts).toHaveLength(1)
  })
  it('reports an incomplete module instead of accepting it', () => {
    expect(parseTrainingModule('not json').problems).toEqual(['the draft is not JSON'])
    expect(parseTrainingModule(JSON.stringify({ title: 'x', summary: 'y', sections: [{ section_order: 1, learning_objective: 'o', content_blocks: [{ block_order: 1, block_type: 'text', body: 'b' }], knowledge_checks: [] }] })).problems[0]).toMatch(/knowledge_checks/)
  })
})

describe('checklist 2: navigation, forms, quiz and PDF exports show construction terminology', () => {
  const p = pilot()
  const t = p.terminology
  const catalog = loadPlatformLabels()
  const vars = { count: 2, severity: 'Lost time', title: 'Sample', hours: 8, number: 1, reference: 'r', rulebook_name: 'x' }
  const keys = [...new Set([...Object.keys(catalog.en!), ...Object.keys(p.vertical.terminology.locales.en!.labels)])]

  it('renders every navigation label in construction terms', () => {
    expect(Object.fromEntries(keys.filter((k) => k.startsWith('nav.')).map((k) => [k, t.label(k, vars)]))).toEqual({
      'nav.dashboard': 'Dashboard',
      'nav.incidents': 'Recordable Injuries and Near Misses',
      'nav.safety_concerns': 'Safety Concerns',
      'nav.shift_briefing': 'Toolbox Talk',
      'nav.rulebook': 'Site Safety Plans',
      'nav.certification': 'Training Certification',
      'nav.equipment': 'Equipment',
      'nav.worksites': 'Job Sites',
      'nav.records': 'Records',
      'nav.users': 'Users',
      'nav.settings': 'Settings',
      'nav.help': 'Help',
    })
  })
  it('renders every label, role and form field with no generic placeholder word', () => {
    const everything = [
      ...keys.map((k) => t.label(k, vars)),
      ...p.vertical.roles.map((r) => t.roleLabel(r.id)),
      ...p.vertical.incidents.required_intake_fields.map((f) => f.label),
      ...p.vertical.incidents.incident_categories.map((c) => c.label),
      ...p.vertical.incidents.severity_tiers.map((s) => s.label),
    ].join('\n')
    expect(leaks(p.vertical, p.verticals, everything)).toEqual([])
    expect(everything).not.toMatch(/\{|\}|@/)
    expect(t.label('incident.new')).toBe('New recordable injury or near miss')
    expect(t.label('worksite.pick')).toBe('Choose a job site')
    expect(t.label('incident.field.location')).toBe('Job Site')
    expect(p.vertical.roles.map((r) => t.roleLabel(r.id))).toEqual(['Safety Director', 'Project Manager', 'Superintendent', 'Foreman', 'Craft Worker', 'Subcontractor'])
  })
  it('enforces the form: required fields, real choices, numbers', () => {
    const problems = (() => {
      try {
        createIncident(p, { title: 'x', category: 'boom_collapse_unlisted', days_away: -1 })
      } catch (e) {
        return (e as IntakeError).problems
      }
      return []
    })()
    expect(problems).toEqual([
      '"Date and time of the event" is required',
      '"Severity" is required',
      '"Job site" is required',
      '"What happened" is required',
      '"Category": "boom_collapse_unlisted" is not one of the choices',
      '"Days away from work" must be a number, zero or more',
    ])
  })
  it('prints the quiz and the incident report as PDFs in construction terms', async () => {
    const sop = fallProtectionSop()
    const draft = await generateContent(p, { templateId: 'training_module_draft', inputs: { topic: 'Fall protection', audience: 'New craft workers' }, sourceSop: sop, requestedBy: 'u1' }, { generate: createSampleGenerator(p), store: createMemoryStore() })
    const modulePdf = trainingModulePdf(p, parseTrainingModule(draft.body).module!, sop)
    expect(Buffer.from(modulePdf).subarray(0, 8).toString()).toBe('%PDF-1.4')
    const moduleText = unwrap(pdfText(modulePdf))
    expect(moduleText).toContain('Training for every craft worker')
    expect(moduleText).toContain("Governed by the contractor's Pilot Builders Site Safety Plan")
    expect(moduleText).toContain('Knowledge check')
    expect(moduleText).toContain('Reviewed with the foreman at the job site')
    expect(moduleText).toContain('Reference: 29 CFR 1926.501(b)(1)')

    const reportText = unwrap(pdfText(incidentReportPdf(p, createIncident(p, { ...sampleFall }))))
    expect(reportText).toContain('Recordable Injury or Near Miss Report')
    expect(reportText).toContain('Job site: Harbor Street Medical Office Building')
    expect(reportText).toContain('Severity: Serious injury or fatality')
    expect(reportText).toContain('Notified: Safety Director, Superintendent, Project Manager')
    expect(reportText).toContain('Within 24 hours: Report the in-patient hospitalisation, amputation or loss of an eye to OSHA (29 CFR 1904.39(a)(2))')
    for (const text of [moduleText, reportText]) expect(leaks(p.vertical, p.verticals, text)).toEqual([])
  })
})

describe('checklist 3: a sample incident produces a valid OSHA 300 and 301 export', () => {
  const p = pilot()
  const fall = createIncident(p, { ...sampleFall }, { newId: () => 'inc-fall' })
  const nearMiss = createIncident(p, { title: 'Dropped wrench', occurred_at: '2026-04-02T09:00:00', category: 'near_miss', severity: 'near_miss', job_site: 'Harbor Street Medical Office Building', description: 'A wrench fell from a deck.' }, { newId: () => 'inc-near' })
  const run = (formatId: string, incidents = [fall, nearMiss]) => runExport(p, ADAPTERS, { formatId, incidents, options: exportOptions })

  it('fills every Form 300 column from the incident, with one classification and one type checked', () => {
    const result = run('osha_300')
    expect(result.files.map((f) => f.name)).toEqual(['osha-300-log-2026-harbor_street.csv', 'osha-300-log-2026-harbor_street.json', 'osha-300-log-2026-harbor_street.pdf'])
    const [header, ...rows] = csvRows(result.files[0]!.content as string)
    expect(header).toEqual(OSHA_300_COLUMNS.map((c) => `(${c.column}) ${c.official_label}`))
    expect(header!.map((h) => h.slice(1, h.indexOf(')')))).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M1', 'M2', 'M3', 'M4', 'M5', 'M6'])
    expect(rows).toEqual([
      ['2026-001', 'Jordan Example', 'Electrician', '03/12', 'Harbor Street Medical Office Building, Level 3, east stair landing', 'Fractured left wrist and bruised left hip; Concrete stair landing', '', 'X', '', '', '12', '20', 'X', '', '', '', '', ''],
    ])
    expect(rows[0]!.slice(6, 10).filter((v) => v === 'X')).toHaveLength(1)
    expect(rows[0]!.slice(12).filter((v) => v === 'X')).toHaveLength(1)
    const json = JSON.parse(result.files[1]!.content as string)
    expect(json).toMatchObject({ year: 2026, establishment_name: 'Pilot Builders Inc., Harbor Street project', city: 'Springfield', state: 'IL', page_totals: { G: 0, H: 1, I: 0, J: 0, K: 12, L: 20, M1: 1 } })
    expect(pdfText(result.files[2]!.content as Uint8Array)).toContain("(B) Employee's name: Jordan Example")
    expect(result.included).toEqual(['inc-fall'])
    expect(result.excluded).toEqual([{ record_id: 'inc-near', reason: 'severity "near_miss" is not a recordable case' }])
  })
  it('fills every Form 301 item from the incident', () => {
    const result = run('osha_301')
    const report = JSON.parse(result.files[0]!.content as string).reports[0]
    expect(report.items.map((i: any) => i.item)).toEqual(OSHA_301_ITEMS.map((i) => i.item))
    expect(Object.fromEntries(report.items.map((i: any) => [i.item, i.value]))).toEqual({
      '1': 'Jordan Example',
      '2': '12 Sample Street, Springfield, IL 62701',
      '3': '07/04/1988',
      '4': '05/17/2021',
      '5': 'Male',
      '6': 'Dr. A. Sample',
      '7': 'Harbor General Hospital; 100 Example Avenue, Springfield, IL 62701',
      '8': 'Yes',
      '9': 'Yes',
      '10': '2026-001',
      '11': '03/12/2026',
      '12': '06:30',
      '13': '10:40',
      '14': 'Standing on the fourth step of a 6-foot stepladder fastening a conduit strap to the ceiling.',
      '15': sampleFall.description,
      '16': 'Fractured left wrist and bruised left hip',
      '17': 'Concrete stair landing',
      '18': '',
      'Completed by': 'Sam Reviewer',
      Title: 'Safety Director',
      Phone: '555-0100',
      Date: '03/13/2026',
    })
    expect(pdfText(result.files[1]!.content as Uint8Array)).toContain('9) Was employee hospitalized overnight as an in-patient?: Yes')
  })
  it('carries a hash for every file that matches the file', () => {
    for (const format of ['osha_300', 'osha_301']) {
      const result = run(format)
      expect(result.manifest).toHaveLength(result.files.length)
      result.files.forEach((f, i) => {
        const bytes = typeof f.content === 'string' ? Buffer.from(f.content) : Buffer.from(f.content)
        expect(result.manifest[i]).toEqual({ name: f.name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, ...(f.notes ? { notes: f.notes } : {}) })
      })
    }
  })
  it('handles a death, a restricted-duty case, a privacy case and the 180-day cap', () => {
    const row = (extra: Record<string, unknown>) => csvRows(run('osha_300', [createIncident(p, { ...sampleFall, ...extra } as any)]).files[0]!.content as string)[1]!
    expect(row({ fatality: true, date_of_death: '2026-03-14' }).slice(6, 10)).toEqual(['X', '', '', ''])
    expect(row({ days_away: 0, severity: 'recordable' }).slice(6, 12)).toEqual(['', '', 'X', '', '0', '20'])
    expect(row({ days_away: 0, days_restricted: 0, severity: 'recordable' }).slice(6, 10)).toEqual(['', '', '', 'X'])
    expect(row({ privacy_case: true })[1]).toBe('Privacy Case')
    expect(row({ days_away: 400 })[10]).toBe('180')
  })
  it('refuses, listing each blank entry, instead of producing an incomplete form', () => {
    const thin = createIncident(p, { title: 'Cut hand', occurred_at: '2026-05-01T08:00:00', category: 'struck_by', severity: 'recordable', job_site: 'Harbor Street Medical Office Building', description: 'Cut by sheet metal.' })
    const error = (() => { try { run('osha_300', [thin]) } catch (e) { return e as ExportError } })()!
    expect(error.code).toBe('invalid_records')
    expect(error.problems.map((x) => x.replace(/ \([^)]*\)/, ''))).toEqual([
      '"Cut hand": "Job title or trade" is blank',
      '"Cut hand": "Injury or illness, and the part of the body affected" is blank',
      '"Cut hand": "Object or substance that directly harmed the craft worker" is blank',
      '"Cut hand": "Injury or type of illness" is blank',
      '"Cut hand": "Craft worker\'s full name" is blank',
    ])
    expect(() => runExport(p, ADAPTERS, { formatId: 'osha_300', incidents: [fall], options: { year: 2026 } })).toThrow(/needs the year, the establishment and who completed it/)
  })
})

describe('feature flag: the OSHA export is on for the pilot customer only', () => {
  it('runs for the pilot tenant and is refused for another construction tenant', () => {
    const p = pilot()
    const other = notPilot()
    expect(exportAvailability(p, 'osha_300')).toEqual({ available: true })
    expect(exportAvailability(other, 'osha_300')).toEqual({ available: false, reason: 'feature_off' })
    const record = createIncident(other, { ...sampleFall })
    expect(() => runExport(other, ADAPTERS, { formatId: 'osha_300', incidents: [record], options: exportOptions })).toThrow('This export is not switched on for Example Crane Service.')
  })
  it('is switched by one line of the tenant file', () => {
    const base = JSON.parse(readFileSync('tenants/example-construction.json', 'utf8'))
    expect(exportAvailability(boot({ ...base, enabled_features: ['osha_recordkeeping_export'] }), 'osha_301').available).toBe(true)
  })
  it('offers no format without an adapter, and never exports another tenant\'s records', () => {
    // A format a vertical declares without naming an adapter is declared, not offered.
    const undeclared = structuredClone(pilot().vertical)
    delete undeclared.compliance_export_formats.find((f) => f.id === 'records_export')!.adapter
    expect(exportAvailability({ ...pilot(), vertical: undeclared }, 'records_export')).toEqual({ available: false, reason: 'no_adapter' })
    const p = pilot()
    const foreign = { ...createIncident(p, { ...sampleFall }), tenant_id: 'someone_else' }
    expect(() => runExport(p, ADAPTERS, { formatId: 'osha_300', incidents: [foreign], options: exportOptions })).toThrow(/do not belong to Pilot Builders Inc\./)
  })
  it('fails at startup if the vertical file drops a field or tier the adapter reads', () => {
    const v = structuredClone(pilot().vertical)
    v.incidents.required_intake_fields = v.incidents.required_intake_fields.filter((f) => f.id !== 'harmful_object')
    v.compliance_export_formats[1]!.adapter = 'no_such_adapter'
    expect(checkAdapters(v, ADAPTERS, 'construction.json').map((i) => i.message)).toEqual([
      'adapter "osha_recordkeeping" needs the intake field "harmful_object", which incidents.required_intake_fields does not define',
      `adapter "no_such_adapter" does not exist (known: ${[...ADAPTERS.keys()].join(', ')})`,
      // The 300A reads the same fields, so it is named again.
      'adapter "osha_recordkeeping" needs the intake field "harmful_object", which incidents.required_intake_fields does not define',
    ])
    expect(() => boot({ tenant_id: 't', vertical_id: 'construction', display_name: 'T', product_name: 'P', enabled_feature: [] })).toThrow(ConfigError)
  })
})

describe('the shared code reads configuration', () => {
  it('has no code that asks which vertical is running, outside the compliance adapters', () => {
    const names = new RegExp(`['"\`](${shippedVerticalIds().join('|')})['"\`]`)
    const comparisons = /vertical_id\s*(===|!==|==|!=)\s*['"`]/
    const files = sharedSource()
    expect(files.length).toBeGreaterThan(15)
    expect(files.filter((f) => names.test(f.text) || comparisons.test(f.text)).map((f) => f.file)).toEqual([])
  })
})

describe('nothing forbidden reaches a prompt, a draft or a screen', () => {
  const p = boot({ tenant_id: 'leak_test', vertical_id: 'construction', display_name: 'Leak Test Co.', product_name: 'Crane Safety Ops' })
  const sop = { reference: 'SOP-1', title: 'Sample procedure', text: 'Step one. Stop work. Step two. Report it to the person in charge.' }
  const ids = templateIdsFor(p.vertical, SHARED_TEMPLATES)
  const inputs = (id: string) => Object.fromEntries(resolveTemplate(p.vertical, id).inputs.map((n) => [n, `sample ${n}`]))

  it('renders no forbidden term into any prompt', () => {
    for (const id of ids) {
      const prompt = renderPrompt(p, { templateId: id, inputs: inputs(id), sourceSop: sop })
      expect(findForbiddenTerms(p.vertical, `${prompt.user}`), id).toEqual([])
    }
  })
  it('generates no forbidden term into any content, and every draft passes validation', async () => {
    const generate = createSampleGenerator(p)
    for (const id of ids) {
      const record = await generateContent(p, { templateId: id, inputs: inputs(id), sourceSop: sop, requestedBy: 'u' }, { generate, store: createMemoryStore() })
      expect(findForbiddenTerms(p.vertical, record.body), id).toEqual([])
      expect(record.validation.passed, id).toBe(true)
    }
  })
  it('catches a forbidden term when one is planted', () => {
    const term = p.vertical.prompt_context.forbidden_terms[0]!.term
    expect(findForbiddenTerms(p.vertical, `Report it to the ${term}.`).length).toBeGreaterThan(0)
  })
})

describe('a construction customer working in Spanish', () => {
  const p = notPilot()
  const es = p.forLocale('es')
  const en = p.forLocale('en')
  const locales = p.vertical.terminology.locales
  const vars = { count: 2, severity: 'registrable', title: 'Caída', hours: 8, number: 1, reference: 'PS-4', rulebook_name: 'Plan 2026', tenant_name: 'Constructora', product_name: 'Plataforma' }

  it('has a Spanish word for every term and a Spanish wording for every label, so nothing falls back to English', () => {
    expect(Object.keys(locales.es!.concepts).sort()).toEqual(Object.keys(locales.en!.concepts).sort())
    expect(Object.keys(locales.es!.extensions).sort()).toEqual(Object.keys(locales.en!.extensions).sort())
    const keys = [...new Set([...Object.keys(loadPlatformLabels().en!), ...Object.keys(locales.en!.labels)])].sort()
    expect(Object.keys(locales.es!.labels).sort()).toEqual(keys)
    // A label that reads the same in both languages is one that carries only a name or a number.
    const same = keys.filter((k) => es.label(k, vars) === en.label(k, vars))
    expect(same).toEqual(['app.title', 'common.no', 'export.title', 'tenant.name'])
  })

  it('takes "un" or "una" from the term, and the plural from the count', () => {
    expect(es.label('worksite.pick')).toBe('Elija una obra')
    expect(es.term('supervisor', { article: true })).toBe('un capataz')
    expect(es.label('certification.expiring', { count: 1 })).toBe('1 certificación de capacitación por vencer')
    expect(es.label('certification.expiring', { count: 2 })).toBe('2 certificaciones de capacitación por vencer')
    expect(es.label('nav.incidents')).toBe('Lesiones registrables y casi accidentes')
    expect(es.label('incident.new')).toBe('Registrar: lesión registrable o casi accidente')
    expect(es.roleLabel('foreman')).toBe('Capataz')
  })

  it('leaves the English wording as it was', () => {
    expect(en.label('worksite.pick')).toBe('Choose a job site')
    expect(en.label('nav.shift_briefing')).toBe('Toolbox Talk')
  })
})
