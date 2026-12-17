import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client.ts'
import { assignCrane, loadBoard } from '../src/db/assignments.ts'
import { recordInspection } from '../src/db/equipment.ts'
import { clearTag, loadFieldRecords, loadPhoto, logWind, photosOf, setWindLimit, tagOut } from '../src/db/field.ts'
import * as held from '../src/db/held.ts'
import { addPerson, returnToService, stopFromService } from '../src/db/roster.ts'
import { seedDemo, seedSecondCompany } from '../src/demo/seed.ts'
import { photoProblems, photoType } from '../src/equipment/field.ts'
import { startOfDay } from '../src/export/dates.ts'
import { count, platformDb } from './db-support.ts'
import { boot } from './support.ts'

/**
 * Tags, wind and photos, on the fictional Pilot Lift & Rigging Co. Anyone may
 * tag a crane out of service; only a person designated to may take a tag off.
 * Wind is judged against the manufacturer's limit on record. Photos are kept
 * with the inspection or tag they were taken for, with their SHA-256.
 */

const SLOW = 120_000
const DAY = '2026-12-17'
const p = boot(JSON.parse(readFileSync('tenants/pilot-crane.json', 'utf8')))
const other = boot(JSON.parse(readFileSync('tenants/example-construction.json', 'utf8')))
const refused = (work: Promise<unknown>) => work.then(() => 'nothing refused it', (e: Error) => e.message)
const at = (hours: number, day = DAY) => new Date(startOfDay('America/Chicago', day).getTime() + hours * 3_600_000)
const NOW = at(9)
const signed = { attestation: 'I certify that this entry is true and that I made it.', recorded_by: 'Lou Competent' }

/** The first bytes of each kind of image, with some made-up bytes after them. */
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 1, 2, 3, 4])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
const WEBP = new TextEncoder().encode('RIFF\x10\x00\x00\x00WEBPVP8 ')
const HEIC = new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode('ftypheic'), 0, 0, 0, 0])

let db: Db
beforeAll(async () => {
  db = await platformDb()
  await seedDemo(db, p, DAY)
  await seedSecondCompany(db, other, DAY)
}, SLOW)
afterAll(() => db.close())

