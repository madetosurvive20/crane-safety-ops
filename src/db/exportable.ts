/**
 * The tables a records export may read, and how each is read.
 *
 * A vertical's retention schedule names tables from this list and nothing
 * else: a table that is not here cannot be exported, whatever a configuration
 * file says. Every table is read for one tenant only.
 *
 * `date` is the column that places a row in time. A row that belongs to a
 * parent record (a module covered by an exam, a statement about an incident)
 * is placed by its parent's date, so a record and everything attached to it
 * come out together. A table with no `date` is reference data the other
 * files cannot be read without; it is exported whole, and the manifest says so.
 *
 * `named_by` is for a table whose rows are read with another's: a person is
 * exported for a period when the person was added in it, and also when a
 * record of the period names that person, however long ago the person was
 * added. Without it a file of the period's records would name people the
 * export does not carry. The manifest says which table did the naming.
 *
 * A date marked `nullable` may be missing from a row that was brought in from
 * an earlier system. Such a row cannot be placed in time, so it is exported
 * with every period, and the manifest says how many there were.
 *
 * `restricted` is for a table that is read only for an account the tenant
 * has designated for it. For any other account the table comes back unread,
 * with the reason, and never as an empty file.
 *
 * `restricted_rows` is for a table some of whose rows are under that rule.
 * For any other account those rows are left out, and the file says so.
 *
 * `file` is for a table that keeps a file in each row (a photo, a paper
 * behind a designation). The file is not written into the CSV: it is exported
 * as a file of its own, the CSV row names it, and the manifest carries its
 * hash, checked against the hash recorded when the file was kept.
 */
export interface ExportableTable {
  /** The FROM clause. The exported table is always aliased t. */
  from: string
  /** The column holding the tenant a row belongs to. */
  tenant: string
  date?: { column: string; type: 'date' | 'instant'; nullable?: true }
  restricted?: 'medical_records'
  restricted_rows?: { rule: 'medical_records'; open: string; left_out: string }
  /** Rows are also exported when a row of this table, dated in the period, refers to them through `key`. */
  named_by?: { table: string; key: string; date: { column: string; type: 'date' | 'instant' } }
  /** The column holding a file, the column holding its media type, and the column holding the hash recorded when it was kept. */
  file?: { column: string; media_type: string; sha256: string }
  order: string
}

const FILE = { column: 'content', media_type: 'content_type', sha256: 'sha256' } as const

const child = (table: string, parent: string, key: string, date: string, type: 'date' | 'instant', order: string): ExportableTable => ({
  from: `${table} t join ${parent} r on r.id = t.${key}`,
  tenant: 'r.tenant_id',
  date: { column: `r.${date}`, type },
  order: `r.${date}, t.${key}, ${order}`,
})

