import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExportError, type ExportFile, type ExportRequest, type ExportResult, runExport } from '../src/compliance/adapter.ts'
import { ADAPTERS } from '../src/compliance/registry.ts'
import { type PdfFont, pdfText, textWidth } from '../src/export/pdf.ts'
import type { Platform } from '../src/startup.ts'
import { PRINTED_AT } from './fixtures/crane-fixtures.ts'
import { boot } from './support.ts'

export const sha256 = (content: string | Uint8Array): string => createHash('sha256').update(typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)).digest('hex')

/** A copy that can be altered freely, to make a record wrong in one way. */
export const copy = (value: unknown): any => structuredClone(value)

const exampleCompany = () => JSON.parse(readFileSync('tenants/example-construction.json', 'utf8'))
/** The example crane company with something about it changed, e.g. the name of the software's provider. */
export const companyWith = (extra: Record<string, unknown>): Platform => boot({ ...exampleCompany(), ...extra })
/** The example crane company with no time zone of its own: days and times are then counted in UTC. */
export function companyInUtc(): Platform {
  const tenant = exampleCompany()
  delete tenant.time_zone
  return boot(tenant)
}

/** A scratch folder holding the shipped vertical, optionally altered. */
export function verticalsWith(mutate: { construction?: (raw: any) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'verticals-'))
  for (const name of ['construction'] as const) {
    const raw = JSON.parse(readFileSync(`verticals/${name}.json`, 'utf8'))
    mutate[name]?.(raw)
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(raw))
  }
  return dir
}

/** Runs an export the way the platform runs it, at the fixed moment the sample records are printed. */
export const exportAt = (scope: Platform, request: ExportRequest, at: Date = PRINTED_AT): ExportResult => runExport(scope, ADAPTERS, request, { now: () => at })

const NOT_REFUSED = 'the export was expected to be refused, and it went through'

/** The refusal an export ends in. Anything else, a result or some other error, fails the test. */
export function refusal(work: () => unknown): ExportError {
  try {
    work()
  } catch (error) {
    if (error instanceof ExportError) return error
    throw error
  }
  throw new Error(NOT_REFUSED)
}

export async function refused(work: Promise<unknown>): Promise<ExportError> {
  try {
    await work
  } catch (error) {
    if (error instanceof ExportError) return error
    throw error
  }
  throw new Error(NOT_REFUSED)
}

export function fileNamed(result: ExportResult, name: string): ExportFile {
  const file = result.files.find((f) => f.name === name)
  if (!file) throw new Error(`the export has no file named ${name}; it has: ${result.files.map((f) => f.name).join(', ')}`)
  return file
}

/** The text of a PDF, one entry per printed line, across all its pages. */
export const pdfLines = (content: string | Uint8Array): string[] => pdfText(content as Uint8Array).split(/[\n\f]/)

/** The lines printed after one heading and before the next. */
export function between(lines: string[], from: string, to: string): string[] {
  const [start, end] = [lines.indexOf(from), lines.indexOf(to)]
  if (start < 0 || end < start) throw new Error(`"${from}" followed by "${to}" is not in the print`)
  return lines.slice(start + 1, end)
}

export interface PageMarks {
  /** Every piece of text: where its top left corner is, how tall it is, and how wide it sets. */
  texts: { text: string; x: number; top: number; size: number; width: number }[]
  /** Every filled box. */
  boxes: { x: number; top: number; width: number; height: number; gray: number }[]
}

const FONTS: Record<string, PdfFont> = { F1: 'regular', F2: 'bold', F3: 'mono' }

/** What a laid-out PDF puts on each page, measured in points from the top left corner, as the writer places it. */
export function pdfMarks(pdf: string | Uint8Array, pageHeight = 792): PageMarks[] {
  const raw = Buffer.from(pdf as Uint8Array).toString('latin1')
  const pages: PageMarks[] = []
  const head = /<<([^<>]*)\/Length (\d+)([^<>]*)>>\nstream\n/g
  let found: RegExpExecArray | null
  while ((found = head.exec(raw))) {
    const body = raw.slice(head.lastIndex, head.lastIndex + Number(found[2]))
    head.lastIndex += Number(found[2])
    if (/\/Subtype \/Image/.test(`${found[1]}${found[3]}`)) continue
    const texts = [...body.matchAll(/^BT [\d.]+ g \/(F\d) ([\d.]+) Tf 1 0 0 1 ([\d.-]+) ([\d.-]+) Tm \(((?:\\.|[^\\)])*)\) Tj ET$/gm)].map((m) => {
      const size = Number(m[2])
      const text = m[5]!.replace(/\\([\\()])/g, '$1')
      return { text, x: Number(m[3]), top: pageHeight - Number(m[4]) - size * 0.8, size, width: textWidth(text, size, FONTS[m[1]!]!) }
    })
    const boxes = [...body.matchAll(/^([\d.]+) g ([\d.-]+) ([\d.-]+) ([\d.]+) ([\d.]+) re f$/gm)].map((m) => ({ gray: Number(m[1]), x: Number(m[2]), width: Number(m[4]), height: Number(m[5]), top: pageHeight - Number(m[3]) - Number(m[5]) }))
    pages.push({ texts, boxes })
  }
  return pages
}

/** Pairs of text printed on top of each other, as "first / second" for each pair. Empty means nothing is printed over anything else. */
export function overprints(pdf: string | Uint8Array): string[] {
  const out: string[] = []
  for (const [p, page] of pdfMarks(pdf).entries()) {
    for (const [i, a] of page.texts.entries()) {
      for (const b of page.texts.slice(i + 1)) {
        const across = a.x < b.x + b.width - 0.01 && b.x < a.x + a.width - 0.01
        const down = a.top < b.top + b.size - 0.01 && b.top < a.top + a.size - 0.01
        if (across && down && a.text.trim() && b.text.trim()) out.push(`page ${p + 1}: "${a.text}" / "${b.text}"`)
      }
    }
  }
  return out
}

/** How many pictures a PDF carries. */
export const pictureCount = (pdf: string | Uint8Array): number => (Buffer.from(pdf as Uint8Array).toString('latin1').match(/\/Subtype \/Image/g) ?? []).length
