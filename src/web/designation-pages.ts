import type { VerticalConfig } from '../config/schema.ts'
import { type DesignationRecord, EVIDENCE_LIMITS, type EvidenceOnFile, type Permit, blocked, designationKinds, guideOf, permits, standing, writtenLate } from '../certification/designations.ts'
import { dateIn, printTime } from '../export/dates.ts'
import { type Frame, day, esc, layout } from './pages.ts'

/**
 * The designations screen: who the company has named to do what only a named
 * person may do, what each kind lets the person do (read from the rules'
 * own configuration), and, for a manager, the forms to designate someone and
 * to end a designation. Nothing on it is changed or removed: an end is a
 * record of its own.
 */

export const DESIGNATE_ATTEST = 'I am authorized to make this designation for the company, and the basis written is true.'
export const END_ATTEST = 'I am authorized to end this designation for the company, and the reason given is true.'
export const EVIDENCE_ATTEST = 'This is a true copy of the document the designation rests on.'
const FILE_ACCEPT = 'application/pdf,image/jpeg,image/png,image/webp,image/heic'

type Values = Record<string, string>
interface Notice {
  error?: string
  done?: string
  values?: Values
}

const v = (o: Notice, k: string) => esc(o.values?.[k] ?? '')
const selected = (o: Notice, k: string, value: string) => (o.values?.[k] === value ? ' selected' : '')
const csrf = (f: Frame) => `<input type="hidden" name="csrf" value="${esc(f.csrf)}">`
const alerts = (o: Notice) =>
  `${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}${o.done ? `<p class="alert ok" role="status">${esc(o.done)}</p>` : ''}`

export interface DesignationsView extends Notice {
  vertical: VerticalConfig
  designations: DesignationRecord[]
  accounts: { id: string; display_name: string; role: string }[]
  today: string
  timeZone: string
  canManage: boolean
  /** The designation whose end form failed, so it opens with the error beside it. */
  ending?: string
  /** The designation whose papers form failed. */
  filing?: string
}

const permitList = (list: Permit[]) =>
  list.length
    ? `<ul class="steps">${list.map((p) => `<li>${esc(p.what)}${p.authority ? ` <span class="muted">(${esc(p.authority)})</span>` : ''}</li>`).join('')}</ul>`
    : '<p class="muted">No rule here asks for this kind. It is kept as the company\u2019s record of whom it named.</p>'

/**
 * The rules match a person by the name they sign in with. Account names are
 * one to a person and never change (migration 0016), so a designation tied to
 * an account is that account's alone. One made without an account is acted on
 * by an account of that name, which is made only when its maker confirms it
 * is the same person: the screen says which of the two each one is.
 */
function person(d: DesignationRecord, accounts: DesignationsView['accounts'], current = true): string {
  const head = `<strong>${esc(d.person_name)}</strong>${d.title ? `<br><span class="muted">${esc(d.title)}</span>` : ''}`
  if (!current) return head
  if (d.user_id) return head + (accounts.some((a) => a.id === d.user_id) ? '' : '<br><span class="warn-text">Account closed: cannot act in the app</span>')
  return (
    head +
    (accounts.some((a) => a.display_name.toLowerCase() === d.person_name.toLowerCase())
      ? '<br><span class="muted">Designated without an account; acted on by the account of this name</span>'
      : '<br><span class="warn-text">No account: cannot act in the app</span>')
  )
}

const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

/** The papers on file behind a designation: each opens in its own tab, with its fingerprint to match a copy against. */
function papers(list: EvidenceOnFile[] | undefined, tz: string): string {
  if (!list?.length) return '<br><span class="warn-text">No papers on file</span>'
  return `<ul class="papers">${list
    .map(
      (e, i) =>
        `<li><a href="/designations/evidence/${esc(e.id)}" target="_blank" rel="noopener">${esc(e.file_name ?? `Paper ${i + 1}`)}</a> <span class="muted">${e.content_type === 'application/pdf' ? 'PDF' : 'image'}, ${size(e.byte_size)}${
          e.caption ? `: ${esc(e.caption)}` : ''
        }<br>Filed by ${esc(e.recorded_by)}, ${esc(printTime(e.recorded_at, tz))}; SHA-256 ${esc(e.sha256.slice(0, 12))}…</span></li>`,
    )
    .join('')}</ul>`
}

function paperForm(f: Frame, o: DesignationsView, d: DesignationRecord): string {
  const open = o.filing === d.id
  return `<details${open ? ' open' : ''}><summary>Add papers</summary>
<form method="post" action="/designations/${esc(d.id)}/evidence" enctype="multipart/form-data" class="stack">${csrf(f)}
  ${open && o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}
  <label>Certificate, card or letter (PDF or photo, up to ${EVIDENCE_LIMITS.count} files of ${EVIDENCE_LIMITS.bytes / 1024 / 1024} MB)<input type="file" name="evidence" accept="${FILE_ACCEPT}" multiple required></label>
  <label>What it is<input name="evidence_caption" maxlength="200" value="${open ? v(o, 'evidence_caption') : ''}" placeholder="Crane Inspector certificate, both sides"></label>
  <p class="muted">Filed today, with today’s date: a paper added later shows when it was added.</p>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(EVIDENCE_ATTEST)}</span></label>
  <button>Keep papers</button>
</form></details>`
}

