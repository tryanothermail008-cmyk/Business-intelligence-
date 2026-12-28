# Decision Layer — Product (as built)

This is the product specification **as implemented** through Phase 6. Where a
spec item is partial or missing it is marked *(not built)* or *(partial)* and
listed in [STATUS.md](STATUS.md).

---

## 1. The case-first principle

- **Every dashboard opens on a case list.** The app boots to `#/cases`.
- **A case = one scenario → one Case Workspace** holding all analysis for that
  case only (data, findings, analysis, actions, ledger, team, activity, report).
- **Several people work one case**, each seeing a job-built view of the *same*
  source of truth: Admin, Analyst, Executive, Department.
- **Nothing leaks between cases.** Non-members get `404` before any data is
  read; wrong-level tabs get `403`. Hiding tabs in the browser is only the
  polite layer — enforcement is server-side on every route.

## 2. The three SAMPLE cases

Created by `npm run seed`, labelled **SAMPLE: based on public company reports,
not verified findings**. Every figure carries its source; Admin can remove them
(they are ordinary rows). Full figures and citations:
[docs/SAMPLE-DATA.md](SAMPLE-DATA.md).

| # | Name | Entity | Stage (seeded) | Severity | Due |
|---|---|---|---|---|---|
| 1 | Work done but not yet billed | CWG Plc (tech services) | Action proposed | high | 2026-12-26 |
| 2 | Customers owe more than a year of sales | SCOA Nigeria (vehicles) | Findings | critical | 2027-01-09 |
| 3 | One large customer pays slowly | Transcorp Power (power) | In progress | critical | 2026-12-31 |

- Case 1: revenue +41% → ₦65.6bn, unbilled work 1.6 → 11.6bn, operating cash
  flow +5.805 → **−2.168bn**, dividend ₦1.767bn.
- Case 2: revenue −38.4% → ₦8.36bn, money customers owe 0.904 → 11.49bn,
  borrowings +115% → 12.017bn, cash −74%; audited vs unaudited sources
  disagree → action is “ask for the NGX filing”.
- Case 3: money owed 298.39 → 468.39bn, provision 15.47 → 23.16bn, one
  government buyer (NBET), settlement talks reported; what-ifs: 12-month
  payment delay, 10% never paid.

Seeded Decision Ledger (expected values only — **no recovered amounts**):
case 1 ₦8.0704bn expected, case 2 ₦11.49bn expected, case 3 ₦23.679bn
expected + ₦23.679bn action approved.

## 3. Teams (fictional) and test-user switcher

| Case | Team |
|---|---|
| 1 | Ada (Admin), **Tunde (owner/Analyst)**, Ngozi (Executive), Emeka (Billing) |
| 2 | Ada, **Bisi (owner)**, Yusuf, Chika (Credit Control), Dayo (Sales) |
| 3 | Ada, **Tunde (owner)**, Ngozi, Femi (Revenue Collections) |

- Each member has a **case role** (Admin / Analyst / Executive / Department)
  plus a **unit** for department users — it can differ from their global role.
- **Team tab** lists every member, their per-case role, unit, and global role.
- **“Switch test user”** in the user menu (sample mode, Admin only,
  server-enforced): you are really signed in as that person; `/api/auth/me`
  returns `viewingAs`; a banner offers **Switch back**. Every rule is enforced
  as if they logged in themselves.

## 4. Roles

| Role | Can do |
|---|---|
| **Admin** | Set up team, data, rules, access — **cannot approve money actions unless also assigned Executive on that case** |
| **Analyst** | Prepare, investigate, propose, forecast; enters *expected* values only |
| **Executive** | Review, approve/reject with reason, sign off closing, confirm second checks |
| **Department** | Own-unit tasks, upload evidence, confirm money received (second person verifies) |

## 5. Access matrix (server-enforced)

Levels: **None / View / Comment-level view / Edit / Approve …** as words below.
Stored in `settings` key `case_matrix`, editable at **Settings → Who can see
and do what** (`#/admin/matrix`), Admin only (PUT returns 403 otherwise).

