# Crane Safety Ops

Safety records and daily tools for crane companies, built for two people: the safety inspector and
the manager.

The rule it is built on: **the software advises, the rules decide, a person signs.** No part of
it, AI included, clears a crane, certifies a person, approves a lift or sets aside a refusal.

- Safety numbers come from fixed rules, and each result shows the record and the rule it came
  from. No guesses and no hidden scores.
- Mobile cranes are set up and checked at each site, and safety devices and operational aids
  that stop working are tracked to repair within the federal windows.
- AI explains the risk ranking with links to the records, suggests better routes, crews and
  booking dates, reads load charts from photos, answers questions from the records, and
  drafts. It never makes a safety decision, and everything it says is kept on record.
- Every record is written once and sealed into the company's hash chain. A correction is a
  later record, and the original stays as it was.
- Each company's records are walled off from every other company's by the database's own
  row rules, not only by the app.

All names, companies and numbers in this repository are made up.

## What works today

### The morning board

For one day, each crane and the people assigned to it, checked against the records as they
stand that morning. Lines are grouped, most serious first:

| Group | What puts a line there |
|---|---|
| **Stop**: not to work until put right | A tag on a crane. Wind at or over the crane's limit. An open hazard on a crane. A monthly or annual inspection overdue or never recorded. A crane assigned today that is not to be used. A person assigned to a role they are not certified for, on that type of crane, that day: expired, suspended, stopped from service, or owing retraining. A check a certification rests on (the evaluation, practical test or training) that is past the interval for doing it again, or not on file at all: every program's, the forklift's by rule and the rest by company procedure. |
| **To do** | Today's shift inspection is not yet recorded for a crane that is assigned. An inspection is due within 7 days. An assigned person's certification expires within 30 days. Wind at 80% or more of the limit, or a reading for a crane with no limit on record. No lift briefing yet today at a crane that is assigned and in service, or an assigned person who has not signed in to it. A corrective action with no owner, or past its due date. |
| **Worth knowing** | A deficiency being watched from one inspection to the next. A sign-in to a lift briefing that was refused. A corrective action due within 3 days. A check due again within 30 days. |

Below that are cards for each crane: in service, not to be used, or down in the yard; up or
down for cranes that are erected; the shift, monthly and annual inspections; open and watched
deficiencies; and each assigned person with a ✓ or ✕ and the reason. After the cards comes a
list of everyone whose certification for a crane role runs out within 30 days, and a list
headed **Checks due again**: everyone active, assigned today or not, whose certification for a
crane role is current but rests on a check that is due within 30 days or already past due, with the date it was last
done, the date it was due, and the rule for how often.

**How often each check is done again.** A certification can be current, by its end date, on an
evaluation that is years old. Each program's configuration (`refresh` on a requirement in
`verticals/construction.json`) says how often the check it rests on is done again and on what
authority:

| Program | Check | Every | Authority | Past due is |
|---|---|---|---|---|
| Powered industrial truck operator | Evaluation in the workplace | 3 years | 29 CFR 1910.178(l)(4)(iii) | Stop |
| Crane operator | Employer's evaluation on the type | 3 years | Company procedure (1926.1427 leaves the interval to the employer) | Stop |
| Qualified rigger | Practical demonstration | 3 years | Company procedure | Stop |
| A/D director | Assessment to direct the work | 3 years | Company procedure | Stop |
| Signal person | Practical test | 3 years | Company procedure | Stop |
| Fall protection | Training | 3 years | Company procedure (1926.503(c) also calls for retraining whenever there is reason to believe it is needed) | Stop |

The intervals marked company procedure are the company's to set: change `every_days` in the
configuration. `stops: true` makes a past-due check stop the person from working; every
interval shipped stops. Leave it out (or set it false) for one the company wants only flagged:
the board then shows it as a to-do.

**A stop is a stop everywhere.** A check past an interval that stops work, or never on file, is
part of the person check that every screen and record uses (`notCertified` in
`src/equipment/records.ts`). So the person cannot be assigned to the role past the due date
("Riley Operator (E-207) cannot be assigned as operator on MC-204: the last evaluation … was due
again 2026-12-24 …. Nothing was recorded."). A person already assigned for that day is a stop on
the board and ✕ on the crane card, and the lift briefing refuses their sign-in. Before the due
date, the board says so: "After 2026-12-24 Riley Operator cannot be assigned as operator until
it is done again." Recording a new passing evaluation, on the same type of crane, lifts it.

29 CFR 1926.1427(f)(6) requires the employer to document each operator's evaluation. For an
operator employed before December 10, 2018, (f)(2) lets the employer rely on its earlier
assessment, but the document must give the date of that determination and the equipment. With
no evaluation on file there is nothing to show, so it is a stop too. Enter an earlier
determination as an evaluation dated on the day it was made. Under a three-year interval, one
made before 2018 is long past due, so the operator is evaluated again before being assigned.

The board counts only passing checks of the right kind, on the same type of crane where the
program asks for that. The rules are `refreshesDue` and `refreshStops` in
`src/certification/requirements.ts`.

The board is `src/equipment/board.ts`. It reuses the crane and certification rules already in
`src/equipment/records.ts` and `src/certification/standing.ts`.

### The daily crane assignment

Who works which crane on which day, and in which role: operator, rigger, signal person or A/D
director. The roles, and the certification program and class each one needs, are set in
`verticals/construction.json` under `equipment_records.assignments`. An operator needs the
operator class for that crane's type. An A/D director needs the director class that covers it.

- An assignment is **refused**, and nothing is written, if the person isn't certified for that
  role on that type of crane on that day.
- A crane that is out of service **may** be assigned, because it may be repaired by then. The
  board shows it as a stop until it is.
- To take an assignment back, you add a **cancellation** that says why. The assignment itself
  stays on record.

Both records are write-once and sealed (migration `0008_crane_assignments`).

### Field tools

Built to be used on a phone, with gloves, outside.

- **Tag out.** Anyone signed in, crew included, can tag a crane out of service. A tag needs a
  reason; where the tag hangs and photos are optional. While the tag is on, the crane is a stop
  on the board, whoever is assigned to it. Only a person designated that day as a qualified or
  competent crane inspector can take the tag off, and they have to say what was done. The
  configuration sets who that is (`equipment_records.tags.cleared_by`). The tag and the
  clearance both stay on record.
- **Wind log.** Each crane has the manufacturer's wind limit on record, with where the number
  comes from. A new limit replaces the old one, and the old one stays on record. Readings come
  from the crane's anemometer, a handheld one, or a forecast. The latest reading of the day is
  compared to the limit, using the higher of the steady wind and the gusts:
  - at or over the limit, the crane is a stop;
  - at 80% or more of the limit, it is a caution (the share is set in `equipment_records.wind`);
  - with no limit on record, the reading can't be judged, and the board says so.
- **Inspections on the phone, with photos.** The form is built from the inspection kind's
  configured items. Every item needs an answer (OK, deficiency, or does not apply), and none is
  chosen in advance. Each deficiency needs a description and a decision, from the options that
  kind of inspection allows. Watched deficiencies have to be checked again, and the inspector
  says whether to keep watching or call it a hazard now. Corrections and load tests are asked
  for where the kind has them. The inspector's name comes from the sign-in. If they are not
  designated for this kind of inspection today, the form says so up front, and the record is
  refused if they send it anyway.
- **Photos.** Up to 6 per inspection or tag, at most 8 MB each. The type is read from the file
  itself, not its name: JPEG, PNG, WebP or HEIC. Each photo is kept with its SHA-256, inside the
  same transaction as its record. A refused record keeps no photos. A photo is served only to
  accounts of its own company.
- **Registering a crane** (managers), with its wind limit.
- **The roster** (managers and inspectors). It shows each person's certification standing.
  Managers add people. Managers and inspectors can stop a person from service, with a reason
  and a signed statement. Only a person designated that day as one of the kinds in
  `certification_file.returned_to_service_by` can return them; for construction, that is the
  person who signs certifications. Anyone may stop; only a designated person may let back.

**Stopped means stopped everywhere.** While a person is stopped from service:
- assignments for them are refused;
- no certificate is issued to them;
- no certificate card is printed for them;
until a return to service is on record.

Tags, clearances, wind limits, readings and photos are write-once and sealed (migration
`0010_field_records`). Rules are in `src/equipment/field.ts`, storage in `src/db/field.ts`,
`src/db/photos.ts` and `src/db/roster.ts`.

### Lift planning

The working for every number is shown on the page, line by line, with the record or rule it
comes from. Office staff plan lifts; anyone signed in, crew included, can read the plans.

- **Load charts.** A manager or inspector enters a crane's chart for one configuration (for
  example: main boom, full counterweight, outriggers fully extended, 360°). Each row is a boom
  length, a radius and a rated capacity, typed or pasted three numbers to a line. The app refuses
  rows that can't be right: duplicates, numbers out of range, and a capacity that rises as the
  radius grows (that is almost always a typing error).
- **A second person checks every chart.** A chart can't be used until someone other than the
  person who entered it, designated that day as a lift plan approver or a qualified crane
  inspector, has compared it to the manufacturer's chart and recorded "matches". If it doesn't
  match, they say how, and the chart can't be used. Charts that the AI will read from a photo
  (to come) go through the same check.
- **No guessing between rows.** The chart is never interpolated. A radius between two rows is
  read at the next radius out. A boom length between two lengths is read at both, and the lower
  capacity is used. A boom or radius off the chart is refused.
- **Load share.** The total load is the load, the rigging, the hook block, and anything else
  the manufacturer's chart says to count (a stowed jib, for example). Shares are rounded up to the next
  0.1%, never down. Over 100% of the chart is refused, and nothing is recorded.
