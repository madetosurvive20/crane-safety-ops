import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { type ReminderDraft, inSendingHours, remindersFor } from '../equipment/reminders.ts'
import { dateIn } from '../export/dates.ts'
import type { Outgoing, SendResult, Senders } from '../notify/senders.ts'
import { loadActions } from './actions.ts'
import { loadBoard } from './assignments.ts'
import type { Db } from './client.ts'
import { type Channel, type ContactInForce, type Person, loadContacts, loadPeople } from './contacts.ts'
import { asTenant, insert, reading } from './held.ts'

/**
 * Sends the reminders the rules call for (src/equipment/reminders.ts), and
 * keeps the record of each.
 *
 * A message is written down (reminder_message) before it is sent, and each
 * try at sending it after (reminder_attempt). The same reminder is never
 * written twice for the same person and the same means, so a run can be
 * repeated, or run by two things at once, and nobody is told twice. A message
 * whose sending failed is tried again on later runs, up to three tries in
 * all, while it is less than a day old. A crash between sending and writing
 * the try down can send a message a second time; it cannot lose one.
 *
 * A text goes for a stop or something past due; something coming due goes by
 * email, and by text only to a person with no email address on file.
 *
 * The database is used in short turns (`withDb`) with the sending in between,
 * so that the app goes on answering while a mail server is slow.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
export type WithDb = <T>(work: () => Promise<T>) => Promise<T>
const direct: WithDb = (work) => work()
const MAX_TRIES = 3
const RETRY_AFTER_MS = 10 * 60_000
const RETRY_FOR_MS = 24 * 3_600_000

export interface PlannedMessage {
  draft: ReminderDraft
  channel: Channel
  address: string
  subject: string
  body: string
}

export interface RunReport {
  on: boolean
  day: string
  /** Reminders the rules call for today, to everyone, before any is left out. */
  due: number
  /** New messages written down and tried in this run. */
  new_messages: number
  retried: number
  sent: number
  failed: number
  not_sent: number
  /** Reminders of things coming due kept for the company's sending hours. */
  held_for_hours: number
  /** People a reminder was for who have no address on file, with what it was. */
  unreachable: { name: string; subject: string }[]
  /** What would be sent, for a preview. */
  planned: PlannedMessage[]
}

/** The words a message goes out with, by the means it goes by. */
export function compose(d: ReminderDraft, channel: Channel, o: { product: string; company: string; app_url?: string }): { subject: string; body: string } {
  if (channel === 'text') {
    const link = o.app_url ? ` ${o.app_url}` : ''
    const room = 320 - link.length
    const body = d.short.length > room ? `${d.short.slice(0, room - 1)}…` : d.short
    return { subject: d.subject, body: `${body}${link}` }
  }
  const lines = [
    d.text,
    '',
    `Why you got this: ${d.why}.`,
    `This comes from ${o.company}'s records in ${o.product}. The records decide, not this message: ${o.app_url ? `see where things stand now at ${o.app_url}` : 'sign in to see where things stand now'}.`,
    'To stop getting these, ask a manager to take your address off.',
  ]
  return { subject: `[${o.product}] ${d.subject}`, body: lines.join('\n') }
}

async function lastTries(db: Db, tenantId: string, now: Date) {
  return db.query<{ message_id: string; address: string; channel: Channel; created_at: string; tries: number; outcome: string; error_code: string | null; attempted_at: string }>(
    `select m.id::text as message_id, m.address, m.channel, to_json(m.created_at) #>> '{}' as created_at,
            (select count(*)::int from reminder_attempt x where x.tenant_id = m.tenant_id and x.message_id = m.id) as tries,
            a.outcome, a.error_code, to_json(a.attempted_at) #>> '{}' as attempted_at
     from reminder_message m
     join lateral (select * from reminder_attempt a where a.tenant_id = m.tenant_id and a.message_id = m.id order by attempted_at desc, id desc limit 1) a on true
     where m.tenant_id = $1 and m.created_at > $2::timestamptz - interval '2 days'`,
    [tenantId, now.toISOString()],
  )
}

