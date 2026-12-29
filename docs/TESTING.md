# Decision Layer — Testing

Eight proof suites plus a read-only build audit, all runnable locally against a seeded database. They are the
quality gates used before every commit/deploy of this project.

---

## 0. Golden rules

1. **Serial only.** Suites share `data/decisionlayer.db` — never run two at
   once, never run ui-smoke twice concurrently (races corrupt assertions).
2. **Seed first when a suite writes.** ui-smoke, scenario-tests, step1-tests,
   step2-tests, step3-tests and step4-tests all mutate the DB (dismissals,
   throwaway cases, comments, a case walked to Closed, approvals, receipts and
   ledger entries, new companies). Standing flow before preview/deploy:
   ```bash
   rm -f data/decisionlayer.db* && npm run seed
   ```
   `scenario-tests` E3 assumes a global analyst who is on no case, so run it
   **before** the step suites (which create cases). The step suites are written
   to tolerate a dirty database and can be re-run. Verified order with a fresh
   seed: `scenario-tests → ui-smoke → verify-security → step1-tests →
   step2-tests → step3-tests → step4-tests → restore-test → step5-tests → step6-tests → step7-tests → step8-tests`.
3. **Server must be running** for all suites (default `http://localhost:4100`):
   ```bash
   npm start        # terminal 1
   ```
4. **Gates per change:** `node --check` on touched files + `npm run build`.
   Full suites before commit; one full ui-smoke + restore-test at the end.

---

## 1. `npm run build` — syntax gate

```bash
npm run build
```
Runs `node --check` on `server/index.js`, `api/index.js`, `public/app.js`
and verifies `node:sqlite` loads. Cheap; run after every edit batch.

---

## 2. `node scripts/ui-smoke.js` — full UI walkthrough (jsdom)

**What:** boots `public/index.html` in jsdom, shims `fetch` with a
cookie-aware jar, asserts the **public welcome page** (the real first screen),
then signs in as Admin through the real form and walks the entire product by
setting `location.hash` and asserting on the DOM.

**23 groups / 182 checks:**

| # | Group | Highlights |
|---|---|---|
| 1 | **Public welcome page** | promise headline, sign-in + sample CTAs, 3 how-it-works steps, language switch (en→fr→en), theme switch (light→dark→light), guest `#/sample` with 3 SAMPLE cards + not-verified warning, Product/Solutions/About header nav, capabilities grid, closing Get Started/Log in CTA, **no workspace chrome pre-login** (`.tab-strip`/`#case-tabs` absent), **sample detail** `#/sample/:id` (money + 8-stage track + findings), **public report** `#/sample/:id/report` (`#report`, 6 KPIs, Print/CSV, SAMPLE watermark) |
| 2a | **Grouped shell + Overview (Phase 9)** | 5 sidebar groups, Overview label, key IA hrefs, account block at the sidebar foot, notification bell, greeting + live date + period selector, 6 linked KPIs, intelligence/analytics/priority/quick/activity sections, findings-by-severity + stage bars, priority-action queue, ledger timeline, period re-scope |
| 1b | Login screen | form, demo accounts, brand — reached from the welcome page |
| 2 | Sign in | app shell, company, sample badge, **home attention feed (`.attention`)** |
| 2b | **Case-first layer** | `.case-card` rows, SAMPLE labels, waiting/all tabs, workspace tab strip, 8-step stage bar, money trio, role banner, findings with “found, not recovered”, portfolio 6 KPIs + table, access-table editor 9×4, server-enforcement copy |
| 3 | Dashboards | 5 dashboards, ≤6 KPIs, charts/empty states |
| 4 | Evidence drill-down | modal shows the source row |
| 5 | Data page | dropzone, datasets, tabs, quality checks |
| 6 | Profile & security | password form, sessions, capability card |
| 7 | Admin pages | users, metric definitions, audit “History of who did what”, **chain verify → CHAIN INTACT** |
| 8 | Detection | run, toast, re-run idempotent |
| 9 | Findings | plain language, rule logic, evidence tables, dismiss flow with reason + restore |
| 10 | Actions | create → detail, two-person rule copy, cancel with reason, schedules CRUD + outbox honesty |
| 11 | Search | home attention again, global search returns results |
| 12 | Screening | ranking, SCOA first, money-at-risk headline, entity detail, 6-figure cap, scenarios, honest fallbacks, recompute |
| 12b | **Home money (Phase 7)** | case-money trio kept separate, “identified ≠ cash” copy, ≤6 headline figures, My-cases waiting state, recent-case links, + New case |
| 12c | **Invites (Phase 7)** | honest no-email note, create → 64-hex `#/invite/` link shown once, pending row, revoke → revoked |
| 12d | **Leaked-password check** | profile change-password rejects `Password123!` with the data-breaches message |
| 12e | **Styles** | 420 px welcome media rule present; light/dark/contrast theme definitions present |
| 12f | **Stakeholder case report (Phase 8)** | `#/cases/:id/report` renders 6 KPIs from role-scoped APIs, findings table, stage track, back-link |
| 13 | Logout | returns to the **public homepage** (spec: never park the visitor in auth chrome) |
| 13b | **Session timeout** | cookie dropped mid-session → route fetch 401 → “Your session ended. Sign in again to continue.” |
| 14 | Runtime errors | zero jsdom/console/window errors |

**Run:** `node scripts/ui-smoke.js` → prints per-check ✓/✗, final
`ALL UI SMOKE CHECKS PASSED` or `FAILED: n check(s)` (exit 1).

**Current: 182/182.**

---

## 2b. `node scripts/step1-tests.js` — Master Build Prompt Step 1 proof

**What:** the Step 1 acceptance proof (foundation: public welcome, sample pages,
sign-up, roles, audit, signed-out walls, themes/sizes). Boots the real frontend
in jsdom, performs a **real sign-up through the form**, then walks an empty
workspace.

**9 groups / 72 checks:**

| # | Group | Proves |
|---|---|---|
| 0 | Signed out, by API | `/api/findings`, `/api/cases`, `/api/ledger`, `/api/home`, `/api/admin/users` → 401; `/api/sample-cases` and `/api/signup-options` answer without a session and carry the not-verified wording |
| 1 | First visit | welcome page (not a login form), no workspace chrome, sample cards; `#/home` while signed out does not render a signed-in page |
| 2 | Sign-up page | own form (not the invite box), all company + profile fields, currency list from the server, password rules shown, weak password refused client-side, checklist ticks all four rules |
| 3 | Real sign-up | signed straight in, company in the header, role Admin, not marked as sample; server side: profile + `admin` role + currency + `companyIsSample:false`; audit has `company.created`, `auth.signup.company_created`, `auth.login.success`; **audit chain verifies** |
| 4 | Empty workspace | `#/home`, `#/cases`, `#/findings`, `#/ledger`, `#/settings`, `#/profile`, `#/admin/users`, `#/admin/audit`, `#/data` all render with content and no runtime error; Home explains what to do next |
| 5 | Isolation | new company sees 0 cases and 0 findings; another company's case is refused without a session |
| 6 | Sign out | Sign out (real menu button) returns to the public welcome page; APIs are 401 again |
| 7 | Keyboard | every field has a real `<label for>`, submit is a focusable button, no positive `tabindex`, skip-to-content link, visible focus ring, Escape handled |
| 8 | Shell | light/dark/contrast themes defined, ≤360 px rule, wider breakpoints, tables scroll inside their card, reduced motion, no fixed width > 360 px, containers use `max-width` |
| 9 | Runtime errors | zero jsdom/console/window errors during the whole walk |

