import type { VerticalConfig } from '../config/schema.ts'
import { citationInSources, describeSources, findCitations, findTerms } from '../config/textchecks.ts'
import type { PromptTemplate } from '../prompt/templates.ts'
import { parseTrainingModule } from '../training/module.ts'

export type ValidationIssue =
  | { check: 'forbidden_term'; term: string; reason: string; use_instead?: string }
  | { check: 'citation_outside_framework'; citation: string }
  | { check: 'incomplete_module'; problems: string[] }
  | { check: 'empty_output' }

export interface ValidationResult {
  passed: boolean
  issues: ValidationIssue[]
}

/**
 * The checks every piece of generated content must pass before it is saved:
 * no forbidden term of the active vertical, and every regulation it cites
 * inside that vertical's regulatory framework. Where the task asks for a
 * training module, the draft must also be a complete one: every section with
 * its learning objective, content blocks and knowledge checks, each check
 * with a right answer that is one of its options.
 *
 * Limit, stated plainly: the citation check confirms the cited part belongs
 * to the framework. It does not confirm that the section exists within the
 * part or that the content states the regulation correctly; that is what the
 * administrator's review is for.
 */
export function validateContent(vertical: VerticalConfig, body: string, expected: { structure?: PromptTemplate['structure'] } = {}): ValidationResult {
  const issues: ValidationIssue[] = []
  if (!body.trim()) issues.push({ check: 'empty_output' })

  const forbidden = vertical.prompt_context.forbidden_terms
  for (const term of findTerms(forbidden.map((f) => f.term), body)) {
    const entry = forbidden.find((f) => f.term === term)!
    issues.push({ check: 'forbidden_term', term, reason: entry.reason, ...(entry.use_instead ? { use_instead: entry.use_instead } : {}) })
  }

  const seen = new Set<string>()
  for (const c of findCitations(body)) {
    if (seen.has(c.raw) || citationInSources(c, vertical.identity.regulatory_sources)) continue
    seen.add(c.raw)
    issues.push({ check: 'citation_outside_framework', citation: c.raw })
  }
  if (expected.structure === 'training_module' && body.trim()) {
    const { problems } = parseTrainingModule(body)
    if (problems.length) issues.push({ check: 'incomplete_module', problems })
  }
  return { passed: issues.length === 0, issues }
}

/** The instruction sent with the single regeneration, naming exactly what failed. */
export function correctiveInstruction(vertical: VerticalConfig, issues: ValidationIssue[]): string {
  const lines = ['Your draft was checked before saving and did not pass. Rewrite the whole draft, in the same format, with these problems fixed:']
  for (const i of issues) {
    if (i.check === 'forbidden_term') {
      lines.push(`- It uses the term "${i.term}", which must never appear (${i.reason}).${i.use_instead ? ` Say "${i.use_instead}" instead.` : ' Remove it or reword.'}`)
    } else if (i.check === 'citation_outside_framework') {
      lines.push(`- It cites "${i.citation}", which is outside this industry's regulatory framework. Remove that citation, or replace it with the one the source document gives. Citations are allowed only from: ${describeSources(vertical.identity.regulatory_sources)}.`)
    } else if (i.check === 'incomplete_module') {
      const shown = i.problems.slice(0, 10)
      lines.push(`- It is not a complete module: ${shown.join('; ')}${i.problems.length > shown.length ? `; and ${i.problems.length - shown.length} more of the same kind` : ''}. Return the whole module as JSON in exactly the shape the task gives, and nothing before or after it.`)
    } else {
      lines.push('- It was empty. Write the draft.')
    }
  }
  lines.push('Change nothing else of substance, and do not mention this correction in the draft.')
  return lines.join('\n')
}
