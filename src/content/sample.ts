import type { PromptScope } from '../prompt/render.ts'
import type { TrainingModuleDraft } from '../training/module.ts'
import type { Generator } from './pipeline.ts'

/**
 * A stand-in for the model that needs no network or key. It writes a draft
 * out of the source document it was given and the active vertical's own
 * configuration (its terms, glossary, scenarios, task examples and one
 * in-framework citation). For the training module template it writes the
 * full hierarchy: sections, content blocks and knowledge checks.
 *
 * It exists so the build can generate content for every configured vertical
 * on every run. It proves the configuration and templates cannot put a
 * forbidden term, an out-of-framework citation or another industry's words
 * into content; it says nothing about what a real model writes, which the
 * live run covers.
 */
export function createSampleGenerator(scope: PromptScope): Generator {
  const { vertical, terminology: t, tenant } = scope
  const p = vertical.prompt_context
  const source = vertical.identity.regulatory_sources[0]!
  return async (request) => {
    const match = /<source_sop reference="([^"]*)" title="([^"]*)">\n([\s\S]*?)\n<\/source_sop>/.exec(request.user)
    const sop = { reference: match?.[1] ?? '', title: match?.[2] ?? '', text: match?.[3] ?? '' }
    if (request.template_id === 'training_module_draft') return JSON.stringify(moduleFrom(scope, sop), null, 1)
    return [
      `Draft (${request.template_id}) for ${tenant.display_name}.`,
      `For every ${t.term('worker')} at the ${t.term('worksite')}, briefed by the ${t.term('supervisor')} at the ${t.term('shift_briefing')}.`,
      p.industry_context_summary,
      `From the source document: ${sop.text.slice(0, 400)}`,
      ...p.approved_glossary.map((g) => `${g.term}: ${g.definition}`),
      ...p.example_scenarios.map((e) => `${e.title}. ${e.situation} ${e.expected_handling}`),
      ...(p.task_examples[request.template_id] ?? []),
      `Governing regulation: ${source.authority} Part ${source.parts[0]!.from} (${source.title}).`,
    ].join('\n')
  }
}

const sentences = (text: string) => text.split(/(?<=[.!?])\s+(?=[A-Z])/).map((s) => s.trim()).filter(Boolean)

/** One section per numbered heading of the source document; the whole document as one section if it has none. */
function moduleFrom(scope: PromptScope, sop: { reference: string; title: string; text: string }): TrainingModuleDraft {
  const { terminology: t, vertical } = scope
  const parts: { heading: string; body: string }[] = []
  for (const line of sop.text.split('\n')) {
    const heading = /^\s*(?:#+\s*)?\d+\.\s+(\S.*)$/.exec(line)
    if (heading && sentences(heading[1]!).length === 1 && heading[1]!.length < 80) parts.push({ heading: heading[1]!.trim(), body: '' })
    else if (parts.length && line.trim()) parts[parts.length - 1]!.body += `${line.trim()} `
  }
  const usable = parts.filter((s) => s.body.trim())
  const sections = usable.length ? usable : [{ heading: sop.title, body: sop.text }]
  const leads = sections.map((s) => sentences(s.body)[0]!)
  const fillers = ['The source document leaves this to each person to decide.', 'The source document does not require anything here.', 'The source document says this applies only after an injury.']
  const scenario = vertical.prompt_context.example_scenarios[0]!

  return {
    title: sop.title,
    summary: `What ${sop.reference} asks of every ${t.term('worker')}, section by section, for review with the ${t.term('supervisor')} at the ${t.term('shift_briefing')}.`,
    sections: sections.map((s, i) => {
      const facts = sentences(s.body)
      const wrong = [...leads.filter((_, j) => j !== i), ...fillers].slice(0, 3)
      const correctAt = i % (wrong.length + 1)
      const options = [...wrong.slice(0, correctAt), facts[0]!, ...wrong.slice(correctAt)]
      const citation = /\b\d{1,2} CFR \d+(?:\.\d+)?(?:\([a-z0-9]+\))*/.exec(s.body)?.[0]
      return {
        section_order: i + 1,
        learning_objective: `State what ${sop.reference} requires under "${s.heading}" and what a ${t.term('worker')} does about it.`,
        content_blocks: [
          { block_order: 1, block_type: 'text' as const, body: s.body.trim() },
          { block_order: 2, block_type: 'checklist' as const, body: facts.map((f) => `[ ] ${f}`).join('\n') },
          ...(i === 0 ? [{ block_order: 3, block_type: 'scenario' as const, body: `${scenario.title}. ${scenario.situation} ${scenario.expected_handling}` }] : []),
        ],
        knowledge_checks: [
          {
            question_prompt: `Which of these does ${sop.reference} state under "${s.heading}"?`,
            answer_options: options,
            correct_answer_index: correctAt,
            explanation: `${sop.reference}, "${s.heading}": ${facts[0]}`,
            linked_rule_citation: citation ?? `${sop.reference}, section ${i + 1}`,
          },
        ],
      }
    }),
  }
}