describe('a tag', () => {
  it('is put on by anyone, with a reason, and stops the crane whoever is assigned to it', async () => {
    expect(await refused(tagOut(db, p, { equipment_number: 'MC-204', reason: ' ', tagged_by: 'Morgan Operator', recorded_by: 'Morgan Operator', now: NOW }))).toBe(
      'A tag says why the crane is stopped. Nothing was recorded.',
    )
    expect(await refused(tagOut(db, p, { equipment_number: 'MC-999', reason: 'Leak.', tagged_by: 'Morgan Operator', recorded_by: 'Morgan Operator', now: NOW }))).toBe(
      'There is no crane "MC-999" on record. Nothing was recorded.',
    )
    expect(await refused(tagOut(db, p, { equipment_number: 'MC-204', reason: 'Leak.', tagged_by: 'Morgan Operator', recorded_by: 'Morgan Operator', tagged_at: at(12), now: NOW }))).toBe(
      'A tag is not put on in the future. Nothing was recorded.',
    )
    const before = await loadBoard(db, p, DAY)
    expect(before.cranes.find((c) => c.number === 'MC-204')!.standing.usable).toBe(true)

    await tagOut(db, p, { equipment_number: 'MC-204', reason: 'Outrigger pad cracked through.', tag_location: 'Cab controls', tagged_by: 'Morgan Operator', recorded_by: 'Morgan Operator', tagged_at: at(8.5), now: NOW, photos: [{ bytes: JPEG, caption: 'Rear left pad' }] })
    const board = await loadBoard(db, p, DAY)
    const mc = board.cranes.find((c) => c.number === 'MC-204')!
    expect(mc.standing.usable).toBe(false)
    expect(mc.tags.map((t) => t.reason)).toEqual(['Outrigger pad cracked through.'])
    expect(board.items.filter((i) => i.equipment_number === 'MC-204' && i.worker_number === null).map((i) => `${i.level}: ${i.text}`)).toEqual([
      'stop: MC-204 is assigned today (operator Morgan Operator, rigger Sky Hoister, rigger Casey Rigger) and is not to be used. Tagged out of service Dec 17, 2026, 08:30 AM CST by Morgan Operator: "Outrigger pad cracked through." (tag at Cab controls). Only a person designated to take tags off may remove it (29 CFR 1926.1417(f)).',
      'todo: MC-204: Monthly inspection due by 2026-12-20.',
      'todo: MC-204: Wind read Dec 17, 2026, 07:06 AM CST from a handheld anemometer: 22 mph gusting 26 mph, 87% of its limit of 30 mph (Example Cranes TS-40 load chart, wind notes, page 2); the company marks 80% and over as a caution.',
      'todo: MC-204: Hoist drum rotation indicator (where the operator cannot see the drum) not working since Dec 12, 2026, 08:00 AM CST (found by Morgan Operator): "The drum rotation indicator in the cab does not light". Temporary alternative measures: The operator watches the hoist drum in the cab mirror, and the signal person calls out drum movement on each lift. Parts ordered 2026-12-13, not yet received; it is repaired within 30 days of their arrival (29 CFR 1926.1416(e)(6) (Category II)).',
      'todo: MC-204: corrective action raised 2026-12-17 by Casey Rigger has no owner yet: "Two of the tag lines in the Riverside gang box are frayed".',
      'note: MC-204: critical lift today ("Rooftop air handling unit 1, set on its curb" at Riverside, 410 River Road (made up), 79.9% of the chart), planned by Lou Competent and approved by Sam Supervisor.',
    ])
    // The shift inspection is not asked for while the crane is not to be used.
    expect(mc.shift_inspected).toBeNull()
    // The board for the day before does not show a tag put on today.
    expect((await loadBoard(db, p, '2026-12-16')).cranes.find((c) => c.number === 'MC-204')!.tags).toEqual([])
  })

  it('comes off only when a person designated that day says what was done; the tag stays on record', async () => {
    const tag = (await loadFieldRecords(db, p)).tags.find((t) => t.equipment_number === 'MC-204' && !t.cleared)!
    expect(await refused(clearTag(db, p, { tag_id: tag.id, what_was_done: 'Looked fine to me.', cleared_by: 'Morgan Operator', recorded_by: 'Morgan Operator', now: at(10) }))).toBe(
      'A tag is taken off only by a person designated, on the day, as one of: qualified crane inspector or competent crane inspector, and Morgan Operator is not designated so on 2026-12-17 (29 CFR 1926.1417(f)). Nothing was recorded.',
    )
    expect(await refused(clearTag(db, p, { tag_id: tag.id, what_was_done: '', cleared_by: 'Pat Inspector', recorded_by: 'Pat Inspector', now: at(10) }))).toBe(
      'Taking a tag off says what was done about the reason it was put on. Nothing was recorded.',
    )
    expect(await refused(clearTag(db, p, { tag_id: '00000000-0000-0000-0000-000000000000', what_was_done: 'Fixed.', cleared_by: 'Pat Inspector', recorded_by: 'Pat Inspector', now: at(10) }))).toBe(
      'There is no such tag. Nothing was recorded.',
    )
    await clearTag(db, p, { tag_id: tag.id, what_was_done: 'Replaced the rear left outrigger pad with a new one from the yard.', cleared_by: 'Pat Inspector', cleared_by_title: 'Crane Inspector', recorded_by: 'Pat Inspector', now: at(10) })
    expect(await refused(clearTag(db, p, { tag_id: tag.id, what_was_done: 'Again.', cleared_by: 'Pat Inspector', recorded_by: 'Pat Inspector', now: at(11) }))).toBe(
      'That tag was already taken off, by Pat Inspector. Nothing was recorded.',
    )
    const after = (await loadFieldRecords(db, p)).tags.find((t) => t.id === tag.id)!
    expect(after.reason).toBe('Outrigger pad cracked through.')
    expect(after.cleared?.what_was_done).toBe('Replaced the rear left outrigger pad with a new one from the yard.')
    expect((await loadBoard(db, p, DAY)).cranes.find((c) => c.number === 'MC-204')!.standing.usable).toBe(true)
  })

  it('cannot be changed or deleted, nor its clearance, and both are sealed into the company\'s chain', async () => {
    for (const sql of ["update crane_tag set reason = 'x'", 'delete from crane_tag_clearance', "update wind_reading set speed_mph = 1", 'delete from record_photo']) {
      expect(await refused(held.asTenant(db, { tenant_id: 'pilot_lift' }, () => db.exec(sql)))).toMatch(/written once/)
    }
    const seal = await held.verifySeal(db, { tenant_id: 'pilot_lift' })
    expect(seal.problems).toEqual([])
  })
})

