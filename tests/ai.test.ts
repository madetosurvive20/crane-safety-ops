import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Advisor, AdvisorError, type AdvisorRequest, demoAdvisor } from '../src/ai/advisor.ts'
import { clearanceProblems } from '../src/ai/guard.ts'
import { type SuggestionsKept, actionDraftTask, answerTask, chartReadingTask, riskTask, suggestionProblems, suggestionsTask } from '../src/ai/tasks.ts'
import { adviseAndRecord, canonicalJson, decideAi, loadAi, loadAiImage } from '../src/db/ai.ts'
import { type AiContext, loadAiContext } from '../src/db/ai-context.ts'
import type { Db } from '../src/db/client.ts'
import { seedDemo } from '../src/demo/seed.ts'
import { riskBoard } from '../src/equipment/risk.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * The AI layer, on the fictional Pilot Lift & Rigging Co. The risk score is
 * counted by the formula, not the AI. Every answer is checked by the rules and
 * recorded, shown or not; a suggestion that breaks a rule is dropped; a person
 * accepts or dismisses what is shown, with the reason.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const NOW = new Date('2026-12-17T18:00:00Z')
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)
/** An advisor that answers with whatever it is given, in place of a model. */
const scripted = (answer: (r: AdvisorRequest<unknown>) => unknown): Advisor => ({ name: 'Scripted (test)', async ask(r) { return { model: 'test-model', output: r.schema.parse(answer(r as AdvisorRequest<unknown>)) } } })
const ask = <T, S>(advisor: Advisor, t: { request: AdvisorRequest<T>; review: (o: T) => { output: S; problems: string[] }; texts: (o: S) => string[] }, subject = 'test') =>
  adviseAndRecord(db, p, advisor, { ...t.request, subject, requested_by: 'Pat Inspector', now: NOW }, t.review, t.texts)

let db: Db
let ctx: AiContext
beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, p, DAY)
  ctx = await loadAiContext(db, p, DAY)
}, SLOW)
afterAll(() => db.close())

describe('the risk score', () => {
  it('counts each open item by the published weights, highest first', () => {
    const top = ctx.risk.cranes[0]!
    expect(top.score).toBe(top.items.reduce((n, i) => n + i.points, 0))
    expect(top.band).toBe('high')
    expect(ctx.risk.cranes.map((c) => c.score)).toEqual([...ctx.risk.cranes.map((c) => c.score)].sort((x, y) => y - x))
    const lc150 = ctx.risk.cranes.find((c) => c.number === 'LC-150')!
    expect(lc150.items.map((i) => i.factor)).toContain('tagged')
    const mc204 = ctx.risk.cranes.find((c) => c.number === 'MC-204')!
    expect(mc204.items.find((i) => i.factor === 'person_not_cleared')!.text).toContain('Casey Rigger')
  })
  it("takes the company's own weights, and a weight of 0 leaves a factor out", () => {
    const cfg = { ...p.vertical.equipment_records!, risk: { authority: 'test', weights: { tagged: 0, hazard: 40 }, bands: { elevated: 10, high: 30 } } }
    const rb = riskBoard(cfg, ctx.board, ctx.actions, 'America/Chicago')
    expect(rb.cranes.flatMap((c) => c.items).some((i) => i.factor === 'tagged')).toBe(false)
    expect(rb.cranes.flatMap((c) => c.items).filter((i) => i.factor === 'hazard').every((i) => i.points === 40)).toBe(true)
  })
})

describe('the rules every answer passes', () => {
  it('withholds words that clear, approve or skip, and lets plain advice through', () => {
    for (const bad of ['MC-204 is safe to use today.', 'The crane is cleared for lifting.', 'You can skip the inspection this week.', 'No need to re-inspect after the repair.', 'I approve the lift.', 'The lift is approved.']) {
      expect(clearanceProblems([bad]), bad).not.toEqual([])
    }
    for (const fine of ['The tag stays on until a designated person takes it off.', 'Book the inspection before its due date.', 'Hold the lift briefing at the crane before the first lift.', 'Get the plan to a designated approver who did not plan it, before the lift.']) {
      expect(clearanceProblems([fine]), fine).toEqual([])
    }
  })
  it('records what the AI saw and said, shown, with the input hash; and changes none of it later', async () => {
    const t = riskTask(ctx.risk)
    const before = await count(db, 'ai_output')
    const r = await ask(demoAdvisor, t, 'All cranes')
    expect(r.outcome).toBe('shown')
    expect(r.model).toBe('demo')
    expect(r.output!.items.map((i) => i.key).sort()).toEqual(t.top.map((i) => i.key).sort())
    expect(r.input_sha256).toBe(createHash('sha256').update(canonicalJson(r.input)).digest('hex'))
    expect(await count(db, 'ai_output')).toBe(before + 1)
    expect(await refused(db.query("update ai_output set outcome = 'withheld' where id = $1", [r.id]))).toMatch(/written once|cannot be changed|not changed/i)
  })
  it('withholds an explanation of items the formula did not put first, or one that clears a crane', async () => {
    const t = riskTask(ctx.risk)
    const other = ctx.risk.cranes.flatMap((c) => c.items).find((i) => !t.top.some((x) => x.key === i.key))!
    const wrong = await ask(scripted(() => ({ summary: 'x', items: [{ key: other.key, why: 'x', next_step: 'x' }] })), t)
    expect(wrong.outcome).toBe('withheld')
    expect(wrong.problems.join(' ')).toContain('not one of the three items the formula put first')
    const clears = await ask(scripted(() => ({ ...t.request.demo(), summary: 'Once the hose is changed the crane is safe to use.' })), t)
    expect(clears.outcome).toBe('withheld')
    expect(clears.output).not.toBeNull()
  })
  it('records a failure when the AI gives no answer', async () => {
    const r = await ask({ name: 'Down', async ask() { throw new AdvisorError('The AI could not be reached: timeout') } }, riskTask(ctx.risk))
    expect(r.outcome).toBe('failed')
    expect(r.output).toBeNull()
    expect(r.problems).toEqual(['The AI could not be reached: timeout'])
  })
})