function entered(d: DesignationRecord, tz: string): string {
  const late = writtenLate(d, dateIn(tz, d.recorded_at))
  const self = d.recorded_by && d.recorded_by.toLowerCase() === d.person_name.toLowerCase() ? ' (of themselves)' : ''
  return `${esc(d.recorded_by ?? 'not recorded')}${self}, ${esc(printTime(d.recorded_at, tz))}${late ? `<br><span class="warn-text">Written ${late} day${late === 1 ? '' : 's'} after it took effect.</span>` : ''}`
}

function endForm(f: Frame, o: DesignationsView, d: DesignationRecord): string {
  const open = o.ending === d.id
  return `<details${open ? ' open' : ''}><summary>End this designation</summary>
<form method="post" action="/designations/${esc(d.id)}/end" class="stack">${csrf(f)}
  ${open && o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}
  <label>Ends on<input type="date" name="ended_on" required min="${esc(o.today)}" value="${open ? v(o, 'ended_on') : esc(o.today)}"></label>
  <label>Why it ends<textarea name="reason" required placeholder="Left the company on 12 December; moved to another role; certificate lapsed">${open ? v(o, 'reason') : ''}</textarea></label>
  <p class="muted">An end runs from today or a later day. What was done under the designation until then stands as it was recorded; write in the reason the day the person actually stopped, if it was earlier.</p>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(END_ATTEST)}</span></label>
  <button class="danger">End designation</button>
</form></details>`
}

function kindCard(f: Frame, o: DesignationsView, kind: string): string {
  const g = guideOf(o.vertical, kind)
  const all = o.designations.filter((d) => d.kind === kind)
  const current = all.filter((d) => standing(d, o.today) !== 'ended')
  const ended = all.filter((d) => standing(d, o.today) === 'ended')
  const row = (d: DesignationRecord) => {
    const s = standing(d, o.today)
    const when = s === 'starts' ? `<span class="warn-text">Starts ${esc(day(d.designated_on))}</span>` : `From ${esc(day(d.designated_on))}`
    const ends = d.end ? `<br><span class="warn-text">Ends ${esc(day(d.end.ended_on))}</span>: ${esc(d.end.reason)}` : ''
    return `<tr><td>${person(d, o.accounts)}</td><td>${when}${ends}</td><td>${esc(d.note ?? 'No basis recorded.')}${papers(d.evidence, o.timeZone)}</td><td class="muted">${entered(d, o.timeZone)}</td></tr>${
      o.canManage ? `<tr><td colspan="4">${paperForm(f, o, d)}${d.end ? '' : endForm(f, o, d)}</td></tr>` : ''
    }`
  }
  const table = (rows: string) => `<table class="designations"><thead><tr><th>Person</th><th>In force</th><th>Basis</th><th>Recorded by</th></tr></thead><tbody>${rows}</tbody></table>`
  return `<section class="card" id="k-${esc(kind)}">
<h2>${esc(g.title)}</h2>
${g.who ? `<p>${esc(g.who)}${g.authority ? ` <span class="muted">(${esc(g.authority)})</span>` : ''}</p>` : ''}
<h3>Lets the person</h3>${permitList(permits(o.vertical, kind))}
<h3>Who holds it</h3>
${current.length ? table(current.map(row).join('')) : '<p class="bad-text">Nobody holds this designation today.</p>'}
${
  ended.length
    ? `<details><summary>Ended (${ended.length})</summary><table class="designations"><thead><tr><th>Person</th><th>Held</th><th>Why it ended</th><th>Ended by</th></tr></thead><tbody>${ended
        .map((d) => `<tr><td>${person(d, o.accounts, false)}</td><td>${esc(day(d.designated_on))} to ${esc(day(d.end!.ended_on))}<br><span class="muted">Basis: ${esc(d.note ?? 'none recorded')}</span>${papers(d.evidence, o.timeZone)}</td><td>${esc(d.end!.reason)}</td><td class="muted">${esc(d.end!.recorded_by)}, ${esc(printTime(d.end!.recorded_at, o.timeZone))}</td></tr>`)
        .join('')}</tbody></table></details>`
    : ''
}
</section>`
}

