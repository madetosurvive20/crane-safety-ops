import type { CertificationFile } from '../compliance/records.ts'
import type { Assignment, Board, CraneRow, Level } from '../equipment/board.ts'
import { WIND_SOURCE_TITLES } from '../equipment/field.ts'
import { printDay, printTime } from '../export/dates.ts'
import { spanWords } from '../certification/requirements.ts'
import type { Account } from './accounts.ts'

/**
 * The app's pages, as HTML strings. Everything that comes from a record or a
 * person is escaped. No page needs JavaScript; each works on a phone held in
 * one hand, in a glove, in sunlight: large type, large targets, high contrast.
 */

export const esc = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export const day = (d: string | null | undefined) => (d ? printDay(d) : '—')

export interface Frame {
  company: string
  product: string
  account: Account | null
  csrf: string | null
  title: string
  active?: 'board' | 'assign' | 'cranes' | 'lifts' | 'briefings' | 'actions' | 'tag' | 'wind' | 'people' | 'designations' | 'reminders' | 'me' | 'ai'
  /** Whether the company has the AI advisor switched on (the nav shows it to managers and inspectors). */
  ai?: boolean
  /** The company's time zone, for printing times. */
  time_zone?: string
  /** Whether the reminders screen applies (the company keeps daily crane assignments). */
  reminders?: boolean
  /** The demo only: its made-up people, to switch between without signing in again. */
  demoPeople?: DemoPerson[]
}

/** One of the demo's made-up accounts, as the switch shows it. */
export interface DemoPerson {
  tenant_id: string
  username: string
  label: string
}

/** The demo's bar for seeing the app as each of its made-up people in turn. */
function demoBar(f: Frame): string {
  const a = f.account
  if (!a || !f.demoPeople?.length) return ''
  const buttons = f.demoPeople
    .map((d) => {
      const me = d.tenant_id === a.tenant_id && d.username === a.username
      return `<button name="to" value="${esc(`${d.tenant_id}/${d.username}`)}"${me ? ' aria-pressed="true" disabled' : ''}>${esc(d.label)}</button>`
    })
    .join('')
  const current = f.demoPeople.find((d) => d.tenant_id === a.tenant_id && d.username === a.username)
  // Closed until opened, so on a phone it takes one line; a <details> needs no script.
  return `<details class="demo-bar"><summary><span>Demo, made-up data. Seeing it as <strong>${esc(current?.label ?? a.display_name)}</strong></span><span class="demo-open">Switch person</span></summary><form method="post" action="/demo/switch"><input type="hidden" name="csrf" value="${esc(f.csrf)}">${buttons}</form></details>`
}

export function layout(f: Frame, body: string): string {
  const a = f.account
  const link = (href: string, key: NonNullable<Frame['active']>, text: string) => `<a href="${href}"${f.active === key ? ' aria-current="page"' : ''}>${text}</a>`
  const nav = a
    ? `<nav class="nav">
        ${a.role !== 'crew' ? link('/board', 'board', 'Board') + link('/assign', 'assign', 'Assign') : ''}
        ${a.worker_number ? link('/me', 'me', 'My day') : ''}
        ${link('/cranes', 'cranes', 'Cranes')}${link('/lifts', 'lifts', 'Lifts')}${link('/briefings', 'briefings', 'Briefings')}${link('/actions', 'actions', 'Actions')}${link('/tag', 'tag', 'Tag out')}${link('/wind', 'wind', 'Wind')}
        ${a.role !== 'crew' ? link('/people', 'people', 'People') + link('/designations', 'designations', 'Designations') + (f.reminders ? link('/reminders', 'reminders', 'Reminders') : '') : ''}
        ${a.role !== 'crew' && f.ai ? link('/ai', 'ai', '<span class="ai-mark">AI</span> Advisor') : ''}
        <form method="post" action="/logout" class="inline"><input type="hidden" name="csrf" value="${esc(f.csrf)}"><button class="link">Sign out</button></form>
      </nav>`
    : ''
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(f.title)} · ${esc(f.product)}</title>
<link rel="stylesheet" href="/app.css">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#141a22">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="apple-mobile-web-app-title" content="Cranes">
</head>
<body>
<header class="top">
  <a class="brand" href="/">${MARK}<span class="brand-text"><strong>${esc(f.product)}</strong><span>${esc(f.company)}</span></span></a>
  ${a ? `<div class="who">${esc(a.display_name)} · ${esc(a.role)}</div>` : ''}
  ${nav}
</header>
${demoBar(f)}
<main>
<p id="outbox-note" role="status" hidden></p>
${body}
</main>
<footer class="rule">The rules decide; a person signs. The software clears no crane, certifies no person and approves no lift: the people named on each record do.</footer>
<script src="/page.js" defer></script>
</body>
</html>`
}

/** The product's mark: a tower crane, drawn in lines. */
const MARK = `<svg class="mark" viewBox="0 0 48 48" aria-hidden="true" focusable="false"><path d="M8 44h20M18 44V10M18 10l-4 6M18 10h24M10 10h8M18 16h24M42 10v6M24 10l-6 6M30 10l-6 6M36 10l-6 6M42 10l-6 6M18 22l6-6M38 16v12M35 28h6v4h-6zM18 10l4-6h-8z"/></svg>`

/** A tower crane in lines, for the sign-in screen. Markup, not a script: the page runs none. */
const CRANE = `<svg class="crane-art" viewBox="0 0 320 300" aria-hidden="true" focusable="false">
  <g class="grid-lines"><path d="M0 280h320M0 240h320M0 200h320M0 160h320M0 120h320M0 80h320M0 40h320M40 0v300M80 0v300M120 0v300M160 0v300M200 0v300M240 0v300M280 0v300"/></g>
  <g class="steel">
    <path d="M96 286V58M120 286V58M96 286h24M96 58h24"/>
    <path d="M96 286l24-24M120 262l-24-24M96 238l24-24M120 214l-24-24M96 190l24-24M120 166l-24-24M96 142l24-24M120 118l-24-24M96 94l24-24M120 70l-12-12"/>
    <path d="M108 58V20M108 20L40 58M108 20l196 38"/>
    <path d="M20 58h290M20 72h290M20 58v14M310 58v14"/>
    <path d="M34 72l14-14M48 72l14-14M62 72l14-14M76 72l14-14M130 72l14-14M150 72l14-14M170 72l14-14M190 72l14-14M210 72l14-14M230 72l14-14M250 72l14-14M270 72l14-14M290 72l14-14"/>
    <path d="M22 72h40v24H22z"/>
  </g>
  <g class="hook"><path d="M246 72v120M240 72h12"/><path d="M240 192h12v8h-12zM246 200v8a6 6 0 1 1-6 6"/></g>
  <g class="load"><path d="M226 220h40l6 22h-52z"/></g>
  <g class="scan"><path d="M150 140h120M150 140v100" /><circle cx="246" cy="214" r="22"/><circle cx="246" cy="214" r="34"/></g>
  <g class="readout"><text x="152" y="132">RADIUS</text><text x="152" y="256">LOAD vs CHART</text></g>