| Tab | Admin | Analyst | Executive | Department |
|---|---|---|---|---|
| Overview | View | Edit (full) | View | View (own unit) |
| Data | Edit | Edit | **None** | **None** |
| Findings | View | Edit (full) | View | View (own unit) |
| Analysis | View | Edit (full) | View | **None** |
| Actions | View | Propose | Approve | Edit own tasks |
| Decision Ledger | View | Enter expected | View + Sign | Confirm own (needs proof) |
| Report / Export | Edit + Export | Edit + Export | View / Export | **None** |
| Team / Settings | Edit (Owner) | **None** | **None** | **None** |
| Activity | All | View | View | Own unit |

**Separation of duties (all server-side):**

- proposer ≠ approver (self-approve → 403),
- approver ≠ money-received marker, received needs evidence + a second check,
- the person who confirmed receipt cannot verify it (403),
- every stage move backwards and every override logs a reason.

## 6. Stages

`Draft → Data ready → Findings → Action proposed → Approval → In progress →
Money received → Closed`

- Progress bar with icons + words; **person responsible** shown per stage
  (Draft/Data ready/Findings → analyst; Action proposed/Approval → executive;
  In progress → department; Money received → executive; Closed → done).
- **Going back requires a reason** (400 without one); **closing requires a
  sign-off note**. Forward moves are confirmed; the next responsible person
  sees the case in *Waiting on me*.

## 7. Case list (first screen for everyone)

Rows/cards show: name (+ SAMPLE badge), **my role**, **stage**, **sector**,
severity (icon + colour + word), **owner**, **who is involved** (count + first
names, full team and case roles in the tooltip), **last activity** (plain words,
when, by whom — from the case timeline, not a guessed timestamp), **money we may
be losing (found)**, approved, received, open flags, due date, and a
**“⏳ Waiting on you”** badge with the reason.

- Tabs: **Waiting on me / My cases / All I can see**, then **filters**:
  search (name, summary, sector, owner), **stage**, **sector**, **owner**
  (including “Me”) and **“Waiting on me only”**, plus clear-filters. Dropdown
  values come from the server and only list what this person may already see;
  tab counts follow the filters, and a note says which filters are on.
- Sort: last update, due date, severity, money.
- **+ New case** for allowed roles (Admin, Analyst — enforced on the server),
  friendly empty states.
- Above the list: **“What needs my attention today”** — top three items.
- Home keeps its own attention feed (`.attention` rows).

**Proof:** `scripts/step2-tests.js` (81 checks) — row shape, server-side
filters, isolation between companies, teams + access table, the sample-mode
test-user switch, and the new-case flow end to end through the real UI.

**Workspace proof:** `scripts/step3-tests.js` (96 checks) — all nine tabs per
role (open where allowed, 403 where not), the full stage walk with its rules,
the Team tab's access levels, the Activity timeline, the Report export, and the
workspace screen itself in jsdom.

## 8. New case — 4-step wizard

1. **Describe it** (name, plain summary, **sector** with suggestions,
   optional due date)
2. **Choose the team** (**case owner** — you by default — then people, case
   role and unit)
3. **Data and checks** (standard-checks toggle; honest note that new cases
   start with no figures until data is uploaded)
4. **Review and create** → created as **Draft**, with the sector and owner
   shown on the review and in the case list. The owner must be an active
   person in the same company (checked on the server).

Draft is saved on the device (localStorage) as you go
*(server-side drafts: not built)*. Case copying as a template: **not built**
(copy hint only).

## 9. Case Workspace tabs

Tab strip shows only tabs the role can open (server returns levels).

