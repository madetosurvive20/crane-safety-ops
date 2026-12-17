import { createHash } from 'node:crypto'
import { type AdvisorImage, noAdvisor } from '../ai/advisor.ts'
import { type RiskExplanation, type SuggestionsKept, actionDraftTask, answerTask, chartReadingTask, riskTask, suggestionsTask, topThree } from '../ai/tasks.ts'
import { type AiRecord, adviseAndRecord, decideAi, loadAi, loadAiImage } from '../db/ai.ts'
import { loadAiContext } from '../db/ai-context.ts'
import { loadEquipmentFiles } from '../db/equipment.ts'
import type { Platform } from '../startup.ts'
import { actionSources } from './action-routes.ts'
import { aiChartPage, aiHubPage, aiOffPage, aiRecordPage } from './ai-pages.ts'
import type { FieldContext } from './field-routes.ts'
import { HttpError, redirect, send } from './http.ts'

/**
 * The AI screens: for managers and inspectors, and only in a company that has
 * switched the advisor on (the "ai_advisor" feature), because the records it
 * is shown leave the app for the AI provider.
 *
 *   GET  /ai                 the risk ranking, the formula, and what was asked
 *   POST /ai/explain         the top three items, explained
 *   POST /ai/suggest         suggestions, every one checked by the rules
 *   POST /ai/ask             a question answered from the records
 *   GET  /ai/chart, POST     a load chart read from a photo
 *   POST /ai/draft           the wording of a corrective action
 *   GET  /ai/:id             one AI record: what it saw, what it said, what the rules did
 *   POST /ai/:id/decide      a person accepts or dismisses an item, with the reason
 *
 * Nothing here changes a crane, a person, a lift or an action. Each answer
 * links to the screen where a person makes the change, and the rules there
 * check it again.
 */

export const AI_FEATURE = 'ai_advisor'
export const aiOn = (p: Platform) => p.tenant.enabled_features.includes(AI_FEATURE)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PHOTO_MAX = 8 * 1024 * 1024
const DONE: Record<string, string> = { decided: 'Your decision is on record.' }

/** What an image is, from its first bytes; the browser's word for it is not taken. */
function imageType(b: Uint8Array): AdvisorImage['media_type'] | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (Buffer.from(b.subarray(0, 4)).toString('latin1') === 'RIFF' && Buffer.from(b.subarray(8, 12)).toString('latin1') === 'WEBP') return 'image/webp'
  return null
}

/** How many items of an answer a person decides on: each suggestion, or the answer as one. */
const itemsOf = (r: AiRecord) => (r.task === 'suggestions' ? ((r.output as SuggestionsKept | null)?.suggestions.length ?? 0) : 1)

