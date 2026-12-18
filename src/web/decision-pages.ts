import { CERTIFIES, DECISION_HELP, DECISION_PAST, DECISION_TITLES, type DecisionKind, NEEDS_BASIS } from '../certification/decisions.ts'
import type { Readiness } from '../certification/readiness.ts'
import type { Standing } from '../certification/standing.ts'
import type { CertificationFile } from '../compliance/records.ts'
import type { VerticalConfig } from '../config/schema.ts'
import { printTime } from '../export/dates.ts'
import { type Frame, day, esc, layout } from './pages.ts'
import { documentLines } from './document-pages.ts'
import { kindTitle, programTitle, readinessBlock } from './record-pages.ts'

/**
 * The screens for a certification decision and the certificate on it. A
 * decision is the company's, recorded by a person designated to sign for it;
 * the file is checked again when it is recorded, and a refused form writes
 * nothing. The card is printed from the certificate as it was issued.
 */

export const DECISION_ATTEST = 'I make this decision for the company on the file as it stands, I am designated to make it, and it is not about me.'
export const CERTIFICATE_ATTEST = 'I sign this certificate for the company, on the certification recorded, and it is not my own.'

type Values = Record<string, string>
interface Notice {
  error?: string
  done?: string
  values?: Values
}
type Decision = CertificationFile['decisions'][number]
type Certificate = CertificationFile['certificates'][number]

const v = (o: Notice, k: string, fallback = '') => esc(o.values?.[k] ?? fallback)
const csrf = (f: Frame) => `<input type="hidden" name="csrf" value="${esc(f.csrf)}">`
const alerts = (o: Notice) =>
  `${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}${o.done ? `<p class="alert ok" role="status">${esc(o.done)}</p>` : ''}`
const personHref = (n: string) => `/people/${encodeURIComponent(n)}`
const classTitle = (vertical: VerticalConfig, program: string, cls: string) =>
  vertical.certification_programs.find((p) => p.id === program)?.service_classes.find((c) => c.id === cls)?.title ?? cls
const FORMS: Record<Certificate['form'], string> = { paper: 'Printed card', electronic: 'Electronic', both: 'Printed card and electronic' }

export interface DecisionSection {
  file: CertificationFile
  vertical: VerticalConfig
  /** This account may record a decision on this person. */
  canDecide: boolean
  /** Why it may not, where it is staff and may not. */
  whyNot: string | null
  /** Certifications in force and current with no certificate yet, on which this account may issue one. */
  issuable: Set<string>
  /** Certificates that can be printed today: those on a certification in force and current. */
  printable: Set<string>
  /** This account may file the document behind a decision: staff, other than the person themselves. */
  canFile: boolean
}

function certificateLine(n: string, c: Certificate, printable: boolean): string {
  return `<li>Certificate <strong>${esc(c.certificate_number)}</strong>${c.temporary ? ' (temporary)' : ''} · issued ${esc(day(c.issued_on))} · ${esc(FORMS[c.form])} · signed by ${esc(c.signed_by ?? '—')}${c.signer_title ? `, ${esc(c.signer_title)}` : ''}${c.issued_late ? ' · <span class="bad-text">issued more than 30 days after the decision</span>' : ''}
  ${printable ? ` · <a href="${personHref(n)}/certificates/${encodeURIComponent(c.certificate_number)}/card">Print the card</a>` : ''}</li>`
}

function issueForm(f: Frame, file: CertificationFile, d: Decision): string {
  const n = file.worker.number
  return `<details><summary>Issue the certificate</summary>
<form method="post" action="${personHref(n)}/certificates" class="stack">${csrf(f)}
<input type="hidden" name="decision_id" value="${esc(d.id)}">
<label>Certificate number<input name="certificate_number" required maxlength="40" placeholder="The badge or card number"></label>
<label>Form<select name="form"><option value="paper">${FORMS.paper}</option>${file.worker.employer_issued_device ? `<option value="electronic">${FORMS.electronic}</option><option value="both">${FORMS.both}</option>` : ''}</select></label>
${file.worker.employer_issued_device ? '' : '<p class="muted">An electronic certificate is for a person with a device the company issued; none is on record, so the certificate is the printed card.</p>'}
<p class="muted">It carries the class, the conditions and the dates of the decision, and is signed by you, today, as designated.</p>
<label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(CERTIFICATE_ATTEST)}</span></label>
<button class="primary">Issue the certificate</button></form></details>`
}