- **Critical lifts.** A lift is critical if it is at or over the company's share of the chart
  (75% in the construction configuration), hoists people, uses more than one crane, or has power
  lines in reach. Each trigger can be turned on or off in `equipment_records.lift_planning.critical`.
  A lift hoisting people is refused over 50% of the chart.
- **Approval.** A critical lift needs an approval on record before it happens. The approver must
  be designated that day as a lift plan approver, and can't be the person who planned it. Until
  the approval is recorded, the lift is a **stop** on the morning board. An approved critical
  lift is a note on the board, with who planned it and who approved it.
- **Ground bearing.** The pressure under the outrigger or track is compared with what the ground
  can take. The mat size and the allowable pressure are required, along with where that number
  comes from (a geotechnical report, the site's engineer). The outrigger load comes from the
  manufacturer's figure where there is one. Otherwise the app uses a rough rule of thumb (75% of
  crane plus load on one outrigger) and says plainly that it is an estimate. Crawler cranes need
  the manufacturer's figure. Over 100% of the allowable pressure is refused; 80% or more is a
  caution.
- **Power lines.** The planner says which applies: no line in reach, the line is de-energized
  and grounded (confirmed by the utility), a fixed clearance, or the Table A distance for the
  voltage. Under the fixed-clearance option, the app requires 20 ft only when the voltage is
  350 kV or less and the utility has confirmed it, and 50 ft otherwise. Under Table A, the app
  requires the voltage and the utility's confirmation, and refuses anything over 1,000 kV. The
  measured closest approach must be at least the required distance. Any option except "no line
  in reach" makes the lift critical.
- **Preview first.** A plan can be previewed with all its working before it is recorded. A
  refused plan shows the working and why it was refused, and nothing is written.

Charts, chart rows, checks, plans and approvals are write-once and sealed (migration
`0011_lift_planning`). Each record keeps when it was made, and the app refuses a check timed
before its chart was entered, or an approval timed before its plan was made. The math is in
`src/equipment/lifts.ts` (no database), and storage is in `src/db/lifts.ts`.

### Lift briefings

A lift briefing is held at each crane assigned today, before its first lift, with everyone
working it. It is the tailgate meeting, kept as a record.

- **Who leads it.** A person designated that day as a lift plan approver or a crane inspector,
  or a person assigned to the crane that day who is still cleared for that work. A person
  assigned to the crane but stopped from service, or whose certification has lapsed, does not
  lead its briefing.
- **What it covers.** The leader answers every topic in the company's list as covered or not
  applicable; nothing is pre-filled. Some topics can't be marked "not applicable": the lift
  itself and the ground when a lift is planned on the crane that day, power lines when a
  planned lift has a line in reach, and hoisting people when a planned lift hoists people. The
  lifts planned on the crane that day are linked to the briefing.
- **Signing in.** Each person signs in from their own phone, or the leader signs them in. The
  record says which. Anyone signing in for a role on the crane (operator, rigger, signal person)
  is checked as an assignment is: on the roster, certified for that role on that type of crane
  that day, and assigned to it. Others (a worker in the swing area, a person to be hoisted) give
  their employer.
- **Refusals stay on record.** A sign-in the rules refuse is not taken, and the refusal, with
  its reasons, is recorded and shown on the briefing, on the person's *My day* and on the board.
  A sign-in with a mistake in it (no role, the statement not confirmed, a second sign-in for the
  same person) writes nothing.
- **On the board.** A crane assigned and in service with no briefing yet is a to-do. So is
  every assigned person, cleared for their role, who has not signed in.

### Corrective actions

One list of everything that needs putting right, from finding to verified fix.

- **Where they come from.** An inspection deficiency, a tag, a briefing, a lift plan, or
  something seen on site. For staff, the tracker lists every open deficiency and tag that no
  action covers yet, with a button to raise one; the crane comes from the source.
- **Who does what.** Anyone signed in, crew included, can report something. A manager or
  inspector gives it an owner, a due date and what is to be done. The owner, or a manager or
  inspector, adds progress notes and marks it done. Moving a due date needs a reason, and each
  move stays on the history and is counted on the board.
- **Verified by a second person.** An action is closed only when someone designated as a crane
  inspector or lift plan approver, other than the person who marked it done, verifies it. If it
  isn't put right, they reopen it. Cancelling an action also needs a designated person and a
  reason.
- **An action does not stop a crane.** A crane that is not safe to use is tagged out; the tag
  is what stops it. An overdue action is a to-do on the board.

Briefings, sign-ins, refusals, actions and their updates are write-once and sealed (migration
`0012_briefings_and_actions`). The rules are in `src/equipment/briefings.ts` and
`src/equipment/actions.ts` (no database), and storage is in `src/db/briefings.ts` and
`src/db/actions.ts`.

**Photos.** Up to six photos (JPEG, PNG, WebP or HEIC, 8 MB each, checked by their first
bytes, not their name) can go with an action when it is raised, and with each progress
note, "done", verification or reopening. A due-date move takes none: photos are kept with the
work. They appear on the history under the step they came with, are served only to people
signed in to the same company, and are written once and sealed (migration
`0019_action_photos`). They are in their own table, not new columns on actions or updates,
because a seal is a hash of the whole record and adding columns would break the seals
already made. The database also refuses a photo whose update belongs to another action. The
verifier is told how many photos were kept with the work, and that a photo supports a
verification, it is not one: they look at the work itself. Photos are optional, and the time
on each is when it was entered, not when it was taken. The records export includes them.

### Mobile cranes: set-up at the site, and devices that stop working

A mobile crane moves from site to site. Two records follow it.

**Set-up at each site.** Before a mobile crane is used at the site it is assigned to, someone
records how it was set up: where, when, by whom, what it stands on (outriggers fully or partly
extended, on rubber, on crawlers), the mats or cribbing, and each check answered *met* or
*not met*:

| Check | Cited |
|---|---|
| Hazards beneath the set-up area (voids, tanks, utilities) identified by the controlling entity | 1926.1402(e) |
| Ground firm, drained and graded enough to carry the crane and its blocking | 1926.1402(b) |
| Mats, blocking or cribbing of the size and condition the manufacturer asks | 1926.1402(b); the manufacturer |
| Outriggers or stabilizers set as the load chart says, pins in, floats down (cranes with outriggers) | 1926.1404(q) |
| Level within the manufacturer's tolerance | 1926.1415(a)(1); the manufacturer |
| Counterweight as the load chart for this configuration says | the manufacturer; 1926.1417(a) |
| Power lines within the work zone identified, and the clearance planned | 1926.1408 |
| Swing radius of the counterweight barricaded or marked | 1926.1424(a)(2) |

What the board does with it:

- **Assigned, no set-up at that site:** a to-do on the board, the same as a missing shift
  inspection. It also counts on the risk score.
- **Set up at a different site from today's assignment:** a to-do.
- **A check not met:** the crane **stops**. It is not used on that set-up, whatever else is
  in order, until it is set up again with the check met. A check not met is *recorded*, not
  refused: that is what the record is for, and it needs a note saying what was seen.
- **Moving the crane:** the set-up in place is ended (rigged down or moved) before a new one is
  recorded. Two set-ups in place at once are refused.

**Safety devices and operational aids.** Anyone signed in can record that a device on a crane
does not work. The list of devices is configured for each type of crane:

- **Safety devices (1926.1415):** level indicator, boom stops and jib stops (lattice booms),
  foot-pedal brake locks, check valves on hydraulic outrigger jacks, and the horn. One that
  does not work **stops the crane** until the repair is recorded.
- **Operational aids (1926.1416):**
  - *Category I* (anti two-block device, boom hoist limiting device, luffing jib limiting
    device): repaired within **7 days**.
  - *Category II* (boom angle or radius indicator, jib angle indicator on a luffing jib,
    boom length indicator, load weighing/rated capacity indicator, and on cranes made after
    November 8, 2011 the outrigger position sensor and, where the operator cannot see the
    drum, the drum rotation indicator): repaired within **30 days**.
  - Recording an aid that does not work requires the **temporary alternative measures** in
    use. Within its window it is a to-do on the board, with the days left.
  - Where parts were ordered within 7 days of the fault and have not come by the end of the
    window, the crane is shown as **waiting on parts**, not past due. Once they arrive, the
    repair is due by the later of the original window and **7 days after they arrive** (the
    7 days is set in `devices.after_parts_days`). The rule does not restart the full 30 days
    on arrival.
  - Past the window, the board shows the configured level. This company has it set to
    **stop**.
- **Tower cranes have their own list (1926.1435(d) and (e)),** which takes the place of
  1926.1415 and 1926.1416 for them:
  - *Safety devices:* boom stops and jib stops (luffing boom), travel rail end stops and rail
    clamps (rail-mounted), check valves on load-supporting hydraulic cylinders, the hydraulic
    pressure limiting device, the hoist, swing, trolley and rail travel brakes, deadman or
    forced-neutral-return controls, the emergency stop switch, and trolley end stops. One that
    does not work **stops the crane**. The tower crane rule allows no alternative measures for
    them.
  - *Category I aids (7 days):* trolley travel limiting, boom hoist limiting, anti two-block,
    hoist drum lower limiting, load moment limiting, hoist line pull limiting, rail travel
    limiting, and boom hoist drum positive locking.
  - *Category II aids (30 days):* boom angle or hook radius indicator, trolley travel, boom
    hoist and load hoist deceleration devices, wind speed indicator, and load indicating device.
  - Items marked *(luffing boom)* or *(rail-mounted)* apply only to a crane built that way. The
    person recording the fault picks from the whole tower crane list; a mobile crane's device
    is refused on a tower crane, and the other way round.
