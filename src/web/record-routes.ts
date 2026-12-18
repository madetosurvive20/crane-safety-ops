import { NOT_ENTERED, readiness } from '../certification/readiness.ts'
import type { CertificationFile, Designation } from '../compliance/records.ts'
import { loadEquipmentFiles, recordAssembly } from '../db/equipment.ts'
import { loadCertificationFiles, recordEvidence } from '../db/held.ts'
import { appliesTo, notCertified, typeOf, workOf } from '../equipment/records.ts'
import { mayDecide } from './decision-routes.ts'
import type { FieldContext } from './field-routes.ts'
import { HttpError, redirect, send } from './http.ts'
import { ASSEMBLY_ATTEST, CREW_ROWS, EVIDENCE_ATTEST, assemblyNewPage, assemblySection, evidenceNewPage, evidenceSection } from './record-pages.ts'

/**
 * The routes for certification evidence and for assembly and disassembly
 * work. Who may do what:
 *
 *   manager, inspector  enter evidence for a person on the roster, other than
 *                       themselves; record A/D work on a crane
 *   the rules           everything the store checks: the kind's required
 *                       details and dates, and for A/D work the director and
 *                       crew certified on the days of the work, every check
 *                       answered, the inspections the work needs first
 */

const name = (raw: string): string => {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(404, 'There is no such page.')
  }
}
const mustBeStaff = (c: FieldContext, what: string) => {
  if (!c.staff) throw new HttpError(403, `${what} is for managers and inspectors.`)
}
const refused = (why: string) => `${why} Nothing was recorded.`

/** Why this account may not enter evidence for the person numbered `n`, or null where it may. */
const selfEntry = (c: FieldContext, n: string) => (c.s.account.worker_number === n ? 'Evidence about you is entered by someone else: the file is not kept by the person it is about.' : null)

/** The evidence section of a person's page, with the readiness check asked for in `?check=program:class`. */
export function evidenceSectionFor(c: FieldContext, file: CertificationFile, designations: Designation[]): string {
  if (!c.p.vertical.certification_file) return ''
  const asked = c.url.searchParams.get('check')
  const [program, cls] = asked ? asked.split(':') : []
  const whyNot = selfEntry(c, file.worker.number)
  return evidenceSection(c.frame(file.worker.name, 'people'), {
    file,
    vertical: c.p.vertical,
    check: program && cls ? { program, service_class: cls, result: readiness(c.p.vertical, file, program, cls, c.today, designations) } : null,
    canRecord: c.staff && !whyNot,
    canDecide: mayDecide(c, file, designations),
    whyNot: c.staff ? whyNot : null,
  })
}

/** The A/D section of a crane's page. */
export function assemblySectionFor(c: FieldContext, n: string, file: Awaited<ReturnType<typeof loadEquipmentFiles>>[number]): string {
  const cfg = c.p.vertical.equipment_records!
  return assemblySection(c.frame(n, 'cranes'), { number: n, type: file.equipment.type, file, cfg, canRecord: c.staff })
}

