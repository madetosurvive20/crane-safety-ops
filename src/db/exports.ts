import { type AdapterRegistry, type ExportRequest, type ExportResult, type RecordKind, type StoreFacts, exportAvailability, runExport } from '../compliance/adapter.ts'
import type { TenantConfig, VerticalConfig } from '../config/schema.ts'
import type { Terminology } from '../i18n/terminology.ts'
import { type Db, transaction } from './client.ts'
import { loadBriefingAttendance, loadBriefings, loadCertificationFiles, loadDesignations, sealHead, verifySeal } from './held.ts'
import { loadIncidents, loadTrainingRecords, logExport } from './records.ts'
import { loadEquipmentFiles } from './equipment.ts'

/**
 * An export made from the records the platform itself holds: reads what the
 * format reads, for one tenant, runs the export and writes it down.
 *
 * What the store knows about the records, a caller is not asked for and
 * cannot assert: whether they are sealed and the seal holds, whether they are
 * everyone's, and for which account medical results were read. Those are
 * handed to the adapter as facts.
 */

export interface HeldExportRequest {
  format_id: string
  /** Who is asking, as it reads on the export and in the log. */
  exported_by: string
  /** The account of the person asking, where the database decides by it. */
  user_id?: string
  /** The first and last day, for records that are read by day. */
  period?: { from: string; to: string }
  /** Read the certification files of these workers only. Left out, everyone's are read. */
  worker_numbers?: string[]
  /** Read the equipment files of these numbers only. Left out, every piece of equipment's is read. */
  equipment_numbers?: string[]
  /** Read the results of medical examinations. They are read only for an account that keeps medical records. */
  medical_results?: boolean
  /** The format's own options. */
  options?: Record<string, unknown>
}

/** The store could not vouch for the records it was asked to export. Nothing was exported. */
export class StoreRefusal extends Error {}

const KINDS_READ_HERE: RecordKind[] = ['incidents', 'training_records', 'briefings', 'briefing_attendance', 'certification_files', 'designations', 'equipment_files']

export async function exportHeld(
  db: Db,
  scope: { tenant: TenantConfig; vertical: VerticalConfig; terminology: Terminology },
  registry: AdapterRegistry,
  request: HeldExportRequest,
  deps: { now?: () => Date } = {},
): Promise<{ result: ExportResult; export_id: string }> {
  const formatId = request.format_id
  const format = scope.vertical.compliance_export_formats.find((f) => f.id === formatId)
  const adapter = format?.adapter ? registry.get(format.adapter) : undefined
  // A format this tenant may not run is refused by the export itself, in its own words, before anything is read.
  if (!adapter || !exportAvailability(scope, formatId).available) {
    runExport(scope, registry, { formatId }, deps)
    throw new StoreRefusal(`"${formatId}" cannot be exported.`)
  }
  const elsewhere = adapter.reads.filter((k) => !KINDS_READ_HERE.includes(k))
  if (elsewhere.length) throw new StoreRefusal(`"${formatId}" reads ${elsewhere.join(' and ').replaceAll('_', ' ')}, which this command does not hand over. Nothing was exported.`)

  const tenantId = scope.tenant.tenant_id
  const reads = (kind: RecordKind) => adapter.reads.includes(kind)
  const records: ExportRequest = { formatId }
  const facts: StoreFacts = { exported_by: request.exported_by, ...(request.user_id ? { user_id: request.user_id } : {}), whole_roster: false, medical_results: false }

  if (reads('training_records')) records.trainingRecords = await loadTrainingRecords(db, tenantId)
  // Every incident of the tenant: the adapter keeps the year and the establishment the export is for, and says why it left each other one out.
  if (reads('incidents')) records.incidents = await loadIncidents(db, tenantId)
  if (reads('briefings') || reads('briefing_attendance')) {
    if (!request.period) throw new StoreRefusal(`"${formatId}" is exported for a period: give its first and last day. Nothing was exported.`)
    if (reads('briefings')) records.briefings = await loadBriefings(db, tenantId, request.period)
    if (reads('briefing_attendance')) records.briefingAttendance = await loadBriefingAttendance(db, tenantId, request.period)
  }
  // Checked before a word is printed: a print that says the records cannot be changed is not made from records that were.
  const sealed = async (what: string) => {
    const check = await verifySeal(db, { tenant_id: tenantId, user_id: request.user_id })
    if (check.problems.length) {
      throw new StoreRefusal(
        [
          `The ${what} of ${scope.tenant.display_name} do not agree with their seal in ${check.problems.length} place(s). Nothing was exported.`,
          ...check.problems.slice(0, 25).map((p) => `- ${p.table.replaceAll('_', ' ')} ${p.record_id}: ${p.problem}`),
        ].join('\n'),
      )
    }
    const seal = await sealHead(db, tenantId)
    if (seal) facts.seal = seal
  }
  if (reads('certification_files')) {
    if (request.medical_results && !request.user_id) throw new StoreRefusal('The results of medical examinations are read for an account, and the request names none. Nothing was exported.')
    await sealed('certification records')
    facts.whole_roster = !request.worker_numbers
    facts.medical_results = request.medical_results === true
    records.certificationFiles = await loadCertificationFiles(db, tenantId, { worker_numbers: request.worker_numbers, ...(request.medical_results ? { results_for_user_id: request.user_id } : {}) })
  }
  if (reads('equipment_files')) {
    if (!reads('certification_files')) await sealed('equipment records')
    records.equipmentFiles = await loadEquipmentFiles(db, tenantId, { ...(request.equipment_numbers ? { equipment_numbers: request.equipment_numbers } : {}), lifts: true })
  }
  if (reads('designations')) records.designations = await loadDesignations(db, tenantId)


  const options = adapter.fromStore ? adapter.fromStore(facts, request.options ?? {}) : (request.options ?? {})
  const result = runExport(scope, registry, { ...records, options }, deps)
  const export_id = await transaction(db, async () => {
    await db.query("select set_config('app.tenant_id', $1, true)", [tenantId])
    return logExport(db, result, scope.vertical.identity.vertical_id, { requested_by: request.exported_by, options: { ...request, options } })
  })
  return { result, export_id }
}
