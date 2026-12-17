import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { runExport } from '../src/compliance/adapter.ts'
import { COMPLETION_COLUMNS, EXAM_COLUMNS } from '../src/compliance/adapters/training-records.ts'
import { ADAPTERS } from '../src/compliance/registry.ts'
import { ContentRuleError, approveContent, generateContent } from '../src/content/pipeline.ts'
import { createSampleGenerator } from '../src/content/sample.ts'
import { addCorrectiveAction, databaseContentStore, loadIncidents, loadTrainingRecords, logExport, publishTrainingModule, recordCompletion, saveIncident } from '../src/db/records.ts'
import { syncTenant, syncVertical } from '../src/db/sync.ts'
import { pdfText } from '../src/export/pdf.ts'
import { createIncident } from '../src/incidents/record.ts'
import { parseTrainingModule } from '../src/training/module.ts'
import { count, platformDb } from './db-support.ts'
import { boot, exportOptions, fallProtectionSop, sampleFall } from './support.ts'

const pilot = () => boot(JSON.parse(readFileSync('tenants/pilot-construction.json', 'utf8')))
async function constructionDb() {
  const p = pilot()
  const db = await platformDb()
  await syncVertical(db, p.vertical)
  await syncTenant(db, p.tenant)
  return { p, db }
}

