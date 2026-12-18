import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError } from '../src/config/errors.ts'
import { csvCell, rowsToCsv } from '../src/export/csv.ts'
import { TIME_ZONE_RULE, dateIn, dayAfter, daysBetween, isTimeZone, printDay, printTime, startOfDay } from '../src/export/dates.ts'
import { folderProblem, writeExportFiles } from '../src/export/folder.ts'
import { ImageError, type Raster, decodePng, encodePng, inkPixels, pngDataUrl, pngDataUrlToBitmap, toBitmap } from '../src/export/png.ts'
import { initPlatform } from '../src/startup.ts'
import { companyWith, verticalsWith } from './export-support.ts'
import { scribble } from './fixtures/crane-fixtures.ts'

// ── CSV ──────────────────────────────────────────────────────────────────────

describe('rows written as CSV', () => {
  it('writes every column any row has, in the order first seen, with CRLF line ends', () => {
    expect(rowsToCsv([{ a: 1, b: 'x' }, { b: 'y', c: null }, { c: false, a: 0 }])).toBe('a,b,c\r\n1,x,\r\n,y,\r\n0,,false\r\n')
    // No rows is still a file: a header line with nothing in it.
    expect(rowsToCsv([])).toBe('\r\n')
  })

  it('quotes what needs quoting and nothing else', () => {
    expect([null, undefined, '', 0, false, 12.5, 10n].map(csvCell)).toEqual(['', '', '', '0', 'false', '12.5', '10'])
    expect(['a,b', 'say "hi"', 'one\ntwo', 'one\rtwo'].map(csvCell)).toEqual(['"a,b"', '"say ""hi"""', '"one\ntwo"', '"one\rtwo"'])
    // A value that is itself a list or an object is one cell of JSON.
    expect([{ a: [1, 'two'] }, [1, 2]].map(csvCell)).toEqual(['"{""a"":[1,""two""]}"', '"[1,2]"'])
  })

  it('writes a value as it was recorded, even one a spreadsheet would read as a formula', () => {
    // An export is a true copy of the record. Nothing is added in front of a value, and no space is trimmed.
    expect(['=SUM(A1:A9)', '+1 555 0100', '-12', '@handle', ' padded '].map(csvCell)).toEqual(['=SUM(A1:A9)', '+1 555 0100', '-12', '@handle', ' padded '])
  })
})

// ── Dates and times ──────────────────────────────────────────────────────────

