import { z } from 'zod'
import type { EquipmentRecords } from '../../config/schema.ts'
import { FAULT_STEP_TITLES, devicesFor, devicesOnCrane, faultState, fitmentOn, mobileOfFile, setUpAtSites, setupChecksFor, withMobileRecords } from '../../equipment/mobile.ts'
import { type ActionItem, SOURCE_TITLES, STATUS_TITLES, UPDATE_TITLES, actionState } from '../../equipment/actions.ts'
import { WIND_SOURCE_TITLES, fieldOfFile, peakOf, windLimitOn, withFieldRecords } from '../../equipment/field.ts'
import { type LiftInputs, type LiftWorking, POWER_LINE_TITLES, SUPPORT_TITLES, ft, lb, pct } from '../../equipment/lifts.ts'
import { SIGNED_HOW_TITLES, TOPIC_ANSWER_TITLES } from '../../equipment/briefings.ts'
import { DISPOSITION, type Deficiency, equipmentStanding, itemLabel, kindOf, typeOf, workOf } from '../../equipment/records.ts'
import { dateIn, printDay as day, printTime } from '../../export/dates.ts'
import { Sheet } from '../../export/sheet.ts'
import { type AdapterInput, type AdapterOutput, type ComplianceAdapter, ExportError } from '../adapter.ts'
import type { EquipmentFile } from '../records.ts'

/**
 * The file on one piece of equipment, for any line of work whose vertical file
 * has `equipment_records`: where it stands on the day of printing (whether it
 * may be used and, if not, why), the deficiencies open on it, the assembly work
 * done on it with who directed it and who was on the crew, for a mobile crane
 * each set-up at a site with each check answered, the safety devices and
 * operational aids found not working with each step to their repair, every tag
 * put on it and its removal, its wind limits and the readings at or near them,
 * the corrective actions raised on it with each step to their close, the lifts
 * planned on it with their working and approval, the briefings held at it with
 * who signed in and who was refused, the load charts entered for it with the
 * second person's check, and every inspection with each item and its result. Each photo kept with a record is
 * named under it with its SHA-256 fingerprint: the photo itself is a file of
 * its own (the records export gives it), and the fingerprint shows a copy is
 * the one kept.
 *
 * Where it stands is worked out by equipment/records.ts from the records, with
 * the rules there; the words are the configuration's.
 *
 * Like the certification file, the print states that the records were written
 * once and sealed only when the request carries the chain's head, which only
 * the platform's store can give. A record it cannot place (an unknown type,
 * kind of inspection, item, kind of work, or a deficiency named that is not in
 * the file) refuses the whole export.
 */

const instant = z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'must be a date and time')
const Options = z.strictObject({
  /** Who is printing, as it reads on the print. */
  produced_by: z.string().trim().min(1),
  /** Print only these numbers. Every one named must have been handed over. */
  equipment_numbers: z.array(z.string().min(1)).min(1).optional(),
  seal: z.strictObject({ sealed_records: z.number().int().min(0), last_sealed_at: instant.nullable(), head_hash: z.string().regex(/^[0-9a-f]{64}$/, 'must be a SHA-256 hash in hexadecimal') }).optional(),
})

const RESULT: Record<EquipmentFile['inspections'][number]['items'][number]['result'], string> = { ok: 'OK', deficiency: 'Deficiency', not_applicable: 'Not applicable' }
const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`)
const mph = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(1)} mph`
const bytes = (n: number) => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