describe('new records are stored in the same tables, for any vertical', () => {
  it('stores a construction incident and reads it back unchanged', async () => {
    const { p, db } = await constructionDb()
    const record = createIncident(p, { ...sampleFall })
    await saveIncident(db, record)
    expect(await loadIncidents(db, p.tenant.tenant_id)).toEqual([record])
    expect(await db.query('select i.title, i.status, c.category, c.severity, i.fields ->> \'employee_name\' as employee from incident_record i join incident_classification c on c.incident_id = i.id')).toEqual([
      { title: 'Fall from stepladder at level 3 east stair', status: 'open', category: 'fall', severity: 'serious_injury_or_fatality', employee: 'Jordan Example' },
    ])
    // What was read back produces the same federal export as the original.
    const [a, b] = [record, (await loadIncidents(db, p.tenant.tenant_id))[0]!].map((r) => runExport(p, ADAPTERS, { formatId: 'osha_300', incidents: [r], options: exportOptions }).manifest)
    expect(b).toEqual(a)
  })
  it('lets the database refuse a severity or category the vertical file does not define', async () => {
    const { p, db } = await constructionDb()
    const record = createIncident(p, { ...sampleFall })
    await expect(saveIncident(db, { ...record, fields: { ...record.fields, severity: 'critical' } })).rejects.toThrow(/foreign key/)
    await expect(saveIncident(db, { ...record, fields: { ...record.fields, category: 'not_a_category' } })).rejects.toThrow(/foreign key/)
    expect(await count(db, 'incident_record')).toBe(0)
  })
  it('stores an approved module as four levels, versions it, and pins each completion to the version in force', async () => {
    const { p, db } = await constructionDb()
    const sop = fallProtectionSop()
    const store = databaseContentStore(db)
    const draft = await generateContent(p, { templateId: 'training_module_draft', inputs: { topic: 'Fall protection', audience: 'New craft workers' }, sourceSop: sop, requestedBy: 'u1' }, { generate: createSampleGenerator(p), store })
    expect((await store.get(draft.id))!.status).toBe('draft')
    expect(await store.published(p.tenant.tenant_id)).toEqual([])
    const approved = await approveContent(p, store, draft.id, { user_id: 'director', role_id: 'safety_director' })
    expect((await store.published(p.tenant.tenant_id)).map((r) => r.id)).toEqual([approved.id])

    const module = parseTrainingModule(approved.body).module!
    const details = { source_sop_reference: sop.reference, regulatory_citations: ['29 CFR 1926.501', '29 CFR 1926.503'], passing_threshold: 80, recertification_interval_days: 365, approved_by: 'director' }
    const first = await publishTrainingModule(db, p, module, details)
    expect(first.version).toBe(1)
    expect(await db.query('select tenant_id, vertical_id, source_sop_reference, regulatory_citations, passing_threshold::float as passing_threshold, recertification_interval_days, version from training_module')).toEqual([
      { tenant_id: 'pilot_builders', vertical_id: 'construction', source_sop_reference: 'SSP-07 rev 3', regulatory_citations: ['29 CFR 1926.501', '29 CFR 1926.503'], passing_threshold: 80, recertification_interval_days: 365, version: 1 },
    ])
    expect([await count(db, 'training_section'), await count(db, 'content_block'), await count(db, 'knowledge_check')]).toEqual([5, 11, 5])
    expect(await count(db, 'training_section where learning_objective is null')).toBe(0)
    expect(await count(db, "knowledge_check where rule_citation not like '29 CFR 1926.50%'")).toBe(0)

    await db.exec("insert into worker (tenant_id, vertical_id, worker_number, display_name) values ('pilot_builders', 'construction', 'W-1', 'Jordan Example')")
    const before = await recordCompletion(db, { tenant_id: 'pilot_builders', worker_number: 'W-1', module_id: first.module_id, completed_on: '2026-04-01', score: 90, passed: true, signed_name: 'Sam Reviewer' })

    const revised = { ...module, title: `${module.title} (revised)`, sections: module.sections.slice(0, 4) }
    const second = await publishTrainingModule(db, p, revised, { ...details, module_id: first.module_id })
    expect(second).toEqual({ module_id: first.module_id, version: 2 })
    const after = await recordCompletion(db, { tenant_id: 'pilot_builders', worker_number: 'W-1', module_id: first.module_id, completed_on: '2027-04-01', score: 95, passed: true })

    expect([before.module_version, after.module_version]).toEqual([1, 2])
    // Both versions are on record with their own content; the earlier completion still points at the earlier wording.
    expect(await db.query("select v.version, v.backfilled, jsonb_array_length(v.content -> 'sections') as sections, v.content ->> 'title' as title from training_module_version v order by v.version")).toEqual([
      { version: 1, backfilled: false, sections: 5, title: module.title },
      { version: 2, backfilled: false, sections: 4, title: `${module.title} (revised)` },
    ])
    expect((await loadTrainingRecords(db, 'pilot_builders')).map((r) => [r.completed_on, r.module_version, r.version_backfilled, r.worker_name])).toEqual([
      ['2026-04-01', 1, false, 'Jordan Example'],
      ['2027-04-01', 2, false, 'Jordan Example'],
    ])
    await expect(recordCompletion(db, { tenant_id: 'pilot_builders', worker_number: 'W-404', module_id: first.module_id, completed_on: '2026-04-01' })).rejects.toThrow(/No completion was recorded/)
    // A version that someone completed cannot be removed.
    await expect(db.exec('delete from training_module_version where version = 1')).rejects.toThrow(/foreign key/)
  })
  it('links a corrective action to a training module, and only to one of the same tenant', async () => {
    const { p, db } = await constructionDb()
    const record = createIncident(p, { ...sampleFall })
    await saveIncident(db, record)
    const module = parseTrainingModule((await generateContent(p, { templateId: 'training_module_draft', inputs: { topic: 't', audience: 'a' }, sourceSop: fallProtectionSop(), requestedBy: 'u' }, { generate: createSampleGenerator(p), store: databaseContentStore(db) })).body).module!
    const { module_id } = await publishTrainingModule(db, p, module, { source_sop_reference: 'SSP-07', regulatory_citations: [], passing_threshold: 80, approved_by: 'd' })
    const base = { tenant_id: 'pilot_builders', vertical_id: 'construction', incident_id: record.id, description: 'Retrain the crew on ladder set-up' }
    await addCorrectiveAction(db, { ...base, linked_training_module_id: module_id, due_on: '2026-04-15' })
    expect(await db.query('select a.description, m.title from corrective_action a join training_module m on m.id = a.linked_training_module_id')).toEqual([{ description: 'Retrain the crew on ladder set-up', title: module.title }])

    const other = boot({ tenant_id: 'other_contractor', vertical_id: 'construction', display_name: 'Other Crane Service', product_name: 'Crane Safety Ops' })
    await syncTenant(db, other.tenant)
    await db.exec("insert into incident_record (id, tenant_id, vertical_id, title, status) values ('10000000-0000-4000-8000-0000000000ff', 'other_contractor', 'construction', 'x', 'open')")
    await expect(addCorrectiveAction(db, { tenant_id: 'other_contractor', vertical_id: 'construction', incident_id: '10000000-0000-4000-8000-0000000000ff', description: 'x', linked_training_module_id: module_id })).rejects.toThrow(/foreign key/)
  })
  it('keeps the draft rule in the database itself', async () => {
    const { p, db } = await constructionDb()
    const store = databaseContentStore(db)
    const draft = await generateContent(p, { templateId: 'shift_briefing_draft', inputs: { date: '2026-12-15', theme: 'ladders' }, sourceSop: fallProtectionSop(), requestedBy: 'u1' }, { generate: createSampleGenerator(p), store })
    await expect(store.insert({ ...draft, id: 'other', status: 'approved' })).rejects.toThrow(ContentRuleError)
    await expect(db.exec("insert into content_draft select 'sneaky', tenant_id, vertical_id, template_id, 'approved', review, body, source_sop_reference, source_sop_title, validation, requested_by, created_at from content_draft")).rejects.toThrow(/only be saved as a draft/)
    await approveContent(p, store, draft.id, { user_id: 'director', role_id: 'safety_director' })
    await expect(db.exec("update content_draft set body = 'changed after approval'")).rejects.toThrow(/has already been approved/)
  })
})
