import type { ServerResponse } from 'node:http'
import { programStandings } from '../certification/standing.ts'
import { inForce } from '../compliance/records.ts'
import { loadBoard } from '../db/assignments.ts'
import type { Advisor } from '../ai/advisor.ts'
import type { Outside } from './server.ts'
import type { Db } from '../db/client.ts'
import { loadEquipmentFiles, recordInspection, registerEquipment } from '../db/equipment.ts'
import { exportHeld } from '../db/exports.ts'
import { ADAPTERS } from '../compliance/registry.ts'
import { clearTag, loadFieldRecords, loadPhoto, logWind, photosOf, setWindLimit, tagOut } from '../db/field.ts'
import { loadCertificationFiles, loadDesignations } from '../db/held.ts'
import { addPerson, returnToService, stopFromService } from '../db/roster.ts'
import type { CraneRow } from '../equipment/board.ts'
import { type PhotoDraft, type WindSource, mayClearTags } from '../equipment/field.ts'
import { type InspectionDraft, appliesTo, openDeficiencies, typeOf } from '../equipment/records.ts'
import type { Platform } from '../startup.ts'
import type { Session } from './accounts.ts'
import { decisionSectionFor } from './decision-routes.ts'
import { assemblySectionFor, evidenceSectionFor } from './record-routes.ts'
import { ATTEST, type PersonStanding, craneNewPage, cranePage, cranesPage, inspectPage, peoplePage, personPage, tagPage, windPage } from './field-pages.ts'
import type { Senders } from '../notify/senders.ts'
import { HttpError, type Posted, redirect, send } from './http.ts'
import { type Entry, entryAnswer } from './entry.ts'
import { entryByRef, lateEntries } from '../db/entries.ts'
import { dateIn } from '../export/dates.ts'
import { mobileSectionsFor } from './mobile-routes.ts'
import { type Frame, craneStatus } from './pages.ts'

/**
 * The routes of the field screens. Each acts for the signed-in account's
 * company. Who may do what:
 *
 *   anyone signed in   see the cranes, tag a crane out, log the wind, see photos
 *   manager, inspector inspect (the rules check the designation), take a tag
 *                      off (designated people only), set a wind limit, see the
 *                      roster, stop a person from service or return them
 *   manager            register a crane, add a person to the roster
 */

export interface FieldContext {
  db: Db
  p: Platform
  s: Session
  staff: boolean
  now: () => Date
  today: string
  frame: (title: string, active?: Frame['active']) => Frame
  url: URL
  method: string
  path: string
  body: Posted
  res: ServerResponse
  /** Runs a wait that does not touch the database (the AI's answer) with the database let go. */
  outside: Outside
  advisor: Advisor
  /** The email and text senders, for the reminders screen to say whether they are live. */
  senders?: Senders
  /** An inspection, a tag or a wind reading as a phone sent it (src/web/entry.ts). */
  entry?: Entry | null
}

const DONE: Record<string, string> = {
  registered: 'Crane registered.',
  inspected: 'Inspection recorded.',
  tagged: 'Tagged out of service. The crane is not to be used until a designated person takes the tag off.',
  cleared: 'Tag taken off. It stays on record.',
  limit: 'Wind limit recorded.',
  wind: 'Wind reading recorded.',
  added: 'Added to the roster.',
  stopped: 'Stopped from service.',
  returned: 'Returned to service.',
  setup: 'Set-up recorded.',
  setup_ended: 'Set-up ended. It stays on record.',
  surveyed: 'Survey of the devices recorded. The one before it stays on record.',
  fault: 'Recorded. The board shows it until the repair is on record.',
  step: 'Step recorded.',
  repaired: 'Repair recorded. It stays on record.',
  evidence: 'Evidence entered. It is written once; a mistake is put right by entering it again.',
  assembly: 'Work recorded.',
  decision: 'Decision recorded. It is written once; a mistake is put right by recording another decision.',
  certificate: 'Certificate issued. Print the card from the decision below.',
  document: 'Document kept in the records with its SHA-256 and sealed. It is not changed or removed afterwards.',
}
const done = (url: URL) => DONE[url.searchParams.get('done') ?? '']