describe('wind', () => {
  it('is judged against the newest limit on record, from the latest reading of the day', async () => {
    const mc = async () => (await loadBoard(db, p, DAY)).cranes.find((c) => c.number === 'MC-310')!
    expect((await mc()).wind).toMatchObject({ level: null, latest: null })
    await logWind(db, p, { equipment_number: 'MC-310', read_at: at(8), speed_mph: 31, source: 'handheld', recorded_by: 'Riley Operator', now: NOW })
    const over = await mc()
    expect(over.wind.level).toBe('stop')
    expect(over.standing.blocks.map((b) => b.kind)).toEqual(['hazard', 'wind'])
    expect(over.standing.blocks[1]!.text).toBe(
      'Wind read Dec 17, 2026, 08:00 AM CST from a handheld anemometer: 31 mph, at or over its limit of 30 mph (Example Cranes TS-60 load chart, wind notes, page 2). It is not to be used until a reading under the limit is on record (the manufacturer\'s limit; 29 CFR 1926.1417(n) and, for tower cranes, 1926.1435(b)(4)(iii)).',
    )
    // A later, higher limit (a corrected figure from the manual) and a later, calmer reading.
    await setWindLimit(db, p, { equipment_number: 'MC-310', max_mph: 35, source: 'Example Cranes TS-60 operator manual, section 2.4 (corrected)', recorded_by: 'Sam Supervisor' })
    await logWind(db, p, { equipment_number: 'MC-310', read_at: at(8.5), speed_mph: 12, gust_mph: 15, source: 'crane_anemometer', recorded_by: 'Riley Operator', now: NOW })
    const calm = await mc()
    expect(calm.wind).toMatchObject({ level: null, limit: { max_mph: 35 }, latest: { speed_mph: 12, gust_mph: 15 } })
    expect(calm.standing.blocks.map((b) => b.kind)).toEqual(['hazard'])
  })

  it('cannot be judged without a limit, and says so', async () => {
    await logWind(db, other, { equipment_number: 'MC-11', read_at: at(7), speed_mph: 9, source: 'forecast', recorded_by: 'Kim Owner', now: NOW })
    const board = await loadBoard(db, other, DAY)
    expect(board.items.map((i) => i.text)).toContain(
      'MC-11: Wind read Dec 17, 2026, 07:00 AM CST from a forecast: 9 mph, and no wind limit is on record for this crane, so the reading cannot be judged against one (the manufacturer\'s limit; 29 CFR 1926.1417(n) and, for tower cranes, 1926.1435(b)(4)(iii)).',
    )
  })

  it('refuses a reading or a limit that is not a speed, a gust under the steady speed, or a limit with no source', async () => {
    expect(await refused(logWind(db, p, { equipment_number: 'TC-1', speed_mph: 20, gust_mph: 15, source: 'handheld', recorded_by: 'Lou Competent', now: NOW }))).toBe(
      'A gust is at least the steady speed, and under 250 miles per hour. Nothing was recorded.',
    )
    expect(await refused(logWind(db, p, { equipment_number: 'TC-1', speed_mph: -1, source: 'guess' as 'handheld', recorded_by: 'Lou Competent', now: NOW }))).toBe(
      'A wind speed is in miles per hour, 0 or more and under 250; a reading is from one of: crane_anemometer, handheld, forecast. Nothing was recorded.',
    )
    expect(await refused(setWindLimit(db, p, { equipment_number: 'TC-1', max_mph: 0, source: '', recorded_by: 'Sam Supervisor' }))).toBe(
      "A wind limit is a speed in miles per hour, more than 0 and under 200; a wind limit says where it comes from (the manufacturer's manual or load chart, and the page). Nothing was recorded.",
    )
  })
})

