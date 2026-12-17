import type { EquipmentRecords } from '../config/schema.ts'
import { type CraneSetup, type FaultState, FAULT_STEP_TITLES, type MobileRecords, devicesFor, faultState, setupChecksFor } from '../equipment/mobile.ts'
import { printTime } from '../export/dates.ts'
import { type Frame, day, esc, layout } from './pages.ts'

/**
 * The mobile crane screens: setting a crane up at a site, its end, a device
 * found not working, and the steps to its repair. Each form asks for every
 * answer the record needs and chooses none for the person; the server's rules
 * decide whether it is written.
 */

export const SETUP_ATTEST = 'I set this crane up, or watched it set up, and each answer is what I saw.'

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

export interface SetupFormView extends Notice {
  crane: { number: string; type: string; type_title: string }
  cfg: EquipmentRecords
  today: string
  /** Where the crane is assigned today, if it is. */
  assignedSite: string | null
  /** The set-up in place now, if any: it is ended before a new one is recorded. */
  current: CraneSetup | null
}

export function setupPage(f: Frame, o: SetupFormView): string {
  const set = o.cfg.setups!
  const checks = setupChecksFor(o.cfg, o.crane.type)
  const n = o.crane.number
  const tz = f.time_zone ?? 'UTC'
  const check = (c: (typeof checks)[number]) => `<div class="item" id="check-${esc(c.id)}">
  <strong>${esc(c.label)}</strong>${c.authority ? ` <span class="muted">(${esc(c.authority)})</span>` : ''}
  <div class="choices" role="radiogroup" aria-label="${esc(c.label)}">
    <label><input type="radio" name="c_${esc(c.id)}" value="met"${checked(o, `c_${c.id}`, 'met')}> Met</label>
    <label><input type="radio" name="c_${esc(c.id)}" value="not_met"${checked(o, `c_${c.id}`, 'not_met')}> Not met</label>
  </div>
  <label>Note <span class="muted">(what was seen; needed when not met)</span><input name="n_${esc(c.id)}" value="${v(o, `n_${c.id}`)}"></label>
</div>`
  return layout(
    f,
    `<h1>Set up ${esc(n)}</h1>
<p class="muted">${esc(o.crane.type_title)} · ${esc(set.authority)}</p>
<p>A mobile crane is set up, and each check recorded, at each site before it is used there. A check that is not met is recorded as not met: the crane is not used on that set-up, and the board says so.</p>
${alerts(o)}
${
  o.current
    ? `<p class="alert stop">${esc(n)} is on record as set up at ${esc(o.current.site)} since ${esc(printTime(o.current.set_up_at, tz))}. Record that set-up's end on <a href="${craneHref(n)}#setup">the crane's page</a> before recording a new one.</p>`
    : ''
}
<form method="post" action="${craneHref(n)}/setup" class="stack">
  ${csrf(f)}
  <label>Site<input name="site" required value="${v(o, 'site') || esc(o.assignedSite ?? '')}"></label>
  <div class="row2">
    <label>Set up today at <span class="muted">(${esc(day(o.today))}, HH:MM)</span><input name="time" inputmode="numeric" placeholder="06:30" value="${v(o, 'time')}"></label>
    <label>Set up by<input name="set_up_by" required value="${v(o, 'set_up_by')}"></label>
  </div>
  <label>What it stands on<select name="support" required><option value="">Choose one</option>${set.supports.map((s) => `<option value="${esc(s.id)}"${selected(o, 'support', s.id)}>${esc(s.title)}</option>`).join('')}</select></label>
  <label>Mats, blocking or cribbing<input name="mats" value="${v(o, 'mats')}" placeholder="e.g. four 4 ft x 4 ft composite mats"></label>
  <fieldset><legend>Each check: answer every one</legend>${checks.map(check).join('')}</fieldset>
  <label>Note<textarea name="note">${v(o, 'note')}</textarea></label>
  <label class="check"><input type="checkbox" name="attest" value="yes" required> <span>${esc(SETUP_ATTEST)}</span></label>
  <button class="primary">Record the set-up</button>
  <p class="muted">Leave the time empty for now. The record is refused if a check is unanswered or a check not met has no note. Nothing is saved until it is accepted.</p>
</form>`,
  )
}

export interface FaultFormView extends Notice {
  crane: { number: string; type: string; type_title: string }
  cfg: EquipmentRecords
}

