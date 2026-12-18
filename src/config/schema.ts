import { z } from 'zod'
import { EXPORTABLE_TABLES } from '../db/exportable.ts'
import { TIME_ZONE_RULE, isTimeZone } from '../export/dates.ts'
import { citationInSources, findCitations, findTerms } from './textchecks.ts'

/**
 * The shape of one vertical configuration file (verticals/<vertical_id>.json).
 *
 * Every object is strict: a key the schema does not know is an error, so a
 * misspelt field fails at startup instead of being silently ignored.
 */

export const SCHEMA_VERSION = 1

/** Generic concepts every vertical must name, in its default locale. */
export const REQUIRED_CONCEPTS = [
  'tenant',
  'worker',
  'supervisor',
  'worksite',
  'rulebook',
  'incident',
  'equipment',
  'shift_briefing',
  'certification',
] as const
export type RequiredConcept = (typeof REQUIRED_CONCEPTS)[number]

const id = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/, 'must be lowercase letters, digits and underscores, starting with a letter')
const text = z.string().trim().min(1, 'must not be empty')
const localeCode = z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/, 'must look like "en" or "es-MX"')
const labelKey = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/, 'must look like "nav.incidents"')

export const TermForms = z.strictObject({
  singular: text,
  plural: text,
  /**
   * In English, only where the first letter gives the wrong one, e.g. "an" for "hour". In a language whose article
   * follows the word's gender it is given for every term, e.g. "un" or "una" in Spanish.
   */
  indefinite_article: z.enum(['a', 'an', 'un', 'una']).optional(),
})
export type TermForms = z.infer<typeof TermForms>

const LocaleTerms = z.strictObject({
  /** The generic concepts. Complete in the default locale; other locales may omit and fall back. */
  concepts: z.record(id, TermForms),
  /** Terms only this vertical has (construction: competent_person, subcontractor). */
  extensions: z.record(id, TermForms).default({}),
  /** Label templates this vertical adds or overrides, by label key. */
  labels: z.record(labelKey, text).default({}),
})

const Terminology = z.strictObject({
  default_locale: localeCode,
  locales: z.record(localeCode, LocaleTerms),
})

const Identity = z.strictObject({
  vertical_id: id,
  industry_name: text,
  regulatory_framework: text,
  primary_regulator: text,
  additional_regulators: z.array(text).default([]),
  /**
   * The framework in a form a program can check a citation against. A
   * regulation cited in generated content must fall inside one of these.
   */
  regulatory_sources: z
    .array(
      z.strictObject({
        id,
        authority: z.string().regex(/^\d{1,2} CFR$/, 'must look like "12 CFR" (the only citation style supported so far)'),
        title: text,
        parts: z.array(z.strictObject({ from: z.number().int().min(1), to: z.number().int().min(1) })).min(1),
      }),
    )
    .min(1, 'at least one regulatory source is required so citations can be checked'),
})

const PromptContext = z.strictObject({
  industry_context_summary: z.string().trim().min(40, 'must be a real summary (40+ characters)'),
  tone_profile: z.strictObject({
    summary: text,
    do: z.array(text).min(1),
    avoid: z.array(text).default([]),
  }),
  reading_level_target: z.strictObject({
    scale: z.literal('us_grade'),
    grade: z.number().int().min(3).max(16),
  }),
  approved_glossary: z.array(z.strictObject({ term: text, definition: text })),
  forbidden_terms: z.array(z.strictObject({ term: text, reason: text, use_instead: text.optional() })),
  example_scenarios: z
    .array(z.strictObject({ id, title: text, situation: text, expected_handling: text }))
    .min(1, 'at least one example scenario is required'),
  /**
   * This vertical's own guidance and examples for a shared prompt template,
   * by template id. The shared templates carry no industry wording; anything
   * industry-specific they need is written here.
   */
  task_examples: z.record(id, z.array(text).min(1)).default({}),
  /**
   * Words that mark content as belonging to this industry. They must never
   * turn up in another vertical's content; the leakage tests check for them.
   * Leave out words other industries use in their own sense.
   */
  distinctive_terms: z.array(text).default([]),
  /** Prompts only this vertical has. Rendered with the same placeholders as the shared ones. */
  vertical_prompts: z
    .array(
      z.strictObject({
        id,
        title: text,
        purpose: text,
        /** The task instructions. The platform puts the vertical's context before them. */
        task: text,
        /** The request. The platform puts the source document before it. */
        user: text,
        inputs: z.array(id).default([]),
        output: z.enum(['content', 'answer']).default('content'),
      }),
    )
    .default([]),
})

const Role = z.strictObject({
  id,
  /** Label key for the role's name; must resolve in the default locale. */
  label_key: labelKey,
  /** May approve generated content. At least one role in the vertical must be. */
  is_administrator: z.boolean().default(false),
})

const Category = z.strictObject({ id, label: text, description: text.optional() })

const SeverityTier = z.strictObject({
  id,
  label: text,
  /** Higher is worse. Unique within the vertical. */
  rank: z.number().int().min(1),
  color: z.enum(['gray', 'blue', 'green', 'amber', 'red']),
  description: text.optional(),
})

const IntakeField = z.strictObject({
  id,
  label: text,
  type: z.enum(['text', 'textarea', 'select', 'datetime', 'date', 'time', 'number', 'boolean', 'reference']),
  required: z.boolean(),
  /** For a select: which list in this file supplies the options. */
  options_from: z.enum(['incident_categories', 'severity_tiers', 'incident_statuses']).optional(),
  /** For a select whose choices belong to this field alone. */
  options: z.array(z.strictObject({ id, label: text })).min(2).optional(),
  /** For a reference: the terminology key of the thing referred to. */
  references_term: id.optional(),
})

const NotificationRule = z.strictObject({
  id,
  description: text.optional(),
  when: z.strictObject({
    /** Severity tier ids that trigger the rule. */
    severities: z.array(id).min(1),
    /** Category ids; omitted means every category. */
    categories: z.array(id).optional(),
    /** Only when the record carries this flag (construction: fatality). */
    flag: id.optional(),
  }),
  notify_roles: z.array(id).min(1),
  channels: z.array(z.enum(['in_app', 'email', 'push', 'sms'])).min(1),
  /** What the law or the customer requires to be done, by when, once this rule applies. */
  deadlines: z
    .array(
      z.strictObject({
        id,
        action: text,
        /** Who the report or record goes to, e.g. the regulator. */
        to: text,
        deadline_hours: z.number().positive(),
        /** When the clock starts, in words. */
        clock_starts: text,
        regulation_ref: text,
      }),
    )
    .default([]),
})

const Incidents = z.strictObject({
  /** May be empty: a vertical whose incidents carry no category today. */
  incident_categories: z.array(Category),
  incident_statuses: z.array(Category.pick({ id: true, label: true })).min(1),
  severity_tiers: z.array(SeverityTier).min(2, 'at least two severity tiers are required'),
  default_severity: id,
  required_intake_fields: z.array(IntakeField).min(1),
  notification_rules: z.array(NotificationRule),
  /** Reports of something that has not happened yet; kept apart from incidents. */
  safety_concern_categories: z.array(Category).default([]),
})

const ExportFormat = z.strictObject({
  id,
  title: text,
  description: text,
  file_types: z.array(z.enum(['csv', 'pdf', 'json', 'xml', 'edi', 'xlsx'])).min(1),
  regulation_refs: z.array(text),
  integrity_manifest: z.boolean(),
  retention_years: z.number().positive().optional(),
  /** The compliance adapter that produces this export. Without one the format is declared but not yet built. */
  adapter: id.optional(),
  /** When set, only tenants with this feature enabled may run the export. */
  feature_flag: id.optional(),
})

/**
 * One line of the vertical's retention schedule: a family of records, the
 * authority for keeping it, and for how long. The words are the vertical's
 * own and are handed to an inspector as written, so they are not run through
 * the checks made on generated content: a schedule may properly cite a law
 * outside the vertical's own framework.
 */
const RetentionFamily = z.strictObject({
  family: id,
  title: text,
  /** The platform's tables that hold this family. Empty while the platform does not hold these records. */
  tables: z.array(id),
  authority: text,
  minimum: text,
  /**
   * Where the authority above is the customer's own procedure and a regulation sets a floor beneath it: that
   * regulation and its own minimum, in words. A print that states how long a record is kept states both.
   */
  regulatory_floor: z.strictObject({ authority: text, minimum: text }).optional(),
  /** How long the customer keeps them, in words, e.g. "6 years". */
  keep_for: text.optional(),
  /**
   * What belongs to this family that the platform does not hold, in words. An export of the family says so, so
   * that nobody takes it for the whole of the family.
   */
  not_held: text.optional(),
  note: text.optional(),
})