/** Whether the number asked for no more texts after it was entered. */
async function optedOut(db: Db, tenantId: string, contact: ContactInForce): Promise<boolean> {
  if (contact.channel !== 'text') return false
  const [row] = await db.query<{ n: number }>(
    `select count(*)::int as n from reminder_attempt a join reminder_message m on m.tenant_id = a.tenant_id and m.id = a.message_id
     where a.tenant_id = $1 and m.channel = 'text' and m.address = $2 and a.error_code = 'opted_out' and a.attempted_at > $3::timestamptz`,
    [tenantId, contact.address, contact.recorded_at],
  )
  return (row?.n ?? 0) > 0
}

/**
 * One run for one company: works out today's reminders, writes down and sends
 * the new ones, and tries again the ones that failed. With `preview`, nothing
 * is written or sent; the report says what would be.
 */
export async function runReminders(
  db: Db,
  scope: Scope,
  o: { senders: Senders; now?: Date; app_url?: string; preview?: boolean; withDb?: WithDb },
): Promise<RunReport> {
  const now = o.now ?? new Date()
  const withDb = o.withDb ?? direct
  const tenantId = scope.tenant.tenant_id
  const tz = scope.tenant.time_zone ?? 'UTC'
  const day = dateIn(tz, now)
  const report: RunReport = { on: !!scope.tenant.reminders, day, due: 0, new_messages: 0, retried: 0, sent: 0, failed: 0, not_sent: 0, held_for_hours: 0, unreachable: [], planned: [] }
  const settings = scope.tenant.reminders
  if (!settings || !scope.vertical.equipment_records?.assignments) return report
  const words = { product: scope.tenant.product_name, company: scope.tenant.display_name, app_url: o.app_url }

  // Turn one: what the records call for, and who can be reached.
  const plan = await withDb(async () => {
    const board = await loadBoard(db, scope, day)
    const corrective = !!scope.vertical.equipment_records?.corrective_actions
    const actions = corrective ? await loadActions(db, scope) : []
    const people: Person[] = await loadPeople(db, tenantId)
    const contacts = await loadContacts(db, tenantId)
    const drafts = remindersFor({ board, actions, corrective, people, settings, company: scope.tenant.display_name, time_zone: tz })
    report.due = drafts.length
    const open = inSendingHours(settings, now, tz)
    const planned: PlannedMessage[] = []
    const unreachable = new Map<string, { name: string; subject: string }>()
    for (const d of drafts) {
      if (d.kind !== 'stop' && !open) {
        report.held_for_hours++
        continue
      }
      const theirs = contacts.filter((c) => c.person_key === d.person.key)
      if (!theirs.length) unreachable.set(`${d.person.key} ${d.reason_key}`, { name: d.person.name, subject: d.subject })
      for (const c of theirs) {
        if (c.channel === 'text' && !c.consent) continue
        // A text is for what needs doing today: a stop, or something past due.
        // Something coming due goes by email, and by text only to someone with no email.
        if (c.channel === 'text' && d.kind === 'coming_due' && theirs.some((x) => x.channel === 'email')) continue
        if (await reading(db, { tenant_id: tenantId }, () => optedOut(db, tenantId, c))) continue
        planned.push({ draft: d, channel: c.channel, address: c.address, ...compose(d, c.channel, words) })
      }
    }
    report.unreachable = [...unreachable.values()]
    if (o.preview) {
      // Left out of a preview: what is already written down.
      const written = await reading(db, { tenant_id: tenantId }, () =>
        db.query<{ k: string }>("select reason_key || ' ' || recipient_key || ' ' || channel as k from reminder_message where tenant_id = $1", [tenantId]),
      )
      const done = new Set(written.map((w) => w.k))
      return planned.filter((p) => !done.has(`${p.draft.reason_key} ${p.draft.person.key} ${p.channel}`))
    }
    // Written down before anything is sent; one already written is not written again.
    const fresh: { id: string; m: PlannedMessage }[] = []
    for (const m of planned) {
      const id = await asTenant(db, { tenant_id: tenantId }, async () => {
        const [row] = await db.query<{ id: string }>(
          `insert into reminder_message (tenant_id, vertical_id, reason_key, kind, recipient_key, recipient_name, why, channel, address, subject, body, equipment_number, worker_number, created_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           on conflict (tenant_id, reason_key, recipient_key, channel) do nothing returning id::text as id`,
          [tenantId, scope.vertical.identity.vertical_id, m.draft.reason_key, m.draft.kind, m.draft.person.key, m.draft.person.name, m.draft.why, m.channel, m.address, m.subject, m.body, m.draft.equipment_number, m.draft.worker_number, now.toISOString()],
        )
        return row?.id
      })
      if (id) fresh.push({ id, m })
    }
    // Those that failed before, to try again.
    const again = (await reading(db, { tenant_id: tenantId }, () => lastTries(db, tenantId, now))).filter(
      (t) => t.outcome === 'failed' && t.error_code !== 'opted_out' && t.tries < MAX_TRIES && now.getTime() - Date.parse(t.attempted_at) >= RETRY_AFTER_MS && now.getTime() - Date.parse(t.created_at) < RETRY_FOR_MS,
    )
    const retry = await reading(db, { tenant_id: tenantId }, () =>
      again.length ? db.query<{ id: string; channel: Channel; address: string; subject: string; body: string }>('select id::text as id, channel, address, subject, body from reminder_message where tenant_id = $1 and id = any($2::uuid[])', [tenantId, again.map((a) => a.message_id)]) : Promise.resolve([]),
    )
    return { fresh, retry }
  })
  if (Array.isArray(plan)) {
    report.planned = plan
    return report
  }

  // Turn two: the sending, with the database let go; turn three: each try written down.
  const tries: { id: string; result: SendResult }[] = []
  for (const { id, m } of plan.fresh) tries.push({ id, result: await o.senders[m.channel].send({ channel: m.channel, to: m.address, subject: m.subject, text: m.body } satisfies Outgoing) })
  for (const r of plan.retry) tries.push({ id: r.id, result: await o.senders[r.channel].send({ channel: r.channel, to: r.address, subject: r.subject, text: r.body }) })
  report.new_messages = plan.fresh.length
  report.retried = plan.retry.length
  await withDb(async () => {
    for (const t of tries) {
      await asTenant(db, { tenant_id: tenantId }, () =>
        insert(db, 'reminder_attempt', {
          tenant_id: tenantId,
          message_id: t.id,
          attempted_at: (o.now ?? new Date()).toISOString(),
          outcome: t.result.outcome,
          service: t.result.service,
          service_id: t.result.service_id,
          error_code: t.result.error_code,
          detail: t.result.detail?.slice(0, 1000),
        }),
      )
      report[t.result.outcome]++
    }
  })
  return report
}