function decisionItem(f: Frame, o: DecisionSection, d: Decision): string {
  const n = o.file.worker.number
  const tz = f.time_zone ?? 'UTC'
  const relied = d.relied_on.map((id) => o.file.evidence.find((e) => e.id === id)).filter((e) => e !== undefined)
  const certificates = o.file.certificates.filter((c) => c.decision_id === d.id)
  const adverse = !CERTIFIES.has(d.decision) && d.decision !== 'reinstated'
  return `<li><strong class="${adverse ? 'bad-text' : ''}">${esc(DECISION_PAST[d.decision])}</strong> · ${esc(day(d.decision_date))} · ${esc(programTitle(o.vertical, d.program))}, ${esc(classTitle(o.vertical, d.program, d.service_class).toLowerCase())}
  ${d.expires_on ? `<br>Runs to ${esc(day(d.expires_on))}` : ''}${d.ineligible_until ? `<br>May be considered again from ${esc(day(d.ineligible_until))}` : ''}
  ${d.restrictions ? `<br>Conditions and limitations: ${esc(d.restrictions)}` : ''}
  ${d.basis ? `<br>Why: ${esc(d.basis)}` : ''}
  ${relied.length ? `<br><span class="muted">Relied on: ${relied.map((e) => `${esc(kindTitle(o.vertical, e.kind))}, ${esc(day(e.event_date))}`).join('; ')}</span>` : ''}
  ${d.carried_forward ? '<br><span class="muted">Carried forward from an earlier paper file, which remains the record of this decision.</span>' : ''}
  ${certificates.length ? `<ul class="list">${certificates.map((c) => certificateLine(n, c, o.printable.has(c.id))).join('')}</ul>` : ''}
  ${o.issuable.has(d.id) ? issueForm(f, o.file, d) : ''}
  <br><span class="muted">Recorded${d.recorded_at ? ` ${esc(printTime(d.recorded_at, tz))}` : ''} by ${esc(d.recorded_by ?? '—')}</span>
  ${documentLines(o.file, 'decision', d.id, o.canFile, tz)}</li>`
}

/** On a person's page: every decision on file, newest first, with the certificates issued on each. */
export function decisionSection(f: Frame, o: DecisionSection): string {
  const n = o.file.worker.number
  const list = [...o.file.decisions].sort((a, b) => (a.decision_date < b.decision_date ? 1 : a.decision_date > b.decision_date ? -1 : (b.recorded_at ?? '').localeCompare(a.recorded_at ?? '')))
  return `<section class="card" id="decisions"><div class="title-row"><h2>Decisions and certificates</h2>${o.canDecide ? `<div class="actions"><a class="primary" href="${personHref(n)}/decision">Record a decision</a></div>` : ''}</div>
${o.whyNot ? `<p class="muted">${esc(o.whyNot)}</p>` : ''}
${list.length ? `<ul class="list">${list.map((d) => decisionItem(f, o, d)).join('')}</ul>` : '<p class="muted">No decision on file.</p>'}
</section>`
}

export interface DecisionForm extends Notice {
  file: CertificationFile
  vertical: VerticalConfig
  today: string
  /** The program and class chosen in the first step; none until then. */
  chosen: { program: string; service_class: string } | null
  /** Where the person stands in that class today; null where nothing is decided yet. */
  standing: Standing | null
  /** The certification in force in that class, where there is one. */
  inForce: Decision | null
  readiness: Readiness | null
  open: DecisionKind[]
  /** The title of the designation this account decides under. */
  signerTitle: string
}

