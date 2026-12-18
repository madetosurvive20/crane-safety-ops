import type { Readiness } from '../certification/readiness.ts'
import { NOT_ENTERED, RESULT_TITLES } from '../certification/readiness.ts'
import { detailLines } from '../certification/requirements.ts'
import type { CertificationFile, EquipmentFile } from '../compliance/records.ts'
import type { EquipmentRecords, VerticalConfig } from '../config/schema.ts'
import { appliesTo, workOf } from '../equipment/records.ts'
import { printDay, printTime } from '../export/dates.ts'
import { type Frame, day, esc, layout } from './pages.ts'
import { documentLines } from './document-pages.ts'

/**
 * The screens for two records the store has kept since they were built: the
 * evidence behind a person's certification (training, evaluations,
 * credentials, each with what it says and when it runs out), and the record
 * of assembly or disassembly work on a crane. Each form is in two steps: the
 * kind first (evidence) or the work (A/D), then only the fields that kind or
 * work takes. The store checks everything again, and a refused form writes
 * nothing.
 */

export const EVIDENCE_ATTEST = 'I have seen the record this entry is made from, and this entry is true.'
export const ASSEMBLY_ATTEST = "I directed this work or have the A/D director's record of it, and this entry is true and complete."

type Values = Record<string, string>
interface Notice {
  error?: string
  done?: string
  values?: Values
}
const v = (o: Notice, k: string, fallback = '') => esc(o.values?.[k] ?? fallback)
const selected = (o: Notice, k: string, value: string) => (o.values?.[k] === value ? ' selected' : '')
const checked = (o: Notice, k: string, value: string) => (o.values?.[k] === value ? ' checked' : '')
const csrf = (f: Frame) => `<input type="hidden" name="csrf" value="${esc(f.csrf)}">`
const alerts = (o: Notice) =>
  `${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}${o.done ? `<p class="alert ok" role="status">${esc(o.done)}</p>` : ''}`
const personHref = (n: string) => `/people/${encodeURIComponent(n)}`
const craneHref = (n: string) => `/cranes/${encodeURIComponent(n)}`

type Evidence = CertificationFile['evidence'][number]

// ── certification evidence ────────────────────────────────────────────────────

export const kindTitle = (v: VerticalConfig, kind: string) => v.certification_file?.evidence_kinds[kind] ?? kind
export const programTitle = (v: VerticalConfig, id: string | null) => (id ? (v.certification_programs.find((p) => p.id === id)?.title ?? id) : null)

function evidenceItem(vertical: VerticalConfig, e: Evidence, tz: string, file: CertificationFile, canFile: boolean): string {
  const lines = detailLines(vertical, e, printDay)
  return `<li><strong>${esc(kindTitle(vertical, e.kind))}</strong> · ${esc(day(e.event_date))} · <span class="${e.result === 'pass' || e.result === 'eligible' || e.result === 'noted' ? '' : 'bad-text'}">${esc(RESULT_TITLES[e.result])}${e.score !== null ? `, ${esc(e.score)}` : ''}</span>
  <br><span class="muted">${esc(programTitle(vertical, e.program) ?? 'Not under one program')}${e.conducted_by ? ` · conducted by ${esc(e.conducted_by)}` : ''}</span>
  ${lines.length ? `<br>${lines.map(esc).join('<br>')}` : ''}
  ${e.summary ? `<br>${esc(e.summary)}` : ''}
  <br><span class="muted">Entered${e.recorded_at ? ` ${esc(printTime(e.recorded_at, tz))}` : ''} by ${esc(e.recorded_by ?? '—')}</span>
  ${documentLines(file, 'evidence', e.id, canFile, tz)}</li>`
}