describe('suggestions', () => {
  it('drops every suggestion that breaks a rule, and keeps the reasons', async () => {
    const r = await ask(demoAdvisor, suggestionsTask(ctx, NOW), 'Today')
    const out = r.output as SuggestionsKept
    expect(r.outcome).toBe('shown')
    expect(out.suggestions.length).toBeGreaterThan(2)
    expect(out.suggestions.some((s) => s.kind === 'inspection_route')).toBe(true)
    // The demo's careless suggestion: a person not certified as a rigger.
    expect(out.dropped.length).toBeGreaterThan(0)
    expect(out.dropped.flatMap((d) => d.reasons).join(' ')).toMatch(/cannot work as rigger|already assigned/)
    for (const s of out.suggestions) expect(suggestionProblems(ctx, s)).toEqual([])
  })
  it('never moves an inspection past its due date, books a renewal after expiry, or double-books a person', () => {
    const due = ctx.board.cranes.flatMap((c) => c.standing.periodic.filter((x) => x.due_on && !x.overdue && x.due_on > DAY).map((x) => ({ c, x })))[0]!
    const late = suggestionProblems(ctx, { kind: 'schedule_inspection', crane: due.c.number, inspection: due.x.kind.id, date: '2099-01-01', inspector: 'Pat Inspector', why: 'Quieter then.' })
    expect(late.join(' ')).toContain('past its due date')
    const assigned = ctx.assignments.filter((a) => !a.cancelled)
    const other = ctx.board.cranes.find((c) => c.number !== assigned[0]!.equipment_number && c.standing.usable)!
    expect(suggestionProblems(ctx, { kind: 'reassign', crane: other.number, role: 'operator', worker_number: assigned[0]!.worker_number, replaces_worker_number: null, why: 'x' }).join(' ')).toContain('already assigned')
    expect(suggestionProblems(ctx, { kind: 'schedule_renewal', worker_number: 'E-201', program: 'crane_operator', date: '2099-01-01', why: 'x' }).length).toBeGreaterThan(0)
  })
})

describe('asking the records', () => {
  it('answers from the records with their keys, and withholds an answer citing a record it was not given', async () => {
    const ok = await ask(demoAdvisor, answerTask('What is wrong with MC-310?', ctx.lines, DAY), 'What is wrong with MC-310?')
    expect(ok.outcome).toBe('shown')
    expect(ok.output!.cites.length).toBeGreaterThan(0)
    const made = await ask(scripted(() => ({ answer: 'See the record.', cites: ['crane/XX-999'], records_do_not_say: false })), answerTask('x', ctx.lines, DAY))
    expect(made.outcome).toBe('withheld')
    expect(made.problems[0]).toContain('crane/XX-999')
    const bare = await ask(scripted(() => ({ answer: 'Everything is fine.', cites: [], records_do_not_say: false })), answerTask('x', ctx.lines, DAY))
    expect(bare.problems).toContain('it gives no record for what it says')
  })
})

describe('a person decides', () => {
  it('accepts or dismisses each item once, always with the reason, and only what was shown', async () => {
    const r = await ask(demoAdvisor, suggestionsTask(ctx, NOW), 'Today')
    const n = (r.output as SuggestionsKept).suggestions.length
    const decide = (item: number, decision: string, reason: string, id = r.id) => decideAi(db, p, { ai_output_id: id, item, items: n, decision, reason, decided_by: 'Pat Inspector', now: NOW })
    expect(await refused(decide(0, 'accepted', ' '))).toContain('A decision gives its reason. Nothing was recorded.')
    await decide(0, 'accepted', 'Doing the route this morning.')
    await decide(1, 'dismissed', 'Lou is covering it.')
    expect(await refused(decide(0, 'dismissed', 'Changed my mind.'))).toContain('already decided')
    expect(await refused(decide(n, 'accepted', 'x'))).toContain('not in the answer')
    const failed = await ask({ name: 'Down', async ask() { throw new AdvisorError('down') } }, riskTask(ctx.risk))
    expect(await refused(decide(0, 'accepted', 'x', failed.id))).toContain('Only an answer that was shown')
    const [after] = await loadAi(db, p, { id: r.id })
    expect(after!.decisions.map((d) => [d.item, d.decision])).toEqual([[0, 'accepted'], [1, 'dismissed']])
  })
})

describe('a load chart read from a photo, and a drafted action', () => {
  it('keeps the photo it read, and gives rows for a person to check', async () => {
    const bytes = readFileSync('tests/fixtures/chart.png')
    const image = { media_type: 'image/png' as const, data: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') }
    const r = await ask(demoAdvisor, chartReadingTask('MC-310', image), 'MC-310')
    expect(r.outcome).toBe('shown')
    expect(r.output!.rows.length).toBe(8)
    expect(r.output!.row_problems).toEqual([])
    expect(r.input.images).toEqual([{ sha256: image.sha256 }])
    const kept = await loadAiImage(db, p, r.id, 1)
    expect(Buffer.from(kept!.content)).toEqual(bytes)
  })
  it('drafts the wording of an action, for a person to change and record', async () => {
    const r = await ask(demoAdvisor, actionDraftTask({ kind: 'tag', equipment_number: 'LC-150', text: 'Tagged by Jesse Operator: Boom hoist rope: broken wires at the drum end.' }))
    expect(r.output!.finding).toBe('LC-150: Boom hoist rope: broken wires at the drum end.')
  })
})