</svg>`

export function loginPage(f: Frame, o: { company?: string; username?: string; error?: string }): string {
  const first = f.demoPeople?.[0]
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Sign in · ${esc(f.product)}</title>
<link rel="stylesheet" href="/app.css">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#141a22">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="apple-mobile-web-app-title" content="Cranes">
</head>
<body class="login">
<main class="login-main">
  <section class="login-hero" aria-label="${esc(f.product)}">
    <p class="login-brand">${MARK}<span>${esc(f.product)}</span></p>
    <h1>Crane safety, <em>computed</em>.<br>Decided by people.</h1>
    <p class="login-lede">Inspections, tags, wind, lift plans, briefings and corrective actions on one record. The AI ranks the risk and finds what to do first. The rules decide, and a person signs.</p>
  </section>
  <section class="login-panel">
    <div class="login-card">
      <p class="login-kicker">Secure sign-in</p>
      <h2>Sign in</h2>
      ${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}
      <form method="post" action="/login" class="stack">
        <label>Company code<input name="company" autocomplete="organization" required value="${esc(o.company ?? first?.tenant_id)}" autocapitalize="none" spellcheck="false"></label>
        <label>User name<input name="username" autocomplete="username" required value="${esc(o.username ?? first?.username)}" autocapitalize="none" spellcheck="false"></label>
        <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
        <button class="primary">Sign in</button>
      </form>
      ${first ? `<p class="login-fine">Demo with made-up data: company <code>${esc(first.tenant_id)}</code>, user <code>${esc(first.username)}</code>, and the demo password. Once in, the bar at the top switches between the manager, the inspectors, a crew member and a second company.</p>` : ''}
      <p class="login-fine">For authorized staff of the company only. Repeated failed sign-ins lock the account for a while.</p>
    </div>
    <p class="login-motto"><span>AI advises</span><span>Rules decide</span><span>People sign</span></p>
  </section>
  <section class="login-visual">
    ${CRANE}
    <ul class="login-readouts">
      <li><span class="dot ok"></span><span><strong>Sealed records</strong> Written once, chained by hash</span></li>
      <li><span class="dot amber"></span><span><strong>Published risk formula</strong> Every point traced to a record</span></li>
      <li><span class="dot cyan"></span><span><strong>AI on record</strong> What it saw, what it said, who decided</span></li>
    </ul>
  </section>
</main>
</body>
</html>`
}

export const LABEL: Record<Level | 'ok', string> = { stop: 'Stop', todo: 'To do', note: 'Note', ok: 'OK' }

function dayPicker(action: string, value: string): string {
  return `<form method="get" action="${action}" class="day"><label>Day <input type="date" name="day" value="${esc(value)}"></label><button>Show</button></form>`
}

/** What the crane's records say, in two or three words. */
export function craneStatus(c: CraneRow): { text: string; cls: string } {
  const s = c.standing
  if (c.tags.length) return { text: 'Tagged out of service', cls: 'bad-text' }
  if (c.wind.level === 'stop') return { text: 'Not to be used: wind', cls: 'bad-text' }
  // A crane that is down is in the yard: not to be used until it is put up and inspected, and nothing is owed on it meanwhile.
  if (s.up === false) return { text: 'Down (in the yard)', cls: '' }
  return s.usable ? { text: 'In service', cls: 'ok-text' } : { text: 'Not to be used', cls: 'bad-text' }
}

/** The tags on a crane and its wind, as lines of its card. */
export function fieldFacts(c: CraneRow, timeZone: string): string {
  const tags = c.tags.map((t) => `<li class="bad">Tagged ${esc(printTime(t.tagged_at, timeZone))} by ${esc(t.tagged_by)}: ${esc(t.reason)}</li>`).join('')
  const w = c.wind
  const limit = w.limit ? `limit ${esc(w.limit.max_mph)} mph` : 'no limit on record'
  const wind = w.latest
    ? `<li${w.level === 'stop' ? ' class="bad"' : w.level === 'caution' ? ' class="warn"' : ''}>Wind ${esc(w.latest.speed_mph)}${w.latest.gust_mph !== null ? `, gusts ${esc(w.latest.gust_mph)}` : ''} mph at ${esc(printTime(w.latest.read_at, timeZone).replace(/^.*, (\d\d:\d\d [AP]M)/, '$1'))} (${esc(WIND_SOURCE_TITLES[w.latest.source])}); ${limit}</li>`
    : w.limit
      ? `<li>Wind: no reading today; ${limit}</li>`
      : ''
  return tags + wind
}

