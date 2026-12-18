import {
  type ActionItem,
  type ActionPhoto,
  type ActionState,
  type ActionStatus,
  type CorrectiveActions,
  SOURCE_TITLES,
  STATUS_TITLES,
  UPDATE_TITLES,
} from '../equipment/actions.ts'
import { designationWord } from '../equipment/lifts.ts'
import { printTime } from '../export/dates.ts'
import { photoInputs } from './field-pages.ts'
import { type Frame, day, esc, layout } from './pages.ts'

/**
 * The corrective action tracker: every action by where it stands, the
 * deficiencies and tags no action covers yet, raising an action, and one
 * action with everything that happened to it. Nothing on an action is ever
 * changed; each step is a new line on its history.
 */

type Values = Record<string, string>
interface Notice {
  error?: string
  done?: string
  values?: Values
}
const v = (o: Notice, k: string) => esc(o.values?.[k] ?? '')
const csrf = (f: Frame) => `<input type="hidden" name="csrf" value="${esc(f.csrf)}">`
const alerts = (o: Notice) =>
  `${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}${o.done ? `<p class="alert ok" role="status">${esc(o.done)}</p>` : ''}`

const thumbs = (photos: ActionPhoto[]) =>
  photos.length
    ? `<div class="photos">${photos.map((ph) => `<a href="/action-photos/${esc(ph.id)}"><img src="/action-photos/${esc(ph.id)}" alt="${esc(ph.caption ?? `Photo ${ph.position}`)}" loading="lazy"></a>`).join('')}</div>`
    : ''

export type Tracked = { item: ActionItem; state: ActionState }
export interface Untracked {
  kind: 'deficiency' | 'tag'
  id: string
  equipment_number: string
  text: string
  hazard: boolean
}

const STATUS_CLASS: Record<ActionStatus, string> = { needs_owner: 'todo', open: 'note', awaiting_verification: 'note', closed: 'ok', cancelled: 'note' }
export function statusBadge(s: ActionState): string {
  if (s.overdue_days !== null) return `<span class="badge stop">Overdue ${s.overdue_days} day${s.overdue_days === 1 ? '' : 's'}</span>`
  return `<span class="badge ${STATUS_CLASS[s.status]}">${esc(STATUS_TITLES[s.status])}</span>`
}

function row(t: Tracked): string {
  const { item: a, state: s } = t
  const due = s.due_on ? `due ${esc(day(s.due_on))}${s.due_changes ? ` (moved ${s.due_changes}×)` : ''}` : 'no due date'
  return `<li><a href="/actions/${esc(a.id)}"><strong>${esc(a.finding)}</strong></a> ${statusBadge(s)}<br><span class="muted">${a.equipment_number ? `${esc(a.equipment_number)} · ` : ''}${s.owner ? `${esc(s.owner)} · ${due}` : `raised ${esc(day(a.raised_on))} by ${esc(a.raised_by)}`}</span></li>`
}

export function actionsPage(f: Frame, o: Notice & { tracked: Tracked[]; untracked: Untracked[]; staff: boolean; cfg: CorrectiveActions; recentFrom: string }): string {
  const group = (title: string, cls: string, list: Tracked[], empty?: string) =>
    list.length ? `<section class="group ${cls}"><h2>${esc(title)} <span class="count">${list.length}</span></h2><ul class="list">${list.map(row).join('')}</ul></section>` : empty ? `<p class="muted">${esc(empty)}</p>` : ''
  const t = o.tracked
  const overdue = t.filter((x) => x.state.overdue_days !== null).sort((a, b) => b.state.overdue_days! - a.state.overdue_days!)
  const unowned = t.filter((x) => x.state.status === 'needs_owner')
  const open = t.filter((x) => x.state.status === 'open' && x.state.overdue_days === null).sort((a, b) => (a.state.due_on ?? '').localeCompare(b.state.due_on ?? ''))
  const toVerify = t.filter((x) => x.state.status === 'awaiting_verification')
  const recent = t.filter((x) => (x.state.status === 'closed' && x.state.verified!.at.slice(0, 10) >= o.recentFrom) || (x.state.status === 'cancelled' && x.state.cancelled!.at.slice(0, 10) >= o.recentFrom))
  const untracked = o.staff && o.untracked.length
    ? `<section class="card"><h2>Not tracked yet</h2><ul class="list">${o.untracked
        .map(
          (u) =>
            `<li><strong>${esc(u.equipment_number)}</strong> ${u.hazard ? '<span class="badge stop">Hazard</span>' : u.kind === 'tag' ? '<span class="badge stop">Tagged</span>' : '<span class="badge note">Watched</span>'}<br>${esc(u.text)}<div class="actions"><a href="/actions/new?source=${u.kind}&amp;id=${encodeURIComponent(u.id)}">Raise an action</a></div></li>`,
        )
        .join('')}</ul><p class="muted">Open deficiencies and tags that no corrective action covers.</p></section>`
    : ''
  return layout(
    f,
    `<div class="title-row"><h1>Corrective actions</h1><div class="actions"><a class="primary" href="/actions/new">Report something</a></div></div>
${alerts(o)}
${group('Overdue', 'stop', overdue)}
${group('Needs an owner', 'todo', unowned)}
${group('Open', 'note', open)}
${group('Done: to be verified', 'note', toVerify)}
${!overdue.length && !unowned.length && !open.length && !toVerify.length ? '<p class="muted">No open corrective actions.</p>' : ''}
${untracked}
${recent.length ? `<section class="card"><h2>Closed or cancelled in the last 30 days</h2><ul class="list">${recent.map(row).join('')}</ul></section>` : ''}
<p class="basis">An action is verified, or cancelled, by a person designated as ${esc(o.cfg.verified_by.map(designationWord).join(' or '))}, other than the person who did the work. An action does not stop a crane: a crane that is not safe to use is tagged out. (${esc(o.cfg.authority)})</p>`,
  )
}