| Tab | Content |
|---|---|
| **Overview** | Role-specific block (Admin quick links / Analyst workspace / Executive decision view / Department “My part”), stage bar + responsible person, **Next step** card, **Who is waiting on whom** card, money trio, top flags, due date |
| **Data** | Figures from public reports with source + audited flag next to every number, datasets, risk score |
| **Findings** | Flags with severity, amount (**found, not recovered**), link to full finding detail + evidence rows |
| **Analysis** | ≤6 KPIs (worry score, money at risk, DSO, leverage, provision coverage, months in arrears), what-if runs (slip months / never-paid %) re-runnable by edit-level roles, full metric table with sources |
| **Actions** | Propose form; each action shows **who proposed it and when**, its status in words, **who approved it and their note** (or “not yet decided”), the expected value (expected, *not* received), start/completion times; SoD badge (“You proposed this”); approve / reject (reason required) / start / complete (note required) with required notes |
| **Decision Ledger** | Totals kept **separate** (found / approved / received); **Hash chain verified — N entries** at the top (or *Chain BROKEN at entry #N*); every row shows its short chain code (full hash + link on hover); pending receipts shown apart from the received total; enter-expected (Analyst), sign-off (Exec), confirm received with proof (Dept), second check (a different person, once per receipt) |
| **Team** | Members with their role on this case and their **access level** (None / View / Comment / Edit / Approve, from the access table for that role — the same person can have a different level on another case), the tabs they can open, a plain list of what they can do, add/remove (owner, audited), read-only matrix of who-can-do-what |
| **Activity** | Comment composer (@mentions), four handoff buttons with required notes, merged history of events/comments/handoffs (who/when/why) |
| **Report** | Printable report with watermark line (“Exported by … — sample data”), Print/PDF, CSV exports (watermarked, audited, level-gated) |

**The case header** shows name, SAMPLE badge, sector, stage + severity, **owner**
(a named person), when it was opened and the **last activity** in plain words.

**Who is waiting on whom** is a real list, not a guess: the person who owns the
next stage, open hand-offs, proposed actions waiting for an approval, and money
recorded as received but not yet second-checked — each with who, what and since
when. A closed case says nobody is waiting.

**Found / approved / received are always kept separate** — expected value
never counts as cash. A receipt recorded by one person is *pending* until a
different person checks the proof, and one receipt can only be checked once, so
the same cash can never be counted twice.

**The database enforces the two promises**: triggers refuse any edit or deletion
of a Decision Ledger entry (append-only) and refuse an approval whose approver is
the person who proposed it (separation of duties). The hash chain then makes any
edit — were one possible — detectable at the exact entry.

## 10. Collaboration

- **@mentions** in comments → mentioned users get an outbox email *and* the
  comment is visible only to the case team.
- **Handoffs** with a required note: *Send for approval, Assign to department,
  Ask for more proof, Return to analyst* → target sees it in *Waiting on me*.
- **Alerts**: in-app attention rows + waiting badges + `#/alerts` page;
  email goes to the **outbox** (status `logged`, never claimed sent — no SMTP).
- **Concurrent edits**: comments return `409` and keep both versions
  *(keep-both for other forms: not built — they fail safely)*.
- Every change is logged with who/when/why (case events + audit log).

## 11. Portfolio and reports

- **`#/portfolio`** — every case you can see side by side: exactly 6 KPIs
  (cases, found, approved, received, waiting on me, due ≤14 days), a sortable
  table with overdue/critical rows highlighted, attention list.
- **Case report** — per-case printable/CSV report.
- **`#/reports`** — existing company-level reports (stakeholder report with
  approved/recovered figures, CSV export).

## 12. Plain language

Glossary labels (exact) used throughout:

| Term | Shown as |
|---|---|
| Revenue leakage | Money we may be losing |
| Receivables | Money customers owe us |
| Contract assets | Work done but not yet billed |
| Impairment / ECL | Money we may not get back |
| Reconciliation | Matching our records |
| Audit log | History of who did what |
| MFA | Extra sign-in check |
| RBAC | Who can see and do what |
| Anomaly | Something unusual |

- Every number has a one-line “What does this mean?” tooltip.
- Errors say what happened and how to fix it; no codes shown to users.
- Short guide + Help entry points on every page (topbar Help, settings hub).

## 13. Design and responsiveness

- Calm/premium, one primary action per screen; status = colour + icon + word.
- **Light / dark / high-contrast** themes (topbar toggle + Settings).
- Instant shell + skeletons; auto-save (wizard draft); confirm risky actions;
  undo where safe (e.g. restore dismissed finding).
- Home = “What needs my attention today”; global search (`/`-style overlay)
  covers pages, findings, and cases (visibility-filtered); “Recently opened”.
- Settings hub: Profile & security, Appearance, Notifications, Language &
  currency *(public pages translated en+fr via `i18n.js`; signed-in screens
  English for now)*, Privacy & data, Team &
  access, Help, Security checkup.
- Responsive: phone = one column + bottom nav (Home, Cases, Actions, Reports,
  More), tables→cards, ≥44px targets; tablet two columns; desktop multi-panel.
  WCAG-friendly markup (aria labels, focus states, reduced-motion support)
  — **formal AA audit: not done**.

## 14. Company (portfolio-level) features carried from Phases 1–5

- Upload → auto-map → quality checks → cleaning → datasets (labelled SAMPLE).
- Dashboards: executive, finance, operations, department, data-health
  (≤6 KPIs each, charts, honest empty states).
- Detection rules → findings with evidence rows; dismiss/restore with reason.
- Actions workflow (two-person), hash-chained Decision Ledger, stakeholder
  report.
- **Ask**: plain-English answers computed from stored rows with citations.
- **Forecast**: cash-flow + what-if with explicit assumptions.
- **Screening** (Phase 5): Nigerian companies ranked by collection risk from
  public filing figures; entity detail with source lines, scenarios, honest
  fallbacks when components are missing (Transcorp Group scores “—”).
- **Alerts** rules + **scheduled digests** → outbox.
- **Admin**: users/roles, metric definitions, rules, FX, audit chain
  verification, backups (manual trigger + list), security settings, retention.

## 15. Public welcome page and sign-up by invite (Phase 7)

- **First screen = welcome page** for anyone without a session (the app never
  opens straight on login): the promise — *“Find the money your company is
  losing, decide what to do, and prove it came back.”* — Sign in + See a
  sample case, how-it-works in 3 steps, who-it-is-for strip (finance, sales,
  operations, executives), trust note (no AI training on your data, AI never
  acts without approval, SoD on money actions), footer help/contact/legal.
- **Language (en/fr) and theme (light/dark/contrast) switches live in the
  welcome header**; the public pages are translated through `public/i18n.js`
  (signed-in screens are still English — scaffold, not full translation).
- **`#/sample`** shows the 3 SAMPLE cases without an account, from the
  unauthenticated `/api/sample-cases` (server-computed figures, SAMPLE label,
  “not verified findings” warning).
- **Self-serve sign-up creates the company** (`#/signup`, Master Build Prompt
  Step 1): company name, reporting currency, your name, work email and a
  password that meets the policy (including the embedded leaked-password
  check). One safe step creates the company, the profile, the **Admin** role
  and the audit entries (`company.created`, `auth.signup.company_created`,
  `auth.login.success`) inside a single transaction — a half-made company
  cannot exist. A new workspace starts **empty and honestly so**: the form
  asks you to confirm that, pages show empty states that say what to do next,
  and nothing is labelled as a result until real data is imported.
- **Invitations add the rest of the team**: an Admin creates a 7-day
  single-use link on Users & roles (shown once, copy button, revoke list).
  Opening `#/invite/<token>` sets name + password and signs the person in with
  the invited role. There is no mail server, and the UI says so instead of
  pretending an email was sent.
- **One email, one account**: sign-in looks accounts up by email, so a second
  sign-up with an existing email is refused in plain words (409) rather than
  creating a duplicate that cannot sign in. Signed-out deep links to
  signed-in pages (`#/home`, `#/cases`, …) show sign-in with “Sign in to open
  that page.” instead of silently rendering the page.

## 16. Home money summary (Phase 7)

- Home leads with **three separate numbers** over the cases you can see:
  **Identified** (money we may be losing — not yet recovered), **Approved**
  (agreed to pursue — still not cash), **Received** (cash actually recorded
  back). Summed server-side with the same `caseStats` the case workspace
  uses; roles see only their visible cases.
- Then: attention feed, **My cases** (waiting-on-me state, recent cases,
  **+ New case** for admin/analyst), phase note. Headline budget stays at
  ≤6 figures per view (dashboard KPI strip drops to 3 when the trio shows).

## 17. Stakeholder reports + design refresh (Phase 8)

- **Design language** codified in [`design.md`](../design.md): deep charcoal
  (`#0c0b0e`) + warm gold (`#d9b472`), split hero with generated visual +
  SAMPLE stat pill, numbered 01/02/03 steps, ghost "Log in" + gold "Sign up"
  header CTAs. Light theme = cream/gold, contrast = black/gold; the 3-theme
  switch and en/fr switch stay on every public page.
- **Workspace chrome only after login** — public welcome / sample / invite /
  report pages contain no menu, tab strip or case tabs (requirement: tabs show
  in the workspace only after a user is logged in); ui-smoke asserts absence.
- **Sample case detail** (`#/sample/:id`, `GET /api/sample-cases/:id`): money
  trio with separate labels, 8-stage track with the responsible level, top
  findings with explanations and source URLs, decisions taken, report CTA —
  server-computed, no account required, SAMPLE labelled.
- **Stakeholder reports** — same engine for `#/sample/:id/report` (public) and
  `#/cases/:id/report` (signed in): ≤6 KPI band, money bars, finding-severity
  bars, stage track, findings table (top 6), actions table, source + SAMPLE
  disclaimers, Print/PDF (`window.print()`) and client-side CSV (UTF-8 BOM),
  print stylesheet (workspace chrome hidden, report sections never split).
  Signed-in reports pull role-scoped APIs only (server enforces access).
- **Honesty rules held:** money figures are never merged (identified ≠
  approved ≠ received), SAMPLE views carry the "SAMPLE — NOT VERIFIED
  FINDINGS" watermark, every figure is computed by the server, and no fake
  claims are made (no invented emails, users or social proof).

## 18. Enterprise redesign (Phase 9)

- **Three clearly separated surfaces, one design system** (spec in
  [`design-system.md`](../design-system.md)):
  1. **Public website** (`#/`, sample pages, sample reports) — charcoal/gold
     marketing surface with a minimal header (logo, Product, Solutions,
     About, language, theme, Log in, Get Started), capabilities grid,
     how-it-works, trust, closing CTA and footer. No app navigation.
  2. **Authentication** (`#/login`, `#/forgot`, `#/reset?token=`, invite) —
     split brand panel + form card, honest feedback, demo accounts, MFA.
  3. **Authenticated application** — grouped collapsible sidebar + slim
     header; navigation exists only after login.
- **Journey**: public homepage → Log in / Get Started → auth →
  **Executive Overview** (default landing) → logout → public homepage.
  `#/login` while signed in redirects to the Overview; protected routes
  401 to the session-ended login screen; role gates unchanged (hidden
  client-side, enforced server-side).
- **Navigation IA** (validated against real routes): Main (Overview,
  Cases, Findings, Actions, Reports) · Intelligence (Ask P4, Forecasting,
  Alerts) · Analytics (Executive/Finance/Operations/Departments/Data
  Health dashboards + Portfolio) · Data management (Data & uploads,
  Company Screening — admin/analyst) · Administration (Administration,
  Settings) · account block at the foot (Profile & security, Switch test
  user, Sign out). Disclosure state and icon-only collapse persist in
  localStorage; phone keeps bottom-nav + More sheet.
- **Overview homepage** (executive command centre): greeting + live date +
  reporting-period selector + primary action → **Executive KPI band**
  (6 linked cards: active cases, outstanding findings, pending actions,
  active alerts, financial exposure, data health — all computed in
  `GET /api/home`, role-scoped) → **Case money** trio (separate, labelled,
  never merged) → **Decision intelligence** (severity-ranked attention) →
  **Performance & analytics** (findings-by-severity re-scoped by the
  period selector via `?from=`, case-stage distribution — every bar a real
  count, every row links) → **Priority actions** (live queue from
  `GET /api/actions` with status/due/expected value + overdue flags) →
  **Quick actions** (real routes only) → **Recent activity** (Decision
  Ledger, period-filtered; honest findings fallback for department roles).
- **Notifications**: header bell counts `GET /api/alerts` active items and
  links each to its record.
- **Design tokens**: restrained deep-green accent (`#0d7a5a` light /
  `#2ea07a` dark), charcoal-navy sidebar, status colours unchanged,
  spacing/radius/shadow scale, one inline-SVG icon set, reusable KPI /
  money-cell / bar / activity / empty-state components, print rules.
- **Honesty**: no client-side arithmetic, no decorative metrics, empty
  states instead of invented numbers, SAMPLE labelling untouched.

## 19. Connectors, language and regional hosting (Master Build Prompt Step 9)

### Connectors (`#/connectors` — Admin and Analyst)
A connector moves a billing or ERP **export** into the same pipeline a manual
upload uses. Two kinds, nothing else:

- **Pull** — a URL that returns CSV. Optional `Authorization` header (bearer or
  basic), stored encrypted and never returned by the API. Sync is pressed by a
  person; the schedule belongs to the source system. 8-second timeout, 5 MB
  cap, http/https only, cloud-metadata addresses refused.
- **Push** — a private address with a per-connector token (`dlc_…`). The token
  is shown once, its `sha256` is stored, and it can be rotated. Pausing the
  connector kills the token immediately. Callers need no session: the token
  *is* the credential.

Both create a dataset with raw rows in `uploaded` status — **cleaning, field
mapping and import remain manual**, so a sync can never change a dashboard
figure on its own. Every run is recorded (status, rows, dataset, reason);
failures read like "127.0.0.1:4599 answered 404", "the source did not answer
within 8 seconds", "that file is larger than 5 MB". Seven audit actions cover
the lifecycle. The screen states what is **not** supported in the same place
it states what is: no vendor app store, no OAuth consent flow, no two-way
sync, no streaming — a connector is a file transfer with a human in front of it.

### Language on the account
`users.language` (`en` or `fr`), set in Settings, applied to the menu, the
phone bar, the More sheet and sign-out, and stored per person rather than per
browser. A third language is refused rather than silently falling back to
English. Long reports and findings are still English and the Settings screen
says so — a translated label over an English paragraph is honest; a machine
translation of a financial sentence would not be.

### Regional hosting, stated
`GET /api/admin/region` (Admin → Security) prints where this deployment runs,
in which region, where the database file lives, and **that it is not durable**
on the Vercel demo (`/tmp` per instance). It lists what is not offered — a
per-company region choice, a data-residency guarantee, failover between
regions — and the three real options with their costs, including the one that
is "not built" (moving SQLite to a hosted database is a rewrite of `db.js`, not
a setting). It is a statement of fact, not a region picker.

## 20. Nothing is lost (drafts, exports, and what "temporary" means)

**Work in progress is kept on the account.** The new-case wizard saves as you
type to `user_drafts` (`case-wizard`), scoped to you and your company: a refresh,
a sign-out, a second tab or another machine all pick it up, and a colleague on
the same laptop cannot open it. The device copy in `localStorage` stays only as
an offline fallback; whichever copy is newer wins, and the wizard tells you when
it restored something ("your draft from 14:32 came back from your account").
It also remembers **which step** you were on, so a refresh on "Choose the
team" comes back to "Choose the team" with the team list loaded.
Creating the case clears both copies.

**Column mapping is saved as you pick.** Choosing fifteen columns by hand and
losing it to a refresh is the same loss: every pick on the mapping tab is written
to the account under `mapping-<dataset id>` as it is made, and coming back puts
them in the form with a plain note — *"We put your unsaved mapping back. 2
columns you had chosen were not saved yet — restored from 14:32"* — plus a
**Discard** button that returns to the saved mapping. Saving the mapping clears
the draft. Drafts are capped at 32 KB, keys must be
plain names, and the contents are deliberately **not** copied into the audit log.

**Everything can be taken out.** Admin → Security has *Download a copy of
everything*: a consistent snapshot of the whole database in one SQLite file,
made while the app keeps running (`VACUUM INTO`), admin-only and audited. It is
the answer to "what if this deployment loses its storage".

**And the honest part.** On the Vercel demo the database lives in the instance's
temporary space; when the instance is recycled it re-seeds itself. When that is
true, Admin → Security says so in a warning card next to the download button, and
`GET /api/admin/region` returns `durable: false`. Nothing you typed is lost by
the app — the app keeps it; the storage does not keep it. Run the same build with
`DATA_DIR` pointing at a real disk and the question disappears.

---

## 21. Running it for real (operations, in plain words)

The product shipped its sample mode first; this section is what changed when it
had to be fit for a company's own data.

**It refuses to start badly configured.** A production start checks the
environment before serving anything: a placeholder encryption key, a database on
a temporary disk, cookies over plain HTTP, the published demo password, a cron
secret short enough to guess, or no way to send email — each one stops the
process with a list. Admin → **Operations** shows the same list in the browser,
with the item, the reason and what to set. A demo deployment says out loud that
it is not production-ready (`prodReady: false`) instead of looking fine.

**Password resets actually arrive.** Before, the reset link was printed on the
screen, which meant anyone who knew your address could take your account. Now the
link is emailed, works once, expires in half an hour, and using it signs every
device out. If a deployment has no mail server, the screen says so and points to
Admin → People → *Reset password*, where an Admin issues a temporary password
that is shown once and must be changed at the next sign-in.

**It joins the company's existing stack instead of replacing it.** One screen
(Admin → **Connections**) covers what signs people in, what hears from us and
where the data goes: single sign-on against the company's own identity provider
(so nobody has a second password, and leavers lose access when the directory
says so), backups copied to the company's own S3 bucket or MinIO, signed
webhooks for the ERP/warehouse/ticketing system, the audit trail streamed to the
SIEM the security team already watches, and a cadence on every data pull so
"nightly billing feed" is a setting rather than someone pressing a button.
Every one of those changes asks for the password again, because moving company
data somewhere new is exactly the action a stolen session should not be able to
take. Detail, including what is deliberately *not* supported (SAML, SCIM, native
vendor APIs): [`INTEGRATIONS.md`](INTEGRATIONS.md).

**Two-factor can be required, not suggested.** A company can say *"Admin and
Executive accounts must have it"* (`MFA_REQUIRED_ROLES`). Those accounts then
cannot use the product until they have enrolled — but they can always reach the
enrolment screen, so nobody is locked out by the rule meant to protect them.
Ten single-use **recovery codes** cover the lost-phone case.

**Big actions ask for the password again.** Downloading the whole database,
deleting records, erasing a person, taking a backup and issuing a temporary
password each re-check the password of the person asking. A stolen session alone
is not enough.

**Retention finally deletes something — and says exactly what.** The nightly job
removes operational records past their window: ended sessions, used tokens,
delivered mail, abandoned drafts, spent recovery codes. **Imported business data
is never deleted by a timer**; deleting a dataset is a deliberate action, and
removing a person is the erasure workflow, which strips their identity, drafts
and invitations while keeping the audit trail and the Decision Ledger (a payment
approval must remain attributable). The screen states both halves of that
sentence, because "we delete everything after a year" would be a lie and
"nothing is ever deleted" would be a liability.

**Backups are encrypted and provable.** One click (or the nightly job) writes an
AES-256-GCM file with a SHA-256 manifest; **Verify** decrypts it, checks the
hash, opens the copy and reads real rows. It is the difference between "a file
exists" and "this file can bring the company back". Nothing claims to ship it off
the host — that is rclone/restic on your side, documented step by step.

**Nothing scheduled can vanish silently.** Digests, retention, backups and mail
retries are named jobs, run by the host's cron with a secret, recorded with
status, duration and error, and visible on Operations with a **Run now** button.
Two schedulers firing at once do the work once.

**The lights that should be on.** `/api/ready` for the load balancer and the
uptime monitor, `/api/metrics` for Prometheus (requests, errors, latency,
failed mail, failed jobs, storage durability), and an error webhook that carries
a request id so "it broke earlier" becomes a searchable line.

**What is still not there** is stated just as plainly, in
[`ENTERPRISE.md`](ENTERPRISE.md) and on the Operations screen: no SAML, no SCIM,
no native Xero/QuickBooks/SAP API client, no Postgres, one region, and no
independent penetration test yet. (OIDC single sign-on, offsite backups, signed
webhooks, SIEM forwarding and scheduled pulls **are** built — see
[`INTEGRATIONS.md`](INTEGRATIONS.md).)