export async function recordRoute(c: FieldContext): Promise<boolean> {
  const { db, p, s, url, method, path, body, res } = c
  const f = body.fields
  const me = s.account.display_name
  const tenantId = p.tenant.tenant_id

  // ── certification evidence ──────────────────────────────────────────────────
  const ev = /^\/people\/([^/]+)\/evidence$/.exec(path)
  if (ev && p.vertical.certification_file) {
    mustBeStaff(c, 'Entering evidence')
    const n = name(ev[1]!)
    const [file] = await loadCertificationFiles(db, tenantId, { worker_numbers: [n] })
    if (!file) throw new HttpError(404, 'There is no such person on the roster.')
    const whyNot = selfEntry(c, n)
    if (whyNot) throw new HttpError(403, whyNot)
    const kinds = p.vertical.certification_file.evidence_kinds
    const view = (status: number, o: { kind: string | null; program: string | null; error?: string; values?: Record<string, string> }) =>
      send(res, status, evidenceNewPage(c.frame(`Evidence for ${file.worker.name}`, 'people'), { file, vertical: p.vertical, today: c.today, ...o }))
    const chosen = (kind: string | null | undefined, program: string | null | undefined) => {
      const k = kind && Object.hasOwn(kinds, kind) && !NOT_ENTERED.has(kind) ? kind : null
      const prog = program && p.vertical.certification_programs.some((x) => x.id === program) ? program : null
      return { kind: k, program: prog }
    }
    if (method === 'GET') {
      const { kind, program } = chosen(url.searchParams.get('kind'), url.searchParams.get('program'))
      return view(200, { kind, program }), true
    }
    if (method === 'POST') {
      const { kind, program } = chosen(f.kind, f.program)
      if (!kind) return view(422, { kind: null, program, error: refused('Choose what kind of evidence it is.') }), true
      const problems: string[] = []
      const event = f.event_date?.trim() ?? ''
      if (event > c.today) problems.push(`the evidence is dated ${event}, after today: it is entered once it exists`)
      const score = f.score?.trim() ? Number(f.score.trim()) : undefined
      if (score !== undefined && !Number.isFinite(score)) problems.push(`the score "${f.score!.trim()}" is not a number`)
      if (!f.summary?.trim()) problems.push('the entry says what the evidence shows')
      if (f.attest !== 'yes') problems.push('the entry is made only by someone who has seen the record it comes from, and says so')
      if (problems.length) return view(422, { kind, program, values: f, error: refused(`${problems.map((x, i) => (i ? x : x.charAt(0).toUpperCase() + x.slice(1))).join('; ')}.`) }), true
      const details = Object.fromEntries(
        Object.entries(f)
          .filter(([k, value]) => k.startsWith('d_') && value.trim())
          .map(([k, value]) => [k.slice(2), value.trim()]),
      )
      try {
        await recordEvidence(db, p, {
          worker_number: n,
          program: program ?? undefined,
          kind,
          event_date: event,
          result: (['pass', 'fail', 'eligible', 'ineligible', 'noted'] as const).find((r) => r === f.result) ?? 'pass',
          score,
          source: f.source?.trim() || undefined,
          conducted_by: f.conducted_by?.trim() || undefined,
          summary: f.summary!.trim(),
          valid_until: f.valid_until?.trim() || undefined,
          details: Object.keys(details).length ? details : undefined,
          attestation: EVIDENCE_ATTEST,
          recorded_by: me,
        })
      } catch (e) {
        return view(422, { kind, program, values: f, error: (e as Error).message }), true
      }
      redirect(res, `/people/${encodeURIComponent(n)}?done=evidence#evidence`)
      return true
    }
  }

  // ── assembly and disassembly ────────────────────────────────────────────────
  const ad = /^\/cranes\/([^/]+)\/assembly$/.exec(path)
  const cfg = p.vertical.equipment_records
  if (ad && cfg?.assembly) {
    mustBeStaff(c, 'Recording assembly and disassembly work')
    const a = cfg.assembly
    const n = name(ad[1]!)
    const [file] = await loadEquipmentFiles(db, tenantId, { equipment_numbers: [n] })
    if (!file) throw new HttpError(404, 'There is no such crane on record.')
    const type = file.equipment.type
    if (!a.kinds.some((k) => appliesTo(k.applies_to, type))) throw new HttpError(404, `No ${a.title.toLowerCase()} is recorded on this crane.`)
    const files = await loadCertificationFiles(db, tenantId)
    const people = files.filter((x) => x.worker.active).map((x) => ({ number: x.worker.number, name: x.worker.name })).sort((x, y) => x.name.localeCompare(y.name))
    const cls = a.director.classes[type]
    const directors = cls ? files.filter((x) => notCertified(p.vertical, x, a.director.program, cls, c.today) === null).map((x) => x.worker.number) : []
    const workFor = (id: string | null | undefined) => (id && workOf(cfg, id) && appliesTo(workOf(cfg, id)!.applies_to, type) ? id : null)
    const view = (status: number, o: { work: string | null; error?: string; values?: Record<string, string> }) =>
      send(res, status, assemblyNewPage(c.frame(`${a.title}: ${n}`, 'cranes'), { number: n, type, type_title: typeOf(cfg, type)?.title ?? type, cfg, people, directors, today: c.today, ...o }))
    if (method === 'GET') return view(200, { work: workFor(url.searchParams.get('work')), values: { procedures: 'manufacturer' } }), true
    if (method === 'POST') {
      const work = workFor(f.work)
      if (!work) return view(422, { work: null, error: refused('Choose the work.') }), true
      const crew: { name: string; worker_number?: string; role: string; briefed: boolean }[] = []
      for (let i = 0; i < CREW_ROWS; i++) {
        const number = f[`crew_${i}_person`]?.trim()
        const typed = f[`crew_${i}_name`]?.trim()
        if (!number && !typed) continue
        const onRoster = number ? people.find((x) => x.number === number) : undefined
        crew.push({ name: onRoster?.name ?? typed ?? number!, worker_number: onRoster?.number, role: f[`crew_${i}_role`] ?? '', briefed: f[`crew_${i}_briefed`] === 'yes' })
      }
      const checks = a.checks
        .filter((x) => appliesTo(x.applies_to, type) && appliesTo(x.work, work))
        .flatMap((x): { check: string; result: 'done' | 'not_applicable'; note?: string }[] => {
          const result = f[`k_${x.id}`]
          return result === 'done' || result === 'not_applicable' ? [{ check: x.id, result, note: f[`n_${x.id}`]?.trim() || undefined }] : []
        })
      const problems: string[] = []
      const completed = f.completed_on?.trim() ?? ''
      if (completed > c.today) problems.push(`the work is completed ${completed}, after today: it is recorded once it is done`)
      if (f.attest !== 'yes') problems.push('the entry is made by the director or from the director’s record, and says so')
      if (problems.length) return view(422, { work, values: f, error: refused(`${problems.map((x, i) => (i ? x : x.charAt(0).toUpperCase() + x.slice(1))).join('; ')}.`) }), true
      try {
        await recordAssembly(db, p, {
          equipment_number: n,
          work,
          site: f.site?.trim() ?? '',
          started_on: f.started_on?.trim() ?? '',
          completed_on: completed,
          director_number: f.director_number?.trim() ?? '',
          procedures: f.procedures ?? '',
          procedures_reviewed: f.procedures_reviewed === 'yes',
          used_before: f.used_before?.trim() || undefined,
          configuration: f.configuration?.trim() ?? '',
          crew,
          checks,
          summary: f.summary?.trim() || undefined,
          attestation: ASSEMBLY_ATTEST,
          recorded_by: me,
        })
      } catch (e) {
        return view(422, { work, values: f, error: (e as Error).message }), true
      }
      redirect(res, `/cranes/${encodeURIComponent(n)}?done=assembly#assembly`)
      return true
    }
  }
  return false
}
