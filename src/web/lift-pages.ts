import type { EquipmentRecords } from '../config/schema.ts'
import {
  ENTERED_HOW_TITLES,
  POWER_LINE_OPTIONS,
  POWER_LINE_TITLES,
  SUPPORTS,
  SUPPORT_TITLES,
  type LiftPlan,
  type LiftWorking,
  type LoadChart,
  type SetUpFor,
  type SetupMatch,
  type WorkingSection,
  designationWord,
  ft,
  lb,
  pct,
} from '../equipment/lifts.ts'
import { printTime } from '../export/dates.ts'
import { type Frame, day, esc, layout } from './pages.ts'

/**
 * The lift planning screens: load charts, entered and checked by a second
 * person; a lift plan, with its working shown before it is recorded; and its
 * approval. The arithmetic and every rule are the server's; the form only asks.
 */

export const LIFT_ATTEST = {
  chart: 'I entered these rows from the chart named, and they read as it does.',
  check: "I read every row against the manufacturer's chart myself.",
  plan: 'I planned this lift, and its weights, dimensions, ground and power line facts are from the sources named.',
  approval: 'I reviewed this plan and its working, and I approve it for the day shown.',
} as const

type Values = Record<string, string>
interface Notice {
  error?: string
  done?: string
  values?: Values
}
type LiftPlanning = NonNullable<EquipmentRecords['lift_planning']>

const v = (o: Notice, k: string) => esc(o.values?.[k] ?? '')
const checked = (o: Notice, k: string, value: string) => (o.values?.[k] === value ? ' checked' : '')
const csrf = (f: Frame) => `<input type="hidden" name="csrf" value="${esc(f.csrf)}">`
const alerts = (o: Notice) =>
  `${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}${o.done ? `<p class="alert ok" role="status">${esc(o.done)}</p>` : ''}`
const chartStatus = (c: LoadChart) =>
  !c.check ? { text: 'Not checked yet', cls: 'todo' } : c.check.result === 'matches' ? { text: 'Checked: matches', cls: 'ok' } : { text: 'Does not match', cls: 'stop' }
const levelBadge = (p: Pick<LiftPlan, 'level' | 'approval'>) =>
  p.level === 'standard'
    ? '<span class="badge note">Standard</span>'
    : p.approval
      ? '<span class="badge ok">Critical · approved</span>'
      : '<span class="badge stop">Critical · not approved</span>'

// ── the list ──────────────────────────────────────────────────────────────────

export function liftsPage(f: Frame, o: Notice & { plans: LiftPlan[]; charts: LoadChart[]; today: string; canPlan: boolean }): string {
  const upcoming = o.plans.filter((p) => p.lift_date >= o.today)
  return layout(
    f,
    `<div class="title-row"><h1>Lifts</h1>${o.canPlan ? '<div class="actions"><a class="primary" href="/lifts/new">Plan a lift</a><a href="/charts/new">Enter a load chart</a></div>' : ''}</div>
${alerts(o)}
<section class="card"><h2>Planned from today</h2>${
      upcoming.length
        ? `<table><thead><tr><th>Day</th><th>Crane</th><th>Lift</th><th>Chart</th><th></th></tr></thead><tbody>${upcoming
            .map(
              (p) =>
                `<tr><td>${esc(day(p.lift_date))}</td><td><a href="/cranes/${encodeURIComponent(p.equipment_number)}">${esc(p.equipment_number)}</a></td><td><a href="/lifts/${esc(p.id)}">${esc(p.description)}</a><br><span class="muted">${esc(p.site)} · ${esc(p.planned_by)}</span></td><td>${esc(pct(p.share))}</td><td>${levelBadge(p)}</td></tr>`,
            )
            .join('')}</tbody></table>`
        : '<p class="muted">No lifts planned from today.</p>'
    }</section>
<section class="card"><h2>Load charts</h2>${
      o.charts.length
        ? `<table><thead><tr><th>Crane</th><th>Configuration</th><th>Rows</th><th></th></tr></thead><tbody>${o.charts
            .map((c) => {
              const s = chartStatus(c)
              return `<tr><td>${esc(c.equipment_number)}</td><td><a href="/charts/${esc(c.id)}">${esc(c.title)}</a><br><span class="muted">${esc(c.source)}</span></td><td>${c.rows.length}</td><td><span class="badge ${s.cls}">${esc(s.text)}</span></td></tr>`
            })
            .join('')}</tbody></table>`
        : '<p class="muted">No load charts on record.</p>'
    }
<p class="muted">A chart is used in a plan only once a second person, designated to, has checked it against the manufacturer's chart.</p></section>`,
  )
}