export function actionNewPage(
  f: Frame,
  o: Notice & { source: { kind: string; id: string; equipment_number: string; text: string } | null; cranes: string[]; people: string[]; staff: boolean; today: string; ai?: boolean; drafted?: string },
): string {
  const src = o.source
  const owner = o.staff
    ? `<label>Owner (optional now)<select name="owner"><option value="">No owner yet</option>${o.people.map((n) => `<option${o.values?.owner === n ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
  <label>Due<input type="date" name="due_on" min="${esc(o.today)}" value="${v(o, 'due_on')}"></label>
  <label>What is to be done<textarea name="action">${v(o, 'action')}</textarea></label>`
    : '<p class="muted">A manager or inspector gives it an owner and a due date.</p>'
  return layout(
    f,
    `<h1>${src ? 'Raise a corrective action' : 'Report something to put right'}</h1>
${alerts(o)}
${
  o.drafted
    ? `<p class="ai-card"><span class="ai-mark">AI</span> The wording below was drafted by the AI (<a href="/ai/${esc(o.drafted)}">record</a>). Read it and change it as needed: what you record is yours.</p>`
    : o.ai && src
      ? `<form method="post" action="/ai/draft?source=${encodeURIComponent(src.kind)}&amp;id=${encodeURIComponent(src.id)}" class="actions">${csrf(f)}<button><span class="ai-mark">AI</span> Draft the wording</button></form>`
      : ''
}
<section class="card"><form method="post" action="/actions/new${src ? `?source=${encodeURIComponent(src.kind)}&amp;id=${encodeURIComponent(src.id)}` : ''}" enctype="multipart/form-data" class="stack">
  ${csrf(f)}
  ${
    src
      ? `<p><strong>${esc(src.equipment_number)}</strong> · ${esc(SOURCE_TITLES[src.kind as keyof typeof SOURCE_TITLES] ?? src.kind)}<br>${esc(src.text)}</p>`
      : `<label>Crane (if it is about one)<select name="equipment_number"><option value="">Not about a crane</option>${o.cranes.map((n) => `<option${o.values?.equipment_number === n ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>`
  }
  <label>What is wrong<textarea name="finding" required>${o.values?.finding !== undefined ? v(o, 'finding') : esc(src?.text ?? '')}</textarea></label>
  ${photoInputs(o, 'Photos of what is wrong')}
  ${owner}
  <button class="primary">Record it</button>
  <p class="muted">If a crane is not safe to use, tag it out as well: an action does not stop a crane.</p>
</form></section>`,
  )
}

export interface ActionView {
  item: ActionItem
  state: ActionState
  people: string[]
  today: string
  can: { assign: boolean; progress: boolean; move: boolean; done: boolean; verify: boolean; cancel: boolean }
  whyNotVerify: string | null
}

export function actionPage(f: Frame, o: Notice & ActionView): string {
  const a = o.item
  const s = o.state
  const tz = f.time_zone ?? 'UTC'
  const photos = a.photos ?? []
  const photosOf = (updateId: string | null) => thumbs(photos.filter((ph) => ph.update_id === updateId))
  const history = [
    `<li><strong>Raised</strong> ${esc(printTime(a.raised_at, tz))} by ${esc(a.raised_by)}${a.owner ? `<br>Owner ${esc(a.owner)}, due ${esc(day(a.due_on))}: ${esc(a.action)}` : ''}${photosOf(null)}</li>`,
    ...a.updates.map((u) => {
      const extra = u.kind === 'assigned' ? `Owner ${esc(u.owner)}, due ${esc(day(u.due_on))}: ${esc(u.action)}` : u.kind === 'due_changed' ? `Now due ${esc(day(u.due_on))}. ${esc(u.note)}` : esc(u.note)
      return `<li><strong>${esc(UPDATE_TITLES[u.kind])}</strong> ${esc(printTime(u.at, tz))} by ${esc(u.by_name)}${u.by_title ? `, ${esc(u.by_title)}` : ''}<br>${extra}${photosOf(u.id)}</li>`
    }),
  ].join('')
  const form = (kind: string, title: string, inner: string, button: string, cls = 'primary', legend?: string) =>
    `<section class="card"><h2>${esc(title)}</h2><form method="post" action="/actions/${esc(a.id)}/update"${legend ? ' enctype="multipart/form-data"' : ''} class="stack">${csrf(f)}<input type="hidden" name="kind" value="${kind}">${inner}${legend ? photoInputs(o, legend) : ''}<button class="${cls}">${esc(button)}</button></form></section>`
  const donePhotos = s.done ? photos.filter((ph) => ph.update_id === s.done!.id).length : 0
  const people = (sel: string | null) => o.people.map((n) => `<option${(o.values?.owner ?? sel) === n ? ' selected' : ''}>${esc(n)}</option>`).join('')
  const forms = [
    o.can.done ? form('done', 'Mark it done', `<label>What was done<textarea name="note" required></textarea></label>`, 'Mark done', 'primary', 'Photos of the work') : '',
    o.can.verify
      ? `<section class="card"><h2>Verify</h2><form method="post" action="/actions/${esc(a.id)}/update" enctype="multipart/form-data" class="stack">${csrf(f)}
  <p class="muted">${donePhotos ? (donePhotos === 1 ? 'A photo was kept with the work; it is on the history below.' : `${donePhotos} photos were kept with the work; they are on the history below.`) : 'No photo was kept with the work.'} Look at the work itself: a photo supports a verification, it is not one.</p>
  <label>How you checked it, or what is still wrong<textarea name="note" required></textarea></label>
  ${photoInputs(o, 'Photos of what you saw')}
  <div class="actions"><button class="primary" name="kind" value="verified">Verified: it is put right</button><button name="kind" value="not_verified">Not put right: reopen it</button></div></form></section>`
      : o.whyNotVerify
        ? `<p class="muted">${esc(o.whyNotVerify)}</p>`
        : '',
    o.can.assign
      ? form(
          'assigned',
          s.owner ? 'Change the owner' : 'Give it an owner',
          `<label>Owner<select name="owner" required><option value="">Choose</option>${people(s.owner)}</select></label>
  <label>Due<input type="date" name="due_on" required min="${esc(o.today)}" value="${esc(o.values?.due_on ?? s.due_on ?? '')}"></label>
  <label>What is to be done<textarea name="action" required>${esc(o.values?.action ?? s.action ?? '')}</textarea></label>`,
          'Save',
        )
      : '',
    o.can.move ? form('due_changed', 'Move the due date', `<label>New due date<input type="date" name="due_on" required min="${esc(o.today)}"></label><label>Why<textarea name="note" required></textarea></label>`, 'Move it', '') : '',
    o.can.progress ? form('progress', 'Add a progress note', `<label>Note<textarea name="note" required></textarea></label>`, 'Add the note', '', 'Photos') : '',
    o.can.cancel ? form('cancelled', 'Cancel it', `<label>Why<textarea name="note" required></textarea></label>`, 'Cancel the action', 'danger') : '',
  ].join('')
  return layout(
    f,
    `<div class="title-row"><h1>${esc(a.finding)}</h1>${statusBadge(s)}</div>
${alerts(o)}
<section class="card"><table class="kv"><tbody>
  ${a.equipment_number ? `<tr><td>Crane</td><td><a href="/cranes/${encodeURIComponent(a.equipment_number)}">${esc(a.equipment_number)}</a></td></tr>` : ''}
  <tr><td>From</td><td>${esc(SOURCE_TITLES[a.source_kind])}${a.source_note ? `<br><span class="muted">${esc(a.source_note)}</span>` : ''}</td></tr>
  <tr><td>To be done</td><td>${s.action ? esc(s.action) : '<span class="muted">Not set yet</span>'}</td></tr>
  <tr><td>Owner</td><td>${s.owner ? esc(s.owner) : '<span class="warn-text">No owner yet</span>'}</td></tr>
  <tr><td>Due</td><td>${s.due_on ? `${esc(day(s.due_on))}${s.due_changes ? ` <span class="muted">(moved ${s.due_changes}×)</span>` : ''}` : '—'}${s.done_late ? ' <span class="warn-text">Done after its due date</span>' : ''}</td></tr>
</tbody></table></section>
${forms}
<section class="card"><h2>History</h2><ul class="list">${history}</ul></section>`,
  )
}