export interface LoggedMessage {
  id: string
  created_at: string
  kind: string
  recipient_name: string
  why: string
  channel: Channel
  address: string
  subject: string
  body: string
  equipment_number: string | null
  attempts: { attempted_at: string; outcome: 'sent' | 'failed' | 'not_sent'; service: string; error_code: string | null; detail: string | null }[]
}

/** The messages written down, newest first, each with its tries. */
export async function loadReminderLog(db: Db, tenantId: string, o: { limit?: number } = {}): Promise<LoggedMessage[]> {
  return reading(db, { tenant_id: tenantId }, async () => {
    const messages = await db.query<Omit<LoggedMessage, 'attempts'>>(
      `select id::text as id, to_json(created_at) #>> '{}' as created_at, kind, recipient_name, why, channel, address, subject, body, equipment_number
       from reminder_message where tenant_id = $1 order by created_at desc, id desc limit $2`,
      [tenantId, o.limit ?? 100],
    )
    const attempts = messages.length
      ? await db.query<LoggedMessage['attempts'][number] & { message_id: string }>(
          `select message_id::text as message_id, to_json(attempted_at) #>> '{}' as attempted_at, outcome, service, error_code, detail
           from reminder_attempt where tenant_id = $1 and message_id = any($2::uuid[]) order by attempted_at, id`,
          [tenantId, messages.map((m) => m.id)],
        )
      : []
    return messages.map((m) => ({ ...m, attempts: attempts.filter((a) => a.message_id === m.id).map(({ message_id: _, ...a }) => a) }))
  })
}
