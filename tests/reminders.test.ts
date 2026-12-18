import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { type AddressInfo, createServer as createTcpServer } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assignCrane } from '../src/db/assignments.ts'
import type { Db } from '../src/db/client.ts'
import { emailAddress, loadContacts, loadPeople, mobileNumber, recordContact } from '../src/db/contacts.ts'
import { compose, loadReminderLog, runReminders } from '../src/db/reminders.ts'
import { seedDemo, seedDemoContacts } from '../src/demo/seed.ts'
import { type ReminderDraft, inSendingHours, stageOf } from '../src/equipment/reminders.ts'
import { scheduleReminders } from '../src/notify/schedule.ts'
import { type Outgoing, type SendResult, type Senders, sendersFromEnv, smtpSender, twilioSender } from '../src/notify/senders.ts'
import { createAccount } from '../src/web/accounts.ts'
import { TOLD_ME } from '../src/web/reminder-pages.ts'
import { createApp } from '../src/web/server.ts'
import { platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * Reminders by email and text: who is told what and when, where they are
 * reached (and with whose agreement for a text), that each message is written
 * down once and never sent twice, that a failed one is tried again, that a
 * number that replied STOP is left alone, and the screens.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const pilot = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const PASSWORD = 'correct horse battery'
const SETTINGS = { due_days: [30, 7, 1], send_from_hour: 7, send_until_hour: 18 }

describe('the rules', () => {
  it('reminds at each stage once, and once more when past due', () => {
    expect(stageOf(45, [30, 7, 1])).toBeNull()
    expect(stageOf(31, [30, 7, 1])).toBeNull()
    expect(stageOf(30, [30, 7, 1])).toBe(30)
    expect(stageOf(12, [30, 7, 1])).toBe(30)
    expect(stageOf(7, [30, 7, 1])).toBe(7)
    expect(stageOf(2, [30, 7, 1])).toBe(7)
    expect(stageOf(1, [30, 7, 1])).toBe(1)
    expect(stageOf(0, [30, 7, 1])).toBe(1)
    expect(stageOf(-1, [30, 7, 1])).toBe('past')
    expect(stageOf(0, [14, 0])).toBe(0)
  })

  it('keeps things coming due to the sending hours, in the company time zone', () => {
    expect(inSendingHours(SETTINGS, new Date('2026-12-17T12:30:00Z'), 'America/Chicago')).toBe(false) // 6:30
    expect(inSendingHours(SETTINGS, new Date('2026-12-17T13:00:00Z'), 'America/Chicago')).toBe(true) // 7:00
    expect(inSendingHours(SETTINGS, new Date('2026-12-17T23:59:00Z'), 'America/Chicago')).toBe(true) // 17:59
    expect(inSendingHours(SETTINGS, new Date('2026-12-18T00:00:00Z'), 'America/Chicago')).toBe(false) // 18:00
  })

  it('reads email addresses and mobile numbers, and refuses what is not one', () => {
    expect(emailAddress('  Pat.Inspector@Example.COM ')).toBe('Pat.Inspector@example.com')
    expect(emailAddress('pat')).toBeNull()
    expect(emailAddress('pat@example')).toBeNull()
    expect(emailAddress('pat@example.com, sam@example.com')).toBeNull()
    expect(emailAddress('Pat <pat@example.com>')).toBeNull()
    expect(mobileNumber('(202) 555-0100')).toBe('+12025550100')
    expect(mobileNumber('1 202 555 0100')).toBe('+12025550100')
    expect(mobileNumber('+44 20 7946 0958')).toBe('+442079460958')
    expect(mobileNumber('555-0100')).toBeNull()
    expect(mobileNumber('call me')).toBeNull()
    expect(mobileNumber('+0 123 456 7890')).toBeNull()
  })

  it('writes a text short enough to arrive in one or two parts, and an email that says why it came and that it decides nothing', () => {
    const d: ReminderDraft = {
      reason_key: 'stop:2026-12-17:MC-310:hazard',
      kind: 'stop',
      person: { key: 'worker:E-207', name: 'Riley Operator', worker_number: 'E-207', role: null },
      why: 'you are assigned to MC-310 today',
      equipment_number: 'MC-310',
      worker_number: null,
      subject: 'Stop: MC-310 is not to be used today',
      text: 'MC-310 is not to be used today: a hazard is reported. '.repeat(3),
      short: 'Stop: MC-310 is not to be used today. '.repeat(20),
    }
    const text = compose(d, 'text', { product: 'Crane Safety Ops', company: 'Pilot Lift (made up)', app_url: 'https://cranes.example.com' })
    expect(text.body.length).toBeLessThanOrEqual(320)
    expect(text.body.endsWith(' https://cranes.example.com')).toBe(true)
    const email = compose(d, 'email', { product: 'Crane Safety Ops', company: 'Pilot Lift (made up)' })
    expect(email.subject).toBe('[Crane Safety Ops] Stop: MC-310 is not to be used today')
    expect(email.body).toContain('Why you got this: you are assigned to MC-310 today.')
    expect(email.body).toContain('The records decide, not this message')
    expect(email.body).toContain('To stop getting these')
  })
})

describe('the senders', () => {
  it('sends a text through Twilio, and reads a STOP as no more texts', async () => {
    const calls: { url: string; body: string; auth: string }[] = []
    const answers = [
      { status: 201, json: { sid: 'SM-made-up-1', status: 'queued' } },
      { status: 400, json: { code: 21610, message: 'Attempt to send to unsubscribed recipient' } },
      { status: 400, json: { code: 21211, message: "The 'To' number is not a valid phone number." } },
    ]
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: String(init.body), auth: String((init.headers as Record<string, string>).authorization) })
      const a = answers.shift()!
      return new Response(JSON.stringify(a.json), { status: a.status })
    }) as unknown as typeof fetch
    const s = twilioSender({ account_sid: 'AC-made-up', auth_token: 'made-up-token', from: '+12025550199', fetchFn })
    const m: Outgoing = { channel: 'text', to: '+12025550108', subject: 'x', text: 'Stop: MC-204' }
    expect(await s.send(m)).toEqual({ outcome: 'sent', service: 'Text by Twilio', service_id: 'SM-made-up-1', detail: 'Twilio: queued' })
    expect(calls[0]!.url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC-made-up/Messages.json')
    expect(new URLSearchParams(calls[0]!.body).get('From')).toBe('+12025550199')
    expect(calls[0]!.auth).toBe(`Basic ${Buffer.from('AC-made-up:made-up-token').toString('base64')}`)
    expect(await s.send(m)).toMatchObject({ outcome: 'failed', error_code: 'opted_out' })
    expect(await s.send(m)).toMatchObject({ outcome: 'failed', error_code: '21211' })
    const unreachable = twilioSender({ account_sid: 'AC', auth_token: 't', from: 'MG-made-up', fetchFn: (async () => { throw new Error('no route to host') }) as unknown as typeof fetch })
    expect(await unreachable.send(m)).toMatchObject({ outcome: 'failed', error_code: 'unreachable' })
  })

  it('sends an email over SMTP, and says so when the server refuses it; the sign-in is never shown', async () => {
    const got: string[] = []
    const smtp = createTcpServer((sock) => {
      let data = false
      let buf = ''
      sock.write('220 made-up.example.com ESMTP\r\n')
      sock.on('data', (chunk) => {
        buf += chunk.toString()
        let i: number
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i)
          buf = buf.slice(i + 2)
          if (data) {
            if (line === '.') {
              data = false
              sock.write('250 2.0.0 queued as MADEUP1\r\n')
            } else got.push(line)
            continue
          }
          const cmd = line.slice(0, 4).toUpperCase()
          if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250-made-up.example.com\r\n250 AUTH PLAIN\r\n')
          else if (cmd === 'AUTH') sock.write('235 2.7.0 ok\r\n')
          else if (cmd === 'MAIL') sock.write('250 ok\r\n')
          else if (cmd === 'RCPT') sock.write(line.includes('nobody@') ? '550 5.1.1 no such mailbox\r\n' : '250 ok\r\n')
          else if (cmd === 'DATA') (data = true), sock.write('354 go on\r\n')
          else if (cmd === 'QUIT') sock.end('221 bye\r\n')
          else sock.write('250 ok\r\n')
        }
      })
    })
    await new Promise<void>((ok) => smtp.listen(0, '127.0.0.1', ok))
    const port = (smtp.address() as AddressInfo).port
    try {
      const s = smtpSender({ url: `smtp://reminders:made-up-secret@127.0.0.1:${port}`, from: 'Crane Safety Ops <reminders@example.com>' })
      expect(s.service).toBe('Email by SMTP (127.0.0.1)')
      const ok = await s.send({ channel: 'email', to: 'sam.supervisor@example.com', subject: '[Crane Safety Ops] Stop: MC-310', text: 'MC-310 is not to be used today.' })
      expect(ok).toMatchObject({ outcome: 'sent', service: 'Email by SMTP (127.0.0.1)' })
      expect(ok.detail).toContain('queued as MADEUP1')
      expect(got.join('\n')).toContain('Subject: [Crane Safety Ops] Stop: MC-310')
      expect(got.join('\n')).toContain('MC-310 is not to be used today.')
      const refused = await s.send({ channel: 'email', to: 'nobody@example.com', subject: 's', text: 't' })
      expect(refused).toMatchObject({ outcome: 'failed', error_code: '550' })
      expect(JSON.stringify([ok, refused])).not.toContain('made-up-secret')
    } finally {
      smtp.close()
    }
  })

  it('sends nothing until a service is set up, and says what is missing', async () => {
    const none = sendersFromEnv({})
    expect(none.email.live).toBe(false)
    expect(await none.email.send({ channel: 'email', to: 'a@example.com', subject: 's', text: 't' })).toMatchObject({ outcome: 'not_sent', detail: expect.stringContaining('SMTP_URL') })
    expect(sendersFromEnv({ SMTP_URL: 'smtp://h' }).email.live).toBe(false)
    expect(sendersFromEnv({ SMTP_URL: 'smtp://user:pw@mail.example.com', REMINDER_FROM: 'r@example.com' }).email.service).toBe('Email by SMTP (mail.example.com)')
    expect(sendersFromEnv({ TWILIO_ACCOUNT_SID: 'AC', TWILIO_AUTH_TOKEN: 't', TWILIO_FROM: '+12025550199' }).text.live).toBe(true)
    expect(sendersFromEnv({ SMTP_URL: 'smtp://h', REMINDER_FROM: 'r@example.com' }, true).email.service).toBe('Demo outbox')
  })
})

