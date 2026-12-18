import { z } from 'zod'
import { TIME_ZONE_RULE, isTimeZone } from '../export/dates.ts'

/**
 * The kinds of record a compliance adapter can be handed, beyond incidents
 * and training records. Each is described generically: what a vertical calls
 * these things, and which regulator's form they end up on, is the adapter's
 * business.
 *
 * Every shape is strict. A record with a key that is not listed here, or
 * without one that is required, is refused before any adapter sees it, so a
 * misspelt field cannot quietly print as a blank.
 */

const id = z.string().min(1)
const day = z.iso.date()
const instant = z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'must be a date and time')
const words = z.string().nullable().default(null)
const owner = { tenant_id: id, vertical_id: id }

// ── Shift briefings ──────────────────────────────────────────────────────────

/** One person's sign-in to the briefing of one day. */
export const BriefingAttendance = z.strictObject({
  id,
  ...owner,
  briefing_date: day,
  worker_name: words,
  worker_number: words,
  job: words,
  worksite: words,
  /** Who else was on the job, as written at sign-in. */
  crew: words,
  /** When the sign-in was made, exactly as it is stored. */
  submitted_at: instant,
})
export type BriefingAttendance = z.infer<typeof BriefingAttendance>

/** What one day's briefing covered. */
export const BriefingRecord = z.strictObject({
  id,
  ...owner,
  briefing_date: day,
  /** Whether it was put in front of the people it was for. An unpublished briefing covered nothing. */
  published: z.boolean(),
  intro: words,
  items: z.array(z.strictObject({ kind: id, reference: words, title: words, text: words })),
  approved_by: words,
  approved_at: instant.nullable().default(null),
})
export type BriefingRecord = z.infer<typeof BriefingRecord>

// ── Certification files ──────────────────────────────────────────────────────

const recorded = { recorded_at: instant.nullable().default(null), recorded_by: words }

/**
 * Everything on record about one person's certification under one or more
 * regulatory programs: the decisions, what each relied on, the certificates
 * issued, corrections, and the medical examinations.
 *
 * `examinations` holds medical results. A caller hands them over only where
 * the law lets the reader see them; `examination_summaries` is what everyone
 * else is told.
 */
export const CertificationFile = z.strictObject({
  id,
  ...owner,
  worker: z.strictObject({
    number: id,
    name: id,
    physical_description: words,
    hire_date: day.nullable().default(null),
    /** Only where a certificate must carry it. */
    birth_year: z.number().int().min(1900).max(2100).nullable().default(null),
    /** Still on the roster. */
    active: z.boolean(),
    /** Carries a device issued by the employer, on which an electronic certificate may be shown. */
    employer_issued_device: z.boolean(),
  }),
  decisions: z.array(
    z.strictObject({
      id,
      /** The regulatory program the decision is made under, as the vertical numbers them. */
      program: id,
      service_class: id,
      decision: z.enum(['certified', 'recertified', 'denied', 'suspended', 'reinstated', 'revoked']),
      decision_date: day,
      expires_on: day.nullable().default(null),
      restrictions: words,
      basis: words,
      ineligible_until: day.nullable().default(null),
      /** Ids of the evidence the decision relied on. */
      relied_on: z.array(id).default([]),
      examination_id: words,
      relies_on_other_employer: z.boolean().default(false),
      /** Entered from an earlier paper file, which remains the record for this decision. */
      carried_forward: z.boolean().default(false),
      ...recorded,
    }),
  ),
  evidence: z.array(
    z.strictObject({
      id,
      program: words,
      kind: id,
      event_date: day,
      result: z.enum(['pass', 'fail', 'eligible', 'ineligible', 'noted']),
      score: z.number().nullable().default(null),
      source: words,
      conducted_by: words,
      summary: z.string(),
      entered_late: z.boolean().default(false),
      /** The last day a credential is good for, where it has one (a third-party certification card). */
      valid_until: day.nullable().default(null),
      /** What the credential or evaluation says, field by field, as the vertical's evidence_details name the fields. */
      details: z.record(z.string(), z.string()).default({}),
      ...recorded,
    }),
  ),
  certificates: z.array(
    z.strictObject({
      id,
      certificate_number: id,
      decision_id: id,
      program: id,
      form: z.enum(['paper', 'electronic', 'both']),
      temporary: z.boolean(),
      issued_on: day,
      valid_until: day.nullable().default(null),
      issued_late: z.boolean().default(false),
      service_class: id,
      restrictions: words,
      effective_date: day,
      expires_on: day,
      signed_by: words,
      signer_title: z.string(),
      /** What the certificate said on the day it was issued, kept as issued whatever the file says later. Empty on certificates entered from an earlier system that did not keep it. */
      employer_name: words,
      holder_name: words,
      holder_number: words,
      holder_description: words,
      holder_birth_year: z.number().int().min(1900).max(2100).nullable().default(null),
      statement: words,
      recorded_at: instant.nullable().default(null),
    }),
  ),
  /** Corrections. Each sits beside the record it corrects and leaves that record as it was. */
  amendments: z.array(z.strictObject({ id, target: z.enum(['decision', 'evidence', 'certificate', 'examination']), target_id: id, amendment: z.string(), reason: z.string(), ...recorded })).default([]),
  /** Files kept with a record, each with the hash it was stored under. */
  attachments: z
    .array(
      z.strictObject({
        id,
        target: z.enum(['decision', 'evidence', 'examination']),
        target_id: id,
        file_name: id,
        size_bytes: z.number().int().min(0),
        sha256: z.string().regex(/^[0-9a-f]{64}$/, 'must be a SHA-256 hash in hexadecimal'),
        /** When the file was stored. Files of one record are listed newest first; those with no time, last. */
        recorded_at: instant.nullable().default(null),
        /** The file itself is kept in the records (certification_document), not only noted. */
        kept_in_records: z.boolean().optional(),
      }),
    )
    .default([]),
  examination_summaries: z.array(z.strictObject({ examination_id: id, exam_date: day, standard_met: z.boolean(), restrictions: words })).default([]),
  examinations: z
    .array(z.strictObject({ id, exam_date: day, examiner: id, vision: id, hearing: id, results: z.string(), examiner_opinion: words, restrictions: words, ...recorded }))
    .default([]),
})
export type CertificationFile = z.infer<typeof CertificationFile>