**Run:** `node scripts/step1-tests.js` → `STEP 1: all 72 checks passed` or
`STEP 1: n of 72 checks FAILED` (exit 1). Safe to re-run: the company name and
email are stamped per run.

**Honest limit:** jsdom has no layout engine, so group 8 is a CSS/DOM audit,
not a rendered measurement. The four-size × three-theme pass in a real browser
is still outstanding (tracked in STATUS.md).

**Ordering:** run this suite **before** `verify-security` if you re-use a
database — both sign in repeatedly and the login limiter is per-process.

---

## 2c. `node scripts/step2-tests.js` — Master Build Prompt Step 2 proof

**What:** the case-list acceptance proof. Checks the API shape, then drives the
real UI in jsdom: filters applied through the real controls, and a case created
end to end through the wizard.

**7 groups / 81 checks:**

| # | Group | Proves |
|---|---|---|
| 0 | Row shape | name, sector, stage, owner (a real person), people + case roles, last activity (plain words, no `snake_case`, a time), the three amounts as separate numbers, `waiting`; three seeded SAMPLE cases with sector and **zero received** |
| 1 | Filters | options served by the server; stage / sector / owner / `owner=me` / search / `waiting=1` all narrow server-side; counts follow the filters; a no-match filter is an empty list, not an error; junk values ignored |
| 2 | Isolation | the second company sees none of the first company's cases, a sector filter leaks nothing, and a case fetched by id across companies is 404 |
| 3 | Teams + access table | each seeded case has 3+ members with case roles, the 9-tab level map, the three amounts; the access table is 9 tabs × 4 roles |
| 4 | Test-user switch | listed in sample mode; **refused for a real (non-sample) company created via sign-up** and for a non-admin; switching changes the session and reports `viewingAs`; switch-back restores |
| 5 | New case | analyst may create, executive is told no **and refused by the server**; created case appears under its sector, stores the chosen owner (not the creator), starts Draft with zero money, carries the SAMPLE label in a sample company, is audited, and an owner outside the company is refused (400) |
| 6 | The screen | cards show name / stage / owner / people / last activity / sector / found-approved-received / SAMPLE; filter bar present and populated from the server; choosing a sector narrows the list and the filter note appears; clear-filters restores; the waiting toggle works; "Switch test user" is offered to an admin in sample mode; the wizard asks for sector and owner and creates a case that is then findable by its sector |
| 7 | Runtime errors | zero jsdom/console/window errors |

**Run:** `node scripts/step2-tests.js` → `STEP 2: all 81 checks passed` or
`STEP 2: n of 81 checks FAILED` (exit 1). Uses one sign-up per run (the
sign-up limiter allows 20 per hour per connection), so re-running is safe.

---

## 2d. `node scripts/step3-tests.js` — Master Build Prompt Step 3 proof

**What:** the case-workspace acceptance proof. Checks the nine tabs through the
API for each role, walks a throwaway case through every stage, then opens the
real workspace in jsdom and clicks all nine tabs.

**7 groups / 96 checks:**

| # | Group | Proves |
|---|---|---|
| 0 | Header + waiting-on | the case header carries the nine tabs, sector, owner and last activity; stage info names the next step and its responsible role; `waitingOn[]` is a real list of `{who, whoRole, what, since}` |
| 1 | Nine tabs | an Admin opens all nine (Overview is the case header; the other eight have their own endpoint) |
| 2 | Role-specific views | Executive: no Data tab (403 from the server), no Team, but Actions + Ledger; decision banner. Department: a narrower tab set, Data/Analysis/Team all 403, Findings + Activity 200. Someone not on the team: 404 on every tab |
| 3 | Stage tracking | Draft → Data ready → Findings → Action proposed by the analyst; skipping a stage and unknown stages refused; the analyst is refused at Approval **with the responsible role named**; the Executive moves it on; back without a reason 400, with a reason 200 and the reason kept; Admin walks it to Money received; closing without a sign-off note 400, with one 200; a closed case has no next step and nobody waiting; every move is in the timeline and the audit trail |
| 4 | Team tab | members with case roles; an access level in the spec's five words (the Executive shows Approve); tabs + abilities per person; the access table is still 9×4; an Executive cannot add people; an owner can add and remove, both audited |
| 5 | Activity timeline | events carry names and times; comments and hand-offs share the timeline; a Department user is narrowed to their unit and told so; a posted comment comes back with author and time |
| 6 | Report tab | the report loads, keeps the three amounts separate, says who generated it and when; the findings CSV exports; a Department user cannot export |
| 7 | The screen | jsdom: nine tabs for an Admin, header shows sector/owner/last activity, Overview shows **Next step** and **Who is waiting on whom**, the three amounts, the eight-stage track; each of the nine tabs renders content with no runtime error; Team shows the Access level column and explains the five words; Activity shows the timeline and offers comments/hand-offs; a Department user gets fewer tabs and a hidden tab says it is hidden *and* that the server refuses it too; zero JS errors |

**Run:** `node scripts/step3-tests.js` → `STEP 3: all 96 checks passed`, or
`STEP 3: n of 96 checks FAILED` (exit 1).

**Notes:** the stage group creates one throwaway case ("Stage walk …"), adds the
Executive to it and walks it to Closed — reseed before a preview. Like the other
suites it runs against a live server on `:4100`.

---

## 2e. `node scripts/step4-tests.js` — Master Build Prompt Step 4 proof

**What:** the actions / approvals / Decision Ledger acceptance proof. Drives the
real API on case 1, then proves the guarantees *in the database itself*, then
clicks the Actions and Ledger tabs in jsdom.

**8 groups / 100 checks:**