const JSON_TYPE = 'application/json; charset=utf-8'
/** Recorded: the page it leads to, or, to a phone's helper, a short answer. */
function finished(c: FieldContext, location: string, message: string): true {
  if (c.entry?.json) send(c.res, 200, entryAnswer(true, { message, location }), JSON_TYPE)
  else redirect(c.res, location)
  return true
}
/** Refused: to a phone's helper, the reason; to anyone else, the form again with it. */
async function refused(c: FieldContext, error: string, page: () => Promise<unknown> | unknown, location: string, message: string): Promise<true> {
  // An entry sent twice at once (the first answer lost) is kept once: the second finds the first.
  if (c.entry && (await entryByRef(c.db, c.p.tenant.tenant_id, c.entry.ref))) return finished(c, location, message)
  if (c.entry?.json) send(c.res, 422, entryAnswer(false, { error }), JSON_TYPE)
  else await page()
  return true
}
/** The time an entry is recorded at: the app's, or, for one sent late, when it was taken. */
const takenAt = (c: FieldContext): Date | undefined => (c.entry?.sent_late ? c.entry.record_time : undefined)
const segment = (raw: string) => {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(404, 'There is no such page.')
  }
}
const number = (text: string | undefined) => (text && text.trim() !== '' ? Number(text.trim()) : undefined)
export const photosFrom = (body: Posted): PhotoDraft[] => body.files.filter((f) => f.field === 'photos').map((f) => ({ bytes: f.bytes, name: f.filename }))
const mustBeStaff = (c: FieldContext, what: string) => {
  if (!c.staff) throw new HttpError(403, `${what} is for managers and inspectors.`)
}
const mustBeManager = (c: FieldContext, what: string) => {
  if (c.s.account.role !== 'manager') throw new HttpError(403, `${what} is for managers.`)
}

async function craneRows(c: FieldContext): Promise<CraneRow[]> {
  return [...(await loadBoard(c.db, c.p, c.today)).cranes].sort((a, b) => a.number.localeCompare(b.number))
}

