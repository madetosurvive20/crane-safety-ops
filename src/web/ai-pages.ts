import { AI_TASK_TITLES } from '../ai/advisor.ts'
import type { ActionDraft, Answer, ChartReading, RecordLine, RiskExplanation, Suggestion, SuggestionsKept } from '../ai/tasks.ts'
import type { AiRecord } from '../db/ai.ts'
import { AI_OUTCOME_TITLES } from '../db/ai.ts'
import { RISK_FACTORS, type RiskBoard, type RiskItem } from '../equipment/risk.ts'
import { printTime } from '../export/dates.ts'
import { type Frame, day, esc, layout } from './pages.ts'

/**
 * The AI screens. Every answer is shown with what it is: advice, from a named
 * advisor, checked by the rules, and on record. Nothing on these pages changes
 * a crane, a person or a lift; each suggestion links to the screen where a
 * person makes the change, and the rules check it again there.
 */

type Values = Record<string, string>
interface Notice {
  error?: string
  done?: string
  values?: Values
}
const csrf = (f: Frame) => `<input type="hidden" name="csrf" value="${esc(f.csrf)}">`
const alerts = (o: Notice) =>
  `${o.error ? `<p class="alert stop" role="alert">${esc(o.error)}</p>` : ''}${o.done ? `<p class="alert ok" role="status">${esc(o.done)}</p>` : ''}`

const BAND_CLASS = { low: 'ok', elevated: 'todo', high: 'stop' } as const
const OUTCOME_CLASS = { shown: 'ok', withheld: 'stop', failed: 'note' } as const
const ADVICE = 'Advice, not a decision. The board and the people named on the records decide whether a crane, a person or a lift may work.'

function riskTable(rb: RiskBoard): string {
  const max = Math.max(rb.bands.high, ...rb.cranes.map((c) => c.score))
  return rb.cranes
    .map((c) => {
      const width = Math.max(2, Math.round((c.score / max) * 100))
      const items = c.items.length
        ? `<details><summary>${c.items.length} item${c.items.length === 1 ? '' : 's'}</summary><table class="risk-items"><tbody>${c.items
            .map((i) => `<tr><td class="pts">+${i.points}</td><td><strong>${esc(RISK_FACTORS[i.factor].title)}</strong><br><a href="${esc(i.href)}">${esc(i.text)}</a></td></tr>`)
            .join('')}</tbody></table></details>`
        : '<p class="muted">Nothing open adds to the score.</p>'
      return `<article class="risk ${BAND_CLASS[c.band]}">
  <header><h3><a href="/cranes/${encodeURIComponent(c.number)}">${esc(c.number)}</a> <span class="muted">${esc(c.type_title)}</span></h3><span class="score">${c.score}</span></header>
  <div class="meter" aria-hidden="true"><span class="w${Math.min(100, Math.round(width / 5) * 5)}"></span></div>
  <p class="band">${esc(c.band === 'high' ? 'High' : c.band === 'elevated' ? 'Elevated' : 'Low')}${c.assigned ? ' · assigned today' : ''}${c.usable ? '' : ' · not to be used'}</p>
  ${items}
</article>`
    })
    .join('')
}

