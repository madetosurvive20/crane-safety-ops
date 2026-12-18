import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import type { Db } from './client.ts'
import { insert, reading } from './held.ts'

/**
 * How an inspection, a tag or a wind reading reached the app (entry_receipt,
 * migration 0022). A phone sends each with a reference it made when Save was
 * pressed, and the time by its clock. Sent at once, the record takes the
 * app's time; kept on the phone with no signal and sent later, the record
 * takes the time Save was pressed, corrected by how far the phone's clock was
 * off when it sent it, and the receipt keeps the phone's own times beside it.
 *
 * The receipt is written in the same transaction as its record, so an entry
 * sent twice (the answer to the first was lost) is kept once.
 */

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }
export type EntryTable = 'equipment_inspection' | 'crane_tag' | 'wind_reading'

export interface EntryReceipt {
  ref: string
  account_id: string
  sent_late: boolean
  /** When Save was pressed, by the phone's clock. */
  taken_at: Date
  /** The phone's clock when it sent an entry kept on it. */
  phone_now?: Date
  received_at: Date
  /** The time the record is given. */
  record_time: Date
  recorded_by: string
}

/** Writes the receipt; called inside the record's own transaction. */
export async function keepReceipt(db: Db, scope: Scope, table: EntryTable, recordId: string, e: EntryReceipt): Promise<void> {
  await insert(db, 'entry_receipt', {
    tenant_id: scope.tenant.tenant_id,
    vertical_id: scope.vertical.identity.vertical_id,
    ref: e.ref,
    record_table: table,
    record_id: recordId,
    account_id: e.account_id,
    sent_late: e.sent_late,
    taken_at: e.taken_at.toISOString(),
    phone_now: e.phone_now?.toISOString(),
    received_at: e.received_at.toISOString(),
    record_time: e.record_time.toISOString(),
    recorded_by: e.recorded_by,
  })
}

export interface KeptEntry {
  record_table: EntryTable
  record_id: string
  equipment_number: string
  account_id: string
  sent_late: boolean
}

/** The entry already kept under a phone's reference, if any. */
export async function entryByRef(db: Db, tenantId: string, ref: string): Promise<KeptEntry | null> {
  const [row] = await reading(db, { tenant_id: tenantId }, () =>
    db.query<KeptEntry>(
      `select r.record_table, r.record_id::text as record_id, r.account_id::text as account_id, r.sent_late, e.equipment_number
       from entry_receipt r
       left join equipment_inspection i on r.record_table = 'equipment_inspection' and i.tenant_id = r.tenant_id and i.id = r.record_id
       left join crane_tag t on r.record_table = 'crane_tag' and t.tenant_id = r.tenant_id and t.id = r.record_id
       left join wind_reading w on r.record_table = 'wind_reading' and w.tenant_id = r.tenant_id and w.id = r.record_id
       join equipment e on e.tenant_id = r.tenant_id and e.id = coalesce(i.equipment_id, t.equipment_id, w.equipment_id)
       where r.tenant_id = $1 and r.ref = $2::uuid`,
      [tenantId, ref],
    ),
  )
  return row ?? null
}

export interface LateEntry {
  record_id: string
  taken_at: string
  phone_now: string
  received_at: string
  record_time: string
  recorded_by: string
  /** How far ahead (+) or behind (−) of the app's clock the phone's was when it sent the entry, in seconds. */
  clock_off_seconds: number
}

/** The entries kept on a phone and sent later, by the record each became. */
export async function lateEntries(db: Db, tenantId: string): Promise<Map<string, LateEntry>> {
  const rows = await reading(db, { tenant_id: tenantId }, () =>
    db.query<LateEntry>(
      `select record_id::text as record_id, to_json(taken_at) #>> '{}' as taken_at, to_json(phone_now) #>> '{}' as phone_now,
              to_json(received_at) #>> '{}' as received_at, to_json(record_time) #>> '{}' as record_time, recorded_by,
              round(extract(epoch from (phone_now - received_at)))::int as clock_off_seconds
       from entry_receipt where tenant_id = $1 and sent_late`,
      [tenantId],
    ),
  )
  return new Map(rows.map((r) => [r.record_id, r]))
}
