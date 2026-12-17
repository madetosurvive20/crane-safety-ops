import { z } from 'zod'
import { textPdf } from '../../export/pdf.ts'
import { type AdapterInput, type AdapterOutput, type ComplianceAdapter, ExportError, type TrainingRecord } from '../adapter.ts'

/**
 * Training records for any line of work: one file of signed exams, one of
 * signed module completions, and a printable record per person. The line under
 * each person's title and the start of every file name are the vertical's
 * `training_records_export`; for construction they read "29 CFR Part 1926 -
 * records of safety training" and "safety-training-records".
 *
 * The last two columns of each file are the module version, and whether that
 * version was assigned by an import of earlier records.
 *
 * It is a record of instruction kept by the customer. It is not a form any
 * regulator issues, and it files nothing with anyone.
 */
const Options = z.strictObject({
  /** Only records completed on or after this day. */
  from: z.iso.date().optional(),
  /** Only records completed on or before this day. */
  to: z.iso.date().optional(),
  generated_on: z.iso.date().optional(),
})

const BACKFILLED = 'assigned by import; not proof of the wording seen'

export const EXAM_COLUMNS: { name: string; value: (r: TrainingRecord) => string }[] = [
  { name: 'exam_code', value: (r) => r.exam_code ?? '' },
  { name: 'exam_date', value: (r) => r.completed_on },
  { name: 'emp_num', value: (r) => r.worker_number },
  { name: 'emp_name', value: (r) => r.worker_name },
  { name: 'score', value: (r) => (r.score === null ? '' : String(r.score)) },
  { name: 'passed', value: (r) => (r.passed === null ? '' : r.passed ? 'true' : 'false') },
  { name: 'modules', value: (r) => r.covered_modules.map((m) => m.code ?? m.title).join(' ') },
  { name: 'instructor_name', value: (r) => r.instructor_name ?? '' },
  { name: 'instructor_num', value: (r) => r.instructor_number ?? '' },
  { name: 'signed_name', value: (r) => r.signed_name ?? '' },
  { name: 'signed_at', value: (r) => r.signed_at ?? '' },
  { name: 'notes', value: (r) => r.notes ?? '' },
  { name: 'module_versions', value: (r) => r.covered_modules.map((m) => `${m.code ?? m.title} v${m.version}`).join(' ') },
  { name: 'version_note', value: (r) => (r.version_backfilled ? BACKFILLED : '') },
]

export const COMPLETION_COLUMNS: { name: string; value: (r: TrainingRecord) => string }[] = [
  { name: 'completed_on', value: (r) => r.completed_on },
  { name: 'emp_num', value: (r) => r.worker_number },
  { name: 'emp_name', value: (r) => r.worker_name },
  { name: 'module_id', value: (r) => r.module_code ?? '' },
  { name: 'module_name', value: (r) => r.module_title ?? '' },
  { name: 'instructor_name', value: (r) => r.instructor_name ?? '' },
  { name: 'instructor_num', value: (r) => r.instructor_number ?? '' },
  { name: 'module_version', value: (r) => (r.module_version === null ? '' : String(r.module_version)) },
  { name: 'version_note', value: (r) => (r.version_backfilled ? BACKFILLED : '') },
]

const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)
const csv = (columns: { name: string; value: (r: TrainingRecord) => string }[], rows: TrainingRecord[]) =>
  [columns.map((c) => c.name), ...rows.map((r) => columns.map((c) => c.value(r)))].map((line) => line.map(cell).join(',')).join('\r\n') + '\r\n'

function build(input: AdapterInput): AdapterOutput {
  const parsed = Options.safeParse(input.options)
  if (!parsed.success) throw new ExportError('invalid_options', 'The training records export takes an optional "from" and "to" date (YYYY-MM-DD).', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
  const { from, to } = parsed.data
  const inRange = (r: TrainingRecord) => (!from || r.completed_on >= from) && (!to || r.completed_on <= to)
  const order = (a: TrainingRecord, b: TrainingRecord) => a.completed_on.localeCompare(b.completed_on) || a.worker_number.localeCompare(b.worker_number) || a.id.localeCompare(b.id)
  const included = input.training_records.filter(inRange).sort(order)
  const exams = included.filter((r) => r.record_kind === 'exam')
  const completions = included.filter((r) => r.record_kind === 'module_completion')

  const { terminology: t, tenant } = input
  const range = from || to ? `${from ?? 'the beginning'} to ${to ?? 'today'}` : 'all dates'
  const wording = input.vertical.training_records_export!
  const workers = [...new Map(included.map((r) => [r.worker_number, r.worker_name])).entries()].sort(([a], [b]) => a.localeCompare(b))
  const pages = workers.map(([number, name]) => {
    const own = included.filter((r) => r.worker_number === number)
    return [
      `# ${tenant.display_name}: ${t.term('certification', { casing: 'title' })} Record`,
      `${wording.regulation_line} - ${range}`,
      '',
      `${t.term('worker', { casing: 'title' })}: ${name}    Number: ${number}`,
      '',
      '# Exams',
      ...(own.some((r) => r.record_kind === 'exam') ? [] : ['None in this period.']),
      ...own
        .filter((r) => r.record_kind === 'exam')
        .map((r) => `${r.completed_on}  ${r.exam_code ?? ''}  score ${r.score ?? '-'}  ${r.passed ? 'PASSED' : 'NOT PASSED'}  covering ${r.covered_modules.map((m) => `${m.code ?? m.title} v${m.version}`).join(', ') || 'no modules listed'}  instructor ${r.instructor_name ?? '-'} (${r.instructor_number ?? '-'})  signed ${r.signed_name ?? '-'}`),
      '',
      '# Module completions',
      ...(own.some((r) => r.record_kind === 'module_completion') ? [] : ['None in this period.']),
      ...own
        .filter((r) => r.record_kind === 'module_completion')
        .map((r) => `${r.completed_on}  ${r.module_code ?? ''}  ${r.module_title ?? ''}  version ${r.module_version ?? '-'}  instructor ${r.instructor_name ?? '-'} (${r.instructor_number ?? '-'})`),
      '',
      ...(own.some((r) => r.version_backfilled) ? ['Module versions on records made before the move to this platform were assigned by the import. They are not proof of the wording seen at the time.'] : []),
      `Extract of the records held for ${tenant.display_name}${parsed.data.generated_on ? `, made ${parsed.data.generated_on}` : ''}.`,
    ]
  })
  const stem = `${wording.file_stem}${from ? `-from-${from}` : ''}${to ? `-to-${to}` : ''}`
  return {
    files: [
      { name: `${stem}-exams.csv`, media_type: 'text/csv', content: csv(EXAM_COLUMNS, exams) },
      { name: `${stem}-completions.csv`, media_type: 'text/csv', content: csv(COMPLETION_COLUMNS, completions) },
      { name: `${stem}.pdf`, media_type: 'application/pdf', content: textPdf(pages.length ? pages : [[`# ${tenant.display_name}: no training records for ${range}`]]) },
    ],
    included: included.map((r) => r.id),
    excluded: [],
  }
}

export const trainingRecordsAdapter: ComplianceAdapter = {
  id: 'training_records',
  vertical_id: null,
  formats: ['part243_training_records', 'safety_training_records'],
  reads: ['training_records'],
  requires_intake_fields: [],
  requires_severity_tiers: [],
  check: (vertical) => (vertical.training_records_export ? [] : ['the training records export takes its heading and file names from training_records_export, and the vertical has none']),
  build: (_formatId, input) => build(input),
}
