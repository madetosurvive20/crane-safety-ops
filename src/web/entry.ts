import type { IncomingHttpHeaders } from 'node:http'
import type { EntryReceipt } from '../db/entries.ts'
import { HttpError } from './http.ts'

/**
 * An inspection, a tag or a wind reading as the phone sent it.
 *
 * The page's helper (src/web/phone/sw.js) sends each of these forms with:
 *
 *   X-Entry-Ref    a reference it made when Save was pressed (a UUID)
 *   X-Taken-At     when Save was pressed, by the phone's clock
 *
 * and, for one it kept because there was no signal and sends later:
 *
 *   X-Entry-Late   1
 *   X-Phone-Now    the phone's clock as it sends it
 *
 * A form sent without them (no helper: an old browser, or scripts off) is
 * taken as it always was, at the app's time.
 *
 * Rules for an entry sent late:
 *   - it is sent by the account that took it (the form's taken_by), signed in;
 *   - its time is the phone's, corrected by how far the phone's clock was off
 *     when it sent it, and never later than it arrived;
 *   - it was taken no more than OLDEST_DAYS days before it arrived; one older
 *     is refused, to be entered again by hand as made now;
 *   - by the phone's own clock, it was not taken after it was sent.
 */

export const OLDEST_DAYS = 7
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface Entry extends EntryReceipt {
  /** The phone's helper asked for the answer as JSON, not a page. */
  json: boolean
}

const header = (h: IncomingHttpHeaders, name: string) => {
  const v = h[name]
  return Array.isArray(v) ? v[0] : v
}
const instant = (raw: string | undefined, what: string): Date => {
  const d = raw && /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(raw) ? new Date(raw) : new Date(Number.NaN)
  if (Number.isNaN(d.getTime())) throw new HttpError(400, `The phone sent ${what} that is not a time. Nothing was recorded.`)
  return d
}

/** The entry the headers describe, or null for a form sent without them. */
export function entryFrom(headers: IncomingHttpHeaders, fields: Record<string, string>, account: { id: string; display_name: string }, now: Date): Entry | null {
  const ref = header(headers, 'x-entry-ref')
  if (!ref) return null
  if (!UUID.test(ref)) throw new HttpError(400, 'The phone sent a reference that is not one. Nothing was recorded.')
  const json = (header(headers, 'accept') ?? '').includes('application/json')
  const taken = instant(header(headers, 'x-taken-at'), 'a time taken')
  const takenBy = fields.taken_by ?? ''
  if (takenBy && takenBy !== account.id)
    throw new HttpError(409, 'This was entered on this phone by someone else, signed in as themselves. It is sent when they sign in again on this phone; nothing was recorded under your name.')
  const base = { ref: ref.toLowerCase(), account_id: account.id, taken_at: taken, received_at: now, recorded_by: account.display_name, json }
  if (header(headers, 'x-entry-late') !== '1') return { ...base, sent_late: false, record_time: now }

  if (!takenBy) throw new HttpError(400, 'An entry kept on the phone says whose it is. Nothing was recorded.')
  const phoneNow = instant(header(headers, 'x-phone-now'), 'a time sent')
  if (taken.getTime() > phoneNow.getTime() + 60_000) throw new HttpError(422, 'By the phone’s own clock, this was taken after it was sent. Nothing was recorded; enter it again.')
  const off = phoneNow.getTime() - now.getTime()
  const recordTime = new Date(Math.min(taken.getTime() - off, now.getTime()))
  if (now.getTime() - recordTime.getTime() > OLDEST_DAYS * 86_400_000)
    throw new HttpError(
      422,
      `This was kept on the phone more than ${OLDEST_DAYS} days before it was sent. Nothing was recorded: enter it again by hand, as made now, and write in the note when it was really done.`,
    )
  return { ...base, sent_late: true, phone_now: phoneNow, record_time: recordTime }
}

/** The answer to a phone's helper. */
export const entryAnswer = (ok: boolean, o: { message?: string; error?: string; location?: string }) => JSON.stringify({ ok, ...o })
