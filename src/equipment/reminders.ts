import type { TenantConfig } from '../config/schema.ts'
import { daysBetween } from '../export/dates.ts'
import { type ActionItem, actionState } from './actions.ts'
import type { Board } from './board.ts'

/**
 * Who is told what, by email or text, read from the morning board and the
 * corrective actions as they stand. The rules that put a line on the board
 * decide what a reminder says; a reminder adds nothing to them and clears
 * nothing. It tells someone who may not be looking at the board.
 *
 *   A stop on a crane assigned today      each person assigned to it today,
 *                                         and the managers. Once a day for
 *                                         each kind of stop on that crane.
 *   A person assigned today who may not   that person and the managers.
 *   fill their role
 *   A person's certification expiring,    that person and the managers, at
 *   or a check of theirs coming due       each of the company's stages (30, 7
 *                                         and 1 days before, unless it sets
 *                                         others), and once when it is past
 *                                         due.
 *   A crane's periodic inspection         the managers, at the same stages.
 *   coming due
 *   A corrective action coming due        its owner and the managers, at the
 *                                         same stages, and once when overdue.
 *
 * Each reminder has a key naming the rule and the record; the same key is not
 * sent twice to the same person by the same means. A stop goes at once; the
 * rest wait for the company's sending hours.
 */

export type ReminderKind = 'stop' | 'coming_due' | 'past_due'

/** Someone a reminder can go to (see src/db/contacts.ts). */
export interface Recipient {
  key: string
  name: string
  worker_number: string | null
  role: string | null
}

export interface ReminderDraft {
  reason_key: string
  kind: ReminderKind
  person: Recipient
  /** Why this person is told, in words: "assigned to MC-204 today as operator". */
  why: string
  equipment_number: string | null
  worker_number: string | null
  subject: string
  /** The whole message, for an email. */
  text: string
  /** The message for a text: short, and pointing to the app for the rest. */
  short: string
}

export type ReminderSettings = NonNullable<TenantConfig['reminders']>

/** The stage a due date is at: the smallest of the company's days it is within, 'past' once past, or null before the first. */
export function stageOf(daysLeft: number, dueDays: number[]): number | 'past' | null {
  if (daysLeft < 0) return 'past'
  const within = [...dueDays].sort((a, b) => a - b).find((d) => daysLeft <= d)
  return within ?? null
}

