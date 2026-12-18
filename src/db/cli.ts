/**
 * Database commands.
 *
 *   DATABASE_URL=…  npm run db -- migrate up | down [steps] | status
 *
 *
 *   DATABASE_URL=…  npm run db -- export records --tenant tenants/x.json --family part243 --from 2026-01-01 --to 2026-12-31 --by "Name, title" --out folder [--user-id account]
 *   DATABASE_URL=…  npm run db -- export format  --tenant tenants/x.json --format id --by "Name, title" --out folder
 *                                   [--from day --to day] [--workers n,n] [--equipment n,n] [--user-id account] [--medical-results] [--options '{…}']
 *   DATABASE_URL=…  npm run db -- seal verify    --tenant tenants/x.json [--user-id account]
 *
 *   DATABASE_URL=…  npm run db -- backup make    --by "Name, title" --out folder
 *                   npm run db -- backup verify  folder [--manifest-sha256 hex]
 *   DATABASE_URL=…  npm run db -- backup restore folder [--manifest-sha256 hex]
 *
 *   DATABASE_URL=…  npm run db -- reminders preview --tenant tenants/x.json
 *   DATABASE_URL=…  npm run db -- reminders send    --tenant tenants/x.json
 *
 * DATABASE_URL is the database of crane-safety-ops.
 *
 * "export records" writes one family of the tenant's retention schedule, for
 * the days given, into a folder of its own: a CSV for each table and a
 * manifest with the hash of each. The export is written down in the database
 * before any file is written.
 *
 * "export format" produces one of the vertical's export formats from the
 * records the platform holds: briefing sign-ins for a period, certification
 * files, crane records. --user-id is the
 * account of the person asking; the results of medical examinations are read
 * (--medical-results) only for an account designated to keep medical records.
 *
 * "seal verify" re-does the arithmetic of the tenant's chain of sealed
 * records and lists every record that no longer agrees with it.
 *
 * "backup make" reads the whole database at one moment into a folder of its
 * own (see src/db/backup.ts), documents and photos included, and prints the
 * SHA-256 of its manifest: write that down somewhere other than beside the
 * backup. "backup verify" checks a backup folder against its manifest, and
 * the manifest against that hash, without a database. "backup restore" puts a
 * backup into an empty database migrated to the backup's migrations, then
 * counts every table again and re-does every company's chain of seals; it
 * exits with an error unless all of it agrees. Run "make" and "restore" as
 * the account that owns the tables (the one that runs the migrations).
 *
 * "reminders send" does what the app does every few minutes: works out the
 * reminders the records call for, writes each down, sends it by the services
 * the environment sets up (see src/notify/senders.ts) and writes down what
 * came of it. Run it from a scheduled job where the app's own timer is off
 * (REMINDER_MINUTES=0). "reminders preview" says what would be sent, and to
 * whom, and who cannot be reached, without writing or sending anything.
 */
import { join, resolve } from 'node:path'
import { ExportError } from '../compliance/adapter.ts'
import { ADAPTERS } from '../compliance/registry.ts'
import { folderProblem, writeExportFiles } from '../export/folder.ts'
import { initPlatform } from '../startup.ts'
import { RestoreRefused, backupProblems, makeBackup, restoreBackup } from './backup.ts'
import { readBackupFolder, writeBackupFolder } from './backup-folder.ts'
import { sendersFromEnv } from '../notify/senders.ts'
import { runReminders } from './reminders.ts'
import { type Db, connect } from './client.ts'
import { migrateDown, migrateUp, migrationStatus } from './migrate.ts'
import { StoreRefusal, exportHeld } from './exports.ts'
import { verifySeal } from './held.ts'
import { exportRecordFamily } from './records.ts'

const MIGRATIONS = resolve('db/migrations')
const [area, action, ...rest] = process.argv.slice(2)
const flag = (name: string): string | undefined => {
  const i = rest.indexOf(`--${name}`)
  return i >= 0 ? rest[i + 1] : undefined
}
const need = (name: string, value: string | undefined): string => {
  if (!value) fail(`${name} is required.`)
  return value!
}
function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