export function aiHubPage(
  f: Frame,
  o: Notice & { advisor: string; risk: RiskBoard; top: RiskItem[]; latest: AiRecord<RiskExplanation> | null; recent: AiRecord[]; cranes: string[] },
): string {
  const tz = f.time_zone ?? 'UTC'
  const rb = o.risk
  const explained = o.latest?.outcome === 'shown' && o.latest.output ? explanation(o.latest.output, keyHrefs(o.latest), keyTitles(o.latest)) : ''
  return layout(
    f,
    `<div class="title-row"><h1><span class="ai-mark">AI</span> Advisor</h1><span class="muted">${esc(day(rb.day))}</span></div>
${alerts(o)}
<p class="ai-who">Answers from <strong>${esc(o.advisor)}</strong>. ${esc(ADVICE)} Every question and answer is kept on record.</p>

<section class="card">
  <div class="title-row"><h2>Risk ranking</h2><span class="muted">Total ${rb.total}</span></div>
  <p class="muted">Counted by the published formula below, not by the AI. It ranks where to look first. A low score does not mean a crane is fit to use.</p>
  <div class="risks">${riskTable(rb)}</div>
  <form method="post" action="/ai/explain" class="actions">${csrf(f)}<button class="primary"${o.top.length ? '' : ' disabled'}>Explain the top three</button></form>
  ${explained ? `<div class="ai-card"><h3>The top three, explained${o.latest ? ` <a class="muted" href="/ai/${esc(o.latest.id)}">record</a>` : ''}</h3>${explained}</div>` : ''}
</section>

<div class="ai-grid">
<section class="card">
  <h2>Ask the records</h2>
  <form method="post" action="/ai/ask" class="stack">${csrf(f)}
    <label>Question<textarea name="question" rows="3" required maxlength="500" placeholder="e.g. Which corrective actions are overdue, and who owns them?">${esc(o.values?.question ?? '')}</textarea></label>
    <button class="primary">Ask</button>
  </form>
  <p class="muted">Answers come only from today's records, each with the records it relies on.</p>
</section>
<section class="card">
  <h2>Suggestions</h2>
  <p>Inspection routes, who could fill a role, when to book inspections and renewals, and where out-of-service hours go.</p>
  <form method="post" action="/ai/suggest" class="actions">${csrf(f)}<button class="primary">Suggest improvements</button></form>
  <p class="muted">Every suggestion is checked against every safety rule; one that breaks a rule is dropped, not shown.</p>
</section>
<section class="card">
  <h2>Read a load chart</h2>
  <p>Photograph the manufacturer's chart; the AI reads the rows into the chart form for you to check.</p>
  <div class="actions"><a class="button" href="/ai/chart">Read a chart from a photo</a></div>
</section>
</div>

<section class="card">
  <h2>On record</h2>
  ${
    o.recent.length
      ? `<ul class="list">${o.recent
          .map(
            (r) =>
              `<li><a href="/ai/${esc(r.id)}"><strong>${esc(AI_TASK_TITLES[r.task])}</strong>: ${esc(r.subject)}</a> <span class="badge ${OUTCOME_CLASS[r.outcome]}">${esc(AI_OUTCOME_TITLES[r.outcome])}</span><br><span class="muted">${esc(printTime(r.requested_at, tz))} · ${esc(r.requested_by)}${r.decisions.length ? ` · ${r.decisions.length} decided` : ''}</span></li>`,
          )
          .join('')}</ul>`
      : '<p class="muted">Nothing asked yet.</p>'
  }
</section>

<section class="card">
  <h2>How the score is counted</h2>
  <table class="formula"><thead><tr><th>Factor</th><th>Points</th><th>For</th></tr></thead><tbody>${Object.entries(RISK_FACTORS)
    .map(([id, fct]) => `<tr><td>${esc(fct.title)}</td><td class="pts">${rb.weights[id as keyof typeof RISK_FACTORS]}</td><td class="muted">${esc(fct.per)}</td></tr>`)
    .join('')}</tbody></table>
  <p class="muted">Elevated from ${rb.bands.elevated} points; high from ${rb.bands.high}. (${esc(rb.authority)})</p>
</section>`,
  )
}

const keyHrefs = (r: AiRecord): Map<string, string> => {
  const facts = r.input.facts as { cranes?: { items: { key: string; href: string }[] }[]; records?: RecordLine[] }
  return new Map([...(facts.cranes ?? []).flatMap((c) => c.items.map((i) => [i.key, i.href] as const)), ...(facts.records ?? []).map((l) => [l.key, l.href] as const)])
}
/** A risk item's key, in words: "MC-310 · Open hazard". */
const keyTitles = (r: AiRecord): Map<string, string> => {
  const facts = r.input.facts as { cranes?: { crane: string; items: { key: string; factor: string }[] }[] }
  return new Map((facts.cranes ?? []).flatMap((c) => c.items.map((i) => [i.key, `${c.crane} · ${RISK_FACTORS[i.factor as keyof typeof RISK_FACTORS]?.title ?? i.factor}`] as const)))
}

function explanation(o: RiskExplanation, hrefs: Map<string, string>, titles: Map<string, string>): string {
  return `<p>${esc(o.summary)}</p><ol class="explained">${o.items
    .map((i) => {
      const href = hrefs.get(i.key)
      const keyTitle = (k: string) => titles.get(k) ?? k
      return `<li><p><strong>${href ? `<a href="${esc(href)}">${esc(keyTitle(i.key))}</a>` : esc(keyTitle(i.key))}</strong> <span class="muted key">${esc(i.key)}</span></p><p>${esc(i.why)}</p><p><strong>Next step:</strong> ${esc(i.next_step)}</p></li>`
    })
    .join('')}</ol>`
}

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1)

