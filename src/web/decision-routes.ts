import { CERTIFIES, type DecisionKind, openDecisions } from '../certification/decisions.ts'
import { readiness } from '../certification/readiness.ts'
import { classStanding } from '../certification/standing.ts'
import { ADAPTERS } from '../compliance/registry.ts'
import { type CertificationFile, type Designation, inForce } from '../compliance/records.ts'
import type { VerticalConfig } from '../config/schema.ts'
import { exportHeld } from '../db/exports.ts'
import { issueCertificate, loadCertificationFiles, loadDesignations, recordDecision } from '../db/held.ts'
import { CERTIFICATE_ATTEST, DECISION_ATTEST, decisionNewPage, decisionSection } from './decision-pages.ts'
import type { FieldContext } from './field-routes.ts'
import { HttpError, redirect, send } from './http.ts'

/**
 * The routes for certification decisions, the certificates issued on them,
 * and the printed card. Who may do what:
 *
 *   a person designated as one of a program's signers, in force that day,
 *   signed in as a manager or inspector
 *                       record a decision under that program, and issue the
 *                       certificate on a certification; never for themselves
 *   manager, inspector  print the card of a certificate that can be carried
 *                       today
 *   the rules           everything the store checks again: the file meets
 *                       every requirement for a certification, the decision
 *                       runs no later than what it relies on, the credentials'
 *                       limits are in its conditions, no retraining is owed,
 *                       the decision follows from where the person stands,
 *                       an adverse decision says why
 */

const name = (raw: string): string => {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(404, 'There is no such page.')
  }
}
const refused = (why: string) => `${why} Nothing was recorded.`
const upFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** The designation this account signs under for `program` (or any program) on `on`, if it holds one. */
function signerFor(vertical: VerticalConfig, designations: Designation[], me: string, on: string, program?: string): Designation | undefined {
  const kinds = new Set(vertical.certification_programs.filter((p) => !program || p.id === program).flatMap((p) => p.signers))
  return designations.find((d) => kinds.has(d.kind) && d.person_name === me && inForce(d, on))
}

/** Why this account may not decide on, or sign for, the person in `file`; null where it may. */
function whyNotDecide(c: FieldContext, file: CertificationFile, designations: Designation[]): string | null {
  const me = c.s.account.display_name
  if (c.s.account.worker_number === file.worker.number || file.worker.name === me) return 'Decisions about you are made by someone else: no one certifies themselves.'
  if (!signerFor(c.p.vertical, designations, me, c.today)) {
    const kinds = [...new Set(c.p.vertical.certification_programs.flatMap((p) => p.signers))].map((k) => c.p.vertical.certification_file?.designation_guide.find((g) => g.kind === k)?.title ?? k.replaceAll('_', ' '))
    return `Decisions are recorded by a person designated, today, as ${kinds.join(' or ')}.`
  }
  return null
}

/** Where the person stands in each class today: the certification in force, whether it is current, and whether they are stopped. */
function standingOf(vertical: VerticalConfig, file: CertificationFile, program: string, cls: string, today: string) {
  const p = vertical.certification_programs.find((x) => x.id === program)
  if (!p) return null
  return classStanding(file, p, cls, today, [], p.title)
}

/** The decisions section of a person's page. */
export function decisionSectionFor(c: FieldContext, file: CertificationFile, designations: Designation[]): string {
  if (!c.p.vertical.certification_file) return ''
  const whyNot = c.staff ? whyNotDecide(c, file, designations) : null
  const canDecide = c.staff && !whyNot
  const issuable = new Set<string>()
  const printable = new Set<string>()
  const seen = new Set<string>()
  for (const d of file.decisions) {
    const key = `${d.program}:${d.service_class}`
    if (seen.has(key)) continue
    seen.add(key)
    const s = standingOf(c.p.vertical, file, d.program, d.service_class, c.today)
    if (!s?.certified || s.standing !== 'current' || s.out_of_service_since) continue
    const on = file.certificates.filter((x) => x.decision_id === s.certified!.id)
    for (const x of on) if (!x.temporary || (x.valid_until && x.valid_until >= c.today)) printable.add(x.id)
    if (canDecide && !on.some((x) => !x.temporary) && signerFor(c.p.vertical, designations, c.s.account.display_name, c.today, d.program)) issuable.add(s.certified.id)
  }
  return decisionSection(c.frame(file.worker.name, 'people'), { file, vertical: c.p.vertical, canDecide, whyNot, issuable, printable, canFile: c.staff && c.s.account.worker_number !== file.worker.number })
}