export async function aiRoute(c: FieldContext): Promise<boolean> {
  const { db, p, url, method, path, body, res } = c
  if (path !== '/ai' && !path.startsWith('/ai/')) return false
  if (!p.vertical.equipment_records) return false
  if (!c.staff) throw new HttpError(403, 'The AI advisor is for managers and inspectors.')
  const frame = (title: string) => c.frame(title, 'ai')
  if (!aiOn(p)) {
    send(res, 200, aiOffPage(frame('AI advisor'), 'The AI advisor is not switched on for this company. Records are sent to the AI provider only where the company has chosen that.'))
    return true
  }
  if (c.advisor === noAdvisor) {
    send(res, 200, aiOffPage(frame('AI advisor'), 'No AI provider is set up for this app, so the advisor is off.'))
    return true
  }
  const f = body.fields
  const me = c.s.account.display_name
  const ask = { requested_by: me, now: c.now(), outside: c.outside }

  const hub = async (status: number, o: { error?: string; done?: string; values?: Record<string, string> } = {}) => {
    const ctx = await loadAiContext(db, p, c.today)
    const [latest] = await loadAi<RiskExplanation>(db, p, { task: 'risk_explanation', limit: 1 })
    send(
      res,
      status,
      aiHubPage(frame('AI advisor'), {
        ...o,
        advisor: c.advisor.name,
        risk: ctx.risk,
        top: topThree(ctx.risk),
        latest: latest && latest.subject === riskSubject(c.today) ? latest : null,
        recent: await loadAi(db, p, { limit: 12 }),
        cranes: ctx.board.cranes.map((x) => x.number),
      }),
    )
  }

  if (path === '/ai' && method === 'GET') return await hub(200, { done: DONE[url.searchParams.get('done') ?? ''] }), true

  if (path === '/ai/explain' && method === 'POST') {
    const ctx = await loadAiContext(db, p, c.today)
    const t = riskTask(ctx.risk)
    if (!t.top.length) return await hub(422, { error: 'Nothing open adds to any score today, so there is nothing to explain.' }), true
    const r = await adviseAndRecord(db, p, c.advisor, { ...t.request, subject: riskSubject(c.today), ...ask }, t.review, t.texts)
    redirect(res, `/ai/${r.id}`)
    return true
  }

  if (path === '/ai/suggest' && method === 'POST') {
    const ctx = await loadAiContext(db, p, c.today)
    const t = suggestionsTask(ctx, c.now())
    const r = await adviseAndRecord(db, p, c.advisor, { ...t.request, subject: `Suggestions for ${c.today}`, ...ask }, t.review, t.texts)
    redirect(res, `/ai/${r.id}`)
    return true
  }

  if (path === '/ai/ask' && method === 'POST') {
    const question = (f.question ?? '').trim()
    if (!question) return await hub(422, { error: 'Ask a question. Nothing was recorded.' }), true
    if (question.length > 500) return await hub(422, { error: 'A question is 500 characters at most. Nothing was recorded.', values: f }), true
    const ctx = await loadAiContext(db, p, c.today)
    const t = answerTask(question, ctx.lines, c.today)
    const r = await adviseAndRecord(db, p, c.advisor, { ...t.request, subject: question, ...ask }, t.review, t.texts)
    redirect(res, `/ai/${r.id}`)
    return true
  }

  if (path === '/ai/chart') {
    const cranes = (await loadEquipmentFiles(db, p.tenant.tenant_id)).map((e) => e.equipment.number).sort()
    const view = (status: number, o: { error?: string; values?: Record<string, string> } = {}) => send(res, status, aiChartPage(frame('Read a load chart'), { cranes, ...o }))
    if (method === 'GET') return view(200, { values: { equipment_number: url.searchParams.get('crane') ?? '' } }), true
    if (method === 'POST') {
      const crane = f.equipment_number ?? ''
      const photos = body.files.filter((x) => x.field === 'photo')
      const problems: string[] = []
      if (!cranes.includes(crane)) problems.push('choose one of the cranes')
      if (photos.length !== 1) problems.push('add one photo of the chart')
      const photo = photos[0]
      const type = photo ? imageType(photo.bytes) : null
      if (photo && photo.bytes.length > PHOTO_MAX) problems.push('the photo is over 8 MB')
      else if (photo && !type) problems.push('the photo is a JPEG, PNG or WebP image')
      if (problems.length) return view(422, { error: `${problems.map((x, i) => (i ? x : x.charAt(0).toUpperCase() + x.slice(1))).join('; ')}. Nothing was recorded.`, values: f }), true
      const image: AdvisorImage = { media_type: type!, data: Buffer.from(photo!.bytes).toString('base64'), sha256: createHash('sha256').update(photo!.bytes).digest('hex') }
      const t = chartReadingTask(crane, image)
      const r = await adviseAndRecord(db, p, c.advisor, { ...t.request, subject: `Load chart for ${crane}`, ...ask }, t.review, t.texts)
      redirect(res, `/ai/${r.id}`)
      return true
    }
  }

  if (path === '/ai/draft' && method === 'POST') {
    if (!p.vertical.equipment_records.corrective_actions) throw new HttpError(404, 'There is no such page.')
    const kind = url.searchParams.get('source')
    const id = url.searchParams.get('id')
    const found = (await actionSources(c)).find((x) => x.kind === kind && x.id === id)
    if (!found) throw new HttpError(404, 'There is no such open deficiency or tag.')
    const t = actionDraftTask({ kind: found.kind, equipment_number: found.equipment_number, text: found.text })
    const r = await adviseAndRecord(db, p, c.advisor, { ...t.request, subject: `Corrective action for ${found.equipment_number}`, ...ask }, t.review, t.texts)
    if (r.outcome === 'shown') redirect(res, `/actions/new?source=${encodeURIComponent(found.kind)}&id=${encodeURIComponent(found.id)}&ai=${r.id}`)
    else redirect(res, `/ai/${r.id}`)
    return true
  }

  const image = /^\/ai\/([^/]+)\/image\/([1-6])$/.exec(path)
  if (image && method === 'GET') {
    const found = UUID.test(image[1]!) ? await loadAiImage(db, p, image[1]!, Number(image[2])) : null
    if (!found) throw new HttpError(404, 'There is no such image.')
    send(res, 200, found.content, found.content_type, { 'Cache-Control': 'private, max-age=86400' })
    return true
  }

  const one = /^\/ai\/([^/]+)(\/decide)?$/.exec(path)
  if (one) {
    const id = one[1]!
    const load = async () => {
      const [r] = UUID.test(id) ? await loadAi(db, p, { id }) : []
      if (!r) throw new HttpError(404, 'There is no such AI record.')
      return r
    }
    const view = async (status: number, o: { error?: string; done?: string } = {}) =>
      send(res, status, aiRecordPage(frame('AI record'), { ...o, record: await load(), advisorNow: c.advisor.name }))
    if (!one[2] && method === 'GET') return await view(200, { done: DONE[url.searchParams.get('done') ?? ''] }), true
    if (one[2] && method === 'POST') {
      const r = await load()
      try {
        await decideAi(db, p, { ai_output_id: r.id, item: Number(f.item ?? ''), items: itemsOf(r), decision: f.decision ?? '', reason: f.reason ?? '', decided_by: me, now: c.now() })
      } catch (e) {
        return await view(422, { error: (e as Error).message }), true
      }
      redirect(res, `/ai/${r.id}?done=decided`)
      return true
    }
  }
  throw new HttpError(404, 'There is no such page.')
}

const riskSubject = (day: string) => `Risk on ${day}`
