import type { CertificationFile, EquipmentFile } from '../compliance/records.ts'
import type { EquipmentRecords } from '../config/schema.ts'
import type { CraneRow } from '../equipment/board.ts'
import { type Tag, type WindLimit, type WindReading, PHOTO_LIMITS, WIND_SOURCE_TITLES, WIND_SOURCES } from '../equipment/field.ts'
import type { Deficiency } from '../equipment/records.ts'
import { itemLabel, kindOf } from '../equipment/records.ts'
import { printTime } from '../export/dates.ts'
import type { PhotoInfo } from '../db/field.ts'
import type { LateEntry } from '../db/entries.ts'
import { type Frame, craneCard, craneStatus, day, esc, layout } from './pages.ts'

/**
 * The field screens: cranes, an inspection with photos, a tag, the wind, and
 * the roster. Each form asks for every answer the record needs and chooses
 * none for the person; the server's rules decide whether it is written.
 */

export const ATTEST = {
  inspection: 'I made this inspection myself, on the day shown, and this record is true and complete.',
  crane: "I checked this crane against its data plate, and this record is true.",
  service: 'I am authorized to make this change, and the reason given is true.',
} as const

type Values = Record<string, string>
interface Notice {
  error?: string
  done?: string
  values?: Values
}

const v = (o: Notice, k: string) => esc(o.values?.[k] ?? '')
const checked = (o: Notice, k: string, value: string) => (o.values?.[k] === value ? ' checked' : '')
const selected = (o: Notice, k: string, value: string) => (o.values?.[k] === value ? ' selected' : '')
const csrf = (f: Frame) => `<input type="hidden" name="csrf" value="${esc(f.csrf)}">`
const alerts = (o: Notice) =>
  `${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}${o.done ? `<p class="alert ok" role="status">${esc(o.done)}</p>` : ''}`
const craneHref = (n: string) => `/cranes/${encodeURIComponent(n)}`
export const photoInputs = (o: { error?: string }, legend = 'Photos') => `<fieldset><legend>${esc(legend)} (up to ${PHOTO_LIMITS.count}, ${PHOTO_LIMITS.bytes / 1024 / 1024} MB each)</legend>
  <label>Take a photo<input type="file" name="photos" accept="image/*" capture="environment"></label>
  <label>Or add from the phone<input type="file" name="photos" accept="image/*" multiple></label>
  ${o.error ? '<p class="muted">Photos are not kept when a form is refused: add them again.</p>' : ''}
</fieldset>`
const thumbs = (photos: PhotoInfo[]) =>
  photos.length ? `<div class="photos">${photos.map((ph) => `<a href="/photos/${esc(ph.id)}"><img src="/photos/${esc(ph.id)}" alt="${esc(ph.caption ?? 'Photo')}" loading="lazy"></a>`).join('')}</div>` : ''

// ── cranes ────────────────────────────────────────────────────────────────────

export function cranesPage(f: Frame, o: { cranes: CraneRow[]; canRegister: boolean; done?: string }): string {
  return layout(
    f,
    `<div class="title-row"><h1>Cranes</h1>${o.canRegister ? '<div class="actions"><a class="primary" href="/cranes/new">Register a crane</a></div>' : ''}</div>
${alerts(o)}
${o.cranes.length ? `<div class="cranes">${o.cranes.map((c) => craneCard(c, f.time_zone)).join('')}</div>` : '<p class="muted">No cranes on record yet.</p>'}`,
  )
}