describe('dates and times as they are printed', () => {
  it('steps and counts calendar days without a time zone to slip one', () => {
    expect(['2026-12-31', '2028-02-28', '2026-02-28', '2026-03-07', '2026-11-01'].map(dayAfter)).toEqual(['2027-01-01', '2028-02-29', '2026-03-01', '2026-03-08', '2026-11-02'])
    expect(daysBetween('2026-12-15', '2026-12-28')).toBe(13)
    expect(daysBetween('2026-12-15', '2026-12-08')).toBe(-7)
    expect(daysBetween('2026-12-15', '2026-12-15')).toBe(0)
    // Across the weekend the clocks change, a day is still a day; three years with a leap day in them are 1,096.
    expect(daysBetween('2026-03-07', '2026-03-09')).toBe(2)
    expect(daysBetween('2024-01-01', '2027-01-01')).toBe(1096)
    // Only the day counts, whatever time is written after it.
    expect(daysBetween('2026-12-15T23:59:00Z', '2026-12-16T00:01:00Z')).toBe(1)
  })

  it('prints a calendar date as the same date wherever it is printed', () => {
    expect(['2026-12-01', '2026-01-09', '2028-02-29'].map(printDay)).toEqual(['Dec 1, 2026', 'Jan 9, 2026', 'Feb 29, 2028'])
    // The date part is the date: a time written after it does not move it.
    expect(printDay('2026-12-01T03:00:00Z')).toBe('Dec 1, 2026')
    expect([null, undefined, ''].map(printDay)).toEqual(['—', '—', '—'])
    // Something that is not a date is printed as it is, not as "Invalid Date".
    expect(printDay('last Tuesday')).toBe('last Tuesday')
  })

  it("prints an instant in the zone it is given, and names the zone", () => {
    expect(printTime('2026-12-01T20:30:15Z', 'America/Chicago')).toBe('Dec 01, 2026, 02:30 PM CST')
    expect(printTime('2026-12-01T20:30:15Z', 'America/Chicago', { seconds: true })).toBe('Dec 01, 2026, 02:30:15 PM CST')
    expect(printTime('2026-07-04T18:00:00Z', 'America/Chicago')).toBe('Jul 04, 2026, 01:00 PM CDT')
    expect(printTime('2026-12-01T20:30:15Z', 'UTC')).toBe('Dec 01, 2026, 08:30 PM UTC')
    expect(printTime('2026-12-01T20:30:15+00:00', 'America/New_York', { seconds: true })).toBe('Dec 01, 2026, 03:30:15 PM EST')
    // Midnight and noon are 12:00, never 00:00 or 24:00.
    expect(printTime('2026-12-01T06:00:00Z', 'America/Chicago')).toBe('Dec 01, 2026, 12:00 AM CST')
    expect(printTime('2026-12-01T18:00:00Z', 'America/Chicago')).toBe('Dec 01, 2026, 12:00 PM CST')
    // The second before the clocks go forward, and the second they do.
    expect(printTime('2026-03-08T07:59:59Z', 'America/Chicago', { seconds: true })).toBe('Mar 08, 2026, 01:59:59 AM CST')
    expect(printTime('2026-03-08T08:00:00Z', 'America/Chicago', { seconds: true })).toBe('Mar 08, 2026, 03:00:00 AM CDT')
    expect([printTime(null, 'UTC'), printTime('', 'UTC'), printTime('noon', 'UTC')]).toEqual(['—', '—', 'noon'])
    // Only ordinary spaces: nothing a PDF font or a reader's search would stumble on.
    expect(printTime('2026-12-01T20:30:15Z', 'America/Chicago')).toMatch(/^[\x20-\x7e]+$/)
  })

  it('says which day it is in a time zone', () => {
    expect(dateIn('America/Chicago', '2026-12-16T03:00:00Z')).toBe('2026-12-15')
    expect(dateIn('UTC', '2026-12-16T03:00:00Z')).toBe('2026-12-16')
    expect(dateIn('America/Chicago', new Date('2026-12-16T06:00:00Z'))).toBe('2026-12-16')
    expect(dateIn('Pacific/Kiritimati', '2026-12-15T12:00:00Z')).toBe('2026-12-16')
  })

  it('finds the first instant of a day in a time zone', () => {
    const at = (zone: string, day: string) => startOfDay(zone, day).toISOString()
    expect(at('UTC', '2026-12-01')).toBe('2026-12-01T00:00:00.000Z')
    expect(at('America/Chicago', '2026-12-01')).toBe('2026-12-01T06:00:00.000Z')
    expect(at('America/Chicago', '2026-07-01')).toBe('2026-07-01T05:00:00.000Z')
    // The day the clocks go forward starts in standard time and is 23 hours long; the day they go back is 25.
    expect([at('America/Chicago', '2026-03-08'), at('America/Chicago', '2026-03-09')]).toEqual(['2026-03-08T06:00:00.000Z', '2026-03-09T05:00:00.000Z'])
    expect([at('America/Chicago', '2026-11-01'), at('America/Chicago', '2026-11-02')]).toEqual(['2026-11-01T05:00:00.000Z', '2026-11-02T06:00:00.000Z'])
    // East of Greenwich a day starts on the day before in UTC; zones are not all whole hours.
    expect(at('Asia/Kolkata', '2026-12-01')).toBe('2026-11-30T18:30:00.000Z')
    expect(at('Asia/Kathmandu', '2026-12-01')).toBe('2026-11-30T18:15:00.000Z')
    expect(at('Pacific/Kiritimati', '2026-12-01')).toBe('2026-11-30T10:00:00.000Z')
    expect(at('Etc/GMT+12', '2026-12-01')).toBe('2026-12-01T12:00:00.000Z')
    expect(() => startOfDay('UTC', 'tomorrow')).toThrow('"tomorrow" is not a day written YYYY-MM-DD.')
  })

  it('finds a start for every day of a year, in zones where midnight is skipped or comes twice', () => {
    // In Havana the clocks go forward at midnight and back to midnight; in the Azores they go back to midnight; Lord Howe
    // moves by half an hour. Whatever the rules are, the instant found is the first of its day, and days follow each other.
    for (const zone of ['America/Chicago', 'America/Havana', 'Atlantic/Azores', 'Australia/Lord_Howe', 'Asia/Kolkata']) {
      let previous = startOfDay(zone, '2026-01-01').getTime()
      for (let day = '2026-01-02'; day <= '2027-01-01'; day = dayAfter(day)) {
        const start = startOfDay(zone, day)
        expect(dateIn(zone, start), `${zone} ${day}`).toBe(day)
        expect(dateIn(zone, new Date(start.getTime() - 1)), `${zone} ${day}`).toBe(dateIn(zone, new Date(previous)))
        const hours = (start.getTime() - previous) / 3_600_000
        expect(hours >= 23 && hours <= 25, `${zone} ${day} follows a day of ${hours} hours`).toBe(true)
        previous = start.getTime()
      }
    }
  })

  it('takes "UTC" or a time zone by its name, and not an abbreviation or an offset', () => {
    for (const zone of ['UTC', 'America/Chicago', 'America/New_York', 'Europe/London', 'America/Indiana/Knox', 'America/Argentina/Buenos_Aires', 'Etc/GMT+6']) expect(isTimeZone(zone), zone).toBe(true)
    // "CST" is Chicago with daylight time to one program and a fixed six hours to another; "+05:00" is east of
    // Greenwich to one and west to another. Neither is taken, so that a day is the same day everywhere.
    for (const zone of ['CST', 'EST', 'CDT', 'GMT', 'Z', 'utc', '+05:00', '-06:00', 'UTC-6', 'Central', 'America/Nowhere', 'America/', '/Chicago', 'America/Chi cago', '']) expect(isTimeZone(zone), zone).toBe(false)
    expect(TIME_ZONE_RULE).toBe('must be "UTC" or a time zone name such as "America/Chicago"; an abbreviation such as "CST" or an offset such as "-06:00" is not taken')
  })
})

