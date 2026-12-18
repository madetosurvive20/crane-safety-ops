import type { ReminderSettings } from '../equipment/reminders.ts'
import { printTime } from '../export/dates.ts'
import type { ContactInForce, Person } from '../db/contacts.ts'
import type { LoggedMessage, RunReport } from '../db/reminders.ts'
import type { Senders } from '../notify/senders.ts'
import { type Frame, esc, layout } from './pages.ts'

/**
 * The reminders screen: who can be reached and how, what the rules call for
 * today, and every message written down with each try at sending it. The
 * addresses are kept like everything else here: a change is a new record.
 */

/** What a manager states when entering a mobile number for someone else. */
export const TOLD_ME = 'This person told me they agree to get text messages about their work at this number.'

type Values = Record<string, string>
interface Notice {
  error?: string
  done?: string
  values?: Values
}
const v = (o: Notice, k: string) => esc(o.values?.[k] ?? '')
const csrf = (f: Frame) => `<input type="hidden" name="csrf" value="${esc(f.csrf)}">`
const alerts = (o: Notice) =>
  `${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}${o.done ? `<p class="alert ok" role="status">${esc(o.done)}</p>` : ''}`

const OUTCOME: Record<string, { label: string; cls: string }> = {
  sent: { label: 'Sent', cls: 'ok' },
  failed: { label: 'Failed', cls: 'stop' },
  not_sent: { label: 'Not sent', cls: 'note' },
}
const KIND: Record<string, { label: string; cls: string }> = {
  stop: { label: 'Stop', cls: 'stop' },
  past_due: { label: 'Past due', cls: 'stop' },
  coming_due: { label: 'Coming due', cls: 'todo' },
}

export interface RemindersView extends Notice {
  on: ReminderSettings | undefined
  senders: Senders
  people: Person[]
  contacts: ContactInForce[]
  preview: RunReport
  log: LoggedMessage[]
  /** The signed-in account. */
  me: string
  canManage: boolean
  timeZone: string
}

function means(s: Senders[keyof Senders]): string {
  return `<span class="badge ${s.live ? 'ok' : 'note'}">${s.live ? 'Live' : 'Not live'}</span> ${esc(s.service)}`
}

function contactCell(c: ContactInForce | undefined, tz: string): string {
  if (!c) return '<span class="muted">none</span>'
  return `${esc(c.address)}<br><span class="muted">by ${esc(c.recorded_by)}, ${esc(printTime(c.recorded_at, tz))}${c.consent ? `. ${esc(c.consent)}` : ''}</span>`
}

function addressForm(f: Frame, o: RemindersView): string {
  const choices = o.canManage ? o.people : o.people.filter((p) => p.account_id === o.me)
  if (!choices.length) return ''
  return `<section class="card" id="set"><h2>${o.canManage ? 'Set where someone is reminded' : 'Set where you are reminded'}</h2>
${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}
<form method="post" action="/reminders/contact" class="stack">${csrf(f)}
  <label>Person<select name="person" required>${choices.length > 1 ? '<option value="">Choose one</option>' : ''}${choices
    .map((p) => `<option value="${esc(p.key)}"${o.values?.person === p.key ? ' selected' : ''}>${esc(p.name)}${p.worker_number ? ` (${esc(p.worker_number)})` : p.role ? ` (${esc(p.role)})` : ''}${p.account_id === o.me ? ' — you' : ''}</option>`)
    .join('')}</select></label>
  <label>By<select name="channel" required><option value="email"${o.values?.channel === 'email' ? ' selected' : ''}>Email</option><option value="text"${o.values?.channel === 'text' ? ' selected' : ''}>Text message</option></select></label>
  <label>Email address or mobile number<input name="address" maxlength="254" autocomplete="off" value="${v(o, 'address')}" placeholder="name@example.com or (555) 010-0123"></label>
  <p class="muted">Leave it empty to take the address off. The old one stays on record, with who took it off and when.</p>
  ${o.canManage ? `<label class="check"><input type="checkbox" name="told_me" value="yes"${o.values?.told_me === 'yes' ? ' checked' : ''}> <span>${esc(TOLD_ME)}</span></label>
  <p class="muted">Tick it only for a mobile number entered for someone else, and only if they told you so. A number a person enters for themselves (on My day) needs no tick: their entry is their agreement. Without either, the number is not kept.</p>` : ''}
  <button class="primary">Save</button>
</form></section>`
}

function logRows(o: RemindersView): string {
  if (!o.log.length) return '<p class="muted">No message has been written down yet.</p>'
  return `<table><thead><tr><th>Written</th><th>To</th><th>What</th><th>Tries</th></tr></thead><tbody>${o.log
    .map((m) => {
      const k = KIND[m.kind] ?? { label: m.kind, cls: 'note' }
      const tries = m.attempts.length
        ? m.attempts
            .map((a) => {
              const out = OUTCOME[a.outcome] ?? { label: a.outcome, cls: 'note' }
              return `<span class="badge ${out.cls}">${out.label}</span> <span class="muted">${esc(printTime(a.attempted_at, o.timeZone))} · ${esc(a.service)}${a.error_code ? ` · ${esc(a.error_code)}` : ''}${a.detail ? ` · ${esc(a.detail)}` : ''}</span>`
            })
            .join('<br>')
        : '<span class="muted">Not tried yet</span>'
      return `<tr><td>${esc(printTime(m.created_at, o.timeZone))}</td><td>${esc(m.recipient_name)}<br><span class="muted">${m.channel === 'text' ? 'Text' : 'Email'} · ${esc(m.address)}</span></td><td><span class="badge ${k.cls}">${k.label}</span> ${esc(m.subject)}<details><summary>The message</summary><pre class="message">${esc(m.body)}</pre><p class="muted">Why: ${esc(m.why)}.</p></details></td><td>${tries}</td></tr>`
    })
    .join('')}</tbody></table>`
}