export function craneNewPage(f: Frame, o: Notice & { types: { id: string; title: string }[] }): string {
  return layout(
    f,
    `<h1>Register a crane</h1>
${alerts(o)}
<section class="card"><form method="post" action="/cranes/new" class="stack">
  ${csrf(f)}
  <label>Crane number<input name="equipment_number" required maxlength="40" value="${v(o, 'equipment_number')}" autocapitalize="characters"></label>
  <label>Type<select name="equipment_type" required><option value="">Choose a type</option>${o.types.map((t) => `<option value="${esc(t.id)}"${selected(o, 'equipment_type', t.id)}>${esc(t.title)}</option>`).join('')}</select></label>
  <label>Make<input name="make" value="${v(o, 'make')}"></label>
  <label>Model<input name="model" value="${v(o, 'model')}"></label>
  <label>Serial number<input name="serial_number" value="${v(o, 'serial_number')}"></label>
  <label>Description<input name="description" value="${v(o, 'description')}" placeholder="e.g. 40-ton telescopic crane"></label>
  <fieldset><legend>Wind limit (from the manufacturer)</legend>
    <label>Highest wind for working, mph<input name="max_mph" inputmode="decimal" value="${v(o, 'max_mph')}"></label>
    <label>Where it comes from<input name="limit_source" value="${v(o, 'limit_source')}" placeholder="Manual or load chart, section or page"></label>
    <p class="muted">Leave both empty to add the limit later. Wind readings for a crane with no limit cannot be judged.</p>
  </fieldset>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(ATTEST.crane)}</span></label>
  <button class="primary">Register</button>
</form></section>`,
  )
}

export interface CraneView extends Notice {
  row: CraneRow
  file: EquipmentFile
  cfg: EquipmentRecords
  tags: Tag[]
  limits: WindLimit[]
  readings: WindReading[]
  photos: PhotoInfo[]
  /** The kinds of inspection made on this crane's type, for an account that may inspect. */
  kinds: { id: string; title: string }[]
  canClear: boolean
  canSetLimit: boolean
  /** Whether this account may print the crane record. */
  canPrint?: boolean
  /** The set-up and device sections, for a crane that has them. */
  extra?: string
  /** Records taken on a phone with no signal and sent later, by record id. */
  late?: Map<string, LateEntry>
}

/** How far apart two clocks were, in words. */
const clockWords = (seconds: number) => {
  const m = Math.round(Math.abs(seconds) / 60)
  return m < 120 ? `${m} minute${m === 1 ? '' : 's'}` : `${Math.round(m / 60)} hours`
}

/** The line under a record that was taken with no signal and reached the app later. */
export function lateLine(e: LateEntry | undefined, time: (t: string) => string): string {
  if (!e) return ''
  const clock =
    Math.abs(e.clock_off_seconds) > 120
      ? ` The phone's clock was ${clockWords(e.clock_off_seconds)} ${e.clock_off_seconds > 0 ? 'ahead of' : 'behind'} the app's when it was sent (the phone said ${time(e.taken_at)}); the time shown is corrected for it.`
      : ''
  return `<br><span class="late">Taken on a phone with no signal at ${time(e.record_time)}; reached the app at ${time(e.received_at)}.${clock}</span>`
}