export async function fieldRoute(c: FieldContext): Promise<boolean> {
  const { db, p, s, url, method, path, body, res } = c
  const f = body.fields
  const cfg = p.vertical.equipment_records
  if (!cfg) return false
  const tenantId = p.tenant.tenant_id
  const me = s.account.display_name

  // ── photos ──────────────────────────────────────────────────────────────────
  const photo = /^\/photos\/([^/]+)$/.exec(path)
  if (method === 'GET' && photo) {
    const found = await loadPhoto(db, tenantId, photo[1]!)
    if (!found) throw new HttpError(404, 'There is no such photo.')
    send(res, 200, found.content, found.content_type, { 'Cache-Control': 'private, max-age=86400', ETag: `"${found.sha256}"` })
    return true
  }

  // ── cranes ──────────────────────────────────────────────────────────────────
  if (method === 'GET' && path === '/cranes') {
    send(res, 200, cranesPage(c.frame('Cranes', 'cranes'), { cranes: await craneRows(c), canRegister: s.account.role === 'manager', done: done(url) }))
    return true
  }

  if (path === '/cranes/new') {
    mustBeManager(c, 'Registering a crane')
    const types = cfg.types.map((t) => ({ id: t.id, title: t.title }))
    const view = (status: number, o: { error?: string; values?: Record<string, string> } = {}) => send(res, status, craneNewPage(c.frame('Register a crane', 'cranes'), { types, ...o }))
    if (method === 'GET') return view(200), true
    if (method === 'POST') {
      const n = (f.equipment_number ?? '').trim()
      const maxMph = number(f.max_mph)
      try {
        if (f.attest !== 'yes') throw new Error('Confirm the statement at the end of the form. Nothing was recorded.')
        if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,39}$/.test(n)) throw new Error('A crane number is 1 to 40 letters, digits, spaces, dots, dashes or underscores. Nothing was recorded.')
        if ((maxMph === undefined) !== !(f.limit_source ?? '').trim()) throw new Error('A wind limit is given with where it comes from, or both are left empty. Nothing was recorded.')
        if ((await loadEquipmentFiles(db, tenantId, { equipment_numbers: [n] })).length) throw new Error(`A crane numbered "${n}" is already on record. Nothing was recorded.`)
        await registerEquipment(db, p, {
          equipment_number: n,
          equipment_type: f.equipment_type ?? '',
          make: f.make?.trim() || undefined,
          model: f.model?.trim() || undefined,
          serial_number: f.serial_number?.trim() || undefined,
          description: f.description?.trim() || undefined,
          attestation: ATTEST.crane,
          recorded_by: me,
        })
      } catch (e) {
        return view(422, { error: (e as Error).message, values: f }), true
      }
      if (maxMph !== undefined) {
        try {
          await setWindLimit(db, p, { equipment_number: n, max_mph: maxMph, source: f.limit_source!, recorded_by: me, now: c.now() })
        } catch (e) {
          redirect(res, `/cranes/${encodeURIComponent(n)}?done=registered&limit=${encodeURIComponent((e as Error).message)}`)
          return true
        }
      }
      redirect(res, `/cranes/${encodeURIComponent(n)}?done=registered`)
      return true
    }
  }

  const limit = /^\/cranes\/([^/]+)\/wind-limit$/.exec(path)
  if (method === 'POST' && limit) {
    mustBeStaff(c, 'Recording a wind limit')
    const n = segment(limit[1]!)
    try {
      await setWindLimit(db, p, { equipment_number: n, max_mph: number(f.max_mph) ?? Number.NaN, source: f.source ?? '', recorded_by: me, now: c.now() })
    } catch (e) {
      return (await craneView(c, n, 422, { error: (e as Error).message })), true
    }
    redirect(res, `/cranes/${encodeURIComponent(n)}?done=limit`)
    return true
  }

  // The crane's record, printed as it stands today: what an inspector or OSHA is handed.
  const record = /^\/cranes\/([^/]+)\/record$/.exec(path)
  if (method === 'GET' && record) {
    mustBeStaff(c, 'Printing a crane record')
    const n = segment(record[1]!)
    const [file] = await loadEquipmentFiles(db, tenantId, { equipment_numbers: [n] })
    if (!file) throw new HttpError(404, 'There is no such crane.')
    let out
    try {
      out = await exportHeld(db, p, ADAPTERS, { format_id: 'equipment_file', exported_by: me, user_id: s.account.id, equipment_numbers: [n], options: { equipment_numbers: [n] } }, { now: c.now })
    } catch (e) {
      throw new HttpError(422, `The crane record is not printed: ${(e as Error).message}`)
    }
    const pdf = out.result.files.find((x) => x.media_type === 'application/pdf')
    if (!pdf) throw new HttpError(422, 'The crane record is not printed: nothing could be printed.')
    send(res, 200, pdf.content, 'application/pdf', { 'Content-Disposition': `inline; filename="${pdf.name.replace(/[^\w.-]/g, '_')}"` })
    return true
  }

  const crane = /^\/cranes\/([^/]+)$/.exec(path)
  if (method === 'GET' && crane) {
    const note = url.searchParams.get('limit')
    const problem = url.searchParams.get('problem')
    await craneView(c, segment(crane[1]!), problem ? 422 : 200, { done: done(url), error: note ? `The crane was registered, and the wind limit was not: ${note}` : (problem ?? undefined) })
    return true
  }

  // ── inspection ──────────────────────────────────────────────────────────────
  if (path === '/inspect') {
    mustBeStaff(c, 'Recording an inspection')
    const n = (method === 'GET' ? url.searchParams.get('crane') : f.crane) ?? ''
    const kindId = (method === 'GET' ? url.searchParams.get('kind') : f.kind) ?? ''
    const [file] = n ? await loadEquipmentFiles(db, tenantId, { equipment_numbers: [n] }) : []
    if (!file) {
      redirect(res, '/cranes')
      return true
    }
    const kind = cfg.inspections.find((k) => k.id === kindId && appliesTo(k.applies_to, file.equipment.type))
    if (!kind) {
      redirect(res, `/cranes/${encodeURIComponent(n)}`)
      return true
    }
    const designations = await loadDesignations(db, tenantId)
    // An inspection kept on a phone and sent later is of the day it was made, by whoever was designated that day.
    const inspectedOn = c.entry?.sent_late ? dateIn(p.tenant.time_zone ?? 'UTC', c.entry.record_time) : c.today
    const designation = designations.find((d) => kind.by.includes(d.kind) && d.person_name === me && inForce(d, inspectedOn))
    const open = openDeficiencies(cfg, file, c.today)
    const view = (status: number, o: { error?: string; values?: Record<string, string> } = {}) =>
      send(
        res,
        status,
        inspectPage(c.frame(`${kind.title}: ${n}`, 'cranes'), {
          crane: { number: n, type: file.equipment.type, type_title: typeOf(cfg, file.equipment.type)?.title ?? file.equipment.type },
          cfg,
          kind,
          open,
          today: c.today,
          inspector: me,
          notDesignated: designation ? null : `You are not designated today as one of: ${kind.by.map((b) => b.replaceAll('_', ' ')).join(' or ')}. This inspection will be refused unless it is made by someone who is (${kind.authority}).`,
          ...o,
        }),
      )
    if (method === 'GET') return view(200), true
    if (method === 'POST') {
      const items = kind.items
        .filter((i) => appliesTo(i.applies_to, file.equipment.type))
        .flatMap((i): InspectionDraft['items'] => {
          const result = f[`r_${i.id}`]
          if (result !== 'ok' && result !== 'deficiency' && result !== 'not_applicable') return []
          const disposition = f[`d_${i.id}`]
          return [{ item: i.id, result, note: f[`n_${i.id}`]?.trim() || undefined, disposition: result === 'deficiency' && disposition ? (disposition as 'monitor') : undefined }]
        })
      const ref = (text: string) => ({ inspection_id: text.slice(0, text.indexOf('/')), item: text.slice(text.indexOf('/') + 1) })
      const monitored: NonNullable<InspectionDraft['monitored']> = []
      for (let i = 0; f[`m_${i}`] !== undefined; i++) monitored.push({ ...ref(f[`m_${i}`]!), note: f[`m_${i}_note`] ?? '', disposition: f[`m_${i}_disp`] as 'monitor' })
      const corrects: NonNullable<InspectionDraft['corrects']> = []
      for (let i = 0; i < 200; i++) if (f[`c_${i}`]) corrects.push({ ...ref(f[`c_${i}`]!), note: f[`c_${i}_note`] ?? '' })
      try {
        if (f.attest !== 'yes') throw new Error('Confirm the statement at the end of the form. Nothing was recorded.')
        await recordInspection(db, p, {
          equipment_number: n,
          kind: kind.id,
          inspected_on: inspectedOn,
          inspected_by: me,
          inspector_title: designation?.title ?? undefined,
          site: f.site?.trim() || undefined,
          items,
          monitored,
          corrects,
          load_test: kind.load_test ? { weights: f.lt_weights ?? '', test_load: f.lt_load ?? '', procedure: f.lt_procedure ?? '', result: f.lt_result as 'pass' } : undefined,
          summary: f.summary?.trim() || undefined,
          photos: photosFrom(body),
          attestation: ATTEST.inspection,
          recorded_by: me,
          entry: c.entry ?? undefined,
        })
      } catch (e) {
        return refused(c, (e as Error).message, () => view(422, { error: (e as Error).message, values: f }), `/cranes/${encodeURIComponent(n)}?done=inspected`, DONE.inspected!)
      }
      return finished(c, `/cranes/${encodeURIComponent(n)}?done=inspected`, DONE.inspected!)
    }
  }

  // ── tag ─────────────────────────────────────────────────────────────────────
  if (path === '/tag') {
    const view = async (status: number, o: { error?: string; values?: Record<string, string> } = {}) =>
      send(res, status, tagPage(c.frame('Tag out', 'tag'), { cranes: (await craneRows(c)).map((r) => ({ number: r.number, status: craneStatus(r).text })), authority: cfg.tags?.authority ?? '', ...o }))
    if (method === 'GET') return (await view(200, { values: { crane: url.searchParams.get('crane') ?? '' } })), true
    if (method === 'POST') {
      try {
        await tagOut(db, p, { equipment_number: f.crane ?? '', reason: f.reason ?? '', tag_location: f.tag_location, tagged_by: me, tagged_at: takenAt(c), recorded_by: me, photos: photosFrom(body), now: c.now(), entry: c.entry ?? undefined })
      } catch (e) {
        return refused(c, (e as Error).message, () => view(422, { error: (e as Error).message, values: f }), `/cranes/${encodeURIComponent(f.crane ?? '')}?done=tagged`, DONE.tagged!)
      }
      return finished(c, `/cranes/${encodeURIComponent(f.crane!)}?done=tagged`, DONE.tagged!)
    }
  }

  const clear = /^\/tags\/([0-9a-f-]{36})\/clear$/.exec(path)
  if (method === 'POST' && clear) {
    mustBeStaff(c, 'Taking a tag off')
    const tag = (await loadFieldRecords(db, p)).tags.find((t) => t.id === clear[1])
    if (!tag) throw new HttpError(404, 'There is no such tag.')
    const designation = (await loadDesignations(db, tenantId)).find((d) => (cfg.tags?.cleared_by ?? []).includes(d.kind) && d.person_name === me && inForce(d, c.today))
    try {
      await clearTag(db, p, { tag_id: tag.id, what_was_done: f.what_was_done ?? '', cleared_by: me, cleared_by_title: designation?.title ?? undefined, recorded_by: me, now: c.now() })
    } catch (e) {
      return (await craneView(c, tag.equipment_number, 422, { error: (e as Error).message })), true
    }
    redirect(res, `/cranes/${encodeURIComponent(tag.equipment_number)}?done=cleared`)
    return true
  }

  // ── wind ────────────────────────────────────────────────────────────────────
  if (path === '/wind') {
    const view = async (status: number, o: { error?: string; done?: string; values?: Record<string, string> } = {}) => send(res, status, windPage(c.frame('Wind', 'wind'), { cranes: await craneRows(c), ...o }))
    if (method === 'GET') return (await view(200, { done: done(url), values: { crane: url.searchParams.get('crane') ?? '' } })), true
    if (method === 'POST') {
      try {
        await logWind(db, p, { equipment_number: f.crane ?? '', read_at: takenAt(c), speed_mph: number(f.speed_mph) ?? Number.NaN, gust_mph: number(f.gust_mph), source: (f.source ?? '') as WindSource, note: f.note, recorded_by: me, now: c.now(), entry: c.entry ?? undefined })
      } catch (e) {
        return refused(c, (e as Error).message, () => view(422, { error: (e as Error).message, values: f }), '/wind?done=wind', DONE.wind!)
      }
      return finished(c, '/wind?done=wind', DONE.wind!)
    }
  }

  // ── people ──────────────────────────────────────────────────────────────────
  if (path === '/people') {
    mustBeStaff(c, 'The roster')
    const view = async (status: number, o: { error?: string; done?: string; values?: Record<string, string> } = {}) => {
      const files = await loadCertificationFiles(db, tenantId)
      const people = files.sort((a, b) => Number(b.worker.active) - Number(a.worker.active) || a.worker.name.localeCompare(b.worker.name)).map((file) => ({ file, standings: standingsOf(p, file, c.today) }))
      send(res, status, peoplePage(c.frame('People', 'people'), { people, canAdd: s.account.role === 'manager', ...o }))
    }
    if (method === 'GET') return (await view(200, { done: done(url) })), true
    if (method === 'POST') {
      mustBeManager(c, 'Adding a person to the roster')
      try {
        await addPerson(db, p, { worker_number: f.worker_number ?? '', display_name: f.display_name ?? '', role_label: f.role_label, hire_date: f.hire_date || undefined, recorded_by: me })
      } catch (e) {
        return (await view(422, { error: (e as Error).message, values: f })), true
      }
      redirect(res, `/people/${encodeURIComponent(f.worker_number!.trim())}?done=added`)
      return true
    }
  }

  const person = /^\/people\/([^/]+?)(?:\/(stop|return))?$/.exec(path)
  if (person) {
    mustBeStaff(c, 'The roster')
    const n = segment(person[1]!)
    const view = async (status: number, o: { error?: string; done?: string; values?: Record<string, string> } = {}) => {
      const [file] = await loadCertificationFiles(db, tenantId, { worker_numbers: [n] })
      if (!file) throw new HttpError(404, 'There is no such person on the roster.')
      const history = file.evidence
        .filter((e) => e.kind === 'service_stopped' || e.kind === 'service_returned')
        .sort((a, b) => (a.event_date < b.event_date ? 1 : -1))
        .map((e) => ({ kind: e.kind, on: e.event_date, program: e.program ?? null, summary: e.summary, by: e.recorded_by ?? '—' }))
      const by = p.vertical.certification_file?.returned_to_service_by
      const designations = await loadDesignations(db, tenantId)
      const canReturn = !by || designations.some((d) => by.includes(d.kind) && d.person_name === me && inForce(d, c.today))
      send(
        res,
        status,
        personPage(c.frame(file.worker.name, 'people'), {
          returnedBy: by ? by.map((k) => k.replaceAll('_', ' ')).join(' or ') : null,
          canReturn,
          file,
          standings: standingsOf(p, file, c.today),
          programs: p.vertical.certification_programs.map((x) => ({ id: x.id, title: x.title })),
          history,
          extra: decisionSectionFor(c, file, designations) + evidenceSectionFor(c, file, designations),
          values: { on: c.today, ...o.values },
          ...o,
        }),
      )
    }
    if (method === 'GET' && !person[2]) return (await view(200, { done: done(url) })), true
    if (method === 'POST' && person[2]) {
      const change = { worker_number: n, program: f.program || undefined, on: f.on ?? '', reason: f.reason ?? '', attestation: f.attest === 'yes' ? ATTEST.service : '', recorded_by: me }
      try {
        if (person[2] === 'stop') await stopFromService(db, p, change)
        else await returnToService(db, p, change)
      } catch (e) {
        return (await view(422, { error: (e as Error).message })), true
      }
      redirect(res, `/people/${encodeURIComponent(n)}?done=${person[2] === 'stop' ? 'stopped' : 'returned'}`)
      return true
    }
  }

  return false
}