// ── against the demo's records ────────────────────────────────────────────────

let db: Db
let server: Server
let base: string
const kicked: string[] = []

/** A sender that keeps what it is given; it can be told to fail, or to answer as a number that replied STOP. */
function recorder() {
  const outbox: Outgoing[] = []
  const failing = new Set<string>()
  const stopped = new Set<string>()
  const sender = (channel: 'email' | 'text') => ({
    channel,
    live: true,
    service: `Test ${channel}`,
    async send(m: Outgoing): Promise<SendResult> {
      outbox.push(m)
      if (stopped.has(m.to)) return { outcome: 'failed', service: `Test ${channel}`, error_code: 'opted_out', detail: 'replied STOP' }
      if (failing.has(m.to)) return { outcome: 'failed', service: `Test ${channel}`, error_code: '451', detail: 'try later' }
      return { outcome: 'sent', service: `Test ${channel}`, service_id: `made-up-${outbox.length}` }
    },
  })
  const senders: Senders = { email: sender('email'), text: sender('text') }
  return { outbox, failing, stopped, senders }
}
const out = recorder()

beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, pilot, DAY)
  for (const [username, display_name, role, worker_number] of [
    ['manager', 'Sam Supervisor', 'manager', undefined],
    ['pat', 'Pat Inspector', 'inspector', undefined],
    ['lou', 'Lou Competent', 'inspector', undefined],
    ['casey', 'Casey Rigger', 'crew', 'E-208'],
    ['jesse', 'Jesse Operator', 'crew', 'E-209'],
  ] as const) {
    await createAccount(db, { tenant_id: pilot.tenant.tenant_id, username, display_name, role, worker_number, password: PASSWORD, created_by: 'test', same_person: true })
  }
  await seedDemoContacts(db, pilot, new Date('2026-12-16T15:00:00Z'))
  db.actingRole = 'crane_app'
  server = createServer(createApp([pilot], db, { now: () => new Date('2026-12-17T18:00:00Z'), senders: out.senders, afterChange: (t) => kicked.push(t) }))
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, SLOW)
afterAll(async () => {
  server.close()
  await db.close()
})