export function craneCard(c: CraneRow, timeZone = 'UTC', link = true): string {
  const s = c.standing
  const status = craneStatus(c)
  const up = s.up ? '<span class="tag">Up</span>' : ''
  const shift = c.shift_inspected === null ? '' : `<li>Shift inspection today: <strong>${c.shift_inspected ? 'on record' : 'not yet'}</strong></li>`
  const briefing = !c.briefings
    ? ''
    : c.briefings.length
      ? c.briefings
          .map((b) => {
            const refused = b.refusals.length ? `, <span class="bad-text">${b.refusals.length} refused</span>` : ''
            return `<li>Lift briefing ${esc(printTime(b.held_at, timeZone).replace(/^.*, (\d\d:\d\d [AP]M)/, '$1'))} by ${esc(b.led_by)}: <a href="/briefings/${esc(b.id)}">${b.sign_ins.length} signed in</a>${refused}</li>`
          })
          .join('')
      : c.assigned.length && s.usable
        ? '<li>Lift briefing today: <strong>not yet</strong></li>'
        : ''
  const periodic = s.periodic.map((p) => `<li${p.overdue ? ' class="bad"' : ''}>${esc(p.kind.title)}: last ${esc(day(p.last))}, due ${esc(day(p.due_on))}${p.overdue ? ' — overdue' : ''}</li>`).join('')
  const open = s.open.map((d) => `<li class="${d.status === 'hazard' ? 'bad' : ''}">${d.status === 'hazard' ? 'Hazard' : 'Watched'}: ${esc(d.label)} (found ${esc(day(d.found_on))})${d.note ? ` — ${esc(d.note)}` : ''}</li>`).join('')
  const people = c.assigned.length
    ? `<ul class="people">${c.assigned
        .map((p) => {
          const a = p.assignment
          const ok = !p.check.problem
          const left = ok && p.check.days_left !== null ? ` · expires ${esc(day(p.check.expires_on))}` : ''
          return `<li class="${ok ? 'good' : 'bad'}"><span class="mark" aria-hidden="true">${ok ? '✓' : '✕'}</span><span><strong>${esc(p.role_title)}</strong> ${esc(a.worker_name)} <span class="muted">${esc(a.worker_number)}</span>${a.site ? `<br><span class="muted">${esc(a.site)}</span>` : ''}<br>${ok ? `Certified for this crane today${left}` : esc(p.check.problem)}</span></li>`
        })
        .join('')}</ul>`
    : '<p class="muted">No one assigned today.</p>'
  return `<article class="crane ${c.level}">
  <header><h3>${link ? `<a href="/cranes/${encodeURIComponent(c.number)}">${esc(c.number)}</a>` : esc(c.number)}</h3><span class="badge ${c.level}">${LABEL[c.level]}</span></header>
  <p class="muted">${esc(c.type_title)}${c.description ? ` · ${esc(c.description)}` : ''}</p>
  <p><strong class="${status.cls}">${status.text}</strong> ${up}</p>
  <ul class="facts">${fieldFacts(c, timeZone)}${shift}${briefing}${periodic}${open}</ul>
  ${people}
</article>`
}

export function boardPage(f: Frame, b: Board): string {
  const group = (level: Level, title: string) => {
    const items = b.items.filter((i) => i.level === level)
    if (!items.length) return ''
    return `<section class="group ${level}"><h2>${title} <span class="count">${items.length}</span></h2><ul>${items.map((i) => `<li>${esc(i.text)}</li>`).join('')}</ul></section>`
  }
  const expiring = b.expiring.length
    ? `<section class="card"><h2>Certifications expiring within 30 days</h2><table><thead><tr><th>Person</th><th>Certification</th><th>Expires</th></tr></thead><tbody>${b.expiring
        .map((e) => `<tr><td>${esc(e.worker_name)} <span class="muted">${esc(e.worker_number)}</span></td><td>${esc(e.program_title)}${e.class_title ? `, ${esc(e.class_title)}` : ''}</td><td>${esc(day(e.expires_on))}<br><span class="muted">${e.days_left} day${e.days_left === 1 ? '' : 's'}</span></td></tr>`)
        .join('')}</tbody></table></section>`
    : ''
  const refreshes = b.refreshes.length
    ? `<section class="card"><h2>Checks due again</h2><p class="muted">A certification stands on checks the company does again every so often: an operator's evaluation, a practical test. These are due within 30 days, or past due. Where the interval stops work, the person cannot be assigned past it.</p><table><thead><tr><th>Person</th><th>Certification</th><th>Check</th><th>Last</th><th>Due again</th></tr></thead><tbody>${b.refreshes
        .map((r) => {
          const past = r.days_left === null || r.days_left < 0
          return `<tr><td>${esc(r.worker_name)} <span class="muted">${esc(r.worker_number)}</span></td><td>${esc(r.program_title)}${r.class_title ? `, ${esc(r.class_title)}` : ''}</td><td>${esc(r.label.charAt(0).toUpperCase() + r.label.slice(1))}<br><span class="muted">every ${esc(spanWords(r.every_days))}: ${esc(r.authority)}</span></td><td>${r.last_on ? esc(day(r.last_on)) : 'None on file'}</td><td class="${past ? 'bad-text' : ''}">${r.due_on ? esc(day(r.due_on)) : '—'}<br><span class="muted">${r.days_left === null ? 'none on file' : r.days_left < 0 ? `${-r.days_left} day${r.days_left === -1 ? '' : 's'} past` : r.days_left === 0 ? 'today' : `${r.days_left} day${r.days_left === 1 ? '' : 's'}`}</span>${r.stops ? `<br><span class="${past ? 'bad-text' : 'muted'}">${past ? 'Cannot be assigned' : 'Past it, cannot be assigned'}</span>` : ''}</td></tr>`
        })
        .join('')}</tbody></table></section>`
    : ''
  return layout(
    f,
    `<div class="title-row"><h1>Morning board</h1>${dayPicker('/board', b.day)}</div>
<p class="summary"><span class="pill stop">${b.counts.stop} stop</span> <span class="pill todo">${b.counts.todo} to do</span> <span class="pill note">${b.counts.note} note${b.counts.note === 1 ? '' : 's'}</span> <span class="muted">${esc(day(b.day))}</span></p>
${b.items.length ? '' : '<p class="alert ok">Nothing on record stops work or is owed today.</p>'}
${group('stop', 'Stop: not to work until put right')}
${group('todo', 'To do')}
${group('note', 'Worth knowing')}
<h2 class="section">Cranes</h2>
<div class="cranes">${b.cranes.map((c) => craneCard(c, f.time_zone)).join('')}</div>
${expiring}
${refreshes}
<p class="basis">Checked against the company's records and ${esc(b.authority)}. The board shows what the records say on ${esc(day(b.day))}; it does not replace the shift inspection or the operator's and the lift supervisor's judgement.</p>`,
  )
}

