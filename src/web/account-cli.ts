import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { type Db, connect, fileDb } from '../db/client.ts'
import { migrateUp } from '../db/migrate.ts'
import { APP_ROLES, type AppRole, MIN_PASSWORD, createAccount } from './accounts.ts'

/**
 * Adds an account to a company.
 *
 *   npm run account -- --company pilot_lift --username sam --name "Sam Supervisor" --role manager
 *   npm run account -- --company pilot_lift --username casey --name "Casey Rigger" --role crew --worker E-208
 *
 * Where a designation already names the person without an account, add
 * --same-person to confirm the account is for that person: the account then
 * acts on that designation. Without it the command refuses.
 *
 * The password is read from standard input (one line), so it is never in the
 * shell's history or the process list. Uses DATABASE_URL, or else the
 * embedded database in DATA_DIR (default ./data), as `npm start` does.
 */
const { values } = parseArgs({
  options: { company: { type: 'string' }, username: { type: 'string' }, name: { type: 'string' }, role: { type: 'string' }, worker: { type: 'string' }, 'same-person': { type: 'boolean' } },
})
const missing = (['company', 'username', 'name', 'role'] as const).filter((k) => !values[k])
if (missing.length || !APP_ROLES.includes(values.role as AppRole)) {
  console.error(`Usage: npm run account -- --company <code> --username <name> --name "<full name>" --role ${APP_ROLES.join('|')} [--worker <roster number>] [--same-person]`)
  console.error(`Then type the password (at least ${MIN_PASSWORD} characters) and press Enter.`)
  process.exit(2)
}

let password = ''
process.stderr.write('Password: ')
for await (const chunk of process.stdin) {
  password += chunk
  if (password.includes('\n')) break
}
password = password.split('\n')[0]!.replace(/\r$/, '')

let db: Db
if (process.env.DATABASE_URL) db = await connect(process.env.DATABASE_URL)
else {
  const dir = resolve(process.env.DATA_DIR ?? 'data')
  mkdirSync(dir, { recursive: true })
  db = await fileDb(dir)
}
try {
  await migrateUp(db, resolve(process.env.MIGRATIONS_DIR ?? 'db/migrations'))
  await createAccount(db, {
    tenant_id: values.company!,
    username: values.username!,
    display_name: values.name!,
    role: values.role as AppRole,
    worker_number: values.worker,
    password,
    created_by: 'account command',
    same_person: values['same-person'] === true,
  })
  console.log(`\nAccount "${values.username}" added to ${values.company} as ${values.role}.`)
} catch (e) {
  console.error(`\n${(e as Error).message}`)
  process.exitCode = 1
} finally {
  await db.close()
}