const at = (iso: string) => new Date(iso)
const sam = () => loadPeople(db, pilot.tenant.tenant_id).then((ps) => ps.find((p) => p.name === 'Sam Supervisor')!)

describe('addresses and agreement', () => {
  it('keeps a number for texts only with the person’s agreement on record', async () => {
    const people = await loadPeople(db, pilot.tenant.tenant_id)
    const drew = people.find((p) => p.name === 'Drew Signal')!
    const manager = await sam()
    const by = { recorded_by: manager.name, recorder_id: manager.account_id! }
    await expect(recordContact(db, pilot, { person_key: drew.key, channel: 'text', address: '(202) 555-0103', ...by })).rejects.toThrow(
      "A number is texted only with the person's agreement: Drew Signal enters it themselves, or you state that they agreed. Nothing was recorded.",
    )
    await expect(recordContact(db, pilot, { person_key: drew.key, channel: 'email', address: 'drew@', ...by })).rejects.toThrow('"drew@" is not an email address')
    await expect(recordContact(db, pilot, { person_key: drew.key, channel: 'email', address: '', ...by })).rejects.toThrow('Drew Signal has no email address on file to take off')
    expect((await loadContacts(db, pilot.tenant.tenant_id)).filter((c) => c.person_key === drew.key)).toEqual([])

    const contacts = await loadContacts(db, pilot.tenant.tenant_id)
    const casey = contacts.find((c) => c.person_key === 'worker:E-208' && c.channel === 'text')!
    expect(casey.consent).toBe('Casey Rigger entered this number in the app and agreed to get text messages about their work at it.')
    const jesse = contacts.find((c) => c.person_key === 'worker:E-209' && c.channel === 'text')!
    expect(jesse.consent).toBe('Sam Supervisor states that Jesse Operator agreed to get text messages about their work at this number.')
    expect(jesse.address).toBe('+12025550109')
  })

  it('never changes or removes an address: a new one, or taking one off, is a new record', async () => {
    await expect(db.query("update contact_detail set address = 'someone@example.com'")).rejects.toThrow()
    await expect(db.query('delete from contact_detail')).rejects.toThrow()
  })
})