/** A backup folder read and checked; exits when it is not to be trusted. */
function checkedBackup(folder: string, restoring = false) {
  const read = readBackupFolder(folder)
  const { manifest, problems } = backupProblems(read.files)
  if (read.extra.length) problems.push(`the folder holds ${read.extra.join(', ')}, which the manifest does not name`)
  const expected = flag('manifest-sha256')?.toLowerCase()
  if (expected && expected !== read.manifest_sha256) problems.push(`manifest.json hashes to ${read.manifest_sha256 ?? 'nothing'}, and the SHA-256 written down for this backup is ${expected}`)
  if (manifest) {
    console.log(`Backup made ${manifest.made_at} by ${manifest.made_by}: ${manifest.tables.length} tables, ${manifest.tables.reduce((n, t) => n + t.rows, 0)} rows, at migration ${manifest.migrations.at(-1) ?? 'none'}.`)
    console.log(`manifest.json SHA-256 ${read.manifest_sha256}${expected ? (expected === read.manifest_sha256 ? ', as written down.' : '.') : ' (no --manifest-sha256 given to check it against).'}`)
  }
  for (const p of problems) console.log(`  problem: ${p}`)
  if (!manifest || problems.length) fail(`The backup in ${folder} is not to be trusted.${restoring ? ' Nothing was restored.' : ''}`)
  return read.files
}