| # | Group | Proves |
|---|---|---|
| 0 | Three numbers + chain | Found / Approved / Received come back as three separate numbers; the company ledger chain verifies; every entry carries `hash` + `prevHash`; no gaps in the company chain; every entry shown on the case is sealed into that chain |
| 1 | Propose | an Analyst proposes (201); the row shows proposer and time, `iProposed`, no Approve button; the Executive is offered Approve/Reject; an Executive cannot propose (403); a 2-character title is refused; the new proposal appears in "who is waiting" as an approval; a proposal changes neither Approved nor Received |
| 2 | Approve / reject | the proposer cannot approve their own action (403); no note or a 2-letter note → 400; a different Executive with a note → 200, the row shows Approved + approver + note; approving twice → 400; the approval becomes a ledger entry with its amount; Approved grows by exactly the expected value while Found and Received do not move; the chain still verifies. Rejection: no reason / short reason → 400, with reason → 200 and the reason kept, the rejection is a ledger entry (the decision *not* to chase the money is permanent) and never counts as Approved |
| 3 | The work | an Analyst cannot start work (403); start → in_progress; starting twice → 400; completing without a note → 400; completing with a note → 200 with completedAt; a case action records no recovered cash and completing adds nothing to Received |
| 4 | The money | a Department user cannot record an expected value (403), an Analyst can (201, hashed entry), zero refused; expected ≠ received; an Analyst cannot sign off (403), an Executive sign-off works (**regression: this used to be a 500**) and no-note is refused; an Executive cannot confirm received (403), proof under 10 characters → 400, a Department user records the receipt (201) and **it does not count yet**; the pending amount is shown separately; the Executive is offered the second check and the confirmer is not; "who is waiting" says the proof needs a second person; the confirmer cannot verify (403); a different person verifies (201) → Received grows by exactly that amount, Approved and Found do not move, nothing is left pending; **the same receipt cannot be verified twice** (400 — no double counting) |
| 5 | The database itself | the triggers exist (`ledger_append_only_update/delete`, `actions_sod_approver_not_proposer`); `UPDATE` and `DELETE` on the ledger are refused; a self-approval is refused; the row is unchanged; a `VACUUM INTO` copy verifies clean; editing one number in that copy breaks the chain **at that entry**; the live ledger is untouched |
| 6 | Company ledger | entries with hashes, `chain.ok`, `/api/ledger/verify` ok; a Department user gets 403; the case ledger exports as CSV for the report |
| 7 | The screens | Actions tab shows *Proposed by …*, *Status: …*, *Approved by …* or *Approver: not yet decided*; the Executive gets Approve…/Reject…, the modal requires a note, approving on screen updates the row; the Analyst has no Approve button and is told why; the Department gets Start work → Mark done… and the action ends as Done; the Ledger tab shows **Hash chain verified**, a Chain column of short hashes, the three amounts, the sign-off card for the Executive, the *confirm money received* card for the Department and no sign-off card; the signed-off and verified entries are on screen |
| 8 | Runtime errors | zero jsdom/console/window errors |

**Run:** `node scripts/step4-tests.js` → `STEP 4: all 100 checks passed` or
`STEP 4: n of 100 checks FAILED` (exit 1).

**Notes:** the suite is re-runnable — money assertions are deltas from whatever
the ledger holds when it starts. It leaves approvals, receipts and ledger
entries behind, so reseed before a preview. Group 5 opens
`data/decisionlayer.db` read-mostly from the test process (a second connection)
and only ever writes to a temp copy.

---

## 2f. `node scripts/step5-tests.js` — Master Build Prompt Step 5 proof

**What:** upload and cleaning, the data-health dashboard and the findings
engine. Uploads deliberately messy CSV/XLSX files over the real API, reads the
database directly to prove the original is untouched, then checks the rules and
the role walls.

**8 groups / 63 checks:**

| # | Group | Proves |
|---|---|---|
| A | Upload | a CSV uploads as invoices with a preview, a row count and a suggested mapping; an Excel workbook uploads the same way; `.exe` is refused with a reason and an audit entry; a binary file renamed `.csv` is refused (not parsed as text); an empty file is refused |
| B | Mapping | the screen offers the canonical fields; a mapping missing required columns is refused and names them; a full mapping saves |
| C | Cleaning | messages the prompt demands: duplicates (1), missing required (1), **impossible dates such as 31/02/2026** (1), non-numeric amounts (1), blank keys (1) and **mixed currencies** (1); the report lists the currency codes with row counts (NGN 7 · USD 1), names the file's main currency and flags the file as mixed; clean vs flagged rows add up; sample rows carry their issue lists. Then, straight from the database: raw cells are exactly what was uploaded, nothing is rewritten, formula-looking text is stored as text, and row order/numbering is preserved |
| D | Reversible change | a row can be excluded (reason kept), re-included, and whole issue groups excluded/re-included in one move; `dataset.row.excluded` and `dataset.row.included` are both in the audit log |
| E | Import | rows with blank keys, missing required values, bad dates or bad amounts are held back; a mixed-currency row is **not** held back (a warning, not an error); the dataset becomes active with its imported count; importing twice is refused; the dataset can be deactivated without deleting it |
| F | Data health | per file: rows, status, duplicates, missing required, **date problems and amount problems reported separately**, mixed currencies with the codes, a completeness percentage; the dashboard carries a 0–100 score and ≤6 headline figures |
| G | Findings engine | all five named checks exist as rules (unbilled work, **price below contract — added in this step**, discount without approval, overdue invoices, contract terms); the price-below-contract rule states what it checks and how the value is computed; detection runs with every rule reporting a count; findings carry rule + severity + amount; a finding opens with a plain explanation, its rule, and its evidence rows; evidence is masked per role; dismissing without a reason is refused, with a reason works, and can be undone |
| H | Who may do what | department and executive cannot upload (403); executive cannot read raw rows (403); another company sees neither the dataset nor its rows (404); a signed-out visitor cannot upload (401) |

**Run:** `node scripts/step5-tests.js` → `STEP 5: all 63 checks passed` or
`STEP 5: n of 63 checks FAILED` (exit 1).

**Notes:** the suite creates datasets and findings and mutates the sample
company, so reseed before a preview. It reads `data/decisionlayer.db` with a
read-only connection for the "original file untouched" and audit assertions.

---

## 2g. `node scripts/step6-tests.js` — Master Build Prompt Step 6 proof

**What:** dashboards and reports. Checks the five role dashboards over the real
API, then boots the real frontend in jsdom (only `fetch` is pointed at the test
server) and clicks through the screens and the print button.

**6 groups / 59 checks:**