describe('a run', () => {
  it('before the sending hours, sends the stops at once and keeps the rest; a failed send is written down', async () => {
    out.failing.add('+12025550100') // Sam's phone does not take the first try
    const r = await runReminders(db, pilot, { senders: out.senders, now: at('2026-12-17T12:30:00Z') })
    expect(r.on).toBe(true)
    expect(r.day).toBe(DAY)
    expect(r.held_for_hours).toBeGreaterThan(0)
    expect(r.new_messages).toBe(7)
    expect(out.outbox.map((m) => `${m.to} ${m.subject}`).sort()).toEqual(
      [
        '+12025550100 Stop: Casey Rigger cannot work as rigger on MC-204 today',
        '+12025550100 Stop: MC-310 is not to be used today',
        '+12025550108 Stop: Casey Rigger cannot work as rigger on MC-204 today',
        'casey.rigger@example.com [Crane Safety Ops] Stop: Casey Rigger cannot work as rigger on MC-204 today',
        'riley.operator@example.com [Crane Safety Ops] Stop: MC-310 is not to be used today',
        'sam.supervisor@example.com [Crane Safety Ops] Stop: Casey Rigger cannot work as rigger on MC-204 today',
        'sam.supervisor@example.com [Crane Safety Ops] Stop: MC-310 is not to be used today',
      ].sort(),
    )
    expect([r.sent, r.failed, r.not_sent]).toEqual([5, 2, 0])
    const casey = out.outbox.find((m) => m.to === 'casey.rigger@example.com')!
    expect(casey.text).toContain('Why you got this:')
  })

  it('never tells anyone the same thing twice, however often it runs', async () => {
    const before = out.outbox.length
    const r = await runReminders(db, pilot, { senders: out.senders, now: at('2026-12-17T12:35:00Z') })
    expect([r.new_messages, r.retried]).toEqual([0, 0]) // the failed ones wait ten minutes
    expect(out.outbox.length).toBe(before)
  })

  it('in the sending hours, sends what is coming due by email and what is past due by text too; tries the failed ones again; names who cannot be reached', async () => {
    out.failing.clear()
    out.stopped.add('+12025550109') // Jesse's phone replied STOP
    const before = out.outbox.length
    const r = await runReminders(db, pilot, { senders: out.senders, now: at('2026-12-17T15:00:00Z') })
    expect(r.held_for_hours).toBe(0)
    expect(r.retried).toBe(2)
    const sent = out.outbox.slice(before)
    const texts = sent.filter((m) => m.channel === 'text')
    // Texts: Sam's two retried stops, and the past-due ones; nothing coming due goes by text to someone with email.
    expect(texts.map((m) => `${m.to} ${m.subject}`).sort()).toEqual(
      [
        '+12025550100 Stop: Casey Rigger cannot work as rigger on MC-204 today',
        '+12025550100 Stop: MC-310 is not to be used today',
        '+12025550100 Past due: Monthly inspection of TC-2',
        '+12025550100 Overdue: corrective action on MC-310',
        '+12025550109 Overdue: corrective action on MC-310',
      ].sort(),
    )
    expect(sent.filter((m) => m.channel === 'email').map((m) => m.to)).toEqual(expect.arrayContaining(['sam.supervisor@example.com', 'jesse.operator@example.com', 'riley.operator@example.com', 'pat.inspector@example.com']))
    expect(r.unreachable).toEqual([{ name: 'Drew Signal', subject: "Coming due: Drew Signal's Signal person certification for Hand signals (Standard Method) expires 2026-12-29" }])
    expect(r.failed).toBe(1) // Jesse's text

    const log = await loadReminderLog(db, pilot.tenant.tenant_id)
    const retried = log.find((m) => m.address === '+12025550100' && m.subject.startsWith('Stop: MC-310'))!
    expect(retried.attempts.map((a) => a.outcome)).toEqual(['failed', 'sent'])
    expect(retried.recipient_name).toBe('Sam Supervisor')
    expect(retried.why).toBeTruthy()
  })

  it('does not text a number again once it has replied STOP, until it is entered again', async () => {
    // The next day Jesse is put on LC-150, which is tagged out: its crew is due a stop.
    const manager = await sam()
    await assignCrane(db, pilot, { work_date: '2026-12-18', equipment_number: 'LC-150', worker_number: 'E-209', role: 'operator', recorded_by: manager.name })
    const before = out.outbox.length
    const later = await runReminders(db, pilot, { senders: out.senders, now: at('2026-12-18T15:00:00Z') })
    expect(later.retried).toBe(0) // the STOP is not tried again
    expect(out.outbox.slice(before).some((m) => m.to === '+12025550109')).toBe(false)
    const stop = out.outbox.slice(before).filter((m) => m.subject.includes('Stop: LC-150'))
    expect(stop.map((m) => m.to).sort()).toEqual(['+12025550100', 'jesse.operator@example.com', 'sam.supervisor@example.com'])
  })

  it('a preview writes and sends nothing, and leaves out what is already written down', async () => {
    const before = out.outbox.length
    const [count] = await db.query<{ n: number }>('select count(*)::int as n from reminder_message')
    const r = await runReminders(db, pilot, { senders: out.senders, now: at('2026-12-18T15:30:00Z'), preview: true })
    expect(r.planned).toEqual([])
    expect(out.outbox.length).toBe(before)
    expect((await db.query<{ n: number }>('select count(*)::int as n from reminder_message'))[0]!.n).toBe(count!.n)
  })

  it('keeps every message and every try, never changed', async () => {
    await expect(db.query("update reminder_message set body = 'x'")).rejects.toThrow()
    await expect(db.query('delete from reminder_attempt')).rejects.toThrow()
    const [seals] = await db.query<{ messages: number; sealed: number }>(
      `select (select count(*)::int from reminder_message) as messages,
              (select count(*)::int from record_seal where table_name = 'reminder_message') as sealed`,
    )
    expect(seals!.sealed).toBe(seals!.messages)
  })

  it('is off for a company with no reminders block', async () => {
    const off = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
    delete (off.tenant as { reminders?: unknown }).reminders
    const r = await runReminders(db, off, { senders: out.senders, now: at('2026-12-17T15:00:00Z') })
    expect(r).toMatchObject({ on: false, due: 0, new_messages: 0 })
  })
})

