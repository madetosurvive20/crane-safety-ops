import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadActions, raiseAction, updateAction } from '../src/db/actions.ts'
import { loadBoard } from '../src/db/assignments.ts'
import { SignInRefused, holdBriefing, loadBriefingRecords, signIn } from '../src/db/briefings.ts'
import type { Db } from '../src/db/client.ts'
import * as held from '../src/db/held.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { actionState } from '../src/equipment/actions.ts'
import { SIGN_IN_STATEMENT } from '../src/equipment/briefings.ts'
import { startOfDay } from '../src/export/dates.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * Lift briefings and corrective actions, on the fictional Pilot Lift &
 * Rigging Co. A person signing in for a role on the crane is checked as an
 * assignment is, and a refusal is kept on record with its reasons. A
 * corrective action is owned, done, and verified by a designated person other
 * than the one who did the work; its status is read from its updates.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)
const at = (hours: number, day = DAY) => new Date(startOfDay('America/Chicago', day).getTime() + hours * 3_600_000)
const covered = (na: string[] = []) => Object.fromEntries(p.vertical.equipment_records!.lift_briefing!.topics.map((t) => [t.id, na.includes(t.id) ? 'not_applicable' : 'covered']))

let db: Db
let tc1: string
let mc204: string
beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, p, DAY)
  const { briefings } = await loadBriefingRecords(db, p, { from: DAY, to: DAY })
  tc1 = briefings.find((b) => b.equipment_number === 'TC-1')!.id
  mc204 = briefings.find((b) => b.equipment_number === 'MC-204')!.id
}, SLOW)
afterAll(() => db.close())

const briefing = async (id: string) => (await loadBriefingRecords(db, p, { id })).briefings[0]!
const byLeader = (briefing_id: string, leader: string, x: { worker_number?: string; person_name?: string; employer?: string; role: string; on?: string }) =>
  signIn(db, p, { person_name: '', ...x, briefing_id, signed_how: 'by_leader', statement: SIGN_IN_STATEMENT.by_leader, recorded_by: leader, on: x.on ?? DAY, now: at(10) })