| # | Group | Proves |
|---|---|---|
| A | Role dashboards | admin, executive, finance, operations and department each get their own dashboard; each names its own figures (executive: identified/approved/received, overdue, collection rate, approvals waiting, decisions this month; finance: receivables, unbilled, disputed, >90 days, average days to pay, ageing buckets; operations: delivery-vs-billing gap, stuck work, units with overdue money; department: only that person's own tasks and cases, and never `insufficient` while tasks are open) |
| B | Three numbers, never summed | every dashboard carries identified / approved / received **separately and labelled**; identified excludes company-screening findings (so the ₦1.14bn-of-screening figure cannot masquerade as leakage); no figure equals identified + approved (i.e. nothing adds them together); labels survive into the rendered screen |
| C | Labels, colour, exports | the labels are the prompt's words; severe money is bad-coloured and received is good-coloured; CSV exports answer for the roles entitled to them and are **refused (403) for an executive** (aggregate-only role) and a department user; the stakeholder report itself still opens for an executive |
| D | Case report | one click from a case to `#/cases/:id/report`; the report states what was **decided** in plain words, the **next steps generated from the current state**, and a **one-page stakeholder summary** carrying the same three numbers; the Print / Save as PDF button fires the browser print dialog; a sample case report is watermarked SAMPLE |
| E | The screens | dashboards, the portfolio report and the case report all render in jsdom with no console errors and no "undefined"/"NaN" text; the trio strip is present and its three numbers are shown as three separate labelled values |
| F | What-if is a scenario | the forecast what-if answers with a base figure beside every scenario figure and says it is a what-if; it exports as CSV; nothing in the payload claims recovered cash |

**Run:** `node scripts/step6-tests.js` → `STEP 6: all 59 checks passed` or
`STEP 6: n of 59 checks FAILED` (exit 1).

**Notes:** needs the server running against a seeded database. It only reads for
most checks (no company data is mutated), so it can run after any other suite.
The jsdom run is **not** a real browser: it proves the DOM and the click
handlers, not layout, CSS or the OS print dialog.

---

## 2h. `node scripts/step7-tests.js` — Master Build Prompt Step 7 proof

**What:** security, alerts and collaboration. Checks the security check-up, the
sessions/devices list and revocation, the role walls, live alert evaluation,
comments with @mentions, hand-offs and the digest outbox — then boots the real
frontend in jsdom to prove the two screens that changed.

**8 groups / 78 checks:**

| # | Group | Proves |
|---|---|---|
| A | The check-up | the security page reports eight controls, each with a label, a one-of-four verdict, a plain value and an explanation; the audit chain is **verified** rather than assumed; sessions are part of the check-up; an admin without a second factor is named in the text, not hidden |
| B | Sessions & devices | active sessions are listed with who, device, address and idle time; exactly one is marked "this device"; the device name is described as self-reported and *not* proof of identity; loopback/private addresses are labelled rather than shown raw; the list never crosses companies (both directions); an admin can end someone else's session, that person is **really** 401 on their next request, the revocation is audited, and they can sign in again |
| C | Role walls | analyst, executive and department all get 403 on the session list and on revoke; another company gets 404 on this company's session; the digest queue (`/api/schedules`) is 403 for department and analyst, 200 for executive and admin; a department user still gets 200 on their own alerts |
| D | Alerts | the catalogue names every rule with severity and parameter spec; every rule reports a **live** computed value; a department user's rules are scoped to their cases and say so, and the company-wide number is never presented as the same figure; non-admins cannot change a rule (403), unknown codes 404; an admin can switch a rule off, a switched-off rule **never fires even when true**, and switching it back on is audited |
| E | Comments | a case member can comment; the mention count is returned and the message states that people outside the case can never see it; the comment is audited (`case.comment.added`) and appears on the timeline with its author; a 1-character comment is refused; a same-company non-member cannot comment or read the activity (403/404); another company gets 404; only the author may edit |
| F | Hand-offs | an analyst hands the case to the executive with a note; it appears as an open hand-off, the case's "waiting on" list names the person and repeats the note, `/api/home` counts it, closing it removes it from that list, only the person it was handed to (or an admin) may close it, closing twice is refused with a reason, both actions are audited, and a message lands in the outbox for the recipient |
| G | Digests | a bad recipient address is refused with a reason; a schedule can be created, run (writes a `logged`, never `sent` entry), paused and deleted while the outbox record survives; every response carries the "no SMTP is configured, never claimed as sent" note; create/run/delete are audited |
| H | The screens | the security screen renders the check-up rows, the session rows and a Sign out button, repeats the "not proof of identity" warning, and throws no console errors; a department user's alerts screen shows their rules, the "limited to your cases" badge, and a plain "digests are an Admin/Executive matter" panel instead of an error |

**Run:** `node scripts/step7-tests.js` → `STEP 7: all 78 checks passed` or
`STEP 7: n of 78 checks FAILED` (exit 1).

**Notes:** this suite **mutates** the sample company (it comments, hands off,
creates and deletes a digest schedule, and revokes a session), so reseed before
showing the app. It reads `data/decisionlayer.db` read-only to confirm the audit
entries. The jsdom run is not a real browser: layout and CSS are unproven.

---

## 2i. `node scripts/step8-tests.js` — Master Build Prompt Step 8 proof

**What:** Ask — plain-English questions answered only from stored rows, with
server-computed figures and citations. The suite asks the real questions over
the real API, then opens the Ask screen and a cited ledger entry in jsdom.

**7 groups / 53 checks:**

| # | Group | Proves |
|---|---|---|
| A | Answers from rows | the three-amounts question is understood as its own intent; every answer echoes the question, carries a server `computedAt`, states whose rows it used and states that **no language model wrote or changed a number**; overdue, leakage, approvals, data health and forecast each answer with figures, and the overdue figure **matches the executive dashboard** rather than being calculated a second way |
| B | Three amounts never summed | identified / approved / received in Ask equal the dashboard trio **to the naira**; no figure equals their sum; company-screening findings are excluded (the ₦1.14tn screening total can no longer appear as leakage); a completer's reported recovery is labelled as unverified; with nothing second-checked the answer says the only cash figure is zero |
| C | Real citations | every citation is an in-app link; finding and action citations resolve over the API (200); ledger citations carry the entry id in `#/reports?entry=N` and that id exists in the ledger |
| D | Role walls | signed out gets 401; a department user's identified figure equals **their** dashboard, not the company's; the scope is named; the company-wide approved total never appears in their answer; the company ledger is 403 for them and Ask does **not** hand it to them either — they get their cases' entries, and that citation really opens |
| E | Refuses to guess | an unmatched question returns `help` with `matched:false`, no figures at all, and a note saying it will not guess; empty and >300-character questions are refused (400); every suggested question actually answers something |
| F | Audit | asking writes `chat.asked` with the intent and the size, and **the question text is not stored** |
| G | The screen | the Ask screen renders the answer, separate figure cells, clickable citations, the scope badge and "Computed by server code at", with no console errors; `#/reports?entry=<id>` opens the ledger with the cited entry highlighted |

**Run:** `node scripts/step8-tests.js` → `STEP 8: all 53 checks passed` or
`STEP 8: n of 53 checks FAILED` (exit 1).

**Notes:** the suite only reads data and writes audit rows, so it can run after
any other suite. The jsdom run is not a real browser: layout and CSS are
unproven. Ask is deterministic intent matching, not a language model — the
suite proves the answers agree with the dashboards, not that arbitrary phrasing
is understood.

---

## 3. `node scripts/scenario-tests.js` — API scenarios & personas

**What:** cookie-aware `fetch` against the live server; logins only in
groups A–D; group E writes to a throwaway case it creates.

| Group | Coverage |
|---|---|
| **A. CWG Plc** | Scenario 1 assertions: revenue vs cash, billing lag, thin provisions — figures asserted against server output with tolerances |
| **B. SCOA Nigeria** | Scenario 2: receivables spike, leverage, audited-vs-unaudited conflict, NGX-filing ask |
| **C. Transcorp Power** | Scenario 3: single-buyer concentration, provisions, signed≠cash, unrecognised interest excluded, what-ifs (slip ≈14 months of revenue, 10% loss ≈ ₦23.7bn uncovered), source conflicts, honest “—” for TG |
| **D. Persona access** | Role matrix endpoints, `/me` ↔ matrix consistency, per-role API denials (exec can’t run screening/datasets; dept can’t read ledger), dashboard scope notes, visibility-filtered search |
| **E. Case layer (40)** | Sample labels, non-member list empty + 404 IDOR, header levels, exec/dept 403s on Data/Team/Analysis, findings/ledger baselines, wizard create, propose → self-approve 403 → exec approve 200, proof required → second check rules, ledger totals separate, stage forward/back reasons, switcher (deny/switch/me/list/switch-back), matrix GET/PUT-403, handoff note required, comment mention + non-member 404, exports 200/403/404, stats after stage moves |

**Run:** `node scripts/scenario-tests.js [baseUrl]` (default
`http://localhost:4100`).

**Current: 100/100.** Note: each run adds one throwaway case — reseed after
batch runs.

---

## 4. `node scripts/verify-security.js` — security battery

**What:** 80 checks across authentication, authorization, isolation, exports
and tamper-evidence: login success/failure paths, lockout/limiter behaviour,
MFA flows, single-use reset, role-denied routes for all four roles,
cross-company zero-leak probes, export gating, upload defences, security
headers, audit-chain verify, rate-limit headers, outbox honesty, sample-mode
labels.

Group G covers the **session lifecycle**: the cookie lasts the idle window
(HttpOnly, SameSite=Lax), a session that has been idle 5 minutes is still valid
and **using the app renews the cookie** (this was the "signs out too quickly"
bug — the cookie used to be issued once and never refreshed, so an active person
was signed out 30 minutes after signing in), the idle 401 says
`ended: {reason:'idle', minutes:30}`, and the absolute limit reports
`reason:'expired'`.

**Run:** `node scripts/verify-security.js [baseUrl]`

**Current: 75/75.**

---

## 4b. `node scripts/build-audit.js` — is the whole thing actually there?

**What:** a read-only feature audit. It signs in as the four demo roles plus the
second company's admin and asks each feature for its data once, then prints a
verdict per row: *built*, *built (no rows)*, *refused by role* (the wall doing
its job) or *NOT BUILT*. Nothing is written, so it is safe on a seeded DB while
the app is running.

**Run:** `npm run audit` → a table of 47 probes with a summary line. Exit code 1
only if a probe errors.

**Current:** 44 built and serving data, 1 built-but-empty (the access table
returns a map, not rows), 2 refused by design (Executive has no Data tab;
connectors are not built), **0 missing, 0 errors**. Results are written up in
[BUILD-VERIFICATION.md](BUILD-VERIFICATION.md).

---

## 5. `node scripts/restore-test.js` — backup & restore

**What:** creates a backup of the live DB (kept in `backups/`), restores it
into a temp file, then re-verifies row counts (findings = base + linked case
flags), the **audit hash chain**, and the **Decision Ledger chain** on the
restored copy.

**Run:** `node scripts/restore-test.js`

**Current: PASSED** (example: 91 audit entries + 25 ledger entries verified
after restore; findings 204 = 181 + 23 case-linked).

---

## 6. Manual / exploratory checks

Not automated (see [ROADMAP.md](ROADMAP.md) for automation ideas):

- Real-browser click-through of the hand-test checklist in the README’s
  companion STATUS doc (wizard persistence, switcher banner, mobile widths).
- Keyboard-only navigation and screen-reader pass (WCAG 2.2 AA).
- 200% zoom, reduced motion, high-contrast theme legibility.
- Slow-network behaviour (first paint, skeletons, offline message — last one
  not built).

---

## 6b. Running the whole battery (order matters)

Several suites assume a **fresh seed**, because they assert on counts and on
"untouched sample data". Running them one after another against the same
database produces false failures (for example `scenario-tests` E3/E12 after the
demo cases have been edited by another suite). The reproducible order:

```bash
npm run build
rm -f data/decisionlayer.db* && npm run seed          # fresh world
node --experimental-sqlite server/index.js &          # :4100
npm run test:step1 … test:step9                       # 72 81 96 100 63 59 78 53 120
node scripts/ui-smoke.js                              # 185
# restart the server before each of these (the login limiter counts 60/15min)
node scripts/scenario-tests.js                        # 100
node --experimental-sqlite scripts/verify-security.js # 80
npm run restore-test                                  # PASSED
npm run audit                                         # 56 built / 0 missing
npm run test:persistence                              # 51 (own port 4321)
npm run test:prod                                     # 110 (own ports 4331/4332/4333/4399)
npm run test:integration                              # 68 (own port 4335 + peer 4398)
npm run test:providers                                # 52 (own port 4336 + peer 4397)
npm run test:attack                                   # 96 (own port 4340 + mail peer 4391)
npm run test:ui-tabs                                  # 200 (own port 4341, own DB)
sh scripts/install-browser.sh && npm run test:responsive  # 942 in real Chromium (own port 4351)
npm run test:a11y                                     # 17
npm run load-test                                     # numbers
```

## 6i. External connections (`scripts/ext-tests.js`, 68 checks)

**What:** the Phase 9 claim - that this app really talks to the outside world -
proved against peers that behave like the real thing, all inside the test process:

| Peer | Behaves like | What it checks about us |
|---|---|---|
| `/s3/<bucket>/<key>` | MinIO / any S3-compatible store | the `Authorization` header shape, the `x-amz-content-sha256` **body hash**, and that the uploaded object really is the encrypted `DLBAK1` file |
| `/idp/*` | Microsoft Entra / Okta / Keycloak | a real RSA-2048 signature on the ID token, PKCE S256 (it recomputes the challenge), `client_secret_basic`, the nonce |
| `/hook` | a customer's webhook receiver | recomputes `X-DL-Signature` with the secret the app handed out |
| `/collect` | Splunk HEC / Elastic / Wazuh | parses the NDJSON and verifies the batch signature |
| `/feed.csv` | a billing system's CSV export | that a real pull happened and the rows landed as a dataset |

**Groups:** `1.` signature maths (incl. AWS's published SigV4 example, byte for
byte) · `S.` offsite backups (11) · `I.` SSO (16, incl. replayed state, forged
signature, wrong tenant) · `W.` webhooks (13, incl. retry → abandon, metadata
refusal) · `A.` audit forwarding (7, incl. resume) · `C.` scheduled pulls (8) ·
`O.` the Admin screen's access control (3).

**Ports:** 4335 for the app, 4398 for the peers. Both are released when the suite
ends; a leaked peer holds 4398 and the next run fails with `EADDRINUSE` - kill it
(`ps -eo pid,args | grep ext-tests | grep -v grep`).

**What it does not prove:** that a *particular* vendor's IdP accepts our exact
request (only a real tenant can), that a real bucket accepts our signature (only
a real bucket can), or anything about browser behaviour of the redirect. Those
are stated as unverified in `docs/INTEGRATIONS.md` §7.


## 6j. Provider adapters (`scripts/provider-tests.js`, 52 checks)

**What:** the Phase 10 claim — that a connector can read a vendor's API, not just a
CSV file. One peer serves every vendor shape, and it is the peer that does the
checking:

| Peer route | Behaves like | What it checks about us |
|---|---|---|
| `/oauth/token` | Xero / Intuit / Salesforce token endpoints | `grant_type=refresh_token`, the **Basic** client credential, and refuses a revoked refresh token |
| `/xero/api.xro/2.0/Invoices` | Xero Accounting | our Bearer token **and** the `xero-tenant-id` header |
| `/qbo/v3/company/123/query` | QuickBooks Online | that we send the documented `select * from Invoice` query |
| `/sheets/v4/spreadsheets/SHEET1/values/…` | Google Sheets values.get | our API key |
| `/sf/services/data/v60.0/query` | Salesforce REST | that we follow `nextRecordsUrl` to page two |
| `/rest/items?page=n` | any paginated JSON API | that we stop when a page comes back empty |
| `/rest/big`, `/rest/redirect`, `/rest/notjson`, `/rest/unauthorised` | a misbehaving source | 5 MB refusal, redirect refusal, non-JSON refusal, 401 surfaced with the vendor's own message |

**Groups:** `1.` catalogue · `P.` one real pull per adapter (Xero, QuickBooks,
Sheets, Salesforce two pages, generic REST two pages) · `T.` tokens (refresh once,
reuse, refresh again when the vendor said the token is already dead, a revoked
token fails the run and imports nothing) · `F.` folder drop (read once, newer file
read again, `..` refused, missing folder named) · `J.` inbound push of JSON and
Excel · `S.` no secret in any API response, credential encrypted at rest ·
`R.` the fences (unknown provider, 5 MB, redirect, the override gate proved with
the flag **off**).

**Ports:** 4336 for the app, 4397 for the peer, both released at the end.

## 6k. Red team (`scripts/attack-tests.js`, 96 checks)

**What:** the app is attacked rather than described. Every check sends a real
request, or reads the real source, and asserts the answer.

| Group | What it tries |
|---|---|
| `A.` session | no cookie, forged cookie, traversal-shaped cookie, replay after sign-out, session fixation, step-up bypass, password change without the current password, self-promotion |
| `B.` tenant isolation | every cross-tenant read by id (case, dataset, rows, export, users, connector), role walls (Executive, Analyst) |
| `C.` injection | SQLi in sign-in/search/filters, NoSQL-shaped body, `__proto__` pollution, stored XSS, malformed and oversized bodies, path traversal, binary-as-CSV, `.exe` extension, null byte |
| `D.` transport | CSP (no `unsafe-inline`/`unsafe-eval`, `frame-ancestors`), nosniff, referrer policy, no `X-Powered-By`, CORS, CSRF by Origin, `no-store`, no stack traces |
| `E.` secrets | 9 endpoints scanned for the Resend key, the app key, the cron secret, password hashes; the bundle and source maps scanned too |
| `F.` abuse | credential stuffing, reset-token leakage in a response, account enumeration, push flooding |
| `G.` SSRF | metadata IP, loopback, `file://`, a repointed vendor base URL |
| `H.` business logic | segregation of duties, self-approval, over-limit approval, self-delete, last-Admin removal, tenant selector in a query string |
| `I.` source | XSS sinks in `innerHTML` (bare text fields), `eval`/`new Function`, `child_process`, SQL built from request input, `npm audit`, `.gitignore`, the key absent from the whole checkout, the spreadsheet prototype guard |
| `J.` mail | a real send through a peer that plays Resend: Bearer key, documented body shape, the reset link inside the message, the key absent from the outbox row and the repo, and a production boot refusing `resend` with no key |

**Ports:** 4340 for the app, 4391 for the mail peer.

**Honest limits:** a static scan is heuristic — group `I.` flags a *new* bare
text interpolation, it does not prove the absence of every sink. Group `D.`
reads headers; no browser engine executes the CSP here.

## 6l. Every tab, every button, and the phone layout (`scripts/ui-tabs-tests.js`, 200 checks)

**What:** the app is walked as a user would walk it — the 29 hash routes in the
router, the tabs inside screens, every enabled button and link-button on every
screen, the header search, the sidebar / phone bar / "More" sheet, and the
sign-out path — and then the layout rules are read out of the stylesheet.

**How it runs:** own server on **4341**, own DB in `$TMPDIR/dl-ui-tabs`, seeded
by `server/seed.js`, so it never touches `data/`. Local jsdom shims for
`fetch` (real HTTP to 4341), `matchMedia` at a chosen viewport width, and a
pop-up/download stub that records what the page tried to do.

| Part | What it asserts |
|---|---|
| 1. routes | the router really has a route table; all 29 routes render with a heading and no JavaScript error |
| 2. buttons | every enabled `button` and `a.btn` inside `#view` is clicked; each must fire a request, change the screen, open a dialog, copy something, or be a deliberate export — **inert: 0** |
| 3. tabs | Cases list, Dataset (preview / clean / map), Findings (list / rules) and Reports (reports / ledger): every tab either changes the content or marks itself `aria-selected` |
| 4. chrome | sidebar links, phone bar links, "More" sheet (incl. sign-out), header search: open, type, run a search, close on Escape |
| 5. other roles | the same walk as Analyst / Executive / Department — each sees their screens and none of the ones their role forbids |
| 6. sign-out | the session really ends: a private call afterwards returns 401 |
| 7. responsive rules | viewport meta; the 760 px phone breakpoint; `.table-wrap{overflow-x:auto}`; a `max-width:100%` guard on tables; `.data.kv` rows stacking at 560 px; the sidebar going off-canvas with `.nav-toggle` to reopen it; single-column grids; 44 px tap targets in the phone bar; no `100vw` width; `overflow-wrap`; `img{max-width:100%}`; no text below 11 px; dark theme; `svg` with a `viewBox` so charts scale; no fixed-width block wide enough to break a phone |
| 8. wiring | every `data-*` attribute a template emits has a reader (attribute selector or `dataset`), and no handler is registered for an attribute nothing emits |

**Honest limits:** jsdom has no CSS engine and no layout, so this proves the
markup and the *rules*, not the pixels. There is no real touch, no iOS Safari,
no scrollbar-width measurement, and `@media` blocks are pattern-matched rather
than evaluated. Treat "responsive" here as "the rules that keep a phone usable
are present and the DOM is sound", not "I looked at it on a phone".

## 6m. The layout in a real browser (`scripts/responsive-browser.js`, 942 checks)

Everything above runs in jsdom, which has **no CSS engine and no layout**. This
one drives a real Chromium and measures the rendered boxes.

**Setup (once):**

```bash
npm i --no-save puppeteer-core @sparticuz/chromium   # 74 MB, npm only - no CDN
npm run test:responsive                             # own server on 4351, own DB
SHOTS=1 npm run test:responsive                     # also writes docs/screens/*.jpg
```

`@sparticuz/chromium` ships the browser inside the package; its `al2023` libs are
unpacked to a temp dir and put on `LD_LIBRARY_PATH` by the script. Nothing is
downloaded from outside npm, and the packages are deliberately **not** in
`package.json` — a 74 MB binary is not a dependency of the app.

**What it measures, at 320 / 360 / 414 / 768 / 1024 / 1440 px:**

| Part | Assertion |
|---|---|
| 0. CSP | the page has no inline `<script>` and no `on…=` attribute, so the browser will actually run it |
| 1. every screen | 31 screens × 6 viewports: the screen renders, `documentElement.scrollWidth` never exceeds the viewport, no JavaScript error, no text under 11 px |
| 2. tap targets | every control (buttons, `.btn`, tabs, inputs, selects, nav links) is at least 44×44 up to 1024 px |
| 3. the phone bar | visible at 360 px, every item a 44 px target, the sidebar off-canvas and reopened by the menu button, nothing trapped under the fixed bar even scrolled to the very end |
| 4. wide tables | the rule catalogue keeps its width inside the page; every `.table-wrap` really has `overflow-x` |
| 5. landscape | 740×360 rotation on three screens |
| 6. the report | `docs/RESPONSIVE.md` — a table per viewport and per screen; `docs/screens/` gets JPEGs at 360 and 1440 |

**What the browser found that jsdom could not** (all fixed):

| Finding | Why jsdom missed it |
|---|---|
| **11 buttons did nothing**: every "Cancel" / "Close" / "Got it" / "Back" in a dialog, and the clickable dataset rows, used inline `onclick=`. The CSP sends `script-src-attr 'none'`, so the browser refused to run them | jsdom does not enforce CSP |
| An inline `<script>` applying the saved theme was blocked too (theme flashed back on every load) — moved to `/boot.js` | same |
| The page scrolled **532 px wide at 360 px** on every screen: the top bar could not fit seven controls | no layout |
| `min-width: auto` on grid children let a table inside a card push the whole page sideways (Reports was 618 px at 320 px) | no layout |
| `select` and filter controls stayed 36-38 px tall on touch widths (cascade order, plus two inline `min-height:34px`) | no cascade |
| Chart labels were 9-10 px, and three pieces of chrome text 10-10.5 px | computed styles are not resolved |
| Long API endpoints (`span.code-inline`) had no `overflow-wrap`, so Admin → Connections was 13 px over at 360 px | no layout |

**Honest limits:** this is Chromium at the stated widths with an emulated touch
device — not iOS Safari, not Android Chrome, not a real finger. `deviceScaleFactor`
is 1 (a Retina screen is not exercised), OS font scaling and 200 % browser zoom
are not exercised, and 44 px is a measured box, not a usability study.

## 7. Interpreting failures

| Symptom | Likely cause |
|---|---|
| ui-smoke timeout on a page title | Label renamed in a plain-language pass — update the wait string to the current copy |
| ui-smoke `.case-card` = 0 | Wrong tab (admin on *Waiting* has none) or cases.js not evaluated after app.js |
| scenario E “throwaway” failures | User IDs shifted — personas are seeded in file order (6=tunde, 7=ngozi, 8=emeka, 9=bisi, 10=yusuf, 11=chika, 12=dayo, 13=femi) |
| Chain verify TAMPER | A migration touched `audit_log`/`ledger` hashed fields — stop and plan chain regeneration |
| EADDRINUSE / port clashes | Only one server per port; stop the loser before restarting |
| Flaky pass | Two suites ran concurrently — always serial |
| verify-security E-group all 429 | Failed-login noise inside the 15-minute window — clear it (`DELETE FROM login_attempts`) or restart the server (the IP counter is per-process) |

## 8. CI (not yet)

There is no GitHub Actions workflow yet; suites run manually (roadmap item).
Suggested future pipeline: `build → verify-security → scenario-tests →
ui-smoke → restore-test` on a seeded ephemeral DB, serial inside one job.

---

## 2j. `node scripts/step9-tests.js` — Master Build Prompt Step 9 proof

**What:** connectors to billing/ERP exports, language on the account, and the
regional-hosting statement. The suite stands up a throwaway HTTP server that
pretends to be a billing system's CSV export (it can answer, 404, hang, serve a
7 MB file, demand a bearer token or return nothing), drives the real connector
API against it, then opens the real Connectors and Settings screens in jsdom.