export function cranePage(f: Frame, o: CraneView): string {
  const tz = f.time_zone ?? 'UTC'
  const n = o.row.number
  const time = (t: string | null) => esc(printTime(t, tz))
  const photosOf = (where: (p: PhotoInfo) => boolean) => thumbs(o.photos.filter(where))
  const late = (id: string) => lateLine(o.late?.get(id), (t) => time(t))
  const open = o.tags.filter((t) => !t.cleared)
  const tagItem = (t: Tag) => `<li>
  <strong class="${t.cleared ? '' : 'bad-text'}">${t.cleared ? 'Taken off' : 'On'}</strong> · tagged ${time(t.tagged_at)} by ${esc(t.tagged_by)}${t.tag_location ? ` · tag at ${esc(t.tag_location)}` : ''}${late(t.id)}
  <br>${esc(t.reason)}
  ${photosOf((p) => p.tag_id === t.id)}
  ${t.cleared ? `<br><span class="muted">Taken off ${time(t.cleared.cleared_at)} by ${esc(t.cleared.cleared_by)}${t.cleared.cleared_by_title ? `, ${esc(t.cleared.cleared_by_title)}` : ''}: ${esc(t.cleared.what_was_done)}</span>` : ''}
  ${
    !t.cleared && o.canClear
      ? `<form method="post" action="/tags/${esc(t.id)}/clear" class="stack">${csrf(f)}<label>What was done about it<textarea name="what_was_done" required></textarea></label><button class="primary">Take the tag off</button></form>`
      : ''
  }
</li>`
  const inspections = [...o.file.inspections].sort((a, b) => (a.inspected_on < b.inspected_on ? 1 : a.inspected_on > b.inspected_on ? -1 : (b.recorded_at ?? '') < (a.recorded_at ?? '') ? -1 : 1)).slice(0, 15)
  const limit = o.limits.filter((l) => l.equipment_number === n).at(-1)
  const readings = o.readings.filter((r) => r.equipment_number === n).slice(-8).reverse()
  return layout(
    f,
    `<div class="title-row"><h1>${esc(n)}</h1><strong class="${craneStatus(o.row).cls}">${craneStatus(o.row).text}</strong></div>
${alerts(o)}
<div class="actions">
  ${o.kinds.map((k) => `<a href="/inspect?crane=${encodeURIComponent(n)}&amp;kind=${encodeURIComponent(k.id)}"${k.id === 'shift' ? ' class="primary"' : ''}>${esc(k.title)}</a>`).join('')}
  <a href="/tag?crane=${encodeURIComponent(n)}">Tag out</a>
  <a href="/wind?crane=${encodeURIComponent(n)}">Log wind</a>
  <a href="/lifts">Lifts and load charts</a>
  ${o.canPrint ? `<a href="/cranes/${encodeURIComponent(n)}/record">Print the crane record</a>` : ''}
</div>
<div class="cranes">${craneCard(o.row, tz, false)}</div>
<section class="card"><h2>Tags</h2>${o.tags.length ? `<ul class="list">${[...open, ...o.tags.filter((t) => t.cleared).reverse()].map(tagItem).join('')}</ul>` : '<p class="muted">No tags on record.</p>'}
${open.length && !o.canClear ? '<p class="muted">A tag is taken off by a person designated to take tags off.</p>' : ''}</section>
${o.extra ?? ''}
<section class="card"><h2>Wind</h2>
  <p>${limit ? `Limit <strong>${esc(limit.max_mph)} mph</strong> · ${esc(limit.source)} <span class="muted">(entered by ${esc(limit.recorded_by)})</span>` : '<span class="bad-text">No wind limit on record.</span>'}</p>
  ${readings.length ? `<ul class="list">${readings.map((r) => `<li>${time(r.read_at)}: ${esc(r.speed_mph)} mph${r.gust_mph !== null ? `, gusts ${esc(r.gust_mph)}` : ''} · ${esc(WIND_SOURCE_TITLES[r.source])} · ${esc(r.recorded_by)}${r.note ? `<br><span class="muted">${esc(r.note)}</span>` : ''}${late(r.id)}</li>`).join('')}</ul>` : '<p class="muted">No readings today.</p>'}
  ${
    o.canSetLimit
      ? `<form method="post" action="${craneHref(n)}/wind-limit" class="stack">${csrf(f)}<label>New limit, mph<input name="max_mph" inputmode="decimal" required></label><label>Where it comes from<input name="source" required placeholder="Manual or load chart, section or page"></label><button>Record the limit</button><p class="muted">A new limit replaces the one before it; both stay on record.</p></form>`
      : ''
  }
</section>
<section class="card"><h2>Inspections</h2>${
      inspections.length
        ? `<ul class="list">${inspections
            .map((i) => {
              const found = i.items.filter((a) => a.result === 'deficiency')
              return `<li><strong>${esc(kindOf(o.cfg, i.kind)?.title ?? i.kind)}</strong> · ${esc(day(i.inspected_on))} · ${esc(i.inspected_by)}${found.length ? `<br><span class="bad-text">${found.map((a) => `${esc(itemLabel(o.cfg, i.kind, a.item))}${a.note ? `: ${esc(a.note)}` : ''}`).join('; ')}</span>` : ''}${late(i.id)}${i.summary ? `<br><span class="muted">${esc(i.summary)}</span>` : ''}${photosOf((p) => p.inspection_id === i.id)}</li>`
            })
            .join('')}</ul>`
        : '<p class="muted">No inspections on record.</p>'
    }</section>
<section class="card"><h2>On record</h2><table><tbody>
  <tr><td>Type</td><td>${esc(o.row.type_title)}</td></tr>
  <tr><td>Make and model</td><td>${esc([o.file.equipment.make, o.file.equipment.model].filter(Boolean).join(' ') || '—')}</td></tr>
  <tr><td>Serial number</td><td>${esc(o.file.equipment.serial_number ?? '—')}</td></tr>
  <tr><td>Registered</td><td>${time(o.file.equipment.recorded_at)} by ${esc(o.file.equipment.recorded_by)}</td></tr>
</tbody></table></section>`,
  )
}

