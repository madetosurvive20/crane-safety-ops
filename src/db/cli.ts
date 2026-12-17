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
 */
import { join, resolve } from 'node:path'
import { ExportError } from '../compliance/adapter.ts'
import { ADAPTERS } from '../compliance/registry.ts'
import { folderProblem, writeExportFiles } from '../export/folder.ts'
import { initPlatform } from '../startup.ts'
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

let target: Db | undefined
try {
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
  } else fail('Use: migrate …, export … or seal verify …')
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 1
} finally {
  await target?.close().catch(() => {})
}
