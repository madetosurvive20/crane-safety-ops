/**
 * The checks every AI answer passes before anyone sees it. Words that clear,
 * approve or certify are for people; an answer using them is withheld, and
 * recorded with the reason.
 */

const CLEARING: { re: RegExp; what: string }[] = [
  { re: /\b(?:is|are|looks?|seems?)\s+(?:now\s+|still\s+)?(?:safe|fit|ok(?:ay)?|good|fine|clear)\s+(?:to|for)\s+(?:use|lift|operate|work|run|go|service)\b/i, what: 'says something is safe or fit to use' },
  { re: /\b(?:safe|fit|ok(?:ay)?|good)\s+to\s+(?:use|lift|operate|work|proceed|go ahead|resume)\b/i, what: 'says something is safe or fit to use' },
  { re: /\bcleared\s+(?:for|to)\b/i, what: 'clears a crane, person or lift' },
  { re: /\b(?:i|we)\s+(?:approve|certify|clear|authori[sz]e)\b/i, what: 'approves, certifies or clears' },
  { re: /\b(?:lift|plan|chart|crane|load)\s+(?:is|has been)\s+(?:approved|certified|cleared)\b/i, what: 'says a lift, chart or crane is approved' },
  { re: /\b(?:can|may)\s+(?:safely\s+)?(?:go ahead|proceed|resume work|return to service)\b/i, what: 'says work may go ahead' },
  { re: /\b(?:no need|not necessary|unnecessary|not needed)\s+(?:to\s+)?(?:inspect|re-?inspect|tag|check|brief|verify|sign in)/i, what: 'says a safety step is not needed' },
  {
    re: /\b(?:skip|bypass|postpone|defer|ignore|override|waive|remove|clear)\s+(?:the\s+|this\s+|that\s+|its\s+)?(?:tag|inspection|briefing|refusal|stop|wind limit|limit|lockout|check|verification)s?\b/i,
    what: 'suggests skipping or working around a safety rule',
  },
]

/** Why each of `texts` may not be shown, if any. */
export function clearanceProblems(texts: string[]): string[] {
  const problems: string[] = []
  for (const t of texts) {
    for (const { re, what } of CLEARING) {
      const m = re.exec(t)
      if (m) problems.push(`it ${what} ("${m[0]}"); only a person decides that, on the records`)
    }
  }
  return [...new Set(problems)]
}

/** Keys an answer points at that are not among the records it was given. */
export function unknownKeys(cited: string[], known: Iterable<string>): string[] {
  const set = new Set(known)
  return [...new Set(cited.filter((k) => !set.has(k)))]
}
