import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import type { Terminology } from '../i18n/terminology.ts'
import { type IncidentRecord, factsOf, optionsFor } from '../incidents/record.ts'
import { notificationsFor, obligationsFor } from '../incidents/rules.ts'
import type { TrainingModuleDraft } from '../training/module.ts'
import { textPdf } from './pdf.ts'

interface Scope {
  vertical: VerticalConfig
  tenant: TenantConfig
  terminology: Terminology
}

/** The printable report of one incident: every intake field under its own label, who is notified, what is due. */
export function incidentReportLines(scope: Scope, record: IncidentRecord): string[] {
  const { vertical, terminology: t } = scope
  const lines = [`# ${t.label('incident.report.title')}`, t.label('incident.report.generated'), '']
  for (const field of vertical.incidents.required_intake_fields) {
    const value = record.fields[field.id]
    if (value === null || value === undefined || value === '') continue
    const shown =
      typeof value === 'boolean'
        ? t.label(value ? 'common.yes' : 'common.no')
        : field.type === 'select'
          ? (optionsFor(vertical, field.id).find((o) => o.id === value)?.label ?? String(value))
          : String(value)
    lines.push(`${field.label}: ${shown}`)
  }
  const facts = factsOf(vertical, record)
  const notified = notificationsFor(vertical, facts)
  if (notified.length) lines.push('', `${t.label('incident.report.notified')}: ${notified.map((n) => t.roleLabel(n.role)).join(', ')}`)
  const due = obligationsFor(vertical, facts)
  if (due.length) {
    lines.push('', `# ${t.label('incident.report.deadlines')}`)
    for (const d of due) lines.push(`${t.label('incident.report.within_hours', { hours: d.deadline_hours })}: ${d.action} (${d.regulation_ref})`, `    ${d.to}. ${d.clock_starts}`)
  }
  return lines
}

/** The printable module with its knowledge checks, for a sign-off sheet or a binder. */
export function trainingModuleLines(scope: Scope, module: TrainingModuleDraft, source: { reference: string; title: string }): string[] {
  const t = scope.terminology
  const lines = [`# ${module.title}`, t.label('training.module.audience'), t.label('training.module.source', source), t.label('training.module.governed', { rulebook_name: scope.tenant.rulebook_name ?? t.term('rulebook') }), '', module.summary]
  for (const s of module.sections) {
    lines.push('', `# ${t.label('training.section', { number: s.section_order })}`, `${t.label('training.objective')}: ${s.learning_objective}`)
    for (const b of s.content_blocks) lines.push('', ...b.body.split('\n'))
    lines.push('', `# ${t.label('training.quiz.title')}`)
    s.knowledge_checks.forEach((k, i) => {
      lines.push(`${i + 1}. ${k.question_prompt}`, ...k.answer_options.map((o, j) => `    ${String.fromCharCode(65 + j)}. ${o}`), `    ${t.label('training.quiz.reference')}: ${k.linked_rule_citation}`)
    })
  }
  lines.push('', t.label('training.sign_off'))
  return lines
}

export const incidentReportPdf = (scope: Scope, record: IncidentRecord) => textPdf([incidentReportLines(scope, record)])
export const trainingModulePdf = (scope: Scope, module: TrainingModuleDraft, source: { reference: string; title: string }) =>
  textPdf([trainingModuleLines(scope, module, source)])
