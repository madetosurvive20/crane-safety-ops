import type { VerticalConfig } from '../config/schema.ts'
import { findTerms } from '../config/textchecks.ts'

/** The vertical's prompt context as text blocks, one per placeholder. */
export function promptBlocks(vertical: VerticalConfig) {
  const p = vertical.prompt_context
  return {
    tone_profile: [p.tone_profile.summary, ...p.tone_profile.do.map((d) => `- Do: ${d}`), ...p.tone_profile.avoid.map((d) => `- Avoid: ${d}`)].join('\n'),
    reading_level: `about US grade ${p.reading_level_target.grade}`,
    approved_glossary: p.approved_glossary.length
      ? p.approved_glossary.map((g) => `- ${g.term}: ${g.definition}`).join('\n')
      : '(no glossary configured)',
    forbidden_terms: p.forbidden_terms.length
      ? p.forbidden_terms
          .map((f) => `- "${f.term}" (${f.reason})${f.use_instead ? `; say "${f.use_instead}" instead` : ''}`)
          .join('\n')
      : '(none configured)',
    example_scenarios: p.example_scenarios
      .map((e) => `- ${e.title}. Situation: ${e.situation} Handling: ${e.expected_handling}`)
      .join('\n'),
  }
}

/** The context every prompt for a vertical starts from. Kept for callers that need it on its own. */
export function buildPromptPreamble(vertical: VerticalConfig): string {
  const { identity } = vertical
  const b = promptBlocks(vertical)
  return [
    `Industry: ${identity.industry_name}. Regulatory framework: ${identity.regulatory_framework}. Primary regulator: ${identity.primary_regulator}.`,
    '',
    vertical.prompt_context.industry_context_summary,
    '',
    `Tone: ${b.tone_profile}`,
    '',
    `Write at ${b.reading_level} reading level.`,
    '',
    'Use these terms with these meanings:',
    b.approved_glossary,
    '',
    'Never use these terms:',
    b.forbidden_terms,
    '',
    'Examples of how to handle typical situations:',
    b.example_scenarios,
  ].join('\n')
}

/** Forbidden terms that appear in a piece of text, matched as whole words, case-insensitively. */
export function findForbiddenTerms(vertical: VerticalConfig, textContent: string): string[] {
  return findTerms(vertical.prompt_context.forbidden_terms.map((f) => f.term), textContent)
}