/** What in the file cannot be placed against the configuration. */
function placeProblems(cfg: EquipmentRecords, file: EquipmentFile): string[] {
  const who = `${cfg.word.singular} ${file.equipment.number}`
  const problems: string[] = []
  if (!typeOf(cfg, file.equipment.type)) problems.push(`${who}: "${file.equipment.type}" is not a type kept`)
  const ids = new Set(file.inspections.map((i) => i.id))
  for (const i of file.inspections) {
    const kind = kindOf(cfg, i.kind)
    if (!kind) {
      problems.push(`${who}: the inspection of ${i.inspected_on} is of a kind not kept, "${i.kind}"`)
      continue
    }
    for (const a of i.items) if (!kind.items.some((x) => x.id === a.item)) problems.push(`${who}: the ${kind.title.toLowerCase()} of ${i.inspected_on} answers an item it does not have, "${a.item}"`)
    for (const r of [...i.monitored, ...i.corrects]) if (!ids.has(r.inspection_id)) problems.push(`${who}: the ${kind.title.toLowerCase()} of ${i.inspected_on} names a deficiency found in an inspection not in the file (${r.inspection_id})`)
  }
  for (const a of file.assemblies) {
    if (!workOf(cfg, a.work)) problems.push(`${who}: the work of ${a.started_on} is of a kind not kept, "${a.work}"`)
    for (const c of a.checks) if (!cfg.assembly?.checks.some((x) => x.id === c.check)) problems.push(`${who}: the work of ${a.started_on} answers a check not kept, "${c.check}"`)
  }
  for (const s of file.setups ?? []) {
    if (!cfg.setups?.supports.some((x) => x.id === s.support)) problems.push(`${who}: the set-up at ${s.site} stands on a support not kept, "${s.support}"`)
    for (const c of s.checks) if (!cfg.setups?.checks.some((x) => x.id === c.id)) problems.push(`${who}: the set-up at ${s.site} answers a check not kept, "${c.id}"`)
  }
  const tagIds = new Set((file.tags ?? []).map((t) => t.id))
  for (const ph of file.photos ?? []) {
    if (ph.inspection_id && !ids.has(ph.inspection_id)) problems.push(`${who}: a photo is kept with an inspection not in the file (${ph.inspection_id})`)
    if (ph.tag_id && !tagIds.has(ph.tag_id)) problems.push(`${who}: a photo is kept with a tag not in the file (${ph.tag_id})`)
  }
  for (const x of file.actions ?? []) {
    const updates = new Set(x.updates.map((u) => u.id))
    for (const ph of x.photos) if (ph.update_id && !updates.has(ph.update_id)) problems.push(`${who}: a photo of the action raised ${x.raised_on} is kept with an update not in it (${ph.update_id})`)
  }
  for (const f of file.device_faults ?? []) if (!cfg.devices?.list.some((d) => d.id === f.device)) problems.push(`${who}: a fault names a device not kept, "${f.device}"`)
  const charts = new Set((file.load_charts ?? []).map((c) => c.id))
  for (const x of file.lift_plans ?? []) if (!charts.has(x.chart_id)) problems.push(`${who}: the lift planned for ${x.lift_date} reads a load chart not in the file (${x.chart_id})`)
  const plans = new Set((file.lift_plans ?? []).map((x) => x.id))
  const roles = new Set([...(cfg.assignments?.roles ?? []), ...(cfg.lift_briefing?.other_roles ?? [])].map((r) => r.id))
  for (const b of file.lift_briefings ?? []) {
    for (const id of b.plan_ids) if (!plans.has(id)) problems.push(`${who}: the briefing of ${b.briefing_date} names a lift plan not in the file (${id})`)
    for (const t of Object.keys(b.topics)) if (!cfg.lift_briefing?.topics.some((x) => x.id === t)) problems.push(`${who}: the briefing of ${b.briefing_date} answers a topic not kept, "${t}"`)
    for (const x of [...b.sign_ins, ...b.refusals]) if (!roles.has(x.role)) problems.push(`${who}: the briefing of ${b.briefing_date} names a role not kept, "${x.role}"`)
  }
  for (const x of file.device_fitments ?? []) {
    for (const d of x.devices) if (!cfg.devices?.list.some((y) => y.id === d.id)) problems.push(`${who}: the survey of ${x.surveyed_on} names a device not kept, "${d.id}"`)
    for (const a of x.answers) if (!cfg.devices?.questions.some((q) => q.id === a.id)) problems.push(`${who}: the survey of ${x.surveyed_on} answers a question not kept, "${a.id}"`)
  }
  return problems
}

interface Print {
  cfg: EquipmentRecords
  employer: string
  today: string
  zone: string
  foot: string
  producedBy: string
  printedAt: string
  seal: z.infer<typeof Options>['seal']
  directorClass: (cls: string) => string
}

function deficiencyLines(d: Deficiency): string[] {
  return [
    `${d.status === 'hazard' ? 'A hazard: out of service until corrected.' : 'To be watched in later inspections.'} Found ${day(d.found_on)} in the ${d.found_in.toLowerCase()}${d.note ? `: ${sentence(d.note)}` : '.'}`,
    ...d.checks.map((c) => `Checked again ${day(c.on)}: ${sentence(c.note)}${c.disposition === 'hazard' ? ' Found a hazard.' : ''}`),
  ]
}