// ── inspection ────────────────────────────────────────────────────────────────

export interface InspectView extends Notice {
  crane: { number: string; type: string; type_title: string }
  cfg: EquipmentRecords
  kind: EquipmentRecords['inspections'][number]
  /** Deficiencies open today: those being watched are checked again where the kind does so; any may be corrected where the kind records corrections. */
  open: Deficiency[]
  today: string
  inspector: string
  /** Why the account may not make this inspection today, where it may not. */
  notDesignated: string | null
}

const DISPOSITION_TITLE = { not_a_hazard: 'Not a hazard', monitor: 'Watch it', hazard: 'Hazard: out of service' } as const
const refOf = (d: Deficiency) => `${d.ref.inspection_id}/${d.ref.item}`

export function inspectPage(f: Frame, o: InspectView): string {
  const k = o.kind
  const items = k.items.filter((i) => !i.applies_to || i.applies_to.includes(o.crane.type))
  const item = (i: (typeof items)[number]) => `<div class="item">
  <strong>${esc(i.label)}</strong>
  <div class="choices" role="radiogroup" aria-label="${esc(i.label)}">
    <label><input type="radio" name="r_${esc(i.id)}" value="ok"${checked(o, `r_${i.id}`, 'ok')}> OK</label>
    <label><input type="radio" name="r_${esc(i.id)}" value="deficiency"${checked(o, `r_${i.id}`, 'deficiency')}> Deficiency</label>
    <label><input type="radio" name="r_${esc(i.id)}" value="not_applicable"${checked(o, `r_${i.id}`, 'not_applicable')}> Does not apply</label>
  </div>
  <label>Note <span class="muted">(what was found; why it does not apply)</span><input name="n_${esc(i.id)}" value="${v(o, `n_${i.id}`)}"></label>
  <label>If a deficiency, it is<select name="d_${esc(i.id)}"><option value="">—</option>${k.dispositions.map((d) => `<option value="${d}"${selected(o, `d_${i.id}`, d)}>${DISPOSITION_TITLE[d]}</option>`).join('')}</select></label>
</div>`
  const watched = k.checks_monitored ? o.open.filter((d) => d.status === 'monitor') : []
  const monitored = watched.length
    ? `<fieldset><legend>Deficiencies being watched: check each again</legend>${watched
        .map(
          (d, i) => `<div class="item"><input type="hidden" name="m_${i}" value="${esc(refOf(d))}">
  <strong>${esc(d.label)}</strong> <span class="muted">found ${esc(day(d.found_on))} in the ${esc(d.found_in.toLowerCase())}${d.note ? `: ${esc(d.note)}` : ''}</span>
  <label>What you found now<input name="m_${i}_note" value="${v(o, `m_${i}_note`)}"></label>
  <div class="choices"><label><input type="radio" name="m_${i}_disp" value="monitor"${checked(o, `m_${i}_disp`, 'monitor')}> Keep watching</label><label><input type="radio" name="m_${i}_disp" value="hazard"${checked(o, `m_${i}_disp`, 'hazard')}> Now a hazard</label></div>
</div>`,
        )
        .join('')}</fieldset>`
    : ''
  const corrects =
    k.returns_to_service && o.open.length
      ? `<fieldset><legend>Deficiencies corrected</legend>${o.open
          .map(
            (d, i) => `<div class="item"><label class="check"><input type="checkbox" name="c_${i}" value="${esc(refOf(d))}"${o.values?.[`c_${i}`] ? ' checked' : ''}> <span>${esc(d.label)} <span class="muted">(${d.status === 'hazard' ? 'hazard' : 'watched'}, found ${esc(day(d.found_on))}${d.note ? `: ${esc(d.note)}` : ''})</span></span></label>
  <label>How it was corrected<input name="c_${i}_note" value="${v(o, `c_${i}_note`)}"></label></div>`,
          )
          .join('')}</fieldset>`
      : ''
  const loadTest = k.load_test
    ? `<fieldset><legend>Load test</legend>
  <label>Weights used<input name="lt_weights" value="${v(o, 'lt_weights')}"></label>
  <label>Test load<input name="lt_load" value="${v(o, 'lt_load')}"></label>
  <label>Procedure followed<input name="lt_procedure" value="${v(o, 'lt_procedure')}"></label>
  <div class="choices"><label><input type="radio" name="lt_result" value="pass"${checked(o, 'lt_result', 'pass')}> Passed</label><label><input type="radio" name="lt_result" value="fail"${checked(o, 'lt_result', 'fail')}> Failed</label></div>
</fieldset>`
    : ''
  return layout(
    f,
    `<h1>${esc(k.title)}: ${esc(o.crane.number)}</h1>
<p class="muted">${esc(o.crane.type_title)} · ${esc(k.authority)}</p>
${o.notDesignated ? `<p class="alert stop">${esc(o.notDesignated)}</p>` : ''}
${alerts(o)}
<form method="post" action="/inspect" enctype="multipart/form-data" class="stack">
  ${csrf(f)}
  <input type="hidden" name="taken_by" value="${esc(f.account?.id ?? '')}">
  <input type="hidden" name="crane" value="${esc(o.crane.number)}"><input type="hidden" name="kind" value="${esc(k.id)}">
  <p>Inspected by <strong>${esc(o.inspector)}</strong> on <strong>${esc(day(o.today))}</strong></p>
  <label>Site<input name="site" value="${v(o, 'site')}"></label>
  <fieldset><legend>Each item: answer every one</legend>${items.map(item).join('')}</fieldset>
  ${monitored}${corrects}${loadTest}
  <label>Summary<textarea name="summary">${v(o, 'summary')}</textarea></label>
  ${photoInputs(o)}
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(ATTEST.inspection)}</span></label>
  <button class="primary">Record the inspection</button>
  <p class="muted">The record is refused if an item is unanswered, a deficiency is not described or decided, or you are not designated for this inspection today. Nothing is saved until it is accepted.</p>
</form>`,
  )
}

