import type { TenantConfig } from '../../src/config/schema.ts'
import type { Db } from '../../src/db/client.ts'
import { syncTenant, syncVertical } from '../../src/db/sync.ts'
import type { Raster } from '../../src/export/png.ts'
import { initPlatform } from '../../src/startup.ts'

/**
 * Invented records for tests. Every person, company, crane and number here is
 * made up; none is taken from any customer.
 */

const owner = { tenant_id: 'example_contractor', vertical_id: 'construction' }

/** The moment every sample export is "printed": 9:00 in the morning in Chicago on 15 December 2026. */
export const PRINTED_AT = new Date('2026-12-15T15:00:00Z')

// ── Toolbox talk sign-ins ────────────────────────────────────────────────────

export const signIns = [
  { id: 'si-1', ...owner, briefing_date: '2026-12-01', worker_name: 'Alex Sample', worker_number: 'E-1001', job: 'TC-101', worksite: 'Harbor Street Tower', crew: 'Sample, Example', submitted_at: '2026-12-01T12:02:11.482913+00:00' },
  { id: 'si-2', ...owner, briefing_date: '2026-12-01', worker_name: 'Jordan Example', worker_number: 'E-1002', job: 'TC-101', worksite: 'Harbor Street Tower', crew: 'Sample, Example', submitted_at: '2026-12-01T12:03:40.12+00:00' },
  // Quotes and a line break inside cells, and two sign-ins a millionth of a second apart. Times are written as the database gives them back.
  { id: 'si-3', ...owner, briefing_date: '2026-12-02', worker_name: 'Riley "Rigger" Placeholder', worker_number: 'E-1003', job: 'MC-204', worksite: 'Riverside Rooftop Lift', crew: 'Placeholder\nTestcase', submitted_at: '2026-12-02T11:58:03.000501+00:00' },
  { id: 'si-4', ...owner, briefing_date: '2026-12-02', worker_name: 'Casey Testcase', worker_number: null, job: null, worksite: null, crew: null, submitted_at: '2026-12-02T11:58:03.0005+00:00' },
  { id: 'si-5', ...owner, briefing_date: '2026-12-03', worker_name: 'José Ñandú-Example', worker_number: 'E-1005', job: 'TC-102', worksite: 'South Pier Tower', crew: 'Ñandú-Example', submitted_at: '2026-12-03T12:10:00+00:00' },
]

export const briefings = [
  {
    id: 'br-1',
    ...owner,
    briefing_date: '2026-12-01',
    published: true,
    intro: 'Cold morning: ice on the mast ladder. Three points of contact.',
    items: [
      { kind: 'rule', reference: 'Lift Manual 4.2', title: 'Wind limits', text: 'Stop lifting when the anemometer reads the manufacturer\'s limit, and weathervane the jib.' },
      { kind: 'safety_topic', reference: null, title: 'Tag lines', text: 'Every load that can swing gets a tag line. Nobody under the load.' },
    ],
    approved_by: 'Morgan Director',
    approved_at: '2026-12-01T11:30:00+00:00',
  },
  { id: 'br-2', ...owner, briefing_date: '2026-12-02', published: true, intro: null, items: [{ kind: 'near_miss', reference: null, title: 'Hook block brushed a column', text: 'Stopped by the signal person before contact. Hold the slew until the tag line is manned.' }], approved_by: 'Morgan Director', approved_at: '2026-12-02T11:20:00+00:00' },
  { id: 'br-3', ...owner, briefing_date: '2026-12-04', published: false, intro: 'Draft for Friday.', items: [], approved_by: null, approved_at: null },
]

/** A made-up signature: a wavy line, different for each seed. */
export function scribble(seed: number): Raster {
  const width = 600
  const height = 200
  const rgba = new Uint8Array(width * height * 4)
  for (let x = 40; x < 560; x++) {
    const y = Math.round(100 + 55 * Math.sin((x + seed * 37) / 28) * Math.cos(x / (90 + seed * 11)))
    for (let dy = -3; dy <= 3; dy++) {
      const i = ((y + dy) * width + x) * 4
      rgba[i] = 20
      rgba[i + 1] = 24
      rgba[i + 2] = 60
      // Solid in the middle of the stroke, fading at its edges: the faintest ring is too pale to count as ink.
      rgba[i + 3] = Math.abs(dy) === 3 ? 40 : Math.abs(dy) === 2 ? 110 : 255
    }
  }
  return { width, height, rgba }
}