function standingsOf(p: Platform, file: Awaited<ReturnType<typeof loadCertificationFiles>>[number], today: string): PersonStanding[] {
  return p.vertical.certification_programs.flatMap((program) =>
    programStandings(file, program, today, [], program.title).map((x) => ({
      title: `${program.title}${x.service_class ? `, ${program.service_classes.find((k) => k.id === x.service_class)?.title ?? x.service_class}` : ''}`,
      program: program.id,
      standing: x.out_of_service_since ? `stopped since ${x.out_of_service_since}` : x.standing,
      expires_on: x.certified?.expires_on ?? null,
      stopped: !!x.out_of_service_since,
    })),
  )
}

async function craneView(c: FieldContext, n: string, status: number, o: { error?: string; done?: string }): Promise<void> {
  const { db, p, s } = c
  const cfg = p.vertical.equipment_records!
  const tenantId = p.tenant.tenant_id
  const rows = await craneRows(c)
  const row = rows.find((r) => r.number === n)
  const [file] = await loadEquipmentFiles(db, tenantId, { equipment_numbers: [n] })
  if (!row || !file) throw new HttpError(404, 'There is no such crane on record.')
  const field = await loadFieldRecords(db, p, { readings_from: c.today })
  const designations = await loadDesignations(db, tenantId)
  send(
    c.res,
    status,
    cranePage(c.frame(n, 'cranes'), {
      row,
      file,
      cfg,
      tags: field.tags.filter((t) => t.equipment_number === n),
      limits: field.limits,
      readings: field.readings,
      photos: await photosOf(db, tenantId, n),
      kinds: c.staff ? cfg.inspections.filter((k) => appliesTo(k.applies_to, file.equipment.type)).map((k) => ({ id: k.id, title: k.title })) : [],
      canClear: c.staff && mayClearTags(cfg, s.account.display_name, c.today, designations),
      canSetLimit: c.staff,
      canPrint: c.staff,
      extra: (await mobileSectionsFor(c, n, file.equipment.type)) + assemblySectionFor(c, n, file),
      late: await lateEntries(db, tenantId),
      ...o,
    }),
  )
}
