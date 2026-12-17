import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import type { Db } from './client.ts'

/**
 * Copies a vertical's severity tiers, statuses and categories from its file
 * into the database, so foreign keys can refuse anything the file does not
 * define. Removing a value that records still use fails, on purpose.
 */
export async function syncVertical(db: Db, vertical: VerticalConfig): Promise<void> {
  const id = vertical.identity.vertical_id
  await db.query(
    'insert into vertical (vertical_id, industry_name) values ($1, $2) on conflict (vertical_id) do update set industry_name = excluded.industry_name, synced_at = now()',
    [id, vertical.identity.industry_name],
  )
  const lists: [table: string, key: string, columns: string[], rows: unknown[][]][] = [
    ['vertical_severity_tier', 'severity_id', ['label', 'rank'], vertical.incidents.severity_tiers.map((s) => [s.id, s.label, s.rank])],
    ['vertical_incident_status', 'status_id', ['label', 'sort_order'], vertical.incidents.incident_statuses.map((s, i) => [s.id, s.label, i + 1])],
    ['vertical_incident_category', 'category_id', ['label'], vertical.incidents.incident_categories.map((c) => [c.id, c.label])],
  ]
  for (const [table, key, columns, rows] of lists) {
    for (const row of rows) {
      await db.query(
        `insert into ${table} (vertical_id, ${key}, ${columns.join(', ')}) values ($1, ${row.map((_, i) => `$${i + 2}`).join(', ')})
         on conflict (vertical_id, ${key}) do update set ${columns.map((n) => `${n} = excluded.${n}`).join(', ')}`,
        [id, ...row],
      )
    }
    await db.query(`delete from ${table} where vertical_id = $1 and not (${key} = any($2::text[]))`, [id, rows.map((r) => r[0])])
  }
}

export async function syncTenant(db: Db, tenant: TenantConfig): Promise<void> {
  await db.query(
    'insert into tenant (tenant_id, vertical_id, display_name) values ($1, $2, $3) on conflict (tenant_id) do update set display_name = excluded.display_name',
    [tenant.tenant_id, tenant.vertical_id, tenant.display_name],
  )
  const [row] = await db.query<{ vertical_id: string }>('select vertical_id from tenant where tenant_id = $1', [tenant.tenant_id])
  if (row!.vertical_id !== tenant.vertical_id) {
    throw new Error(`Tenant "${tenant.tenant_id}" already has records under vertical "${row!.vertical_id}"; its file now says "${tenant.vertical_id}". Records are not moved between verticals.`)
  }
}