**9 groups / 120 checks:**

| # | Group | Proves |
|---|---|---|
| A | What a connector honestly is | exactly two connector kinds exist (pull, push); the manual upload is shown as the comparison point; every entry states its limits; the catalogue names what is **not** supported (no vendor app store, no OAuth, no two-way sync) |
| B | Push delivers rows | an admin creates a push connector; the token is shown once and only its `sha256` is stored; a caller **with no session** can post a CSV; the rows become a dataset + raw rows (`status = uploaded`, not imported); the push is audited with its row count; an unknown token gets 401 and creates no dataset; an empty push is refused and audited with `empty_body`; a push larger than 5 MB gets **413 with a reason** (not a generic 500) and is audited `too_large`; hammering a token ends in **429 with a Retry-After and a stated limit** (60 per token / 300 per address per 10 min), stored nothing, audited `rate_limited`, while a different connector's token keeps working |
| C | Pull delivers rows, and fails loudly | the file is fetched with the stored bearer header (the fake system records it), rows land as a dataset, the run is recorded with rows + dataset, and the connector remembers `last_run_at/last_status/last_rows`; a 404, an empty file, a 7 MB file and a source that never answers each produce a **failed** run with a reason a human can act on, nothing imported, and an audit entry; the timeout fires near the 8 s limit; a source that **redirects to the metadata service is refused**, an endless redirect loop stops with "redirected too many times", and an ordinary redirect to the file still works |
| D | Safety rails | metadata endpoint (`169.254.169.254`) and non-http schemes are refused at creation; a nameless connector is refused; analyst can list and sync but cannot create or delete; executive and department users get 403 on the list; signed-out gets 401; pausing kills the token immediately; rotation kills the old token and the new one works; another company cannot see or run these connectors |
| E | Delivered rows wait for a human | a second sync makes a second dataset; **no findings appear** from syncing alone; the new dataset shows on the Data screen as an upload ready to clean and map |
| F | Language | `languages()` offers en + fr; both dictionaries have the same 116 keys, no blanks; all 90 `T()` keys the app asks for exist in both; the Settings screen really switches the menu, phone bar and sign-out to French and sets `<html lang>`; no menu label ever shows a raw key; the choice is saved to the **account** (`users.language`), survives a fresh sign-in, and an unknown language is refused without overwriting the current choice; the change is audited |
| G | Regional hosting | `/api/admin/region` names the platform and region, says `durable: false`, states one-deployment-one-region, and lists what is **not offered** (per-company region, residency guarantee, failover); every option carries a trade-off, the managed-database option is labelled "not built", and the payload says none of it is a switch on the screen; an analyst gets 403 |
| H | The Connectors screen | real jsdom render: connectors and run history appear, the "not in dashboards until imported" note and the "not supported" list are on screen, the token **hint** shows instead of the token, the push limit is stated on screen, the menu links to it, and the screen raises no script errors |
| I | Audit trail | all seven connector actions are in the audit log, and no audit entry contains a token or a credential |

