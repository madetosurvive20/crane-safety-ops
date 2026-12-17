import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { VerticalConfig } from '../src/config/schema.ts'
import { findTerms } from '../src/config/textchecks.ts'
import { initPlatform } from '../src/startup.ts'

/** Boots the platform for a tenant described inline, exactly as a tenant file would. */
export function boot(tenant: Record<string, unknown>) {
  const file = join(mkdtempSync(join(tmpdir(), 'tenant-')), 'tenant.json')
  writeFileSync(file, JSON.stringify(tenant))
  return initPlatform({ verticalsDir: 'verticals', tenantFile: file })
}

export const shippedVerticalIds = () => readdirSync('verticals').filter((f) => f.endsWith('.json')).map((f) => f.replace('.json', '')).sort()

/** Distinctive terms of every other shipped vertical found in `text`. Empty means no leakage. */
export function leaks(own: VerticalConfig, all: ReadonlyMap<string, VerticalConfig>, text: string): string[] {
  const foreign = [...all.values()].filter((v) => v.identity.vertical_id !== own.identity.vertical_id).flatMap((v) => v.prompt_context.distinctive_terms)
  return findTerms(foreign, text)
}

export const fallProtectionSop = () => {
  const [title, ...rest] = readFileSync('tests/fixtures/fall-protection-sop.md', 'utf8').split('\n')
  return { reference: 'SSP-07 rev 3', title: 'Site Safety Plan, Section 7: Fall Protection', text: rest.join('\n').trim(), heading: title }
}

/** A fall with an overnight hospital stay and days away: every field the federal forms ask for. */
export const sampleFall = {
  title: 'Fall from stepladder at level 3 east stair',
  occurred_at: '2026-03-12T10:40:00',
  category: 'fall',
  severity: 'serious_injury_or_fatality',
  job_site: 'Harbor Street Medical Office Building',
  location_detail: 'Level 3, east stair landing',
  description: 'The stepladder shifted on a wet landing while the craft worker was fastening a conduit strap overhead, and he fell about 5 feet to the landing.',
  foreman: 'R. Alvarez',
  employee_name: 'Jordan Example',
  job_title: 'Electrician',
  activity_before: 'Standing on the fourth step of a 6-foot stepladder fastening a conduit strap to the ceiling.',
  injury_description: 'Fractured left wrist and bruised left hip',
  harmful_object: 'Concrete stair landing',
  injury_type: 'injury',
  days_away: 12,
  days_restricted: 20,
  fatality: false,
  hospitalized_overnight: true,
  amputation: false,
  loss_of_eye: false,
  treated_in_emergency_room: true,
  physician_name: 'Dr. A. Sample',
  treatment_facility: 'Harbor General Hospital',
  treatment_facility_address: '100 Example Avenue, Springfield, IL 62701',
  time_began_work: '06:30',
  event_time_unknown: false,
  employee_street: '12 Sample Street',
  employee_city: 'Springfield',
  employee_state: 'IL',
  employee_zip: '62701',
  employee_date_of_birth: '1988-07-04',
  employee_date_hired: '2021-05-17',
  employee_sex: 'male',
  privacy_case: false,
} as const

export const exportOptions = {
  year: 2026,
  establishment_id: 'harbor_street',
  completed_by: { name: 'Sam Reviewer', title: 'Safety Director', phone: '555-0100' },
  generated_on: '2026-03-13',
}