// ── Signature pictures ───────────────────────────────────────────────────────

interface Sample {
  name: string
  encoder: string
  colour_type: number
  bit_depth: number
  interlaced: boolean
  filters: number[] | null
  /** On a sample with Paeth rows: how many bytes have a tie that decides the pixel. */
  paeth_ties?: { left_or_upper_left: number; up_or_upper_left: number }
  png: string
  width?: number
  height?: number
  rgba?: string
}
const { samples } = JSON.parse(readFileSync('tests/fixtures/png-samples.json', 'utf8')) as { samples: Sample[] }
const bytesOf = (base64: string) => new Uint8Array(Buffer.from(base64, 'base64'))
const reason = (work: () => unknown): string => {
  try {
    work()
  } catch (error) {
    if (error instanceof ImageError) return error.message
    throw error
  }
  throw new Error('the picture was expected to be refused, and it was read')
}

describe('reading a stored signature', () => {
  it('has samples of every kind of PNG there is, written by programs other than this one', () => {
    const readable = samples.filter((s) => !s.interlaced)
    expect(samples).toHaveLength(26)
    expect([...new Set(samples.map((s) => s.encoder))].sort()).toEqual(['ImageMagick', 'Pillow', 'packed by hand'])
    // Every colour type at every depth PNG allows for it, bar 16-bit which no encoder here writes for a palette.
    expect([...new Set(readable.map((s) => `${s.colour_type}/${s.bit_depth}`))].sort()).toEqual(['0/1', '0/16', '0/2', '0/4', '0/8', '2/16', '2/8', '3/1', '3/2', '3/4', '3/8', '4/16', '4/8', '6/16', '6/8'])
    // Each of the five row filters is used by some sample, and one sample uses all five.
    expect([...new Set(readable.flatMap((s) => s.filters ?? []))].sort()).toEqual([0, 1, 2, 3, 4])
    expect(readable.some((s) => s.filters?.length === 5)).toBe(true)
    // A Paeth row guesses each byte from the nearest of three neighbours, and PNG says which wins when two are equally
    // near. In an ordinary picture that almost never decides a pixel (it does not once in the other samples), so one
    // sample is drawn to have both ties that can: 144 bytes of each. A decoder settling either the other way reads other colours.
    expect(samples.filter((s) => s.paeth_ties).map((s) => [s.name, s.paeth_ties])).toEqual([
      ['RGBA, row filter: Paeth', { left_or_upper_left: 0, up_or_upper_left: 0 }],
      ['RGBA, row filter: all five in turn', { left_or_upper_left: 0, up_or_upper_left: 0 }],
      ['RGBA, row filter: Paeth, with ties to settle', { left_or_upper_left: 144, up_or_upper_left: 144 }],
    ])
    expect(samples.filter((s) => s.interlaced).map((s) => s.name)).toEqual(['RGBA, interlaced'])
  })

  for (const sample of samples.filter((s) => !s.interlaced)) {
    it(`reads the same pixels another program reads: ${sample.name} (${sample.encoder})`, () => {
      const got = decodePng(bytesOf(sample.png))
      expect([got.width, got.height]).toEqual([sample.width, sample.height])
      expect(Buffer.from(got.rgba).equals(Buffer.from(sample.rgba!, 'base64'))).toBe(true)
    })
  }

  it('refuses an interlaced picture, saying so', () => {
    const interlaced = samples.find((s) => s.interlaced)!
    expect(reason(() => decodePng(bytesOf(interlaced.png)))).toBe('the picture is interlaced, which is not supported')
  })

  it('refuses a picture that is not one, is cut short or is damaged, and says which', () => {
    const png = encodePng({ width: 3, height: 2, rgba: new Uint8Array(24).map((_, i) => (i * 37) % 256) })
    expect(reason(() => decodePng(new Uint8Array([1, 2, 3])))).toBe('it is not a PNG picture')
    expect(reason(() => decodePng(new Uint8Array(0)))).toBe('it is not a PNG picture')
    for (const length of [20, png.length - 1, png.length - 12]) expect(reason(() => decodePng(png.slice(0, length))), `${length} of ${png.length} bytes`).toBe('the picture is cut short')
    // One byte changed anywhere in a chunk, header or data, and the checksum no longer matches.
    for (const at of [19, 45]) {
      const damaged = png.slice()
      damaged[at] = damaged[at]! ^ 0xff
      expect(reason(() => decodePng(damaged)), `byte ${at}`).toBe('the picture is damaged (a checksum does not match)')
    }
  })

  it('refuses a picture larger than any signature before unpacking it', () => {
    expect(reason(() => decodePng(encodePng({ width: 2001, height: 2000, rgba: new Uint8Array(2001 * 2000 * 4) })))).toBe('the picture is 2001 by 2000, larger than a signature')
    const atLimit = decodePng(encodePng({ width: 2000, height: 2000, rgba: new Uint8Array(2000 * 2000 * 4) }))
    expect([atLimit.width, atLimit.height, atLimit.rgba.length]).toEqual([2000, 2000, 16_000_000])
  })

  it('writes a picture that reads back as the same pixels', () => {
    const raster: Raster = { width: 37, height: 11, rgba: new Uint8Array(37 * 11 * 4).map((_, i) => (i * 73 + (i >> 3) * 5) % 256) }
    const back = decodePng(encodePng(raster))
    expect([back.width, back.height]).toEqual([37, 11])
    expect(Buffer.from(back.rgba).equals(Buffer.from(raster.rgba))).toBe(true)
  })

  it('reads a signature only from a PNG stored as a data URL', () => {
    for (const stored of ['data:image/jpeg;base64,/9j/4AAQSkZJRg==', 'signed on paper', '', 'data:image/png;base64,']) expect(reason(() => pngDataUrlToBitmap(stored)), stored).toBe('it is not stored as a PNG picture')
    // Stored as a PNG, and what is stored is not one.
    expect(reason(() => pngDataUrlToBitmap('data:image/png;base64,AAAA'))).toBe('it is not a PNG picture')
    // Spaces and line breaks in the stored text do not matter.
    const url = pngDataUrl({ width: 2, height: 1, rgba: new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]) })
    const bitmap = pngDataUrlToBitmap(`  ${url.slice(0, 40)}\n${url.slice(40)}\n`)
    expect([bitmap.width, bitmap.height, [...bitmap.bytes]]).toEqual([2, 1, [0b0111_1111]])
  })

  it('prints as ink what shows darker than a light grey over white paper', () => {
    const row = (pixels: number[][]): Raster => ({ width: pixels.length, height: 1, rgba: new Uint8Array(pixels.flat()) })
    const bitmap = toBitmap(
      row([
        [0, 0, 0, 255], // black: ink
        [255, 255, 255, 255], // white: paper
        [0, 0, 0, 0], // black and wholly transparent: the paper shows through
        [200, 200, 200, 255], // the light grey itself: paper
        [199, 199, 199, 255], // one shade darker: ink
        [255, 255, 0, 255], // yellow is bright: paper
        [0, 0, 0, 128], // black at half strength shows as a mid grey: ink
      ]),
    )
    // One bit a pixel, ink as 0, and the spare bit at the end of the row left as paper.
    expect([...bitmap.bytes]).toEqual([0b0111_0101])
    expect(inkPixels(bitmap)).toBe(3)
    // A row of nine runs into a second byte.
    const nine = toBitmap(row(Array.from({ length: 9 }, () => [0, 0, 0, 255])))
    expect([[...nine.bytes], inkPixels(nine)]).toEqual([[0x00, 0x7f], 9])
  })

  it('counts the ink in a signature, and none in a blank one', () => {
    // The sample signature: a stroke seven pixels wide whose faintest edge is too pale to print, 520 pixels long.
    for (const seed of [1, 2, 3]) expect(inkPixels(toBitmap(scribble(seed)))).toBe(2600)
    expect(inkPixels(pngDataUrlToBitmap(pngDataUrl(scribble(1))))).toBe(2600)
    expect(inkPixels(toBitmap({ width: 600, height: 200, rgba: new Uint8Array(600 * 200 * 4) }))).toBe(0)
    expect(inkPixels(toBitmap({ width: 600, height: 200, rgba: new Uint8Array(600 * 200 * 4).fill(255) }))).toBe(0)
  })
})