const inDays = (n: number) => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`)
const pastBy = (n: number) => `${n} day${n === 1 ? '' : 's'} ago`

/** Shortens text to `max` characters at a word, for a text message. */
export function shorten(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  return `${cut.slice(0, cut.lastIndexOf(' ') > max / 2 ? cut.lastIndexOf(' ') : cut.length).replace(/[\s,;:]+$/, '')}…`
}

export interface ReminderInput {
  board: Board
  actions: ActionItem[]
  /** Whether the company keeps corrective actions. */
  corrective: boolean
  people: Recipient[]
  settings: ReminderSettings
  /** The company's name, at the start of each text. */
  company: string
  time_zone: string
}

export function remindersFor(input: ReminderInput): ReminderDraft[] {
  const { board, settings, company } = input
  const day = board.day
  const out: ReminderDraft[] = []
  const managers = input.people.filter((p) => p.role === 'manager')
  const byWorker = (n: string) => input.people.find((p) => p.worker_number === n)
  const byName = (name: string) => {
    const hits = input.people.filter((p) => p.name.trim().toLowerCase() === name.trim().toLowerCase())
    return hits.length === 1 ? hits[0] : undefined
  }
  /** One reminder to each person, the first reason given for them standing. */
  const send = (to: { person: Recipient | undefined; why: string }[], r: Omit<ReminderDraft, 'person' | 'why'> & { textFor?: (p: Recipient) => { text: string; short: string } }) => {
    const seen = new Set<string>()
    for (const { person, why } of to) {
      if (!person || seen.has(person.key)) continue
      seen.add(person.key)
      const own = r.textFor?.(person)
      out.push({ reason_key: r.reason_key, kind: r.kind, person, why, equipment_number: r.equipment_number, worker_number: r.worker_number, subject: r.subject, text: own?.text ?? r.text, short: own?.short ?? r.short })
    }
  }
  const toManagers = managers.map((m) => ({ person: m, why: 'you are a manager of the company' }))

  for (const crane of board.cranes) {
    const n = crane.number
    // A stop on a crane assigned today: everyone on it, and the managers.
    if (crane.assigned.length) {
      const crew = crane.assigned.map((p) => ({ person: byWorker(p.assignment.worker_number), why: `you are assigned to ${n} today as ${p.role_title.toLowerCase()}` }))
      // One message for every reason the crane is stopped; a reason added later in the day is a new message.
      const blocks = crane.standing.blocks
      if (blocks.length) {
        const kinds = [...new Set(blocks.map((b) => b.kind))].sort()
        const reasons = blocks.map((b) => b.text)
        send([...crew, ...toManagers], {
          reason_key: `stop:${day}:${n}:${kinds.join('+')}`,
          kind: 'stop',
          equipment_number: n,
          worker_number: null,
          subject: `Stop: ${n} is not to be used today`,
          text: `${n} is assigned today and is not to be used.\n\n${reasons.join('\n\n')}\n\nIt stays stopped until the record shows ${reasons.length === 1 ? 'this' : 'each of these'} put right. Do not work it until then.`,
          short: `${company}: STOP. ${n} is not to be used today. ${shorten(reasons.join(' '), 200)}`,
        })
      }
      // A person assigned today who may not fill the role: them, and the managers.
      for (const p of crane.assigned.filter((x) => x.check.problem)) {
        const a = p.assignment
        const role = p.role_title.toLowerCase()
        const person = byWorker(a.worker_number)
        send([{ person, why: `you are assigned to ${n} today as ${role}` }, ...toManagers], {
          reason_key: `person-stop:${day}:${n}:${a.worker_number}:${a.role}`,
          kind: 'stop',
          equipment_number: n,
          worker_number: a.worker_number,
          subject: `Stop: ${a.worker_name} cannot work as ${role} on ${n} today`,
          text: `${a.worker_name} (${a.worker_number}) is assigned as ${role} on ${n} today and cannot work as one: ${p.check.problem}.`,
          short: `${company}: STOP. ${a.worker_name} cannot work as ${role} on ${n} today. ${shorten(p.check.problem!, 150)}`,
          textFor: (r) =>
            r.key === person?.key
              ? {
                  text: `You are assigned as ${role} on ${n} today, and you cannot work as one: ${p.check.problem}.\n\nSee a manager before you start.`,
                  short: `${company}: STOP. You cannot work as ${role} on ${n} today: ${shorten(p.check.problem!, 150)} See a manager.`,
                }
              : { text: `${a.worker_name} (${a.worker_number}) is assigned as ${role} on ${n} today and cannot work as one: ${p.check.problem}.`, short: `${company}: STOP. ${a.worker_name} cannot work as ${role} on ${n} today. ${shorten(p.check.problem!, 150)}` },
        })
      }
    }
    // Its periodic inspections coming due: the managers.
    for (const per of crane.standing.periodic) {
      if (!per.due_on) continue
      const left = daysBetween(day, per.due_on)
      const stage = stageOf(left, settings.due_days)
      if (stage === null) continue
      const what = `the ${per.kind.title.toLowerCase()} of ${n}`
      const when = stage === 'past' ? `was due ${per.due_on}, ${pastBy(-left)}` : `is due ${inDays(left)}, by ${per.due_on}`
      send(toManagers, {
        reason_key: `due:crane:${n}:${per.kind.id}:${per.due_on}:${stage}`,
        kind: stage === 'past' ? 'past_due' : 'coming_due',
        equipment_number: n,
        worker_number: null,
        subject: `${stage === 'past' ? 'Past due' : 'Coming due'}: ${per.kind.title} of ${n}`,
        text: `${what.charAt(0).toUpperCase()}${what.slice(1)} ${when}${per.last ? `; the last one on record was made ${per.last}` : '; there is none on record'}.${stage === 'past' ? `\n\n${n} is not to be used until it is made (${per.kind.authority}).` : ''}`,
        short: `${company}: ${per.kind.title} of ${n} ${when}.`,
      })
    }
  }

  // A person's certification expiring, or a check of theirs coming due: them, and the managers.
  for (const e of board.expiring) {
    const stage = stageOf(e.days_left, settings.due_days)
    if (stage === null || stage === 'past') continue
    const cert = `${e.program_title} certification${e.class_title ? ` for ${e.class_title}` : ''}`
    const person = byWorker(e.worker_number)
    send([{ person, why: 'it is your certification' }, ...toManagers], {
      reason_key: `due:cert:${e.worker_number}:${e.program}:${e.service_class ?? '-'}:${e.expires_on}:${stage}`,
      kind: 'coming_due',
      equipment_number: null,
      worker_number: e.worker_number,
      subject: `Coming due: ${e.worker_name}'s ${cert} expires ${e.expires_on}`,
      text: `${e.worker_name}'s (${e.worker_number}) ${cert} expires ${inDays(e.days_left)}, on ${e.expires_on}. After that day ${e.worker_name} cannot be assigned to work under it until a new one is on record.`,
      short: `${company}: ${e.worker_name}'s ${cert} expires ${e.expires_on} (${inDays(e.days_left)}).`,
      textFor: (r) =>
        r.key === person?.key
          ? { text: `Your ${cert} expires ${inDays(e.days_left)}, on ${e.expires_on}. After that day you cannot be assigned to work under it until a new one is on record.`, short: `${company}: your ${cert} expires ${e.expires_on} (${inDays(e.days_left)}).` }
          : { text: `${e.worker_name}'s (${e.worker_number}) ${cert} expires ${inDays(e.days_left)}, on ${e.expires_on}. After that day ${e.worker_name} cannot be assigned to work under it until a new one is on record.`, short: `${company}: ${e.worker_name}'s ${cert} expires ${e.expires_on} (${inDays(e.days_left)}).` },
    })
  }
  for (const r of board.refreshes) {
    if (r.days_left === null || !r.due_on) continue
    const stage = stageOf(r.days_left, settings.due_days)
    if (stage === null) continue
    const when = stage === 'past' ? `was due ${r.due_on}, ${pastBy(-r.days_left)}` : `is due ${inDays(r.days_left)}, by ${r.due_on}`
    const consequence = r.stops ? (stage === 'past' ? ' Until it is done, they cannot be assigned under it.' : ' After that day they cannot be assigned under it until it is done.') : ''
    const person = byWorker(r.worker_number)
    const about = `${r.program_title}${r.class_title ? `, ${r.class_title}` : ''}`
    send([{ person, why: 'it is your check' }, ...toManagers], {
      reason_key: `due:check:${r.worker_number}:${r.program_title}:${r.class_title ?? '-'}:${r.label}:${r.due_on}:${stage}`,
      kind: stage === 'past' ? 'past_due' : 'coming_due',
      equipment_number: null,
      worker_number: r.worker_number,
      subject: `${stage === 'past' ? 'Past due' : 'Coming due'}: ${r.worker_name}, ${r.label}`,
      text: `${r.worker_name} (${r.worker_number}), ${about}: the ${r.label} ${when}${r.last_on ? `; the last one on record was ${r.last_on}` : ''} (${r.authority}).${consequence}`,
      short: `${company}: ${r.worker_name}, ${r.label} ${when}.`,
      textFor: (x) =>
        x.key === person?.key
          ? { text: `${about}: your ${r.label} ${when}${r.last_on ? `; the last one on record was ${r.last_on}` : ''} (${r.authority}).${consequence.replaceAll('they', 'you')}`, short: `${company}: your ${r.label} ${when}.` }
          : { text: `${r.worker_name} (${r.worker_number}), ${about}: the ${r.label} ${when}${r.last_on ? `; the last one on record was ${r.last_on}` : ''} (${r.authority}).${consequence}`, short: `${company}: ${r.worker_name}, ${r.label} ${when}.` },
    })
  }

  // A corrective action coming due or overdue: its owner, and the managers.
  if (input.corrective) {
    for (const a of input.actions) {
      const s = actionState(a, day, input.time_zone)
      if (s.status !== 'open' || !s.due_on || !s.owner) continue
      const left = s.overdue_days !== null ? -s.overdue_days : s.due_in_days
      if (left === null) continue
      const stage = stageOf(left, settings.due_days)
      if (stage === null) continue
      const owner = byName(s.owner)
      const on = a.equipment_number ? ` on ${a.equipment_number}` : ''
      const when = stage === 'past' ? `was due ${s.due_on}, ${pastBy(-left)}` : `is due ${inDays(left)}, by ${s.due_on}`
      send([{ person: owner, why: 'you own this corrective action' }, ...toManagers], {
        reason_key: `due:action:${a.id}:${s.due_on}:${stage}`,
        kind: stage === 'past' ? 'past_due' : 'coming_due',
        equipment_number: a.equipment_number,
        worker_number: null,
        subject: `${stage === 'past' ? 'Overdue' : 'Coming due'}: corrective action${on}`,
        text: `The corrective action${on} raised ${a.raised_on}, "${a.finding}", owned by ${s.owner}, ${when}.\n\nWhat is to be done: ${s.action ?? a.action ?? '(not written down)'}`,
        short: `${company}: corrective action${on} (${shorten(a.finding, 80)}) ${when}. Owner: ${s.owner}.`,
      })
    }
  }
  return out
}

/** Whether a reminder that is not a stop may go at `now`, in the company's sending hours. */
export function inSendingHours(settings: ReminderSettings, now: Date, timeZone: string): boolean {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(now))
  return hour >= settings.send_from_hour && hour < settings.send_until_hour
}