export function faultPage(f: Frame, o: FaultFormView): string {
  const set = o.cfg.devices!
  const devices = devicesFor(o.cfg, o.crane.type)
  const group = (kind: 'safety_device' | 'operational_aid', title: string) => {
    const list = devices.filter((d) => d.kind === kind)
    return list.length
      ? `<optgroup label="${esc(title)}">${list.map((d) => `<option value="${esc(d.id)}"${selected(o, 'device', d.id)}>${esc(d.title)}${d.repair_within_days ? ` (repair within ${d.repair_within_days} days)` : ''}</option>`).join('')}</optgroup>`
      : ''
  }
  const n = o.crane.number
  return layout(
    f,
    `<h1>A device not working on ${esc(n)}</h1>
<p class="muted">${esc(o.crane.type_title)} · ${esc(set.authority)}</p>
<p>A <strong>safety device</strong> that does not work stops the crane until a designated person records the repair. An <strong>operational aid</strong> that does not work is recorded with the temporary alternative measures taken, and repaired within its number of days.</p>
${alerts(o)}
<form method="post" action="${craneHref(n)}/fault" class="stack">
  ${csrf(f)}
  <label>Device<select name="device" required><option value="">Choose the device</option>${group('safety_device', 'Safety devices: the crane is not used until repaired')}${group('operational_aid', 'Operational aids: temporary measures, then repair in time')}</select></label>
  <label>What is wrong with it<textarea name="what" required>${v(o, 'what')}</textarea></label>
  <label>Temporary alternative measures <span class="muted">(an operational aid only)</span><textarea name="measures">${v(o, 'measures')}</textarea></label>
  <label>Found by<input name="reported_by" required value="${v(o, 'reported_by') || esc(f.account?.display_name ?? '')}"></label>
  <button class="primary danger">Record it</button>
  <p class="muted">It is recorded as found now. Nothing is saved until it is accepted.</p>
</form>`,
  )
}

export interface MobileSections {
  crane: { number: string; type: string }
  cfg: EquipmentRecords
  mobile: MobileRecords
  today: string
  /** Whether the crane is set up at each site. */
  setsUp: boolean
  /** Whether the account may record parts and repairs. */
  canStep: boolean
  /** Whether the account is designated to record repairs today. */
  canRepair: boolean
}

