import type { Channel } from '../db/contacts.ts'

/**
 * How a reminder leaves the app: email over SMTP, which any mail service
 * offers (the company's own server, Microsoft 365, Google Workspace, Amazon
 * SES, Postmark, Resend and others), and text messages through Twilio.
 *
 * Each is set up by the environment, never by a screen, so that the keys stay
 * with whoever runs the app. One not set up sends nothing, and each message it
 * would have sent is recorded as not sent, with the reason.
 *
 *   SMTP_URL        smtp://user:password@host:587 (or smtps://… on 465)
 *   REMINDER_FROM   the address reminders come from: "Crane Safety <safety@example.com>"
 *   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN
 *   TWILIO_FROM     the number texts come from (+12175550100), or a messaging service (MG…)
 */

export interface Outgoing {
  channel: Channel
  to: string
  subject: string
  text: string
}

export interface SendResult {
  outcome: 'sent' | 'failed' | 'not_sent'
  service: string
  service_id?: string
  /** "opted_out" when the number has asked for no more texts. */
  error_code?: string
  detail?: string
}

export interface Sender {
  channel: Channel
  /** Whether it delivers anything. */
  live: boolean
  /** What it is, in words, for the screens and the log. */
  service: string
  send(m: Outgoing): Promise<SendResult>
}

export type Senders = Record<Channel, Sender>

const clip = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 500)

/** A channel with no service set up: nothing leaves, and the log says why. */
export function notSetUp(channel: Channel, why: string): Sender {
  return { channel, live: false, service: 'Not set up', send: async () => ({ outcome: 'not_sent', service: 'Not set up', detail: why }) }
}

/** The demo's: nothing leaves the app. */
export function demoSender(channel: Channel): Sender {
  return { channel, live: false, service: 'Demo outbox', send: async () => ({ outcome: 'not_sent', service: 'Demo outbox', detail: 'Demo: kept in the app, not sent.' }) }
}

/** Email over SMTP. `url` holds the server and its sign-in; it is never logged. */
export function smtpSender(o: { url: string; from: string }): Sender {
  const host = (() => {
    try {
      return new URL(o.url).hostname
    } catch {
      return 'the SMTP server'
    }
  })()
  const service = `Email by SMTP (${host})`
  let transport: import('nodemailer').Transporter | undefined
  return {
    channel: 'email',
    live: true,
    service,
    async send(m) {
      try {
        transport ??= (await import('nodemailer')).default.createTransport(o.url)
        const info = await transport.sendMail({ from: o.from, to: m.to, subject: m.subject, text: m.text, disableFileAccess: true, disableUrlAccess: true })
        if (info.rejected?.length) return { outcome: 'failed', service, service_id: info.messageId, error_code: 'rejected', detail: clip(`The server refused ${m.to}: ${info.response ?? ''}`) }
        return { outcome: 'sent', service, service_id: info.messageId, detail: clip(info.response ?? '') || undefined }
      } catch (e) {
        const err = e as { code?: string; responseCode?: number; message?: string }
        return { outcome: 'failed', service, error_code: String(err.responseCode ?? err.code ?? 'error'), detail: clip(err.message ?? 'The message could not be handed to the server.') }
      }
    },
  }
}

/** Text messages through Twilio's REST API. `fetchFn` is for tests. */
export function twilioSender(o: { account_sid: string; auth_token: string; from: string; fetchFn?: typeof fetch; base?: string }): Sender {
  const service = 'Text by Twilio'
  const doFetch = o.fetchFn ?? fetch
  return {
    channel: 'text',
    live: true,
    service,
    async send(m) {
      const form = new URLSearchParams({ To: m.to, Body: m.text })
      form.set(o.from.startsWith('MG') ? 'MessagingServiceSid' : 'From', o.from)
      try {
        const res = await doFetch(`${o.base ?? 'https://api.twilio.com'}/2010-04-01/Accounts/${encodeURIComponent(o.account_sid)}/Messages.json`, {
          method: 'POST',
          headers: { authorization: `Basic ${Buffer.from(`${o.account_sid}:${o.auth_token}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
          signal: AbortSignal.timeout(20_000),
        })
        const body = (await res.json().catch(() => ({}))) as { sid?: string; status?: string; code?: number; message?: string }
        if (res.ok) return { outcome: 'sent', service, service_id: body.sid, detail: body.status ? `Twilio: ${body.status}` : undefined }
        // 21610: the number replied STOP. Nothing more is texted to it until it is entered again.
        const optedOut = body.code === 21610
        return { outcome: 'failed', service, error_code: optedOut ? 'opted_out' : String(body.code ?? res.status), detail: clip(optedOut ? 'The number has asked for no more texts (it replied STOP).' : (body.message ?? `Twilio answered ${res.status}.`)) }
      } catch (e) {
        return { outcome: 'failed', service, error_code: 'unreachable', detail: clip(`Twilio could not be reached: ${(e as Error).message}`) }
      }
    },
  }
}

/** The senders the environment sets up; in the demo, the demo's. */
export function sendersFromEnv(env: NodeJS.ProcessEnv, demo = false): Senders {
  if (demo) return { email: demoSender('email'), text: demoSender('text') }
  const email = env.SMTP_URL
    ? env.REMINDER_FROM
      ? smtpSender({ url: env.SMTP_URL, from: env.REMINDER_FROM })
      : notSetUp('email', 'SMTP_URL is set but REMINDER_FROM, the address reminders come from, is not.')
    : notSetUp('email', 'No email service is set up (SMTP_URL and REMINDER_FROM).')
  const text =
    env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM
      ? twilioSender({ account_sid: env.TWILIO_ACCOUNT_SID, auth_token: env.TWILIO_AUTH_TOKEN, from: env.TWILIO_FROM })
      : notSetUp('text', 'No text message service is set up (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM).')
  return { email, text }
}
