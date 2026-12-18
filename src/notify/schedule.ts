import type { Db } from '../db/client.ts'
import { type WithDb, runReminders } from '../db/reminders.ts'
import type { Platform } from '../startup.ts'
import type { Senders } from './senders.ts'

/**
 * Runs the reminders inside the app: every few minutes, and a few seconds
 * after anything is recorded, so that a stop put on a crane reaches its crew
 * at once and not at the next round. One run at a time; a run asked for while
 * one is going happens after it. A run that fails is logged and the next one
 * tries again: nothing is lost, as the record of what was sent is the
 * database's.
 */
export interface ReminderSchedule {
  /** Asks for a run for one company soon. */
  kick(tenantId: string): void
  /** Runs now, for every company with reminders on; resolves when done. */
  runAll(): Promise<void>
  stop(): void
}

export function scheduleReminders(o: {
  db: Db
  platforms: Platform[]
  senders: Senders
  withDb: WithDb
  every_minutes: number
  app_url?: string
  now?: () => Date
  log?: (line: string) => void
  /** How long after a change a run is made, so that several changes make one run. */
  settle_ms?: number
}): ReminderSchedule {
  const log = o.log ?? ((line: string) => console.log(line))
  const on = o.platforms.filter((p) => p.tenant.reminders)
  let running: Promise<void> = Promise.resolve()
  const waiting = new Map<string, ReturnType<typeof setTimeout>>()

  const runOne = (p: Platform) => {
    running = running.then(async () => {
      try {
        const r = await runReminders(o.db, p, { senders: o.senders, now: o.now?.(), app_url: o.app_url, withDb: o.withDb })
        if (r.new_messages || r.retried) log(`Reminders for ${p.tenant.tenant_id}: ${r.sent} sent, ${r.failed} failed, ${r.not_sent} not sent (${r.new_messages} new, ${r.retried} tried again).`)
      } catch (e) {
        log(`Reminders for ${p.tenant.tenant_id} did not run: ${(e as Error).message}`)
      }
    })
    return running
  }
  const runAll = async () => {
    for (const p of on) await runOne(p)
  }
  const timer = o.every_minutes > 0 && on.length ? setInterval(() => void runAll(), o.every_minutes * 60_000) : undefined
  timer?.unref()
  return {
    kick(tenantId) {
      const p = on.find((x) => x.tenant.tenant_id === tenantId)
      if (!p) return
      clearTimeout(waiting.get(tenantId))
      const t = setTimeout(() => {
        waiting.delete(tenantId)
        void runOne(p)
      }, o.settle_ms ?? 3_000)
      t.unref()
      waiting.set(tenantId, t)
    },
    runAll,
    stop() {
      if (timer) clearInterval(timer)
      for (const t of waiting.values()) clearTimeout(t)
      waiting.clear()
    },
  }
}
