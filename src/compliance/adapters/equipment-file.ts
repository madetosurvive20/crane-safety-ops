import { z } from 'zod'
import type { EquipmentRecords } from '../../config/schema.ts'
import { FAULT_STEP_TITLES, devicesFor, devicesOnCrane, faultState, fitmentOn, mobileOfFile, setUpAtSites, setupChecksFor, withMobileRecords } from '../../equipment/mobile.ts'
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
 * operational aids found not working with each step to their repair, and every
 * inspection with each item and its result.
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
  for (const f of file.device_faults ?? []) if (!cfg.devices?.list.some((d) => d.id === f.device)) problems.push(`${who}: a fault names a device not kept, "${f.device}"`)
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
    ['On record since', e.recorded_at ? day(e.recorded_at.slice(0, 10)) : ''],
  ])
  if (e.description) s.para(e.description, { size: 9 })

  const mobile = mobileOfFile(file, p.zone)
  // Whether it is assigned, and where, is not in the file: a set-up is read here for its checks, not for its site.
  const standing = withMobileRecords(cfg, equipmentStanding(cfg, file, p.today), mobile, e.number, e.type, p.today, undefined).standing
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