/** Whether this account may record a decision on the person: for the readiness card's link. */
export function mayDecide(c: FieldContext, file: CertificationFile, designations: Designation[]): boolean {
  return c.staff && !whyNotDecide(c, file, designations)
}

export async function decisionRoute(c: FieldContext): Promise<boolean> {
  const { db, p, s, url, method, path, body, res } = c
  const f = body.fields
  const me = s.account.display_name
  const tenantId = p.tenant.tenant_id
  if (!p.vertical.certification_file) return false

  // ── the card ────────────────────────────────────────────────────────────────
  const card = /^\/people\/([^/]+)\/certificates\/([^/]+)\/card$/.exec(path)
  if (card && method === 'GET') {
    if (!c.staff) throw new HttpError(403, 'Cards are printed by managers and inspectors.')
    const n = name(card[1]!)
    const number = name(card[2]!)
    const [file] = await loadCertificationFiles(db, tenantId, { worker_numbers: [n] })
    if (!file?.certificates.some((x) => x.certificate_number === number)) throw new HttpError(404, 'There is no such certificate.')
    let out
    try {
      out = await exportHeld(db, p, ADAPTERS, { format_id: 'certificate_card', exported_by: me, user_id: s.account.id, worker_numbers: [n], options: { certificate_numbers: [number] } }, { now: c.now })
    } catch (e) {
      throw new HttpError(422, `The card is not printed: ${(e as Error).message}`)
    }
    const pdf = out.result.files.find((x) => x.media_type === 'application/pdf')
    if (!pdf) throw new HttpError(422, `The card is not printed: ${out.result.excluded.map((x) => x.reason).join('; ') || 'nothing could be printed'}.`)
    send(res, 200, pdf.content, 'application/pdf', { 'Content-Disposition': `inline; filename="${pdf.name.replace(/[^\w.-]/g, '_')}"` })
    return true
  }

  // ── a certificate on a certification ────────────────────────────────────────
  const cert = /^\/people\/([^/]+)\/certificates$/.exec(path)
  if (cert && method === 'POST') {
    if (!c.staff) throw new HttpError(403, 'Certificates are issued by managers and inspectors.')
    const n = name(cert[1]!)
    const [file] = await loadCertificationFiles(db, tenantId, { worker_numbers: [n] })
    if (!file) throw new HttpError(404, 'There is no such person on the roster.')
    const designations = await loadDesignations(db, tenantId)
    const whyNot = whyNotDecide(c, file, designations)
    if (whyNot) throw new HttpError(403, whyNot)
    const decision = file.decisions.find((d) => d.id === f.decision_id)
    if (!decision) throw new HttpError(404, 'There is no such decision.')
    const back = (error: string): never => {
      throw new HttpError(422, error)
    }
    const signer = signerFor(p.vertical, designations, me, c.today, decision.program)
    if (!signer) back(refused(`A certificate under ${p.vertical.certification_programs.find((x) => x.id === decision.program)?.title ?? decision.program} is signed by a person designated as one of its signers today, and you are not.`))
    if (!f.certificate_number?.trim()) back(refused('The certificate has a number.'))
    if (f.attest !== 'yes') back(refused('The certificate is issued only by the person who signs it, and says so.'))
    try {
      await issueCertificate(db, p, {
        worker_number: n,
        certificate_number: f.certificate_number!.trim(),
        decision_id: decision.id,
        form: (['paper', 'electronic', 'both'] as const).find((x) => x === f.form) ?? 'paper',
        issued_on: c.today,
        signed_by: me,
        signer_title: signer!.title ?? '',
        attestation: CERTIFICATE_ATTEST,
        recorded_by: me,
      })
    } catch (e) {
      back((e as Error).message)
    }
    redirect(res, `/people/${encodeURIComponent(n)}?done=certificate#decisions`)
    return true
  }

  // ── a decision ──────────────────────────────────────────────────────────────
  const dec = /^\/people\/([^/]+)\/decision$/.exec(path)
  if (!dec) return false
  if (!c.staff) throw new HttpError(403, 'Decisions are recorded by managers and inspectors designated to sign them.')
  const n = name(dec[1]!)
  const [file] = await loadCertificationFiles(db, tenantId, { worker_numbers: [n] })
  if (!file) throw new HttpError(404, 'There is no such person on the roster.')
  const designations = await loadDesignations(db, tenantId)
  const whyNot = whyNotDecide(c, file, designations)
  if (whyNot) throw new HttpError(403, whyNot)

  const parse = (raw: string | null | undefined) => {
    const [program, cls] = (raw ?? '').split(':')
    const prog = p.vertical.certification_programs.find((x) => x.id === program)
    return prog && prog.service_classes.some((x) => x.id === cls) ? { program: prog.id, service_class: cls! } : null
  }
  const view = (status: number, chosen: ReturnType<typeof parse>, o: { error?: string; values?: Record<string, string> } = {}) => {
    const signer = signerFor(p.vertical, designations, me, c.today, chosen?.program) ?? signerFor(p.vertical, designations, me, c.today)
    const st = chosen ? standingOf(p.vertical, file, chosen.program, chosen.service_class, c.today) : null
    send(
      res,
      status,
      decisionNewPage(c.frame(`Decision on ${file.worker.name}`, 'people'), {
        file,
        vertical: p.vertical,
        today: c.today,
        chosen,
        standing: st?.standing ?? null,
        inForce: st?.certified ?? null,
        readiness: chosen ? readiness(p.vertical, file, chosen.program, chosen.service_class, c.today, designations) : null,
        open: openDecisions(st?.standing ?? null),
        signerTitle: signer?.title || 'designated signer',
        ...o,
      }),
    )
  }
  if (method === 'GET') return view(200, parse(url.searchParams.get('check'))), true
  if (method !== 'POST') return false

  const chosen = parse(f.check)
  if (!chosen) return view(422, null, { error: refused('Choose the program and class.') }), true
  const program = p.vertical.certification_programs.find((x) => x.id === chosen.program)!
  const st = standingOf(p.vertical, file, chosen.program, chosen.service_class, c.today)
  const open = openDecisions(st?.standing ?? null)
  const kind = open.find((k) => k === f.decision) as DecisionKind | undefined
  const problems: string[] = []
  if (!kind) problems.push(`choose one of the decisions that can follow where ${file.worker.name} stands: ${open.join(', ')}`)
  const on = f.decision_date?.trim() ?? ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(on)) problems.push('give the date of the decision')
  else if (on > c.today) problems.push(`the decision is dated ${on}, after today: it is recorded once it is made`)
  const certifying = kind !== undefined && CERTIFIES.has(kind)
  const expires = f.expires_on?.trim() ?? ''
  if (certifying && !expires) problems.push(`a certification gives its ${program.expiry.date_noun}`)
  if (certifying && expires && expires <= on) problems.push(`the ${program.expiry.date_noun} (${expires}) is not after the decision`)
  if (f.attest !== 'yes') problems.push('a decision is recorded only by the person who makes it, and says so')
  if (problems.length) return view(422, chosen, { values: f, error: refused(`${problems.map((x, i) => (i ? x : upFirst(x))).join('; ')}.`) }), true
  try {
    await recordDecision(db, p, {
      worker_number: n,
      program: chosen.program,
      service_class: chosen.service_class,
      decision: kind!,
      decision_date: on,
      expires_on: certifying ? expires : undefined,
      restrictions: certifying ? f.restrictions?.trim() || undefined : undefined,
      basis: f.basis?.trim() || undefined,
      ineligible_until: kind === 'denied' ? f.ineligible_until?.trim() || undefined : undefined,
      attestation: DECISION_ATTEST,
      recorded_by: me,
    })
  } catch (e) {
    return view(422, chosen, { values: f, error: (e as Error).message }), true
  }
  redirect(res, `/people/${encodeURIComponent(n)}?done=decision#decisions`)
  return true
}