export interface AssignView {
  day: string
  cranes: { number: string; type_title: string }[]
  roles: { id: string; title: string }[]
  people: { number: string; name: string }[]
  assignments: Assignment[]
  roleTitle: (id: string) => string
  error?: string
  done?: string
  values?: Record<string, string>
}

export function assignPage(f: Frame, v: AssignView): string {
  const val = (k: string) => esc(v.values?.[k] ?? '')
  const opt = (k: string, value: string, label: string) => `<option value="${esc(value)}"${v.values?.[k] === value ? ' selected' : ''}>${esc(label)}</option>`
  const list = v.assignments.length
    ? `<ul class="assignments">${v.assignments
        .map(
          (a) => `<li class="${a.cancelled ? 'cancelled' : ''}">
  <div><strong>${esc(a.equipment_number)}</strong> · ${esc(v.roleTitle(a.role))} · ${esc(a.worker_name)} <span class="muted">${esc(a.worker_number)}</span>${a.site ? `<br><span class="muted">${esc(a.site)}</span>` : ''}
  <br><span class="muted">Entered by ${esc(a.recorded_by)}</span>
  ${a.cancelled ? `<br><span class="bad-text">Cancelled by ${esc(a.cancelled.recorded_by)}: ${esc(a.cancelled.reason)}</span>` : ''}</div>
  ${
    a.cancelled
      ? ''
      : `<form method="post" action="/assignments/${esc(a.id)}/cancel" class="cancel"><input type="hidden" name="csrf" value="${esc(f.csrf)}"><input type="hidden" name="day" value="${esc(v.day)}"><label>Reason<input name="reason" required></label><button>Cancel</button></form>`
  }
</li>`,
        )
        .join('')}</ul>`
    : '<p class="muted">No assignments for this day yet.</p>'
  return layout(
    f,
    `<div class="title-row"><h1>Assign cranes</h1>${dayPicker('/assign', v.day)}</div>
${v.error ? `<p class="alert stop" role="alert">${esc(v.error)}</p>` : ''}
${v.done ? `<p class="alert ok" role="status">${esc(v.done)}</p>` : ''}
<section class="card">
<form method="post" action="/assign" class="stack">
  <input type="hidden" name="csrf" value="${esc(f.csrf)}">
  <label>Day<input type="date" name="day" value="${esc(v.values?.day ?? v.day)}" required></label>
  <label>Crane<select name="equipment_number" required><option value="">Choose a crane</option>${v.cranes.map((c) => opt('equipment_number', c.number, `${c.number} · ${c.type_title}`)).join('')}</select></label>
  <label>Role<select name="role" required><option value="">Choose a role</option>${v.roles.map((r) => opt('role', r.id, r.title)).join('')}</select></label>
  <label>Person<select name="worker_number" required><option value="">Choose a person</option>${v.people.map((p) => opt('worker_number', p.number, `${p.name} · ${p.number}`)).join('')}</select></label>
  <label>Site<input name="site" value="${val('site')}"></label>
  <label>Note<input name="note" value="${val('note')}"></label>
  <button class="primary">Assign</button>
  <p class="muted">An assignment is refused for a person not certified for that role on that type of crane that day. A crane that is not to be used may be assigned; the board shows it as a stop until it is put right.</p>
</form>
</section>
<h2 class="section">Assignments for ${esc(day(v.day))}</h2>
${list}`,
  )
}

/** Where a person stands with the lift briefings at a crane today: signed in, refused, or not yet. */
function myBriefing(c: CraneRow, workerNumber: string, timeZone: string): string {
  if (!c.briefings) return ''
  const time = (t: string) => esc(printTime(t, timeZone).replace(/^.*, (\d\d:\d\d [AP]M)/, '$1'))
  const signed = c.briefings.flatMap((b) => b.sign_ins).find((x) => x.worker_number === workerNumber)
  if (signed) return `<p class="ok-text">You signed in to the lift briefing at ${time(signed.signed_at)}.</p>`
  const refused = c.briefings
    .flatMap((b) => b.refusals)
    .filter((x) => x.worker_number === workerNumber)
    .map((r) => `<p class="bad-text">Your sign-in at ${time(r.refused_at)} was refused: ${esc(r.reasons.join('; '))}.</p>`)
    .join('')
  const latest = c.briefings[c.briefings.length - 1]
  if (!latest) return '<p class="muted">No lift briefing yet today. Sign in when it is held.</p>'
  return `${refused}<p>Lift briefing held at ${time(latest.held_at)} by ${esc(latest.led_by)}.</p><div class="actions"><a class="primary" href="/briefings/${esc(latest.id)}">Open the briefing to sign in</a></div>`
}

