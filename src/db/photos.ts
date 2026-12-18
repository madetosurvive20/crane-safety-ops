import { createHash } from 'node:crypto'
import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { type PhotoDraft, photoType } from '../equipment/field.ts'
import type { Db } from './client.ts'
import { insert } from './held.ts'

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }

/** Writes photos beside a record, inside the transaction that writes the record. Checked first by `photoProblems`. */
export async function insertPhotos(db: Db, scope: Scope, equipmentId: string, to: { inspection_id: string } | { tag_id: string }, photos: PhotoDraft[], recordedBy: string): Promise<string[]> {
  const ids: string[] = []
  for (const [i, p] of photos.entries()) {
    ids.push(
      await insert(db, 'record_photo', {
        tenant_id: scope.tenant.tenant_id,
        vertical_id: scope.vertical.identity.vertical_id,
        equipment_id: equipmentId,
        ...to,
        position: i + 1,
        content_type: photoType(p.bytes)!,
        byte_size: p.bytes.length,
        sha256: createHash('sha256').update(p.bytes).digest('hex'),
        content: Buffer.from(p.bytes),
        caption: p.caption?.trim() || undefined,
        recorded_by: recordedBy,
      }),
    )
  }
  return ids
}

/** Writes photos beside a corrective action, or one of its updates, inside the transaction that writes it. Checked first by `photoProblems`. */
export async function insertActionPhotos(db: Db, scope: Scope, actionId: string, updateId: string | null, photos: PhotoDraft[], recordedBy: string): Promise<string[]> {
  const ids: string[] = []
  for (const [i, p] of photos.entries()) {
    ids.push(
      await insert(db, 'action_photo', {
        tenant_id: scope.tenant.tenant_id,
        vertical_id: scope.vertical.identity.vertical_id,
        action_id: actionId,
        update_id: updateId ?? undefined,
        position: i + 1,
        content_type: photoType(p.bytes)!,
        byte_size: p.bytes.length,
        sha256: createHash('sha256').update(p.bytes).digest('hex'),
        content: Buffer.from(p.bytes),
        caption: p.caption?.trim() || undefined,
        recorded_by: recordedBy,
      }),
    )
  }
  return ids
}
