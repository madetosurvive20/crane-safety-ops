import { createHash } from 'node:crypto'
import { z } from 'zod'
import { EXPORT_ROW_CAP } from '../../db/exportable.ts'
import { rowsToCsv } from '../../export/csv.ts'
import { type AdapterInput, type AdapterOutput, type ComplianceAdapter, ExportError, type ExportFile } from '../adapter.ts'
import type { RecordSet } from '../records.ts'
import { retentionFamily } from '../retention.ts'

/**
 * Records export: every table of one family on the vertical's retention
 * schedule, for one period, as one CSV per table, with a manifest that names
 * the authority for keeping the records and carries a SHA-256 hash of every
 * file, so a copy can be proved unaltered.
 *
 * This adapter serves any vertical. The families, their tables and every word
 * about retention come from the vertical's own file; nothing here knows what
 * industry it is exporting for.
 *
 * What it will not do:
 *   - produce an empty export for a family the platform does not hold. It
 *     refuses, and says the platform does not hold those records;
 *   - leave a table out quietly. Every table of the family is in the manifest:
 *     with its file, or with the reason it could not be read;
 *   - pass a cut table off as complete. A table over the row limit is marked
 *     truncated in the manifest and in the export's own record;
 *   - state a period the rows were not read for. Each set of rows says what
 *     period it was read for, and a set read for any other period is refused.
 */

const Options = z.strictObject({
  family: z.string().min(1),
  from: z.iso.date(),
  to: z.iso.date(),
  exported_by: z.string().trim().min(1),
})