function printFile(p: Print, file: EquipmentFile): Uint8Array {
  const { cfg } = p
  const type = typeOf(cfg, file.equipment.type)!
  const e = file.equipment
  const s = new Sheet(`${cfg.word.singular.toUpperCase()} RECORD`, `${p.employer} · ${e.number} · ${type.title}${cfg.citation ? ` · ${cfg.citation}` : ''}`, p.foot)
  const kept = p.seal ? ' Not changed since.' : ''
  const entered = (r: { recorded_by: string | null; recorded_at: string | null }) => `Entered by ${r.recorded_by ?? 'unknown'}${r.recorded_at ? `, ${printTime(r.recorded_at, p.zone)}` : ''}.${kept}`

  s.pairs([
    [cfg.number_heading, e.number],
    ['Type', type.title],
    ['Make', e.make ?? ''],
    ['Model', e.model ?? ''],
    ['Serial number', e.serial_number ?? ''],
    ['On record since', e.recorded_at ? day(dateIn(p.zone, e.recorded_at)) : ''],
  ])
  if (e.description) s.para(e.description, { size: 9 })

  const mobile = mobileOfFile(file, p.zone)
  // Whether it is assigned, and where, is not in the file: a set-up is read here for its checks, not for its site.
  const field = fieldOfFile(file, p.zone)
  // Its tags and the day's wind count as on the board: a tag on it, or wind at or over its limit, stops it.
  const standing = withFieldRecords(cfg, withMobileRecords(cfg, equipmentStanding(cfg, file, p.today), mobile, e.number, e.type, p.today, undefined).standing, field, e.number, p.today).standing
  s.section('Where it stands')
  s.para(standing.usable ? `In service as of ${day(p.today)}.` : `Not to be used as of ${day(p.today)}:`, { size: 10.5, font: 'bold' })
  // The reasons carry dates as the records hold them; the print writes them out like every other date on it.
  for (const r of standing.reasons) s.para(`- ${r.replace(/\b\d{4}-\d{2}-\d{2}\b/g, (d) => day(d))}`, { size: 9, indent: 10, gap: 0 })
  if (standing.up) {
    const by = file.assemblies.filter((a) => workOf(cfg, a.work)?.puts_up && a.completed_on <= p.today).sort((a, b) => (a.completed_on < b.completed_on ? 1 : -1))[0]
    if (by) s.para(`Up since ${day(by.completed_on)}, at ${by.site}.`, { size: 9 })
  }
  for (const k of standing.periodic) {
    s.para(`${k.kind.title} (${k.kind.every!.words}): ${k.last ? `last ${day(k.last)}` : 'none on record'}${k.due_on ? `; due by ${day(k.due_on)}` : ''}.`, { size: 9 })
  }
  for (const n of standing.notes) s.para(n.replace(/\b\d{4}-\d{2}-\d{2}\b/g, (d) => day(d)), { size: 9 })
  s.para(`As of ${day(p.today)}.`, { size: 7.5, gray: 0.45, gap: 6 })

  s.section('Open deficiencies', 'Oldest first. A deficiency stays open until an inspection records it corrected.')
  if (!standing.open.length) s.para('None.', { size: 9, gap: 6 })
  for (const d of standing.open) {
    // The item can be long; it is printed whole in the body, never cut off in the heading.
    const found = file.inspections.find((i) => i.id === d.ref.inspection_id)
    s.entry(`${d.status === 'hazard' ? 'Hazard' : 'Being watched'} · found ${day(d.found_on)}`, [d.label, ...deficiencyLines(d)], `Found by ${found?.inspected_by ?? 'unknown'}${found?.inspector_title ? `, ${found.inspector_title}` : ''}.`)
  }

  // What is kept with a record, each photo by its fingerprint.
  // The fingerprint on a line of its own, so it is never broken across lines.
  const photoLine = (ph: { position: number; caption: string | null; content_type: string; byte_size: number; sha256: string }) => [
    `Photo ${ph.position}${ph.caption ? `: ${sentence(ph.caption)}` : '.'} ${(ph.content_type.split('/')[1] ?? ph.content_type).toUpperCase()}, ${bytes(ph.byte_size)}.`,
    `SHA-256 ${ph.sha256}`,
  ]
  const photosOf = (which: 'inspection_id' | 'tag_id', recordId: string) => (file.photos ?? []).filter((ph) => ph[which] === recordId).sort((x, y) => x.position - y.position).flatMap(photoLine)

  if (cfg.tags || file.tags?.length) {
    s.section('Tags', `Newest first. A tag keeps it out of service until a person designated to take tags off removes it${cfg.tags ? ` (${cfg.tags.authority})` : ''}.`)
    if (!file.tags?.length) s.para('None on record.', { size: 9, gap: 6 })
    for (const t of [...(file.tags ?? [])].reverse()) {
      const off = t.cleared && dateIn(p.zone, t.cleared.cleared_at) <= p.today ? t.cleared : null
      s.entry(`${printTime(t.tagged_at, p.zone)} · ${off ? `taken off ${printTime(off.cleared_at, p.zone)}` : 'on it when printed'}`, [
        `Put on by ${t.tagged_by}. Reason: ${sentence(t.reason)}${t.tag_location ? ` Tag at ${sentence(t.tag_location.replace(/^./, (ch) => ch.toLowerCase()))}` : ''}`,
        ...photosOf('tag_id', t.id),
        off ? `Taken off by ${off.cleared_by}${off.cleared_by_title ? `, ${off.cleared_by_title}` : ''}. What was done: ${sentence(off.what_was_done)} Entered by ${off.recorded_by}.${kept}` : '',
      ], entered(t))
    }
  }

  if (cfg.wind || file.wind_limits?.length || file.wind_readings?.length) {
    const caution = cfg.wind?.caution_at ?? 0.8
    s.section(
      'Wind',
      `Its limits, newest first, then each reading at or over ${Math.round(caution * 100)}% of the limit in force that day, or with no limit to judge it by. A reading at or over the limit stops it until one under the limit is on record${cfg.wind ? ` (${cfg.wind.authority})` : ''}.`,
    )
    if (!file.wind_limits?.length) s.para('No wind limit on record.', { size: 9, gap: 6 })
    for (const l of [...(file.wind_limits ?? [])].reverse()) s.entry(`Limit ${mph(l.max_mph)}${l.recorded_at ? ` · from ${printTime(l.recorded_at, p.zone)}` : ''}`, [`Source: ${sentence(l.source)}`], entered(l))
    const judged = field.readings.map((r) => {
      const limit = windLimitOn(field, e.number, dateIn(p.zone, r.read_at))
      const share = limit ? peakOf(r) / limit.max_mph : null
      return { r, limit, share }
    })
    const flagged = judged.filter((x) => x.share === null || x.share >= caution)
    for (const { r, limit, share } of [...flagged].reverse()) {
      const speed = r.gust_mph !== null && r.gust_mph > r.speed_mph ? `${mph(r.speed_mph)} gusting ${mph(r.gust_mph)}` : mph(r.speed_mph)
      const verdict = share === null ? 'no limit on record to judge it by' : share >= 1 ? `at or over its limit of ${mph(limit!.max_mph)}` : `${Math.round(share * 100)}% of its limit of ${mph(limit!.max_mph)}`
      s.entry(`${printTime(r.read_at, p.zone)} · ${speed} · ${verdict}`, [`Read from ${WIND_SOURCE_TITLES[r.source]}.`, r.note ? sentence(r.note) : ''], entered(r))
    }
    const rest = judged.length - flagged.length
    const under = `under ${Math.round(caution * 100)}% of the limit in force (each is in the records export)`
    if (!judged.length) s.para('No reading on record.', { size: 9, gap: 6 })
    else if (!flagged.length) s.para(`${judged.length} reading${judged.length === 1 ? '' : 's'} on record, ${judged.length === 1 ? '' : 'each '}${under}.`, { size: 9, gap: 6 })
    else s.para(`${judged.length} reading${judged.length === 1 ? '' : 's'} on record in all${rest ? `; the other ${rest} ${rest === 1 ? 'was' : 'were'} ${under}` : ''}.`, { size: 9, gap: 6 })
  }

  if (cfg.corrective_actions || file.actions?.length) {
    s.section('Corrective actions', `Newest first. Each finding raised on it, who owns putting it right and by when, and each step to its close${cfg.corrective_actions ? ` (${cfg.corrective_actions.authority})` : ''}.`)
    if (!file.actions?.length) s.para('None on record.', { size: 9, gap: 6 })
    for (const x of [...(file.actions ?? [])].reverse()) {
      const item: ActionItem = { ...x, equipment_number: e.number, updates: x.updates.map((u) => ({ ...u, action_id: x.id })) }
      const st = actionState(item, p.today, p.zone)
      const late = st.overdue_days ? `, ${st.overdue_days} day${st.overdue_days === 1 ? '' : 's'} past due` : st.done_late ? ', done after its due date' : ''
      const pics = (updateId: string | null) => x.photos.filter((ph) => ph.update_id === updateId).sort((a, b) => a.position - b.position).flatMap(photoLine)
      s.entry(`Raised ${day(x.raised_on)} · ${STATUS_TITLES[st.status]}${late}`, [
        `${SOURCE_TITLES[x.source_kind]}${x.source_note ? `: ${sentence(x.source_note.replace(/\b\d{4}-\d{2}-\d{2}\b/g, (d) => day(d)))}` : '.'}`,
        `Found: ${sentence(x.finding)}`,
        ...pics(null),
        x.action ? `To be done: ${sentence(x.action)}` : '',
        x.owner ? `Owner ${x.owner}${x.due_on ? `, due by ${day(x.due_on)}` : ''}.` : 'No owner when raised.',
        ...[...x.updates]
          .sort((u, v) => (u.at < v.at ? -1 : u.at > v.at ? 1 : 0))
          .flatMap((u) => [
            `${UPDATE_TITLES[u.kind]} ${printTime(u.at, p.zone)} by ${u.by_name}${u.by_title ? `, ${u.by_title}` : ''}${u.kind === 'assigned' ? `: owner ${u.owner}${u.due_on ? `, due by ${day(u.due_on)}` : ''}${u.action ? `. ${sentence(u.action)}` : '.'}` : u.kind === 'due_changed' ? `: due by ${day(u.due_on!)}${u.note ? `. ${sentence(u.note)}` : '.'}` : u.note ? `: ${sentence(u.note)}` : '.'}`,
            ...pics(u.id),
          ]),
      ], `Raised by ${x.raised_by}. Entered by ${x.recorded_by}, ${printTime(x.raised_at, p.zone)}.${kept}`)
    }
  }

  // ── lifts ──────────────────────────────────────────────────────────────────
  const lp = cfg.lift_planning
  const chartOf = (id: string) => file.load_charts?.find((c) => c.id === id)
  if (file.lift_plans && (lp || file.lift_plans.length)) {
    s.section('Lift plans', `Newest first. Each lift as planned, worked out against a load chart a second person checked${lp ? ` (${lp.authority})` : ''}. A critical lift is approved by a designated person before it is made${lp ? ` (${lp.critical.authority})` : ''}.`)
    if (!file.lift_plans.length) s.para('None on record.', { size: 9, gap: 6 })
    for (const x of [...file.lift_plans].sort((u, v) => (u.lift_date < v.lift_date ? 1 : u.lift_date > v.lift_date ? -1 : (v.recorded_at ?? '').localeCompare(u.recorded_at ?? '')))) {
      const d = x.inputs as unknown as LiftInputs
      const r = x.results as unknown as Omit<LiftWorking, 'problems'>
      const chart = chartOf(x.chart_id)!
      const power = POWER_LINE_TITLES[d.power_lines] ?? d.power_lines
      s.entry(`${day(x.lift_date)} · ${x.level === 'critical' ? 'Critical lift' : 'Standard lift'} · ${x.site}`, [
        `Lifted: ${sentence(x.description)}`,
        `Load chart: ${chart.title} (from ${chart.source.trim().replace(/[.]$/, '')}).`,
        `Load ${lb(d.load_lb)}, rigging ${lb(d.rigging_lb)}, hook block ${lb(d.hook_block_lb)}${d.other_lb ? `, ${d.other_label?.trim() || 'other'} ${lb(d.other_lb)}` : ''}: ${r.total_lb === null ? 'total not worked out' : `${lb(r.total_lb)} in all`}.`,
        `At ${ft(d.radius_ft)} radius on ${ft(d.boom_ft)} of boom the chart allows ${r.capacity_lb === null ? 'no figure on record' : lb(r.capacity_lb)}: the load is ${pct(x.share)} of it.`,
        `On ${(SUPPORT_TITLES[d.support] ?? d.support).toLowerCase()}.${r.ground ? ` Bearing pressure ${Math.round(r.ground.pressure_psf).toLocaleString('en-US')} lb per sq ft, ${pct(r.ground.share)} of what the ground allows${r.ground.estimated ? ' (estimated from the crane\'s weight)' : ''}.` : ''}`,
        d.personnel ? 'Hoists people.' : '',
        d.multi_crane ? 'More than one crane holds the load.' : '',
        `Power lines: ${sentence(power)}${d.closest_ft ? ` Closest approach ${ft(d.closest_ft)}.` : ''}${d.measures ? ` ${sentence(d.measures)}` : ''}`,
        x.level === 'critical' && r.critical_reasons?.length ? `Critical because ${r.critical_reasons.join('; ')}.` : '',
        ...(r.cautions ?? []).map((c) => `Caution: ${sentence(c)}`),
        `Planned by ${x.planned_by}, ${printTime(x.planned_at, p.zone)}: "${x.attestation.trim()}"`,
        x.approval
          ? `Approved ${printTime(x.approval.approved_at, p.zone)} by ${x.approval.approved_by}${x.approval.approved_by_title ? `, ${x.approval.approved_by_title}` : ''}${x.approval.note ? `: ${sentence(x.approval.note)}` : '.'}`
          : x.level === 'critical'
            ? 'Not approved. A critical lift is not made until it is.'
            : '',
      ], entered(x))
    }
  }

  const lbCfg = cfg.lift_briefing
  if (file.lift_briefings && (lbCfg || file.lift_briefings.length)) {
    s.section('Lift briefings', `Newest first. The briefing held at it before lifting, what it covered and who signed in${lbCfg ? ` (${lbCfg.authority})` : ''}. A person refused was not allowed to work in that role.`)
    if (!file.lift_briefings.length) s.para('None on record.', { size: 9, gap: 6 })
    const roleTitle = (id: string) => [...(cfg.assignments?.roles ?? []), ...(lbCfg?.other_roles ?? [])].find((r) => r.id === id)?.title ?? id
    const person = (x: { person_name: string; worker_number: string | null }) => `${x.person_name}${x.worker_number ? ` (${x.worker_number})` : ''}`
    for (const b of [...file.lift_briefings].sort((u, v) => (u.held_at < v.held_at ? 1 : u.held_at > v.held_at ? -1 : 0))) {
      const planned = b.plan_ids.map((id) => file.lift_plans?.find((x) => x.id === id)).filter((x) => x !== undefined)
      s.entry(`${printTime(b.held_at, p.zone)} · Led by ${b.led_by}${b.led_by_title ? `, ${b.led_by_title}` : ''}`, [
        planned.length ? `For the lifts planned that day: ${planned.map((x) => `${x.description.trim().replace(/[.]$/, '')} (${x.level})`).join('; ')}.` : 'No lift was planned on it that day.',
        ...(lbCfg?.topics ?? []).filter((t) => b.topics[t.id]).map((t) => `${t.title}: ${TOPIC_ANSWER_TITLES[b.topics[t.id]!]}.`),
        b.note ? sentence(b.note) : '',
        `Signed in (${b.sign_ins.length}): ${b.sign_ins.length ? b.sign_ins.map((x) => `${person(x)}${x.employer ? `, ${x.employer}` : ''}, ${roleTitle(x.role).toLowerCase()}, ${printTime(x.signed_at, p.zone)}${x.signed_how === 'by_leader' ? `, ${SIGNED_HOW_TITLES.by_leader.toLowerCase()}` : ''}`).join('; ') : 'nobody'}.`,
        ...b.refusals.map((x) => `Refused ${printTime(x.refused_at, p.zone)}: ${person(x)}, ${roleTitle(x.role).toLowerCase()}. ${x.reasons.map((why) => sentence(why.charAt(0).toUpperCase() + why.slice(1)).replace(/\b\d{4}-\d{2}-\d{2}\b/g, (d) => day(d))).join(' ')}`),
        `Leader's statement: "${b.attestation.trim()}"`,
      ], entered(b))
    }
  }

  if (file.load_charts && (lp || file.load_charts.length)) {
    s.section('Load charts', `Newest first. Each chart as entered from the manufacturer's, with a second person's check of it against the manufacturer's chart. A plan uses only a chart found to match.`)
    if (!file.load_charts.length) s.para('None on record.', { size: 9, gap: 6 })
    for (const c of [...file.load_charts].sort((u, v) => (u.entered_at < v.entered_at ? 1 : u.entered_at > v.entered_at ? -1 : 0))) {
      const k = c.check
      const status = !k ? 'Not checked' : k.result === 'matches' ? 'Checked: matches' : 'Checked: does not match'
      const booms = [...new Set(c.rows.map((r) => r.boom_ft))].sort((u, v) => u - v)
      const rowLines =
        c.rows.length <= 120
          ? booms.map((boom) => `Boom ${ft(boom)}: ${c.rows.filter((r) => r.boom_ft === boom).sort((u, v) => u.radius_ft - v.radius_ft).map((r) => `${ft(r.radius_ft)} ${lb(r.capacity_lb)}`).join('; ')}.`)
          : [`${c.rows.length.toLocaleString('en-US')} rows, boom ${ft(booms[0]!)} to ${ft(booms.at(-1)!)}. Each row is in the records export.`]
      s.entry(`${c.title} · ${status}`, [
        `From: ${sentence(c.source)}`,
        c.entered_how === 'read_by_ai'
          ? `Read from a scan by AI and entered by ${c.entered_by}, ${printTime(c.entered_at, p.zone)}; the check below is a person's.`
          : `Typed in by hand by ${c.entered_by}, ${printTime(c.entered_at, p.zone)}.`,
        ...rowLines,
        !k
          ? 'Not yet checked against the manufacturer\'s chart: no plan may use it until a second person does.'
          : `Checked against the manufacturer's chart by ${k.checked_by}${k.checked_by_title ? `, ${k.checked_by_title}` : ''}, ${printTime(k.checked_at, p.zone)}: ${k.result === 'matches' ? 'it matches.' : `it does not match. ${sentence(k.note ?? '')} No plan may use it.`}`,
      ], entered(c))
    }
  }

  const a = cfg.assembly
  if (a) {
    s.section(a.title, `Newest first. Each is directed by ${/^[aeiou]/i.test(a.director.title) ? 'an' : 'a'} ${a.director.title} (${a.authority}).`)
    if (!file.assemblies.length) s.para('None on record.', { size: 9, gap: 6 })
    for (const job of [...file.assemblies].sort((x, y) => (x.started_on < y.started_on ? 1 : x.started_on > y.started_on ? -1 : 0))) {
      const work = workOf(cfg, job.work)!
      const dates = job.started_on === job.completed_on ? day(job.started_on) : `${day(job.started_on)} to ${day(job.completed_on)}`
      const cls = a.director.classes[file.equipment.type]
      s.entry(`${dates} · ${work.title} · ${job.site}`, [
        `${a.director.title}: ${job.director_name} (${job.director_number})${cls ? `, certified for ${p.directorClass(cls).toLowerCase()}` : ''}.`,
        `Configuration: ${sentence(job.configuration)}`,
        `Procedures: ${sentence(a.procedures[job.procedures] ?? job.procedures)} ${job.procedures_reviewed ? 'Reviewed by the director before the work began.' : `Not reviewed first: ${sentence(job.used_before ?? '')}`}`,
        `Crew, each instructed before the work began (${a.briefing.authority}): ${job.crew.map((m) => `${m.name}${m.worker_number ? ` (${m.worker_number})` : ''}, ${(a.crew_roles.find((r) => r.id === m.role)?.title ?? m.role).toLowerCase()}`).join('; ')}.`,
        ...job.checks.map((c) => {
          const check = a.checks.find((x) => x.id === c.check)!
          return `${check.label}: ${c.result === 'done' ? 'Done' : 'Not applicable'}${c.note ? `. ${sentence(c.note)}` : '.'}`
        }),
        job.summary ? sentence(job.summary) : '',
      ], entered(job))
    }
  }

  // What a lift plan is checked against; a set-up recorded before they were kept says so.
  const figuresLine = (g: { counterweight_lb: number | null; mat_length_ft: number | null; mat_width_ft: number | null } | null) =>
    !g
      ? 'Counterweight and mat size: not on record.'
      : `Counterweight: ${g.counterweight_lb === null ? 'not on record' : `${g.counterweight_lb.toLocaleString('en-US')} lb`}. Mat under the most loaded support: ${g.mat_length_ft === null || g.mat_width_ft === null ? 'not on record' : `${g.mat_length_ft} ft × ${g.mat_width_ft} ft`}.`
  if (cfg.setups && setUpAtSites(cfg, e.type)) {
    const set = cfg.setups
    s.section('Set-ups at sites', `Newest first. Set up, with each check answered, at each site before it is used there (${set.authority}).`)
    if (!file.setups?.length) s.para('None on record.', { size: 9, gap: 6 })
    const labels = new Map(setupChecksFor(cfg, e.type).map((c) => [c.id, c.label]))
    for (const x of [...(file.setups ?? [])].reverse()) {
      const missed = x.checks.filter((c) => !c.met).length
      s.entry(`${printTime(x.set_up_at, p.zone)} · ${x.site}${missed ? ` · ${missed} check${missed === 1 ? '' : 's'} not met` : ''}`, [
        `Set up by ${x.set_up_by}, ${(set.supports.find((y) => y.id === x.support)?.title ?? x.support).toLowerCase()}${x.mats ? `; ${sentence(x.mats).replace(/^./, (ch) => ch.toLowerCase())}` : '.'}`,
        figuresLine(x.figures ?? null),
        ...x.checks.map((c) => `${labels.get(c.id) ?? set.checks.find((y) => y.id === c.id)?.label ?? c.id}: ${c.met ? 'Met' : 'Not met'}${c.note ? `. ${sentence(c.note)}` : '.'}`),
        x.note ? sentence(x.note) : '',
        x.ended ? `Ended ${printTime(x.ended.ended_at, p.zone)} by ${x.ended.ended_by}${x.ended.note ? `: ${sentence(x.ended.note)}` : '.'} Entered by ${x.ended.recorded_by}.` : 'In place when printed.',
      ], entered(x))
    }
  }

  if (cfg.devices && devicesFor(cfg, e.type).length) {
    s.section('Safety devices and operational aids', `Newest first. A safety device is repaired before the crane is used; an operational aid within its repair window, with temporary alternative measures meanwhile (${cfg.devices.authority}).`)
    const survey = fitmentOn(mobile, e.number, p.today)
    if (!survey) s.para('Which devices it has, and when it was made, are not on record.', { size: 9, gap: 6 })
    else {
      const read = devicesOnCrane(cfg, e.type, survey).filter((x) => x.on_crane)
      const missing = read.filter((x) => x.fitted === false)
      s.entry(`Surveyed ${day(survey.surveyed_on)} by ${survey.surveyed_by} · made ${survey.made ?? '(not on record)'}`, [
        `On the crane: ${read.map((x) => x.device.title).join('; ')}.`,
        missing.length ? `Not fitted: ${missing.map((x) => `${x.device.title} (${x.required ? 'required' : 'not required on this crane'})`).join('; ')}.` : 'Each fitted.',
        survey.note ? sentence(survey.note) : '',
        (file.device_fitments?.length ?? 0) > 1 ? `${file.device_fitments!.length - 1} earlier survey${file.device_fitments!.length === 2 ? '' : 's'} on record.` : '',
      ], entered(survey))
    }
    if (!file.device_faults?.length) s.para('None found not working on record.', { size: 9, gap: 6 })
    for (const f of [...mobile.faults].reverse()) {
      const st = faultState(cfg, mobile, f, p.today)
      const state = !st.open
        ? 'Repaired.'
        : st.kind === 'safety_device'
          ? 'Not working when printed: the crane is not used until it is repaired.'
          : st.waiting_on_parts
            ? 'Not working when printed; waiting on parts ordered in time.'
            : `Not working when printed; repair due by ${day(st.repair_by)}${st.days_left! < 0 ? `, ${-st.days_left!} day${st.days_left === -1 ? '' : 's'} ago` : ''}.`
      s.entry(`Found ${printTime(f.found_at, p.zone)} · ${st.device_title}`, [
        `${st.kind === 'safety_device' ? 'Safety device' : 'Operational aid'}. Found by ${f.reported_by}: ${sentence(f.what)}`,
        f.measures ? `Temporary alternative measures: ${sentence(f.measures)}` : '',
        ...f.updates.map((u) => `${FAULT_STEP_TITLES[u.kind]} ${day(u.happened_on)} by ${u.by_name}${u.by_title ? `, ${u.by_title}` : ''}: ${sentence(u.note)}`),
        state,
      ], entered(f))
    }
  }

  s.section('Inspections', 'Newest first. Each item checked, with its result.')
  if (!file.inspections.length) s.para('None on record.', { size: 9, gap: 6 })
  const labelOf = (r: { inspection_id: string; item: string }) => {
    const found = file.inspections.find((i) => i.id === r.inspection_id)!
    return `${itemLabel(cfg, found.kind, r.item)} (found ${day(found.inspected_on)})`
  }
  for (const i of [...file.inspections].sort((x, y) => (x.inspected_on < y.inspected_on ? 1 : x.inspected_on > y.inspected_on ? -1 : (y.recorded_at ?? '') < (x.recorded_at ?? '') ? -1 : 1))) {
    const kind = kindOf(cfg, i.kind)!
    s.entry(`${day(i.inspected_on)} · ${kind.title} · ${kind.authority}`, [
      `Inspected by ${i.inspected_by}${i.inspector_title ? `, ${i.inspector_title}` : ''}${i.site ? `, at ${i.site}` : ''}.`,
      ...i.items.map((x) => {
        const label = itemLabel(cfg, i.kind, x.item)
        return `${label}: ${RESULT[x.result]}${x.note ? `. ${sentence(x.note)}` : '.'}${x.disposition ? ` Found ${DISPOSITION[x.disposition]}.` : ''}`
      }),
      ...i.monitored.map((m) => `Checked again: ${labelOf(m)}. ${sentence(m.note)}${m.disposition === 'hazard' ? ' Found a hazard (out of service until corrected).' : ' Still to be watched.'}`),
      ...i.corrects.map((c) => `Corrected: ${labelOf(c)}. ${sentence(c.note)}`),
      i.load_test ? `Load test: ${sentence(i.load_test.weights)} Test load: ${sentence(i.load_test.test_load)} Procedure: ${sentence(i.load_test.procedure)} ${i.load_test.result === 'pass' ? 'Passed.' : 'Failed.'}` : '',
      i.summary ? sentence(i.summary) : '',
      ...photosOf('inspection_id', i.id),
      `Kept at least ${kind.keep}.`,
    ], entered(i))
  }

  // How the records are kept, the seal and who printed it stay together on one page.
  s.need(140)
  if (p.seal) {
    s.section('How these records are kept')
    s.para('Each record above was written once by the account named on it, with that person\'s statement, and cannot be changed or removed by anyone using the application. A correction is a later record. Every record is sealed into a chain of SHA-256 hashes as it is written.', { size: 9 })
    s.para(`When this was printed the chain held ${p.seal.sealed_records.toLocaleString('en-US')} sealed records, the last sealed ${p.seal.last_sealed_at ? printTime(p.seal.last_sealed_at, p.zone) : 'never'}. Head: ${p.seal.head_hash}`, { size: 8.5, font: 'mono', gray: 0.25 })
  } else {
    s.section('How these records are kept')
    s.para('This print was made from the records handed to it. It makes no statement about how those records are stored, or whether one can be changed after it is written.', { size: 9 })
  }
  if (file.photos?.length || file.actions?.some((x) => x.photos.length)) {
    s.para('Photos are not printed here. Each is a file of its own, given by the records export, and named above with the SHA-256 fingerprint taken when it was kept: a copy whose fingerprint matches is the photo kept.', { size: 9 })
  }
  s.para(`Printed ${p.printedAt} by ${p.producedBy}.`, { size: 7.5, gray: 0.45 })
  return s.toBytes()
}