describe('the schedule', () => {
  it('runs once for several changes close together, only for companies with reminders on', async () => {
    let runs = 0
    const s = scheduleReminders({ db, platforms: [pilot], senders: out.senders, withDb: (w) => w(), every_minutes: 0, settle_ms: 20, now: () => (runs++, at('2026-12-18T15:45:00Z')), log: () => {} })
    s.kick(pilot.tenant.tenant_id)
    s.kick(pilot.tenant.tenant_id)
    s.kick('some_other_company')
    await new Promise((ok) => setTimeout(ok, 150))
    expect(runs).toBe(1)
    await s.runAll()
    expect(runs).toBe(2)
    s.stop()
  })
})

// ── the screens ───────────────────────────────────────────────────────────────

const post = (path: string, fields: Record<string, string>, cookie: string) =>
  fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: new URLSearchParams(fields) })
const get = (path: string, cookie: string) => fetch(base + path, { redirect: 'manual', headers: { cookie } })
async function signIn(username: string): Promise<string> {
  const res = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ company: 'pilot_lift', username, password: PASSWORD }) })
  expect(res.status).toBe(303)
  return res.headers.get('set-cookie')!.split(';')[0]!
}
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ')
async function page(path: string, cookie: string, status = 200) {
  const res = await get(path, cookie)
  expect(res.status).toBe(status)
  const html = await res.text()
  return { html, csrf: status === 200 ? csrfOf(html) : '', text: text(html) }
}