export function myDayPage(f: Frame, o: { day: string; board: Board; person: CertificationFile | undefined; standings: { title: string; standing: string; expires_on: string | null }[]; extra?: string }): string {
  const mine = o.board.cranes.flatMap((c) => c.assigned.filter((p) => p.assignment.worker_number === f.account!.worker_number).map((p) => ({ c, p })))
  const rows = mine.length
    ? mine
        .map(
          ({ c, p }) => `<article class="crane ${p.check.problem || !c.standing.usable ? 'stop' : 'ok'}">
  <header><h3>${esc(c.number)}</h3><span class="badge ${p.check.problem || !c.standing.usable ? 'stop' : 'ok'}">${p.check.problem || !c.standing.usable ? 'Stop' : 'OK'}</span></header>
  <p>${esc(p.role_title)}${p.assignment.site ? ` · ${esc(p.assignment.site)}` : ''}</p>
  <p>${p.check.problem ? `<span class="bad-text">You cannot work as ${esc(p.role_title.toLowerCase())} today: ${esc(p.check.problem)}. Tell your supervisor.</span>` : 'You are certified for this role on this crane today.'}</p>
  ${c.standing.usable ? '' : `<p class="bad-text">This crane is not to be used: ${esc(c.standing.reasons.join(' '))}</p>`}
  ${myBriefing(c, f.account!.worker_number!, f.time_zone ?? 'UTC')}
</article>`,
        )
        .join('')
    : '<p class="muted">You are not assigned to a crane today.</p>'
  return layout(
    f,
    `<div class="title-row"><h1>My day</h1>${dayPicker('/me', o.day)}</div>
${rows}
<section class="card"><h2>My certifications</h2>${
      o.standings.length
        ? `<table><tbody>${o.standings.map((s) => `<tr><td>${esc(s.title)}</td><td>${esc(s.standing)}</td><td>${s.expires_on ? `expires ${esc(day(s.expires_on))}` : ''}</td></tr>`).join('')}</tbody></table>`
        : '<p class="muted">None on record.</p>'
    }</section>
${o.extra ?? ''}`,
  )
}

/** What is kept on this phone to send later. The page is filled in on the phone (outbox.js): the server has nothing of it. */
export function outboxPage(f: Frame): string {
  return layout(
    f,
    `<h1>Outbox</h1>
<div id="outbox" class="stack"><section class="card"><p>The outbox needs a browser with scripts switched on. Nothing is kept on this phone without it: every form is sent straight away, and needs signal.</p></section></div>
<script src="/outbox.js" defer></script>`,
  )
}

export function messagePage(f: Frame, title: string, text: string): string {
  return layout(f, `<section class="card narrow"><h1>${esc(title)}</h1><p>${esc(text)}</p><p><a href="/">Back</a></p></section>`)
}