// ── a chart ───────────────────────────────────────────────────────────────────

export function chartNewPage(f: Frame, o: Notice & { cranes: string[]; read?: { id: string; unreadable: string[]; notes: string; row_problems: string[] } }): string {
  const r = o.read
  const fromAi = r
    ? `<section class="card ai-card"><h2><span class="ai-mark">AI</span> Rows read from a photo</h2>
  <p>The AI read these rows from the photo (<a href="/ai/${esc(r.id)}">its record</a>). Check every row against the manufacturer's chart before you enter it. A second, designated person checks the chart again before it can be used.</p>
  ${r.row_problems.length ? `<p class="warn-text">${esc(r.row_problems.join('; '))}</p>` : ''}
  ${r.unreadable.length ? `<p class="warn-text">Could not be read: ${esc(r.unreadable.join('; '))}</p>` : ''}
  ${r.notes ? `<p class="muted">${esc(r.notes)}</p>` : ''}</section>`
    : ''
  return layout(
    f,
    `<h1>Enter a load chart</h1>
${alerts(o)}${fromAi}
<section class="card"><form method="post" action="/charts/new" class="stack">
  ${csrf(f)}${r ? `<input type="hidden" name="ai" value="${esc(r.id)}">` : ''}
  <label>Crane<select name="equipment_number" required><option value="">Choose a crane</option>${o.cranes.map((n) => `<option${o.values?.equipment_number === n ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
  <label>Configuration<input name="title" required value="${v(o, 'title')}" placeholder="e.g. Main boom, full counterweight, outriggers fully extended, 360°"></label>
  <label>Where it comes from<input name="source" required value="${v(o, 'source')}" placeholder="The manufacturer's chart, its number and page"></label>
  <label>Rows: boom length ft, radius ft, capacity lb, one row a line
    <textarea name="rows" required rows="12" placeholder="70 40 12900&#10;70 45 11550&#10;70 50 10400">${v(o, 'rows')}</textarea></label>
  <p class="muted">Write numbers without thousands separators. A capacity that rises as the radius grows is refused as an entry error. Nothing is interpolated from the chart later: a radius between two rows is read at the next one out.</p>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(LIFT_ATTEST.chart)}</span></label>
  <button class="primary">Enter the chart</button>
</form></section>`,
  )
}

export function chartPage(f: Frame, o: Notice & { chart: LoadChart; lp: LiftPlanning; canCheck: boolean; whyNot: string | null }): string {
  const c = o.chart
  const tz = f.time_zone ?? 'UTC'
  const booms = [...new Set(c.rows.map((r) => r.boom_ft))].sort((a, b) => a - b)
  const radii = [...new Set(c.rows.map((r) => r.radius_ft))].sort((a, b) => a - b)
  const cell = (b: number, r: number) => c.rows.find((x) => x.boom_ft === b && x.radius_ft === r)?.capacity_lb
  const s = chartStatus(c)
  return layout(
    f,
    `<div class="title-row"><h1>${esc(c.equipment_number)} load chart</h1><span class="badge ${s.cls}">${esc(s.text)}</span></div>
${alerts(o)}
<section class="card"><table class="kv"><tbody>
  <tr><td>Configuration</td><td>${esc(c.title)}</td></tr>
  <tr><td>From</td><td>${esc(c.source)}</td></tr>
  <tr><td>Entered</td><td>${esc(printTime(c.entered_at, tz))} by ${esc(c.entered_by)}, ${esc(ENTERED_HOW_TITLES[c.entered_how])}</td></tr>
  <tr><td>Checked</td><td>${c.check ? `${esc(printTime(c.check.checked_at, tz))} by ${esc(c.check.checked_by)}${c.check.checked_by_title ? `, ${esc(c.check.checked_by_title)}` : ''}: <strong class="${c.check.result === 'matches' ? 'ok-text' : 'bad-text'}">${c.check.result === 'matches' ? 'matches the manufacturer\'s chart' : 'does not match'}</strong>${c.check.note ? `<br>${esc(c.check.note)}` : ''}` : '<span class="bad-text">Not yet. No plan uses it until it is.</span>'}</td></tr>
</tbody></table></section>
<section class="card"><h2>Rated capacity, lb</h2><div class="scroll"><table class="grid"><thead><tr><th>Radius ft</th>${booms.map((b) => `<th>${esc(ft(b))} boom</th>`).join('')}</tr></thead><tbody>${radii
      .map((r) => `<tr><th>${esc(ft(r))}</th>${booms.map((b) => `<td>${cell(b, r) === undefined ? '' : esc(cell(b, r)!.toLocaleString('en-US'))}</td>`).join('')}</tr>`)
      .join('')}</tbody></table></div></section>
${
  !c.check && o.canCheck
    ? `<section class="card"><h2>Check it against the manufacturer's chart</h2><form method="post" action="/charts/${esc(c.id)}/check" class="stack">${csrf(f)}
  <div class="choices"><label><input type="radio" name="result" value="matches" required${checked(o, 'result', 'matches')}> Every row matches</label><label><input type="radio" name="result" value="does_not_match"${checked(o, 'result', 'does_not_match')}> It does not match</label></div>
  <label>Note (where it differs, if it does)<textarea name="note">${v(o, 'note')}</textarea></label>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(LIFT_ATTEST.check)}</span></label>
  <button class="primary">Record the check</button></form></section>`
    : !c.check && o.whyNot
      ? `<p class="muted">${esc(o.whyNot)}</p>`
      : ''
}`,
  )
}

// ── a plan ────────────────────────────────────────────────────────────────────

const num = (o: Notice, name: string, label: string, hint = '') =>
  `<label>${label}<input name="${name}" inputmode="decimal" value="${v(o, name)}"${hint ? ` placeholder="${esc(hint)}"` : ''}></label>`
const text = (o: Notice, name: string, label: string, hint = '') => `<label>${label}<input name="${name}" value="${v(o, name)}"${hint ? ` placeholder="${esc(hint)}"` : ''}></label>`

export function workingBlock(w: Pick<LiftWorking, 'working' | 'cautions' | 'level' | 'critical_reasons'> & { problems?: string[] }): string {
  const section = (s: WorkingSection) => `<div class="working"><h3>${esc(s.heading)}</h3><ul>${s.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>`
  return `${w.problems?.length ? `<div class="group stop"><h2>Cannot be planned as it is</h2><ul>${w.problems.map((p) => `<li>${esc(p.charAt(0).toUpperCase() + p.slice(1))}.</li>`).join('')}</ul></div>` : ''}
${w.cautions.length ? `<div class="group todo"><h2>Before the lift</h2><ul>${w.cautions.map((c) => `<li>${esc(c)}</li>`).join('')}</ul></div>` : ''}
<section class="card"><h2>The working</h2>${w.working.map(section).join('')}</section>`
}

export function liftNewPage(f: Frame, o: Notice & { charts: LoadChart[]; lp: LiftPlanning; preview?: LiftWorking; supports?: SetUpFor['supports'] }): string {
  const usable = o.charts.filter((c) => c.check?.result === 'matches')
  return layout(
    f,
    `<h1>Plan a lift</h1>
${alerts(o)}
${o.preview ? workingBlock(o.preview) : ''}
<form method="post" action="/lifts/new" class="stack">
  ${csrf(f)}
  <section class="card stack"><h2>The lift</h2>
    <label>Crane and load chart<select name="chart_id" required><option value="">Choose a checked chart</option>${usable
      .map((c) => `<option value="${esc(c.id)}"${o.values?.chart_id === c.id ? ' selected' : ''}>${esc(c.equipment_number)}: ${esc(c.title)}</option>`)
      .join('')}</select></label>
    ${o.charts.length > usable.length ? `<p class="muted">${o.charts.length - usable.length} chart${o.charts.length - usable.length === 1 ? ' is' : 's are'} not offered: not yet checked by a second person, or found not to match.</p>` : ''}
    <label>Day of the lift<input type="date" name="lift_date" required value="${v(o, 'lift_date')}"></label>
    ${text(o, 'site', 'Where', 'Site and address')}
    ${text(o, 'description', 'What is lifted')}
  </section>
  <section class="card stack"><h2>Load, lb</h2>
    ${num(o, 'load_lb', 'The load', "From the manufacturer's data or a weighing")}
    ${num(o, 'rigging_lb', 'Rigging: slings, shackles, spreader')}
    ${num(o, 'hook_block_lb', 'Hook block or ball')}
    ${text(o, 'other_label', 'Anything else the chart deducts (stowed jib, auxiliary head)')}
    ${num(o, 'other_lb', 'Its weight')}
    <label class="check"><input type="checkbox" name="personnel" value="yes"${checked(o, 'personnel', 'yes')}> <span>People are hoisted (a personnel platform): held to ${esc(pct(o.lp.personnel.max_share))} of the chart (${esc(o.lp.personnel.authority)})</span></label>
    <label class="check"><input type="checkbox" name="multi_crane" value="yes"${checked(o, 'multi_crane', 'yes')}> <span>More than one crane holds the load: the load above is this crane's share, from the plan's own calculation</span></label>
  </section>
  <section class="card stack"><h2>Boom and radius, ft</h2>
    ${num(o, 'boom_ft', 'Boom length')}
    ${num(o, 'radius_ft', 'Greatest radius the load reaches', 'Pick-up, set-down, or anywhere between')}
  </section>
  <section class="card stack"><h2>Ground</h2>
    <div class="choices">${SUPPORTS.map((s) => `<label><input type="radio" name="support" value="${s}" required${checked(o, 'support', s)}> ${esc(SUPPORT_TITLES[s])}</label>`).join('')}</div>
    ${num(o, 'support_load_lb', 'Load on the most loaded outrigger or track, lb', "The manufacturer's figure or the planning software")}
    ${text(o, 'support_load_source', 'Where that figure comes from')}
    ${num(o, 'crane_weight_lb', "Or, for outriggers only: the crane's weight as rigged, lb, to estimate it")}
    ${num(o, 'mat_length_ft', 'Mat or pad under it: length, ft')}
    ${num(o, 'mat_width_ft', 'Width, ft')}
    ${num(o, 'allowable_psf', 'What the ground bears, lb per sq ft')}
    ${text(o, 'allowable_source', 'How that is known', "Soils report, the site's engineer")}
  </section>
  ${
    o.supports?.length
      ? `<section class="card stack"><h2>Set-up the chart is read for</h2>
    <p class="muted">For a crane set up at each site (a mobile crane). On the day of the lift, the set-up recorded at the site is compared with these and with the mat above. A different support or counterweight, or a smaller mat, stops the lift. If the set-up gives the site a different name from the plan, someone confirms it is the same place before the lift.</p>
    <label>Set up<select name="setup_support"><option value="">Choose one</option>${o.supports.map((s) => `<option value="${esc(s.id)}"${o.values?.setup_support === s.id ? ' selected' : ''}>${esc(s.title)}</option>`).join('')}</select></label>
    ${num(o, 'counterweight_lb', 'Counterweight the chart is read for, lb (0 if none)')}
  </section>`
      : ''
  }
  <section class="card stack"><h2>Power lines</h2>
    <div class="stack">${POWER_LINE_OPTIONS.map((p) => `<label class="check"><input type="radio" name="power_lines" value="${p}" required${checked(o, 'power_lines', p)}> <span>${esc(POWER_LINE_TITLES[p])}</span></label>`).join('')}</div>
    ${num(o, 'line_kv', "The line's voltage, kV")}
    ${text(o, 'utility_confirmed_by', 'Who at the utility confirmed it', 'Name or ticket number')}
    ${num(o, 'closest_ft', 'Closest the crane, load line or load comes, ft')}
    ${text(o, 'measures', 'What keeps it there', 'Planning meeting, dedicated spotter, warning lines, range limiter')}
  </section>
  <section class="card stack">
    <button name="do" value="preview">Show the working</button>
    <label class="check"><input type="checkbox" name="attest" value="yes"${checked(o, 'attest', 'yes')}> <span>${esc(LIFT_ATTEST.plan)}</span></label>
    <button class="primary" name="do" value="record">Record the plan</button>
    <p class="muted">A plan that breaks a rule is not recorded: the working shows which rule, and why. A critical lift is approved before it is made, by a person designated as ${esc(o.lp.critical.approved_by.map(designationWord).join(' or '))}, not by its planner.</p>
  </section>
</form>`,
  )
}

/** The set-up in place on the day of the lift, held to the plan. */
const upFirst = (t: string) => t.charAt(0).toUpperCase() + t.slice(1)

function setupMatchCard(p: LiftPlan, m: SetupMatch, canSetUp: boolean): string {
  const body =
    m.level === 'stop'
      ? `<p class="alert stop">${esc(upFirst(m.text))}</p>`
      : m.level === 'todo'
        ? `<p class="alert warn">${esc(upFirst(m.text))}</p>`
        : `<p class="ok-text">Set up as planned.</p>`
  const same = m.same.length ? `<ul>${m.same.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''
  const link = canSetUp && m.level ? `<a class="link-button" href="/cranes/${encodeURIComponent(p.equipment_number)}/setup">Record the set-up</a>` : ''
  return `<section class="card" id="setup"><div class="title-row"><h2>Set-up at the site</h2>${link}</div>${body}${same}</section>`
}

export function liftPage(f: Frame, o: Notice & { plan: LiftPlan; chart: LoadChart | undefined; lp: LiftPlanning; canApprove: boolean; whyNot: string | null; match?: SetupMatch | null; canSetUp?: boolean }): string {
  const p = o.plan
  const tz = f.time_zone ?? 'UTC'
  const i = p.inputs
  return layout(
    f,
    `<div class="title-row"><h1>${esc(p.description)}</h1>${levelBadge(p)}</div>
${alerts(o)}
<section class="card"><table class="kv"><tbody>
  <tr><td>Day</td><td>${esc(day(p.lift_date))}</td></tr>
  <tr><td>Crane</td><td><a href="/cranes/${encodeURIComponent(p.equipment_number)}">${esc(p.equipment_number)}</a>, ${o.chart ? `<a href="/charts/${esc(o.chart.id)}">${esc(o.chart.title)}</a>` : 'chart'}</td></tr>
  <tr><td>Where</td><td>${esc(p.site)}</td></tr>
  <tr><td>Total load</td><td>${esc(lb(p.results.total_lb ?? 0))} of ${esc(lb(p.results.capacity_lb ?? 0))}: <strong>${esc(pct(p.share))}</strong> of the chart, at ${esc(ft(i.boom_ft))} boom and ${esc(ft(i.radius_ft))} radius</td></tr>
  ${p.results.critical_reasons.length ? `<tr><td>Critical</td><td>${esc(p.results.critical_reasons.join('; '))}</td></tr>` : ''}
  <tr><td>Planned</td><td>${esc(printTime(p.planned_at, tz))} by ${esc(p.planned_by)}<br><span class="muted">${esc(p.attestation)}</span></td></tr>
  <tr><td>Approved</td><td>${p.approval ? `${esc(printTime(p.approval.approved_at, tz))} by ${esc(p.approval.approved_by)}${p.approval.approved_by_title ? `, ${esc(p.approval.approved_by_title)}` : ''}${p.approval.note ? `<br>${esc(p.approval.note)}` : ''}` : p.level === 'critical' ? '<span class="bad-text">Not yet. The lift is not made until it is.</span>' : '<span class="muted">Not needed for a standard lift.</span>'}</td></tr>
</tbody></table></section>
${o.match ? setupMatchCard(p, o.match, o.canSetUp ?? false) : ''}
${workingBlock(p.results)}
${
  !p.approval && o.canApprove
    ? `<section class="card"><h2>Approve</h2><form method="post" action="/lifts/${esc(p.id)}/approve" class="stack">${csrf(f)}
  <label>Note<textarea name="note">${v(o, 'note')}</textarea></label>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(LIFT_ATTEST.approval)}</span></label>
  <button class="primary">Approve the plan</button></form></section>`
    : !p.approval && o.whyNot
      ? `<p class="muted">${esc(o.whyNot)}</p>`
      : ''
}`,
  )
}