function describe(s: Suggestion): { title: string; body: string; href: string; go: string } {
  switch (s.kind) {
    case 'inspection_route':
      return { title: `Inspection route for ${s.inspector}`, body: s.cranes.join(' → '), href: `/cranes/${encodeURIComponent(s.cranes[0]!)}`, go: 'Open the first crane' }
    case 'reassign':
      return { title: `${s.worker_number} as ${s.role.replaceAll('_', ' ')} on ${s.crane}`, body: s.replaces_worker_number ? `In place of ${s.replaces_worker_number}.` : '', href: `/assign`, go: 'Open assignments' }
    case 'schedule_inspection':
      return { title: `${cap(s.inspection.replaceAll('_', ' '))} inspection of ${s.crane} on ${day(s.date)}`, body: `By ${s.inspector}.`, href: `/cranes/${encodeURIComponent(s.crane)}`, go: 'Open the crane' }
    case 'schedule_renewal':
      return { title: `Renew ${s.worker_number}'s ${s.program.replaceAll('_', ' ')} certification by ${day(s.date)}`, body: '', href: `/people/${encodeURIComponent(s.worker_number)}`, go: 'Open the person' }
    case 'note':
      return { title: 'Worth knowing', body: s.text, href: '', go: '' }
  }
}

function decisionForm(f: Frame, r: AiRecord, item: number, label = 'this'): string {
  const d = r.decisions.find((x) => x.item === item)
  if (d) {
    return `<p class="decided ${d.decision === 'accepted' ? 'ok-text' : 'muted'}"><strong>${d.decision === 'accepted' ? 'Accepted' : 'Dismissed'}</strong> by ${esc(d.decided_by)}, ${esc(printTime(d.decided_at, f.time_zone ?? 'UTC'))}: ${esc(d.reason)}</p>`
  }
  return `<form method="post" action="/ai/${esc(r.id)}/decide" class="decide">${csrf(f)}<input type="hidden" name="item" value="${item}">
  <label>Why<input name="reason" required maxlength="500" placeholder="Your reason for accepting or dismissing ${esc(label)}"></label>
  <div class="actions"><button class="primary" name="decision" value="accepted">Accept</button><button name="decision" value="dismissed">Dismiss</button></div></form>`
}