// ── tag ───────────────────────────────────────────────────────────────────────

export function tagPage(f: Frame, o: Notice & { cranes: { number: string; status: string }[]; authority: string }): string {
  return layout(
    f,
    `<h1>Tag a crane out of service</h1>
<p>Anyone who sees a reason to stop a crane tags it. While the tag is on, the crane is not to be used, whoever is assigned to it. <span class="muted">${esc(o.authority)}</span></p>
${alerts(o)}
<section class="card"><form method="post" action="/tag" enctype="multipart/form-data" class="stack">
  ${csrf(f)}
  <input type="hidden" name="taken_by" value="${esc(f.account?.id ?? '')}">
  <label>Crane<select name="crane" required><option value="">Choose a crane</option>${o.cranes.map((c) => `<option value="${esc(c.number)}"${selected(o, 'crane', c.number)}>${esc(c.number)} · ${esc(c.status)}</option>`).join('')}</select></label>
  <label>Why it is stopped<textarea name="reason" required>${v(o, 'reason')}</textarea></label>
  <label>Where the tag is<input name="tag_location" value="${v(o, 'tag_location')}" placeholder="e.g. cab controls"></label>
  ${photoInputs(o)}
  <button class="primary danger">Tag it out</button>
</form></section>`,
  )
}

// ── wind ──────────────────────────────────────────────────────────────────────

