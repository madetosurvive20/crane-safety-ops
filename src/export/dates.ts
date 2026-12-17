/**
 * Dates and times as they are printed on a document.
 *
 * A printed time always names its zone, and the zone is the tenant's, never
 * the server's: the same record prints the same way wherever it is printed.
 */

const ISO_DAY = /^\d{4}-\d{2}-\d{2}/

/** The day after, as YYYY-MM-DD: an upper bound that works for dates and for times alike. */
export function dayAfter(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

/** A calendar date `n` days later (earlier when negative), as YYYY-MM-DD. */
export function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd.slice(0, 10)}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** The same calendar date `n` months later, or the month's last day where it has no such date (Jan 31 + 1 month = Feb 28). */
export function addMonths(ymd: string, n: number): string {
  const [y, m, d] = ymd.slice(0, 10).split('-').map(Number) as [number, number, number]
  const first = new Date(Date.UTC(y, m - 1 + n, 1))
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()
  first.setUTCDate(Math.min(d, last))
  return first.toISOString().slice(0, 10)
}

/** Whole days from one calendar date to another; negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / 86_400_000)
}

/** A calendar date ("2026-12-01") as a person reads it ("Dec 1, 2026"), with no time zone to slip a day. */
export function printDay(value: string | null | undefined): string {
  if (!value) return '—'
  if (!ISO_DAY.test(value)) return value
  const [y, m, d] = value.slice(0, 10).split('-').map(Number) as [number, number, number]
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
}

/** An instant as a person reads it in a time zone: "Dec 01, 2026, 02:30 PM CST". */
export function printTime(value: string | null | undefined, timeZone: string, o: { seconds?: boolean } = {}): string {
  if (!value) return '—'
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return value
  // Some versions of the date library put a no-break space before AM and PM; a printed time has plain spaces only.
  return at
    .toLocaleString('en-US', { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', ...(o.seconds ? { second: '2-digit' } : {}), timeZoneName: 'short', timeZone })
    .replace(/[\u00A0\u202F]/g, ' ')
}

/** Writes an instant as the calendar date it falls on in a time zone, YYYY-MM-DD. */
const dayFormat = (timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone })

/** The calendar date in a time zone at an instant, as YYYY-MM-DD. */
export function dateIn(timeZone: string, at: string | Date): string {
  return dayFormat(timeZone).format(new Date(at))
}

/**
 * The first instant of a calendar day in a time zone. On a day when the clocks
 * skip midnight, that is the instant they skip it.
 *
 * Found by search, not by arithmetic on an offset: the offset on either side
 * of a day's start can differ, and the search has no case to get wrong.
 */
export function startOfDay(timeZone: string, ymd: string): Date {
  const wall = Date.parse(`${ymd}T00:00:00Z`)
  if (Number.isNaN(wall)) throw new Error(`"${ymd}" is not a day written YYYY-MM-DD.`)
  // No zone is more than 14 hours ahead of UTC or 12 behind, so the day starts between these two instants:
  // at the first it is still an earlier day there, at the second it is already this day or a later one.
  let before = wall - 15 * 3_600_000
  let from = wall + 13 * 3_600_000
  const day = dayFormat(timeZone)
  while (from - before > 1) {
    const middle = before + Math.floor((from - before) / 2)
    if (day.format(new Date(middle)) >= ymd) from = middle
    else before = middle
  }
  return new Date(from)
}

/**
 * A time zone a tenant can name: "UTC", or a name from the IANA list such as
 * "America/Chicago". An abbreviation ("CST") or an offset ("-06:00") is not
 * taken: neither says when the clocks change, and different software reads
 * them differently.
 */
export function isTimeZone(value: string): boolean {
  if (value !== 'UTC' && !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$/.test(value)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

/** What a configuration file is told when it names a time zone that is not taken. */
export const TIME_ZONE_RULE = 'must be "UTC" or a time zone name such as "America/Chicago"; an abbreviation such as "CST" or an offset such as "-06:00" is not taken'

/**
 * The instant a wall clock in a time zone shows `hhmm` (HH:MM) on a calendar
 * day, or null where the text is not a time. On a day the clocks change, a
 * time they skip is read as the instant after the skip.
 */
export function atClock(timeZone: string, ymd: string, hhmm: string): Date | null {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim())
  if (!m) return null
  const want = Number(m[1]) * 60 + Number(m[2])
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const shown = (t: number) => {
    const [h, mi] = clock.format(new Date(t)).split(':').map(Number) as [number, number]
    return h * 60 + mi
  }
  const start = startOfDay(timeZone, ymd).getTime()
  let t = start + want * 60_000
  // Once for a day the clocks moved before this time: the wall clock is then an hour (or so) off from the minutes counted.
  const off = shown(t) - want
  if (off !== 0) t -= off * 60_000
  return dateIn(timeZone, t > start ? new Date(t) : new Date(start)) === ymd ? new Date(t) : null
}