/** A person named by the tenant to do something only a named person may do: sign certificates, keep medical records, authenticate copies. */
export const Designation = z.strictObject({
  id,
  ...owner,
  kind: id,
  /** The account of the person designated, where they have one. */
  user_id: words,
  person_name: id,
  title: words,
  designated_on: day,
  ended_on: day.nullable().default(null),
})
export type Designation = z.infer<typeof Designation>

/** Whether a designation is in force on a day. It no longer is on the day it ends. */
export const inForce = (d: Designation, on: string): boolean => d.designated_on <= on && (!d.ended_on || d.ended_on > on)

// ── Record sets ──────────────────────────────────────────────────────────────

/** The rows of one table for one tenant and period, as read for a records export. */
export const RecordSet = z.strictObject({
  ...owner,
  table: id,
  /** The period the table was read for: its first and last day, and the time zone those days were counted in. */
  from: day,
  to: day,
  time_zone: z.string().refine(isTimeZone, TIME_ZONE_RULE),
  rows: z.array(z.record(z.string(), z.unknown())),
  /** There were more rows than one export carries; these are the first of them. */
  truncated: z.boolean().default(false),
  /** The table has no date of its own and was read whole, not for the period. */
  whole_table: z.boolean().default(false),
  /** The rows are those dated in the period and also those a row of this other table, dated in the period, refers to. */
  also_named_by: id.optional(),
  /** How many of the rows have no date on record. Such a row cannot be placed in time and is in every period's export. */
  undated_rows: z.number().int().min(1).optional(),
  /** Rows the reader was not entitled to, and so were not read: which, and why. Whether there were any is not said. */
  left_out: z.string().min(1).optional(),
  /** Why the table could not be read. When set there are no rows. */
  error: z.string().min(1).optional(),
  /** The files the rows keep, read out of them: each with the row it belongs to, its media type, the hash recorded when it was kept, and its bytes. */
  files: z.array(z.strictObject({ record_id: id, media_type: z.string().min(1), recorded_sha256: z.string().regex(/^[0-9a-f]{64}$/), base64: z.string() })).optional(),
})
export type RecordSet = z.infer<typeof RecordSet>

// ── Equipment ────────────────────────────────────────────────────────────────

/** A deficiency is named by the inspection that found it and the item it was found under. */
const DeficiencyRef = z.strictObject({ inspection_id: id, item: id })
export type DeficiencyRef = z.infer<typeof DeficiencyRef>

/**
 * One piece of equipment and everything on record about it: its inspections,
 * and the work of putting it up and taking it down. Every record is written
 * once; a correction is a later record.
 */