export function windPage(f: Frame, o: Notice & { cranes: CraneRow[] }): string {
  const rows = o.cranes
    .map((c) => {
      const w = c.wind
      const reading = w.latest ? `${esc(w.latest.speed_mph)}${w.latest.gust_mph !== null ? ` / ${esc(w.latest.gust_mph)}` : ''} mph<br><span class="muted">${esc(printTime(w.latest.read_at, f.time_zone ?? 'UTC').replace(/^.*, (\d\d:\d\d [AP]M)/, '$1'))}</span>` : '<span class="muted">none today</span>'
      const level = w.level === 'stop' ? '<span class="badge stop">Over limit</span>' : w.level === 'caution' ? '<span class="badge todo">Caution</span>' : w.latest ? '<span class="badge ok">Under</span>' : ''
      return `<tr><td><a href="/cranes/${encodeURIComponent(c.number)}">${esc(c.number)}</a></td><td>${reading}</td><td>${w.limit ? `${esc(w.limit.max_mph)} mph` : '<span class="bad-text">none</span>'}</td><td>${level}</td></tr>`
    })
    .join('')
  return layout(
    f,
    `<h1>Wind</h1>
${alerts(o)}
<section class="card"><form method="post" action="/wind" class="stack">
  ${csrf(f)}
  <input type="hidden" name="taken_by" value="${esc(f.account?.id ?? '')}">
  <label>Crane<select name="crane" required><option value="">Choose a crane</option>${o.cranes.map((c) => `<option value="${esc(c.number)}"${selected(o, 'crane', c.number)}>${esc(c.number)}</option>`).join('')}</select></label>
  <label>Steady wind, mph<input name="speed_mph" inputmode="decimal" required value="${v(o, 'speed_mph')}"></label>
  <label>Gusts, mph <span class="muted">(if any)</span><input name="gust_mph" inputmode="decimal" value="${v(o, 'gust_mph')}"></label>
  <fieldset><legend>Read from</legend><div class="choices">${WIND_SOURCES.map((s) => `<label><input type="radio" name="source" value="${s}" required${checked(o, 'source', s)}> ${esc(WIND_SOURCE_TITLES[s].replace(/^(a|the) /, ''))}</label>`).join('')}</div></fieldset>
  <label>Note<input name="note" value="${v(o, 'note')}" placeholder="e.g. read at roof level"></label>
  <button class="primary">Record the reading</button>
</form></section>
<section class="card"><h2>Today</h2><table><thead><tr><th>Crane</th><th>Latest</th><th>Limit</th><th></th></tr></thead><tbody>${rows}</tbody></table>
<p class="muted">The higher of the steady wind and the gusts is compared with the manufacturer's limit on record. At or over the limit the crane is not to be used until a reading under it is on record.</p></section>`,
  )
}

// ── people ────────────────────────────────────────────────────────────────────

export interface PersonStanding {
  title: string
  program: string
  standing: string
  expires_on: string | null
  stopped: boolean
}

