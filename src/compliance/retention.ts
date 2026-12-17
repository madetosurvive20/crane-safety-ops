import type { TenantConfig, VerticalConfig } from '../config/schema.ts'

export type RetentionFamily = VerticalConfig['record_retention'][number]

/**
 * A family of the retention schedule as it stands for one customer.
 *
 * The schedule is the vertical's. Where a family's period is the customer's
 * own procedure, with a regulation's floor beneath it, a customer whose
 * procedure sets another period says so in its own file and that is what is
 * printed for it. The regulation's floor is never the customer's to restate:
 * it is read from the vertical's file for everyone.
 */
export function retentionFamily(vertical: VerticalConfig, tenant: Pick<TenantConfig, 'record_retention_overrides'> | undefined, familyId: string): RetentionFamily | undefined {
  const family = vertical.record_retention.find((f) => f.family === familyId)
  const own = tenant?.record_retention_overrides?.[familyId]
  return family && own ? { ...family, ...own } : family
}

/** Why a customer's file may not restate a family's period, or nothing when it may. */
export function overrideProblem(vertical: VerticalConfig, familyId: string): string | null {
  const family = vertical.record_retention.find((f) => f.family === familyId)
  if (!family) return `"${familyId}" is not a family on the retention schedule of vertical "${vertical.identity.vertical_id}"`
  if (!family.regulatory_floor) return `the period for "${familyId}" on the schedule is the one its authority sets (${family.authority}), not a procedure of the customer's own, so a customer's file cannot restate it`
  return null
}
