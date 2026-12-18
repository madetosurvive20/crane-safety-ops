import { mkdtempSync, readFileSync, writeFileSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { memoryDb } from '../src/db/client.ts'
import { MigrationError, migrateDown, migrateUp, migrationStatus, readMigrations } from '../src/db/migrate.ts'
import { MIGRATIONS, count, objects, platformDb } from './db-support.ts'

describe('schema migrations are reversible', () => {
  it('has an undo file for every migration', () => {
    expect(readMigrations(MIGRATIONS).map((m) => `${m.version}_${m.name}`)).toEqual(['0001_tenants_and_verticals', '0002_training', '0003_incidents', '0004_tenant_isolation', '0005_briefings_and_certification', '0006_certification_evidence_detail', '0007_equipment_records', '0008_crane_assignments', '0009_app_accounts', '0010_field_records', '0011_lift_planning', '0012_briefings_and_actions', '0013_ai_record', '0014_setups_and_devices', '0015_designation_record', '0016_names_and_evidence', '0017_device_fitment', '0018_setup_figures', '0019_action_photos', '0020_certification_documents', '0021_reminders', '0022_entry_receipts'])
    const dir = mkdtempSync(join(tmpdir(), 'mig-'))
    writeFileSync(join(dir, '0001_only_forward.up.sql'), 'create table x (id int);')
    expect(() => readMigrations(dir)).toThrow(/has no undo file/)
  })
  it('goes up, all the way back down to an empty database, and up again', async () => {
    const db = await memoryDb()
    const empty = await objects(db)
    expect(await migrateUp(db, MIGRATIONS)).toHaveLength(22)
    const full = await objects(db)
    expect(full.length).toBeGreaterThan(25)
    expect(await migrateUp(db, MIGRATIONS)).toEqual([])
    expect(await migrateDown(db, MIGRATIONS, 22)).toEqual(['0022_entry_receipts', '0021_reminders', '0020_certification_documents', '0019_action_photos', '0018_setup_figures', '0017_device_fitment', '0016_names_and_evidence', '0015_designation_record', '0014_setups_and_devices', '0013_ai_record', '0012_briefings_and_actions', '0011_lift_planning', '0010_field_records', '0009_app_accounts', '0008_crane_assignments', '0007_equipment_records', '0006_certification_evidence_detail', '0005_briefings_and_certification', '0004_tenant_isolation', '0003_incidents', '0002_training', '0001_tenants_and_verticals'])
    expect(await objects(db)).toEqual(empty)
    expect((await migrationStatus(db, MIGRATIONS)).every((m) => !m.applied)).toBe(true)
    await migrateUp(db, MIGRATIONS)
    expect(await objects(db)).toEqual(full)
  })
  it('undoes one step at a time, leaving the earlier tables and their rows alone', async () => {
    const db = await platformDb()
    await db.exec("insert into vertical (vertical_id, industry_name) values ('v', 'V'); insert into tenant (tenant_id, vertical_id, display_name) values ('t', 'v', 'T')")
    // The newest first, and on its own: the tables it added go, with their rules, and nothing older is touched.
    const newest = await objects(db)
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0022_entry_receipts'])
    const noReceipts = await objects(db)
    expect(newest.filter((o) => !noReceipts.includes(o))).toEqual(['table public.entry_receipt'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0021_reminders'])
    const noReminders = await objects(db)
    expect(noReceipts.filter((o) => !noReminders.includes(o))).toEqual(['table public.contact_detail', 'table public.reminder_attempt', 'table public.reminder_message'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0020_certification_documents'])
    const noDocuments = await objects(db)
    expect(noReminders.filter((o) => !noDocuments.includes(o))).toEqual(['function document_matches_note', 'table public.certification_document'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0019_action_photos'])
    const noActionPhotos = await objects(db)
    expect(noDocuments.filter((o) => !noActionPhotos.includes(o))).toEqual(['table public.action_photo'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0018_setup_figures'])
    const noFigures = await objects(db)
    expect(noActionPhotos.filter((o) => !noFigures.includes(o))).toEqual(['table public.crane_setup_figures'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0017_device_fitment'])
    const noFitment = await objects(db)
    expect(noFigures.filter((o) => !noFitment.includes(o))).toEqual(['table public.device_fitment'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0016_names_and_evidence'])
    const noEvidence = await objects(db)
    expect(noFitment.filter((o) => !noEvidence.includes(o))).toEqual(['function account_name_kept', 'function name_key', 'table public.designation_evidence'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0015_designation_record'])
    const noEnds = await objects(db)
    expect(noEvidence.filter((o) => !noEnds.includes(o))).toEqual(['table public.designation_end'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0014_setups_and_devices'])
    const noSetups = await objects(db)
    expect(noEnds.filter((o) => !noSetups.includes(o))).toEqual(['table public.crane_setup', 'table public.crane_setup_end', 'table public.device_fault', 'table public.device_fault_update'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0013_ai_record'])
    const noAi = await objects(db)
    expect(noSetups.filter((o) => !noAi.includes(o))).toEqual(['table public.ai_decision', 'table public.ai_image', 'table public.ai_output'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0012_briefings_and_actions'])
    const noBriefings = await objects(db)
    expect(noAi.filter((o) => !noBriefings.includes(o))).toEqual([
      'table public.action_item', 'table public.action_update', 'table public.lift_briefing', 'table public.lift_briefing_refusal', 'table public.lift_briefing_sign_in',
    ])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0011_lift_planning'])
    const noLifts = await objects(db)
    expect(noBriefings.filter((o) => !noLifts.includes(o))).toEqual(['table public.lift_plan', 'table public.lift_plan_approval', 'table public.load_chart', 'table public.load_chart_check', 'table public.load_chart_row'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0010_field_records'])
    const noField = await objects(db)
    expect(noLifts.filter((o) => !noField.includes(o))).toEqual(['table public.crane_tag', 'table public.crane_tag_clearance', 'table public.crane_wind_limit', 'table public.record_photo', 'table public.wind_reading'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0009_app_accounts'])
    const noAccounts = await objects(db)
    expect(noField.filter((o) => !noAccounts.includes(o))).toEqual(['table public.app_account', 'table public.app_session'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0008_crane_assignments'])
    const noAssignments = await objects(db)
    expect(noAccounts.filter((o) => !noAssignments.includes(o))).toEqual(['table public.crane_assignment', 'table public.crane_assignment_cancellation'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0007_equipment_records'])
    const all = await objects(db)
    expect(noAssignments.filter((o) => !all.includes(o))).toEqual(['table public.equipment', 'table public.equipment_assembly', 'table public.equipment_inspection'])
    expect(all.filter((o) => !newest.includes(o))).toEqual([])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0006_certification_evidence_detail'])
    const before = await objects(db)
    expect(all.filter((o) => !before.includes(o))).toEqual(['table public.certification_evidence_detail'])
    expect(await migrateDown(db, MIGRATIONS, 1)).toEqual(['0005_briefings_and_certification'])
    const without = await objects(db)
    expect(before.filter((o) => !without.includes(o))).toEqual([
      'function keeps_medical_records', 'function record_hash', 'function seal_is_kept', 'function seal_record', 'function sealed_record_hashes', 'function written_once',
      'table public.briefing', 'table public.briefing_attendance', 'table public.certificate', 'table public.certification_amendment', 'table public.certification_attachment',
      'table public.certification_decision', 'table public.certification_evidence', 'table public.certification_holder', 'table public.designation',
      'table public.medical_examination', 'table public.medical_examination_result', 'table public.record_seal',
    ])
    expect(without.filter((o) => !before.includes(o))).toEqual([])
    expect(await migrateDown(db, MIGRATIONS, 2)).toEqual(['0004_tenant_isolation', '0003_incidents'])
    expect(await count(db, 'tenant')).toBe(1)
    expect((await objects(db)).some((o) => o.includes('incident_record'))).toBe(false)
    expect((await objects(db)).some((o) => o.includes('training_module'))).toBe(true)
  })
  it('makes designations write-once and sealed, carrying an end already written into its own record, and puts it back on undo', async () => {
    const db = await memoryDb()
    await migrateUp(db, MIGRATIONS)
    await migrateDown(db, MIGRATIONS, 8)
    await db.exec(`insert into vertical (vertical_id, industry_name) values ('v', 'V'); insert into tenant (tenant_id, vertical_id, display_name) values ('t', 'v', 'T');
      insert into designation (id, tenant_id, vertical_id, kind, person_name, designated_on, ended_on, ended_by, recorded_by)
        values ('00000000-0000-4000-8000-000000000001', 't', 'v', 'k', 'Pat', '2026-01-01', '2026-06-01', 'Sam', 'Sam'),
               ('00000000-0000-4000-8000-000000000002', 't', 'v', 'k', 'Lou', '2026-01-01', null, null, 'Sam')`)
    await migrateUp(db, MIGRATIONS)
    const ends = await db.query<{ designation_id: string; ended_on: string; reason: string; recorded_by: string }>('select designation_id::text, ended_on::text, reason, recorded_by from designation_end')
    expect(ends).toEqual([{ designation_id: '00000000-0000-4000-8000-000000000001', ended_on: '2026-06-01', reason: 'Ended before end records were kept.', recorded_by: 'Sam' }])
    // Both designations and the carried-over end are sealed, in the order they were recorded.
    expect((await db.query<{ table_name: string }>("select table_name from record_seal where tenant_id = 't' order by seq")).map((r) => r.table_name)).toEqual(['designation', 'designation', 'designation_end'])
    await expect(db.exec("update designation set person_name = 'Someone else'")).rejects.toThrow(/A designation record is written once/)
    await expect(db.exec('delete from designation_end')).rejects.toThrow(/A designation end record is written once/)
    expect(await migrateDown(db, MIGRATIONS, 8)).toEqual(['0022_entry_receipts', '0021_reminders', '0020_certification_documents', '0019_action_photos', '0018_setup_figures', '0017_device_fitment', '0016_names_and_evidence', '0015_designation_record'])
    expect(await db.query('select person_name, ended_on::text from designation order by person_name')).toEqual([{ person_name: 'Lou', ended_on: null }, { person_name: 'Pat', ended_on: '2026-06-01' }])
  })
  it('keeps account names distinct and unchanged, refusing a company whose accounts already share one', async () => {
    const db = await memoryDb()
    await migrateUp(db, MIGRATIONS)
    await migrateDown(db, MIGRATIONS, 7)
    const account = (id: number, username: string, name: string) =>
      `insert into app_account (id, tenant_id, username, display_name, role, password_hash, created_by) values ('00000000-0000-4000-8000-00000000000${id}', 't', '${username}', '${name}', 'manager', 'scrypt$x', 'test')`
    await db.exec(`insert into vertical (vertical_id, industry_name) values ('v', 'V'); insert into tenant (tenant_id, vertical_id, display_name) values ('t', 'v', 'T');
      ${account(1, 'pat', 'Pat Lee')}; ${account(2, 'pat2', ' pat  LEE ')}`)
    // Two accounts already share a name: the change stops and names them.
    await expect(migrateUp(db, MIGRATIONS)).rejects.toThrow(/Accounts share a name.*t: Pat Lee \(pat\),  pat  LEE  \(pat2\)/)
    await db.exec("delete from app_account where username = 'pat2'")
    expect(await migrateUp(db, MIGRATIONS)).toEqual(['0016_names_and_evidence', '0017_device_fitment', '0018_setup_figures', '0019_action_photos', '0020_certification_documents', '0021_reminders', '0022_entry_receipts'])
    await expect(db.exec(account(3, 'other', 'PAT lee'))).rejects.toThrow(/app_account_one_name/)
    await expect(db.exec("update app_account set display_name = 'Lou Park' where username = 'pat'")).rejects.toThrow(/An account's name is not changed/)
    await db.exec("update app_account set active = false where username = 'pat'")
    // A closed account keeps its name: nobody new takes it.
    await expect(db.exec(account(4, 'newpat', 'Pat Lee'))).rejects.toThrow(/app_account_one_name/)
    await db.exec(account(5, 'lou', 'Lou Park'))
  })
  it('refuses to continue when a migration was edited after it ran', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-'))
    cpSync(MIGRATIONS, dir, { recursive: true })
    const db = await memoryDb()
    await migrateUp(db, dir)
    const file = join(dir, '0003_incidents.up.sql')
    writeFileSync(file, readFileSync(file, 'utf8') + '\n-- a later edit')
    await expect(migrateUp(db, dir)).rejects.toThrow(MigrationError)
    await expect(migrateDown(db, dir)).rejects.toThrow(/was changed after it was applied/)
  })
})
