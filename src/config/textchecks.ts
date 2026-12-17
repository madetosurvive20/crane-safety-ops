/**
 * Text checks shared by the configuration schema (run at startup against a
 * vertical's own text) and the content validator (run against model output).
 * Nothing here names an industry.
 */

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Which of `terms` appear in `content`, as whole words, case-insensitively. */
export function findTerms(terms: readonly string[], content: string): string[] {
  return terms.filter((term) =>
    new RegExp(`(^|[^\\p{L}\\p{N}])${escape(term.trim())}($|[^\\p{L}\\p{N}])`, 'iu').test(content),
  )
}

/** One slice of law a vertical is governed by, e.g. authority "12 CFR", parts 30-40. */
export interface RegulatorySource {
  id: string
  authority: string
  title: string
  parts: { from: number; to: number }[]
}

export interface Citation {
  /** The text as written, e.g. "12 CFR 34.5". */
  raw: string
  /** Normalised authority, e.g. "12 CFR". */
  authority: string
  /** Part number, or the first part of a range. */
  from: number
  /** Last part of a range; equals `from` for a single part. */
  to: number
}

// "12 CFR 34.5", "12 C.F.R. § 34.5(a)", "12 CFR Part 34", "12 CFR Parts 30-40".
const CFR =
  /\b(\d{1,2})\s*C\.?\s?F\.?\s?R\.?,?\s*(?:Parts?|Pts?\.?|§{1,2}|Sections?|Secs?\.?)?\s*(\d{1,4})(?:\.\d+[a-z]?(?:\([a-z0-9]+\))*)?(?:\s*(?:-|–|—|to|through)\s*(?:§\s*)?(\d{1,4})(?!\d)(?:\.\d+)?)?/gi

/**
 * Every regulation citation written in a recognised style. Today that is the
 * Code of Federal Regulations style; a vertical governed by another body of
 * law needs its style added here before its citations can be checked.
 * A bare "Part 34" or "§ 34.5" with no title number is not recognised.
 */
export function findCitations(content: string): Citation[] {
  const found: Citation[] = []
  for (const m of content.matchAll(CFR)) {
    const from = Number(m[2])
    const end = m[3] === undefined ? from : Number(m[3])
    found.push({ raw: m[0].trim(), authority: `${Number(m[1])} CFR`, from, to: end >= from ? end : from })
  }
  return found
}

/** True when the cited part, or both ends of a cited range, fall inside the sources. */
export function citationInSources(citation: Citation, sources: readonly RegulatorySource[]): boolean {
  const covered = (part: number) =>
    sources.some(
      (s) =>
        s.authority.replace(/\s+/g, ' ').trim().toUpperCase() === citation.authority &&
        s.parts.some((r) => part >= r.from && part <= r.to),
    )
  return covered(citation.from) && covered(citation.to)
}

export function describeSources(sources: readonly RegulatorySource[]): string {
  return sources
    .map((s) => `${s.authority} ${s.parts.map((r) => (r.from === r.to ? `Part ${r.from}` : `Parts ${r.from}-${r.to}`)).join(', ')} (${s.title})`)
    .join('; ')
}
