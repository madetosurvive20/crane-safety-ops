import type { VerticalConfig } from '../config/schema.ts'
import type { Board } from '../equipment/board.ts'
import { type LiftBriefing, type LiftBriefingConfig, SIGNED_HOW_TITLES, SIGN_IN_STATEMENT, TOPIC_ANSWER_TITLES, briefingRoles, requiredTopics, roleTitle } from '../equipment/briefings.ts'
import { type LiftPlan, designationWord, pct } from '../equipment/lifts.ts'
import { printTime } from '../export/dates.ts'
import { type Frame, day, esc, layout } from './pages.ts'

/**
 * The lift briefing screens: today's briefings by crane; holding one, topic by
 * topic; and the briefing itself, where each person signs in, from their own
 * phone or by the leader, and where any refused sign-in is shown with its
 * reasons. The rules are the server's; a form only asks.
 */

export const BRIEFING_ATTEST = 'I led this briefing, covered what is marked covered, and the people signed in to it attended.'

type Values = Record<string, string>
interface Notice {
  error?: string
  done?: string
  values?: Values
}
const v = (o: Notice, k: string) => esc(o.values?.[k] ?? '')
const checked = (o: Notice, k: string, value: string) => (o.values?.[k] === value ? ' checked' : '')
const csrf = (f: Frame) => `<input type="hidden" name="csrf" value="${esc(f.csrf)}">`
const alerts = (o: Notice) =>
  `${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}${o.done ? `<p class="alert ok" role="status">${esc(o.done)}</p>` : ''}`
const clock = (t: string, tz: string) => esc(printTime(t, tz).replace(/^.*, (\d\d:\d\d [AP]M)/, '$1'))
const levelBadge = (p: LiftPlan) =>
  p.level === 'standard' ? '<span class="badge note">Standard</span>' : p.approval ? '<span class="badge ok">Critical · approved</span>' : '<span class="badge stop">Critical · not approved</span>'

function plansBlock(plans: LiftPlan[]): string {
  if (!plans.length) return '<p class="muted">No lift is planned on this crane today.</p>'
  return `<ul class="list">${plans
    .map(
      (p) =>
        `<li><a href="/lifts/${esc(p.id)}">${esc(p.description)}</a> ${levelBadge(p)}<br><span class="muted">${esc(pct(p.share))} of the chart · ${esc(p.site)}</span>${p.level === 'critical' && !p.approval ? '<br><span class="bad-text">Not approved: the lift is not made until it is.</span>' : ''}</li>`,
    )
    .join('')}</ul>`
}

// ── today's briefings ─────────────────────────────────────────────────────────

export function briefingsPage(f: Frame, o: Notice & { board: Board; lb: LiftBriefingConfig; mayLead: Set<string> }): string {
  const tz = f.time_zone ?? 'UTC'
  const cranes = o.board.cranes.filter((c) => c.assigned.length || c.briefings?.length)
  const rows = cranes.length
    ? cranes
        .map((c) => {
          const held = c.briefings ?? []
          const list = held.length
            ? `<ul class="list">${held
                .map(
                  (b) =>
                    `<li><a href="/briefings/${esc(b.id)}">Held ${clock(b.held_at, tz)} by ${esc(b.led_by)}</a><br>${b.sign_ins.length} signed in${b.refusals.length ? ` · <span class="bad-text">${b.refusals.length} refused</span>` : ''}</li>`,
                )
                .join('')}</ul>`
            : `<p>${c.standing.usable ? '<strong>Not held yet today.</strong>' : '<span class="muted">The crane is not to be used today.</span>'}</p>`
          const missing = c.assigned.filter((p) => !p.check.problem && !held.some((b) => b.sign_ins.some((x) => x.worker_number === p.assignment.worker_number)))
          const notYet = held.length && missing.length ? `<p class="warn-text">Not signed in: ${missing.map((p) => `${esc(p.assignment.worker_name)} (${esc(p.role_title.toLowerCase())})`).join(', ')}</p>` : ''
          const lead = o.mayLead.has(c.number) && c.standing.usable ? `<div class="actions"><a class="${held.length ? '' : 'primary'}" href="/briefings/new?crane=${encodeURIComponent(c.number)}">${held.length ? 'Hold another briefing' : 'Hold the briefing'}</a></div>` : ''
          return `<article class="crane ${held.length ? (missing.length ? 'todo' : 'ok') : c.standing.usable ? 'todo' : 'stop'}"><header><h3><a href="/cranes/${encodeURIComponent(c.number)}">${esc(c.number)}</a></h3></header>
  <p class="muted">${esc(c.assigned.map((p) => `${p.role_title} ${p.assignment.worker_name}`).join(' · ') || 'No one assigned')}</p>${list}${notYet}${lead}</article>`
        })
        .join('')
    : '<p class="muted">No crane is assigned today.</p>'
  return layout(
    f,
    `<div class="title-row"><h1>Lift briefings</h1><span class="muted">${esc(day(o.board.day))}</span></div>
${alerts(o)}
<div class="cranes">${rows}</div>
<p class="basis">A lift briefing is held at each crane assigned today, before its first lift, with everyone working it. It is led by a person designated as ${esc(o.lb.led_by.map(designationWord).join(' or '))}, or by a person assigned to the crane that day and cleared for that work. Anyone signing in for a role on the crane is checked as an assignment is, and refused if not certified for it that day; the refusal stays on record. (${esc(o.lb.authority)})</p>`,
  )
}

