import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import { type RecordLine, type SuggestionContext, recordLines, renewalsWithin } from '../ai/tasks.ts'
import { type RiskBoard, riskBoard } from '../equipment/risk.ts'
import { loadActions } from './actions.ts'
import { loadAssignments, loadBoard } from './assignments.ts'
import type { Db } from './client.ts'
import { loadFieldRecords } from './field.ts'
import { loadCertificationFiles, loadDesignations } from './held.ts'

type Scope = { tenant: TenantConfig; vertical: VerticalConfig }

/** Everything the AI tasks look at for one company on one day, read once. */
export interface AiContext extends SuggestionContext {
  risk: RiskBoard
  lines: RecordLine[]
}

export async function loadAiContext(db: Db, scope: Scope, day: string): Promise<AiContext> {
  const tenantId = scope.tenant.tenant_id
  const cfg = scope.vertical.equipment_records!
  const board = await loadBoard(db, scope, day)
  const actions = cfg.corrective_actions ? await loadActions(db, scope) : []
  const tz = scope.tenant.time_zone ?? 'UTC'
  const people = await loadCertificationFiles(db, tenantId)
  const risk = riskBoard(cfg, board, actions, tz)
  return {
    vertical: scope.vertical,
    day,
    board,
    people,
    assignments: await loadAssignments(db, tenantId, { from: day, to: day }),
    designations: await loadDesignations(db, tenantId),
    field: await loadFieldRecords(db, scope, { readings_from: day }),
    actions,
    risk,
    lines: recordLines(board, risk, actions, tz, renewalsWithin(scope.vertical, people, day, 120)),
  }
}
