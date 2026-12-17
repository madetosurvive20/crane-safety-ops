# Crane Safety Ops

Safety records and daily tools for crane companies, built for two people: the safety inspector and
the manager.

The rule it is built on: **the software advises, the rules decide, a person signs.** No part of
it, AI included, clears a crane, certifies a person, approves a lift or sets aside a refusal.

- Safety numbers come from fixed rules, and each result shows the record and the rule it came
  from. No guesses and no hidden scores.
- AI (to come; see the roadmap) reads notes, finds trends, explains risks with links to the
  records, and drafts. It never makes a safety decision.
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
| **Stop**: not to work until put right | A tag on a crane. Wind at or over the crane's limit. An open hazard on a crane. A monthly or annual inspection overdue or never recorded. A crane assigned today that is not to be used. A person assigned to a role they are not certified for, on that type of crane, that day: expired, suspended, stopped from service, or owing retraining. |
| **To do** | Today's shift inspection is not yet recorded for a crane that is assigned. An inspection is due within 7 days. An assigned person's certification expires within 30 days. Wind at 80% or more of the limit, or a reading for a crane with no limit on record. No lift briefing yet today at a crane that is assigned and in service, or an assigned person who has not signed in to it. A corrective action with no owner, or past its due date. |
| **Worth knowing** | A deficiency being watched from one inspection to the next. A sign-in to a lift briefing that was refused. A corrective action due within 3 days. |

Below that are cards for each crane: in service, not to be used, or down in the yard; up or
down for cranes that are erected; the shift, monthly and annual inspections; open and watched
deficiencies; and each assigned person with a ✓ or ✕ and the reason. After the cards comes a
list of everyone whose certification for a crane role runs out within 30 days.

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

### The app

The app is a small web server with pages built on the server. It works on a phone with no
JavaScript.

| Role | Can |
|---|---|
| manager | Everything an inspector can do, plus register cranes and add people to the roster |
| inspector | The board, assignments, inspections (where designated), taking tags off (where designated), wind limits, the roster, stopping and returning people, entering load charts and planning lifts, checking charts and approving lifts (where designated, and never their own), leading lift briefings (where designated), giving corrective actions an owner and a due date, verifying and cancelling them (where designated, and never their own work) |
| crew | *My day* (their assignments, whether they may work them, their certifications, today's briefing), the cranes, tagging a crane out, the wind log, reading lift plans and load charts, signing in to a lift briefing, leading one at a crane they are assigned to and cleared for, reporting something that needs putting right, and recording progress on an action they own |

Security:

- Passwords are stored only as salted scrypt hashes.
- Each session token is 32 random bytes. The browser gets it in an HttpOnly, SameSite cookie,
  and the database keeps only its SHA-256 hash.
- Every form that changes something carries a CSRF token, and forms posted from another site
  are refused.
- Five wrong passwords lock that user name for 15 minutes.
- Every page sets a strict Content-Security-Policy.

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
verified and one verified and closed. The dates are counted
from today, so the board always has one of each kind of line.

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
| `DATABASE_URL` | Use a PostgreSQL server instead of `./data`. |
| `DATA_DIR` | Where the on-disk data is kept. |
| `PORT` / `HOST` | Where to listen. Default: `127.0.0.1:3000`. |
| `COOKIE_SECURE=1` | Mark the session cookie Secure. Set this behind HTTPS. |

If the database user may not create roles, the app runs as that user and prints a warning.

Still without screens:
- entering certification evidence and decisions;
- designations (who may inspect, take tags off, check load charts and approve lifts);
- A/D (assembly and disassembly) work records.

Until then, enter these through the record functions in `src/db/` (see `src/demo/seed.ts`).
The equipment file export does not yet include tags, wind, photos, load charts, lift plans,
briefings or corrective actions. Corrective actions can't yet carry photos.

The database needs PostgreSQL 15 or later (migration 0010 uses `unique nulls not distinct`).

## Checks

```
npm run typecheck
npm test            # in-memory PostgreSQL; no server needed
```

## Rules cited

The configuration and the board cite 29 CFR 1926 Subpart CC:

- 1926.1412: inspections
- 1926.1427: operators
- 1926.1425 and 1926.1404: riggers and A/D directors
- 1926.1428: signal persons
- 1926.1435: tower cranes
- 1926.1417(f) and (n): tagging out, and wind
- 1926.1417(o): staying within rated capacity (the load chart)
- 1926.1402: ground conditions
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

These citations were written from memory and have not yet been checked against the current
eCFR text. Have them checked before you rely on them.

## Roadmap

These are the approved build steps that remain:

1. **AI layer.**
   - Risk explanations and trends. The risk score is a published weighted formula. The AI
     explains its top three items, with links to the records.
   - Efficiency suggestions: inspection routing, qualified and available crew, renewals moved
     into slow weeks, out-of-service hours by cause. Every suggestion is filtered by every
     safety rule. One that breaks a rule is dropped, not shown with a warning. Nothing moves a
     required inspection past its due date.
   - Reading load charts from photos. A person checks every row against the manufacturer's
     chart before the chart can be used, as for a chart typed by hand.
   - Asking questions of the records, and drafting.
   - Every AI output is recorded write-once: what it saw, what it said, and who accepted or
     dismissed it and why.
2. **More for mobile cranes.**