- **The repair** is recorded only by a person designated, on that day, as a qualified or
  competent crane inspector. Managers and inspectors record parts ordered and received. Every
  step stays on the fault's history.

Both feed the morning board, the risk score (five new factors: no set-up, a check not met, a
safety device out, an aid out, an aid past its window), the AI advisor's records, and the
crane's printed file. The file has two new sections, each set-up with every check and each
fault with every step, and *Where it stands* takes them into account.

Choices that are the made-up company's own, not the federal rule:

- stopping a crane once an aid's window has passed (`devices.overdue: "stop"`; `"todo"` is the
  other setting);
- who may record a repair;
- the list of set-up checks.

Set-ups, their ends, faults and their steps are write-once and sealed (migration
`0014_setups_and_devices`). The rules are in `src/equipment/mobile.ts` (no database), and
storage is in `src/db/mobile.ts`.

### Set-up from a lift plan

A load chart holds for one configuration: how the crane stands, and the counterweight it
carries. A lift plan's capacity and ground figures hold only for the set-up they were worked
out on. So a plan for a crane that is set up at each site records the set-up its chart was
read for, and the set-up recorded at the site is held to it on the day of the lift.

- **In the plan.** The planner chooses how the crane is to be set up (outriggers fully or
  partly extended, on crawlers, on rubber) and gives the counterweight in pounds, as the load
  chart for that configuration says. The mat size is already in the plan's ground working. A
  plan whose support doesn't match the ground working (crawlers chosen, outrigger loads used)
  is refused. The plan page shows the set-up in its working, line by line.
- **At the site.** The set-up record also takes the counterweight in place and the mat under
  the most loaded support. The set-up form lists the lifts planned on that crane today, with
  the support, counterweight and mats each plan asks for, so the person setting up sees the
  plan before they record.
- **On the board.** For each lift planned today, the plan is compared with the set-up in place
  at the end of that day:
  - a different support, a different counterweight, or mats smaller in area than the plan's:
    the lift is a **stop**. The line says what differs, recomputes the ground pressure on the
    smaller mats, and says to set the crane up as planned or plan the lift again for this
    set-up;
  - a figure not on record (no set-up yet, no counterweight in the plan or the set-up, no mat
    size): a **to-do**, checked before the lift is made. Set
    `equipment_records.lift_planning.set_up_as_planned.missing` to `stop` to make these stops;
  - a set-up recorded under a site written differently from the plan's: a **to-do** to confirm
    it is the same place. Sites are free text, so the app doesn't decide this on its own.
- **On the plan page.** A card, "Set-up at the site", says "Set up as planned" or shows the
  same stop or to-do, with a link to record the set-up.
- **In the records export.** Each set-up in the equipment file gives its counterweight and mat
  size, or says they are not on record.

The figures are kept in their own write-once, sealed table (migration `0018_setup_figures`),
not as new columns on the set-up record. A seal is a hash of the whole record, so adding
columns to set-ups already sealed would break their seals. Set-ups recorded before 0018 have
no figures; a lift planned on one is a to-do until the crane is set up again. The comparison
is in `setupAgainstPlan` in `src/equipment/lifts.ts`.

### Which devices each crane has, and what the rules require of it

The rules do not ask the same devices of every crane. They depend on how the crane is built
and when it was made. A **survey of the devices** records both. It is made from the crane's
page (**Survey its devices**) by a person designated, on that day, to record repairs:

- **when it was made:** a year (`2008`), a month (`2016-04`) or a day;
- a **yes or no** to each question about how it is built, asked only of its type: foot
  pedal brakes, hydraulic outrigger jacks, outriggers, a jib, a luffing jib, a hoist drum the
  operator cannot see, rated capacity over 6,000 lb, capacity independent of boom length, a
  load hoist (articulating cranes), work only of the kinds excepted for lattice cranes
  (dragline, clamshell, magnet, drop ball, container handling, concrete bucket, pile
  driving, or marine work that hoists no people); for tower cranes a luffing boom, a jib on
  it, a trolley, rails, a hydraulic system and load-supporting cylinders;
- **fitted or not fitted** for each device that is on a crane of that build, and a ticked
  statement that this is what the surveyor found.

From those answers the configuration says which devices the rules require:

| Device | Required on | Cited |
|---|---|---|
| Boom hoist limiting device | equipment made after December 16, 1969 | 1926.1416(d)(1) |
| Anti two-block device | telescopic cranes made after February 28, 1992; lattice cranes made after that date, unless used only for the excepted work; articulating cranes made after December 31, 1999 with a load hoist | 1926.1416(d)(3) |
| Boom length indicator | unless rated capacity is independent of boom length | 1926.1416(e)(3) |
| Load weighing or rated capacity indicator | made after March 29, 2003 with rated capacity over 6,000 lb; articulating cranes made after November 8, 2011 | 1926.1416(e)(4) |
| Outrigger position sensor, drum rotation indicator | made after November 8, 2011 (and with outriggers, or a drum out of sight) | 1926.1416(e)(5) |
| Luffing jib limiting device, jib angle indicator | a luffing jib | 1926.1416(d)(2), (e)(2) |
| Tower crane hoist drum lower limit, load indicating device | made after November 8, 2011 | 1926.1435(e)(5)(iv), (e)(6)(vi) |
| Tower crane boom angle or hook radius indicator | a luffing boom; a hammerhead made after November 8, 2011 | 1926.1435(e)(6)(i) |

What the board does with it:

- **Required, recorded as not fitted:** the crane **stops** until a survey records it fitted.
  The alternative measures in 1926.1416 are for an aid that is *not working properly*, not for
  one that was never there, and 1926.1415(b) and the tower crane rule allow none for safety
  devices.
- **Not required, not fitted:** a note, with what the rule says instead (for a boom hoist
  limiting device on a crane made before 1970, the measures 1926.1416(d)(1) names).
- **Unknown age read cautiously.** A crane surveyed without a date is held to the newest
  rule, and the line says so. A year is read as December 31 of that year and a month as its
  last day, so a crane "made in 2011" is read as possibly made after November 8, 2011.
- **No survey:** a to-do (`devices.fitment_missing`; `"stop"` and `"note"` are the other
  settings). The records cannot show that the crane has what the rules require.
- **A fault on a device the survey says the crane does not have:** the fault line says one
  of the two records is wrong, and the crane is surveyed again.

The fault form offers only the devices on that crane, by its latest survey, and keeps the
rest in a separate group, *Not on this crane*, to be chosen only if the survey is wrong. A
new survey never replaces the old one; both stay on record and on the crane's printed file.
Surveys are write-once and sealed (migration `0017_device_fitment`).

The questions are the surveyor's answers. The platform cannot see the crane, so a wrong
answer (a crane said to do only excepted work, a wrong year) gives a wrong requirement.

### Designations: who may do what only a named person may do

Every rule above that asks for "a person designated that day" reads one list: the
company's designations. The **Designations** screen (managers and inspectors; managers
write) is that list.

- **Each kind on one card.** What the kind is called, who may hold it (the definition in the
  rule, such as a *qualified person* or a *competent person* under 1926.1401, or the company's
  own procedure), and what it lets the person do. That last list is read from the same
  configuration the rules read, so the screen cannot say one thing while the rules do another.
  Then who holds it today, with the basis, who recorded it and when, and the ones that ended.
- **What nobody can do today.** Where no one holds any of the kinds a rule accepts, the screen
  says what cannot be done in the app until someone is designated: "Approve critical lift plans:
  needs a Lift plan approver". A rule that takes either of two kinds is counted as covered when
  either is held. A lift briefing is never listed, since a person assigned to the crane may
  lead it.
- **Designating someone.** The kind, the person (an account holder, or a name typed for
  someone without an account), their job title, the day it takes effect, and the **basis**:
  the training, certificate, experience or authority that makes the person fit for it. The
  basis is required. For a qualified or competent person it is the company's record of why it
  decided the person meets the definition. The manager ticks a statement that they are
  authorized to make the designation and that the basis is true.
- **Refused:** no kind, no person, no date, no basis; a kind the company does not make; the
  same person designated the same kind twice at once (names compared without regard to case
  or spacing); an account that is not one of the company's.
- **Ending one.** An end is a record of its own: the day and the reason, with the same kind of
  statement ticked. The day is **today or later, never earlier**, and not before the
  designation took effect. A designation cannot be ended twice.
- **Written after the day it took effect.** A designation may take effect on an earlier day
  than the day it is written, for example one made on paper before the company used this app.
  The screen shows the gap ("Written 16 days after it took effect").
- **No account, no action in the app.** The rules match the name a person signs in with. A
  person designated without an account is on the record and printed on the certification list,
  but cannot inspect, take a tag off or approve a lift here until they have one. The screen
  marks them.
- **One name, one person.** Because the rules match by name, a name belongs to one person
  (migration `0016_names_and_evidence`):
  - No two accounts of a company have the same name, open or closed, with letter case and
    spacing ignored. The database refuses a second one, and the migration stops, naming
    them, on a company that already has two.
  - An account's name is never changed. The database refuses the change. A person who changes
    their name gets a new account, so their old records still name the old account.
  - A new account cannot take a name that a designation already gives someone without an
    account, unless whoever makes it confirms it is that same person (`--same-person` on the
    account command). Otherwise someone else with the same name would inherit the
    designation.
  - A name typed on the designate form that belongs to a closed account is refused.