interface ManifestFile {
  table: string
  filename: string
  rows: number
  bytes: number
  sha256: string
  truncated?: true
  whole_table?: true
  also_named_by?: string
  undated_rows?: number
  left_out?: string
  error?: string
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** A word of the vertical's as a key in a file: "general contractor" becomes "general_contractor". */
const asKey = (word: string) => word.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'tenant'

function build(input: AdapterInput): AdapterOutput {
  const { vertical, tenant, terminology } = input
  const parsed = Options.safeParse(input.options)
  if (!parsed.success) {
    throw new ExportError(
      'invalid_options',
      'A records export needs the record family, the first and the last day of the period, and who is exporting.',
      parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`),
    )
  }
  const { family: familyId, from, to, exported_by } = parsed.data
  if (to < from) throw new ExportError('invalid_options', `The period ends (${to}) before it starts (${from}).`)

  const family = retentionFamily(vertical, tenant, familyId)
  if (!family) {
    throw new ExportError('invalid_options', `"${familyId}" is not a family on the retention schedule.`, [`The schedule has: ${vertical.record_retention.map((f) => f.family).join(', ') || 'nothing'}.`])
  }
  if (family.tables.length === 0) {
    throw new ExportError('not_held', `${family.title} is on the retention schedule, but this platform does not hold those records for ${tenant.display_name}, so there is nothing it can export. Nothing was exported.`)
  }

  const problems: string[] = []
  const sets = new Map<string, RecordSet>()
  for (const set of input.record_sets) {
    if (!family.tables.includes(set.table)) problems.push(`rows of "${set.table}" were handed over, and that table is not in the family "${family.family}"`)
    else if (sets.has(set.table)) problems.push(`rows of "${set.table}" were handed over twice`)
    else sets.set(set.table, set)
    if (set.from !== from || set.to !== to) problems.push(`the rows of "${set.table}" were read for ${set.from} to ${set.to}, not for ${from} to ${to}`)
    if (set.error && set.rows.length) problems.push(`"${set.table}" is marked as unreadable and yet has rows`)
  }
  for (const table of family.tables) if (!sets.has(table)) problems.push(`no rows were handed over for "${table}"; an empty table is handed over as an empty set, never left out`)
  const zones = [...new Set(input.record_sets.map((s) => s.time_zone))]
  if (zones.length > 1) problems.push(`the tables were read in different time zones (${zones.join(', ')})`)
  if (problems.length) throw new ExportError('invalid_records', 'The rows handed over do not make up this export; nothing was exported.', problems)

  const base = `records-${family.family}-${from}_${to}`
  const files: ExportFile[] = []
  const entries: ManifestFile[] = []
  const included: string[] = []
  const excluded: { record_id: string; reason: string }[] = []

  for (const table of family.tables) {
    const set = sets.get(table)!
    const filename = `${base}-${table}.csv`
    if (set.error) {
      entries.push({ table, filename, rows: 0, bytes: 0, sha256: '', error: set.error })
      excluded.push({ record_id: table, reason: `The table could not be read, so it is not in this export: ${set.error}` })
      continue
    }
    const cut = set.rows.length > EXPORT_ROW_CAP
    const rows = cut ? set.rows.slice(0, EXPORT_ROW_CAP) : set.rows
    const truncated = cut || set.truncated
    const csv = rowsToCsv(rows)
    const notes: string[] = []
    if (truncated) notes.push(`Cut at ${EXPORT_ROW_CAP.toLocaleString('en-US')} rows: there are more rows for this period than one export carries. Export a shorter period to get every row.`)
    if (set.whole_table) notes.push('This table has no date of its own. It was exported whole, not for the period.')
    if (set.also_named_by) notes.push(`Holds the rows dated in the period, and also every row that a ${set.also_named_by} row of the period refers to, whenever it was added.`)
    if (set.undated_rows) notes.push(`${set.undated_rows.toLocaleString('en-US')} of the rows ${set.undated_rows === 1 ? 'has' : 'have'} no date on record. A row that cannot be placed in time is in every period's export.`)
    if (set.left_out) notes.push(set.left_out)
    files.push({ name: filename, media_type: 'text/csv', content: csv, ...(notes.length ? { notes } : {}) })
    entries.push({
      table,
      filename,
      rows: rows.length,
      bytes: Buffer.byteLength(csv, 'utf8'),
      sha256: sha256(csv),
      ...(truncated ? { truncated: true as const } : {}),
      ...(set.whole_table ? { whole_table: true as const } : {}),
      ...(set.also_named_by ? { also_named_by: set.also_named_by } : {}),
      ...(set.undated_rows ? { undated_rows: set.undated_rows } : {}),
      ...(set.left_out ? { left_out: set.left_out } : {}),
    })
    rows.forEach((row, i) => included.push(typeof row.id === 'string' || typeof row.id === 'number' ? `${table}:${row.id}` : `${table}#${i + 1}`))
  }

  const manifest = {
    [asKey(terminology.term('tenant'))]: tenant.display_name,
    family: family.family,
    title: family.title,
    authority: family.authority,
    minimum: family.minimum,
    ...(family.regulatory_floor ? { regulatory_floor: family.regulatory_floor } : {}),
    ...(family.not_held ? { not_held: family.not_held } : {}),
    range: { from, to, time_zone: zones[0] ?? 'UTC' },
    exported_at: input.generated_at,
    exported_by,
    files: entries,
    how_to_verify:
      'sha256sum <file>.csv and compare with the sha256 listed here. The SHA-256 of this manifest itself is in the result the platform returned for this export, and in its export log where the export was logged.',
  }
  files.push({
    name: `${base}-manifest.json`,
    media_type: 'application/json',
    content: JSON.stringify(manifest, null, 2),
    ...(family.not_held ? { notes: [`This export is not the whole of the family. Not held by this platform, and so not here: ${family.not_held}`] } : {}),
  })
  return { files, included, excluded }
}

export const recordsExportAdapter: ComplianceAdapter = {
  id: 'records_export',
  vertical_id: null,
  formats: ['records_export'],
  reads: ['record_sets'],
  requires_intake_fields: [],
  requires_severity_tiers: [],
  check: (vertical) => (vertical.record_retention.length ? [] : ['needs a retention schedule, and the file has no record_retention']),
  build: (_formatId, input) => build(input),
}
