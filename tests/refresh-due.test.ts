import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { CertificationFile } from '../src/compliance/records.ts'
import { refreshesDue, spanWords } from '../src/certification/requirements.ts'
import { boot } from './support.ts'

/**
 * How often the check a certification rests on is done again: the `refresh`
 * on a requirement in verticals/construction.json. Made-up evidence on a
 * made-up file; only the fields the rule reads are filled in.
 */

const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const program = (id: string) => p.vertical.certification_programs.find((x) => x.id === id)!
const ev = (kind: string, event_date: string, more: Record<string, unknown> = {}) => ({ kind, event_date, program: null, result: 'pass', details: {}, recorded_at: `${event_date}T12:00:00Z`, ...more })
const file = (...evidence: ReturnType<typeof ev>[]) => ({ evidence }) as unknown as CertificationFile

describe('checks due again', () => {
  it('dates the next evaluation from the newest passing one, on the same type of crane', () => {
    const f = file(
      ev('operator_evaluation', '2024-01-10', { details: { type: 'telescopic_swing_cab' } }),
      ev('operator_evaluation', '2025-06-01', { details: { type: 'telescopic_swing_cab' }, result: 'fail' }),
      ev('operator_evaluation', '2026-02-01', { details: { type: 'lattice_crawler' } }),
    )
    const [r] = refreshesDue(p.vertical, program('crane_operator'), f, 'telescopic_swing_cab', '2026-12-18')
    expect(r).toMatchObject({ last_on: '2024-01-10', due_on: '2027-01-09', days_left: 22, every_days: 1095, stops: true })
    expect(r!.authority).toMatch(/^Company procedure/)
  })

  it('says when none is on file', () => {
    const [r] = refreshesDue(p.vertical, program('crane_operator'), file(), 'telescopic_swing_cab', '2026-12-18')
    expect(r).toMatchObject({ last_on: null, due_on: null, days_left: null })
  })

  it('does not count a check dated after the day', () => {
    const f = file(ev('operator_evaluation', '2023-12-01', { details: { type: 'telescopic_swing_cab' } }), ev('operator_evaluation', '2026-12-20', { details: { type: 'telescopic_swing_cab' } }))
    const [r] = refreshesDue(p.vertical, program('crane_operator'), f, 'telescopic_swing_cab', '2026-12-18')
    expect(r).toMatchObject({ last_on: '2023-12-01', due_on: '2026-11-30', days_left: -18 })
  })

  it('stops the forklift operator past three years: the interval is the rule\'s, not the company\'s', () => {
    const pit = program('powered_industrial_truck')
    const due = refreshesDue(p.vertical, pit, file(), null, '2026-12-18').filter((r) => r.every_days)
    expect(due).toHaveLength(1)
    expect(due[0]).toMatchObject({ every_days: 1095, stops: true })
    expect(due[0]!.authority).toContain('29 CFR 1910.178(l)(4)(iii)')
  })

  it('stops work past every interval the company runs: none is a warning only', () => {
    const intervals = p.vertical.certification_programs.flatMap((x) => x.requirements.filter((r) => r.refresh).map((r) => [x.id, r.label, r.refresh!.every_days, r.refresh!.stops]))
    expect(intervals.map(([id]) => id)).toEqual(['powered_industrial_truck', 'crane_operator', 'qualified_rigger', 'ad_director', 'signal_person', 'fall_protection'])
    expect(intervals.filter(([, , , stops]) => !stops)).toEqual([])
  })

  it('words the interval', () => {
    expect([spanWords(1095), spanWords(365), spanWords(540), spanWords(30), spanWords(45)]).toEqual(['3 years', 'year', '18 months', 'month', '45 days'])
  })
})