export function aiRecordPage(f: Frame, o: Notice & { record: AiRecord; advisorNow: string }): string {
  const r = o.record
  const tz = f.time_zone ?? 'UTC'
  let body = ''
  if (r.outcome === 'failed') body = `<section class="card"><h2>No answer</h2><p>${esc(r.problems.join(' '))}</p><p class="muted">Nothing was shown. The request stays on record.</p></section>`
  else if (r.outcome === 'withheld') {
    body = `<section class="card refused"><h2>Withheld by the rules</h2><ul>${r.problems.map((x) => `<li>${esc(x.charAt(0).toUpperCase() + x.slice(1))}.</li>`).join('')}</ul>
  <p class="muted">The answer was not shown as advice. What the AI said is kept below, for the record.</p>
  <details><summary>What it said</summary><pre class="json">${esc(JSON.stringify(r.output, null, 2))}</pre></details></section>`
  } else if (r.task === 'risk_explanation') {
    body = `<section class="card ai-card">${explanation(r.output as RiskExplanation, keyHrefs(r), keyTitles(r))}${decisionForm(f, r, 0, 'the explanation')}</section>`
  } else if (r.task === 'suggestions') {
    const out = r.output as SuggestionsKept
    body = `${
      out.suggestions.length
        ? out.suggestions
            .map((s, i) => {
              const d = describe(s)
              return `<section class="card ai-card suggestion"><p class="kind">${esc(s.kind.replaceAll('_', ' '))}</p><h2>${esc(d.title)}</h2>${d.body ? `<p>${esc(d.body)}</p>` : ''}<p class="muted">${esc(s.why)}</p>
  ${d.href ? `<div class="actions"><a href="${esc(d.href)}">${esc(d.go)}</a></div>` : ''}${decisionForm(f, r, i, 'this suggestion')}</section>`
            })
            .join('')
        : '<section class="card"><p>No suggestion passed the rules.</p></section>'
    }
  <section class="card"><h2>Dropped by the rules (${out.dropped.length})</h2>${
    out.dropped.length
      ? `<ul class="list">${out.dropped.map((x) => `<li><strong>${esc(describe(x.suggestion).title)}</strong><br><span class="bad-text">${esc(x.reasons.join('; '))}</span></li>`).join('')}</ul>`
      : '<p class="muted">None.</p>'
  }<p class="muted">A suggestion that breaks a safety rule is never offered. It is kept here, with why, for the record.</p></section>`
  } else if (r.task === 'answer') {
    const a = r.output as Answer
    const hrefs = keyHrefs(r)
    const lines = new Map(((r.input.facts as { records: RecordLine[] }).records ?? []).map((l) => [l.key, l]))
    body = `<section class="card"><p class="question">${esc(r.subject)}</p></section>
<section class="card ai-card"><p class="answer">${esc(a.answer)}</p>
  ${a.cites.length ? `<h3>From these records</h3><ul class="list">${a.cites.map((k) => `<li><a href="${esc(hrefs.get(k) ?? '#')}">${esc(lines.get(k)?.text ?? k)}</a> <span class="muted mono">${esc(k)}</span></li>`).join('')}</ul>` : ''}
  ${a.records_do_not_say ? '<p class="warn-text">The records do not answer this.</p>' : ''}
  ${decisionForm(f, r, 0, 'the answer')}</section>
<section class="card"><form method="post" action="/ai/ask" class="stack">${csrf(f)}<label>Ask another<textarea name="question" rows="2" required maxlength="500"></textarea></label><button class="primary">Ask</button></form></section>`
  } else if (r.task === 'chart_reading') {
    const c = r.output as ChartReading
    body = `<section class="card ai-card"><h2>${esc(c.configuration)}</h2>
  ${c.notes ? `<p class="muted">${esc(c.notes)}</p>` : ''}
  ${c.row_problems?.length ? `<p class="warn-text">${esc(c.row_problems.join('; '))}</p>` : ''}
  ${c.unreadable.length ? `<p class="warn-text">Could not be read: ${esc(c.unreadable.join('; '))}</p>` : ''}
  <table class="grid"><thead><tr><th>Boom ft</th><th>Radius ft</th><th>Capacity lb</th></tr></thead><tbody>${c.rows.map((x) => `<tr><td>${x.boom_ft}</td><td>${x.radius_ft}</td><td>${x.capacity_lb.toLocaleString('en-US')}</td></tr>`).join('')}</tbody></table>
  <div class="actions"><a class="button primary" href="/charts/new?ai=${esc(r.id)}">Check these rows and enter the chart</a></div>
  <p class="muted">Nothing is entered until a person checks each row against the manufacturer's chart and enters it; a second, designated person checks it again before it can be used.</p></section>`
  } else if (r.task === 'draft') {
    const d = r.output as ActionDraft
    body = `<section class="card ai-card"><p><strong>Finding:</strong> ${esc(d.finding)}</p><p><strong>To be done:</strong> ${esc(d.action)}</p></section>`
  }
  const facts = JSON.stringify(r.input.facts, null, 2)
  return layout(
    f,
    `<div class="title-row"><h1><span class="ai-mark">AI</span> ${esc(AI_TASK_TITLES[r.task])}</h1><span class="badge ${OUTCOME_CLASS[r.outcome]}">${esc(AI_OUTCOME_TITLES[r.outcome])}</span></div>
${alerts(o)}
<p class="ai-who">${esc(r.subject)} · asked by ${esc(r.requested_by)}, ${esc(printTime(r.requested_at, tz))} · ${esc(r.input.advisor)}${r.model && r.model !== 'demo' ? ` (${esc(r.model)})` : ''}. ${esc(ADVICE)}</p>
${body}
<section class="card"><h2>What it was shown</h2>
  <p class="muted">${esc(r.input.instruction)}</p>
  ${r.input.images.map((im, i) => `<p><img class="shown" src="/ai/${esc(r.id)}/image/${i + 1}" alt="Image ${i + 1} the AI was shown"></p>`).join('')}
  <details><summary>The records (${facts.length.toLocaleString('en-US')} characters)</summary><pre class="json">${esc(facts)}</pre></details>
  <p class="muted mono">SHA-256 ${esc(r.input_sha256)}</p>
</section>
<p><a href="/ai">Back to the advisor</a></p>`,
  )
}

export function aiChartPage(f: Frame, o: Notice & { cranes: string[] }): string {
  return layout(
    f,
    `<h1><span class="ai-mark">AI</span> Read a load chart</h1>
${alerts(o)}
<section class="card"><form method="post" action="/ai/chart" enctype="multipart/form-data" class="stack">${csrf(f)}
  <label>Crane<select name="equipment_number" required><option value="">Choose a crane</option>${o.cranes.map((n) => `<option${o.values?.equipment_number === n ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
  <label>Photo of the manufacturer's chart<input type="file" name="photo" accept="image/jpeg,image/png,image/webp" capture="environment" required></label>
  <p class="muted">One page, flat, in good light, the whole table in the frame. The photo is kept with the AI record.</p>
  <button class="primary">Read the chart</button>
</form></section>
<p class="muted">The AI copies only what it can read and lists what it could not. Nothing is interpolated or guessed. The rows go into the chart form for you to check; the chart is checked again by a second, designated person before it can be used.</p>`,
  )
}

export const aiOffPage = (f: Frame, why: string) =>
  layout(f, `<h1><span class="ai-mark">AI</span> Advisor</h1><section class="card"><p>${esc(why)}</p><p class="muted">Everything else works without it: the board, the rules and the records do not depend on the AI.</p></section>`)