/**
 * A certification program the customer runs: who it certifies to do what,
 * under which authority, what a certificate of it says, and how its wallet
 * card reads. The words are the customer's own and are printed as written,
 * like the retention schedule, so they are not run through the checks made on
 * generated content. Any line of work describes its own programs here; the
 * platform's certification records, standing and card read them from here.
 */
const CertificationProgram = z.strictObject({
  /** As the certification records name the program, e.g. a part of a regulation ("240"). */
  id: z.string().regex(/^[a-z0-9][a-z0-9_]*$/, 'must be lowercase letters, digits and underscores'),
  title: text,
  authority: text,
  /** What a certification of this program is for: each class, kind or type the records name. */
  service_classes: z
    .array(
      z.strictObject({
        id,
        title: text,
        /** How the class reads inside the statement, where that differs from the title. */
        statement_name: text.optional(),
      }),
    )
    .min(1),
  /**
   * How the classes stand. "newest": the person holds one class at a time, and the newest certification,
   * whatever its class, is the one in force (a certificate that names one class). "each": each
   * class stands on its own, with its own certification, expiry, suspension and certificate (a crane operator
   * certified on two types of crane holds both). A stop from service and retraining owed apply to the whole
   * program either way.
   */
  class_standing: z.enum(['newest', 'each']).default('newest'),
  /**
   * What a certificate says of the determination when it is issued. {employer} is the customer's name and
   * {service_class} the class's statement name. Kept on the certificate as issued, whatever the file says later.
   */
  statement: text,
  /** Kinds of designation whose holder, in force on the day of issue, may sign a certificate of this program. */
  signers: z.array(id).min(1),
  /** A temporary or replacement certificate: how long it lasts at most, and whether it carries the year of birth. */
  temporary: z.strictObject({ max_days: z.number().int().positive(), requires_birth_year: z.boolean(), authority: text }).optional(),
  card: z.strictObject({
    title: text,
    temporary_title: text.optional(),
    /** Before the holder's number, e.g. "EMPLOYEE". */
    number_label: text,
    /** When the card prints the year of birth. */
    birth_year: z.enum(['always', 'temporary', 'never']),
    /** Over the last day of the certification, e.g. "EXPIRES". */
    expires_label: text,
    /** Up to two dates of the newest evidence of a kind, as of the day the card is printed. */
    dates: z
      .array(
        z.strictObject({
          label: text,
          evidence_kind: id,
          /** Counted whichever program the evidence was entered under. */
          any_program: z.boolean().default(false),
          /** Only evidence with a passing result counts. */
          passed_only: z.boolean().default(false),
          /** No card is printed without it. */
          required: z.boolean().default(false),
          /** Prints who conducted it on the back, under this heading. */
          conducted_by_label: text.optional(),
        }),
      )
      .max(2)
      .default([]),
    physical_description: z.boolean(),
    /** A certificate without a signature on record is not printed. */
    signature_required: z.boolean(),
    /** The last lines of the back of the card: what the holder is to do with it. */
    carry_notice: text,
    temporary_notice: text.optional(),
    /** Ends a block on the back that is too long for the card, saying where the rest is. */
    overflow_note: text,
  }),
  /**
   * How the end of a certification's term reads. A certification that runs out
   * "expires"; one whose rule asks for a fresh evaluation by a date (an operator
   * under 29 CFR 1910.178(l)(4)(iii)) is due for evaluation, and says so.
   * `{days}` is filled in as "1 day" or "n days".
   */
  expiry: z
    .strictObject({
      /** Before the date, mid-sentence: "expires", "evaluate again by". */
      date: text.default('expires'),
      /** Over the column of dates on the list of certified persons. */
      heading: text.default('Expires'),
      /** What a certification without the date is missing: "expiry date". */
      date_noun: text.default('expiry date'),
      due_today: text.default('Expires today'),
      due_in: text.default('Expires in {days}'),
      overdue: text.default('Expired {days} ago'),
      /** One day past, where it reads differently from `overdue` ("Expired yesterday"). Without it, `overdue` with "1 day". */
      overdue_one_day: text.optional(),
      /** Mid-sentence, after "the certification is": "expired", "overdue for evaluation". */
      lapsed: text.default('expired'),
    })
    .prefault({}),
  /**
   * What must be on file before a person is certified or recertified under the
   * program. Each requirement is met by passing evidence of one of its kinds,
   * dated on or before the decision, entered under the program or under none.
   * A decision that does not meet them all is refused, naming what is missing.
   */
  requirements: z
    .array(
      z.strictObject({
        /** What is missing, as the refusal names it: "a certification by an accredited testing organization, or a licence". */
        label: text,
        any_of: z.array(id).min(1),
        authority: text,
        /** The evidence is good on the day of the decision: its valid-until date is that day or later. */
        unexpired: z.boolean().default(false),
        /** The certification ends no later than the evidence's valid-until date. */
        caps_expiry: z.boolean().default(false),
        /** The evidence names the class the decision is for, in its class field. */
        same_class: z.boolean().default(false),
        /** Whoever conducted it held this designation on the day (a trainer who must be a competent person). */
        conducted_by_designation: id.optional(),
        /**
         * Where the person has been certified in the class before, the evidence
         * meeting this is dated after that certification: a recertification, or
         * a certification after a revocation, does not rest on the same check
         * again. Where this comes from, if not the program's authority.
         */
        new_for_recertification: z.union([z.literal(true), z.strictObject({ authority: text })]).optional(),
        /**
         * How often the evidence meeting this is done again while a certification
         * stands: the board says so as it comes due, and once it is past due.
         * `stops`: past due, a person assigned that day is a stop on the board, not
         * a to-do (where a rule, not only the company, sets the interval).
         */
        refresh: z.strictObject({ every_days: z.number().int().min(30).max(3650), authority: text, stops: z.boolean().default(false) }).optional(),
      }),
    )
    .default([]),
  /**
   * Events after which the person is to be retrained before going on: each
   * trigger is cleared only by passing evidence of each group, dated on or
   * after it. While a trigger stands, the file says so in place of where the
   * certification stands, no certificate card is printed, and no new
   * certification or recertification is recorded.
   */
  retraining: z
    .strictObject({
      triggers: z.array(id).min(1),
      cleared_by: z.array(z.strictObject({ any_of: z.array(id).min(1) })).min(1),
      authority: text,
      /** In place of where the certification stands while a trigger stands: "Not to signal until retrained and reassessed". */
      standing: text,
    })
    .optional(),
  /** How the program reads in the certification file and on the list of certified persons. Needed where the vertical has a certification_file. */
  file: z
    .strictObject({
      /** What the program certifies a person as, e.g. "Crane operator". */
      label: text,
      /** How the program is cited in a line, e.g. "Part 240". */
      reference: text,
      /** The heading of the program's table on the list of certified persons. */
      list_title: text,
      /** The heading of the class column on that table. */
      class_heading: text,
      /** The newest evidence of a kind, printed under where each certification stands. */
      status_dates: z.array(z.strictObject({ label: text, evidence_kind: id, any_program: z.boolean().default(false) })).default([]),
    })
    .optional(),
})
export type CertificationProgram = z.infer<typeof CertificationProgram>

/**
 * The certification file on one person, and the list of certified persons, as
 * a line of work words them. The words are the customer's own, printed as
 * written; the layout is the platform's.
 */
