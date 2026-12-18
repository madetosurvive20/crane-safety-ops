import type { CertificationFile } from '../compliance/records.ts'
import type { Standing } from './standing.ts'

/**
 * Which decisions follow from where a person stands in a class, and what
 * each is called. A decision is the company's: it is recorded by a person
 * designated to sign for it, never by the person it is about, and an adverse
 * decision, or a reinstatement, says why.
 */

export type DecisionKind = CertificationFile['decisions'][number]['decision']

export const DECISION_TITLES: Readonly<Record<DecisionKind, string>> = {
  certified: 'Certify',
  recertified: 'Recertify',
  denied: 'Deny',
  suspended: 'Suspend',
  reinstated: 'Reinstate',
  revoked: 'Revoke',
}

export const DECISION_PAST: Readonly<Record<DecisionKind, string>> = {
  certified: 'Certified',
  recertified: 'Recertified',
  denied: 'Denied',
  suspended: 'Suspended',
  reinstated: 'Reinstated',
  revoked: 'Revoked',
}

export const DECISION_HELP: Readonly<Record<DecisionKind, string>> = {
  certified: 'The file meets every requirement; the person may do this work until the date given, within the conditions given.',
  recertified: 'A further certification on a file that meets every requirement again; it replaces the one before.',
  denied: 'The person is not certified. Say why, and when they may be considered again if there is a wait.',
  suspended: 'The certification stops until it is reinstated or revoked. Say why.',
  reinstated: 'A suspended certification runs again, to the date it had. Say what was done.',
  revoked: 'The certification ends. Say why.',
}

/** Decisions that must say why. */
export const NEEDS_BASIS: ReadonlySet<DecisionKind> = new Set(['denied', 'suspended', 'reinstated', 'revoked'])
/** Decisions held to the program's requirements. */
export const CERTIFIES: ReadonlySet<DecisionKind> = new Set(['certified', 'recertified'])

/** The decisions that can follow where the person stands in the class (null: no decision yet). */
export function openDecisions(standing: Standing | null): DecisionKind[] {
  switch (standing) {
    case null:
    case 'denied':
      return ['certified', 'denied']
    case 'current':
      return ['recertified', 'suspended', 'revoked']
    case 'expired':
      return ['recertified', 'denied', 'revoked']
    case 'suspended':
      return ['reinstated', 'revoked']
    case 'revoked':
      return ['certified', 'denied']
  }
}

/** Why `kind` cannot follow `standing`, or null where it can. Certifying again is never refused for where the person stands. */
export function notOpen(kind: DecisionKind, standing: Standing | null): string | null {
  if (CERTIFIES.has(kind) || kind === 'denied') return null
  if (openDecisions(standing).includes(kind)) return null
  const now = standing === null ? 'there is no certification in this class' : `the certification is ${standing}`
  return kind === 'reinstated' ? `only a suspended certification is reinstated, and ${now}` : `${kind === 'suspended' ? 'a suspension' : 'a revocation'} is of a certification on record, and ${now}`
}
