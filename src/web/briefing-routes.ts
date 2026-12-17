import { loadAssignments, loadBoard } from '../db/assignments.ts'
import { SignInRefused, holdBriefing, leaderContext, loadBriefingRecords, signIn } from '../db/briefings.ts'
import { loadCertificationFiles } from '../db/held.ts'
import { loadLiftRecords } from '../db/lifts.ts'
import { SIGN_IN_STATEMENT, mayLead } from '../equipment/briefings.ts'
import { designationWord } from '../equipment/lifts.ts'
import { BRIEFING_ATTEST, briefingNewPage, briefingPage, briefingsPage } from './briefing-pages.ts'
import type { FieldContext } from './field-routes.ts'
import { HttpError, redirect, send } from './http.ts'

/**
 * The routes of the lift briefing screens. Who may do what:
 *
 *   anyone signed in   see today's briefings and each briefing; sign
 *                      themselves in, from their own account, on the day
 *   the rules          lead a briefing: a person designated for it that day,
 *                      or a person assigned to the crane that day; sign others
 *                      in: the person who led it, on the day
 *
 * Whether a person may sign in for a role on the crane is the rules' to say,
 * not the screen's: a sign-in they refuse is recorded as refused.
 */

const DONE: Record<string, string> = {
  held: 'Briefing recorded. Each person now signs in.',
  signed: 'Signed in.',
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function briefingRoute(c: FieldContext): Promise<boolean> {
  const { db, p, s, url, method, path, body, res } = c
  const lb = p.vertical.equipment_records?.lift_briefing
  if (!lb) return false
  const f = body.fields
  const me = s.account.display_name
  const done = DONE[url.searchParams.get('done') ?? '']
  const plansOn = async (number: string, day: string) =>
    p.vertical.equipment_records?.lift_planning ? (await loadLiftRecords(db, p, { plans_from: day })).plans.filter((x) => x.equipment_number === number && x.lift_date === day) : []

  if (method === 'GET' && path === '/briefings') {
    const board = await loadBoard(db, p, c.today)
    const { designations, assignments } = await leaderContext(db, p, c.today)
    const leads = new Set(board.cranes.filter((x) => mayLead(lb, me, x.number, c.today, designations, assignments)).map((x) => x.number))
    send(res, 200, briefingsPage(c.frame('Lift briefings', 'briefings'), { board, lb, mayLead: leads, done }))
    return true
  }

  if (path === '/briefings/new') {
    const crane = url.searchParams.get('crane') ?? ''
    const { designations, assignments } = await leaderContext(db, p, c.today)
    if (!mayLead(lb, me, crane, c.today, designations, assignments)) {
      throw new HttpError(403, `A lift briefing at ${crane || 'a crane'} is led by a person designated as ${lb.led_by.map(designationWord).join(' or ')}, or by a person assigned to the crane today and cleared for that work.`)
    }
    const plans = await plansOn(crane, c.today)
    const view = (status: number, o: { error?: string; values?: Record<string, string> } = {}) => send(res, status, briefingNewPage(c.frame(`Lift briefing at ${crane}`, 'briefings'), { crane, lb, plans, ...o }))
    if (method === 'GET') return view(200), true
    if (method === 'POST') {
      let id: string
      try {
        if (f.attest !== 'yes') throw new Error('Confirm the statement at the end of the form. Nothing was recorded.')
        const topics = Object.fromEntries(lb.topics.filter((t) => f[`topic_${t.id}`]).map((t) => [t.id, f[`topic_${t.id}`]!]))
        id = await holdBriefing(db, p, {
          equipment_number: crane,
          briefing_date: c.today,
          led_by: me,
          led_by_title: f.led_by_title,
          topics,
          note: f.note,
          attestation: BRIEFING_ATTEST,
          recorded_by: me,
          today: c.today,
          now: c.now(),
        })
      } catch (e) {
        return view(422, { error: (e as Error).message, values: f }), true
      }
      redirect(res, `/briefings/${id}?done=held`)
      return true
    }
  }

  const at = /^\/briefings\/([^/]+)(\/sign-in)?$/.exec(path)
  if (at) {
    const id = at[1]!
    if (!UUID.test(id)) throw new HttpError(404, 'There is no such briefing.')
    const view = async (status: number, o: { error?: string; done?: string; values?: Record<string, string> } = {}) => {
      const briefing = (await loadBriefingRecords(db, p, { id })).briefings[0]
      if (!briefing) throw new HttpError(404, 'There is no such briefing.')
      const today = briefing.briefing_date === c.today
      const already = briefing.sign_ins.some((x) => x.person_name.toLowerCase() === me.toLowerCase())
      const mine = s.account.worker_number
        ? (await loadAssignments(db, p.tenant.tenant_id, { from: briefing.briefing_date, to: briefing.briefing_date }))
            .filter((a) => !a.cancelled && a.equipment_number === briefing.equipment_number && a.worker_number === s.account.worker_number)
            .map((a) => a.role)
        : []
      const isLeader = today && briefing.led_by === me
      const roster = isLeader
        ? (await loadCertificationFiles(db, p.tenant.tenant_id)).filter((x) => x.worker.active).map((x) => ({ number: x.worker.number, name: x.worker.name })).sort((x, y) => x.name.localeCompare(y.name))
        : []
      const plans = (await plansOn(briefing.equipment_number, briefing.briefing_date)).filter((x) => briefing.plan_ids.includes(x.id))
      send(
        res,
        status,
        briefingPage(c.frame(`Lift briefing at ${briefing.equipment_number}`, 'briefings'), {
          briefing,
          plans,
          lb,
          vertical: p.vertical,
          today: c.today,
          canSignSelf: today && !already,
          myRoles: mine,
          isLeader,
          roster,
          whyNot: !today ? 'Sign-ins are taken on the day of the briefing.' : null,
          ...o,
        }),
      )
    }
    if (method === 'GET' && !at[2]) return (await view(200, { done })), true
    if (method === 'POST' && at[2]) {
      try {
        if (f.attest !== 'yes') throw new Error('Confirm the statement before signing in. Nothing was recorded.')
        if (f.who === 'me') {
          await signIn(db, p, {
            briefing_id: id,
            person_name: me,
            worker_number: s.account.worker_number ?? undefined,
            employer: s.account.worker_number ? undefined : p.tenant.display_name,
            role: f.role ?? '',
            signed_how: 'own_account',
            statement: SIGN_IN_STATEMENT.own_account,
            recorded_by: me,
            on: c.today,
            now: c.now(),
          })
        } else {
          await signIn(db, p, {
            briefing_id: id,
            person_name: f.person_name ?? '',
            worker_number: f.worker_number || undefined,
            employer: f.employer,
            role: f.role ?? '',
            signed_how: 'by_leader',
            statement: SIGN_IN_STATEMENT.by_leader,
            recorded_by: me,
            on: c.today,
            now: c.now(),
          })
        }
      } catch (e) {
        return (await view(422, { error: (e as Error).message, values: e instanceof SignInRefused ? {} : f })), true
      }
      redirect(res, `/briefings/${id}?done=signed`)
      return true
    }
  }
  return false
}