describe('photos', () => {
  it('are known by their first bytes, not by their name, and kept to 6 of at most 8 MB each', () => {
    expect([JPEG, PNG, WEBP, HEIC].map(photoType)).toEqual(['image/jpeg', 'image/png', 'image/webp', 'image/heic'])
    expect(photoType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull()
    expect(photoProblems([{ bytes: new TextEncoder().encode('MZ'), name: 'pad.jpg' }, { bytes: new Uint8Array(0) }, { bytes: new Uint8Array(8 * 1024 * 1024 + 1).fill(0xff) }])).toEqual([
      'photo 1 (pad.jpg) is not a JPEG, PNG, WebP or HEIC image',
      'photo 2 is empty',
      'photo 3 is 8.0 MB, over the 8 MB a photo may be',
    ])
    expect(photoProblems(Array.from({ length: 7 }, () => ({ bytes: JPEG })))).toEqual(['a record keeps at most 6 photos, and 7 were sent'])
  })

  it('are written with the inspection, in the same transaction, or not at all', async () => {
    const cfg = p.vertical.equipment_records!
    const items = cfg.inspections.find((k) => k.id === 'shift')!.items.filter((i) => !i.applies_to || i.applies_to.includes('tower_crane')).map((i) => ({ item: i.id, result: 'ok' as const }))
    const shift = { ...signed, equipment_number: 'TC-2', kind: 'shift', inspected_on: DAY, inspected_by: 'Lou Competent', inspector_title: 'Lift Supervisor', items }
    const photosBefore = await count(db, 'record_photo')
    const inspectionsBefore = await count(db, 'equipment_inspection')
    expect(await refused(recordInspection(db, p, { ...shift, photos: [{ bytes: new TextEncoder().encode('not a photo'), name: 'hook.jpg' }] }))).toBe(
      'Photo 1 (hook.jpg) is not a JPEG, PNG, WebP or HEIC image. Nothing was recorded.',
    )
    expect([await count(db, 'record_photo'), await count(db, 'equipment_inspection')]).toEqual([photosBefore, inspectionsBefore])

    const id = await recordInspection(db, p, { ...shift, photos: [{ bytes: PNG, caption: 'Hook latch' }, { bytes: HEIC }] })
    const photos = (await photosOf(db, 'pilot_lift', 'TC-2')).filter((x) => x.inspection_id === id)
    expect(photos.map((x) => [x.content_type, x.byte_size, x.caption])).toEqual([
      ['image/png', PNG.length, 'Hook latch'],
      ['image/heic', HEIC.length, null],
    ])
    const one = await loadPhoto(db, 'pilot_lift', photos[0]!.id)
    expect(Buffer.from(one!.content).equals(Buffer.from(PNG))).toBe(true)
    expect(one!.sha256).toBe(createHash('sha256').update(PNG).digest('hex'))
    // Another company cannot read it, even knowing its id.
    expect(await loadPhoto(db, 'example_contractor', photos[0]!.id)).toBeNull()
    expect(await loadPhoto(db, 'pilot_lift', 'not-an-id')).toBeNull()
  })
})

describe('the roster', () => {
  it('takes a new person once, with a certification file', async () => {
    await addPerson(db, p, { worker_number: 'E-300', display_name: 'Quinn Newhire', hire_date: '2026-12-01', recorded_by: 'Sam Supervisor' })
    expect(await refused(addPerson(db, p, { worker_number: 'E-300', display_name: 'Someone Else', recorded_by: 'Sam Supervisor' }))).toBe('Someone numbered "E-300" is already on the roster. Nothing was recorded.')
    expect(await refused(addPerson(db, p, { worker_number: 'no spaces allowed', display_name: '', recorded_by: 'Sam Supervisor' }))).toBe(
      'A roster number is 1 to 40 letters, digits, dots, dashes or underscores; a person on the roster has a name. Nothing was recorded.',
    )
    const [file] = await held.loadCertificationFiles(db, 'pilot_lift', { worker_numbers: ['E-300'] })
    expect(file!.worker.name).toBe('Quinn Newhire')
  })

  it('stops a person from service, which every check sees, and returns them with a reason', async () => {
    const assign = () => assignCrane(db, p, { work_date: '2026-12-18', equipment_number: 'MC-204', worker_number: 'E-207', role: 'operator', recorded_by: 'Sam Supervisor' })
    expect(await refused(stopFromService(db, p, { worker_number: 'E-207', on: DAY, reason: '', attestation: signed.attestation, recorded_by: 'Sam Supervisor' }))).toBe(
      'Stopping a person from service says why. Nothing was recorded.',
    )
    await stopFromService(db, p, { worker_number: 'E-207', program: 'crane_operator', on: DAY, reason: 'Pending a post-incident drug test.', attestation: signed.attestation, recorded_by: 'Sam Supervisor' })
    expect(await refused(assign())).toBe(
      'Riley Operator (E-207) cannot be assigned as operator on MC-204: stopped from Crane operator service since 2026-12-17. Nothing was recorded.',
    )
    // Only a person designated to return people to service may do so: here, the person who signs certifications.
    expect(await refused(returnToService(db, p, { worker_number: 'E-207', program: 'crane_operator', on: '2026-12-18', reason: 'Test result negative.', attestation: signed.attestation, recorded_by: 'Pat Inspector' }))).toBe(
      'A person is returned to service only by a person designated, on the day, as one of: certificate signer, and Pat Inspector is not designated so on 2026-12-18. Nothing was recorded.',
    )
    expect(await refused(assign())).toMatch(/stopped from Crane operator service since 2026-12-17/)
    await returnToService(db, p, { worker_number: 'E-207', program: 'crane_operator', on: '2026-12-18', reason: 'Test result negative.', attestation: signed.attestation, recorded_by: 'Sam Supervisor' })
    expect(await assign()).toMatch(/^[0-9a-f-]{36}$/)
  })
})