/** The set-up and device sections of a crane's page. */
export function mobileSections(f: Frame, o: MobileSections): string {
  const tz = f.time_zone ?? 'UTC'
  const n = o.crane.number
  const time = (t: string | null) => esc(printTime(t, tz))
  const labels = new Map(setupChecksFor(o.cfg, o.crane.type).map((c) => [c.id, c.label]))
  const supports = new Map((o.cfg.setups?.supports ?? []).map((s) => [s.id, s.title]))
  const setups = o.mobile.setups.filter((s) => s.equipment_number === n).reverse()
  const setupItem = (s: CraneSetup) => {
    const missed = s.checks.filter((c) => !c.met)
    return `<li>
  <strong class="${s.ended ? '' : missed.length ? 'bad-text' : 'ok-text'}">${s.ended ? 'Ended' : missed.length ? 'In place, check not met' : 'In place'}</strong> · ${esc(s.site)} · set up ${time(s.set_up_at)} by ${esc(s.set_up_by)} · ${esc(supports.get(s.support) ?? s.support)}${s.mats ? ` · ${esc(s.mats)}` : ''}
  ${(() => {
    const table = `<table class="checks"><tbody>${s.checks
      .map((c) => `<tr><td>${c.met ? '<span class="ok-text">✓ Met</span>' : '<span class="bad-text">✕ Not met</span>'}</td><td>${esc(labels.get(c.id) ?? c.id)}${c.note ? `<br><span class="muted">${esc(c.note)}</span>` : ''}</td></tr>`)
      .join('')}</tbody></table>`
    return s.ended ? `<details><summary>${s.checks.length} checks, ${missed.length ? `${missed.length} not met` : 'all met'}</summary>${table}</details>` : table
  })()}
  ${s.note ? `<span class="muted">${esc(s.note)}</span><br>` : ''}<span class="muted">Recorded by ${esc(s.recorded_by)}</span>
  ${s.ended ? `<br><span class="muted">Ended ${time(s.ended.ended_at)} by ${esc(s.ended.ended_by)}${s.ended.note ? `: ${esc(s.ended.note)}` : ''}</span>` : ''}
  ${
    !s.ended
      ? `<details><summary>The crane was rigged down or moved</summary><form method="post" action="/setups/${esc(s.id)}/end" class="stack">${csrf(f)}<label>Rigged down or moved by<input name="ended_by" required></label><label>Note<input name="note"></label><button>Record the end of this set-up</button></form></details>`
      : ''
  }
</li>`
  }
  const setupCard = o.setsUp
    ? `<section class="card" id="setup"><div class="title-row"><h2>Set-up at the site</h2><a class="link-button" href="${'/cranes/' + encodeURIComponent(n)}/setup">Record a set-up</a></div>
${setups.length ? `<ul class="list">${setups.slice(0, 6).map(setupItem).join('')}</ul>` : '<p class="muted">No set-up on record.</p>'}
<p class="muted">${esc(o.cfg.setups!.authority)}</p></section>`
    : ''

  if (!o.cfg.devices || !devicesFor(o.cfg, o.crane.type).length) return setupCard
  const states = o.mobile.faults.filter((x) => x.equipment_number === n).map((x) => faultState(o.cfg, o.mobile, x, o.today))
  const open = states.filter((s) => s.open)
  const fixed = states.filter((s) => !s.open).reverse()
  const stateLine = (s: FaultState) =>
    s.kind === 'safety_device'
      ? '<span class="bad-text">Safety device: the crane is not used until it is repaired.</span>'
      : s.waiting_on_parts
        ? `<span class="warn-text">Waiting on parts ordered in time, past the repair window; it is repaired within ${o.cfg.devices!.after_parts_days} days of their arrival.</span>`
        : s.days_left! < 0
          ? `<span class="bad-text">Repair was due ${esc(day(s.repair_by))}, ${-s.days_left!} day${s.days_left === -1 ? '' : 's'} ago.</span>`
          : `<span class="warn-text">Repair by ${esc(day(s.repair_by))} (${s.days_left === 0 ? 'today' : `${s.days_left} day${s.days_left === 1 ? '' : 's'} left`}).</span>`
  const steps = (s: FaultState) => {
    if (!o.canStep) return ''
    const options = (['parts_ordered', 'parts_received', 'repaired'] as const)
      .filter((k) => !s.fault.updates.some((u) => u.kind === k))
      .filter((k) => s.kind === 'operational_aid' || k === 'repaired')
      .filter((k) => k !== 'parts_received' || s.fault.updates.some((u) => u.kind === 'parts_ordered'))
      .filter((k) => k !== 'repaired' || o.canRepair)
    if (!options.length) return '<p class="muted">A repair is recorded by a person designated to record repairs.</p>'
    return `<form method="post" action="/faults/${esc(s.fault.id)}/step" class="stack">${csrf(f)}
  <div class="choices">${options.map((k, i) => `<label><input type="radio" name="kind" value="${k}"${i === 0 ? ' checked' : ''}> ${esc(FAULT_STEP_TITLES[k])}</label>`).join('')}</div>
  <div class="row2"><label>On<input type="date" name="happened_on" required value="${esc(o.today)}"></label><label>What was ordered, received or done<input name="note" required></label></div>
  <button>Record the step</button>${o.canRepair ? '' : '<p class="muted">A repair is recorded by a person designated to record repairs.</p>'}
</form>`
  }
  const faultItem = (s: FaultState) => `<li id="fault-${esc(s.fault.id)}">
  <strong class="${s.open ? (s.kind === 'safety_device' ? 'bad-text' : 'warn-text') : 'ok-text'}">${s.open ? 'Not working' : 'Repaired'}</strong> · ${esc(s.device_title)} · found ${time(s.fault.found_at)} by ${esc(s.fault.reported_by)}
  <br>${esc(s.fault.what)}
  ${s.fault.measures ? `<br><span class="muted">Temporary measures: ${esc(s.fault.measures)}</span>` : ''}
  ${s.open ? `<br>${stateLine(s)}` : ''}
  ${s.fault.updates.length ? `<ul class="steps">${s.fault.updates.map((u) => `<li>${esc(FAULT_STEP_TITLES[u.kind])} ${esc(day(u.happened_on))} · ${esc(u.by_name)}${u.by_title ? `, ${esc(u.by_title)}` : ''}: ${esc(u.note)}</li>`).join('')}</ul>` : ''}
  ${s.open ? steps(s) : ''}
</li>`
  return `${setupCard}
<section class="card" id="devices"><div class="title-row"><h2>Safety devices and operational aids</h2><a class="link-button" href="/cranes/${encodeURIComponent(n)}/fault">A device is not working</a></div>
${open.length ? `<ul class="list">${open.map(faultItem).join('')}</ul>` : '<p class="ok-text">Every device on record as working.</p>'}
${fixed.length ? `<h3>Repaired</h3><ul class="list">${fixed.slice(0, 6).map(faultItem).join('')}</ul>` : ''}
<p class="muted">${esc(o.cfg.devices.authority)}</p></section>`
}