export const otherCompany = { tenant_id: 'other_contractor', vertical_id: 'construction', display_name: 'Other Crane Service', product_name: 'Crane Safety Ops' }

/**
 * Invented training records, written with fixed ids and times so an export of
 * them is the same every run. The times sit on the edges of 1 and 2 December
 * 2026 in Chicago (midnight there is 06:00 UTC), to prove where a day starts
 * and ends.
 */
export const TRAINING_SEED = `
insert into worker (id, tenant_id, vertical_id, worker_number, display_name, role_label, worksite_label, hire_date, created_at) values
  ('11111111-0000-4000-8000-000000000001', 'example_contractor', 'construction', 'E-1001', 'Alex Sample',       'Crane operator', 'Harbor Street Tower', '2019-04-01', '2026-11-15T15:00:00Z'),
  ('11111111-0000-4000-8000-000000000002', 'example_contractor', 'construction', 'E-1002', 'Jordan Example',    'Rigger',         'Harbor Street Tower', '2021-08-16', '2026-12-01T06:00:00Z'),
  ('11111111-0000-4000-8000-000000000003', 'example_contractor', 'construction', 'E-1003', 'Riley Placeholder', 'Signal person',  'South Pier Tower',    null,         '2026-12-03T05:59:59.999Z'),
  ('11111111-0000-4000-8000-000000000004', 'example_contractor', 'construction', 'E-1004', 'Casey Testcase',    null,             null,                  null,         '2026-12-03T06:00:00Z'),
  ('11111111-0000-4000-8000-000000000009', 'other_contractor',   'construction', 'E-1001', 'Sam Elsewhere',     'Crane operator', 'Their Yard',          null,         '2026-12-01T18:00:00Z');

insert into training_module (id, tenant_id, vertical_id, module_code, title, summary, status, approved_by, approved_at, source_sop_reference, regulatory_citations, passing_threshold, recertification_interval_days, version, created_at) values
  ('aaaaaaaa-0000-4000-8000-000000000001', 'example_contractor', 'construction', 'LFT-101', 'Load Charts',        'Reading the chart for the configuration in use.', 'approved', 'Morgan Director', '2026-10-02T14:00:00Z', 'Lift Manual 3.1', '{"29 CFR 1926.1417(c)"}', 80, 365,  1, '2026-10-01T12:00:00Z'),
  ('aaaaaaaa-0000-4000-8000-000000000002', 'example_contractor', 'construction', 'LFT-102', 'Hand Signals',       null,                                              'approved', 'Morgan Director', '2026-10-02T14:05:00Z', 'Lift Manual 5.2', '{}',                       80, null, 1, '2026-10-01T12:30:00Z'),
  ('aaaaaaaa-0000-4000-8000-000000000009', 'other_contractor',   'construction', 'LFT-101', 'Their Own Module',   null,                                              'approved', 'Someone Else',    '2026-10-02T14:00:00Z', 'Their manual 1',  '{}',                       70, null, 1, '2026-10-01T12:00:00Z');
insert into training_module_version (module_id, version, tenant_id, published_at, content)
  select id, 1, tenant_id, approved_at, training_module_content(id) from training_module;

insert into completion_record (id, tenant_id, vertical_id, record_kind, worker_id, worker_number, worker_name, module_id, module_version, completed_on, score, passed, exam_code, instructor_name, instructor_number, signed_name, signed_at, notes, created_at) values
  ('cccccccc-0000-4000-8000-000000000001', 'example_contractor', 'construction', 'module_completion', '11111111-0000-4000-8000-000000000001', 'E-1001', 'Alex Sample',       'aaaaaaaa-0000-4000-8000-000000000001', 1,    '2026-11-30', 70,   false, null,          null,             null,  null,             null,                    null,                                     '2026-11-30T21:00:00Z'),
  ('cccccccc-0000-4000-8000-000000000002', 'example_contractor', 'construction', 'module_completion', '11111111-0000-4000-8000-000000000001', 'E-1001', 'Alex Sample',       'aaaaaaaa-0000-4000-8000-000000000001', 1,    '2026-12-01', 92,   true,  null,          null,             null,  'Alex Sample',    '2026-12-01T20:00:00Z', 'Retest after "coaching", passed.',       '2026-12-01T20:00:00Z'),
  ('cccccccc-0000-4000-8000-000000000003', 'example_contractor', 'construction', 'exam',              '11111111-0000-4000-8000-000000000002', 'E-1002', 'Jordan Example',    null,                                   null, '2026-12-02', 88,   true,  'ANNUAL-2026', 'Pat Supervisor', 'I-7', 'Jordan Example', '2026-12-02T22:15:00Z', null,                                     '2026-12-02T22:15:00Z'),
  ('cccccccc-0000-4000-8000-000000000004', 'example_contractor', 'construction', 'module_completion', '11111111-0000-4000-8000-000000000003', 'E-1003', 'Riley Placeholder', 'aaaaaaaa-0000-4000-8000-000000000002', 1,    '2026-12-03', null, null,  null,          null,             null,  null,             null,                    null,                                     '2026-12-03T15:00:00Z'),
  ('cccccccc-0000-4000-8000-000000000005', 'example_contractor', 'construction', 'exam',              '11111111-0000-4000-8000-000000000001', 'E-1001', 'Alex Sample',       null,                                   null, '2026-11-30', 81,   true,  'ANNUAL-2026', 'Pat Supervisor', 'I-7', 'Alex Sample',    '2026-11-30T22:00:00Z', null,                                     '2026-11-30T22:00:00Z'),
  ('cccccccc-0000-4000-8000-000000000009', 'other_contractor',   'construction', 'module_completion', '11111111-0000-4000-8000-000000000009', 'E-1001', 'Sam Elsewhere',     'aaaaaaaa-0000-4000-8000-000000000009', 1,    '2026-12-01', 99,   true,  null,          null,             null,  'Sam Elsewhere',  '2026-12-01T19:00:00Z', null,                                     '2026-12-01T19:00:00Z');
insert into completion_record_module (completion_id, element_index, module_id, module_version) values
  ('cccccccc-0000-4000-8000-000000000003', 0, 'aaaaaaaa-0000-4000-8000-000000000001', 1),
  ('cccccccc-0000-4000-8000-000000000003', 1, 'aaaaaaaa-0000-4000-8000-000000000002', 1),
  ('cccccccc-0000-4000-8000-000000000005', 0, 'aaaaaaaa-0000-4000-8000-000000000001', 1);

insert into audit_event (id, tenant_id, vertical_id, occurred_at, actor_label, event, target) values
  ('eeeeeeee-0000-4000-8000-000000000001', 'example_contractor', 'construction', '2026-12-01T05:59:59.999Z', 'Morgan Director',   'module.approved',    'LFT-101 v1'),
  ('eeeeeeee-0000-4000-8000-000000000002', 'example_contractor', 'construction', '2026-12-01T06:00:00Z',     'Alex Sample',       'completion.signed',  'LFT-101 v1'),
  ('eeeeeeee-0000-4000-8000-000000000003', 'example_contractor', 'construction', '2026-12-03T05:59:59.999Z', 'Jordan Example',    'exam.signed',        'ANNUAL-2026'),
  ('eeeeeeee-0000-4000-8000-000000000004', 'example_contractor', 'construction', '2026-12-03T06:00:00Z',     'Riley Placeholder', 'completion.started', 'LFT-102 v1'),
  ('eeeeeeee-0000-4000-8000-000000000009', 'other_contractor',   'construction', '2026-12-01T18:30:00Z',     'Sam Elsewhere',     'completion.signed',  'LFT-101 v1');
`

/** Puts both companies and the invented training records into an empty database. */
export async function seedTrainingRecords(db: Db): Promise<void> {
  const company = initPlatform({ verticalsDir: 'verticals', tenantFile: 'tenants/example-construction.json' })
  await syncVertical(db, company.vertical)
  await syncTenant(db, company.tenant)
  await syncTenant(db, otherCompany as TenantConfig)
  await db.exec(TRAINING_SEED)
}