**Not covered:** no real browser (layout/CSS unproven), no real billing or ERP
system (the fake one is a local Node server), no scheduled/cron sync (a run is
started by a person pressing Sync or by the source pushing), and no
multi-region deployment — the hosting section documents that it does not exist
rather than pretending it was tested.

---

## 2k. Database readiness check (manual, repeatable)

There is no automated suite for "is the database complete", because the honest
answer depends on which database you mean. This is the recipe used, and its
result on this build:

| Check | Command | Result |
|---|---|---|
| Every table exists | `SELECT name FROM sqlite_master WHERE type='table'` | **33 tables**, 29 indexes, 3 triggers |
| Seeded business data | row counts per table | **1 506 rows** — 2 companies, 13 users, 3 cases, 217 findings, 9 actions, 18 ledger entries, 274 invoices, 178 payments, 25 contracts, 7 datasets, 576 raw rows |
| Empty by design, self-healing | `alert_rules` before/after first `/api/alerts` | **0 → 5** on first visit; `sessions`, `login_attempts`, `invite_tokens`, `schedules`, `email_outbox`, `backup_log`, `connectors`, `connector_runs` fill on use |
| Upgrading an existing database | build a Step 8 database, run the current `db.js` against it | `users.language` and `connectors`/`connector_runs` added; **all rows kept**; `POST /api/admin/audit/verify` → *"Verified 38 entries. The chain is intact"*; the app boots, logs in and serves dashboards against it |
| Backups | `POST /api/admin/backups` | written **inside `DATA_DIR`** with the real path in the message; `npm run restore-test` → RESTORE TEST PASSED |
| Production durability | `GET /api/admin/region` | **`durable: false`** — the Vercel demo keeps SQLite in `/tmp` per instance and re-seeds on cold start |

