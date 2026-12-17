import type { CertificationFile } from '../compliance/records.ts'
import type { Assignment, Board, CraneRow, Level } from '../equipment/board.ts'
import { WIND_SOURCE_TITLES } from '../equipment/field.ts'
import { printDay, printTime } from '../export/dates.ts'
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
  active?: 'board' | 'assign' | 'cranes' | 'lifts' | 'briefings' | 'actions' | 'tag' | 'wind' | 'people' | 'me'
  /** The company's time zone, for printing times. */
  time_zone?: string
}

export function layout(f: Frame, body: string): string {
  const a = f.account
  const link = (href: string, key: NonNullable<Frame['active']>, text: string) => `<a href="${href}"${f.active === key ? ' aria-current="page"' : ''}>${text}</a>`
  const nav = a
    ? `<nav class="nav">
        ${a.role !== 'crew' ? link('/board', 'board', 'Board') + link('/assign', 'assign', 'Assign') : ''}
        ${a.worker_number ? link('/me', 'me', 'My day') : ''}
        ${link('/cranes', 'cranes', 'Cranes')}${link('/lifts', 'lifts', 'Lifts')}${link('/briefings', 'briefings', 'Briefings')}${link('/actions', 'actions', 'Actions')}${link('/tag', 'tag', 'Tag out')}${link('/wind', 'wind', 'Wind')}
        ${a.role !== 'crew' ? link('/people', 'people', 'People') : ''}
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
</head>
<body>
<header class="top">
  <div class="brand"><strong>${esc(f.product)}</strong><span>${esc(f.company)}</span></div>
  ${a ? `<div class="who">${esc(a.display_name)} · ${esc(a.role)}</div>` : ''}
  ${nav}
</header>
<main>
${body}
</main>
<footer class="rule">The rules decide; a person signs. The software clears no crane, certifies no person and approves no lift: the people named on each record do.</footer>
</body>
</html>`
}

export function loginPage(f: Frame, o: { company?: string; username?: string; error?: string }): string {
  return layout(
    f,
    `<section class="card narrow">
  <h1>Sign in</h1>
  ${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}
  <form method="post" action="/login" class="stack">
    <label>Company code<input name="company" autocomplete="organization" required value="${esc(o.company)}" autocapitalize="none"></label>
    <label>User name<input name="username" autocomplete="username" required value="${esc(o.username)}" autocapitalize="none"></label>
    <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
    <button class="primary">Sign in</button>
  </form>
</section>`,
  )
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

export function myDayPage(f: Frame, o: { day: string; board: Board; person: CertificationFile | undefined; standings: { title: string; standing: string; expires_on: string | null }[] }): string {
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
    }</section>`,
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
button.danger{background:var(--stop);border-color:var(--stop);color:#fff}
.people{list-style:none;padding:0;margin:.5rem 0 0;border-top:1px solid var(--line)}
.people li{display:flex;gap:.6rem;padding:.5rem 0;border-bottom:1px solid var(--line);font-size:.95rem}
.people .mark{font-weight:900;font-size:1.2rem;width:1.4rem;text-align:center}
.people .good .mark{color:var(--ok)}.people .bad .mark{color:var(--stop)}.people .bad{color:var(--stop)}
.muted{color:var(--muted);font-size:.9rem}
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
`