let target: Db | undefined
try {
  if (area === 'backup' && action === 'verify') {
    checkedBackup(resolve(need('the backup folder', rest[0])))
    console.log('Every file is the file the backup wrote, with the rows the manifest gives.')
    process.exit(0)
  }
  target = await connect(need('DATABASE_URL', process.env.DATABASE_URL))
  if (area === 'migrate') {
    if (action === 'up') console.log((await migrateUp(target, MIGRATIONS)).map((m) => `applied ${m}`).join('\n') || 'Nothing to apply.')
    else if (action === 'down') console.log((await migrateDown(target, MIGRATIONS, Number(rest[0] ?? 1))).map((m) => `undone ${m}`).join('\n') || 'Nothing to undo.')
    else if (action === 'status') for (const m of await migrationStatus(target, MIGRATIONS)) console.log(`${m.applied ? 'applied' : 'pending'}  ${m.migration}`)
    else fail('Use: migrate up | down [steps] | status')
  } else if (area === 'seal') {
    if (action !== 'verify') fail('Use: seal verify --tenant file [--user-id account]')
    const platform = initPlatform({ verticalsDir: resolve('verticals'), tenantFile: resolve(need('--tenant', flag('tenant'))) })
    const check = await verifySeal(target, { tenant_id: platform.tenant.tenant_id, user_id: flag('user-id') })
    console.log(`${check.sealed_records} sealed record(s) for ${platform.tenant.display_name}.`)
    for (const p of check.problems) console.log(`  ${p.problem}: ${p.table.replaceAll('_', ' ')} ${p.record_id}`)
    console.log(check.problems.length ? `${check.problems.length} record(s) do not agree with the seal.` : 'Every record checked agrees with the seal, and every link follows from the one before.')
    if (check.problems.length) process.exitCode = 1
  } else if (area === 'export') {
    if (action !== 'records' && action !== 'format') fail('Use: export records … or export format … (see the top of src/db/cli.ts)')
    const platform = initPlatform({ verticalsDir: resolve('verticals'), tenantFile: resolve(need('--tenant', flag('tenant'))) })
    const by = need('--by', flag('by'))
    const list = (name: string): string[] | undefined => flag(name)?.split(',').map((v) => v.trim()).filter(Boolean)
    const request = { family: flag('family') ?? '', from: flag('from') ?? '', to: flag('to') ?? '', exported_by: by, ...(flag('user-id') ? { user_id: flag('user-id') } : {}) }
    if (action === 'records') for (const name of ['family', 'from', 'to']) need(`--${name}`, flag(name))
    let options: Record<string, unknown> | undefined
    try {
      options = flag('options') ? (JSON.parse(flag('options')!) as Record<string, unknown>) : undefined
    } catch {
      fail('--options must be JSON, e.g. \'{"documents":["files","list"]}\'')
    }
    const out = resolve(need('--out', flag('out')))
    // Checked before the export is run, so that an export refused for its folder is not in the log.
    const blocked = folderProblem(out)
    if (blocked) fail(blocked)
    try {
      const { result, export_id } =
        action === 'records'
          ? await exportRecordFamily(target, platform, ADAPTERS, request)
          : await exportHeld(target, platform, ADAPTERS, {
              format_id: need('--format', flag('format')),
              exported_by: by,
              ...(flag('user-id') ? { user_id: flag('user-id') } : {}),
              ...(flag('from') && flag('to') ? { period: { from: flag('from')!, to: flag('to')! } } : {}),
              ...(list('workers') ? { worker_numbers: list('workers') } : {}),
              medical_results: rest.includes('--medical-results'),
              ...(list('equipment') ? { equipment_numbers: list('equipment') } : {}),
              ...(options ? { options } : {}),
            })
      try {
        writeExportFiles(out, result.files)
      } catch (error) {
        fail(`The files could not all be written: ${(error as Error).message}\nThe export is in the log as ${export_id}. ${out} may hold only some of its files and is not to be handed to anyone; run the export again into a new folder.`)
      }
      console.log(action === 'records' ? `Records export "${request.family}" for ${platform.tenant.display_name}, ${request.from} to ${request.to}, by ${by}` : `Export "${result.format_id}" for ${platform.tenant.display_name}, by ${by}`)
      console.log(`Written to ${out}; in the export log as ${export_id}.\n`)
      for (const m of result.manifest) {
        console.log(`  ${m.sha256}  ${String(m.bytes).padStart(9)} bytes  ${m.name}`)
        for (const note of m.notes ?? []) console.log(`      note: ${note}`)
      }
      if (result.excluded.length) console.log('\n  Left out:')
      for (const x of result.excluded) console.log(`  - ${x.record_id}: ${x.reason}`)
    } catch (error) {
      if (!(error instanceof ExportError) && !(error instanceof StoreRefusal)) throw error
      console.error(error.message)
      process.exitCode = 1
    }
  } else if (area === 'backup' && action === 'make') {
    const by = need('--by', flag('by'))
    const out = resolve(need('--out', flag('out')))
    const blocked = folderProblem(out)
    if (blocked) fail(blocked.replace('An export goes', 'A backup goes'))
    const { manifest, files } = await makeBackup(target, { made_by: by })
    const hash = writeBackupFolder(out, files)
    console.log(`Backup of ${manifest.tables.length} tables, ${manifest.tables.reduce((n, t) => n + t.rows, 0)} rows, written to ${out}, by ${by}.`)
    for (const s of manifest.seals) console.log(`  ${s.tenant_id}: ${s.sealed_records} sealed records, chain head ${s.head_hash}`)
    console.log(`\nmanifest.json SHA-256 ${hash}`)
    console.log('Write this down somewhere other than beside the backup. A restore checks the backup against it.')
  } else if (area === 'backup' && action === 'restore') {
    const files = checkedBackup(resolve(need('the backup folder', rest[0])), true)
    try {
      const report = await restoreBackup(target, files)
      console.log(`Restored ${report.tables} tables, ${report.rows} rows.`)
      for (const s of report.seals) console.log(`  ${s.tenant_id}: ${s.sealed_records} sealed records, chain head ${s.head_hash}${s.matches_backup ? ', as in the backup' : ', NOT as in the backup'}; ${s.problems ? `${s.problems} record(s) do not agree with the chain` : 'every record agrees with the chain'}.`)
      for (const p of report.problems) console.log(`  problem: ${p}`)
      console.log(report.ok ? 'The restore checks out: every table has the rows it had, and every chain of seals ends where it ended.' : 'The restore does NOT check out. Do not use this database as the record until the problems above are explained.')
      if (!report.ok) process.exitCode = 1
    } catch (error) {
      if (!(error instanceof RestoreRefused)) throw error
      console.error(error.message)
      process.exitCode = 1
    }
  } else if (area === 'reminders' && (action === 'preview' || action === 'send')) {
    const platform = initPlatform({ verticalsDir: resolve('verticals'), tenantFile: resolve(need('--tenant', flag('tenant'))) })
    if (!platform.tenant.reminders) fail(`${platform.tenant.display_name} has no "reminders" block in its tenant file, so no reminders are sent.`)
    const senders = sendersFromEnv(process.env)
    const r = await runReminders(target, platform, { senders, app_url: process.env.APP_URL, preview: action === 'preview' })
    console.log(`Reminders for ${platform.tenant.display_name}, ${r.day}. Email: ${senders.email.service}. Text: ${senders.text.service}.`)
    console.log(`${r.due} reminder(s) called for by the records${r.held_for_hours ? `; ${r.held_for_hours} kept for the sending hours` : ''}.`)
    if (action === 'preview') for (const m of r.planned) console.log(`  ${m.channel.padEnd(5)}  ${m.draft.person.name} <${m.address}>  ${m.subject}`)
    else console.log(`${r.new_messages} new, ${r.retried} tried again: ${r.sent} sent, ${r.failed} failed, ${r.not_sent} not sent.`)
    for (const u of r.unreachable) console.log(`  cannot reach ${u.name}: no email or mobile number on file (${u.subject})`)
    if (r.failed) process.exitCode = 1
  } else fail('Use: migrate …, export …, seal verify …, backup make | verify | restore … or reminders preview | send …')
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 1
} finally {
  await target?.close().catch(() => {})
}