export const EquipmentFile = z.strictObject({
  id,
  ...owner,
  equipment: z.strictObject({
    number: id,
    type: id,
    make: words,
    model: words,
    serial_number: words,
    description: words,
    ...recorded,
  }),
  inspections: z.array(
    z.strictObject({
      id,
      kind: id,
      inspected_on: day,
      inspected_by: id,
      inspector_title: words,
      site: words,
      /** Each item of the kind, answered. */
      items: z.array(
        z.strictObject({
          item: id,
          result: z.enum(['ok', 'deficiency', 'not_applicable']),
          note: words,
          disposition: z.enum(['not_a_hazard', 'monitor', 'hazard']).nullable().default(null),
        }),
      ),
      /** Deficiencies found earlier and being watched, checked again here. */
      monitored: z.array(DeficiencyRef.extend({ note: id, disposition: z.enum(['monitor', 'hazard']) })).default([]),
      /** Deficiencies found earlier that are corrected, as this inspection found. */
      corrects: z.array(DeficiencyRef.extend({ note: id })).default([]),
      load_test: z
        .strictObject({ weights: id, test_load: id, procedure: id, result: z.enum(['pass', 'fail']) })
        .nullable()
        .default(null),
      summary: words,
      attestation: id,
      ...recorded,
    }),
  ),
  assemblies: z.array(
    z.strictObject({
      id,
      work: id,
      site: id,
      started_on: day,
      completed_on: day,
      director_number: id,
      director_name: id,
      procedures: id,
      procedures_reviewed: z.boolean(),
      /** Where the procedures were not reviewed first: when the director used them before on this type and configuration. */
      used_before: words,
      configuration: id,
      crew: z.array(z.strictObject({ name: id, worker_number: words, role: id, briefed: z.boolean() })),
      checks: z.array(z.strictObject({ check: id, result: z.enum(['done', 'not_applicable']), note: words })),
      summary: words,
      attestation: id,
      ...recorded,
    }),
  ),
  /** For a crane set up at each site: each set-up, with each check answered, and its end. */
  setups: z
    .array(
      z.strictObject({
        id,
        site: id,
        set_up_at: instant,
        set_up_by: id,
        support: id,
        mats: words,
        checks: z.array(z.strictObject({ id, met: z.boolean(), note: words })).min(1),
        note: words,
        ended: z.strictObject({ id, ended_at: instant, ended_by: id, note: words, recorded_by: id }).nullable().default(null),
        /** The counterweight and mat size a lift plan is checked against; null for a set-up recorded before they were kept. */
        figures: z
          .strictObject({ counterweight_lb: z.number().int().nonnegative().nullable(), mat_length_ft: z.number().positive().nullable(), mat_width_ft: z.number().positive().nullable() })
          .nullable()
          .default(null),
        ...recorded,
      }),
    )
    .optional(),
  /** Safety devices and operational aids found not working, with the steps to each repair. */
  device_faults: z
    .array(
      z.strictObject({
        id,
        device: id,
        found_at: instant,
        what: id,
        measures: words,
        reported_by: id,
        updates: z.array(z.strictObject({ id, kind: z.enum(['parts_ordered', 'parts_received', 'repaired']), happened_on: day, note: id, by_name: id, by_title: words, ...recorded })),
        ...recorded,
      }),
    )
    .optional(),
  /** Surveys of which safety devices and operational aids the crane has, and when it was made. */
  device_fitments: z
    .array(
      z.strictObject({
        id,
        surveyed_on: day,
        surveyed_by: id,
        made: z.string().regex(/^\d{4}(-\d{2}(-\d{2})?)?$/).nullable(),
        answers: z.array(z.strictObject({ id, yes: z.boolean() })),
        devices: z.array(z.strictObject({ id, fitted: z.boolean() })),
        note: words,
        ...recorded,
      }),
    )
    .optional(),
  /** Tags put on to keep it out of service, each with its removal once taken off. */
  tags: z
    .array(
      z.strictObject({
        id,
        tagged_at: instant,
        reason: id,
        tag_location: words,
        tagged_by: id,
        cleared: z.strictObject({ id, cleared_at: instant, what_was_done: id, cleared_by: id, cleared_by_title: words, recorded_by: id }).nullable().default(null),
        ...recorded,
      }),
    )
    .optional(),
  /** Its wind limits, each with where it comes from, newest in force; and the readings taken at it. */
  wind_limits: z.array(z.strictObject({ id, max_mph: z.number().positive(), source: id, ...recorded })).optional(),
  wind_readings: z
    .array(
      z.strictObject({
        id,
        read_at: instant,
        speed_mph: z.number().nonnegative(),
        gust_mph: z.number().nonnegative().nullable(),
        source: z.enum(['crane_anemometer', 'handheld', 'forecast']),
        note: words,
        ...recorded,
      }),
    )
    .optional(),
  /** The photos kept with its inspections and tags: what is on record of each, not the photo itself. */
  photos: z
    .array(
      z.strictObject({
        id,
        inspection_id: words,
        tag_id: words,
        position: z.number().int().nonnegative(),
        content_type: id,
        byte_size: z.number().int().nonnegative(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        caption: words,
        ...recorded,
      }),
    )
    .optional(),
  /** Corrective actions raised on it, each with every update and the photos kept with them. */
  actions: z
    .array(
      z.strictObject({
        id,
        raised_on: day,
        raised_by: id,
        raised_at: instant,
        source_kind: z.enum(['deficiency', 'tag', 'briefing', 'lift_plan', 'observation']),
        source_id: words,
        source_note: words,
        finding: id,
        action: words,
        owner: words,
        due_on: day.nullable().default(null),
        recorded_by: id,
        updates: z.array(
          z.strictObject({
            id,
            kind: z.enum(['assigned', 'progress', 'due_changed', 'done', 'verified', 'not_verified', 'cancelled']),
            note: words,
            owner: words,
            due_on: day.nullable().default(null),
            action: words,
            by_name: id,
            by_title: words,
            at: instant,
            recorded_by: id,
          }),
        ),
        photos: z.array(
          z.strictObject({
            id,
            update_id: words,
            position: z.number().int().nonnegative(),
            content_type: id,
            byte_size: z.number().int().nonnegative(),
            sha256: z.string().regex(/^[0-9a-f]{64}$/),
            caption: words,
            recorded_at: instant,
            recorded_by: id,
          }),
        ),
      }),
    )
    .optional(),
  /** Its load charts as entered, each with its rows and the second person's check against the manufacturer's chart. */
  load_charts: z
    .array(
      z.strictObject({
        id,
        title: id,
        source: id,
        entered_how: z.enum(['by_hand', 'read_by_ai']),
        entered_by: id,
        entered_at: instant,
        rows: z.array(z.strictObject({ boom_ft: z.number().positive(), radius_ft: z.number().positive(), capacity_lb: z.number().positive() })),
        check: z.strictObject({ id, result: z.enum(['matches', 'does_not_match']), note: words, checked_by: id, checked_by_title: words, checked_at: instant, recorded_by: id }).nullable(),
        ...recorded,
      }),
    )
    .optional(),
  /** The lifts planned on it, each as entered with its working, and its approval where it has one. */
  lift_plans: z
    .array(
      z.strictObject({
        id,
        chart_id: id,
        lift_date: day,
        site: id,
        description: id,
        level: z.enum(['standard', 'critical']),
        share: z.number().positive().max(1),
        inputs: z.record(z.string(), z.unknown()),
        results: z.record(z.string(), z.unknown()),
        planned_by: id,
        planned_at: instant,
        attestation: id,
        approval: z.strictObject({ id, approved_by: id, approved_by_title: words, note: words, approved_at: instant, recorded_by: id }).nullable(),
        ...recorded,
      }),
    )
    .optional(),
  /** The briefings held at it before lifting, each with who signed in and who was refused. */
  lift_briefings: z
    .array(
      z.strictObject({
        id,
        briefing_date: day,
        led_by: id,
        led_by_title: words,
        topics: z.record(z.string(), z.enum(['covered', 'not_applicable'])),
        plan_ids: z.array(id),
        note: words,
        attestation: id,
        held_at: instant,
        sign_ins: z.array(
          z.strictObject({ id, person_name: id, worker_number: words, employer: words, role: id, signed_how: z.enum(['own_account', 'by_leader']), signed_at: instant, recorded_by: id }),
        ),
        refusals: z.array(z.strictObject({ id, person_name: id, worker_number: words, role: id, reasons: z.array(z.string()), refused_at: instant, recorded_by: id })),
        ...recorded,
      }),
    )
    .optional(),
})
export type EquipmentFile = z.infer<typeof EquipmentFile>

export const RECORD_SHAPES = {
  briefings: BriefingRecord,
  briefing_attendance: BriefingAttendance,
  certification_files: CertificationFile,
  designations: Designation,
  record_sets: RecordSet,
  equipment_files: EquipmentFile,
} as const