// ── The folder an export is written to ───────────────────────────────────────

describe('writing an export to a folder', () => {
  const scratch = () => mkdtempSync(join(tmpdir(), 'export-'))
  const files = [
    { name: 'records-part243-worker.csv', content: 'id\r\n1\r\n' },
    { name: 'record.pdf', content: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0a]) },
  ]
  const refusal = (work: () => unknown): string => {
    try {
      work()
    } catch (error) {
      return (error as Error).message
    }
    throw new Error('the write was expected to be refused, and it went through')
  }

  it('writes into a folder that is empty or not yet there, byte for byte', () => {
    const empty = scratch()
    expect(folderProblem(empty)).toBeNull()
    writeExportFiles(empty, files)
    expect(readdirSync(empty).sort()).toEqual(['record.pdf', 'records-part243-worker.csv'])
    expect(readFileSync(join(empty, 'records-part243-worker.csv'), 'utf8')).toBe('id\r\n1\r\n')
    expect([...readFileSync(join(empty, 'record.pdf'))]).toEqual([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0a])

    const fresh = join(scratch(), 'exports', '2026-12')
    expect(folderProblem(fresh)).toBeNull()
    writeExportFiles(fresh, files)
    expect(readdirSync(fresh)).toHaveLength(2)
  })

  it('refuses a folder that already holds something, and leaves it as it was', () => {
    const used = scratch()
    writeFileSync(join(used, 'notes.txt'), 'mine')
    const why = `${used} is not empty. An export goes into a folder of its own, so that it is written over nothing.`
    expect(folderProblem(used)).toBe(why)
    expect(refusal(() => writeExportFiles(used, files))).toBe(why)
    expect(readdirSync(used)).toEqual(['notes.txt'])
    // A hidden file counts, and so does a folder inside it.
    const hidden = scratch()
    writeFileSync(join(hidden, '.keep'), '')
    expect(folderProblem(hidden)).toContain('is not empty')
    const nested = scratch()
    mkdirSync(join(nested, 'older'))
    expect(folderProblem(nested)).toContain('is not empty')
    // A file is not a folder.
    const file = join(scratch(), 'export.zip')
    writeFileSync(file, '')
    expect(folderProblem(file)).toBe(`${file} is a file, not a folder.`)
    expect(refusal(() => writeExportFiles(file, files))).toBe(`${file} is a file, not a folder.`)
  })

  it('never writes an export over an earlier one', () => {
    const folder = scratch()
    writeExportFiles(folder, files)
    expect(refusal(() => writeExportFiles(folder, [{ name: 'records-part243-worker.csv', content: 'id\r\n2\r\n' }]))).toContain('is not empty')
    expect(readFileSync(join(folder, 'records-part243-worker.csv'), 'utf8')).toBe('id\r\n1\r\n')
  })

  it('writes nothing at all when any file name is not a plain file name, or two files share one', () => {
    for (const name of ['', '.', '..', '../outside.csv', 'inner/file.csv', 'inner\\file.csv', '/etc/passwd', 'a\0b.csv']) {
      const folder = join(scratch(), 'out')
      expect(refusal(() => writeExportFiles(folder, [...files, { name, content: 'x' }])), JSON.stringify(name)).toBe(`The export named a file "${name}", which is not a plain file name. Nothing was written.`)
      // Not even the folder was made.
      expect(existsSync(folder), JSON.stringify(name)).toBe(false)
    }
    // Two names that differ only by letter case are one file on many disks.
    const folder = join(scratch(), 'out')
    expect(refusal(() => writeExportFiles(folder, [...files, { name: 'RECORD.PDF', content: 'x' }]))).toBe('The export named two files "RECORD.PDF". Nothing was written.')
    expect(existsSync(folder)).toBe(false)
  })
})