None of this makes the deployed demo a durable database; it proves the schema,
the seed, the upgrade path and the backup path are real, and states the one
thing that is not.

---

## 2l. `node scripts/persistence-tests.js` — "nothing is lost"

**What:** the promise that a refresh, a sign-out or a restarted process does not
throw away somebody's work. The suite signs in and out over the real API, drives
the real case-wizard in jsdom with **empty device storage**, then spawns its own
copy of the server on a private port and data directory, kills it with SIGKILL
and starts it again.

**6 groups / 50 checks:**

| # | Group | Proves |
|---|---|---|
| A | Sign out and back in | a case and a comment written before signing out are both there afterwards; the case count is identical; the session really ends on logout (401 for the API while signed out) and the saved language comes back with the account |
| B | Refresh | a page loaded with the existing cookie is signed in — a refresh is not a logout |
| C | Drafts on the account | a draft round-trips through `/api/drafts/case-wizard` with its fields and timestamp; **another user cannot read it**, a signed-out visitor gets 401; a draft name that is not a plain name (spaces, path climbing) is refused; an oversized draft gets 413; the real case: the wizard opens on a device with **nothing in local storage** and restores the draft from the account, saying where it came from; typing saves it again within a second; deleting removes it |
| C2 | Column-mapping picks | a fresh upload needs a mapping; picks stored under `mapping-<id>` come back on the **mapping tab of a page with empty device storage**, the screen says they were unsaved, the values are really selected, and **Discard** clears them |
| D | Process restart | a private instance is seeded, a case + connector + language saved, then the process is **SIGKILLed** and restarted: sign-in works, every case row is still there, the case and connector are readable, the language stuck, and the connector's token still resolves |
| E | Taking the data out | `GET /api/admin/export` returns a real SQLite file (`SQLite format 3`) that opens and holds the same rows, the export is audited, and analysts / signed-out callers get 403 / 401 |

