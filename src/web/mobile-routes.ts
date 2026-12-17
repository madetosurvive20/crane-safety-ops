import { loadAssignments } from '../db/assignments.ts'
import { loadEquipmentFiles } from '../db/equipment.ts'
import { loadLiftRecords } from '../db/lifts.ts'
import { liftsOn } from '../equipment/lifts.ts'
import { inForce } from '../compliance/records.ts'
import { loadDesignations } from '../db/held.ts'
import { endSetup, faultStep, loadMobileRecords, recordFitment, recordSetup, reportFault } from '../db/mobile.ts'
import { devicesFor, fitmentOn, mayRecordRepairs, questionsFor, setUpAtSites, setupChecksFor, setupOn } from '../equipment/mobile.ts'
import { typeOf } from '../equipment/records.ts'
import { atClock } from '../export/dates.ts'
import type { FieldContext } from './field-routes.ts'
import { HttpError, redirect, send } from './http.ts'
import { type MobileSections, faultPage, fitmentPage, mobileSections, setupPage } from './mobile-pages.ts'

/**
 * The routes of the mobile crane screens. Each acts for the signed-in
 * account's company. Who may do what:
 *
 *   anyone signed in   record a set-up and its end, record a device not working
 *   manager, inspector record parts ordered and received; a repair, and a
 *                      survey of which devices a crane has, where the
 *                      account's person is designated to record repairs that
 *                      day (the rules check it again)
 */

const segment = (raw: string) => {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(404, 'There is no such page.')
  }
}
const craneHref = (n: string) => `/cranes/${encodeURIComponent(n)}`

async function crane(c: FieldContext, n: string) {
  const cfg = c.p.vertical.equipment_records!
  const [file] = await loadEquipmentFiles(c.db, c.p.tenant.tenant_id, { equipment_numbers: [n] })
  if (!file) throw new HttpError(404, 'There is no such crane on record.')
  return { number: n, type: file.equipment.type, type_title: typeOf(cfg, file.equipment.type)?.title ?? file.equipment.type }
}

/** The set-up and device sections of a crane's page, or '' where the crane has neither. */
export async function mobileSectionsFor(c: FieldContext, n: string, type: string): Promise<string> {
  const cfg = c.p.vertical.equipment_records!
  const setsUp = setUpAtSites(cfg, type)
  if (!setsUp && !(cfg.devices && devicesFor(cfg, type).length)) return ''
  const designations = c.staff ? await loadDesignations(c.db, c.p.tenant.tenant_id) : []
  const o: MobileSections = {
    crane: { number: n, type },
    cfg,
    mobile: await loadMobileRecords(c.db, c.p, { equipment_numbers: [n] }),
    today: c.today,
    setsUp,
    canStep: c.staff,
    canRepair: c.staff && mayRecordRepairs(cfg, c.s.account.display_name, c.today, designations),
  }
  return mobileSections(c.frame(n, 'cranes'), o)
}