export function peoplePage(f: Frame, o: Notice & { people: { file: CertificationFile; standings: PersonStanding[] }[]; canAdd: boolean }): string {
  const rows = o.people
    .map(
      ({ file, standings }) => `<li><a href="/people/${encodeURIComponent(file.worker.number)}"><strong>${esc(file.worker.name)}</strong></a> <span class="muted">${esc(file.worker.number)}</span>${file.worker.active ? '' : ' <span class="muted">(off the roster)</span>'}
  <br>${standings.length ? standings.map((s) => `<span class="${s.stopped || s.standing !== 'current' ? 'bad-text' : ''}">${esc(s.title)}: ${esc(s.standing)}${s.expires_on && !s.stopped ? `, to ${esc(day(s.expires_on))}` : ''}</span>`).join('<br>') : '<span class="muted">No certifications on record.</span>'}</li>`,
    )
    .join('')
  const add = o.canAdd
    ? `<section class="card"><h2>Add a person</h2><form method="post" action="/people" class="stack">${csrf(f)}
  <label>Roster number<input name="worker_number" required maxlength="40" value="${v(o, 'worker_number')}"></label>
  <label>Name<input name="display_name" required value="${v(o, 'display_name')}"></label>
  <label>Job title<input name="role_label" value="${v(o, 'role_label')}"></label>
  <label>Hired<input type="date" name="hire_date" value="${v(o, 'hire_date')}"></label>
  <button class="primary">Add</button>
  <p class="muted">Certifications are entered separately, from the evidence: training, evaluations, credentials.</p>
</form></section>`
    : ''
  return layout(f, `<h1>People</h1>${alerts(o)}<section class="card"><ul class="list">${rows || '<li class="muted">No one on the roster yet.</li>'}</ul></section>${add}`)
}

export function personPage(
  f: Frame,
  o: Notice & { file: CertificationFile; standings: PersonStanding[]; programs: { id: string; title: string }[]; history: { kind: string; on: string; program: string | null; summary: string; by: string }[]; returnedBy: string | null; canReturn: boolean; extra?: string },
): string {
  const n = encodeURIComponent(o.file.worker.number)
  const programSelect = `<label>Under<select name="program"><option value="">Every program</option>${o.programs.map((p) => `<option value="${esc(p.id)}">${esc(p.title)}</option>`).join('')}</select></label>`
  const form = (action: 'stop' | 'return', title: string, button: string) => `<form method="post" action="/people/${n}/${action}" class="stack">${csrf(f)}
  <h2>${title}</h2>${programSelect}
  <label>From<input type="date" name="on" required value="${esc(o.values?.on ?? '')}"></label>
  <label>Why<textarea name="reason" required></textarea></label>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(ATTEST.service)}</span></label>
  <button class="${action === 'stop' ? 'danger' : 'primary'}">${button}</button></form>`
  return layout(
    f,
    `<h1>${esc(o.file.worker.name)} <span class="muted">${esc(o.file.worker.number)}</span></h1>
${alerts(o)}
<section class="card"><h2>Certifications</h2>${
      o.standings.length
        ? `<table><tbody>${o.standings.map((s) => `<tr><td>${esc(s.title)}</td><td class="${s.stopped || s.standing !== 'current' ? 'bad-text' : ''}">${esc(s.standing)}</td><td>${s.expires_on ? `expires ${esc(day(s.expires_on))}` : ''}</td></tr>`).join('')}</tbody></table>`
        : '<p class="muted">None on record.</p>'
    }</section>
${o.extra ?? ''}
<section class="card"><h2>Stopped and returned</h2>${
      o.history.length
        ? `<ul class="list">${o.history.map((h) => `<li><strong>${h.kind === 'service_stopped' ? 'Stopped' : 'Returned'}</strong> ${esc(day(h.on))} · ${esc(h.program ? (o.programs.find((p) => p.id === h.program)?.title ?? h.program) : 'every program')}<br>${esc(h.summary)} <span class="muted">(${esc(h.by)})</span></li>`).join('')}</ul>`
        : '<p class="muted">Never stopped from service.</p>'
    }
<p class="muted">While stopped, a person is refused for assignments, and no certificate is issued or card printed for them, until a return to service is on record.</p></section>
<section class="card">${form('stop', 'Stop from service', 'Stop from service')}</section>
<section class="card">${o.canReturn ? form('return', 'Return to service', 'Return to service') : `<h2>Return to service</h2><p class="muted">A person is returned to service only by a person designated as ${esc(o.returnedBy ?? 'one who may')}.</p>`}</section>`,
  )
}