// ── holding one ───────────────────────────────────────────────────────────────

export function briefingNewPage(f: Frame, o: Notice & { crane: string; lb: LiftBriefingConfig; plans: LiftPlan[] }): string {
  const required = requiredTopics(o.lb, o.plans)
  const topics = o.lb.topics
    .map((t) => {
      const why = required.get(t.id)
      return `<div class="item"><strong>${esc(t.title)}</strong>${why && t.required !== 'always' ? `<br><span class="muted">To be covered: ${esc(why)}.</span>` : ''}
  <div class="choices">${(['covered', 'not_applicable'] as const)
    .filter((a) => a === 'covered' || !why)
    .map((a) => `<label><input type="radio" name="topic_${esc(t.id)}" value="${a}" required${checked(o, `topic_${t.id}`, a)}> ${esc(TOPIC_ANSWER_TITLES[a])}</label>`)
    .join('')}</div></div>`
    })
    .join('')
  return layout(
    f,
    `<h1>Lift briefing at ${esc(o.crane)}</h1>
${alerts(o)}
<form method="post" action="/briefings/new?crane=${encodeURIComponent(o.crane)}" class="stack">
  ${csrf(f)}
  <section class="card"><h2>Lifts planned today</h2>${plansBlock(o.plans)}</section>
  <section class="card"><h2>What was covered</h2>${topics}</section>
  <section class="card stack">
    <label>Your title (optional)<input name="led_by_title" value="${v(o, 'led_by_title')}" placeholder="e.g. Lift supervisor"></label>
    <label>Notes (optional)<textarea name="note">${v(o, 'note')}</textarea></label>
    <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(BRIEFING_ATTEST)}</span></label>
    <button class="primary">Record the briefing</button>
    <p class="muted">Then each person signs in: from their own phone, or you sign them in.</p>
  </section>
</form>`,
  )
}

// ── one briefing ──────────────────────────────────────────────────────────────

export interface BriefingView {
  briefing: LiftBriefing
  plans: LiftPlan[]
  lb: LiftBriefingConfig
  vertical: VerticalConfig
  today: string
  /** The signed-in person may sign themselves in. */
  canSignSelf: boolean
  /** Their roles on this crane today, listed first. */
  myRoles: string[]
  /** The signed-in person led it, today: they may sign others in. */
  isLeader: boolean
  roster: { number: string; name: string }[]
  /** Why the signed-in person cannot sign in, where they cannot. */
  whyNot: string | null
}

