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
| **Stop**: not to work until put right | An open hazard on a crane. A monthly or annual inspection overdue or never recorded. A crane assigned today that is not to be used. A person assigned to a role they are not certified for, on that type of crane, that day: expired, suspended, stopped from service, or owing retraining. |
| **To do** | Today's shift inspection is not yet recorded for a crane that is assigned. An inspection is due within 7 days. An assigned person's certification expires within 30 days. |
| **Worth knowing** | A deficiency being watched from one inspection to the next. |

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

### The app

The app is a small web server with pages built on the server. It works on a phone with no
JavaScript.

| Role | Can |
|---|---|
| manager | See the board for any day, assign and cancel |
| inspector | The same (inspection entry is next on the roadmap) |
| crew | See *My day*: their assignments, whether they may work them, and their own certifications |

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

The demo prints a sign-in for a manager, an inspector, a crew member, and the manager of a
second made-up company that sees none of the first company's records. The dates are counted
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

There are no screens yet for registering cranes and people or for entering inspections and
certifications. Today those are entered through the record functions in `src/db/` (see
`src/demo/seed.ts`). Screens for them come with the field tools.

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

These citations were written from memory and have not yet been checked against the current
eCFR text. Have them checked before you rely on them.

## Roadmap

These are the approved build steps that remain:

1. **Field tools.** Shift inspection on the phone, with photos. Out-of-service tags. A wind log.
   Screens to register cranes and people.
2. **Lift planning.** The load chart percentage, outrigger ground pressure, power line clearance,
   and the critical-lift rule (for example, over 75% of the chart). The calculations are fixed
   math with the working shown. A person checks every load chart row that the AI extracts.
3. **Daily lift briefing sign-in.** It refuses people who aren't qualified. Plus a tracker for
   corrective actions.
4. **AI layer.**
   - Risk explanations and trends. The risk score is a published weighted formula. The AI
     explains its top three items, with links to the records.
   - Efficiency suggestions: inspection routing, qualified and available crew, renewals moved
     into slow weeks, out-of-service hours by cause. Every suggestion is filtered by every
     safety rule. One that breaks a rule is dropped, not shown with a warning. Nothing moves a
     required inspection past its due date.
   - Asking questions of the records, and drafting.
   - Every AI output is recorded write-once: what it saw, what it said, and who accepted or
     dismissed it and why.
5. **More for mobile cranes.**