export async function mobileRoute(c: FieldContext): Promise<boolean> {
  const { db, p, method, path, body, res } = c
  const cfg = p.vertical.equipment_records
  if (!cfg || (!cfg.setups && !cfg.devices)) return false
  const f = body.fields
  const me = c.s.account.display_name
  const tz = p.tenant.time_zone ?? 'UTC'

  // ── set-up ──────────────────────────────────────────────────────────────────
  // A figure left empty is not on record; anything else typed is held to the rules, so "abc" is refused, not dropped.
  const figure = (t: string | undefined) => (t?.trim() ? Number(t.trim().replaceAll(',', '')) : null)
  const setup = /^\/cranes\/([^/]+)\/setup$/.exec(path)
  if (setup && cfg.setups) {
    const info = await crane(c, segment(setup[1]!))
    if (!setUpAtSites(cfg, info.type)) throw new HttpError(404, `${info.type_title} is not set up at each site.`)
    const view = async (status: number, o: { error?: string; values?: Record<string, string> } = {}) => {
      const mobile = await loadMobileRecords(db, p, { equipment_numbers: [info.number] })
      const current = setupOn(mobile, info.number, c.today)
      const assigned = (await loadAssignments(db, p.tenant.tenant_id, { from: c.today, to: c.today })).find((a) => a.equipment_number === info.number && !a.cancelled && a.site)
      const plans = cfg.lift_planning ? liftsOn(await loadLiftRecords(db, p), info.number, c.today) : []
      send(res, status, setupPage(c.frame(`Set up ${info.number}`, 'cranes'), { crane: info, cfg, today: c.today, assignedSite: assigned?.site ?? null, current: current && !current.ended ? current : null, plans, ...o }))
    }
    if (method === 'GET') return (await view(200)), true
    if (method === 'POST') {
      try {
        const time = f.time?.trim()
        const when = time ? atClock(tz, c.today, time) : undefined
        if (when === null) throw new Error(`"${time}" is not a time written HH:MM. Nothing was recorded.`)
        if (f.attest !== 'yes') throw new Error('The set-up is recorded with the statement at the end ticked. Nothing was recorded.')
        await recordSetup(db, p, {
          equipment_number: info.number,
          site: f.site ?? '',
          set_up_at: when,
          set_up_by: f.set_up_by ?? '',
          support: f.support ?? '',
          mats: f.mats,
          counterweight_lb: figure(f.counterweight_lb),
          mat_length_ft: figure(f.mat_length_ft),
          mat_width_ft: figure(f.mat_width_ft),
          checks: setupChecksFor(cfg, info.type).map((x) => ({ id: x.id, met: f[`c_${x.id}`] === 'met' ? true : f[`c_${x.id}`] === 'not_met' ? false : null, note: f[`n_${x.id}`] })),
          note: f.note,
          recorded_by: me,
          now: c.now(),
        })
      } catch (e) {
        return (await view(422, { error: (e as Error).message, values: f })), true
      }
      redirect(res, `${craneHref(info.number)}?done=setup#setup`)
      return true
    }
  }

  const end = /^\/setups\/([0-9a-f-]{36})\/end$/.exec(path)
  if (method === 'POST' && end && cfg.setups) {
    const found = (await loadMobileRecords(db, p, { setup_id: end[1]! })).setups[0]
    if (!found) throw new HttpError(404, 'There is no such set-up.')
    try {
      await endSetup(db, p, { setup_id: found.id, ended_by: f.ended_by ?? '', note: f.note, recorded_by: me, now: c.now() })
    } catch (e) {
      redirect(res, `${craneHref(found.equipment_number)}?problem=${encodeURIComponent((e as Error).message)}#setup`)
      return true
    }
    redirect(res, `${craneHref(found.equipment_number)}?done=setup_ended#setup`)
    return true
  }

  // ── device faults ───────────────────────────────────────────────────────────
  const fault = /^\/cranes\/([^/]+)\/fault$/.exec(path)
  if (fault && cfg.devices) {
    const info = await crane(c, segment(fault[1]!))
    const fitment = fitmentOn(await loadMobileRecords(db, p, { equipment_numbers: [info.number] }), info.number, c.today)
    const view = (status: number, o: { error?: string; values?: Record<string, string> } = {}) =>
      send(res, status, faultPage(c.frame(`Device not working: ${info.number}`, 'cranes'), { crane: info, cfg, fitment, ...o }))
    if (method === 'GET') return view(200, { values: { device: c.url.searchParams.get('device') ?? '' } }), true
    if (method === 'POST') {
      try {
        await reportFault(db, p, { equipment_number: info.number, device: f.device ?? '', what: f.what ?? '', measures: f.measures, reported_by: f.reported_by ?? '', recorded_by: me, now: c.now() })
      } catch (e) {
        return view(422, { error: (e as Error).message, values: f }), true
      }
      redirect(res, `${craneHref(info.number)}?done=fault#devices`)
      return true
    }
  }

  // ── which devices a crane has ───────────────────────────────────────────────
  const survey = /^\/cranes\/([^/]+)\/devices$/.exec(path)
  if (survey && cfg.devices && (method === 'GET' || method === 'POST')) {
    if (!c.staff) throw new HttpError(403, 'Surveying the devices on a crane is for managers and inspectors.')
    const info = await crane(c, segment(survey[1]!))
    if (!devicesFor(cfg, info.type).length) throw new HttpError(404, `No devices are kept for a ${info.type_title.toLowerCase()}.`)
    const designations = await loadDesignations(db, p.tenant.tenant_id)
    const view = async (status: number, o: { error?: string; values?: Record<string, string> } = {}) => {
      const current = fitmentOn(await loadMobileRecords(db, p, { equipment_numbers: [info.number] }), info.number, c.today)
      send(res, status, fitmentPage(c.frame(`Devices on ${info.number}`, 'cranes'), { crane: info, cfg, today: c.today, current, canSurvey: mayRecordRepairs(cfg, me, c.today, designations), ...o }))
    }
    if (method === 'GET') return (await view(200)), true
    try {
      const yesNo = (x: string | undefined) => (x === 'yes' ? true : x === 'no' ? false : null)
      await recordFitment(db, p, {
        equipment_number: info.number,
        surveyed_on: c.today,
        surveyed_by: me,
        made: f.made?.trim() || null,
        answers: questionsFor(cfg, info.type).map((q) => ({ id: q.id, yes: yesNo(f[`q_${q.id}`]) })),
        devices: devicesFor(cfg, info.type).map((d) => ({ id: d.id, fitted: f[`d_${d.id}`] === 'fitted' ? true : f[`d_${d.id}`] === 'not_fitted' ? false : null })),
        note: f.note,
        attested: f.attest === 'yes',
        today: c.today,
        recorded_by: me,
      })
    } catch (e) {
      return (await view(422, { error: (e as Error).message, values: f })), true
    }
    redirect(res, `${craneHref(info.number)}?done=surveyed#devices`)
    return true
  }

  const step = /^\/faults\/([0-9a-f-]{36})\/step$/.exec(path)
  if (method === 'POST' && step && cfg.devices) {
    if (!c.staff) throw new HttpError(403, 'Recording parts and repairs is for managers and inspectors.')
    const found = (await loadMobileRecords(db, p, { fault_id: step[1]! })).faults[0]
    if (!found) throw new HttpError(404, 'There is no such device fault.')
    const designation = (await loadDesignations(db, p.tenant.tenant_id)).find((d) => cfg.devices!.repaired_by.includes(d.kind) && d.person_name === me && inForce(d, c.today))
    try {
      await faultStep(db, p, { fault_id: found.id, kind: f.kind ?? '', happened_on: f.happened_on ?? '', note: f.note ?? '', by_name: me, by_title: designation?.title ?? undefined, today: c.today, recorded_by: me })
    } catch (e) {
      redirect(res, `${craneHref(found.equipment_number)}?problem=${encodeURIComponent((e as Error).message)}#devices`)
      return true
    }
    redirect(res, `${craneHref(found.equipment_number)}?done=${f.kind === 'repaired' ? 'repaired' : 'step'}#devices`)
    return true
  }

  const show = /^\/faults\/([0-9a-f-]{36})$/.exec(path)
  if (method === 'GET' && show && cfg.devices) {
    const found = (await loadMobileRecords(db, p, { fault_id: show[1]! })).faults[0]
    if (!found) throw new HttpError(404, 'There is no such device fault.')
    redirect(res, `${craneHref(found.equipment_number)}#fault-${found.id}`)
    return true
  }
  return false
}
