import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import type { BackupFile } from './backup.ts'

/**
 * A backup on disk: manifest.json and a tables/ folder, in a folder of its
 * own. The manifest is written last, so a folder whose writing was cut short
 * has no manifest and is not mistaken for a backup.
 */

const SAFE = /^(manifest\.json|tables\/[a-z0-9_]+\.ndjson)$/

/** Writes a backup's files into `folder`, which must not exist or be empty. Returns the manifest's SHA-256, to be written down somewhere other than beside the backup. */
export function writeBackupFolder(folder: string, files: BackupFile[]): string {
  if (existsSync(folder) && readdirSync(folder).length) throw new Error(`${folder} is not empty. A backup goes into a folder of its own, so that it is written over nothing.`)
  for (const f of files) if (!SAFE.test(f.name)) throw new Error(`The backup named a file "${f.name}", which is not one a backup writes. Nothing was written.`)
  const manifest = files.find((f) => f.name === 'manifest.json')
  if (!manifest) throw new Error('The backup has no manifest. Nothing was written.')
  for (const f of [...files.filter((x) => x !== manifest), manifest]) {
    const path = join(folder, ...f.name.split('/'))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, f.content, { flag: 'wx' })
  }
  return createHash('sha256').update(manifest.content).digest('hex')
}

/** Reads a backup folder: the manifest and every file under tables/. Files the manifest does not name are returned too, and listed as extra. */
export function readBackupFolder(folder: string): { files: BackupFile[]; extra: string[]; manifest_sha256: string | null } {
  if (!existsSync(folder)) throw new Error(`There is no folder ${folder}.`)
  const files: BackupFile[] = []
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name)
      if (e.isDirectory()) walk(path)
      else if (e.isFile()) files.push({ name: relative(folder, path).split(sep).join('/'), content: new Uint8Array(readFileSync(path)) })
    }
  }
  walk(folder)
  files.sort((a, b) => a.name.localeCompare(b.name))
  const m = files.find((f) => f.name === 'manifest.json')
  let named = new Set<string>()
  try {
    named = new Set((JSON.parse(new TextDecoder().decode(m?.content)) as { tables?: { file: string }[] }).tables?.map((t) => t.file) ?? [])
  } catch {
    // backupProblems says what is wrong with the manifest.
  }
  return {
    files,
    extra: files.filter((f) => f.name !== 'manifest.json' && !named.has(f.name)).map((f) => f.name),
    manifest_sha256: m ? createHash('sha256').update(m.content).digest('hex') : null,
  }
}
