import type { ActionDraft } from '../ai/tasks.ts'
import { loadActionPhoto, loadActions, ownerNames, raiseAction, updateAction } from '../db/actions.ts'
import { loadAi } from '../db/ai.ts'
import { loadEquipmentFiles } from '../db/equipment.ts'
import { loadFieldRecords } from '../db/field.ts'
import { loadDesignations } from '../db/held.ts'
import { actionState, mayVerify } from '../equipment/actions.ts'
import { openTags } from '../equipment/field.ts'
import { designationWord } from '../equipment/lifts.ts'
import { openDeficiencies } from '../equipment/records.ts'
import { addDays } from '../export/dates.ts'
import { type Untracked, actionNewPage, actionPage, actionsPage } from './action-pages.ts'
import { aiOn } from './ai-routes.ts'
import { type FieldContext, photosFrom } from './field-routes.ts'
import { HttpError, redirect, send } from './http.ts'

/**
 * The routes of the corrective action tracker. Who may do what:
 *
 *   anyone signed in   see every action; report something to put right
 *   manager, inspector raise an action from a deficiency or a tag; give an
 *                      action an owner and a due date; move the due date,
 *                      with the reason
 *   the owner, or a    note progress; mark it done
 *   manager/inspector
 *   the rules          verify it, or cancel it: a designated person, and for
 *                      verifying, not the person who marked it done
 */