/** What the file holds toward a certification: met, or what is missing; the credentials' limits; what it would rely on, and how long it could run. */
export function readinessBlock(vertical: VerticalConfig, r: Readiness): string {
  return `<div class="${r.ready ? '' : 'alert warn'}">
  ${
    r.ready
      ? `<p class="ok-text">${r.no_requirements ? `${esc(r.program_title)} lists no evidence it requires; the decision rests on the person who records it.` : `Every requirement of ${esc(r.program_title)}, ${esc(r.class_title.toLowerCase())}, is met by what is on file.`}</p>`
      : `<p><strong>Not yet: ${esc(r.program_title)}, ${esc(r.class_title.toLowerCase())}.</strong></p><ul>${r.problems.map((p) => `<li>${esc(p.charAt(0).toUpperCase() + p.slice(1))}.</li>`).join('')}${r.retraining ? `<li>Retraining is owed: ${esc(r.retraining)}.</li>` : ''}</ul>`
  }
  ${r.replaces && r.renewed.length ? `<p>This would follow the certification of ${esc(day(r.replaces))}, so it rests on a new ${r.renewed.map(esc).join(' and a new ')}, dated after it.</p>` : ''}
  ${r.limits.length ? `<p>A credential relied on is limited to ${r.limits.map(esc).join('; ')}: a certification carries that limit in its conditions.</p>` : ''}
  ${r.relied_on.length ? `<p class="muted">What it would rely on: ${r.relied_on.map((e) => `${esc(kindTitle(vertical, e.kind))}, ${esc(day(e.event_date))}`).join('; ')}.</p>` : ''}
  ${r.latest_expiry ? `<p class="muted">It could run to ${esc(day(r.latest_expiry))} at the latest, when what it relies on runs out.</p>` : ''}
</div>`
}

export interface EvidenceSection {
  file: CertificationFile
  vertical: VerticalConfig
  /** The program and class asked about, and what the file holds toward it. */
  check: { program: string; service_class: string; result: Readiness | null } | null
  canRecord: boolean
  /** This account may record a decision on this person. */
  canDecide?: boolean
  /** Why this account may not enter evidence for this person, where it may not. */
  whyNot: string | null
}

/** On a person's page: the evidence on file, and what it holds toward a certification. */
export function evidenceSection(f: Frame, o: EvidenceSection): string {
  const tz = f.time_zone ?? 'UTC'
  const n = o.file.worker.number
  const list = o.file.evidence.filter((e) => !NOT_ENTERED.has(e.kind)).sort((a, b) => (a.event_date < b.event_date ? 1 : a.event_date > b.event_date ? -1 : 0))
  const options = o.vertical.certification_programs
    .flatMap((p) => p.service_classes.map((c) => ({ value: `${p.id}:${c.id}`, title: `${p.title}, ${c.title.toLowerCase()}` })))
    .map((x) => `<option value="${esc(x.value)}"${o.check && `${o.check.program}:${o.check.service_class}` === x.value ? ' selected' : ''}>${esc(x.title)}</option>`)
    .join('')
  const r = o.check?.result
  const result = !o.check
    ? ''
    : !r
      ? '<p class="alert stop">There is no such program or class.</p>'
      : `${readinessBlock(o.vertical, r)}
${o.canDecide ? `<div class="actions"><a class="primary" href="${personHref(n)}/decision?check=${encodeURIComponent(`${o.check.program}:${o.check.service_class}`)}">Record a decision on this</a></div>` : ''}
<p class="muted">This reads the file; it certifies no one. A certification is a decision a person records, and the file is checked again when it is.</p>`
  return `<section class="card" id="evidence"><div class="title-row"><h2>Evidence on file</h2>${o.canRecord ? `<div class="actions"><a class="primary" href="${personHref(n)}/evidence">Enter evidence</a></div>` : ''}</div>
${o.whyNot ? `<p class="muted">${esc(o.whyNot)}</p>` : ''}
${list.length ? `<ul class="list">${list.map((e) => evidenceItem(o.vertical, e, tz, o.file, o.canRecord)).join('')}</ul>` : '<p class="muted">No evidence on file.</p>'}
</section>
<section class="card" id="readiness"><h2>What the file holds toward a certification</h2>
<form method="get" action="${personHref(n)}#readiness" class="stack"><label>Program and class<select name="check" required><option value="">Choose one</option>${options}</select></label><button>Check the file</button></form>
${result}
</section>`
}

export interface EvidenceForm extends Notice {
  file: CertificationFile
  vertical: VerticalConfig
  today: string
  /** The kind and program chosen in the first step; none until then. */
  kind: string | null
  program: string | null
}

