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
  order: string
}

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
  medical_examination: { from: 'medical_examination t', tenant: 't.tenant_id', date: { column: 't.exam_date', type: 'date' }, order: 't.exam_date, t.id' },
  medical_examination_result: { ...child('medical_examination_result', 'medical_examination', 'id', 'exam_date', 'date', 't.id'), order: 'r.exam_date, t.id', restricted: 'medical_records' },
  // A draft has no time of completion and is not a record: a period never finds one.
  // The equipment itself is what its inspections and assembly work are read against: exported whole.
  equipment: { from: 'equipment t', tenant: 't.tenant_id', order: 't.equipment_number, t.id' },
  equipment_inspection: { from: 'equipment_inspection t', tenant: 't.tenant_id', date: { column: 't.inspected_on', type: 'date' }, order: 't.inspected_on, t.recorded_at, t.id' },
  equipment_assembly: { from: 'equipment_assembly t', tenant: 't.tenant_id', date: { column: 't.started_on', type: 'date' }, order: 't.started_on, t.recorded_at, t.id' },
  // The whole chain, since a link can only be checked against the one before it.
  record_seal: { from: 'record_seal t', tenant: 't.tenant_id', order: 't.seq' },
}

/** One export carries at most this many rows of a table. A table cut here is marked, never passed off as complete. */
export const EXPORT_ROW_CAP = 20_000