- **A second manager when there is one.** A manager does not designate themselves while the
  company has another manager. The screen names who to ask, so two people stand behind it.
  When a manager is the only one, as in a small company, they may, and the record shows it
  was "of themselves".
- **The papers behind it.** A designation can carry the certificate, card or letter it rests
  on, as a PDF or a photo (up to 6 files of 8 MB at a time), on the designate form or added
  later with "Add papers". Each file:
  - is checked by its first bytes, not its name;
  - is kept with its SHA-256 and written once and sealed;
  - is filed by a manager, who ticks that it is a true copy;
  - shows who filed it and when, so a paper added later is never passed off as one held at
    the time.

  Managers and inspectors can open them; the crew cannot. A PDF is always downloaded, never
  shown inside the app's own page, and is served with a sandbox policy. The screen lists every
  designation in force with no papers on file.

Why an end can't be back-dated: what a person did under a designation was checked against it
on the day and recorded. An end written back to an earlier day would make those records look
unauthorized after the fact, and would let a company rewrite who was authorized once something
had gone wrong. The reason field is where the real last day goes, if it was earlier.

Designations, their ends and their papers are written once and sealed (migrations
`0015_designation_record` and `0016_names_and_evidence`). Until this migration a designation's end was written into the
designation row itself, so the row that said who was authorized could be changed afterwards.
The migration moves any end already written into its own record, with the reason "Ended before
end records were kept.", and seals every existing designation and end in the order they were
recorded. The rules are in `src/certification/designations.ts` (no database), storage is in
`src/db/designations.ts`, and the kinds' titles, definitions and citations are in the line of
work's `certification_file.designation_guide`.

### Certification evidence and A/D work records

**Evidence**, on each person's page (managers and inspectors):
- **Evidence on file**, newest first: what it is, the date, the result, who conducted it,
  each detail the kind asks for (certificate number, type of crane, expiry and so on), and
  who entered it and when.
- **Enter evidence**, in two steps: choose the kind and program, then fill in only what that
  kind asks for. A required detail left out, a date after today, or an entry without the
  box "I have seen the record this entry is made from, and this entry is true" is refused,
  and nothing is written. Stops and returns to service are not entered here; they have
  their own form.
- **Nobody enters evidence about themselves.** The file is not kept by the person it is
  about. Crew cannot enter evidence at all.
- **What the file holds toward a certification.** Pick a program and class to see whether
  every requirement is met by what is on file, what is missing (with the rule), any
  retraining owed, what it would rely on and the latest date it could run to. This reads
  the file; it certifies no one. A certification is a decision a person records, and the
  file is checked again then.

**Assembly and disassembly work**, on each crane's page when its type has A/D work:
- Each job: the work, dates, site, the A/D director, the procedures and whether they were
  reviewed, the configuration, the crew and their roles, and every check with its note.
- **Record the work**, in two steps: choose the work, then the form asks for the checks that
  apply to that crane type and that work (climbing a tower crane asks about the host
  structure; erecting asks about the foundation). The director must be designated and
  certified for that crane type on the days of the work; each crew member must hold the
  certification their role needs. A crew member who doesn't, a check left unanswered, a
  completion after today or a missing statement is refused, and nothing is written.
  Up to eight crew rows; someone not on the roster can be typed in by name.

The record functions are the same ones the demo uses (`recordEvidence` in `src/db/held.ts`,
`recordAssembly` in `src/db/equipment.ts`); the screens are `src/web/record-pages.ts` and
`src/web/record-routes.ts`, and the check is `src/certification/readiness.ts`.

### Certification decisions, certificates and the card

On each person's page, **Decisions and certificates** lists every decision, newest first:
what was decided, the class, the date it runs to, its conditions and limitations, why,
what it relied on, who recorded it and when, and the certificates issued on it.

- **Who decides.** Only a person designated, on the day of the decision, as one of the
  program's signers (in the demo, Sam Supervisor as Certificate signer). Nobody decides
  about themselves. Both are checked by the store, whatever calls it; a decision carried
  forward from an earlier paper file, which remains the record, is the one exception to
  the first.
- **Record a decision**, in two steps: choose the program and class, then the form shows
  where the person stands now and what the file holds, and offers only the decisions that
  can follow. Nothing decided yet: certify or deny. Current: recertify, suspend or revoke.
  Suspended: reinstate or revoke. Expired: recertify, deny or revoke.
- **A certification is held to the file.** Certify and recertify can't be chosen until
  the file meets every requirement, and the store checks again when it is recorded. The
  end date is filled in with the latest the evidence allows and can't run past it. A
  credential's limit (a certification for 40 tons) goes into the conditions, and a
  certification without it is refused. It relies on the evidence that met each
  requirement, and says so.
- **A recertification rests on new evidence.** Where someone has been certified in the
  class before (a recertification, or a certification after a revocation), the program's
  own check must be dated after that certification, so the same paperwork isn't simply
  renewed. Each program's configuration marks which requirement this is
  (`new_for_recertification`), with where it comes from:

  | Program | Must be new | Source |
  |---|---|---|
  | Powered industrial truck operator | Evaluation in the workplace | 29 CFR 1910.178(l)(4)(iii) |
  | Crane operator | Employer's evaluation on the type | 29 CFR 1926.1427 |
  | Qualified rigger | Practical demonstration | Company procedure |
  | A/D director | Assessment to direct the work | Company procedure |
  | Signal person | Practical test | Company procedure (1926.1428 asks for a new assessment where conduct shows it is needed) |
  | Fall protection | Training | 29 CFR 1926.503(c) |

  A credential with its own term (a third-party crane operator certification) is not
  redone. The file check says so before anyone decides: "This would follow the
  certification of May 21, 2026, so it rests on a new evaluation…". A decision carried
  forward from a paper file is the paper's record and is not held to this.
- **An adverse decision says why.** Deny, suspend, reinstate and revoke need a reason. A
  reinstatement is refused while retraining is owed (an unsafe operation since the last
  refresher and evaluation, for example).
- **Dates.** A decision dated after today, or a certification with no end date, is refused.
- **The certificate.** On a certification in force and current, with no certificate yet, a
  signer issues one: a number and the form (the printed card; electronic only for a person
  with a company device). It is signed by the signer, today, under their designation's
  title, and never on their own file.
- **The card.** "Print the card" gives the wallet card, front and back, as a PDF, for a
  certificate that can be carried today. Each printing is logged like any export. A card is
  not printed while the holder is stopped, owes retraining, or is past the interval for a check
  the certification rests on, though the certificate itself runs on: the card would say the
  person may do work the company does not let them do.

Every decision and certificate is written once and sealed (migration 0005). A mistake is
put right by recording another decision. The rules are in `src/certification/decisions.ts`
and `recordDecision` and `issueCertificate` in `src/db/held.ts`; the screens are
`src/web/decision-pages.ts` and `src/web/decision-routes.ts`.

### The documents behind evidence and decisions

Under each piece of evidence and each decision on a person's page, **Documents** lists the
files kept with it: the signed evaluation form, a scan of the operator's card, the training
roster, the letter a decision rests on. Each shows its name, size, when it was filed and its
SHA-256 fingerprint, and opens from the page. **Add the document** files one or more (a PDF,
or a JPEG, PNG, WebP or HEIC photo or scan; up to six at a time, 8 MB each) with the box
"This is a true copy of the document this record rests on" ticked.

- **The file itself is kept in the records**, not only noted. Its note (name, size,
  fingerprint) is written beside the record, and its bytes beside the note, in one
  transaction. Both are written once and sealed. A wrong file is answered by filing the right
  one beside it; nothing is removed.
- **The database checks the bytes.** It works out the fingerprint from the bytes and refuses
  a document whose size or fingerprint differs from its note, or that claims a different kind
  of record than its note names.
- **A document is shown only while it still matches its fingerprint.** If the stored bytes
  ever hash to anything else, the app refuses to serve them and says why. That can only
  happen if someone goes around the database's own rules, and the seal check reports it as
  well. A PDF is downloaded, never opened inside the app's own page; a photo or scan is
  shown as an image.
- **Who may.** Managers and inspectors see and file documents. Nobody files in their own
  file, and crew cannot. A document kept with a medical examination is behind the same lock as
  the examination's results: only an account designated to keep medical records reads or
  files it. The screens file none.
- **In the print and the export.** The printed certification file lists each file under its
  record with its size and fingerprint, and says when it is kept in the records. The records
  export carries each document as a file of its own (`certification_document`), checked
  against the fingerprint it was filed with. A document kept with a medical examination is
  left out unless a keeper of medical records asks.

Why it matters: 1926.1427(f)(6) requires the employer to document each evaluation, and a
signed form you can produce on the day it is asked for is better proof than an entry that
says one exists. The file is kept as sent. The app does not read what the document says; the
person filing it attests that it is a true copy, and the record names them.

The demo keeps a made-up evaluation form with Riley Operator's evaluation. The store is
`keepDocuments` and `loadDocument` in `src/db/documents.ts` (migration 0020); the screens are
`src/web/document-pages.ts` and `src/web/document-routes.ts`.

### The AI advisor

For managers and inspectors, and only in a company that has switched on the `ai_advisor`
feature in its tenant file. When the advisor answers, the records it is shown leave the app
for the AI provider, so a company opts in.

**Risk ranking.** Each crane gets a score from a published weighted formula
(`src/equipment/risk.ts`). The AI does not count it. Every point comes from one record and
links to it: a tag, an open hazard, an overdue inspection, wind, a person who may not work
their role, a critical lift, a missing shift inspection or briefing, an overdue or unowned
corrective action, and so on. The weights and bands are printed on the screen, and a company
can set its own in `equipment_records.risk`. A low score does not mean a crane is fit to use:
the score ranks where to look first, and the board still decides.

