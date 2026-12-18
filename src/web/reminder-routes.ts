import { type Channel, loadContacts, loadPeople, recordContact } from '../db/contacts.ts'
import { loadReminderLog, runReminders } from '../db/reminders.ts'
import { notSetUp } from '../notify/senders.ts'
import type { FieldContext } from './field-routes.ts'
import { HttpError, redirect, send } from './http.ts'
import { remindersPage } from './reminder-pages.ts'

/**
 * The reminders screen and the address forms. Who may do what:
 *
 *   manager    see who can be reached, what is due, every message; set or
 *              take off anyone's email or mobile (a number for someone else
 *              only with the statement that they agreed)
 *   inspector  see all of that; set or take off their own
 *   crew       set or take off their own, on My day (/me/contact, in server.ts)
 */

const DONE: Record<string, string> = {
  saved: 'Saved. It is on record, with who entered it and when.',
  removed: 'Taken off. The old address stays on record.',
}

export const reminderDone = (key: string | null) => (key ? DONE[key] : undefined)

export const channelOf = (raw: string | undefined): Channel => (raw === 'text' ? 'text' : 'email')

export async function reminderRoute(c: FieldContext): Promise<boolean> {
  const { db, p, s, method, path, body, res } = c
  if (path !== '/reminders' && path !== '/reminders/contact') return false
  if (!p.vertical.equipment_records?.assignments) return false
  const tenantId = p.tenant.tenant_id
  const f = body.fields
  const me = s.account.display_name
  const senders = c.senders ?? { email: notSetUp('email', 'Not set up'), text: notSetUp('text', 'Not set up') }

  if (!c.staff) throw new HttpError(403, 'The reminders screen is for managers and inspectors. Set your own address on My day.')
  const manager = s.account.role === 'manager'

  const view = async (status: number, o: { error?: string; values?: Record<string, string> } = {}) => {
    const people = await loadPeople(db, tenantId)
    send(
      res,
      status,
      remindersPage(c.frame('Reminders', 'reminders'), {
        on: p.tenant.reminders,
        senders,
        people,
        contacts: await loadContacts(db, tenantId),
        preview: await runReminders(db, p, { senders, now: c.now(), preview: true }),
        log: await loadReminderLog(db, tenantId, { limit: 100 }),
        me: s.account.id,
        canManage: manager,
        timeZone: p.tenant.time_zone ?? 'UTC',
        done: reminderDone(c.url.searchParams.get('done')),
        ...o,
      }),
    )
  }

  if (path === '/reminders') {
    if (method !== 'GET') return false
    await view(200)
    return true
  }

  // /reminders/contact
  if (method !== 'POST') return false
  const person = (await loadPeople(db, tenantId)).find((x) => x.key === f.person)
  if (!person) return (await view(422, { error: 'Choose a person. Nothing was recorded.', values: f })), true
  if (!manager && person.account_id !== s.account.id) throw new HttpError(403, 'Only a manager sets where someone else is reminded.')
  try {
    await recordContact(db, p, {
      person_key: person.key,
      channel: channelOf(f.channel),
      address: f.address ?? '',
      recorded_by: me,
      recorder_id: s.account.id,
      told_me: f.told_me === 'yes',
      now: c.now(),
    })
  } catch (e) {
    return (await view(422, { error: (e as Error).message, values: f })), true
  }
  redirect(res, `/reminders?done=${f.address?.trim() ? 'saved' : 'removed'}#people`)
  return true
}
