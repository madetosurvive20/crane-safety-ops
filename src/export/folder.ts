import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * Writing an export's files to disk.
 *
 * An export goes into a folder of its own. A folder that already holds
 * something is refused, and a file is never written over one that is there:
 * whoever is handed the folder is handed exactly the files one export made,
 * with nothing left over from another.
 */

/** Why `folder` cannot take an export, or null when it can. */
export function folderProblem(folder: string): string | null {
  if (!existsSync(folder)) return null
  if (!statSync(folder).isDirectory()) return `${folder} is a file, not a folder.`
  return readdirSync(folder).length ? `${folder} is not empty. An export goes into a folder of its own, so that it is written over nothing.` : null
}

/**
 * Writes the files into `folder`, making it if it is not there. Every name is
 * checked before anything is written: a name that is not a plain file name,
 * or that two files share, stops the whole write.
 */
export function writeExportFiles(folder: string, files: { name: string; content: string | Uint8Array }[]): void {
  const blocked = folderProblem(folder)
  if (blocked) throw new Error(blocked)
  const names = new Set<string>()
  for (const { name } of files) {
    if (!name || name === '.' || name === '..' || name !== basename(name) || /[\\/\0]/.test(name)) throw new Error(`The export named a file "${name}", which is not a plain file name. Nothing was written.`)
    if (names.has(name.toLowerCase())) throw new Error(`The export named two files "${name}". Nothing was written.`)
    names.add(name.toLowerCase())
  }
  mkdirSync(folder, { recursive: true })
  // "wx": a file that is already there stops the write; it is never written over.
  for (const file of files) writeFileSync(join(folder, file.name), file.content, { flag: 'wx' })
}