**What the AI does, and the rules that check it:**

| Task | What the AI gives | What the rules do with it |
|---|---|---|
| Explain the top three | Why each of the formula's three highest items carries its points, and the next step | Withheld unless it explains exactly the three items the formula put first |
| Suggestions | Inspection routes, who could fill a role, when to book inspections and renewals, where out-of-service hours go | Each suggestion is checked against every rule: a designated inspector, a certified and cleared person who is not booked elsewhere, never past an inspection's due date, an overdue inspection booked today, a renewal before the expiry. One that fails is **dropped**, not shown. It is kept on the record with the reason |
| Ask the records | An answer citing the records it relies on, each a link | Withheld if it cites a record it was not shown, or cites none |
| Read a load chart | The rows from a photo of the manufacturer's chart, and what it could not read | The rows go into the chart form. A person checks each one against the chart and enters it, and a second, designated person checks the chart before it can be used, as for a chart typed by hand |
| Draft an action | The wording of a corrective action for a deficiency or a tag | It goes into the action form. A person reads it, changes it and records it |

Every answer, whatever the task, is also checked for words that clear or approve ("safe to
use", "cleared to", "no need to inspect", "skip the tag" and the like). If it has any, the
answer is withheld. The records are passed to the AI as data, so an instruction hidden in a
note is not followed as one, and the check above runs on every answer whatever the AI was told.

**On record.** Every request is written once and sealed (migration `0013_ai_record`): what
the AI was shown (the instruction, the records, and any photo, kept with its SHA-256), the
SHA-256 of all of that, what it said, the model, and whether the answer was shown, withheld by
the rules, or not given. A person accepts or dismisses an answer, or each suggestion, with
the reason. That decision is written once too, and is not changed. Accepting changes nothing
by itself: each suggestion links to the screen where a person makes the change, and the rules
check it again there.

**Which AI.** Claude, through the Anthropic API, with structured output checked against a
schema. If the model declines, runs out of room or returns something that does not fit, that
is recorded as no answer. Set `ANTHROPIC_API_KEY` (or sign in with `ant auth login`) and run
with `AI=anthropic`, the default outside the demo. The demo uses a made-up advisor that answers
from the records with fixed rules, calls no model, and says so on every screen. `AI=off` turns
the advisor off everywhere.

The tasks and their rules are in `src/ai/tasks.ts` and `src/ai/guard.ts` (no database). The
Claude client is in `src/ai/anthropic.ts`, and storage is in `src/db/ai.ts`.

### The printed crane record

"Print" on a crane's page (or the `equipment_file` export) gives its record as a PDF: where it
stands that day, open deficiencies, and then, newest first:

- **Tags.** Each tag put on, by whom, why and where it hangs; and, once taken off, by whom,
  under what title and what was done.
- **Wind.** Each wind limit with its source, and each reading at or over the caution share of
  the limit in force that day (80% unless configured), or with no limit to judge it by. The
  rest are counted, and each is in the records export.
- **Corrective actions.** Each finding with its source, owner, due date and status (late ones
  say how late), and every step: assigned, progress, due date moved, done, verified or not,
  cancelled.
- **Lift plans.** Each lift planned on it: what was lifted, the load chart it was worked out
  against, the load, rigging and hook block and their total, the chart's capacity at the
  radius and boom length and the load's share of it, the support and ground bearing, power
  lines and what keeps the crane clear of them, why it is critical, the planner's statement,
  and the approval (a critical lift with none says it is not made until it is approved).
- **Lift briefings.** Each briefing held at it: who led it, the lifts it was for, each topic
  as answered (covered or does not apply), who signed in for what role and when, and who was
  refused and why.
- **Load charts.** Each chart entered for it, how it was entered, its rows by boom length
  (up to 120 rows; a longer chart is summarized and each row is in the records export), and
  the second person's check against the manufacturer's chart, or that it was not checked
  and no plan may use it.
- **Assembly work, set-ups, safety devices and operational aids, and every inspection** with
  each item and its result.

Where it stands counts tags and the day's wind as the board does, so the print never says a
tagged crane is in service. Photos are not printed. Each one is named under its inspection, tag
or action step with its type, size and SHA-256 fingerprint. The photo itself is a file in the
records export, and a copy whose fingerprint matches is the one kept. With the seal, each
record is marked "Not changed since". The print is `src/compliance/adapters/equipment-file.ts`;
the records it reads are loaded by `loadEquipmentFiles` in `src/db/equipment.ts`, with the lift
records read in the same snapshot as the rest, so the print shows one moment. A plan that
names a chart not in the file, or a briefing that names a plan, topic or role the file or
configuration does not have, refuses the whole print instead of printing part of it.

### The records export

The records export hands over one family of the retention schedule, for a period, as one CSV
per table and a manifest with each file's SHA-256. Every table of the family is listed, an
empty one as empty; a table that could not be read is named, with why.

**Papers travel with their rows.** A designation's certificate, a photo taken during an
inspection or when a crane was tagged out, and an image given to the AI advisor are each a file of their own
in the export, named in the row's `file` column. The manifest gives each file's size and
SHA-256 and whether it matches the hash recorded when it was kept. One that does not is
still exported as the platform holds it, and both the file and its table say so.

The schedule covers every record the app keeps: assignments and their cancellations, tags
and clearances, wind limits and readings, photos, set-ups and their ends, device surveys,
faults and their steps, load charts and their checks, lift plans and approvals, briefings with
their sign-ins and refusals, corrective actions and their updates, and a new family,
**AI advice** (each request to the advisor, its images and the decision a person made on it,
kept as company procedure, not a federal rule). Before this change, the tables added after
the first equipment records were not in the schedule, so an export left them out without
saying so.

### Reminders by email and text

The board shows what is stopped and what is coming due, but only to someone who looks. The
reminders tell people. Every few minutes, and a few seconds after anything is recorded, the
app works out what the records call for and sends it:

| What | Who is told | When |
|---|---|---|
| A crane assigned today is not to be used (a tag, a hazard, an inspection past due, a set-up not done) | Its crew today, and the managers | At once, at any hour. One message gives every reason; a reason added later in the day is a new message |
| A person assigned today may not work their role (certification, a stop from service, a missing check) | That person, and the managers | At once, at any hour |
| A crane inspection coming due or past due | The managers | 30, 7 and 1 days before, and once when past due |
| A certification, a periodic check, or a corrective action coming due or past due | The person (the action's owner), and the managers | The same |

The days before, and the sending hours for anything that is not a stop (7:00 to 18:00 in the
company's time zone), are set in the company's tenant file:

```json
"reminders": { "due_days": [30, 7, 1], "send_from_hour": 7, "send_until_hour": 18 }
```

With no `reminders` block, nothing is sent. A **text** goes for a stop or something past due.
Something coming due goes by email, and by text only to a person with no email address on
file, so a phone buzzes for what needs doing today.

**A message decides nothing.** It says what the records say and why the person got it, and
points back to the app: "The records decide, not this message." The board is still what
clears a crane or a person.

**Nobody is told the same thing twice.** Each message is written down (sealed, like every
record here) before it is sent, and the same reminder to the same person by the same means
is never written twice, however often the app runs or restarts. Each try at sending is
written down after it, with what the service said. A failed send is tried again on later runs,
at least 10 minutes apart, up to 3 tries in all, while the message is less than a day old. A
crash between sending and writing the try down can send a message twice; it cannot lose one.

**The Reminders screen** (managers and inspectors) shows whether email and text are live,
who is due a reminder today and has no address on file, what is waiting for the sending
hours, every person's email and mobile with who entered them and when, and every message with
each try. A manager sets or takes off anyone's address; an inspector, their own. Crew set
their own on *My day*. An address is never changed or removed: a new one, or taking one off,
is a new record, and the old one stays.

**Agreement to texts is on record.** A mobile number is kept for texts only with the person's
agreement written beside it. A person who enters their own number agrees by entering it, and
the screen tells them so before they save. A manager who enters a number for someone else
ticks a statement that the person told them they agree, and the record names the manager. A
number with neither is refused. A text that comes back as unsubscribed (the person replied
STOP; Twilio error 21610) is not tried again, and nothing more is texted to that number until
an address is entered again.

Setting up the services, on the server:

| Variable | What |
|---|---|
| `SMTP_URL` | The mail server and its sign-in, such as `smtps://user:password@smtp.example.com:465`. Only the host is ever shown or logged |
| `REMINDER_FROM` | The address reminders come from, such as `Crane Safety Ops <reminders@example.com>` |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | The Twilio account, and the number (`+1…`) or messaging service (`MG…`) texts come from |
| `APP_URL` | The app's address, put at the end of each message |
| `REMINDER_MINUTES` | How often the app runs them (default 5; 0 for never, for a server that runs them from a schedule of its own) |

With none of them set, messages are still written down, as not sent, with why. The demo
sends nothing: it keeps them in its own outbox. From the command line:

```
DATABASE_URL=…  npm run db -- reminders preview --tenant tenants/pilot-crane.json   # what would go, and who cannot be reached
DATABASE_URL=…  npm run db -- reminders send    --tenant tenants/pilot-crane.json   # one run, as the app makes it
```

What the company is responsible for, as the sender:

- **Texts need the person's agreement, and the record of it.** Under the Telephone Consumer
  Protection Act (47 U.S.C. 227) an automated text to a mobile number needs the person's
  prior express consent, and the sender carries the burden of proving it. The app keeps who
  gave it, who entered it and when, and never deletes it. These texts are about the person's
  own work, not marketing, which keeps them in the lightest category; do not use the numbers
  for anything else.
- **STOP is honoured.** Carriers and Twilio stop delivery to a number that replied STOP, and
  the app stops trying. A person can also take their own address off on *My day*, or ask a
  manager.
- **The sending number must be registered.** US carriers block application texts from a
  10-digit number that is not registered for A2P 10DLC (or a verified toll-free number). That
  is a step in the Twilio account, not in the app, and is done before turning texts on.
- **Email from your own domain.** Send from a domain the company controls, with SPF, DKIM and
  DMARC set up at the mail provider, or reminders will land in spam. CAN-SPAM does not reach
  these (they are about work, not advertising), but each email still says why it came and how
  to stop it.
- **What a message carries.** A name, a crane, a role, a date and what the record says is
  wrong. It never carries a medical certificate's details, a drug or alcohol result, or a
  reason for discipline: a text or an email leaves the company's control once sent. A
  certification's lapse is named; why it lapsed is not.
- **Keep addresses only as long as they are needed.** They are in the retention schedule as
  their own family, *reminders*, kept as company procedure. When someone leaves, take their
  address off; the record that it was there, and the messages sent to it, stay for the period
  the schedule sets.
- **A reminder is not the duty.** The duty to inspect, to keep a person off a crane they may
  not work, and to correct a hazard stays with the company and the people it designates. A
  message that fails to arrive changes nothing on the board, and the board is what the crew
  works from.

### Working where there is no signal

A crane yard, a basement level or a remote site often has no signal. On a phone, three
forms work without it: **tag out**, **the wind log** and **an inspection**. Each is kept on
the phone when Save is pressed and sent by itself when the phone has signal again. Nothing
else works without signal, on purpose: taking a tag off, approving a lift, signing in to a
briefing or anything else that depends on the records as they stand now is done with signal,
and the phone says so instead of pretending.

How it works:

- **Before going out**, open the *Outbox* and press *Keep the forms on this phone*. It keeps
  the tag-out and wind forms, and, for an inspector, each inspection form for each crane.
  Any form opened with signal is kept too. Signing out takes them off the phone.
- **With no signal**, the form opens as usual. Save keeps the entry on the phone with the
  time Save was pressed and shows *Kept on this phone, not sent yet*. Every page shows how
  many entries are waiting, with a link to the *Outbox*.
- **When there is signal**, the phone sends what it kept, oldest first, while the person who
  took it is signed in. It signs each one with a fresh form token. What the app recorded moves
  to *Sent*. What it refused stays, marked *Refused* with the reason, until the person takes it
  off the phone and enters it again.

What the app does with an entry sent late:

- **It is recorded once.** Each entry carries a reference made on the phone. If it is sent
  twice (the signal dropped before the answer came back), the second is answered *Already
  recorded* and nothing is recorded twice. The reference and the record are written in one
  transaction.
- **It is recorded under the person who took it.** It is sent only while that person is signed
  in on the phone. If someone else signs in on that phone, their entries wait, and the app
  refuses one sent under another person's name.
- **It is recorded at the time it was taken.** The phone sends its own clock with each entry.
  The app measures how far the phone's clock is from its own and corrects for that difference.
  The recorded time is never later than the time the entry arrived. An inspection counts for
  the day it was made, in the company's time zone, and the inspector's designation is checked
  for that day.
- **Its origin is never hidden.** On the crane, the entry carries a line saying it was taken on
  a phone with no signal, when, and when it reached the app. If the phone's clock was more than
  two minutes off, the line says so and says what the phone's clock read. The receipt keeps the
  phone's times and the arrival time. It is sealed like every record and goes out in the
  records export as `entry_receipt`.
- **Old or impossible entries are refused.** An entry kept more than 7 days is refused. The
  person enters it again by hand, as made now, and writes in the note when it was really done.
  So is one the phone's own clock says was taken after it was sent.

What the company should know:

- **The tag on the crane is what stops it.** A tag kept on a phone is not on the board until it
  is sent. The *Kept* page says so in red. It tells the person to make sure the physical tag is
  in the cab and to tell the operator and supervisor in person. 29 CFR 1926.1417(f)(1)
  requires the tag in the cab, and (f)(2) has the operator act on the tag. The app's record
  does not take its place, whether it was sent at once or later.
- **A late entry is a record made later, and it says so.** The time shown is the best evidence
  of when the work was done: the phone's clock, corrected. The time it reached the app is kept
  beside it, and neither is ever replaced. An inspection made on Tuesday and sent on Wednesday
  shows as Tuesday's, with Wednesday's arrival on the same line. That is what an inspector or a
  court will ask for. Do not use the 7-day limit to backfill: an entry made from memory belongs
  in a note, entered as made now.
- **The phone holds what it kept until it is sent.** The forms and the entries are in the
  browser's storage on that phone, not encrypted by the app. A shared phone should be signed out
  at the end of a shift. Signing out warns when entries are still waiting.
- **Without scripts nothing changes.** A browser with scripts off, or one too old for the
  helper, sends each form straight away as before, and needs signal.

On the home screen:

- **The app installs like any other.** It has a manifest and an icon, with shortcuts to *Tag
  out*, *Log wind* and the *Outbox*. On Android the Outbox offers *Put the app on the home
  screen*. On an iPhone it gives the steps: in Safari, *Share*, then *Add to Home Screen*. The
  home-screen app on an iPhone does not share Safari's sign-in, so sign in again there and use
  that app from then on.
- **iPhones do not send in the background.** Safari has no background sync. On an iPhone, kept
  entries go out when the app is opened, or comes back on screen, with signal. Android sends
  them by itself, even with the app closed. The Outbox says which kind of phone it is on.
- **A phone can clear what it keeps.** A browser may clear its storage when the phone runs
  short of space. Safari also clears it after 7 days of use without the site being opened. The
  home-screen app is exempt from that 7-day rule. The app asks the phone to keep what it holds
  (persistent storage) and the Outbox says in red when the phone has not agreed. That is one
  more reason to send kept entries as soon as there is signal, and why the app refuses anything
  kept more than 7 days.

### The app

The app is a small web server with pages built on the server. It works on a phone with no
JavaScript. With scripts on, a small helper (`src/web/phone`) keeps tag-outs, wind readings
and inspections on the phone when there is no signal (see above).

| Role | Can |
|---|---|
| manager | Everything an inspector can do, plus register cranes, add people to the roster, designate people (never themselves while another manager can), file the papers behind a designation, end designations, and set where anyone is reminded (a mobile number for someone else only with the statement that they agreed) |
| inspector | The board, assignments, inspections (where designated), taking tags off (where designated), wind limits, the roster, stopping and returning people, entering load charts and planning lifts, checking charts and approving lifts (where designated, and never their own), leading lift briefings (where designated), recording parts and device repairs (repairs where designated), giving corrective actions an owner and a due date, verifying and cancelling them (where designated, and never their own work), reading the designations and opening the papers behind them, the reminders screen (and setting where they are reminded themselves), and the AI advisor where the company has it on |
| crew | *My day* (their assignments, whether they may work them, their certifications, today's briefing), the cranes, tagging a crane out, recording a mobile crane's set-up and its end, recording a device that does not work, the wind log, reading lift plans and load charts, signing in to a lift briefing, leading one at a crane they are assigned to and cleared for, reporting something that needs putting right, recording progress on an action they own, and setting where they are reminded (on *My day*) |

Security:

- Passwords are stored only as salted scrypt hashes.
- Each session token is 32 random bytes. The browser gets it in an HttpOnly, SameSite cookie,
  and the database keeps only its SHA-256 hash.
- Every form that changes something carries a CSRF token, and forms posted from another site
  are refused.
- Five wrong passwords lock that user name for 15 minutes.
- Every page sets a strict Content-Security-Policy. Scripts run only from the app itself, and
  no page puts any script inline.
- Behind HTTPS (`COOKIE_SECURE=1`), every answer tells the browser to come back to this host
  only over HTTPS for a year (`Strict-Transport-Security`).

The app runs its database work as `crane_app`, an account that owns no table, so the row rules
apply to it. The company always comes from the session, never from the request. See migration
`0009_app_accounts`.

## Running it

Try it with made-up data, kept in memory:

```
npm install
npm run demo
```

The demo prints a sign-in for a manager, two inspectors, a crew member, and the manager of a
second made-up company that sees none of the first company's records. It has a checked load
chart, an unchecked one, an approved critical lift today and a critical lift tomorrow that is
waiting for approval. Two cranes have had their lift briefing: at one, the signal person has
not signed in yet; at the other, a rigger stopped from service tried to sign in and was
refused. The corrective actions include one overdue, one with no owner, one waiting to be
verified and one verified and closed. The AI advisor is on, with the made-up demo advisor
(no model is called). Most people have a made-up email address or mobile number for the
reminders (Drew has none, so the Reminders screen shows someone who cannot be reached); the
demo sends nothing and keeps each message in its own outbox, which the screen shows. The
dates are counted from today, so the board always has one of each kind of line.

One sign-in is enough to see every role: the sign-in page fills in company `pilot_lift`
and user `manager`, and a "Switch person" bar under the menu on every page (folded to one line until opened) switches to any of the demo's
people (the inspectors, the crew member, or the second company's manager) without a
password. Each is still a separate account, so every record names the person who made it,
and the rules that keep one person from signing off their own work still apply. The bar is
only in the demo, and only for its made-up accounts: a real install has no switch.

For real use, with the data kept on disk in `./data`:

```
npm run validate                      # checks the configuration and exits
npm run account -- --company pilot_lift --username sam --name "Sam Supervisor" --role manager
npm start                             # http://127.0.0.1:3000
```

`npm run account` reads the password from standard input, so it never appears in the shell
history.

| Variable | What it does |
|---|---|
| `TENANT_FILE` | Which company to serve. Default: `tenants/pilot-crane.json`. |
| `DATABASE_URL` | Use a PostgreSQL server instead of `./data`. With `DEMO=1`, the demo's own database, emptied at every start (see "A free demo on Render"). |
| `DEMO_PASSWORD` | Demo only: one password, at least 12 characters, for every made-up account, kept across restarts. Without it the demo makes new random ones at each start. Set outside the demo, it stops the app. |
| `DATA_DIR` | Where the on-disk data is kept. |
| `PORT` / `HOST` | Where to listen. Default: `127.0.0.1:3000`. |
| `COOKIE_SECURE=1` | Mark the session cookie Secure and send `Strict-Transport-Security`. Set this behind HTTPS, and only there. |
| `AI` | `anthropic` (Claude; the default for real use), `demo` (made-up answers; the default in the demo) or `off`. A company still needs the `ai_advisor` feature. |
| `ANTHROPIC_API_KEY` | The key for `AI=anthropic`, unless you signed in with `ant auth login`. |

If the database user may not create roles, the app runs as that user and prints a warning.

The database needs PostgreSQL 15 or later (migration 0010 uses `unique nulls not distinct`).

### The health check

`GET /health` answers `200 ok` only when the database answers and has exactly the migrations
this version of the app was built with. Otherwise it answers `503` and says what kind of
problem it is (`1 migration not applied`, `the database does not answer`), with no names,
versions or error text, because anyone can call it. Point the host's health check at it, so
that a copy of the app that cannot reach its records is taken out of service instead of
serving pages that fail.

### Backups, and a restore that proves itself

```
DATABASE_URL=…  npm run db -- backup make    --by "Sam Supervisor, safety manager" --out /backups/2026-12-18
                npm run db -- backup verify  /backups/2026-12-18 --manifest-sha256 <hash>
DATABASE_URL=…  npm run db -- backup restore /backups/2026-12-18 --manifest-sha256 <hash>
```

`backup make` reads every table at one moment (one read-only snapshot) into a folder of its
own: one file a table, one row a line, and a `manifest.json` with each file's row count and
SHA-256, the migrations the database had, and for each company the number of sealed records
and the hash at the head of its chain of seals. The documents, photos and papers kept in the
records are in it byte for byte. It prints the SHA-256 of the manifest: **write that down
somewhere other than beside the backup** (the backup log, an email to yourself, the job's
output). The files prove the rows; that hash proves the files are the ones made that night,
because someone able to change the backup could rewrite the files and the manifest together,
but not the hash written down elsewhere.

`backup verify` checks a backup folder without a database: every file against the manifest,
no file the manifest does not name, and the manifest against the hash.

`backup restore` puts a backup into an **empty** database migrated to exactly the backup's
migrations, in one transaction, so it restores everything or nothing. It refuses, writing
nothing, when a file does not match, the hash does not match, the migrations differ or any
table already has rows. Afterwards it counts every table again and re-does every company's
chain of seals from the restored rows, and the chain must end at the head the manifest gives.
It exits with an error unless all of that agrees, and it prints what it checked, which is
the record of the restore drill. New records sealed after a restore chain on from the
restored head.

Left out of a backup: sign-in sessions (a backup that leaks should not let anyone in;
everyone signs in again after a restore) and the migrations' own bookkeeping, which the
database restored into already has. Run `make` and `restore` as the account that owns the
tables, the one that runs the migrations: it reads every company's rows, and a restore sets
the triggers aside while the rows go back in exactly as they were (a record already sealed is
not sealed again).

Tried here against PostgreSQL 16 with the two made-up companies: the restored database's data,
dumped with `pg_dump` and compared row for row with the original, was identical, sequence
positions included.

What to know before relying on it:

- **A backup holds everything,** medical examination results and personal details included.
  Keep it encrypted, where only the people who may see those records can reach it, and
  delete old backups on the schedule the company keeps its records by.
- **It is held in memory while it is made and restored.** That is fine for a company's
  records and photos into the hundreds of megabytes; past that, it should be changed to
  stream.
- **It does not replace the database host's own backups** (point-in-time recovery). Keep
  both: the host's to recover from a bad hour, this one because it can be checked, moved to
  another host and proven against the seals.
- **A restore that has not been tried is a hope.** Restore last night's backup into a
  scratch database once a month and keep the printed result.

## A free demo on Render

For showing the app to prospects without a server of your own, and without leaving a
computer awake. **Made-up data only.** The address is public: tell people to type in
nothing about real people, and never point it at a company's records.

It costs nothing on two free plans: Render runs the app, and Neon keeps the demo's
made-up records. The demo cannot keep them in memory on Render: the in-memory database
needs about 400 MB at rest and up to 770 MB while it starts, and Render's free plan stops
an app at 512 MB. With its own PostgreSQL the demo stayed under 265 MB while every page
was opened as four different users (415 pages, no errors).

What a visitor sees: the demo sleeps after 15 minutes with no visitors and takes about a
minute to wake, so open the link a minute before you show it. Every wake-up starts it
fresh, with new made-up records dated from today. Anything a prospect typed is gone,
and the password stays the same.

1. **Neon** (neon.com): sign up, create a project in region **AWS US East 2 (Ohio)**, and
   copy its connection string (Connect, then the string that starts `postgresql://`).
   Use a project for the demo alone.
2. **Render** (render.com): sign up with GitHub, choose **New > Blueprint**, and pick
   this repository. Render reads `render.yaml` and asks for two values:
   - `DATABASE_URL`: the Neon connection string.
   - `DEMO_PASSWORD`: a password of at least 12 characters for every made-up account.
3. Deploy. The address is on the service's page (`https://<name>.onrender.com`). Sign in
   with company `pilot_lift`, user `manager` and that password (the first two are filled
   in), then use the demo bar to see the app as each of the other people.

Both values are typed into Render and nowhere else; `render.yaml` holds neither. A push
to `main` redeploys the demo.

The demo empties its database every time it starts, so it is guarded. It marks a
database it has made, in a schema of its own (`crane_demo`) that no export or backup
reads. It refuses, before changing anything, a database that has tables and no mark:
a company's real database given by mistake stops the demo instead of being wiped.
`DEMO_PASSWORD` and the emptying work only with `DEMO=1`. Set without it, the app does
not start.

Render's free database would also work, but it expires 30 days after it is made, and
Render deletes it 14 days after that. Neon's free plan does not expire. The demo's
reminder check runs every 4 minutes (`REMINDER_MINUTES=4`). That keeps the Neon database
from going to sleep while the demo is awake, and both sleep once nobody visits. The
demo sends no email or text.

## Putting it on a host

The repository has what any host needs: a container image (`Dockerfile`) and, in `deploy/`,
everything for one machine running Docker Compose. That covers PostgreSQL 16, the app,
[Caddy](https://caddyserver.com) in front of it for HTTPS with a certificate it gets and
renews by itself, and a nightly backup. It fits a cloud VM (AWS Lightsail or EC2, Azure,
DigitalOcean, Hetzner) or a server in the office that the internet can reach. Plan on one
CPU, 2 GB of memory and disk for the records, the photos and 35 days of backups.

```
# On the machine, with Docker installed and DNS for the name pointing at it:
git clone https://github.com/madetosurvive20/crane-safety-ops && cd crane-safety-ops
cp deploy/env.example deploy/.env && chmod 600 deploy/.env    # fill it in
cp tenants/pilot-crane.json deploy/company/company.json        # then make it the company's
docker compose -f deploy/compose.yaml up -d --build
docker compose -f deploy/compose.yaml exec -T app \
  node --import tsx src/web/account-cli.ts --company <id> --username <name> --name "<Full Name>" --role manager
```

The account command reads the password from standard input. Everyone else is added in the
app. Only ports 80 and 443 are open; the database and the app have no port on the machine.

What runs:

| Service | What it does |
|---|---|
| `db` | PostgreSQL 16, its data in the `db` volume. |
| `app` | The app, as an unprivileged user, on a read-only file system. It brings the database up to date as it starts, and reports healthy only when `/health` answers `ok`. |
| `web` | Caddy: HTTPS for `DOMAIN`, plain HTTP redirected to HTTPS, forms up to 50 MB (six photos), and the app taken out of service while `/health` fails. |
| `backup` | Every night at `BACKUP_AT` (UTC) it makes a backup into the `backups` volume, checks it against its own manifest, and writes the manifest's SHA-256 to its log (and to `BACKUP_HASH_URL` if set). Backups older than `BACKUP_KEEP_DAYS` are deleted from the machine; the log of hashes stays. |

The routine jobs:

```
# A backup now (before an upgrade, or to test):
docker compose -f deploy/compose.yaml run --rm -e BACKUP_NOW=1 backup
# The monthly restore drill: the newest backup into a scratch database, proven, then dropped:
docker compose -f deploy/compose.yaml run --rm backup sh deploy/restore-drill.sh
# An upgrade: back up, then build and start the new version (it applies new migrations as it starts):
git pull && docker compose -f deploy/compose.yaml run --rm -e BACKUP_NOW=1 backup \
  && docker compose -f deploy/compose.yaml up -d --build
```

The drill keeps its printed result in the `backups` volume as `restore-drill-<time>.txt`. A
drill against a hash that does not match restores nothing and exits with an error.

Tried here from end to end: built the image and started all four services with
`DOMAIN=localhost` (Caddy's own certificate). Then: HTTP redirected to HTTPS; the session
cookie Secure and HttpOnly; `Strict-Transport-Security` and the CSP through the proxy; the
app's port not reachable from outside; the phone helper running over HTTPS; Chromium
reporting the app installable; a crane and a wind reading entered in the browser; a backup
made and checked; the restore drill passing with the chain of seals as in the backup; the
drill failing, with nothing restored, against a wrong hash; and the records still there after
the whole stack was stopped and started again.

On a managed platform instead (Render, Fly.io, AWS ECS or App Runner with RDS), use the same
image. Point `DATABASE_URL` at the managed PostgreSQL (15 or later), let the platform give the
HTTPS, set `COOKIE_SECURE=1` and `APP_URL`, and point its health check at `/health`. Run
`sh deploy/nightly-backup.sh` with `BACKUP_NOW=1` as a scheduled job that writes to lasting
storage.

### With a managed database (DigitalOcean and the like)

`deploy/compose.managed.yaml` is the same set-up without the `db` service: the app, Caddy and
the nightly backup on the machine, PostgreSQL at the provider. On DigitalOcean: a Droplet
(Ubuntu, Docker installed) and a Managed PostgreSQL cluster (version 16 or later) in the same
region; under the database's *Trusted sources*, allow only the Droplet.

```
# deploy/.env: DATABASE_URL instead of DB_PASSWORD (see deploy/env.example)
DATABASE_URL=postgresql://doadmin:PASSWORD@HOST:25060/defaultdb?sslmode=verify-full&sslrootcert=/config/ca-certificate.crt
# the cluster's CA certificate, downloaded from its connection details:
cp ca-certificate.crt deploy/company/ca-certificate.crt
docker compose -f deploy/compose.managed.yaml up -d --build
docker compose -f deploy/compose.managed.yaml run --rm backup sh deploy/restore-drill.sh   # monthly
```

The certificate check (`sslmode=verify-full`) refuses a machine that only claims to be the
database. The migrations create the `crane_app` role the app acts as and grant it to the
connecting user, which a managed admin user (DigitalOcean's `doadmin`) may do; the app checks
at start that it can act as that role, and says so in its log if it cannot. The restore drill
creates and drops its scratch database on the same cluster.

Tried here against PostgreSQL 16 set up the way a managed one is: TLS required and plain
connections refused, the admin user not a superuser but allowed to create roles and
databases. Every migration applied; `crane_app` was created and granted; the row rules
returned no rows to `crane_app` without a company and only that company's rows with one;
sign-in and the board worked over the verified connection; the nightly backup was made and
the restore drill passed (77 tables, every chain of seals as in the backup) and dropped its
scratch database. With `crane_app` present but not granted, the app now runs as the
connecting user and says so, where before no one could sign in.

The provider's own backups are a second copy, not the only one: keep the nightly backup and
copy it off the machine as below.

Under a web address the company already has, give the app a name of its own beside the
main site, such as `crane.example.com` next to `www.example.com`, and link to it from the
main site with a plain "Sign in" link to `https://crane.example.com/login`. Point that name
at the app's machine (an `A` record, and `AAAA` for IPv6, where the domain's DNS is kept),
set `DOMAIN` to it, and Caddy gets its certificate.

- **The sign-in form stays on the app's own page, not on the main site.** The app accepts a
  form only from its own pages (`form-action 'self'` and a token on every form), so a form
  copied onto the main site would be refused. And people should learn to type a password
  only on the address that holds the records.
- **Other apps on the same domain cannot reach the session.** Over HTTPS the session cookie
  is named `__Host-cso_session`: the browser keeps it to this one name, never sends it to a
  sibling such as `shop.example.com`, and refuses one planted from there.
- **The app needs its own terms and privacy notice.** A main site's policies written for
  another product do not cover crane inspections, worker files and medical examination
  results. Have the app's own written before real records go in.

What the company is responsible for:

- **Run one copy of the app.** It sends reminders and applies migrations from inside the one
  process. Two copies would send each reminder twice and could race on an upgrade. Scale it
  up, not out.
- **The backups must leave the machine.** A backup on the machine it protects is lost with it.
  Copy the `backups` volume every night to storage that keeps old versions and cannot be
  overwritten or deleted early (for example S3 with Object Lock, or Backblaze B2 with Object
  Lock), in another place. Keep the hashes apart from the backups (`BACKUP_HASH_URL`, or the
  service's log shipped elsewhere). Then a changed backup is caught, not trusted.
- **The records hold medical and personal information.** Medical examination results are in
  the database and in every backup. Under the ADA, an employer keeps what an employee's
  medical examination shows in separate medical files, as a confidential medical record;
  supervisors may be told of the work restrictions it calls for (29 CFR 1630.14(c)(1)). That
  is how the board shows it: who may not work, not why. Use a host that
  encrypts its disks, encrypt the copies of the backups, and give access to the machine and
  the backups to as few people as can do the job. Record who they are.
- **Keep the machine up to date.** Install the operating system's security updates, and
  rebuild the image now and then so the base image's fixes come in
  (`docker compose build --pull`).
- **The images come from Amazon's public mirror** of Docker's official images
  (`public.ecr.aws/docker/library/…`), which does not throttle a busy address the way Docker
  Hub does. They are the same images.
- **Behind a network that inspects TLS**, give the build its CA certificate:
  `docker build --secret id=extra_ca,src=ca.crt .`. It is used for `npm` only and is not
  kept in the image.

## Checks

```
npm run typecheck
npm test            # in-memory PostgreSQL; no server needed
```

## Rules cited

The configuration and the board cite 29 CFR 1926 Subpart CC:

- 1926.1401: the definitions of a qualified person and a competent person
- 1926.1412: inspections
- 1926.1432(a): a lift with more than one crane is planned by a qualified person
- 1926.503(a)(2): fall protection training is given by a competent person
- 1926.1427: operators
- 1926.1425 and 1926.1404: riggers and A/D directors
- 1926.1428: signal persons
- 1926.1435: tower cranes; (d) their safety devices and (e) their operational aids, in place of
  1926.1415 and 1926.1416
- 1926.1417(a): following the manufacturer's procedures, including the load chart for the
  configuration the crane is set up in
- 1926.1417(f) and (n): tagging out, and wind
- 1926.1417(o): staying within rated capacity (the load chart)
- 1926.1402: ground conditions, and (e) hazards beneath the set-up area
- 1926.1404(q): outriggers and stabilizers
- 1926.1415: safety devices
- 1926.1416: operational aids, their repair windows (Category I 7 days, Category II 30 days)
  and the parts-ordered rule; (d) and (e) also say which cranes, by build and date made, must
  have each aid
- 1926.1415(b): no alternative measures for safety devices
- 1926.1424(a)(2): barricading the swing radius
- 1926.1408 and its Table A: power line clearance
- 1926.1431: hoisting people (no more than 50% of rated capacity), and the meeting held before
  people are hoisted
- 1926.1408: the planning meeting when power lines are near
- 1926.1412: a deficiency that is a hazard is corrected before the crane is used

The 75% critical-lift share is the made-up company's own procedure, not a federal rule or an
ASME requirement. Set it to your company's figure. The 20 ft / 50 ft clearance choice is a
cautious reading of 1926.1408: the app uses the larger distance unless the utility has
confirmed the voltage.

A briefing at every crane every day, its topic list and the second-person verification of a
corrective action are also the company's own procedure. The federal rules cited above call for
a meeting before people are hoisted and when power lines are near, and for a hazard to be
corrected before the crane is used; they do not prescribe this form.

**Checked against the eCFR.** Every citation in the construction configuration, the code and
this file was checked against the official eCFR text of Title 29 as of December 15, 2026
(Parts 1910 and 1926). The check found and corrected these:

- The drum rotation indicator is 1926.1416(e)(5)(ii) and the outrigger position sensor is
  (e)(5)(i); there is no (e)(6). Both apply only to equipment made after November 8, 2011,
  and the drum indicator only where the operator cannot see the drum.
- The jib angle indicator (1926.1416(e)(2), luffing jib) was missing. It is added.
- The parts-ordered rule was read too generously: a repair waiting on parts restarted the
  whole window when they arrived. 1926.1416(d)(3) and (e)(3) give 7 days after arrival,
  and 1926.1435(e)(5) and (e)(6) word it the same way for tower cranes. Corrected as above.
- Tower crane aids are 1926.1435(e)(5) (Category I) and (e)(6) (Category II).
- The wind check during assembly and disassembly is 1926.1404(h)(12), and backward stability
  is (h)(11); for tower cranes, 1926.1435(b)(4)(iii) and (ii).
- Asbestos training records are 1926.1101(n)(4).

Rules change. Check the citations again when the eCFR shows an amendment to these sections,
and have counsel or your safety director review how the company procedure reads them.

## Roadmap

Not built yet, in the order I would suggest:

1. **Put it on a host.** The setup is built and tried (see *Putting it on a host*). What is
   left needs accounts: a machine or a platform to run it on, a domain name, storage off the
   machine for the backups, and, for reminders, a mail provider sending from the company's
   domain (SPF, DKIM and DMARC) and a Twilio number registered for A2P 10DLC.
2. **Try the no-signal forms on real phones.** They are tested in Chromium, with phone sizes
   and the network switched off, and Chromium reports the app installable. Before relying on
   them, go through the same steps on the phones the crews carry: an iPhone (Safari, then the
   app on the home screen) and an Android phone. Save a tag, a wind reading and an inspection
   with flight mode on, then turn it off and check that each reaches the crane page marked
   as sent late. This needs the app on a host with HTTPS (item 1): a browser runs the helper
   only for a site served over HTTPS.