export function decisionNewPage(f: Frame, o: DecisionForm): string {
  const n = o.file.worker.number
  const name = o.file.worker.name
  const head = `<h1>Decision on ${esc(name)} <span class="muted">${esc(n)}</span></h1>
<p class="muted">Recorded by you, ${esc(f.account?.display_name ?? "")}, as ${esc(o.signerTitle)}. <a href="${personHref(n)}#decisions">Back to ${esc(name)}</a></p>
${alerts(o)}`
  const options = o.vertical.certification_programs
    .flatMap((p) => p.service_classes.map((c) => ({ value: `${p.id}:${c.id}`, title: `${p.title}, ${c.title.toLowerCase()}` })))
    .map((x) => `<option value="${esc(x.value)}"${o.chosen && `${o.chosen.program}:${o.chosen.service_class}` === x.value ? ' selected' : ''}>${esc(x.title)}</option>`)
    .join('')
  const pick = `<section class="card"><form method="get" action="${personHref(n)}/decision" class="stack">
<label>Program and class<select name="check" required><option value="">Choose one</option>${options}</select></label>
<button${o.chosen ? '' : ' class="primary"'}>${o.chosen ? 'Change' : 'Next'}</button></form></section>`
  if (!o.chosen || !o.readiness) return layout(f, `${head}${pick}`)

  const program = o.vertical.certification_programs.find((p) => p.id === o.chosen!.program)!
  const r = o.readiness
  const now = o.standing === null
    ? 'Nothing is decided in this class yet.'
    : `${esc(o.standing.charAt(0).toUpperCase() + o.standing.slice(1))}${o.inForce?.expires_on ? `, ${o.standing === 'expired' ? 'ended' : 'runs to'} ${esc(day(o.inForce.expires_on))}` : ''}${o.inForce ? ` (${esc(DECISION_PAST[o.inForce.decision].toLowerCase())} ${esc(day(o.inForce.decision_date))})` : ''}.`
  const chosenKind = (o.values?.decision as DecisionKind | undefined) ?? (o.open.find((k) => CERTIFIES.has(k) && r.ready) ?? null)
  const radio = (k: DecisionKind) => {
    const blocked = CERTIFIES.has(k) && !r.ready
    return `<label class="check"><input type="radio" name="decision" value="${k}" required${chosenKind === k && !blocked ? ' checked' : ''}${blocked ? ' disabled' : ''}> <span><strong>${esc(DECISION_TITLES[k])}</strong>: ${esc(DECISION_HELP[k])}${blocked ? ' <span class="bad-text">The file does not support it yet: see above.</span>' : ''}</span></label>`
  }
  const certifies = o.open.some((k) => CERTIFIES.has(k))
  const conditions = r.limits.length ? `Limited to ${r.limits.join('; ')}.` : ''
  return layout(
    f,
    `${head}${pick}
<section class="card"><h2>${esc(program.title)}, ${esc(classTitle(o.vertical, program.id, o.chosen.service_class).toLowerCase())}</h2>
<p><strong>Now:</strong> ${now}</p>
${readinessBlock(o.vertical, r)}
</section>
<section class="card"><form method="post" action="${personHref(n)}/decision" class="stack">${csrf(f)}
<input type="hidden" name="check" value="${esc(`${o.chosen.program}:${o.chosen.service_class}`)}">
<fieldset><legend>The decision</legend>${o.open.map(radio).join('')}</fieldset>
<label>Date of the decision<input type="date" name="decision_date" required max="${esc(o.today)}" value="${v(o, 'decision_date', o.today)}"></label>
${
  certifies
    ? `<label>${esc(program.expiry.heading)} <span class="muted">(certifying; ${r.latest_expiry ? `no later than ${esc(day(r.latest_expiry))}` : 'the date it ends'})</span><input type="date" name="expires_on" min="${esc(o.today)}"${r.latest_expiry ? ` max="${esc(r.latest_expiry)}"` : ''} value="${v(o, 'expires_on', r.latest_expiry ?? '')}"></label>
<label>Conditions and limitations <span class="muted">(certifying: the crane, capacity, configuration or work it is limited to)</span><textarea name="restrictions" maxlength="1000">${v(o, 'restrictions', conditions)}</textarea></label>`
    : ''
}
<label>Why <span class="muted">(${o.open.filter((k) => NEEDS_BASIS.has(k)).map((k) => DECISION_TITLES[k].toLowerCase()).join(', ')}: required)</span><textarea name="basis" maxlength="2000" placeholder="What the decision rests on: what was seen, what was done, what the person was told">${v(o, 'basis')}</textarea></label>
${o.open.includes('denied') ? `<label>May be considered again from <span class="muted">(denying, if there is a wait)</span><input type="date" name="ineligible_until" min="${esc(o.today)}" value="${v(o, 'ineligible_until')}"></label>` : ''}
<p class="muted">The file is checked again when the decision is recorded. A certification relies on the evidence that met each requirement, and is written once: a mistake is put right by recording another decision, never by changing this one.</p>
<label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(DECISION_ATTEST)}</span></label>
<button class="primary">Record the decision</button></form></section>`,
  )
}
