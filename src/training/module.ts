import { z } from 'zod'

const text = z.string().trim().min(1)

/** Module → Sections → Content Blocks → Knowledge Checks, as the module template asks for it. */
export const TrainingModuleDraft = z.strictObject({
  title: text,
  summary: text,
  sections: z
    .array(
      z.strictObject({
        section_order: z.number().int().min(1),
        learning_objective: text,
        content_blocks: z
          .array(
            z.strictObject({
              block_order: z.number().int().min(1),
              block_type: z.enum(['text', 'image', 'video', 'checklist', 'scenario']),
              body: text,
            }),
          )
          .min(1),
        knowledge_checks: z
          .array(
            z.strictObject({
              question_prompt: text,
              answer_options: z.array(text).min(2),
              correct_answer_index: z.number().int().min(0),
              explanation: text,
              linked_rule_citation: text,
            }),
          )
          .min(1),
      }),
    )
    .min(1),
})
export type TrainingModuleDraft = z.infer<typeof TrainingModuleDraft>

/**
 * Reads a generated module and says whether it is complete: every level of
 * the hierarchy present, orders unique and counting from 1, each knowledge
 * check with distinct options and a correct answer that is one of them.
 */
export function parseTrainingModule(body: string): { module?: TrainingModuleDraft; problems: string[] } {
  let raw: unknown
  try {
    raw = JSON.parse(body.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''))
  } catch {
    return { problems: ['the draft is not JSON'] }
  }
  const parsed = TrainingModuleDraft.safeParse(raw)
  if (!parsed.success) return { problems: parsed.error.issues.map((i) => `${i.path.join('.') || '(module)'}: ${i.message}`) }
  const problems: string[] = []
  const inOrder = (orders: number[], what: string) => {
    if (orders.some((o, i) => o !== i + 1)) problems.push(`${what} are not numbered 1, 2, 3 in order`)
  }
  inOrder(parsed.data.sections.map((s) => s.section_order), 'sections')
  parsed.data.sections.forEach((s) => {
    inOrder(s.content_blocks.map((b) => b.block_order), `content blocks of section ${s.section_order}`)
    s.knowledge_checks.forEach((k, i) => {
      const at = `section ${s.section_order}, knowledge check ${i + 1}`
      if (k.correct_answer_index >= k.answer_options.length) problems.push(`${at}: the correct answer is not one of the options`)
      if (new Set(k.answer_options).size !== k.answer_options.length) problems.push(`${at}: two options are the same`)
    })
  })
  return problems.length ? { problems } : { module: parsed.data, problems: [] }
}