export const CSS = `
:root{--stop:#b3261e;--stop-bg:#fde7e5;--todo:#8a5300;--todo-bg:#fff1d6;--note:#3d4a5c;--note-bg:#eef1f5;--ok:#1d6b35;--ok-bg:#e3f4e8;--ink:#141a22;--muted:#5b6573;--line:#d5dae1;--brand:#f2b705}
*{box-sizing:border-box}
body{margin:0;font:17px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:#f6f7f9}
.top{background:#141a22;color:#fff;padding:.7rem 1rem;display:flex;flex-wrap:wrap;gap:.4rem 1rem;align-items:center;border-bottom:4px solid var(--brand)}
.brand{display:flex;flex-direction:column;line-height:1.15}.brand span{font-size:.85rem;color:#c9d1dc}
.who{font-size:.85rem;color:#c9d1dc;margin-left:auto}
.nav{display:flex;gap:.25rem;flex-wrap:wrap;width:100%}
.nav a,.nav .link{color:#fff;text-decoration:none;padding:.55rem .8rem;border-radius:8px;font-weight:600;background:none;border:0;font:inherit;cursor:pointer;min-height:44px}
.nav a[aria-current=page]{background:#2c3644}
.demo-bar{margin:0;background:#2a2410;border-bottom:1px solid #6b5a1e;color:#f3e3a8;font-size:.9rem}
.demo-bar summary{color:#f3e3a8;font-weight:400;background:none;display:flex;flex-wrap:wrap;gap:.3rem .8rem;align-items:center;justify-content:space-between;padding:.5rem 1rem;min-height:44px;cursor:pointer;list-style:none}
.demo-bar summary::-webkit-details-marker{display:none}
.demo-bar strong{color:#fff}
.demo-open{border:1px solid #6b5a1e;border-radius:8px;padding:.35rem .7rem;color:#fff;white-space:nowrap}
.demo-open::after{content:" ▾"}
.demo-bar[open] .demo-open::after{content:" ▴"}
.demo-bar form{display:flex;flex-wrap:wrap;gap:.4rem;padding:0 1rem .6rem}
.demo-bar button{background:#3a3218;color:#fff;border:1px solid #6b5a1e;border-radius:8px;padding:.45rem .7rem;font:inherit;cursor:pointer;min-height:44px}
.demo-bar button[aria-pressed=true]{background:#f0c040;color:#141a22;border-color:#f0c040;font-weight:700;cursor:default}
.inline{display:inline;margin:0}
main{max-width:980px;margin:0 auto;padding:1rem}
h1{font-size:1.5rem;margin:.2rem 0}h2{font-size:1.15rem;margin:.2rem 0 .5rem}h3{margin:0;font-size:1.3rem}
.section{margin-top:1.5rem}
.title-row{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:.5rem}
.day{display:flex;gap:.4rem;align-items:center}.day input{width:auto}
label{display:block;font-weight:600;font-size:.95rem}
input,select{display:block;width:100%;font:inherit;padding:.65rem .7rem;margin-top:.25rem;border:1.5px solid #9aa4b1;border-radius:8px;background:#fff;min-height:48px}
button{font:inherit;font-weight:700;padding:.65rem 1rem;border-radius:8px;border:1.5px solid #9aa4b1;background:#fff;min-height:48px;cursor:pointer}
button.primary{background:var(--brand);border-color:#c99700;color:#141a22}
.stack{display:grid;gap:.85rem}
.card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:1rem;margin:1rem 0}
.narrow{max-width:420px;margin:2rem auto}
.alert{padding:.75rem 1rem;border-radius:10px;font-weight:600}
.alert.stop{background:var(--stop-bg);color:var(--stop);border-left:6px solid var(--stop)}
.alert.ok{background:var(--ok-bg);color:var(--ok);border-left:6px solid var(--ok)}
.late{display:inline-block;margin-top:.2rem;font-size:.9rem;color:var(--note);background:var(--note-bg);border-left:4px solid var(--note);padding:.15rem .5rem;border-radius:4px}
.alert.warn{background:var(--todo-bg);color:var(--todo);border-left:6px solid var(--todo)}
.summary{display:flex;gap:.4rem;flex-wrap:wrap;align-items:center}
.pill{padding:.25rem .7rem;border-radius:999px;font-weight:700;font-size:.95rem}
.pill.stop{background:var(--stop);color:#fff}.pill.todo{background:var(--todo-bg);color:var(--todo);border:1.5px solid var(--todo)}.pill.note{background:var(--note-bg);color:var(--note)}
.group{border-radius:12px;padding:.75rem 1rem;margin:.75rem 0;border-left:8px solid}
.group ul{margin:0;padding-left:1.1rem}.group li{margin:.35rem 0}
.group.stop{background:var(--stop-bg);border-color:var(--stop)}.group.stop h2{color:var(--stop)}
.group.todo{background:var(--todo-bg);border-color:var(--todo)}.group.todo h2{color:var(--todo)}
.group.note{background:var(--note-bg);border-color:var(--note)}
.count{font-size:.9rem;background:rgba(0,0,0,.08);border-radius:999px;padding:0 .5rem}
.cranes{display:grid;gap:.75rem;grid-template-columns:repeat(auto-fill,minmax(290px,1fr))}
.crane{background:#fff;border:1px solid var(--line);border-top:6px solid var(--ok);border-radius:12px;padding:.8rem 1rem}
.crane.stop{border-top-color:var(--stop)}.crane.todo{border-top-color:#d08a00}.crane.note{border-top-color:var(--note)}
.crane header{display:flex;justify-content:space-between;align-items:center}
.crane p{margin:.3rem 0}
.badge{font-weight:800;font-size:.8rem;text-transform:uppercase;letter-spacing:.04em;padding:.2rem .55rem;border-radius:6px}
.badge.stop{background:var(--stop);color:#fff}.badge.todo{background:var(--todo-bg);color:var(--todo)}.badge.note{background:var(--note-bg);color:var(--note)}.badge.ok{background:var(--ok-bg);color:var(--ok)}
.tag{font-size:.8rem;border:1px solid var(--line);border-radius:6px;padding:.05rem .4rem;margin-left:.3rem}
.facts{margin:.4rem 0;padding-left:1.1rem;font-size:.95rem}.facts .bad{color:var(--stop);font-weight:600}.facts .warn{color:var(--todo);font-weight:600}
.crane h3 a{color:inherit}
.badge,td a{white-space:nowrap}
fieldset{border:1px solid var(--line);border-radius:10px;padding:.6rem .8rem;margin:0}
legend{font-weight:700;padding:0 .3rem}
.item{border-bottom:1px solid var(--line);padding:.6rem 0}.item:last-child{border-bottom:0}
.choices{display:flex;flex-wrap:wrap;gap:.4rem;margin:.35rem 0}
.choices label{display:flex;align-items:center;gap:.4rem;border:1.5px solid #9aa4b1;border-radius:8px;padding:.45rem .7rem;min-height:44px;font-weight:600;background:#fff}
.choices input{width:auto;min-height:0;margin:0;transform:scale(1.3)}
.check{display:flex;gap:.6rem;align-items:flex-start;font-weight:600}.check input{width:auto;min-height:0;margin-top:.3rem;transform:scale(1.3)}
textarea{display:block;width:100%;font:inherit;padding:.6rem .7rem;margin-top:.25rem;border:1.5px solid #9aa4b1;border-radius:8px;min-height:4.5rem}
input[type=file]{padding:.5rem;background:#fff}
.photos{display:flex;flex-wrap:wrap;gap:.4rem;margin:.4rem 0}.photos img{width:96px;height:96px;object-fit:cover;border-radius:8px;border:1px solid var(--line)}
.list{list-style:none;padding:0;margin:0}.list li{padding:.55rem 0;border-bottom:1px solid var(--line)}
.actions{display:flex;flex-wrap:wrap;gap:.5rem;margin:.5rem 0}
.actions a{display:inline-block;padding:.6rem .9rem;border-radius:8px;border:1.5px solid #9aa4b1;background:#fff;font-weight:700;color:var(--ink);text-decoration:none;min-height:44px}
.actions a.primary{background:var(--brand);border-color:#c99700}
.link-button{display:inline-block;padding:.5rem .8rem;border-radius:8px;border:1.5px solid #9aa4b1;background:#fff;font-weight:700;color:var(--ink);text-decoration:none;min-height:40px}
.row2{display:grid;gap:.6rem}@media(min-width:640px){.row2{grid-template-columns:1fr 1fr}}
.row3{display:grid;gap:.6rem}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}@media(min-width:640px){.row3{grid-template-columns:1fr 1fr 1fr}}
table.checks{margin:.4rem 0;font-size:.92rem}table.checks td:first-child{white-space:nowrap;width:1%;font-weight:700}
details{margin:.35rem 0}summary{cursor:pointer;font-weight:600;color:var(--ink);min-height:32px;padding:.2rem 0}
ul.steps{margin:.3rem 0;padding-left:1.1rem;font-size:.92rem}
.card h3{font-size:1rem;margin:.8rem 0 .3rem}
table.designations{font-size:.92rem}table.designations td{vertical-align:top}table.designations td:first-child{min-width:9rem}a.pill{text-decoration:none}ul.papers{margin:.4rem 0 0;padding-left:1.1rem;font-size:.88rem}
button.danger{background:var(--stop);border-color:var(--stop);color:#fff}
.people{list-style:none;padding:0;margin:.5rem 0 0;border-top:1px solid var(--line)}
.people li{display:flex;gap:.6rem;padding:.5rem 0;border-bottom:1px solid var(--line);font-size:.95rem}
.people .mark{font-weight:900;font-size:1.2rem;width:1.4rem;text-align:center}
.people .good .mark{color:var(--ok)}.people .bad .mark{color:var(--stop)}.people .bad{color:var(--stop)}
.muted{color:var(--muted);font-size:.9rem}
pre.message{white-space:pre-wrap;font:inherit;font-size:.9rem;background:var(--note-bg);padding:.6rem;border-radius:8px;margin:.4rem 0}
.ok-text{color:var(--ok)}.bad-text{color:var(--stop)}.warn-text{color:var(--todo);font-weight:600}
.refused{border-left:6px solid var(--stop)}.list li .actions{margin:.4rem 0 0}
table{width:100%;border-collapse:collapse;font-size:.95rem}td,th{text-align:left;padding:.45rem .3rem;border-bottom:1px solid var(--line);vertical-align:top}
.assignments{list-style:none;padding:0}.assignments li{background:#fff;border:1px solid var(--line);border-radius:10px;padding:.75rem;margin:.5rem 0;display:grid;gap:.5rem}
.assignments li.cancelled{opacity:.7}
.cancel{display:flex;gap:.5rem;align-items:end}.cancel label{flex:1}
.basis{font-size:.85rem;color:var(--muted);margin-top:1.5rem}
.working{border-bottom:1px solid var(--line);padding:.4rem 0}.working:last-child{border-bottom:0}.working h3{font-size:1rem;margin:.2rem 0}.working ul{margin:.2rem 0;padding-left:1.1rem}
.kv td:first-child{white-space:nowrap;width:1%}.kv td a{white-space:normal}
.topics td:last-child{width:1%;white-space:nowrap;padding-left:.8rem}
.scroll{overflow-x:auto}.grid td,.grid th{text-align:right;white-space:nowrap;padding:.3rem .5rem}.grid thead th{position:sticky;top:0;background:#fff}
.rule{max-width:980px;margin:0 auto;padding:1rem;font-size:.85rem;color:var(--muted)}
@media (min-width:700px){.nav{width:auto}}
.brand{color:#fff;text-decoration:none;flex-direction:row;align-items:center;gap:.6rem}.brand-text{display:flex;flex-direction:column;line-height:1.15}.brand-text span{font-size:.85rem;color:#c9d1dc}
.mark{width:34px;height:34px;flex:none;fill:none;stroke:var(--brand);stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
.top{background:linear-gradient(100deg,#0b1220 0%,#141a22 55%,#1b2433 100%)}
.ai-mark{display:inline-block;font:800 .72rem/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.08em;padding:.28rem .42rem;border-radius:6px;color:#04131a;background:linear-gradient(135deg,#5ee7ff,#8b7bff);vertical-align:.15em;margin-right:.15rem}
h1 .ai-mark{font-size:.8rem}
.ai-who{background:#0f1724;color:#d6e2f0;border-radius:12px;padding:.8rem 1rem;font-size:.95rem;border:1px solid #233149}.ai-who strong{color:#5ee7ff}
.ai-card{border:1px solid #9fdcf0;background:linear-gradient(180deg,#f3fbff,#fff);border-radius:12px;padding:1rem;margin:1rem 0;box-shadow:0 0 0 3px rgba(94,231,255,.12)}
.ai-card h3{font-size:1.05rem;margin:0 0 .5rem}
.ai-grid{display:grid;gap:0 1rem;grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}
.suggestion .kind{margin:0;font:700 .75rem/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.08em;text-transform:uppercase;color:#3b6c8a}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.78rem;word-break:break-all}.documents{margin-top:.35rem}.documents .list{margin:.2rem 0}
.explained{padding-left:1.2rem}.explained li{margin:.6rem 0}.explained p{margin:.2rem 0}.explained .key{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.85rem}
.decide{display:grid;gap:.5rem;margin-top:.75rem;border-top:1px dashed var(--line);padding-top:.75rem}
.decided{margin:.75rem 0 0;border-top:1px dashed var(--line);padding-top:.6rem}
.question{font-size:1.1rem;font-weight:700;margin:0}.answer{font-size:1.05rem}
pre.json{white-space:pre-wrap;word-break:break-word;background:#0f1724;color:#cfe3f7;border-radius:10px;padding:.8rem;font-size:.8rem;max-height:420px;overflow:auto}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all}
img.shown{display:block;max-width:100%;max-height:460px;width:auto;height:auto;border-radius:10px;border:1px solid var(--line)}
.risks{display:grid;gap:.6rem;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));margin:.6rem 0}
.risk{border:1px solid var(--line);border-left:6px solid var(--ok);border-radius:10px;padding:.6rem .8rem;background:#fff}
.risk.todo{border-left-color:#d08a00}.risk.stop{border-left-color:var(--stop)}
.risk header{display:flex;justify-content:space-between;align-items:baseline;gap:.5rem}.risk h3{font-size:1.05rem}.risk h3 a{color:inherit}
.score{font:800 1.5rem/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.risk.stop .score{color:var(--stop)}.risk.todo .score{color:var(--todo)}.risk.ok .score{color:var(--ok)}
.band{margin:.3rem 0;font-size:.85rem;font-weight:700;color:var(--muted)}
.meter{height:8px;border-radius:99px;background:#e8ecf1;overflow:hidden;margin-top:.4rem}.meter span{display:block;height:100%;border-radius:99px;background:var(--ok)}
.risk.todo .meter span{background:linear-gradient(90deg,#f2b705,#d08a00)}.risk.stop .meter span{background:linear-gradient(90deg,#e5533d,#b3261e)}
.risk-items td{padding:.35rem .3rem}.pts{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-weight:800;white-space:nowrap;width:1%}
.formula td:nth-child(2){text-align:right}
.w0{width:0%}.w5{width:5%}.w10{width:10%}.w15{width:15%}.w20{width:20%}.w25{width:25%}.w30{width:30%}.w35{width:35%}.w40{width:40%}.w45{width:45%}.w50{width:50%}.w55{width:55%}.w60{width:60%}.w65{width:65%}.w70{width:70%}.w75{width:75%}.w80{width:80%}.w85{width:85%}.w90{width:90%}.w95{width:95%}.w100{width:100%}
body.login{min-height:100vh;color:#e6eef8;background:#060a12;background-image:radial-gradient(1200px 600px at 15% -10%,rgba(94,231,255,.16),transparent 60%),radial-gradient(900px 600px at 110% 110%,rgba(242,183,5,.12),transparent 60%),linear-gradient(rgba(120,160,210,.06) 1px,transparent 1px),linear-gradient(90deg,rgba(120,160,210,.06) 1px,transparent 1px);background-size:auto,auto,32px 32px,32px 32px}
.login-main{max-width:1180px;margin:0 auto;padding:2rem 1.25rem;display:grid;gap:2rem;align-items:center;min-height:100vh;grid-template-columns:1fr}
.login-main>*{min-width:0}.login-hero{align-self:end}.login-visual{align-self:start}
@media (min-width:920px){.login-main{grid-template-columns:1.15fr .85fr;grid-template-rows:auto auto;gap:1rem 3rem}.login-hero{grid-column:1;grid-row:1}.login-visual{grid-column:1;grid-row:2}.login-panel{grid-column:2;grid-row:1/3;align-self:center}}
.login-brand{display:flex;align-items:center;gap:.6rem;font:800 .85rem/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.18em;text-transform:uppercase;color:#9fb3c8;margin:0 0 1.2rem}
.login-brand .mark{width:40px;height:40px;filter:drop-shadow(0 0 8px rgba(242,183,5,.45))}
.login-hero h1{font-size:clamp(2rem,4.4vw,3.3rem);line-height:1.05;letter-spacing:-.02em;margin:0 0 1rem;color:#fff}
.login-hero h1 em{font-style:normal;background:linear-gradient(90deg,#5ee7ff,#8b7bff 60%,#f2b705);-webkit-background-clip:text;background-clip:text;color:transparent}
.login-lede{max-width:36rem;color:#a9b8c9;font-size:1.05rem;margin:0 0 1.2rem}
.crane-art{width:100%;max-width:440px;height:auto;display:block;margin:.5rem 0 1rem}
.crane-art .grid-lines path{stroke:rgba(120,160,210,.10);stroke-width:1;fill:none}
.crane-art .steel path{stroke:#f2b705;stroke-width:2.2;fill:none;stroke-linecap:round;stroke-linejoin:round;filter:drop-shadow(0 0 4px rgba(242,183,5,.35))}
.crane-art .hook path{stroke:#c9d6e5;stroke-width:2;fill:none;stroke-linecap:round}
.crane-art .load path{stroke:#5ee7ff;stroke-width:2;fill:rgba(94,231,255,.08)}
.crane-art .scan path,.crane-art .scan circle{stroke:#5ee7ff;stroke-width:1.2;fill:none;stroke-dasharray:4 5;opacity:.8}
.crane-art .readout text{fill:#5ee7ff;font:700 10px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.12em}
.login-readouts{list-style:none;padding:0;margin:0;display:grid;gap:.55rem;max-width:34rem}
.login-readouts li{display:flex;gap:.75rem;align-items:center;padding:.6rem .8rem;border:1px solid rgba(120,160,210,.18);border-radius:10px;background:rgba(10,18,30,.6);font-size:.92rem;color:#a9b8c9}
.login-readouts strong{display:block;color:#e6eef8;font-size:.95rem}
.dot{width:10px;height:10px;border-radius:50%;flex:none}.dot.ok{background:#3ddc84;box-shadow:0 0 10px #3ddc84}.dot.amber{background:#f2b705;box-shadow:0 0 10px #f2b705}.dot.cyan{background:#5ee7ff;box-shadow:0 0 10px #5ee7ff}
.login-card{position:relative;border-radius:18px;padding:2rem 1.6rem;background:linear-gradient(180deg,rgba(18,28,44,.92),rgba(10,16,27,.94));border:1px solid rgba(94,231,255,.28);box-shadow:0 0 0 1px rgba(255,255,255,.03) inset,0 30px 80px rgba(0,0,0,.55),0 0 40px rgba(94,231,255,.10)}
.login-card::before{content:"";position:absolute;left:1.6rem;right:1.6rem;top:0;height:2px;background:linear-gradient(90deg,transparent,#5ee7ff,#f2b705,transparent)}
.login-kicker{margin:0;font:700 .75rem/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.2em;text-transform:uppercase;color:#5ee7ff}
.login-card h2{font-size:1.7rem;color:#fff;margin:.5rem 0 1.2rem}
.login-card label{color:#9fb3c8;font:700 .75rem/1.2 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.14em;text-transform:uppercase}
.login-card input{background:#070d17;border:1.5px solid #2a3a52;color:#f2f7fc;font:500 1.05rem/1.3 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;letter-spacing:normal;text-transform:none;margin-top:.45rem}
.login-card input:focus{outline:none;border-color:#5ee7ff;box-shadow:0 0 0 3px rgba(94,231,255,.22)}
.login-card button.primary{margin-top:.4rem;background:linear-gradient(90deg,#f2b705,#ffcf3f);border:0;color:#111;letter-spacing:.06em;text-transform:uppercase;box-shadow:0 10px 30px rgba(242,183,5,.25)}
.login-card button.primary:focus-visible{outline:3px solid #5ee7ff;outline-offset:2px}
.login-card .alert.stop{background:rgba(179,38,30,.18);color:#ffb4ab;border-left-color:#ff6b5b}
.login-fine{color:#7f91a6;font-size:.82rem;margin:1.1rem 0 0}
.login-motto{display:flex;justify-content:center;flex-wrap:wrap;gap:.5rem;margin:1.1rem 0 0;font:700 .72rem/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.16em;text-transform:uppercase;color:#7f91a6}
.login-motto span{border:1px solid rgba(120,160,210,.22);border-radius:99px;padding:.45rem .7rem}
`
