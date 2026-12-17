import type { ZodError } from 'zod'

export interface ConfigIssue {
  /** File or other source the problem is in. */
  source: string
  /** Dotted path to the field, or "(file)" for a problem with the file itself. */
  path: string
  message: string
}

/**
 * Thrown when any configuration is malformed. Carries every problem found,
 * not only the first, so one startup attempt shows all of them.
 */
export class ConfigError extends Error {
  readonly issues: ConfigIssue[]

  constructor(issues: ConfigIssue[]) {
    super(ConfigError.format(issues))
    this.name = 'ConfigError'
    this.issues = issues
  }

  static format(issues: ConfigIssue[]): string {
    const lines = issues.map((i) => `  ✗ ${i.source} → ${i.path}: ${i.message}`)
    return `Configuration is invalid (${issues.length} problem${issues.length === 1 ? '' : 's'}). Startup stopped.\n${lines.join('\n')}`
  }
}

export function issuesFromZod(error: ZodError, source: string): ConfigIssue[] {
  return error.issues.map((i) => ({
    source,
    path: i.path.length ? i.path.join('.') : '(root)',
    message: i.message,
  }))
}