// ── What a configuration file may say ────────────────────────────────────────

describe('configuration for exports', () => {
  const startup = (mutate: Parameters<typeof verticalsWith>[0]) => initPlatform({ verticalsDir: verticalsWith(mutate), tenantFile: 'tenants/example-construction.json' })
  const stopped = (work: () => unknown): string[] => {
    try {
      work()
    } catch (error) {
      if (error instanceof ConfigError) return error.issues.map((i) => `${i.path}: ${i.message}`)
      throw error
    }
    throw new Error('startup was expected to stop, and it went on')
  }
  const training = (raw: any) => raw.record_retention.find((f: { family: string }) => f.family === 'training')

  it('reads the retention schedule the construction file ships with, in its own words', () => {
    const { vertical } = startup({})
    expect(vertical.record_retention.map((f) => f.family)).toEqual(['injury_illness', 'training', 'operator_certification', 'toolbox_talks', 'exposure_medical', 'crane_equipment', 'ai_advice', 'reminders'])
    for (const family of vertical.record_retention) for (const key of ['title', 'authority', 'minimum'] as const) expect(family[key].trim(), `${family.family}.${key}`).not.toBe('')
  })

  it('stops startup for a schedule that is malformed, naming the place', () => {
    expect(stopped(() => startup({ construction: (r) => r.record_retention.push({ ...training(r) }) }))).toEqual(['record_retention: duplicate id "training"'])
    expect(stopped(() => startup({ construction: (r) => training(r).tables.push('worker') }))).toEqual(['record_retention.1.tables: lists "worker" twice'])
    // A schedule cannot name a table the export is not built to read: not another table of the platform, and not SQL.
    expect(stopped(() => startup({ construction: (r) => training(r).tables.push('tenant') }))).toEqual([
      'record_retention.1.tables: "tenant" is not a table a records export can read (it can read: worker, training_module, completion_record, completion_record_module, audit_event, incident_record, incident_classification, incident_link, incident_statement, incident_evidence, corrective_action, briefing, briefing_attendance, designation, designation_end, certification_holder, certification_evidence, certification_evidence_detail, certification_decision, certificate, certification_amendment, certification_attachment, certification_document, medical_examination, medical_examination_result, equipment, equipment_inspection, equipment_assembly, designation_evidence, crane_assignment, crane_assignment_cancellation, crane_tag, crane_tag_clearance, crane_wind_limit, wind_reading, entry_receipt, record_photo, crane_setup, crane_setup_end, crane_setup_figures, device_fault, device_fault_update, device_fitment, load_chart, load_chart_row, load_chart_check, lift_plan, lift_plan_approval, lift_briefing, lift_briefing_sign_in, lift_briefing_refusal, action_item, action_update, action_photo, ai_output, ai_image, ai_decision, contact_detail, reminder_message, reminder_attempt, record_seal)',
    ])
    expect(stopped(() => startup({ construction: (r) => training(r).tables.push('worker; drop table worker') }))[0]).toMatch(/^record_retention\.1\.tables(\.5)?: /)
    expect(stopped(() => startup({ construction: (r) => delete r.record_retention[0].title }))).toEqual(['record_retention.0.title: Invalid input: expected string, received undefined'])
    expect(stopped(() => startup({ construction: (r) => (r.record_retention[0].keep_forever = true) }))).toEqual(['record_retention.0: Unrecognized key: "keep_forever"'])
    expect(stopped(() => startup({ construction: (r) => (r.record_retention[0].family = 'Shipping Papers') }))).toEqual(['record_retention.0.family: must be lowercase letters, digits and underscores, starting with a letter'])
  })

  it("takes a customer's time zone by name, and the name of the software's provider", () => {
    expect(companyWith({ time_zone: 'America/New_York' }).tenant.time_zone).toBe('America/New_York')
    expect(companyWith({ time_zone: 'UTC' }).tenant.time_zone).toBe('UTC')
    for (const zone of ['Central', 'CST', '-06:00', '']) expect(stopped(() => companyWith({ time_zone: zone })), zone).toEqual([`time_zone: ${TIME_ZONE_RULE}`])
    // A misspelt key is refused, not ignored: a company that wrote "timezone" would otherwise be printed in UTC unawares.
    expect(stopped(() => companyWith({ timezone: 'America/Chicago' }))).toEqual(['(root): Unrecognized key: "timezone"'])
    expect(companyWith({ provider_name: 'Example Software LLC' }).tenant.provider_name).toBe('Example Software LLC')
    expect(stopped(() => companyWith({ provider_name: '  ' }))).toEqual(['provider_name: must not be empty'])
  })
})