export function briefingPage(f: Frame, o: Notice & BriefingView): string {
  const b = o.briefing
  const tz = f.time_zone ?? 'UTC'
  const roles = briefingRoles(o.vertical)
  const roleOptions = (first: string[]) =>
    [...roles.filter((r) => first.includes(r.id)), ...roles.filter((r) => !first.includes(r.id))]
      .map((r) => `<option value="${esc(r.id)}"${o.values?.role === r.id ? ' selected' : ''}>${esc(r.title)}${r.crane ? '' : ' (no certification asked)'}</option>`)
      .join('')
  const topics = o.lb.topics.map((t) => `<tr><td>${esc(t.title)}</td><td>${b.topics[t.id] ? esc(TOPIC_ANSWER_TITLES[b.topics[t.id]!]) : '—'}</td></tr>`).join('')
  const signIns = b.sign_ins.length
    ? `<table><thead><tr><th>Time</th><th>Person</th><th>Role</th><th>How</th></tr></thead><tbody>${b.sign_ins
        .map(
          (s) =>
            `<tr><td>${clock(s.signed_at, tz)}</td><td>${esc(s.person_name)}<br><span class="muted">${esc(s.worker_number ?? s.employer ?? '')}</span></td><td>${esc(roleTitle(o.vertical, s.role))}</td><td>${esc(SIGNED_HOW_TITLES[s.signed_how])}</td></tr>`,
        )
        .join('')}</tbody></table>`
    : '<p class="muted">No one has signed in yet.</p>'
  const refusals = b.refusals.length
    ? `<section class="card refused"><h2>Refused</h2><ul class="list">${b.refusals
        .map((r) => `<li><strong>${esc(r.person_name)}</strong> as ${esc(roleTitle(o.vertical, r.role).toLowerCase())}, ${clock(r.refused_at, tz)}<br><span class="bad-text">${esc(r.reasons.join('; '))}.</span></li>`)
        .join('')}</ul><p class="muted">A refused person does not work in that role today. The refusal stays on record.</p></section>`
    : ''
  const self = o.canSignSelf
    ? `<section class="card"><h2>Sign in</h2><form method="post" action="/briefings/${esc(b.id)}/sign-in" class="stack">${csrf(f)}<input type="hidden" name="who" value="me">
  <label>Your role<select name="role" required><option value="">Choose your role</option>${roleOptions(o.myRoles)}</select></label>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(SIGN_IN_STATEMENT.own_account)}</span></label>
  <button class="primary">Sign in</button></form></section>`
    : o.whyNot
      ? `<p class="muted">${esc(o.whyNot)}</p>`
      : ''
  const leader = o.isLeader
    ? `<section class="card"><h2>Sign someone in</h2><form method="post" action="/briefings/${esc(b.id)}/sign-in" class="stack">${csrf(f)}<input type="hidden" name="who" value="other">
  <label>Person on the roster<select name="worker_number"><option value="">Not on the roster (name them below)</option>${o.roster.map((r) => `<option value="${esc(r.number)}"${o.values?.worker_number === r.number ? ' selected' : ''}>${esc(r.name)} (${esc(r.number)})</option>`).join('')}</select></label>
  <label>Or: name<input name="person_name" value="${v(o, 'person_name')}"></label>
  <label>and who they work for<input name="employer" value="${v(o, 'employer')}" placeholder="e.g. a subcontractor"></label>
  <label>Role<select name="role" required><option value="">Choose the role</option>${roleOptions([])}</select></label>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(SIGN_IN_STATEMENT.by_leader)}</span></label>
  <button class="primary">Sign them in</button></form>
  <p class="muted">A person who is not on the roster may sign in only for a role that asks no certification.</p></section>`
    : ''
  return layout(
    f,
    `<div class="title-row"><h1>Lift briefing at ${esc(b.equipment_number)}</h1><span class="muted">${esc(day(b.briefing_date))}</span></div>
${alerts(o)}
<section class="card"><table class="kv"><tbody>
  <tr><td>Crane</td><td><a href="/cranes/${encodeURIComponent(b.equipment_number)}">${esc(b.equipment_number)}</a></td></tr>
  <tr><td>Led by</td><td>${esc(b.led_by)}${b.led_by_title ? `, ${esc(b.led_by_title)}` : ''}, at ${clock(b.held_at, tz)}<br><span class="muted">${esc(b.attestation)}</span></td></tr>
  ${b.note ? `<tr><td>Notes</td><td>${esc(b.note)}</td></tr>` : ''}
</tbody></table></section>
${self}
<section class="card"><h2>Signed in (${b.sign_ins.length})</h2>${signIns}</section>
${refusals}
${leader}
<section class="card"><h2>Lifts reviewed</h2>${plansBlock(o.plans)}</section>
<section class="card"><h2>Topics</h2><table class="topics"><tbody>${topics}</tbody></table></section>
<p class="basis">${esc(o.lb.authority)}</p>`,
  )
}