export function evidenceNewPage(f: Frame, o: EvidenceForm): string {
  const v0 = o.vertical
  const n = o.file.worker.number
  const name = o.file.worker.name
  const cf = v0.certification_file!
  if (!o.kind) {
    const kinds = Object.entries(cf.evidence_kinds).filter(([k]) => !NOT_ENTERED.has(k))
    return layout(
      f,
      `<h1>Enter evidence <span class="muted">for ${esc(name)}</span></h1>
${alerts(o)}
<section class="card"><form method="get" action="${personHref(n)}/evidence" class="stack">
  <label>What it is<select name="kind" required><option value="">Choose one</option>${kinds.map(([k, t]) => `<option value="${esc(k)}"${selected(o, 'kind', k)}>${esc(t)}</option>`).join('')}</select></label>
  <label>Under<select name="program"><option value="">Not under one program</option>${v0.certification_programs.map((p) => `<option value="${esc(p.id)}"${selected(o, 'program', p.id)}>${esc(p.title)}</option>`).join('')}</select></label>
  <button class="primary">Next</button>
  <p class="muted">Then the form asks only for what that kind of evidence says. Stopping and returning to service are on the person's page.</p>
</form></section>`,
    )
  }
  const detail = cf.evidence_details[o.kind]
  const program = o.program ? v0.certification_programs.find((p) => p.id === o.program) : undefined
  const field = (fd: NonNullable<typeof detail>['fields'][number]) => {
    const key = `d_${fd.id}`
    const label = `${esc(fd.label)}${fd.required ? '' : ' <span class="muted">(if it says)</span>'}`
    const choices = fd.values ? Object.entries(fd.values) : fd.service_class && program ? program.service_classes.map((c) => [c.id, c.title] as const) : null
    if (choices) {
      return `<label>${label}<select name="${key}"${fd.required ? ' required' : ''}><option value="">Choose one</option>${choices.map(([id, t]) => `<option value="${esc(id)}"${selected(o, key, id)}>${esc(t)}</option>`).join('')}</select></label>`
    }
    return `<label>${label}<input name="${key}"${fd.required ? ' required' : ''} value="${v(o, key)}"></label>`
  }
  const conducted = detail?.conducted_by === 'required'
  return layout(
    f,
    `<h1>${esc(kindTitle(v0, o.kind))} <span class="muted">for ${esc(name)}</span></h1>
<p class="muted">${esc(program?.title ?? 'Not under one program')} · <a href="${personHref(n)}/evidence">Choose another kind</a></p>
${alerts(o)}
<section class="card"><form method="post" action="${personHref(n)}/evidence" class="stack">${csrf(f)}
  <input type="hidden" name="kind" value="${esc(o.kind)}"><input type="hidden" name="program" value="${esc(o.program ?? '')}">
  <div class="row2">
    <label>Dated<input type="date" name="event_date" required max="${esc(o.today)}" value="${v(o, 'event_date')}"></label>
    <label>Result<select name="result">${Object.entries(RESULT_TITLES).map(([k, t]) => `<option value="${k}"${selected(o, 'result', k) || (!o.values?.result && k === 'pass' ? ' selected' : '')}>${esc(t)}</option>`).join('')}</select></label>
  </div>
  <div class="row2">
    <label>Conducted or issued by${conducted ? '' : ' <span class="muted">(if known)</span>'}<input name="conducted_by"${conducted ? ' required' : ''} value="${v(o, 'conducted_by')}"></label>
    <label>Score <span class="muted">(if there is one)</span><input name="score" inputmode="decimal" value="${v(o, 'score')}"></label>
  </div>
  ${(detail?.fields ?? []).map(field).join('')}
  ${detail && detail.valid_until !== 'none' ? `<label>${esc(detail.valid_until_label)}${detail.valid_until === 'optional' ? ' <span class="muted">(if it says)</span>' : ''}<input type="date" name="valid_until"${detail.valid_until === 'required' ? ' required' : ''} value="${v(o, 'valid_until')}"></label>` : ''}
  <label>What it shows<textarea name="summary" required>${v(o, 'summary')}</textarea></label>
  <label>Where the original is kept <span class="muted">(optional)</span><input name="source" value="${v(o, 'source')}" placeholder="e.g. the card, scanned to the personnel file"></label>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(EVIDENCE_ATTEST)}</span></label>
  <button class="primary">Enter it</button>
  <p class="muted">Evidence is written once. A mistake is put right by entering the evidence again, correctly, and the first entry stays on record.</p>
</form></section>`,
  )
}

// ── assembly and disassembly ──────────────────────────────────────────────────

export interface AssemblySection {
  number: string
  type: string
  file: EquipmentFile
  cfg: EquipmentRecords
  canRecord: boolean
}