const CertificationFileWording = z.strictObject({
  /** The customer as the print speaks of it: "the employer's records", "the company's records". */
  employer_word: text,
  /** The person's number: "employee B-204" in a line, "Employee number" over it. */
  person_number: z.strictObject({ word: text, heading: text }).prefault({ word: 'employee', heading: 'Employee number' }),
  /** What a program is called in a refusal ("part 240", "program forklift"), and a class of it ("class of service"). */
  program_word: text.default('program'),
  class_word: text.default('class'),
  /** Before "Newest first." under the heading of what the customer relied on, e.g. "Training, evaluations, notices." */
  evidence_summary: text.optional(),
  /** Cited under the title of each person's file. */
  file_citation: text.optional(),
  /** The rule on how the records are kept: in a heading, and in a sentence. */
  keeping: z.strictObject({ heading_citation: text, prose_citation: text }).optional(),
  /** Under this many days to expiry, a certification reads "Expires in n days" rather than "Current". */
  warning_days: z.number().int().positive(),
  /** Every kind of evidence the file may hold, with how it reads. Evidence of any other kind is refused when written and when printed. */
  evidence_kinds: z.record(id, text),
  /**
   * What evidence of a kind says beyond its date and result: a credential's
   * issuer, number, type and capacity and the day it runs out; the equipment an
   * evaluation was done on. Evidence of a kind listed here is refused without
   * its required fields, and with a field the kind does not have.
   */
  evidence_details: z
    .record(
      id,
      z.strictObject({
        fields: z
          .array(
            z.strictObject({
              id,
              label: text,
              required: z.boolean().default(true),
              /** The value is one of the classes of the program the evidence is entered under, and prints as its title. */
              service_class: z.boolean().default(false),
              /** The only values allowed, each with how it reads. */
              values: z.record(id, text).optional(),
              /** A limit the credential sets, such as a capacity: a decision relying on it carries the limit in its conditions. */
              limit: z.boolean().default(false),
            }),
          )
          .default([]),
        valid_until: z.enum(['required', 'optional', 'none']).default('none'),
        valid_until_label: text.default('Valid until'),
        /** Whether the evidence must name who conducted it. */
        conducted_by: z.enum(['required', 'optional']).default('optional'),
      }),
    )
    .default({}),
  /** Printed under a record that carries the flag. */
  notes: z
    .strictObject({ entered_late: text.optional(), other_employer: text.optional(), issued_late: text.optional() })
    .default({}),
  /** Whether the program relies on vision and hearing examinations, kept as medical records. */
  medical_examinations: z.boolean(),
  /** Every kind of designation the customer makes for these records. */
  designation_kinds: z.array(id).min(1),
  /**
   * How the designations screen names each kind, and who may be given it: the words of the rule or of the
   * company's procedure, with where they come from. A kind left out is shown by its id.
   */
  designation_guide: z.array(z.strictObject({ kind: id, title: text, who: text, authority: text.optional() })).default([]),
  /**
   * The kinds of designation, one of which the person returning someone to service holds on the
   * day of the return. Left out, anyone who may write the records may return a person to service.
   */
  returned_to_service_by: z.array(id).min(1).optional(),
  /** The list of certified persons. Without it the list is not printed. */
  list: z
    .strictObject({
      title: text,
      citation: text.optional(),
      /** The last line: what the rule has the customer do with the list. */
      closing: text.optional(),
      /** Designations named on the list, each under its heading. */
      designations: z.array(z.strictObject({
        kind: id,
        title: text,
        /** Printed only for a tenant with this feature on, e.g. crane inspectors for a company that keeps crane records. */
        feature_flag: id.optional(),
      })).default([]),
      /**
       * Which programs get a table: every one ("None." where nobody is listed), or only those someone on the
       * roster has ever had a decision under, for a line of work whose employers each run some of its programs.
       */
      programs: z.enum(['every_program', 'programs_in_use']).default('every_program'),
    })
    .optional(),
})

/**
 * Records about equipment rather than people: each piece's inspections, and the
 * work of putting it up and taking it down, directed by a person qualified for
 * it. A line of work names its kinds of equipment, its kinds of inspection
 * (who may make one, how often, what is checked, what a deficiency found may
 * lead to) and its kinds of assembly work (who directs it, who on the crew must
 * hold which certification, what is addressed before the work starts). The
 * words are the customer's own and are printed as written.
 */
const EquipmentType = z.strictObject({
  id,
  title: text,
  /** Put up and taken down at each site, and usable only while up. */
  erected: z.boolean().default(false),
})
const InspectionItem = z.strictObject({ id, label: text, applies_to: z.array(id).optional() })
const InspectionKind = z.strictObject({
  id,
  title: text,
  authority: text,
  /** The kinds of designation, one of which the inspector holds on the day of the inspection. */
  by: z.array(id).min(1),
  /** The types of equipment the kind is for. Left out, every type. */
  applies_to: z.array(id).optional(),
  /** Made at least this often while the equipment is in use; left out, made on an occasion, not on a schedule. */
  every: z.strictObject({ months: z.number().int().positive(), words: text }).optional(),
  /** How long the record is kept at least, in words. */
  keep: text,
  /** What is checked. Each item applying to the equipment's type is answered, once. */
  items: z.array(InspectionItem).min(1),
  /** What the inspector may decide of a deficiency found: not a hazard, to be watched in later inspections, or a hazard that takes the equipment out of service. */
  dispositions: z.array(z.enum(['not_a_hazard', 'monitor', 'hazard'])).min(1),
  /** Each deficiency being watched is checked again in this inspection. */
  checks_monitored: z.boolean().default(false),
  /** Records the correction of deficiencies, and so returns the equipment to service. */
  returns_to_service: z.boolean().default(false),
  /** Includes a load test. */
  load_test: z.boolean().default(false),
  /** Made before assembly work of these kinds starts. */
  before_work: z.array(id).default([]),
  /** Made after assembly work of these kinds and before the equipment is used. */
  after_work: z.array(id).default([]),
})
const AssemblyWork = z.strictObject({
  title: text,
  authority: text,
  kinds: z
    .array(
      z.strictObject({
        id,
        title: text,
        /** The equipment is up afterwards. */
        puts_up: z.boolean().default(false),
        /** The equipment is down afterwards. */
        takes_down: z.boolean().default(false),
        applies_to: z.array(id).optional(),
      }),
    )
    .min(1),
  /** Who directs the work: a person certified under this program, for the class matching the type of equipment, on the day. */
  director: z.strictObject({ program: id, title: text, classes: z.record(id, id) }),
  /** What the procedures followed may be, each with how it reads. */
  procedures: z.record(id, text),
  /** Where the director need not review the procedures first: the words a record gives instead. */
  review: z.strictObject({ authority: text, instead: text }),
  /** The crew's instruction before the work starts. */
  briefing: z.strictObject({ authority: text }),
  /** Roles on the crew. A role tied to a program is filled only by a person certified under it on the day. */
  crew_roles: z.array(z.strictObject({ id, title: text, program: id.optional(), service_class: id.optional() })).min(1),
  /** What is addressed before and during the work, each answered once where it applies. */
  checks: z
    .array(
      z.strictObject({
        id,
        label: text,
        authority: text,
        applies_to: z.array(id).optional(),
        work: z.array(id).optional(),
        /** Answered with what was done, not only that it was. */
        note_required: z.boolean().default(false),
        /** May be answered as not applying, with the reason. */
        may_be_not_applicable: z.boolean().default(true),
      }),
    )
    .min(1),
})
/**
 * The day's assignments: who operates, rigs, signals or directs on which piece
 * of equipment. Each role is filled only by a person certified under its
 * program, for the class the role names (`service_class`), the class matching
 * the type of equipment (`classes`), or, with neither, any class.
 */
const Assignments = z.strictObject({
  roles: z
    .array(z.strictObject({ id, title: text, program: id, service_class: id.optional(), classes: z.record(id, id).optional() }))
    .min(1),
  /** A certification that expires within this many days is shown on the board. */
  expiring_within_days: z.number().int().min(1).max(365).default(30),
  /** The inspection made each shift before the equipment is used: equipment assigned for a day without one that day is to be inspected first. */
  shift_inspection: id.optional(),
  /** Under the board's title: the rules the assignments are checked against. */
  authority: text,
})
/** The factors of the risk score, each counted per open item; see src/equipment/risk.ts. */
export const RISK_FACTOR_IDS = [
  'tagged',
  'hazard',
  'inspection_overdue',
  'wind_over',
  'wind_caution',
  'person_not_cleared',
  'critical_lift_unapproved',
  'critical_lift_approved',
  'no_shift_inspection',
  'no_briefing',
  'not_signed_in',
  'sign_in_refused',
  'action_overdue',
  'action_no_owner',
  'inspection_due_soon',
  'deficiency_watched',
  'certification_expiring',
  'setup_missing',
  'setup_not_met',
  'safety_device_out',
  'aid_out',
  'aid_overdue',
] as const