function designateForm(f: Frame, o: DesignationsView): string {
  const kinds = designationKinds(o.vertical)
  const failed = o.error && !o.ending && !o.filing
  return `<section class="card" id="designate"><h2>Designate someone</h2>
${failed ? `<p class="alert stop" role="alert">${esc(o.error!)}</p>` : ''}
<form method="post" action="/designations" enctype="multipart/form-data" class="stack">${csrf(f)}
  <label>Designation<select name="kind" required><option value="">Choose one</option>${kinds.map((k) => `<option value="${esc(k)}"${selected(o, 'kind', k)}>${esc(guideOf(o.vertical, k).title)}</option>`).join('')}</select></label>
  <label>Person with an account<select name="account"><option value="">Someone without an account (type the name below)</option>${o.accounts
    .map((a) => `<option value="${esc(a.id)}"${selected(o, 'account', a.id)}>${esc(a.display_name)} (${esc(a.role)})</option>`)
    .join('')}</select></label>
  <label>Or the name of someone without an account<input name="person_name" maxlength="120" value="${v(o, 'person_name')}"></label>
  <p class="muted">The rules match the name a person signs in with. A person designated without an account is on the record, and printed on the certification list, but cannot inspect, take a tag off or approve a lift in this app until they have one.</p>
  <label>Their job title<input name="title" maxlength="120" value="${v(o, 'title')}" placeholder="Crane Inspector"></label>
  <label>Takes effect<input type="date" name="designated_on" required value="${o.values?.designated_on ? v(o, 'designated_on') : esc(o.today)}"></label>
  <label>Basis<textarea name="basis" required placeholder="NCCCO Crane Inspector certification no. 12345, to 2029; 11 years inspecting mobile cranes">${v(o, 'basis')}</textarea></label>
  <p class="muted">What makes this person fit for it: training, a certificate, experience, the authority to correct hazards. For a qualified or competent person, write what shows they meet the definition above. The basis is sealed with the designation.</p>
  <label>Papers it rests on (PDF or photo, up to ${EVIDENCE_LIMITS.count} files of ${EVIDENCE_LIMITS.bytes / 1024 / 1024} MB)<input type="file" name="evidence" accept="${FILE_ACCEPT}" multiple></label>
  <label>What they are<input name="evidence_caption" maxlength="200" value="${v(o, 'evidence_caption')}" placeholder="Crane Inspector certificate, both sides"></label>
  <p class="muted">A copy of the certificate or card the basis names. Each file is kept with its SHA-256 fingerprint and sealed with the designation. A manager does not designate themselves while another manager can do it.</p>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(DESIGNATE_ATTEST)}</span></label>
  <button class="primary">Designate</button>
</form></section>`
}

export function designationsPage(f: Frame, o: DesignationsView): string {
  const gaps = blocked(o.vertical, o.designations, o.today)
  const kindLink = (k: string) => `<a href="#k-${esc(k)}">${esc(guideOf(o.vertical, k).title)}</a>`
  const gapCard = gaps.length
    ? `<section class="card"><p class="alert stop" role="alert">Nobody is designated today to do ${gaps.length === 1 ? 'this' : 'these'}, so ${gaps.length === 1 ? 'it' : 'they'} cannot be done in this app until someone is:</p>
<ul class="steps">${gaps.map((g) => `<li>${esc(g.what)}: needs a ${g.kinds.map(kindLink).join(' or a ')}</li>`).join('')}</ul></section>`
    : ''
  const bare = o.designations.filter((d) => standing(d, o.today) !== 'ended' && !d.evidence?.length)
  const bareCard = bare.length
    ? `<section class="card"><p class="alert warn" role="status">${bare.length} designation${bare.length === 1 ? '' : 's'} in force ${bare.length === 1 ? 'has' : 'have'} no papers on file: the basis is written, but the certificate or card behind it is not kept here. ${
        o.canManage ? 'Add them under each person below.' : 'A manager can add them.'
      }</p><ul class="steps">${bare.map((d) => `<li><a href="#k-${esc(d.kind)}">${esc(d.person_name)}, ${esc(guideOf(o.vertical, d.kind).title.toLowerCase())}</a></li>`).join('')}</ul></section>`
    : ''
  const jump = `<p class="summary">${designationKinds(o.vertical)
    .map((k) => {
      const n = o.designations.filter((d) => d.kind === k && standing(d, o.today) === 'in_force').length
      return `<a class="pill ${n ? 'note' : 'stop'}" href="#k-${esc(k)}">${esc(guideOf(o.vertical, k).title)}: ${n}</a>`
    })
    .join(' ')}${o.canManage ? ' <a class="link-button" href="#designate">Designate someone</a>' : ''}</p>`
  return layout(
    f,
    `<h1>Designations</h1>
<p class="muted">Who the company has named to do what only a named person may do. The rules read this list every time: an inspection, a tag taken off, a lift plan approved or a repair recorded by someone not designated so on that day is refused. Each designation is written once and sealed; it ends by a record of its own, and is never changed or removed.${o.canManage ? '' : ' Managers make and end designations.'}</p>
${alerts({ done: o.done })}
${jump}
${gapCard}
${bareCard}
${designationKinds(o.vertical).map((k) => kindCard(f, o, k)).join('\n')}
${o.canManage ? designateForm(f, o) : ''}`,
  )
}