/** On a crane's page: its assembly and disassembly work, newest first. Empty for a crane no such work is done on. */
export function assemblySection(f: Frame, o: AssemblySection): string {
  const a = o.cfg.assembly
  if (!a || !a.kinds.some((k) => appliesTo(k.applies_to, o.type))) return ''
  const tz = f.time_zone ?? 'UTC'
  const jobs = [...o.file.assemblies].sort((x, y) => (x.started_on < y.started_on ? 1 : x.started_on > y.started_on ? -1 : 0))
  const role = (id: string) => a.crew_roles.find((r) => r.id === id)?.title ?? id
  const check = (id: string) => a.checks.find((c) => c.id === id)?.label ?? id
  const job = (j: EquipmentFile['assemblies'][number]) => {
    const na = j.checks.filter((c) => c.result === 'not_applicable').length
    return `<li><strong>${esc(workOf(o.cfg, j.work)?.title ?? j.work)}</strong> · ${esc(day(j.started_on))}${j.completed_on !== j.started_on ? ` to ${esc(day(j.completed_on))}` : ''} · ${esc(j.site)}
  <br>Directed by ${esc(j.director_name)} <span class="muted">${esc(j.director_number)}</span> · ${esc(a.procedures[j.procedures] ?? j.procedures)}, ${j.procedures_reviewed ? 'reviewed before the work' : `not reviewed first: ${esc(j.used_before ?? '')}`}
  <br>${esc(j.configuration)}
  <br><span class="muted">Crew: ${j.crew.map((m) => `${esc(m.name)} (${esc(role(m.role).toLowerCase())}${m.briefed ? ', instructed' : ''})`).join(', ')}</span>
  <details><summary>${j.checks.length - na} check${j.checks.length - na === 1 ? '' : 's'} done${na ? `, ${na} not applying` : ''}</summary><ul>${j.checks
    .map((c) => `<li>${esc(check(c.check))}: ${c.result === 'done' ? 'done' : 'does not apply'}${c.note ? `. <span class="muted">${esc(c.note)}</span>` : ''}</li>`)
    .join('')}</ul></details>
  ${j.summary ? `<span class="muted">${esc(j.summary)}</span><br>` : ''}<span class="muted">Entered${j.recorded_at ? ` ${esc(printTime(j.recorded_at, tz))}` : ''} by ${esc(j.recorded_by ?? '—')}</span></li>`
  }
  return `<section class="card" id="assembly"><div class="title-row"><h2>${esc(a.title)}</h2>${o.canRecord ? `<div class="actions"><a href="${craneHref(o.number)}/assembly">Record the work</a></div>` : ''}</div>
${jobs.length ? `<ul class="list">${jobs.map(job).join('')}</ul>` : '<p class="muted">None on record.</p>'}
<p class="basis">${esc(a.authority)}</p></section>`
}

export interface AssemblyForm extends Notice {
  number: string
  type: string
  type_title: string
  cfg: EquipmentRecords
  /** The work chosen in the first step; none until then. */
  work: string | null
  people: { number: string; name: string }[]
  /** People certified, today, to direct this work on this type. */
  directors: string[]
  today: string
}

export const CREW_ROWS = 8