const DONE: Record<string, string> = {
  raised: 'Recorded.',
  assigned: 'Owner and due date saved.',
  progress: 'Note added.',
  due_changed: 'Due date moved. The move and its reason stay on the history.',
  done: 'Marked done. A second person verifies it.',
  verified: 'Verified. The action is closed.',
  not_verified: 'Reopened.',
  cancelled: 'Cancelled.',
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Open deficiencies and tags, each with whether an action (not cancelled) covers it. */
export async function actionSources(c: FieldContext): Promise<(Untracked & { covered: boolean })[]> {
  const { db, p } = c
  const cfg = p.vertical.equipment_records!
  const tz = p.tenant.time_zone ?? 'UTC'
  const [files, field, actions] = [await loadEquipmentFiles(db, p.tenant.tenant_id), await loadFieldRecords(db, p), await loadActions(db, p)]
  const live = actions.filter((a) => actionState(a, c.today, tz).status !== 'cancelled')
  const covered = (kind: string, id: string) => live.some((a) => a.source_kind === kind && a.source_id === id)
  const list: (Untracked & { covered: boolean })[] = []
  for (const file of files) {
    const number = file.equipment.number
    for (const d of openDeficiencies(cfg, file, c.today)) {
      const id = `${d.ref.inspection_id}:${d.ref.item}`
      list.push({ kind: 'deficiency', id, equipment_number: number, text: `${d.label} (found ${d.found_on}, ${d.found_in.toLowerCase()})${d.note ? `: ${d.note}` : ''}`, hazard: d.status === 'hazard', covered: covered('deficiency', id) })
    }
    for (const t of openTags(field, number, c.today)) list.push({ kind: 'tag', id: t.id, equipment_number: number, text: `Tagged by ${t.tagged_by}: ${t.reason}`, hazard: true, covered: covered('tag', t.id) })
  }
  return list
}

export async function actionRoute(c: FieldContext): Promise<boolean> {
  const { db, p, s, url, method, path, body, res } = c
  const ca = p.vertical.equipment_records?.corrective_actions
  if (!ca) return false
  const cfg = p.vertical.equipment_records!
  const tz = p.tenant.time_zone ?? 'UTC'
  const f = body.fields
  const me = s.account.display_name
  const done = DONE[url.searchParams.get('done') ?? '']

  const sources = () => actionSources(c)

  const photo = /^\/action-photos\/([^/]+)$/.exec(path)
  if (method === 'GET' && photo) {
    const found = await loadActionPhoto(db, p.tenant.tenant_id, photo[1]!)
    if (!found) throw new HttpError(404, 'There is no such photo.')
    send(res, 200, found.content, found.content_type, { 'Cache-Control': 'private, max-age=86400', ETag: `"${found.sha256}"` })
    return true
  }

  if (method === 'GET' && path === '/actions') {
    const tracked = (await loadActions(db, p)).map((item) => ({ item, state: actionState(item, c.today, tz) }))
    const untracked = c.staff ? (await sources()).filter((x) => !x.covered) : []
    send(res, 200, actionsPage(c.frame('Corrective actions', 'actions'), { tracked, untracked, staff: c.staff, cfg: ca, recentFrom: addDays(c.today, -30), done }))
    return true
  }

  if (path === '/actions/new') {
    const kind = url.searchParams.get('source')
    const sourceId = url.searchParams.get('id')
    let source: { kind: string; id: string; equipment_number: string; text: string } | null = null
    if (kind || sourceId) {
      if (!c.staff) throw new HttpError(403, 'Raising an action from a deficiency or a tag is for managers and inspectors.')
      const found = (await sources()).find((x) => x.kind === kind && x.id === sourceId)
      if (!found) throw new HttpError(404, 'There is no such open deficiency or tag.')
      source = found
    }
    const cranes = (await loadEquipmentFiles(db, p.tenant.tenant_id)).map((e) => e.equipment.number).sort()
    const people = c.staff ? await ownerNames(db, p.tenant.tenant_id) : []
    const ai = aiOn(p) && c.staff && source !== null
    const view = (status: number, o: { error?: string; values?: Record<string, string>; drafted?: string } = {}) =>
      send(res, status, actionNewPage(c.frame('Corrective action', 'actions'), { source, cranes, people, staff: c.staff, today: c.today, ai, ...o }))
    if (method === 'GET') {
      const draftId = url.searchParams.get('ai')
      if (draftId && ai) {
        const [r] = UUID.test(draftId) ? await loadAi<ActionDraft>(db, p, { id: draftId, task: 'draft' }) : []
        if (!r || r.outcome !== 'shown' || !r.output) throw new HttpError(404, 'There is no such AI draft.')
        return view(200, { values: { finding: r.output.finding, action: r.output.action }, drafted: r.id }), true
      }
      return view(200), true
    }
    if (method === 'POST') {
      let id: string
      try {
        id = await raiseAction(db, p, {
          raised_on: c.today,
          today: c.today,
          raised_by: me,
          equipment_number: source ? undefined : f.equipment_number || undefined,
          source_kind: source?.kind ?? 'observation',
          source_id: source?.id,
          finding: f.finding ?? '',
          // Crew report what is wrong; managers and inspectors give it an owner.
          action: c.staff ? f.action : undefined,
          owner: c.staff ? f.owner || undefined : undefined,
          due_on: c.staff ? f.due_on || undefined : undefined,
          recorded_by: me,
          now: c.now(),
          photos: photosFrom(body),
        })
      } catch (e) {
        return view(422, { error: (e as Error).message, values: f }), true
      }
      redirect(res, `/actions/${id}?done=raised`)
      return true
    }
  }

  const at = /^\/actions\/([^/]+)(\/update)?$/.exec(path)
  if (at) {
    const id = at[1]!
    if (!UUID.test(id)) throw new HttpError(404, 'There is no such action.')
    const load = async () => {
      const item = (await loadActions(db, p, { id }))[0]
      if (!item) throw new HttpError(404, 'There is no such action.')
      return { item, state: actionState(item, c.today, tz) }
    }
    const view = async (status: number, o: { error?: string; done?: string; values?: Record<string, string> } = {}) => {
      const { item, state } = await load()
      const designated = mayVerify(ca, me, c.today, await loadDesignations(db, p.tenant.tenant_id))
      const live = state.status !== 'closed' && state.status !== 'cancelled'
      const mine = c.staff || state.owner === me
      const can = {
        assign: c.staff && (state.status === 'needs_owner' || state.status === 'open'),
        progress: mine && live,
        move: c.staff && state.status === 'open',
        done: mine && state.status === 'open',
        verify: state.status === 'awaiting_verification' && designated && state.done?.by_name !== me,
        cancel: designated && live,
      }
      const whyNotVerify =
        state.status !== 'awaiting_verification' || can.verify
          ? null
          : state.done?.by_name === me
            ? 'You marked this done; a second person verifies it.'
            : `It is verified by a person designated as ${ca.verified_by.map(designationWord).join(' or ')}.`
      const people = can.assign ? await ownerNames(db, p.tenant.tenant_id) : []
      send(res, status, actionPage(c.frame(item.finding, 'actions'), { item, state, people, today: c.today, can, whyNotVerify, ...o }))
    }
    if (method === 'GET' && !at[2]) return (await view(200, { done })), true
    if (method === 'POST' && at[2]) {
      const kind = f.kind ?? ''
      try {
        const { state } = await load()
        if ((kind === 'assigned' || kind === 'due_changed') && !c.staff) throw new HttpError(403, 'Giving an action an owner, or moving its due date, is for managers and inspectors.')
        if ((kind === 'progress' || kind === 'done') && !c.staff && state.owner !== me) throw new HttpError(403, 'Progress and the work done are recorded by the owner, or by a manager or inspector.')
        await updateAction(db, p, {
          action_id: id,
          kind,
          note: f.note,
          owner: f.owner,
          due_on: f.due_on,
          action: f.action,
          by_name: me,
          on: c.today,
          today: c.today,
          recorded_by: me,
          now: c.now(),
          photos: photosFrom(body),
        })
      } catch (e) {
        if (e instanceof HttpError) throw e
        return (await view(422, { error: (e as Error).message, values: f })), true
      }
      redirect(res, `/actions/${id}?done=${encodeURIComponent(kind)}`)
      return true
    }
  }
  return false
}