export function remindersPage(f: Frame, o: RemindersView): string {
  const has = (p: Person, ch: 'email' | 'text') => o.contacts.find((c) => c.person_key === p.key && c.channel === ch)
  const status = o.on
    ? `<p>Reminders are <strong>on</strong>. Things coming due are reminded ${o.on.due_days.map((d) => (d === 0 ? 'on the day' : `${d} day${d === 1 ? '' : 's'} before`)).join(', ')}, and again once past due, between ${o.on.send_from_hour}:00 and ${o.on.send_until_hour}:00. A stop (a crane or a person that may not work today) goes out at once, at any hour.</p>`
    : `<p class="alert warn" role="status">Reminders are off for this company. They are switched on by adding a "reminders" block to the company's settings file. The addresses below can be entered now; nothing is sent until then.</p>`
  const live = o.senders.email.live || o.senders.text.live
  const unreachable = o.preview.unreachable.length
    ? `<section class="card"><h2>Cannot be reached</h2><p class="alert warn" role="status">${o.preview.unreachable.length} reminder${o.preview.unreachable.length === 1 ? ' is' : 's are'} due today for people with no email address or mobile number on file. They see it on the board or My day only if they look.</p>
<ul class="steps">${o.preview.unreachable.map((u) => `<li>${esc(u.name)}: ${esc(u.subject)}</li>`).join('')}</ul></section>`
    : ''
  const waiting = o.preview.planned.length || o.preview.held_for_hours
    ? `<section class="card"><h2>Due and not yet written down</h2>${
        o.preview.planned.length
          ? `<ul class="steps">${o.preview.planned.map((p) => `<li>${esc(p.draft.person.name)} by ${p.channel === 'text' ? 'text' : 'email'}: ${esc(p.draft.subject)}</li>`).join('')}</ul><p class="muted">These go on the next run, within a few minutes.</p>`
          : ''
      }${o.preview.held_for_hours ? `<p class="muted">${o.preview.held_for_hours} reminder${o.preview.held_for_hours === 1 ? '' : 's'} of things coming due ${o.preview.held_for_hours === 1 ? 'waits' : 'wait'} for the sending hours.</p>` : ''}</section>`
    : ''
  return layout(
    f,
    `<h1>Reminders</h1>
${alerts({ done: o.done })}
<section class="card"><h2>How they go</h2>${status}
<table><tbody><tr><th>Email</th><td>${means(o.senders.email)}</td></tr><tr><th>Text message</th><td>${means(o.senders.text)}</td></tr></tbody></table>
${live ? '' : '<p class="muted">Neither is live: messages are written down here and not sent. The email and text services are set up on the server (see the README).</p>'}
<p class="muted">Who gets what: a stop on a crane goes to its crew today and the managers; a person who may not work their role today, to them and the managers; a crane inspection coming due, to the managers; a certification, a check or a corrective action coming due, to the person and the managers. A text goes for a stop or something past due; something coming due goes by email (by text only to someone with no email). A message says what the records say. It decides nothing: the board does.</p></section>
${unreachable}
${waiting}
${addressForm(f, o)}
<section class="card" id="people"><h2>Who can be reached</h2>
<table><thead><tr><th>Person</th><th>Email</th><th>Mobile</th></tr></thead><tbody>${o.people
      .map((p) => `<tr><td>${esc(p.name)}<br><span class="muted">${p.worker_number ? esc(p.worker_number) : ''}${p.role ? `${p.worker_number ? ' · ' : ''}${esc(p.role)}` : ''}</span></td><td>${contactCell(has(p, 'email'), o.timeZone)}</td><td>${contactCell(has(p, 'text'), o.timeZone)}</td></tr>`)
      .join('')}</tbody></table></section>
<section class="card" id="log"><h2>Messages</h2><p class="muted">Every message, written down before it is sent, with each try at sending it. Newest first; the last 100.</p>${logRows(o)}</section>`,
  )
}

/** The card on My day where a person sets where they are reminded. */
export function myRemindersCard(f: Frame, o: Notice & { on: boolean; email?: ContactInForce; text?: ContactInForce; timeZone: string }): string {
  const row = (label: string, c: ContactInForce | undefined) => `<tr><th>${label}</th><td>${contactCell(c, o.timeZone)}</td></tr>`
  return `<section class="card" id="reminders"><h2>Reminders to me</h2>
${alerts(o)}
${o.on ? '' : '<p class="muted">The company has not switched reminders on yet. What you enter is kept for when it does.</p>'}
<table><tbody>${row('Email', o.email)}${row('Mobile', o.text)}</tbody></table>
<form method="post" action="/me/contact" class="stack">${csrf(f)}
  <label>By<select name="channel"><option value="email"${o.values?.channel === 'email' ? ' selected' : ''}>Email</option><option value="text"${o.values?.channel === 'text' ? ' selected' : ''}>Text message</option></select></label>
  <label>Email address or mobile number<input name="address" maxlength="254" autocomplete="off" value="${v(o, 'address')}"></label>
  <p class="muted">You are told when a crane you are on today is stopped, when you may not work your role, and when a certification, a check or an action of yours is coming due. Entering a mobile number here is your agreement to get these by text at it; carrier rates may apply. Reply STOP to a text to stop them, or leave the box empty and save to take your address off.</p>
  <button class="primary">Save</button>
</form></section>`
}