export function assemblyNewPage(f: Frame, o: AssemblyForm): string {
  const a = o.cfg.assembly!
  const n = o.number
  const kinds = a.kinds.filter((k) => appliesTo(k.applies_to, o.type))
  if (!o.work) {
    return layout(
      f,
      `<h1>${esc(a.title)} <span class="muted">on ${esc(n)}</span></h1>
${alerts(o)}
<section class="card"><form method="get" action="${craneHref(n)}/assembly" class="stack">
  <label>The work<select name="work" required><option value="">Choose one</option>${kinds.map((k) => `<option value="${esc(k.id)}">${esc(k.title)}</option>`).join('')}</select></label>
  <button class="primary">Next</button>
  <p class="muted">Then the form asks for the checks that apply to that work on ${esc(o.type_title.toLowerCase())}.</p>
</form></section>`,
    )
  }
  const work = workOf(o.cfg, o.work)!
  const checks = a.checks.filter((c) => appliesTo(c.applies_to, o.type) && appliesTo(c.work, o.work!))
  const people = (key: string, first: string) =>
    `<option value="">${esc(first)}</option>${o.people.map((p) => `<option value="${esc(p.number)}"${selected(o, key, p.number)}>${esc(p.name)} (${esc(p.number)})${key === 'director_number' && o.directors.includes(p.number) ? ' · certified' : ''}</option>`).join('')}`
  const crewRow = (i: number) => `<div class="row3">
    <label>${i === 0 ? 'On the roster' : '<span class="sr">On the roster</span>'}<select name="crew_${i}_person">${people(`crew_${i}_person`, 'No one')}</select></label>
    <label>${i === 0 ? 'Or name, if not on it' : '<span class="sr">Or name</span>'}<input name="crew_${i}_name" value="${v(o, `crew_${i}_name`)}"></label>
    <label>${i === 0 ? 'Role' : '<span class="sr">Role</span>'}<select name="crew_${i}_role">${a.crew_roles.map((r) => `<option value="${esc(r.id)}"${selected(o, `crew_${i}_role`, r.id)}>${esc(r.title)}</option>`).join('')}</select></label>
  </div>
  <label class="check"><input type="checkbox" name="crew_${i}_briefed" value="yes"${checked(o, `crew_${i}_briefed`, 'yes')}> <span>Instructed before the work began</span></label>`
  const checkItem = (c: (typeof checks)[number]) => `<div class="item">
    <p><strong>${esc(c.label)}</strong> <span class="muted">(${esc(c.authority)})</span></p>
    <div class="actions"><label><input type="radio" name="k_${esc(c.id)}" value="done"${checked(o, `k_${c.id}`, 'done')}> Done</label>${c.may_be_not_applicable ? `<label><input type="radio" name="k_${esc(c.id)}" value="not_applicable"${checked(o, `k_${c.id}`, 'not_applicable')}> Does not apply</label>` : ''}</div>
    <label>Note <span class="muted">(${c.note_required ? 'what was done; needed' : 'needed when it does not apply'})</span><input name="n_${esc(c.id)}" value="${v(o, `n_${c.id}`)}"></label>
  </div>`
  return layout(
    f,
    `<h1>${esc(work.title)} <span class="muted">of ${esc(n)}</span></h1>
<p class="muted">${esc(o.type_title)} · <a href="${craneHref(n)}/assembly">Choose other work</a></p>
${alerts(o)}
<form method="post" action="${craneHref(n)}/assembly" class="stack">${csrf(f)}
  <input type="hidden" name="work" value="${esc(o.work)}">
  <section class="card"><h2>The job</h2>
  <label>Site<input name="site" required value="${v(o, 'site')}"></label>
  <div class="row2">
    <label>Started<input type="date" name="started_on" required max="${esc(o.today)}" value="${v(o, 'started_on')}"></label>
    <label>Completed<input type="date" name="completed_on" required max="${esc(o.today)}" value="${v(o, 'completed_on')}"></label>
  </div>
  <label>How it is configured<textarea name="configuration" required placeholder="e.g. 8 mast sections, 60 m jib, 4 counterweight slabs">${v(o, 'configuration')}</textarea></label></section>
  <section class="card"><h2>${esc(a.director.title)} and procedures</h2>
  <label>${esc(a.director.title)}<select name="director_number" required>${people('director_number', 'Choose one')}</select></label>
  <label>Procedures followed<select name="procedures">${Object.entries(a.procedures).map(([k, t]) => `<option value="${esc(k)}"${selected(o, 'procedures', k)}>${esc(t)}</option>`).join('')}</select></label>
  <label class="check"><input type="checkbox" name="procedures_reviewed" value="yes"${checked(o, 'procedures_reviewed', 'yes')}> <span>The ${esc(a.director.title)} reviewed the procedures before the work began</span></label>
  <label>If not reviewed: ${esc(a.review.instead)}<input name="used_before" value="${v(o, 'used_before')}"></label>
  <p class="muted">${esc(a.review.authority)}</p></section>
  <section class="card"><h2>The crew</h2>${Array.from({ length: CREW_ROWS }, (_, i) => crewRow(i)).join('')}
  <p class="muted">A role tied to a certification is filled only by a person certified for it on every day of the work. ${esc(a.briefing.authority)}</p></section>
  <section class="card"><h2>Each check: answer every one</h2>${checks.map(checkItem).join('')}</section>
  <section class="card">
  <label>Summary <span class="muted">(optional)</span><textarea name="summary">${v(o, 'summary')}</textarea></label>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(ASSEMBLY_ATTEST)}</span></label>
  <button class="primary">Record the work</button>
  <p class="muted">Refused, with nothing written, if the ${esc(a.director.title)} or anyone on the crew is not certified on the days of the work, a check is not answered, or an inspection the work needs first is not on record.</p></section>
</form>`,
  )
}
