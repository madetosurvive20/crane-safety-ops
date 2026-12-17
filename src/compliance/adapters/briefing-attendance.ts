import { z } from 'zod'
import { csvCell } from '../../export/csv.ts'
import { type AdapterInput, type AdapterOutput, type ComplianceAdapter, ExportError, type ExportFile } from '../adapter.ts'

/**
 * Sign-in records for a day's briefing, whatever a line of work calls it (a
 * job briefing, a toolbox talk): who signed in and, where the briefings
 * themselves are handed over, what each one covered. The file names, the
 * columns of the sign-in file and the word for a briefing are the vertical's
 * `sign_in_sheet`.
 *
 * The sign-in file is written newest sign-in first, with a byte-order mark so
 * a spreadsheet reads the accents, one line per sign-in, no line after the
 * last. A cell holding a bare carriage return is quoted, as RFC 4180 requires.
 *
 *   - Every sign-in handed over is exported, none left out quietly.
 *   - The briefings file lists what each published briefing covered, one line
 *     per item, and is written only when briefings are handed over. A briefing
 *     that was never published covered nothing and is left out, with the
 *     reason.
 *
 * Nothing is typed over: a cell is written as it was recorded.
 */

const Options = z.strictObject({})

/** A byte-order mark, so that a spreadsheet reads the file as UTF-8. Written as an escape: the character itself is invisible in an editor. */
const BOM = '\uFEFF'

/** Rows as a spreadsheet reads them: the first row's keys are the columns, lines end in a line feed, none after the last. */
function sheet(rows: Record<string, unknown>[]): string {
  const columns = Object.keys(rows[0]!)
  return BOM + [columns.join(','), ...rows.map((row) => columns.map((c) => csvCell(row[c])).join(','))].join('\n')
}

/** An instant as two numbers, so that sign-ins made in the same millisecond still sort by the microsecond the database recorded. */
const instant = (value: string): [number, number] => [Date.parse(value), Number((/\.(\d+)/.exec(value)?.[1] ?? '').padEnd(6, '0').slice(3, 6))]
const newestFirst = (a: string, b: string) => {
  const [am, au] = instant(a)
  const [bm, bu] = instant(b)
  return bm - am || bu - au
}
function build(input: AdapterInput): AdapterOutput {
  const sheetWords = input.vertical.sign_in_sheet!
  const { singular: one, plural: many } = sheetWords.briefing
  const span = (days: string[]) => {
    const sorted = [...new Set(days)].sort()
    return sorted.length === 1 ? `the ${one} of ${sorted[0]}` : `${many} from ${sorted[0]} to ${sorted[sorted.length - 1]} (${sorted.length} days)`
  }
  const options = Options.safeParse(input.options)
  if (!options.success) throw new ExportError('invalid_options', `This export takes no options: it exports the sign-ins and ${many} it is handed.`, options.error.issues.map((i) => i.message))

  const problems: string[] = []
  const seen = new Set<string>()
  for (const s of input.briefing_attendance) {
    if (seen.has(s.id)) problems.push(`sign-in ${s.id} was handed over twice`)
    seen.add(s.id)
  }
  const days = new Set<string>()
  for (const b of input.briefings) {
    if (seen.has(`briefing ${b.id}`)) problems.push(`${one} ${b.id} was handed over twice`)
    seen.add(`briefing ${b.id}`)
    if (b.published && days.has(b.briefing_date)) problems.push(`two published ${many} are dated ${b.briefing_date}`)
    if (b.published) days.add(b.briefing_date)
  }
  if (problems.length) throw new ExportError('invalid_records', 'The records handed over cannot be exported as they are; nothing was exported.', problems)

  const signins = [...input.briefing_attendance].sort((a, b) => newestFirst(a.submitted_at, b.submitted_at) || (a.id < b.id ? -1 : 1))
  const published = input.briefings.filter((b) => b.published).sort((a, b) => (a.briefing_date < b.briefing_date ? 1 : -1))
  const excluded = input.briefings.filter((b) => !b.published).map((b) => ({ record_id: b.id, reason: `The ${one} for ${b.briefing_date} was never published, so it was not briefed and covered nothing.` }))
  if (signins.length === 0 && published.length === 0) {
    throw new ExportError('nothing_to_export', `There are no sign-ins and no published ${many} to export. No file was made.`, excluded.map((e) => e.reason))
  }

  const files: ExportFile[] = []
  if (signins.length) {
    const notes = [`${signins.length.toLocaleString('en-US')} sign-in${signins.length === 1 ? '' : 's'}, for ${span(signins.map((s) => s.briefing_date))}. Every sign-in handed over is in the file.`]
    if (input.briefings.length) {
      const unbriefed = [...new Set(signins.filter((s) => !days.has(s.briefing_date)).map((s) => s.briefing_date))].sort()
      if (unbriefed.length) notes.push(`There are sign-ins for ${unbriefed.length} day${unbriefed.length === 1 ? '' : 's'} with no published ${one} among those handed over: ${unbriefed.join(', ')}.`)
    }
    files.push({
      name: sheetWords.signins_file,
      media_type: 'text/csv',
      content: sheet(signins.map((s) => Object.fromEntries(sheetWords.columns.map((c) => [c.heading, s[c.field]])))),
      notes,
    })
  }
  if (published.length) {
    const rows = published.flatMap((b): Record<string, unknown>[] => {
      const about = { approved_by: b.approved_by, approved_at: b.approved_at }
      const lines: Record<string, unknown>[] = [
        ...(b.intro ? [{ date: b.briefing_date, item: 0, kind: 'introduction', reference: null, title: null, text: b.intro, ...about }] : []),
        ...b.items.map((item, i) => ({ date: b.briefing_date, item: i + 1, kind: item.kind, reference: item.reference, title: item.title, text: item.text, ...about })),
      ]
      // A briefing with nothing listed still shows as a line, so the day is not mistaken for one with no briefing.
      return lines.length ? lines : [{ date: b.briefing_date, item: null, kind: null, reference: null, title: null, text: null, ...about }]
    })
    const notes = [`What ${published.length.toLocaleString('en-US')} published ${published.length === 1 ? one : many} covered, one line per item, for ${span(published.map((b) => b.briefing_date))}.`]
    if (signins.length === 0) notes.push('No sign-ins were handed over, so there is no sign-in file.')
    files.push({ name: sheetWords.briefings_file, media_type: 'text/csv', content: sheet(rows), notes })
  }
  return { files, included: [...signins.map((s) => s.id), ...published.map((b) => b.id)], excluded }
}

export const briefingAttendanceAdapter: ComplianceAdapter = {
  id: 'briefing_attendance',
  vertical_id: null,
  formats: ['apb_briefings', 'toolbox_talk_sign_ins'],
  reads: ['briefing_attendance', 'briefings'],
  requires_intake_fields: [],
  requires_severity_tiers: [],
  check: (vertical) => (vertical.sign_in_sheet ? [] : ['the sign-in sheet takes its file names and columns from sign_in_sheet, and the vertical has none']),
  build: (_formatId, input) => build(input),
}