function build(_formatId: string, input: AdapterInput): AdapterOutput {
  const cfg = input.vertical.equipment_records
  if (!cfg) throw new ExportError('invalid_options', `${input.vertical.identity.industry_name} keeps no equipment records. Nothing was printed.`)
  const parsed = Options.safeParse(input.options)
  if (!parsed.success) throw new ExportError('invalid_options', 'An equipment print needs to be told who is printing it.', parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`))
  const o = parsed.data
  const zone = input.tenant.time_zone ?? 'UTC'
  const today = dateIn(zone, input.generated_at)

  const files = o.equipment_numbers ? input.equipment_files.filter((f) => o.equipment_numbers!.includes(f.equipment.number)) : input.equipment_files
  const missing = (o.equipment_numbers ?? []).filter((n) => !input.equipment_files.some((f) => f.equipment.number === n))
  if (missing.length) throw new ExportError('invalid_options', `No file was handed over for ${cfg.word.singular} ${missing.join(', ')}. Nothing was printed.`)
  if (!files.length) throw new ExportError('nothing_to_export', `There is no ${cfg.word.singular} on record to print. Nothing was printed.`)
  const problems = files.flatMap((f) => placeProblems(cfg, f))
  if (problems.length) throw new ExportError('invalid_records', `${problems.length} record(s) cannot be placed. Nothing was printed.`, problems.slice(0, 25))

  const director = input.vertical.certification_programs.find((x) => x.id === cfg.assembly?.director.program)
  const tenant = input.tenant
  const p: Print = {
    cfg,
    employer: tenant.display_name,
    today,
    zone,
    foot: `Printed from the employer's own ${cfg.word.singular} records as its people entered them. Not verified by ${tenant.provider_name ?? tenant.product_name}.`,
    producedBy: o.produced_by,
    printedAt: printTime(input.generated_at, zone),
    seal: o.seal,
    directorClass: (cls) => director?.service_classes.find((c) => c.id === cls)?.title ?? cls,
  }
  return {
    files: files.map((f) => ({
      name: `${cfg.word.singular.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_record_${f.equipment.number.replace(/[^A-Za-z0-9_-]+/g, '_')}_${today}.pdf`,
      media_type: 'application/pdf',
      content: printFile(p, f),
      ...(o.seal ? {} : { notes: ['Printed without a statement of how the records are kept: the request carried no seal.'] }),
    })),
    included: files.map((f) => f.id),
    excluded: [],
  }
}

export const equipmentFileAdapter: ComplianceAdapter = {
  id: 'equipment_file',
  vertical_id: null,
  formats: ['equipment_file'],
  reads: ['equipment_files'],
  requires_intake_fields: [],
  requires_severity_tiers: [],
  check: (vertical) => (vertical.equipment_records ? [] : ['the vertical has no equipment_records']),
  fromStore: (facts, { seal: _seal, ...options }) => ({ produced_by: facts.exported_by, ...options, ...(facts.seal ? { seal: facts.seal } : {}) }),
  build,
}