**Not covered:** no real browser (jsdom), no test of a second *machine* (the
"other device" case is simulated by an empty `localStorage`), and nothing here
can make ephemeral serverless storage durable — group E proves you can always
take a copy out, which is a different (and honest) claim.

---

## 2m. `npm run test:prod` — production readiness (TODO.md Phases 0–6)

**What:** the claims in [`docs/PRODUCTION-READINESS.md`](PRODUCTION-READINESS.md)
and `TODO.md`, turned into executed checks. The suite starts **its own server**
on port 4331 with its own data directory, plus a local HTTP mail gateway and
error sink on port 4399 (and two extra short-lived servers for the refused and the accepted production boots), so every result comes from code doing real work — no
mocks of the parts that matter.

**8 groups / 110 checks:**

| # | Group | Proves |
|---|---|---|
| C | Configuration fails closed | a full production environment validates clean; a placeholder key, `/tmp` data dir, `COOKIE_SECURE` off, the published demo password, `MAIL_TRANSPORT=outbox` and a short `CRON_SECRET` are each **refused**; the same env is only warnings in development; and a real `NODE_ENV=production` boot **exits non-zero** naming each item |
| O | Observability | `/api/health` answers unauthenticated; `X-Request-Id` is issued and echoed; `/api/ready` names its checks and separates "can serve" from "would run a company on this"; `/api/metrics` is 401 anonymously and Prometheus text with the token (counters + histogram); a malformed request gets a 500 with a request id, reaches the error webhook, and the webhook body carries ids rather than personal data; the access log is one JSON object per line |
| R | Password reset (the P0 fix) | the response contains **no token** and no fake email; the link is delivered through the transport; the outbox row is `sent`/`http` with a **redacted** body; the link works once, then 400; the old password fails and the new one works; re-issuing invalidates the previous link; an unknown address gets the identical reply **and no mail** |
| M | Mail accounting | redaction removes tokens; a gateway that refuses a recipient leaves status `failed` with the reason and **no** `sent_at`; the retry job counts the attempt |
| J | Jobs | 401 without a credential, 401 with a wrong bearer, 200 with `CRON_SECRET`; catalogue of 5+ jobs with descriptions; analyst 403; unknown job 404; runs recorded with trigger/status/duration/finished_at; **a second claim on a running job does not duplicate it** |
| P | Retention & erasure | plan lists 8+ operational tables and says business data is not touched by the timer; purge without the password → `step_up_required`; dry run deletes 0; a confirmed purge deletes aged rows, they are gone, the purge is audited and **cases survive**; erasure needs the exact address, then anonymises the identity, blocks sign-in and keeps the audit record |
| B | Backups | refused without the password; created encrypted with the `DLBAK1` magic and no SQLite header; manifest written; verification decrypts, matches SHA-256 and reads real rows; a wrong key and a tampered byte both fail; a verified backup **restores** into a database with the same people; the documented `restore-backup.js --verify` works, and refuses a damaged file |
| S | Identity hardening | database download needs the password header; temporary password issued by an Admin signs in but blocks everything until changed; a changed password cannot be set straight back; audit exports as NDJSON with hashes; a second server started with `MFA_REQUIRED_ROLES=admin` **blocks the product** until TOTP is enrolled, while still allowing enrolment; TOTP enrol/verify; 10 recovery codes, one works once; session list marks the current device and revokes another |

**Not covered:** anything requiring a real mail provider (the gateway is local),
SSO (no IdP), Postgres (no server), and a real browser.

---

## 2n. `npm run test:a11y` — accessibility (axe-core in jsdom)

Nine screens (sign-in, home, cases, findings, data, profile, Admin → users,
Admin → Operations, Admin → security, settings) are rendered with the real
frontend against the real API and audited with **axe-core 4** (MPL-2.0).

**17 checks:** no **serious or critical** violations on any screen (10 screens, including the Phase 9 Admin → Connections screen), plus explicit
structure checks (language declared, exactly one `<h1>`, images have `alt`,
buttons keyboard-reachable, skip link present). Minor/moderate findings are
printed but do not fail the run.

This audit found and fixed a real defect: the FX-rate inputs on Admin → Security
were unlabelled (axe `label`, critical).

**Not covered:** `color-contrast` and anything needing layout or paint is
disabled in jsdom and must be checked in a browser (Playwright cannot be
installed in this environment), so contrast is **unverified**.

## 2o. `npm run load-test` — throughput and latency

20 concurrent signed-in sessions, 8 seconds, mixed read endpoints.

**Measured on this machine (single Node process, one SQLite file):**

```
requests   2669 in 8.1s  (331 req/s)
latency    p50 53.4 ms · p95 114.5 ms · p99 159.4 ms · max 507.4 ms
errors     0.00%
PASS: p95 < 2000 ms and error rate < 2%
```

Indicative, not a capacity plan: it says the product is not accidentally slow on
one node, and says nothing about a multi-instance deployment.

## 2p. `node scripts/restore-backup.js --verify <file>` — the restore drill

Decrypts an encrypted backup, compares the SHA-256 against its manifest, opens
the copy as SQLite and counts companies/users/cases/ledger/audit rows. A damaged
file exits 1 with `RESTORE REFUSED`. Proved inside `test:prod` (group B) and by
hand:

```
key:        app-key/hkdf/backup-v1
decrypted:  ok (AES-256-GCM authentication tag verified)
sha256:     matches the manifest (975b6e2a8e29f1f4…)
contents:   45 tables · 2 companies · 13 users · 3 cases · 38 ledger rows · 201 audit rows
VERIFIED — the file is intact, decryptable and complete. Nothing was overwritten.
```