describe('a lift briefing', () => {
  it('is led, on the day, by a designated person or someone assigned to the crane, and recorded by its leader', async () => {
    const base = { equipment_number: 'TC-1', briefing_date: DAY, topics: covered(['the_lift', 'ground', 'power_lines', 'personnel']), attestation: 'I led it.', today: DAY, now: at(10) }
    expect(await refused(holdBriefing(db, p, { ...base, led_by: 'Casey Rigger', recorded_by: 'Casey Rigger' }))).toBe(
      'A briefing is led by a person designated, on the day, as lift plan approver or competent crane inspector or qualified crane inspector, or by a person assigned to the crane that day, and Casey Rigger is neither on 2026-12-17. Nothing was recorded.',
    )
    expect(await refused(holdBriefing(db, p, { ...base, briefing_date: '2026-12-16', led_by: 'Pat Inspector', recorded_by: 'Pat Inspector' }))).toBe(
      'A briefing is recorded on the day it is held, and today is 2026-12-17. Nothing was recorded.',
    )
    expect(await refused(holdBriefing(db, p, { ...base, led_by: 'Pat Inspector', recorded_by: 'Sam Supervisor' }))).toBe('A briefing is recorded by the person who led it. Nothing was recorded.')
    // An operator assigned to the crane may lead its briefing without a designation.
    expect(await holdBriefing(db, p, { ...base, equipment_number: 'MC-310', led_by: 'Riley Operator', recorded_by: 'Riley Operator' })).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('covers each topic the lifts planned that day call for', async () => {
    const base = { equipment_number: 'MC-204', briefing_date: DAY, led_by: 'Lou Competent', attestation: 'I led it.', recorded_by: 'Lou Competent', today: DAY, now: at(10) }
    // Today's lift on MC-204 has a power line in reach.
    expect(await refused(holdBriefing(db, p, { ...base, topics: covered(['power_lines', 'personnel']) }))).toBe(
      '"Power lines: where they are, the distance kept, and who watches it" is covered: a lift planned on the crane today has power lines in reach. Nothing was recorded.',
    )
    const { weather: _, ...unanswered } = covered(['personnel'])
    expect(await refused(holdBriefing(db, p, { ...base, topics: unanswered }))).toBe(
      `The briefing says whether "Wind and weather: this crane's limit and today's readings" was covered. Nothing was recorded.`,
    )
  })

  it('refuses a person not certified for the role, or not assigned to it, and keeps the refusal with its reasons', async () => {
    // From the demo: Casey Rigger, stopped from rigging work yesterday, tried to sign in from their own phone.
    const before = await briefing(mc204)
    expect(before.refusals.map((r) => [r.person_name, r.worker_number, r.role, r.reasons])).toEqual([
      ['Casey Rigger', 'E-208', 'rigger', ['Casey Rigger cannot work as rigger on MC-204 today: stopped from Qualified rigger service since 2026-12-16']],
    ])
    expect(before.sign_ins.map((s) => [s.person_name, s.role, s.signed_how])).toEqual([
      ['Morgan Operator', 'operator', 'by_leader'],
      ['Sky Hoister', 'rigger', 'by_leader'],
      ['Quinn Roofer', 'in_area', 'by_leader'],
    ])
    // Blake Rigger is certified to rig, but is assigned to TC-1, not MC-204.
    const blake = await byLeader(mc204, 'Lou Competent', { worker_number: 'E-202', role: 'rigger' }).catch((e: Error) => e)
    expect(blake).toBeInstanceOf(SignInRefused)
    expect((blake as SignInRefused).message).toBe(
      'Blake Rigger is not assigned as rigger on MC-204 today; the assignment is made first, and it checks the certification. The sign-in was refused, and the refusal is on record.',
    )
    // A crane role is filled from the roster: a visitor cannot sign in as a rigger.
    expect(await refused(byLeader(mc204, 'Lou Competent', { person_name: 'Val Visitor', employer: 'Example Steel (made up)', role: 'rigger' }))).toBe(
      'Val Visitor is not on the roster, and rigger on MC-204 is filled by a person on the roster who is certified for it. The sign-in was refused, and the refusal is on record.',
    )
    const after = await briefing(mc204)
    expect(after.refusals).toHaveLength(3)
    expect(after.sign_ins).toHaveLength(3)
    // Blake may still attend as a person working near the load: that role asks no certification.
    expect(await byLeader(mc204, 'Lou Competent', { worker_number: 'E-202', role: 'in_area' })).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('refuses a sign-in with something wrong in it, and writes nothing, not even a refusal', async () => {
    const refusals = await count(db, 'lift_briefing_refusal')
    const signIns = await count(db, 'lift_briefing_sign_in')
    const own = (recorded_by: string, worker_number: string) =>
      signIn(db, p, { briefing_id: tc1, person_name: '', worker_number, role: 'signal_person', signed_how: 'own_account', statement: SIGN_IN_STATEMENT.own_account, recorded_by, on: DAY, now: at(10) })
    expect(await refused(own('Blake Rigger', 'E-203'))).toBe('A person signs in for themselves only from their own account. Nothing was recorded.')
    expect(await refused(byLeader(tc1, 'Pat Inspector', { worker_number: 'E-203', role: 'signal_person' }))).toBe(
      'Only the person who led the briefing, Avery Director, signs others in to it. Nothing was recorded.',
    )
    expect(await refused(byLeader(tc1, 'Avery Director', { worker_number: 'E-202', role: 'rigger' }))).toBe('Blake Rigger already signed in to this briefing, as rigger. Nothing was recorded.')
    expect(await refused(byLeader(tc1, 'Avery Director', { person_name: 'Val Visitor', role: 'in_area' }))).toBe('A person who is not on the roster says who they work for. Nothing was recorded.')
    expect(await refused(byLeader(tc1, 'Avery Director', { worker_number: 'E-203', role: 'signal_person', on: '2026-12-18' }))).toBe(
      'A person signs in on the day of the briefing, 2026-12-17. Nothing was recorded.',
    )
    expect(await refused(byLeader(tc1, 'Avery Director', { worker_number: 'E-999', role: 'in_area' }))).toBe('There is no one numbered "E-999" on the roster. Nothing was recorded.')
    expect(await count(db, 'lift_briefing_refusal')).toBe(refusals)
    expect(await count(db, 'lift_briefing_sign_in')).toBe(signIns)
  })

  it('shows on the board who is assigned and has not signed in, until they do', async () => {
    const line = "Drew Signal (E-203), signal person on TC-1, has not signed in to today's lift briefing."
    expect((await loadBoard(db, p, DAY)).items.map((i) => i.text)).toContain(line)
    await byLeader(tc1, 'Avery Director', { worker_number: 'E-203', role: 'signal_person' })
    expect((await loadBoard(db, p, DAY)).items.map((i) => i.text)).not.toContain(line)
  })

  it('is written once and sealed', async () => {
    await expect(held.asTenant(db, { tenant_id: p.tenant.tenant_id }, () => db.query("update lift_briefing set led_by = 'Someone Else'"))).rejects.toThrow()
    await expect(held.asTenant(db, { tenant_id: p.tenant.tenant_id }, () => db.query('delete from lift_briefing_refusal'))).rejects.toThrow()
    expect((await held.verifySeal(db, { tenant_id: p.tenant.tenant_id })).problems).toEqual([])
  })
})

describe('a corrective action', () => {
  const raise = (x: Partial<Parameters<typeof raiseAction>[2]>) =>
    raiseAction(db, p, { raised_on: DAY, today: DAY, raised_by: 'Pat Inspector', source_kind: 'observation', finding: 'Something wrong.', recorded_by: 'Pat Inspector', now: at(10), ...x })
  const update = (action_id: string, x: Omit<Parameters<typeof updateAction>[2], 'action_id' | 'on' | 'today' | 'recorded_by'>, day = DAY, hours = 11) =>
    updateAction(db, p, { action_id, on: day, today: day, recorded_by: x.by_name, now: at(hours, day), ...x })
  const state = async (id: string, day = DAY) => actionState((await loadActions(db, p, { id }))[0]!, day, 'America/Chicago')

  it('names where it came from, and takes its crane from that record', async () => {
    const actions = await loadActions(db, p)
    const hose = actions.find((a) => a.finding.startsWith('Hydraulic hose'))!
    expect([hose.equipment_number, hose.source_kind, hose.source_note]).toEqual([
      'MC-310',
      'deficiency',
      'Air, hydraulic and other pressurized lines, for deterioration or leakage, found 2026-12-15',
    ])
    const tag = actions.find((a) => a.source_kind === 'tag' && a.equipment_number === 'LC-150')!
    expect(await refused(raise({ source_kind: 'tag', source_id: tag.source_id!, equipment_number: 'MC-204' }))).toBe('That tag is on LC-150, not MC-204. Nothing was recorded.')
    expect(await refused(raise({ source_kind: 'tag', source_id: '00000000-0000-0000-0000-000000000000' }))).toBe('There is no such tag on record. Nothing was recorded.')
    expect(await refused(raise({ source_kind: 'deficiency', source_id: `${hose.source_id!.split(':')[0]}:boom` }))).toBe('There is no such deficiency on record. Nothing was recorded.')
    expect(await refused(raise({ raised_on: '2026-12-10' }))).toBe('An action is raised on the day it is recorded, and today is 2026-12-17. Nothing was recorded.')
    expect(await refused(raise({ owner: 'Nobody Known', due_on: '2026-12-20', action: 'Fix it.' }))).toBe(
      'Nobody Known is not on the roster, an account holder or a designated person. Nothing was recorded.',
    )
    expect(await refused(raise({ owner: 'Blake Rigger', due_on: '2026-12-16', action: 'Fix it.' }))).toBe('The due date 2026-12-16 has already passed. Nothing was recorded.')
    expect(await refused(raise({ owner: 'Blake Rigger', due_on: '2026-12-20' }))).toBe('An action with an owner says what is to be done. Nothing was recorded.')
  })

  it('is owned, done, and verified by a designated person other than the one who did the work', async () => {
    const frayed = (await loadActions(db, p)).find((a) => a.finding.startsWith('Two of the tag lines'))!.id
    expect((await state(frayed)).status).toBe('needs_owner')
    expect(await refused(update(frayed, { kind: 'done', note: 'Replaced.', by_name: 'Blake Rigger' }))).toBe('That action has no owner yet; give it an owner and a due date first. Nothing was recorded.')
    await update(frayed, { kind: 'assigned', owner: 'Sky Hoister', due_on: '2026-12-18', action: 'Replace the two tag lines and check the rest in the gang box.', by_name: 'Sam Supervisor' })
    expect(await refused(update(frayed, { kind: 'due_changed', due_on: '2026-12-21', by_name: 'Sam Supervisor' }))).toBe('A due date is moved only with the reason. Nothing was recorded.')
    await update(frayed, { kind: 'due_changed', due_on: '2026-12-21', note: 'New tag lines are on order.', by_name: 'Sam Supervisor' }, DAY, 12)
    await update(frayed, { kind: 'done', note: 'Two tag lines replaced; the other four checked and kept.', by_name: 'Sky Hoister' }, DAY, 13)
    expect((await state(frayed)).status).toBe('awaiting_verification')
    expect(await refused(update(frayed, { kind: 'verified', note: 'Looked.', by_name: 'Sky Hoister' }, DAY, 14))).toBe(
      'The person who did the work does not verify it, and Sky Hoister marked it done; an action is verified only by a person designated, on the day, as qualified crane inspector or competent crane inspector or lift plan approver, and Sky Hoister is not designated so on 2026-12-17. Nothing was recorded.',
    )
    expect(await refused(update(frayed, { kind: 'verified', note: 'Looked.', by_name: 'Morgan Operator' }, DAY, 14))).toBe(
      'An action is verified only by a person designated, on the day, as qualified crane inspector or competent crane inspector or lift plan approver, and Morgan Operator is not designated so on 2026-12-17. Nothing was recorded.',
    )
    // Not done well enough: reopened, done again, then verified.
    await update(frayed, { kind: 'not_verified', note: 'One of the kept lines is frayed too.', by_name: 'Pat Inspector' }, DAY, 14)
    expect((await state(frayed)).status).toBe('open')
    await update(frayed, { kind: 'done', note: 'Third line replaced.', by_name: 'Sky Hoister' }, DAY, 15)
    await update(frayed, { kind: 'verified', note: 'Checked every line in the gang box myself.', by_name: 'Pat Inspector', by_title: 'Crane Inspector' }, DAY, 16)
    const closed = await state(frayed)
    expect([closed.status, closed.owner, closed.due_on, closed.due_changes, closed.done_late, closed.verified?.by_name]).toEqual(['closed', 'Sky Hoister', '2026-12-21', 1, false, 'Pat Inspector'])
    expect(await refused(update(frayed, { kind: 'progress', note: 'More.', by_name: 'Pat Inspector' }, DAY, 17))).toBe(
      'That action is closed; if more is needed, a new action is raised. Nothing was recorded.',
    )
    // A closed action is off the board.
    expect((await loadBoard(db, p, DAY)).items.map((i) => i.text).filter((t) => t.includes('tag lines'))).toEqual([])
  })

  it('shows on the board once it is past due, and records when it was done late', async () => {
    const hose = (await loadActions(db, p)).find((a) => a.finding.startsWith('Hydraulic hose'))!.id
    expect((await loadBoard(db, p, DAY)).items.map((i) => i.text)).toContain(
      'MC-310: corrective action overdue 1 day (due 2026-12-16, owner Jesse Operator): "Hydraulic hose weeping at the boom hoist cylinder fitting".',
    )
    await update(hose, { kind: 'done', note: 'Hose and fitting replaced; boom hoist run under load, no leak.', by_name: 'Jesse Operator' })
    const s = await state(hose)
    expect([s.status, s.done_late, s.overdue_days]).toEqual(['awaiting_verification', true, null])
  })

  it('is cancelled only by a designated person, with the reason', async () => {
    const id = await raise({ finding: 'Gate to the laydown yard does not latch.' })
    expect(await refused(update(id, { kind: 'cancelled', note: 'Not ours.', by_name: 'Blake Rigger' }))).toMatch(/^An action is cancelled only by a person designated/)
    expect(await refused(update(id, { kind: 'cancelled', by_name: 'Pat Inspector' }))).toBe('A cancellation says why. Nothing was recorded.')
    await update(id, { kind: 'cancelled', note: "The yard is the general contractor's; reported to their superintendent.", by_name: 'Pat Inspector' })
    expect((await state(id)).status).toBe('cancelled')
  })

  it('is written once: its status is read from its updates, never changed in place', async () => {
    await expect(held.asTenant(db, { tenant_id: p.tenant.tenant_id }, () => db.query("update action_item set owner = 'Someone Else'"))).rejects.toThrow()
    await expect(held.asTenant(db, { tenant_id: p.tenant.tenant_id }, () => db.query('delete from action_update'))).rejects.toThrow()
    expect((await held.verifySeal(db, { tenant_id: p.tenant.tenant_id })).problems).toEqual([])
  })
})