describe('the reminders screen', () => {
  it('shows how they go, who can be reached and every message with its tries', async () => {
    const manager = await signIn('manager')
    const s = await page('/reminders', manager)
    expect(s.html).toContain('href="/reminders" aria-current="page"')
    expect(s.text).toContain('Reminders are on . Things coming due')
    expect(s.text).toContain('Email Live Test email')
    expect(s.text).toContain('Jesse Operator E-209')
    expect(s.text).toContain('+12025550109 by Sam Supervisor')
    expect(s.text).toContain('Sam Supervisor states that Jesse Operator agreed to get text messages')
    expect(s.text).toContain('Failed')
    expect(s.text).toContain('opted_out')
    expect(s.text).toContain('Stop: MC-310 is not to be used today')
    expect(s.text).toContain('Cannot be reached')
    expect(s.text).toContain('Drew Signal: Coming due')
  })

  it('keeps a number entered for someone else only with the statement that they agreed', async () => {
    const manager = await signIn('manager')
    const s = await page('/reminders', manager)
    const refused = await post('/reminders/contact', { csrf: s.csrf, person: 'worker:E-203', channel: 'text', address: '(202) 555-0103' }, manager)
    expect(refused.status).toBe(422)
    expect(text(await refused.text())).toContain("A number is texted only with the person's agreement")
    const kept = await post('/reminders/contact', { csrf: s.csrf, person: 'worker:E-203', channel: 'text', address: '(202) 555-0103', told_me: 'yes' }, manager)
    expect(kept.status).toBe(303)
    expect(kept.headers.get('location')).toBe('/reminders?done=saved#people')
    const after = await page('/reminders?done=saved', manager)
    expect(after.text).toContain('Saved. It is on record')
    expect(after.text).toContain('+12025550103')
    expect(after.text).toContain('Sam Supervisor states that Drew Signal agreed')
    expect(after.html).toContain(TOLD_ME)
    expect(kicked).toContain(pilot.tenant.tenant_id)

    const off = await post('/reminders/contact', { csrf: s.csrf, person: 'worker:E-203', channel: 'text', address: '' }, manager)
    expect(off.headers.get('location')).toBe('/reminders?done=removed#people')
    const rows = await db.query<{ address: string | null }>("select address from contact_detail where worker_number = 'E-203' order by recorded_at")
    expect(rows.map((r) => r.address)).toEqual(['+12025550103', null])
  })

  it('lets an inspector see it all and set only their own; crew set theirs on My day', async () => {
    const pat = await signIn('pat')
    const s = await page('/reminders', pat)
    expect(s.text).toContain('Set where you are reminded')
    expect(s.html).not.toContain(TOLD_ME)
    expect((await post('/reminders/contact', { csrf: s.csrf, person: 'worker:E-203', channel: 'email', address: 'drew@example.com' }, pat)).status).toBe(403)
    const people = await loadPeople(db, pilot.tenant.tenant_id)
    const me = people.find((p) => p.name === 'Pat Inspector')!
    expect((await post('/reminders/contact', { csrf: s.csrf, person: me.key, channel: 'text', address: '(202) 555-0111' }, pat)).status).toBe(303)
    expect((await loadContacts(db, pilot.tenant.tenant_id)).find((c) => c.person_key === me.key && c.channel === 'text')?.consent).toBe(
      'Pat Inspector entered this number in the app and agreed to get text messages about their work at it.',
    )

    const jesse = await signIn('jesse')
    await page('/reminders', jesse, 403)
    const day = await page('/me', jesse)
    expect(day.text).toContain('Reminders to me')
    expect(day.text).toContain('+12025550109')
    expect(day.text).toContain('Entering a mobile number here is your agreement')
    const bad = await post('/me/contact', { csrf: day.csrf, channel: 'text', address: '555' }, jesse)
    expect(bad.status).toBe(422)
    expect(text(await bad.text())).toContain('"555" is not a mobile number')
    const again = await post('/me/contact', { csrf: day.csrf, channel: 'text', address: '202-555-0119' }, jesse)
    expect(again.headers.get('location')).toBe('/me?contact=saved#reminders')
    const mine = (await loadContacts(db, pilot.tenant.tenant_id)).find((c) => c.person_key === 'worker:E-209' && c.channel === 'text')!
    expect(mine.address).toBe('+12025550119')
    expect(mine.consent).toBe('Jesse Operator entered this number in the app and agreed to get text messages about their work at it.')
    expect((await page('/me?contact=saved', jesse)).text).toContain('Saved. It is on record')
  })

  it('needs the form’s token', async () => {
    const manager = await signIn('manager')
    expect((await post('/reminders/contact', { person: 'worker:E-203', channel: 'email', address: 'drew@example.com' }, manager)).status).toBe(403)
  })
})
