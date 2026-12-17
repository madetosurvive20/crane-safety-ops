/**
 * Writes the sample construction outputs to a folder so a person can open them:
 *   npx tsx scripts/construction-demo.ts <output folder>
 * Uses the stand-in generator, not a real model, so it costs nothing to run.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runExport } from '../src/compliance/adapter.ts'
import { ADAPTERS } from '../src/compliance/registry.ts'
import { createMemoryStore, generateContent } from '../src/content/pipeline.ts'
import { createSampleGenerator } from '../src/content/sample.ts'
import { incidentReportPdf, trainingModulePdf } from '../src/export/reports.ts'
import { createIncident, factsOf } from '../src/incidents/record.ts'
import { obligationsFor } from '../src/incidents/rules.ts'
import { initPlatform } from '../src/startup.ts'
import { parseTrainingModule } from '../src/training/module.ts'
import { exportOptions, fallProtectionSop, sampleFall } from '../tests/support.ts'

const out = resolve(process.argv[2] ?? 'demo-output')
mkdirSync(out, { recursive: true })
const p = initPlatform({ verticalsDir: 'verticals', tenantFile: 'tenants/pilot-construction.json' })
const sop = fallProtectionSop()

const draft = await generateContent(
  p,
  { templateId: 'training_module_draft', inputs: { topic: 'Fall protection', audience: 'Craft workers new to the project' }, sourceSop: sop, requestedBy: 'demo' },
  { generate: createSampleGenerator(p), store: createMemoryStore() },
)
const { module, problems } = parseTrainingModule(draft.body)
if (!module) throw new Error(problems.join('; '))
writeFileSync(join(out, 'fall-protection-module.json'), JSON.stringify(module, null, 2))
writeFileSync(join(out, 'fall-protection-module.pdf'), trainingModulePdf(p, module, sop))

const incident = createIncident(p, { ...sampleFall })
writeFileSync(join(out, 'incident-report.pdf'), incidentReportPdf(p, incident))
for (const formatId of ['osha_300', 'osha_301']) {
  const result = runExport(p, ADAPTERS, { formatId, incidents: [incident], options: exportOptions })
  for (const f of result.files) writeFileSync(join(out, f.name), f.content)
  writeFileSync(join(out, `${formatId}-manifest.json`), JSON.stringify(result.manifest, null, 2))
}
console.log(`Module: ${module.sections.length} sections, ${module.sections.flatMap((s) => s.content_blocks).length} content blocks, ${module.sections.flatMap((s) => s.knowledge_checks).length} knowledge checks; status ${draft.status}`)
for (const d of obligationsFor(p.vertical, factsOf(p.vertical, incident), new Date('2026-03-12T16:40:00Z'))) console.log(`Deadline: ${d.deadline_hours}h, ${d.regulation_ref}, due ${d.due_at}`)
console.log(`Written to ${out}`)