export const EXPORTABLE_TABLES: Readonly<Record<string, ExportableTable>> = {
  worker: {
    from: 'worker t',
    tenant: 't.tenant_id',
    date: { column: 't.created_at', type: 'instant' },
    named_by: { table: 'completion_record', key: 'worker_id', date: { column: 'completed_on', type: 'date' } },
    order: 't.created_at, t.id',
  },
  training_module: { from: 'training_module t', tenant: 't.tenant_id', order: 't.created_at, t.id' },
  completion_record: { from: 'completion_record t', tenant: 't.tenant_id', date: { column: 't.completed_on', type: 'date' }, order: 't.completed_on, t.id' },
  completion_record_module: child('completion_record_module', 'completion_record', 'completion_id', 'completed_on', 'date', 't.element_index'),
  audit_event: { from: 'audit_event t', tenant: 't.tenant_id', date: { column: 't.occurred_at', type: 'instant' }, order: 't.occurred_at, t.id' },
  incident_record: { from: 'incident_record t', tenant: 't.tenant_id', date: { column: 't.reported_at', type: 'instant' }, order: 't.reported_at, t.id' },
  incident_classification: child('incident_classification', 'incident_record', 'incident_id', 'reported_at', 'instant', 't.classified_at, t.id'),
  incident_link: child('incident_link', 'incident_record', 'incident_id', 'reported_at', 'instant', 't.id'),
  incident_statement: child('incident_statement', 'incident_record', 'incident_id', 'reported_at', 'instant', 't.taken_at, t.id'),
  incident_evidence: child('incident_evidence', 'incident_record', 'incident_id', 'reported_at', 'instant', 't.collected_at, t.id'),
  corrective_action: child('corrective_action', 'incident_record', 'incident_id', 'reported_at', 'instant', 't.created_at, t.id'),
  briefing: { from: 'briefing t', tenant: 't.tenant_id', date: { column: 't.briefing_date', type: 'date' }, order: 't.briefing_date, t.id' },
  briefing_attendance: { from: 'briefing_attendance t', tenant: 't.tenant_id', date: { column: 't.briefing_date', type: 'date' }, order: 't.briefing_date, t.submitted_at, t.id' },
  designation: { from: 'designation t', tenant: 't.tenant_id', order: 't.designated_on, t.id' },
  // The ends go with the designations, whole: who was designated when is read from both.
  designation_end: { from: 'designation_end t', tenant: 't.tenant_id', order: 't.ended_on, t.id' },
  certification_holder: { from: 'certification_holder t', tenant: 't.tenant_id', order: 't.worker_id' },
  certification_evidence: { from: 'certification_evidence t', tenant: 't.tenant_id', date: { column: 't.event_date', type: 'date' }, order: 't.event_date, t.id' },
  certification_evidence_detail: child('certification_evidence_detail', 'certification_evidence', 'id', 'event_date', 'date', 't.id'),
  certification_decision: { from: 'certification_decision t', tenant: 't.tenant_id', date: { column: 't.decision_date', type: 'date' }, order: 't.decision_date, t.id' },
  certificate: { from: 'certificate t', tenant: 't.tenant_id', date: { column: 't.issued_on', type: 'date' }, order: 't.issued_on, t.id' },
  certification_amendment: {
    from: 'certification_amendment t',
    tenant: 't.tenant_id',
    date: { column: 't.recorded_at', type: 'instant', nullable: true },
    restricted_rows: { rule: 'medical_records', open: "t.target <> 'examination'", left_out: 'Corrections to medical examinations' },
    order: 't.recorded_at, t.id',
  },
  certification_attachment: {
    from: 'certification_attachment t',
    tenant: 't.tenant_id',
    date: { column: 't.recorded_at', type: 'instant', nullable: true },
    restricted_rows: { rule: 'medical_records', open: "t.target <> 'examination'", left_out: 'Files kept with medical examinations' },
    order: 't.recorded_at, t.id',
  },
  certification_document: {
    from: 'certification_document t',
    tenant: 't.tenant_id',
    date: { column: 't.recorded_at', type: 'instant' },
    restricted_rows: { rule: 'medical_records', open: "t.target <> 'examination'", left_out: 'Documents kept with medical examinations' },
    order: 't.recorded_at, t.id',
    file: FILE,
  },
  medical_examination: { from: 'medical_examination t', tenant: 't.tenant_id', date: { column: 't.exam_date', type: 'date' }, order: 't.exam_date, t.id' },
  medical_examination_result: { ...child('medical_examination_result', 'medical_examination', 'id', 'exam_date', 'date', 't.id'), order: 'r.exam_date, t.id', restricted: 'medical_records' },
  // A draft has no time of completion and is not a record: a period never finds one.
  // The equipment itself is what its inspections and assembly work are read against: exported whole.
  equipment: { from: 'equipment t', tenant: 't.tenant_id', order: 't.equipment_number, t.id' },
  equipment_inspection: { from: 'equipment_inspection t', tenant: 't.tenant_id', date: { column: 't.inspected_on', type: 'date' }, order: 't.inspected_on, t.recorded_at, t.id' },
  equipment_assembly: { from: 'equipment_assembly t', tenant: 't.tenant_id', date: { column: 't.started_on', type: 'date' }, order: 't.started_on, t.recorded_at, t.id' },
  // The papers behind a designation go with the designations, whole, each as a file of its own.
  designation_evidence: { from: 'designation_evidence t', tenant: 't.tenant_id', order: 't.designation_id, t.position', file: FILE },
  crane_assignment: { from: 'crane_assignment t', tenant: 't.tenant_id', date: { column: 't.work_date', type: 'date' }, order: 't.work_date, t.recorded_at, t.id' },
  crane_assignment_cancellation: child('crane_assignment_cancellation', 'crane_assignment', 'assignment_id', 'work_date', 'date', 't.recorded_at, t.id'),
  crane_tag: { from: 'crane_tag t', tenant: 't.tenant_id', date: { column: 't.tagged_at', type: 'instant' }, order: 't.tagged_at, t.id' },
  crane_tag_clearance: child('crane_tag_clearance', 'crane_tag', 'tag_id', 'tagged_at', 'instant', 't.cleared_at, t.id'),
  // A wind limit stands until another is set: exported whole, like the equipment it is set for.
  crane_wind_limit: { from: 'crane_wind_limit t', tenant: 't.tenant_id', order: 't.recorded_at, t.id' },
  wind_reading: { from: 'wind_reading t', tenant: 't.tenant_id', date: { column: 't.read_at', type: 'instant' }, order: 't.read_at, t.id' },
  entry_receipt: { from: 'entry_receipt t', tenant: 't.tenant_id', date: { column: 't.record_time', type: 'instant' }, order: 't.record_time, t.id' },
  record_photo: { from: 'record_photo t', tenant: 't.tenant_id', date: { column: 't.recorded_at', type: 'instant' }, order: 't.recorded_at, t.position, t.id', file: FILE },
  crane_setup: { from: 'crane_setup t', tenant: 't.tenant_id', date: { column: 't.set_up_at', type: 'instant' }, order: 't.set_up_at, t.id' },
  crane_setup_end: child('crane_setup_end', 'crane_setup', 'setup_id', 'set_up_at', 'instant', 't.ended_at, t.id'),
  crane_setup_figures: child('crane_setup_figures', 'crane_setup', 'setup_id', 'set_up_at', 'instant', 't.recorded_at, t.id'),
  device_fault: { from: 'device_fault t', tenant: 't.tenant_id', date: { column: 't.found_at', type: 'instant' }, order: 't.found_at, t.id' },
  device_fault_update: child('device_fault_update', 'device_fault', 'fault_id', 'found_at', 'instant', 't.happened_on, t.recorded_at, t.id'),
  // A survey stands until the next: every survey is exported, whole, so the one in force on any day can be read.
  device_fitment: { from: 'device_fitment t', tenant: 't.tenant_id', order: 't.surveyed_on, t.recorded_at, t.id' },
  // A load chart is what a lift plan is read against: the charts, their rows and their checks are exported whole.
  load_chart: { from: 'load_chart t', tenant: 't.tenant_id', order: 't.entered_at, t.id' },
  load_chart_row: { from: 'load_chart_row t', tenant: 't.tenant_id', order: 't.chart_id, t.boom_ft, t.radius_ft' },
  load_chart_check: { from: 'load_chart_check t', tenant: 't.tenant_id', order: 't.checked_at, t.id' },
  lift_plan: { from: 'lift_plan t', tenant: 't.tenant_id', date: { column: 't.lift_date', type: 'date' }, order: 't.lift_date, t.planned_at, t.id' },
  lift_plan_approval: child('lift_plan_approval', 'lift_plan', 'plan_id', 'lift_date', 'date', 't.approved_at, t.id'),
  lift_briefing: { from: 'lift_briefing t', tenant: 't.tenant_id', date: { column: 't.briefing_date', type: 'date' }, order: 't.briefing_date, t.held_at, t.id' },
  lift_briefing_sign_in: child('lift_briefing_sign_in', 'lift_briefing', 'briefing_id', 'briefing_date', 'date', 't.signed_at, t.id'),
  lift_briefing_refusal: child('lift_briefing_refusal', 'lift_briefing', 'briefing_id', 'briefing_date', 'date', 't.refused_at, t.id'),
  action_item: { from: 'action_item t', tenant: 't.tenant_id', date: { column: 't.raised_at', type: 'instant' }, order: 't.raised_at, t.id' },
  action_update: child('action_update', 'action_item', 'action_id', 'raised_at', 'instant', 't.recorded_at, t.id'),
  action_photo: { ...child('action_photo', 'action_item', 'action_id', 'raised_at', 'instant', 't.recorded_at, t.position, t.id'), file: FILE },
  ai_output: { from: 'ai_output t', tenant: 't.tenant_id', date: { column: 't.requested_at', type: 'instant' }, order: 't.requested_at, t.id' },
  ai_image: { ...child('ai_image', 'ai_output', 'ai_output_id', 'requested_at', 'instant', 't.position'), file: FILE },
  ai_decision: child('ai_decision', 'ai_output', 'ai_output_id', 'requested_at', 'instant', 't.decided_at, t.id'),
  // An address stands until another replaces it: exported whole, so the one in force when a message went can be read.
  contact_detail: { from: 'contact_detail t', tenant: 't.tenant_id', order: 't.recorded_at, t.id' },
  reminder_message: { from: 'reminder_message t', tenant: 't.tenant_id', date: { column: 't.created_at', type: 'instant' }, order: 't.created_at, t.id' },
  reminder_attempt: child('reminder_attempt', 'reminder_message', 'message_id', 'created_at', 'instant', 't.attempted_at, t.id'),
  // The whole chain, since a link can only be checked against the one before it.
  record_seal: { from: 'record_seal t', tenant: 't.tenant_id', order: 't.seq' },
}

/** One export carries at most this many rows of a table. A table cut here is marked, never passed off as complete. */
export const EXPORT_ROW_CAP = 20_000