const EquipmentRecords = z.strictObject({
  /** What the records call a piece of equipment. */
  word: z.strictObject({ singular: text, plural: text }),
  number_heading: text.default('Equipment number'),
  types: z.array(EquipmentType).min(1),
  inspections: z.array(InspectionKind).min(1),
  assembly: AssemblyWork.optional(),
  /** Who works each piece of equipment on a day, and what the morning board checks of them. */
  assignments: Assignments.optional(),
  /** Tagging equipment out of service in the field, and who may take a tag off. */
  tags: z
    .strictObject({
      authority: text,
      /** The kinds of designation, one of which the person taking a tag off holds that day. */
      cleared_by: z.array(id).min(1),
    })
    .optional(),
  /** Wind readings against each piece of equipment's limit. */
  wind: z
    .strictObject({
      authority: text,
      /** A reading at or over this share of the limit is shown as a caution. */
      caution_at: z.number().gt(0).lt(1).default(0.8),
    })
    .optional(),
  /** Load charts and lift plans: what a lift is checked against before it is made. */
  lift_planning: z
    .strictObject({
      /** The rule a load is kept within the chart under. */
      authority: text,
      /** The kinds of designation, one of which the person checking an entered load chart against the manufacturer's holds that day. */
      chart_checked_by: z.array(id).min(1),
      /** What makes a lift critical, by the company's procedure. */
      critical: z.strictObject({
        authority: text,
        /** A load at or over this share of the chart capacity makes the lift critical. */
        at_share: z.number().gt(0).lt(1).default(0.75),
        personnel: z.boolean().default(true),
        multi_crane: z.boolean().default(true),
        near_power_lines: z.boolean().default(true),
        /** The kinds of designation, one of which the person approving a critical lift plan holds that day. */
        approved_by: z.array(id).min(1),
      }),
      /** Hoisting people: the highest share of the chart capacity the whole load may be. */
      personnel: z.strictObject({ authority: text, max_share: z.number().gt(0).lt(1).default(0.5) }),
      /** The ground under the crane's supports. */
      ground: z.strictObject({
        authority: text,
        /** Where the manufacturer's figure for the highest outrigger load is not given: this share of the crane's weight and the load, shown as an estimate. */
        outrigger_share: z.number().gt(0).lte(1).default(0.75),
        /** A bearing pressure at or over this share of what the ground allows is shown as a caution. */
        caution_at: z.number().gt(0).lt(1).default(0.8),
      }),
      /** Power lines near the work. */
      power_lines: z.strictObject({ authority: text }),
      /**
       * A lift on a crane set up at each site is made on the set-up its plan was
       * worked out for: the same site, support and counterweight, and mats at
       * least as large. A difference stops that lift; where a figure is not on
       * record to compare, the board shows `missing`.
       */
      set_up_as_planned: z.strictObject({ authority: text, missing: z.enum(['stop', 'todo']).default('todo') }).optional(),
    })
    .optional(),
  /**
   * The lift briefing held at a crane before its first lift of the day, and who
   * signed in to it. A person signing in for a role on the crane is checked as
   * an assignment is, and refused if not certified for it that day.
   */
  lift_briefing: z
    .strictObject({
      authority: text,
      /**
       * What a briefing covers. Each is answered "covered" or "does not apply";
       * one that is required is answered "covered": always, or when a lift
       * planned on the crane that day is of the kind named.
       */
      topics: z
        .array(z.strictObject({ id, title: text, required: z.enum(['always', 'lift_planned', 'power_lines', 'personnel', 'critical']).default('always') }))
        .min(1),
      /** Roles a person may sign in for that ask no certification, e.g. working in the swing area. */
      other_roles: z.array(z.strictObject({ id, title: text })).default([]),
      /** The kinds of designation, one of which a person leading a briefing holds that day; a person assigned to the crane that day may lead one too. */
      led_by: z.array(id).min(1),
      /** A person signing in for a role on the crane is assigned to it in that role that day. */
      requires_assignment: z.boolean().default(true),
    })
    .optional(),
  /**
   * Corrective actions: what was found, what is to be done, who owns it, by
   * when, and a second person's check that it was done.
   */
  corrective_actions: z
    .strictObject({
      authority: text,
      /** The kinds of designation, one of which the person verifying (or cancelling) an action holds that day. */
      verified_by: z.array(id).min(1),
      /** An action due within this many days is shown as coming due. */
      due_soon_days: z.number().int().min(0).max(60).default(3),
    })
    .optional(),
  /**
   * Setting up a mobile crane at a site: where, on what support, and each
   * check answered met or not met. A crane of a type named here that is
   * assigned for the day is set up, at the site of its assignment, before it
   * is used; a set-up with a check not met keeps it from being used there.
   */
  setups: z
    .strictObject({
      authority: text,
      /** The types of equipment set up at each site. */
      applies_to: z.array(id).min(1),
      /**
       * What the crane may stand on, e.g. outriggers fully extended, and for a
       * lift plan's ground check, what bears on the ground: outriggers or
       * crawler tracks. A support with no `ground` (on rubber) is not
       * matched against the plan's ground check.
       */
      supports: z.array(z.strictObject({ id, title: text, ground: z.enum(['outriggers', 'crawler_tracks']).optional() })).min(1),
      /** The checks made at each set-up, each answered met or not met. */
      checks: z.array(z.strictObject({ id, label: text, authority: text.optional(), applies_to: z.array(id).optional() })).min(1),
    })
    .optional(),
  /**
   * Safety devices and operational aids found not working. A safety device
   * that does not work keeps the crane from being used until it is repaired;
   * an operational aid allows temporary alternative measures, and is repaired
   * within its number of days of the fault. Where parts were ordered within
   * `parts_order_days` of the fault and arrive too late to finish in that
   * window, it is repaired within `after_parts_days` of their arrival
   * (1926.1416(d) and (e); 1926.1435(e)(5) and (6)).
   */
  devices: z
    .strictObject({
      authority: text,
      /** The kinds of designation, one of which the person recording a repair holds that day. */
      repaired_by: z.array(id).min(1),
      /** Parts ordered within this many days of the fault bring in the parts exception (`after_parts_days`). */
      parts_order_days: z.number().int().min(0).max(60).default(7),
      /** Parts ordered in time that arrive too late for the window: the repair is made within this many days of their arrival. */
      after_parts_days: z.number().int().min(1).max(60).default(7),
      /** What the board shows once an operational aid's repair window has passed. */
      overdue: z.enum(['stop', 'todo']).default('stop'),
      /**
       * Which devices a crane has, and when it was made, are recorded once for
       * each crane (and again when it changes). These questions about how the
       * crane is built decide which devices it has (`only_if`) and which the
       * rules require (`required`).
       */
      questions: z.array(z.strictObject({ id, text, applies_to: z.array(id).optional() })).default([]),
      /** What the board shows for a crane whose devices are not on record. */
      fitment_missing: z.enum(['stop', 'todo', 'note']).default('todo'),
      list: z
        .array(
          z.strictObject({
            id,
            title: text,
            kind: z.enum(['safety_device', 'operational_aid']),
            /** For an operational aid: the days within which it is repaired. */
            repair_within_days: z.number().int().min(1).max(365).optional(),
            authority: text.optional(),
            applies_to: z.array(id).optional(),
            /** The device is on a crane only where this question is answered yes. */
            only_if: id.optional(),
            /**
             * Where the device is on a crane, the rule requires it fitted when one
             * of these matches: the crane's type is listed (or none is), it was
             * made after `made_after` (or none is given), and the questions named
             * in `if` and `unless` are answered yes and no. Left out: required on
             * every crane it is on.
             */
            required: z
              .array(z.strictObject({ applies_to: z.array(id).optional(), made_after: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date, YYYY-MM-DD').optional(), if: id.optional(), unless: id.optional() }))
              .min(1)
              .optional(),
            /** What the rule says of a crane that does not have the device and is not required to. */
            not_required_note: text.optional(),
          }),
        )
        .min(1),
    })
    .optional(),
  /**
   * The risk score: a published, weighted count of what is open on each
   * crane. It ranks where to look first. It clears nothing: a low score does
   * not make a crane fit to use.
   */
  risk: z
    .strictObject({
      authority: text,
      /** Points per item, by factor; a factor left out keeps its default. 0 leaves it out of the score. */
      weights: z.partialRecord(z.enum(RISK_FACTOR_IDS), z.number().int().min(0).max(100)).default({}),
      /** A crane at or over `elevated` points is marked elevated; at or over `high`, high. */
      bands: z.strictObject({ elevated: z.number().int().min(1), high: z.number().int().min(1) }).default({ elevated: 10, high: 30 }),
    })
    .refine((r) => r.bands.high > r.bands.elevated, { message: 'bands.high is above bands.elevated', path: ['bands', 'high'] })
    .optional(),
  /** Under the title of each equipment file, e.g. the rules it is kept under. */
  citation: text.optional(),
})
export type EquipmentRecords = z.infer<typeof EquipmentRecords>

/** The sign-in sheet for a day's briefing, as a line of work names it. */
const SignInSheet = z.strictObject({
  /** What the briefing is called in the notes and refusals. */
  briefing: z.strictObject({ singular: text, plural: text }),
  signins_file: z.string().regex(/^[a-z0-9_.-]+\.csv$/, 'must be a file name ending in .csv'),
  briefings_file: z.string().regex(/^[a-z0-9_.-]+\.csv$/, 'must be a file name ending in .csv'),
  /** The columns of the sign-in file, in order: which part of a sign-in, under which heading. */
  columns: z
    .array(z.strictObject({ field: z.enum(['briefing_date', 'worker_name', 'worker_number', 'job', 'worksite', 'crew', 'submitted_at']), heading: z.string().regex(/^[a-z][a-z0-9_]*$/, 'must be lowercase letters, digits and underscores') }))
    .min(1),
})

/** The training records export, as a line of work heads it. */
const TrainingRecordsWording = z.strictObject({
  /** Under the title of each person's record, before the period, e.g. "Part 100 - records of instruction". */
  regulation_line: text,
  /** The start of every file name. */
  file_stem: z.string().regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase letters, digits and hyphens'),
})

function duplicates(values: string[]): string[] {
  const seen = new Set<string>()
  const dup = new Set<string>()
  for (const v of values) (seen.has(v) ? dup : seen).add(v)
  return [...dup]
}

export const VerticalConfig = z
  .strictObject({
    schema_version: z.literal(SCHEMA_VERSION),
    identity: Identity,
    terminology: Terminology,
    prompt_context: PromptContext,
    roles: z.array(Role).min(1),
    incidents: Incidents,
    compliance_export_formats: z.array(ExportFormat),
    /** The families of records a records export can produce, each with its authority and retention. */
    record_retention: z.array(RetentionFamily).default([]),
    /** The certification programs the customer runs, for certification files and certificate cards. */
    certification_programs: z.array(CertificationProgram).default([]),
    certification_file: CertificationFileWording.optional(),
    sign_in_sheet: SignInSheet.optional(),
    training_records_export: TrainingRecordsWording.optional(),
    /** Inspections of equipment and the work of putting it up and taking it down. */
    equipment_records: EquipmentRecords.optional(),
  })
  .superRefine((cfg, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message })

    // ── terminology ───────────────────────────────────────────────────────
    const { default_locale, locales } = cfg.terminology
    const base = locales[default_locale]
    if (!base) {
      issue(['terminology', 'default_locale'], `default locale "${default_locale}" is not defined under terminology.locales`)
    } else {
      for (const c of REQUIRED_CONCEPTS) {
        if (!base.concepts[c]) {
          issue(['terminology', 'locales', default_locale, 'concepts'], `missing required concept "${c}"`)
        }
      }
      for (const key of Object.keys(base.concepts)) {
        if (!(REQUIRED_CONCEPTS as readonly string[]).includes(key)) {
          issue(
            ['terminology', 'locales', default_locale, 'concepts', key],
            `"${key}" is not a generic concept; vertical-only terms belong under "extensions"`,
          )
        }
        if (base.extensions[key]) {
          issue(['terminology', 'locales', default_locale, 'extensions', key], `"${key}" is defined as both a concept and an extension`)
        }
      }
      for (const [code, loc] of Object.entries(locales)) {
        if (code === default_locale) continue
        for (const key of Object.keys(loc.concepts)) {
          if (!base.concepts[key]) issue(['terminology', 'locales', code, 'concepts', key], `"${key}" is not defined in the default locale`)
        }
        for (const key of Object.keys(loc.extensions)) {
          if (!base.extensions[key]) issue(['terminology', 'locales', code, 'extensions', key], `"${key}" is not defined in the default locale`)
        }
      }
    }
    const knownTerms = new Set(base ? [...Object.keys(base.concepts), ...Object.keys(base.extensions)] : [])

    // ── unique ids ────────────────────────────────────────────────────────
    const lists: [string[], (string | number)[]][] = [
      [cfg.roles.map((r) => r.id), ['roles']],
      [cfg.incidents.incident_categories.map((c) => c.id), ['incidents', 'incident_categories']],
      [cfg.incidents.incident_statuses.map((c) => c.id), ['incidents', 'incident_statuses']],
      [cfg.incidents.severity_tiers.map((c) => c.id), ['incidents', 'severity_tiers']],
      [cfg.incidents.required_intake_fields.map((c) => c.id), ['incidents', 'required_intake_fields']],
      [cfg.incidents.notification_rules.map((c) => c.id), ['incidents', 'notification_rules']],
      [cfg.incidents.safety_concern_categories.map((c) => c.id), ['incidents', 'safety_concern_categories']],
      [cfg.compliance_export_formats.map((c) => c.id), ['compliance_export_formats']],
      [cfg.prompt_context.example_scenarios.map((c) => c.id), ['prompt_context', 'example_scenarios']],
      [cfg.prompt_context.vertical_prompts.map((c) => c.id), ['prompt_context', 'vertical_prompts']],
      [cfg.identity.regulatory_sources.map((c) => c.id), ['identity', 'regulatory_sources']],
      [cfg.record_retention.map((c) => c.family), ['record_retention']],
      [cfg.certification_programs.map((c) => c.id), ['certification_programs']],
      ...cfg.certification_programs.map((c, i): [string[], (string | number)[]] => [c.service_classes.map((x) => x.id), ['certification_programs', i, 'service_classes']]),
    ]
    for (const [ids, path] of lists) {
      for (const d of duplicates(ids)) issue(path, `duplicate id "${d}"`)
    }
    for (const d of duplicates(cfg.incidents.severity_tiers.map((t) => String(t.rank)))) {
      issue(['incidents', 'severity_tiers'], `two severity tiers share rank ${d}`)
    }

    cfg.certification_programs.forEach((c, i) => {
      for (const name of [...c.statement.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!)) {
        if (name !== 'employer' && name !== 'service_class') issue(['certification_programs', i, 'statement'], `"{${name}}" is not filled in; use {employer} or {service_class}`)
      }
      if (c.temporary && !c.card.temporary_title) issue(['certification_programs', i, 'card', 'temporary_title'], 'the program has temporary certificates, so their card needs a title of its own')
      if (c.card.birth_year === 'temporary' && !c.temporary) issue(['certification_programs', i, 'card', 'birth_year'], 'prints the year of birth on temporary certificates, and the program has none')
      if (c.temporary && !c.card.temporary_notice) issue(['certification_programs', i, 'card', 'temporary_notice'], 'the program has temporary certificates, so their card needs a notice of its own')
    })

    const wording = cfg.certification_file
    if (!wording) {
      cfg.certification_programs.forEach((c, i) => {
        if (c.requirements.length || c.retraining) issue(['certification_programs', i], 'requirements and retraining are read from the certification file, and the vertical has no certification_file')
      })
    }
    if (wording) {
      const kinds = new Set(Object.keys(wording.evidence_kinds))
      const designations = new Set(wording.designation_kinds)
      cfg.certification_programs.forEach((c, i) => {
        if (!c.file) issue(['certification_programs', i, 'file'], 'the vertical prints a certification file, so each program says how it reads there')
        c.card.dates.forEach((d, j) => {
          if (!kinds.has(d.evidence_kind)) issue(['certification_programs', i, 'card', 'dates', j, 'evidence_kind'], `"${d.evidence_kind}" is not one of certification_file.evidence_kinds`)
        })
        c.file?.status_dates.forEach((d, j) => {
          if (!kinds.has(d.evidence_kind)) issue(['certification_programs', i, 'file', 'status_dates', j, 'evidence_kind'], `"${d.evidence_kind}" is not one of certification_file.evidence_kinds`)
        })
        c.signers.forEach((k, j) => {
          if (!designations.has(k)) issue(['certification_programs', i, 'signers', j], `"${k}" is not one of certification_file.designation_kinds`)
        })
        c.requirements.forEach((r, j) => {
          const at = ['certification_programs', i, 'requirements', j]
          r.any_of.forEach((k, n) => {
            if (!kinds.has(k)) return issue([...at, 'any_of', n], `"${k}" is not one of certification_file.evidence_kinds`)
            const detail = wording.evidence_details[k]
            if (r.same_class && !detail?.fields.some((f) => f.service_class)) issue([...at, 'any_of', n], `"${k}" has no class field in certification_file.evidence_details, so it cannot be matched to the class of a decision`)
            if ((r.unexpired || r.caps_expiry) && (!detail || detail.valid_until === 'none')) issue([...at, 'any_of', n], `"${k}" has no valid-until date in certification_file.evidence_details, so it cannot be checked for expiry`)
          })
          if (r.conducted_by_designation && !designations.has(r.conducted_by_designation)) issue([...at, 'conducted_by_designation'], `"${r.conducted_by_designation}" is not one of certification_file.designation_kinds`)
        })
        if (c.retraining) {
          const named = [...c.retraining.triggers, ...c.retraining.cleared_by.flatMap((g) => g.any_of)]
          for (const k of named) if (!kinds.has(k)) issue(['certification_programs', i, 'retraining'], `"${k}" is not one of certification_file.evidence_kinds`)
        }
      })
      for (const [kind, detail] of Object.entries(wording.evidence_details)) {
        if (!kinds.has(kind)) issue(['certification_file', 'evidence_details', kind], `"${kind}" is not one of certification_file.evidence_kinds`)
        for (const d of duplicates(detail.fields.map((f) => f.id))) issue(['certification_file', 'evidence_details', kind, 'fields'], `duplicate id "${d}"`)
        if (detail.fields.filter((f) => f.service_class).length > 1) issue(['certification_file', 'evidence_details', kind, 'fields'], 'one field at most names the class')
      }
      wording.list?.designations.forEach((d, j) => {
        if (!designations.has(d.kind)) issue(['certification_file', 'list', 'designations', j, 'kind'], `"${d.kind}" is not one of certification_file.designation_kinds`)
        if (d.feature_flag && !cfg.compliance_export_formats.some((f) => f.feature_flag === d.feature_flag)) issue(['certification_file', 'list', 'designations', j, 'feature_flag'], `"${d.feature_flag}" is not a feature flag of any export format`)
      })
      wording.designation_guide.forEach((g, j) => {
        if (!designations.has(g.kind)) issue(['certification_file', 'designation_guide', j, 'kind'], `"${g.kind}" is not one of certification_file.designation_kinds`)
      })
      for (const d of duplicates(wording.designation_guide.map((g) => g.kind))) issue(['certification_file', 'designation_guide'], `duplicate kind "${d}"`)
      for (const k of wording.returned_to_service_by ?? []) if (!designations.has(k)) issue(['certification_file', 'returned_to_service_by'], `"${k}" is not one of certification_file.designation_kinds`)
      if (wording.medical_examinations && !designations.has('medical_custodian')) issue(['certification_file', 'designation_kinds'], 'the program relies on medical examinations, so someone is designated medical_custodian to keep them')
    }


    // ── equipment records ─────────────────────────────────────────────────
    const eq = cfg.equipment_records
    if (eq) {
      const types = new Set(eq.types.map((t) => t.id))
      const designationKinds = new Set(cfg.certification_file?.designation_kinds ?? [])
      const workKinds = new Set((eq.assembly?.kinds ?? []).map((k) => k.id))
      const knownTypes = (path: (string | number)[], list: string[] | undefined) => {
        for (const t of list ?? []) if (!types.has(t)) issue(path, `"${t}" is not one of equipment_records.types`)
      }
      for (const d of duplicates(eq.types.map((t) => t.id))) issue(['equipment_records', 'types'], `duplicate id "${d}"`)
      for (const d of duplicates(eq.inspections.map((k) => k.id))) issue(['equipment_records', 'inspections'], `duplicate id "${d}"`)
      if (!cfg.certification_file) issue(['equipment_records'], 'inspectors and directors are designated and certified in the certification records, and the vertical has no certification_file')
      eq.inspections.forEach((k, i) => {
        const at = ['equipment_records', 'inspections', i]
        for (const b of k.by) if (!designationKinds.has(b)) issue([...at, 'by'], `"${b}" is not one of certification_file.designation_kinds`)
        knownTypes([...at, 'applies_to'], k.applies_to)
        for (const d of duplicates(k.items.map((x) => x.id))) issue([...at, 'items'], `duplicate id "${d}"`)
        k.items.forEach((x, j) => knownTypes([...at, 'items', j, 'applies_to'], x.applies_to))
        for (const w of [...k.before_work, ...k.after_work]) if (!workKinds.has(w)) issue(at, `"${w}" is not one of equipment_records.assembly.kinds`)
        if (k.checks_monitored && !k.dispositions.includes('hazard')) issue([...at, 'dispositions'], 'an inspection that checks what is watched can find it has become a hazard, so it has the disposition "hazard"')
      })
      if (!eq.inspections.some((k) => k.returns_to_service) && eq.inspections.some((k) => k.dispositions.includes('hazard'))) {
        issue(['equipment_records', 'inspections'], 'a deficiency can take equipment out of service, and no kind of inspection returns it to service')
      }
      const a = eq.assembly
      if (a) {
        for (const d of duplicates(a.kinds.map((k) => k.id))) issue(['equipment_records', 'assembly', 'kinds'], `duplicate id "${d}"`)
        a.kinds.forEach((k, i) => {
          knownTypes(['equipment_records', 'assembly', 'kinds', i, 'applies_to'], k.applies_to)
          if (k.puts_up && k.takes_down) issue(['equipment_records', 'assembly', 'kinds', i], 'puts the equipment up and takes it down at once')
        })
        const director = cfg.certification_programs.find((p) => p.id === a.director.program)
        if (!director) issue(['equipment_records', 'assembly', 'director', 'program'], `"${a.director.program}" is not one of certification_programs`)
        for (const [type, cls] of Object.entries(a.director.classes)) {
          if (!types.has(type)) issue(['equipment_records', 'assembly', 'director', 'classes', type], `"${type}" is not one of equipment_records.types`)
          if (director && !director.service_classes.some((c) => c.id === cls)) issue(['equipment_records', 'assembly', 'director', 'classes', type], `"${cls}" is not a class of ${director.id}`)
        }
        for (const d of duplicates(a.crew_roles.map((r) => r.id))) issue(['equipment_records', 'assembly', 'crew_roles'], `duplicate id "${d}"`)
        a.crew_roles.forEach((r, i) => {
          const at = ['equipment_records', 'assembly', 'crew_roles', i]
          if (r.service_class && !r.program) issue(at, 'a class is a class of a program, and the role names none')
          if (!r.program) return
          const program = cfg.certification_programs.find((p) => p.id === r.program)
          if (!program) issue([...at, 'program'], `"${r.program}" is not one of certification_programs`)
          else if (r.service_class && !program.service_classes.some((c) => c.id === r.service_class)) issue([...at, 'service_class'], `"${r.service_class}" is not a class of ${program.id}`)
        })
        for (const d of duplicates(a.checks.map((c) => c.id))) issue(['equipment_records', 'assembly', 'checks'], `duplicate id "${d}"`)
        a.checks.forEach((c, i) => {
          knownTypes(['equipment_records', 'assembly', 'checks', i, 'applies_to'], c.applies_to)
          for (const w of c.work ?? []) if (!workKinds.has(w)) issue(['equipment_records', 'assembly', 'checks', i, 'work'], `"${w}" is not one of equipment_records.assembly.kinds`)
        })
      } else if (eq.inspections.some((k) => k.before_work.length || k.after_work.length)) {
        issue(['equipment_records'], 'an inspection is tied to assembly work, and there is no equipment_records.assembly')
      }
      for (const k of eq.tags?.cleared_by ?? []) if (!designationKinds.has(k)) issue(['equipment_records', 'tags', 'cleared_by'], `"${k}" is not one of certification_file.designation_kinds`)
      for (const k of eq.lift_planning?.chart_checked_by ?? []) if (!designationKinds.has(k)) issue(['equipment_records', 'lift_planning', 'chart_checked_by'], `"${k}" is not one of certification_file.designation_kinds`)
      for (const k of eq.lift_planning?.critical.approved_by ?? []) if (!designationKinds.has(k)) issue(['equipment_records', 'lift_planning', 'critical', 'approved_by'], `"${k}" is not one of certification_file.designation_kinds`)
      for (const k of eq.lift_briefing?.led_by ?? []) if (!designationKinds.has(k)) issue(['equipment_records', 'lift_briefing', 'led_by'], `"${k}" is not one of certification_file.designation_kinds`)
      for (const k of eq.corrective_actions?.verified_by ?? []) if (!designationKinds.has(k)) issue(['equipment_records', 'corrective_actions', 'verified_by'], `"${k}" is not one of certification_file.designation_kinds`)
      if (eq.setups) {
        knownTypes(['equipment_records', 'setups', 'applies_to'], eq.setups.applies_to)
        eq.setups.checks.forEach((c, i) => knownTypes(['equipment_records', 'setups', 'checks', i, 'applies_to'], c.applies_to))
        for (const d of duplicates(eq.setups.checks.map((c) => c.id))) issue(['equipment_records', 'setups', 'checks'], `"${d}" is listed twice`)
        for (const d of duplicates(eq.setups.supports.map((c) => c.id))) issue(['equipment_records', 'setups', 'supports'], `"${d}" is listed twice`)
      }
      if (eq.devices) {
        for (const k of eq.devices.repaired_by) if (!designationKinds.has(k)) issue(['equipment_records', 'devices', 'repaired_by'], `"${k}" is not one of certification_file.designation_kinds`)
        for (const d of duplicates(eq.devices.list.map((c) => c.id))) issue(['equipment_records', 'devices', 'list'], `"${d}" is listed twice`)
        eq.devices.list.forEach((d, i) => {
          knownTypes(['equipment_records', 'devices', 'list', i, 'applies_to'], d.applies_to)
          if (d.kind === 'operational_aid' && !d.repair_within_days) issue(['equipment_records', 'devices', 'list', i, 'repair_within_days'], 'an operational aid says within how many days it is repaired')
          if (d.kind === 'safety_device' && d.repair_within_days) issue(['equipment_records', 'devices', 'list', i, 'repair_within_days'], 'a safety device is repaired before the crane is used, so it has no repair window')
          const asked = (q: string | undefined, path: (string | number)[]) => {
            if (q !== undefined && !eq.devices!.questions.some((x) => x.id === q)) issue(['equipment_records', 'devices', 'list', i, ...path], `"${q}" is not one of devices.questions`)
          }
          asked(d.only_if, ['only_if'])
          d.required?.forEach((r, j) => {
            knownTypes(['equipment_records', 'devices', 'list', i, 'required', j, 'applies_to'], r.applies_to)
            asked(r.if, ['required', j, 'if'])
            asked(r.unless, ['required', j, 'unless'])
          })
          if (d.not_required_note && !d.required?.length) issue(['equipment_records', 'devices', 'list', i, 'not_required_note'], 'a device required on every crane it is on has no note for when it is not required')
        })
        for (const d of duplicates(eq.devices.questions.map((q) => q.id))) issue(['equipment_records', 'devices', 'questions'], `"${d}" is listed twice`)
        eq.devices.questions.forEach((q, i) => knownTypes(['equipment_records', 'devices', 'questions', i, 'applies_to'], q.applies_to))
      }
      if (eq.lift_briefing) {
        const lb = eq.lift_briefing
        if (!eq.assignments) issue(['equipment_records', 'lift_briefing'], 'a lift briefing checks people against the day\'s assignments, and there is no equipment_records.assignments')
        for (const d of duplicates(lb.topics.map((t) => t.id))) issue(['equipment_records', 'lift_briefing', 'topics'], `duplicate id "${d}"`)
        const roleIds = [...(eq.assignments?.roles.map((r) => r.id) ?? []), ...lb.other_roles.map((r) => r.id)]
        for (const d of duplicates(roleIds)) issue(['equipment_records', 'lift_briefing', 'other_roles'], `"${d}" is named twice among the assignment roles and other roles`)
        if (lb.topics.some((t) => t.required !== 'always') && !eq.lift_planning) issue(['equipment_records', 'lift_briefing', 'topics'], 'a topic is required by the lifts planned, and there is no equipment_records.lift_planning')
      }
      const asg = eq.assignments
      if (asg) {
        for (const d of duplicates(asg.roles.map((r) => r.id))) issue(['equipment_records', 'assignments', 'roles'], `duplicate id "${d}"`)
        asg.roles.forEach((r, i) => {
          const at = ['equipment_records', 'assignments', 'roles', i]
          const program = cfg.certification_programs.find((p) => p.id === r.program)
          if (!program) return issue([...at, 'program'], `"${r.program}" is not one of certification_programs`)
          if (r.service_class && r.classes) issue(at, 'names one class for every type and a class for each type; it names one or the other')
          if (r.service_class && !program.service_classes.some((c) => c.id === r.service_class)) issue([...at, 'service_class'], `"${r.service_class}" is not a class of ${program.id}`)
          for (const [type, cls] of Object.entries(r.classes ?? {})) {
            if (!types.has(type)) issue([...at, 'classes', type], `"${type}" is not one of equipment_records.types`)
            if (!program.service_classes.some((c) => c.id === cls)) issue([...at, 'classes', type], `"${cls}" is not a class of ${program.id}`)
          }
        })
        if (asg.shift_inspection && !eq.inspections.some((k) => k.id === asg.shift_inspection)) issue(['equipment_records', 'assignments', 'shift_inspection'], `"${asg.shift_inspection}" is not one of equipment_records.inspections`)
      }
    }

    if (!cfg.roles.some((r) => r.is_administrator)) {
      issue(['roles'], 'no role is marked is_administrator, so nobody could approve generated content')
    }
    cfg.identity.regulatory_sources.forEach((src, i) => {
      src.parts.forEach((r, j) => {
        if (r.to < r.from) issue(['identity', 'regulatory_sources', i, 'parts', j], `range ends (${r.to}) before it starts (${r.from})`)
      })
    })
    cfg.record_retention.forEach((family, i) => {
      for (const d of duplicates(family.tables)) issue(['record_retention', i, 'tables'], `lists "${d}" twice`)
      for (const table of family.tables) {
        if (!EXPORTABLE_TABLES[table]) issue(['record_retention', i, 'tables'], `"${table}" is not a table a records export can read (it can read: ${Object.keys(EXPORTABLE_TABLES).join(', ')})`)
      }
    })

    // ── cross references ──────────────────────────────────────────────────
    const roleIds = new Set(cfg.roles.map((r) => r.id))
    const severityIds = new Set(cfg.incidents.severity_tiers.map((t) => t.id))
    const categoryIds = new Set(cfg.incidents.incident_categories.map((c) => c.id))

    if (!severityIds.has(cfg.incidents.default_severity)) {
      issue(['incidents', 'default_severity'], `"${cfg.incidents.default_severity}" is not a severity tier`)
    }
    cfg.incidents.notification_rules.forEach((rule, i) => {
      const at = ['incidents', 'notification_rules', i]
      for (const s of rule.when.severities) {
        if (!severityIds.has(s)) issue([...at, 'when', 'severities'], `"${s}" is not a severity tier`)
      }
      for (const c of rule.when.categories ?? []) {
        if (!categoryIds.has(c)) issue([...at, 'when', 'categories'], `"${c}" is not an incident category`)
      }
      for (const r of rule.notify_roles) {
        if (!roleIds.has(r)) issue([...at, 'notify_roles'], `"${r}" is not a role`)
      }
      for (const d of duplicates(rule.deadlines.map((x) => x.id))) issue([...at, 'deadlines'], `duplicate id "${d}"`)
      for (const x of rule.deadlines) {
        for (const c of findCitations(x.regulation_ref)) {
          if (!citationInSources(c, cfg.identity.regulatory_sources)) {
            issue([...at, 'deadlines'], `cites "${c.raw}", which is outside identity.regulatory_sources`)
          }
        }
      }
    })
    cfg.incidents.required_intake_fields.forEach((f, i) => {
      const at = ['incidents', 'required_intake_fields', i]
      if (f.type === 'select' && !f.options_from && !f.options) issue(at, `select field "${f.id}" needs options_from or options`)
      if (f.options_from && f.options) issue(at, `select field "${f.id}" sets both options_from and options`)
      if (f.type !== 'select' && (f.options_from || f.options)) issue(at, `only a select field may set options_from or options`)
      for (const d of duplicates((f.options ?? []).map((o) => o.id))) issue([...at, 'options'], `duplicate id "${d}"`)
      if (f.options_from === 'incident_categories' && f.required && categoryIds.size === 0) {
        issue(at, `field "${f.id}" is required but incident_categories is empty`)
      }
      if (f.type === 'reference' && !f.references_term) issue(at, `reference field "${f.id}" needs references_term`)
      if (f.references_term && !knownTerms.has(f.references_term)) {
        issue([...at, 'references_term'], `"${f.references_term}" is not a term in the default locale`)
      }
    })

    // ── prompt context ────────────────────────────────────────────────────
    const lower = (s: string) => s.trim().toLowerCase()
    const forbidden = new Set(cfg.prompt_context.forbidden_terms.map((f) => lower(f.term)))
    cfg.prompt_context.approved_glossary.forEach((g, i) => {
      if (forbidden.has(lower(g.term))) {
        issue(['prompt_context', 'approved_glossary', i, 'term'], `"${g.term}" is both approved and forbidden`)
      }
    })
    for (const d of duplicates(cfg.prompt_context.approved_glossary.map((g) => lower(g.term)))) {
      issue(['prompt_context', 'approved_glossary'], `duplicate glossary term "${d}"`)
    }
    // The vertical's own prompt text must pass the checks generated content has to pass.
    const p = cfg.prompt_context
    const ownText: [(string | number)[], string][] = [
      [['identity', 'regulatory_framework'], cfg.identity.regulatory_framework],
      [['prompt_context', 'industry_context_summary'], p.industry_context_summary],
      [['prompt_context', 'tone_profile'], [p.tone_profile.summary, ...p.tone_profile.do, ...p.tone_profile.avoid].join('\n')],
      ...p.approved_glossary.map((g, i): [(string | number)[], string] => [['prompt_context', 'approved_glossary', i], `${g.term}: ${g.definition}`]),
      ...p.example_scenarios.map((e, i): [(string | number)[], string] => [['prompt_context', 'example_scenarios', i], `${e.title}\n${e.situation}\n${e.expected_handling}`]),
      ...Object.entries(p.task_examples).map(([k, v]): [(string | number)[], string] => [['prompt_context', 'task_examples', k], v.join('\n')]),
      ...p.vertical_prompts.map((v, i): [(string | number)[], string] => [['prompt_context', 'vertical_prompts', i], `${v.title}\n${v.purpose}\n${v.task}\n${v.user}`]),
      ...cfg.compliance_export_formats.map((f, i): [(string | number)[], string] => [['compliance_export_formats', i, 'regulation_refs'], f.regulation_refs.join('\n')]),
    ]
    const forbiddenTerms = p.forbidden_terms.map((f) => f.term)
    for (const [path, content] of ownText) {
      for (const term of findTerms(forbiddenTerms, content)) {
        issue(path, `uses the forbidden term "${term}"; generated content built from this text would be rejected`)
      }
      for (const c of findCitations(content)) {
        if (!citationInSources(c, cfg.identity.regulatory_sources)) {
          issue(path, `cites "${c.raw}", which is outside identity.regulatory_sources`)
        }
      }
    }
    if (base) {
      for (const [key, forms] of Object.entries({ ...base.concepts, ...base.extensions })) {
        for (const form of [forms.singular, forms.plural]) {
          if (forbidden.has(lower(form))) {
            issue(['prompt_context', 'forbidden_terms'], `"${form}" is forbidden but is this vertical's own term for "${key}"`)
          }
        }
      }
    }
  })

export type VerticalConfig = z.infer<typeof VerticalConfig>

/** One customer: which vertical it runs, and what it calls things differently. */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date, YYYY-MM-DD')

/**
 * One of the customer's establishments, for a regulator that has records kept
 * per establishment, and the job sites whose cases go on its log. A site is
 * listed with how long it is expected to run, because the rule may turn on
 * that: under 29 CFR 1904.30 an establishment expected to operate for a year
 * or longer keeps its own log, and short-term ones may share one.
 */
const Establishment = z.strictObject({
  id,
  /** As it heads the log and the summary. */
  name: text,
  street: text,
  city: text,
  state: z.string().regex(/^[A-Z]{2}$/, 'must be a two-letter state code'),
  zip: z.string().regex(/^\d{5}(-\d{4})?$/, 'must be a ZIP code'),
  naics_code: z.string().regex(/^\d{6}$/, 'must be a six-digit NAICS code'),
  industry_description: text,
  /** Who owns it, as an electronic submission asks. */
  ownership: z.enum(['private', 'state_government', 'local_government']).default('private'),
  /** The employer identification number, where a submission asks for it. */
  ein: z.string().regex(/^\d{2}-?\d{7}$/, 'must be a nine-digit EIN').optional(),
  /**
   * `own`: this establishment keeps its own log (a fixed location, an office or yard, or one site).
   * `short_term_sites`: one log for several sites, each expected to run less than a year.
   */
  log: z.enum(['own', 'short_term_sites']),
  job_sites: z
    .array(z.strictObject({ name: text, expected: z.enum(['year_or_longer', 'under_a_year']), started_on: day.optional() }))
    .default([]),
})
export type Establishment = z.infer<typeof Establishment>

export const TenantConfig = z.strictObject({
  tenant_id: id,
  vertical_id: id,
  display_name: text,
  product_name: text,
  /** The name of the software's provider, printed where a document says who did not verify it. The product name is printed when this is left out. */
  provider_name: text.optional(),
  locale: localeCode.optional(),
  /** The time zone times are printed in and days are counted in, e.g. "America/Chicago". UTC when left out. */
  time_zone: z.string().refine(isTimeZone, TIME_ZONE_RULE).optional(),
  /** What this customer calls its governing rulebook, e.g. its title and edition. */
  rulebook_name: text.optional(),
  /** Features switched on for this customer alone, e.g. an export still in pilot. */
  enabled_features: z.array(id).default([]),
  /** locale → term key → forms. Keys must exist in the vertical. */
  terminology_overrides: z.record(localeCode, z.record(id, TermForms)).default({}),
  /**
   * family → this customer's own period, where its procedure differs from the vertical's schedule. Allowed only for a
   * family whose period on the schedule is the customer's own procedure (one that gives regulatory_floor); the
   * regulation's floor itself cannot be restated here.
   */
  record_retention_overrides: z.record(id, z.strictObject({ minimum: text, authority: text.optional(), keep_for: text.optional() })).default({}),
  /** The customer's establishments, where its regulator has records kept per establishment. */
  establishments: z.array(Establishment).default([]),
  /**
   * Reminders by email and text. Left out, none are sent. A stop goes at once,
   * whatever the hour; a reminder of something coming due goes only between
   * the hours given, in the company's time zone.
   */
  reminders: z
    .strictObject({
      /** How many days before a due date a reminder goes, e.g. [30, 7, 1]; one more goes once it is past due. */
      due_days: z.array(z.number().int().min(0).max(365)).min(1).max(6).default([30, 7, 1]),
      send_from_hour: z.number().int().min(0).max(23).default(7),
      send_until_hour: z.number().int().min(1).max(24).default(18),
    })
    .optional(),
}).superRefine((t, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message })
  if (t.reminders && t.reminders.send_from_hour >= t.reminders.send_until_hour) issue(['reminders', 'send_until_hour'], 'reminders are sent from one hour until a later one')
  if (t.reminders && new Set(t.reminders.due_days).size !== t.reminders.due_days.length) issue(['reminders', 'due_days'], 'each number of days is listed once')
  const ids = new Set<string>()
  const sites = new Map<string, string>()
  t.establishments.forEach((e, i) => {
    if (ids.has(e.id)) issue(['establishments', i, 'id'], `"${e.id}" is listed twice`)
    ids.add(e.id)
    e.job_sites.forEach((site, j) => {
      const key = site.name.trim().toLowerCase()
      if (sites.has(key)) issue(['establishments', i, 'job_sites', j, 'name'], `"${site.name}" is already on the log of "${sites.get(key)}"; a site's cases go on one log`)
      sites.set(key, e.id)
    })
    if (e.log === 'short_term_sites') {
      e.job_sites.forEach((site, j) => {
        if (site.expected === 'year_or_longer') issue(['establishments', i, 'job_sites', j, 'expected'], `"${site.name}" is expected to run a year or longer, so it keeps its own log, not the log of short-term sites`)
      })
    } else if (e.job_sites.length > 1) {
      issue(['establishments', i, 'job_sites'], `an establishment with its own log is one place; list each of ${e.job_sites.map((s) => `"${s.name}"`).join(', ')} as its own establishment, or put the short-term ones on a log of short-term sites`)
    }
  })
})
export type TenantConfig = z.infer<typeof TenantConfig>
