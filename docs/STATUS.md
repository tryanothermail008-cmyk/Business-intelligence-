# Decision Layer — Status: done / partial / not done

Snapshot of what exists in this repository, what is half-built, and what is
missing. Evidence for “done” = the commit that landed it plus the test that
proves it. Test scores are from the last full run (see [TESTING.md](TESTING.md)).

---

## 1. Build history (all pushed to `arena/449fb22d-business-intelligence`)

| Phase / step | Commit(s) | What landed |
|---|---|---|
| Phase 1 | `39d92df` | Login, roles, company isolation, audit chain, upload/clean, dashboards |
| Phase 2 | `9c692f8` | Rules, findings, actions/approvals, Decision Ledger, stakeholder report |
| Vercel prep | `bbf1688` `9b45732` `6f6443b` `f49efe6` `fcf4ba0` | Serverless entry, vercel.json, env, deploy hardening |
| Phase 3 | `f6dea39` | Evidence detail, two-person rule UX, attention feed |
| Phase 4 | `74cea10` | Ask with citations, cash-flow forecast + what-ifs, alerts, scheduled digests |
| Phase 5 | `a22e39a` | Company screening from filing figures, persona access (28 capabilities) |
| Phase 5 labels | `6ec43f8` `4bee9b2` | Plain-language labels across the app |
| ui-smoke gap closure | `7dd0636` | Screening group + profile access card in ui-smoke |
| **Phase 6 Step 1** | `3078a6b` | Plain-language labels, case-first nav shell, themes, settings hub, phone bottom nav, help |
| **Phase 6 Step 2** | `c19a328` | Case list first screen, 3 SAMPLE cases + teams, per-case roles, editable access table, test-user switcher, 4-step wizard |
| **Phase 6 Step 3** | `bee476c` | Case Workspace: 9 tabs, four role views, stage progress with reasons, admin access-table editor |
| **Phase 6 Step 4** | `d973023` | Actions/approvals/SoD/Decision Ledger proven end-to-end (scenario group E, 40 checks), case-create transaction fix |
| **Phase 6 Step 5** | `56cda11` | Written incident plan + security battery re-run (70/70) |
| **Phase 6 Step 6** | `e4f1af2` | Portfolio group view; comments/handoffs/outbox email already live from the case API |
| ui-smoke case group | `4d893b1` | 16 new case checks; full run 126/126 |
| Cleanup | `4d68ff9` | Scratch probe scripts removed (coverage lives in the suites) |
| **Phase 7 Step A** | `232ebe2` | Public welcome page (first screen), guest `#/sample`, i18n scaffold (en+fr), language + theme switches, 360 px rules |
| **Phase 7 Step B** | `5637506` | Home completion: role-safe case-money trio, waiting-on-me, recent cases, + New case |
| **Phase 7 Step C** | `46f4ba4` | Invite sign-up (7-day single-use SHA-256 tokens, admin UI, honest no-SMTP copy) + embedded leaked-password check |
| **Phase 9** | `aee1e90`…`823534a` | Enterprise redesign: design-system.md + Overview KPI API, grouped collapsible shell, executive Overview homepage, public-site polish, 182-check suite |
| **MBP Step 1** | this branch | Self-serve sign-up: one transaction creates company + profile + Admin + audit entries; signed-out deep links go to sign-in; new `step1-tests.js` suite (70 checks) |
| **MBP Step 2** | this branch | Case list completion: sector, owner, people involved, last activity on every row; server-side stage/sector/owner/waiting filters with clear-filters note; sector + owner in the new-case wizard; `step2-tests.js` (81 checks) |
| **MBP Step 3** | this branch | Case workspace completion: header carries sector/owner/last activity; Overview answers **who is waiting on whom**; Team tab shows each person's **access level** (None/View/Comment/Edit/Approve) plus their tabs and abilities; `step3-tests.js` (96 checks) covering all nine tabs per role, stage rules, team and timeline |
| **Signed sessions** | this branch | Session cookies are signed tokens (`v2.…`); an instance with no session row verifies the signature, enforces idle/absolute limits from the signed timestamp, rebuilds the row and audits `auth.session.resumed`. `APP_ENCRYPTION_KEY` set on Vercel so every instance derives the same key; `sessionHashOf()` replaces raw `sha256(token)` at every call site (logout, MFA verify, switch-user). verify-security 80 checks (G8a-G10) |
| **MBP Step 5** | this branch | Upload and cleaning proved and three real gaps closed: **impossible dates** (31/02/2026) are now refused instead of being rolled forward by JavaScript; **mixed currencies** are detected per file (currency codes + row counts in the cleaning report, shown on the Quality checks screen, and held back only as a warning); **"price below contract"** now exists as a rule (`BELOW_CONTRACT_PRICE`, 11 findings on the sample data) next to the four that already did. Data health reports date and amount problems separately plus a completeness percentage; new `step5-tests.js` (63 checks) |
| **Session + chrome fix** | `8af1ea6` | Two defects reported from the live URL: **(1)** the phone tab bar (Overview / Cases / Actions / Reports / More) rendered at ≤760 px in *every* state, including the signed-out public homepage and the sample pages — it is now owned by the app (`setAppChrome()`; hidden in `index.html`, off on the welcome/sign-in/sample screens, on only once signed in, gone again at logout); **(2)** an active session never slid its cookie, so people were signed out mid-use — `loadSession` now refreshes `last_seen` *and* re-issues `dl_session` with a full `Max-Age`, and every 401 carries `{ended:{reason,minutes}}` so the UI says why. step1-tests 72, ui-smoke 129, security 75 |
| **Production readiness** | this branch | Written assessment in `docs/PRODUCTION-READINESS.md`: **not production-ready for real customer data**, with the reasons ordered by impact — storage is `/tmp` per serverless instance (the app says so itself), `startScheduler()` cannot run without a long-lived process and `vercel.json` has no crons, there is **no email** (so no working password reset), backups are local/unencrypted/unscheduled, retention is a setting with no job behind it, and there is no error tracking, uptime check or load test. What *is* production-grade is listed with its evidence: server-side RBAC and tenant scoping, hash-chained audit + ledger with restore proof, session and cookie handling, CSP/CSRF, bcrypt-12, encrypted connector credentials, SSRF guards, and 1 137 green checks. |
| **Persistence** | this branch | "Nothing is lost, even after a refresh or logging out." Three things were missing and are now real: **(1)** the case-wizard draft was device-only and shared by everyone on that laptop (`dl-case-draft`) — it is now **on the account** (`user_drafts`, `GET/PUT/DELETE /api/drafts/:key`, 32 KB cap, plain-name keys only, scoped to user **and** company, contents never audited), with the device copy kept only as an offline fallback and the newer of the two winning; the wizard restores it on a device that has never seen it and says where it came from. **(2)** there was no way to get the data out of a deployment whose storage is temporary — `GET /api/admin/export` now streams a consistent copy of the whole database (`VACUUM INTO`, admin only, audited `admin.database.exported`), with a "Download a copy of everything" button in Admin → Security and a warning card there whenever `durable: false`. **(3)** nothing proved any of it: `persistence-tests.js` (41 checks) signs out and back in, reloads in jsdom with empty device storage, and **SIGKILLs its own server** before starting it again and re-reading the rows. A second pass extended the same idea to the two other places work vanished: the wizard now **resumes on the step you were on** (with the team list loaded), and the **column-mapping picks are written as they are made** (`mapping-<dataset id>`) and offered back with a "Discard" option; persistence-tests is 50 checks. |
| **Production hardening** | this branch (TODO.md Phases 0–6) | Turned the readiness assessment into working software, each item proved by `scripts/prod-tests.js` (**110 checks**) — **0.** fixed a real account-takeover: `/api/auth/password/forgot` returned the reset token in the response; it is now emailed, single-use, re-issue-invalidates, never in JSON, redacted in the outbox. **1.** `server/config.js` validates the whole environment and a production boot **exits non-zero** on a placeholder key, `/tmp` storage, insecure cookies, the demo password, `outbox` mail or a short cron secret. **2.** `job_runs` + `server/jobs.js` + `/api/jobs/*`: jobs are claimed (no double work), authenticated by `CRON_SECRET` bearer or Admin, recorded with status/duration/error; `ops/crontab.example` and `ops/vercel-crons.example.json` wire the host. **3.** `server/mailer.js` with smtp/http/outbox transports, honest `queued/sent/failed` states and a retry job. **4.** `server/retention.js` (purge executes, dry-run first, audited) and erasure that anonymises a person while keeping the audit/ledger; `server/backups.js` writes AES-256-GCM + SHA-256 manifests, verifies by decrypting and reading rows, and `scripts/restore-backup.js` refuses a damaged file. **5.** request ids, JSON access logs, `/api/health`, `/api/ready`, token-protected `/api/metrics` (Prometheus), `ERROR_WEBHOOK_URL`, and an **Admin → Operations** screen. **6.** `MFA_REQUIRED_ROLES` is a real server-side wall, recovery codes, session inventory with per-device sign-out, password-reuse refusal, step-up password for export/purge/erasure/backups/temp passwords, and NDJSON audit export for a SIEM. Also: axe-core accessibility suite (**17 checks**, which found and fixed unlabelled FX inputs), a load test (**331 req/s, p95 114 ms, 0 errors**), `docs/DEPLOYMENT.md`, `docs/ENTERPRISE.md`, and 45 database tables. |
| **External connections** | this branch (TODO.md Phase 9) | SSO over OpenID Connect (PKCE, server-side state/nonce, JWKS-verified ID token, tenant by Admin-configured domain, first-sign-in provisioning) · offsite backups to any S3-compatible store with a hand-written SigV4 signer checked against AWS's published example · outbound webhooks (HMAC `t=…,v1=…`, queued as rows, retried with backoff, abandoned after 5 with an audit entry, cloud-metadata addresses refused outright) · audit forwarding to a SIEM as signed NDJSON with a resumable cursor · scheduled connector pulls that land as a dataset for review · one **Admin → Connections** screen, every write behind step-up. Proved by `scripts/ext-tests.js` (**68 checks**) against a MinIO-shaped bucket, a real-RSA OIDC provider, a signature-checking receiver and a parsing collector. **Not built:** SAML, SCIM. |
| **Provider adapters** | this branch (TODO.md Phase 10) | Connectors now read a source directly instead of only a CSV file: **Xero** (`/api.xro/2.0/Invoices` with `xero-tenant-id`), **QuickBooks Online** (`/v3/company/{realm}/query`), **Google Sheets** (`/v4/spreadsheets/{id}/values/{range}`, API key or OAuth), **Salesforce** (SOQL + `nextRecordsUrl`), **any REST/JSON API** (dotted records path, optional page parameter, bearer/API-key), and a **folder drop** under `CONNECTOR_FOLDER_ROOT`. Credentials are split — non-secret config in `config_json`, secrets encrypted in `oauth_enc` — so no API response can return one; a refresh token is exchanged at the vendor's token endpoint and the rotated one is written straight back, `expires_in: 0` is treated as dead rather than as "unknown", and **Test credential** / **Replace credential** exist on the screen. Fences: base URLs pinned per vendor (https only; http only for loopback with `ALLOW_PROVIDER_BASE_OVERRIDE=true`), redirects refused, 5 MB / 20 s / 20 pages / 200 000 rows, non-JSON refused, `..` refused. Inbound push now takes CSV, Excel or JSON. Proved by `scripts/provider-tests.js` (**52 checks**) against a peer that checks our Basic client credential, rotates and revokes refresh tokens, and shapes bodies like the four vendors. **Not built:** three-legged OAuth consent (a refresh token is pasted), write-back, SAP/NetSuite, and no live vendor tenant has been touched. |
| **MBP Step 9** | this branch | Connectors, language and regional hosting, kept inside what this demo actually is. **Connectors** (`server/connectors.js`, `#/connectors`) come in exactly two kinds: **pull** a CSV from a URL the billing/ERP system already publishes (optional bearer/basic header, stored encrypted, 8-second timeout, 5 MB cap, metadata endpoints and non-http schemes refused) and **push** a CSV to a token URL (`POST /api/connector-in/<token>`, shown once, `sha256` stored, rotatable, dies the moment the connector is paused). Both hand the file to the **same** pipeline a manual upload uses — a dataset plus raw rows, waiting for cleaning, mapping and import — so syncs alone never move a dashboard figure. Every run is recorded with status, rows, dataset and a reason a human can act on ("answered 404", "did not answer within 8 seconds", "larger than 5 MB"); seven audit actions cover created/ran/run_failed/pushed/push_rejected/updated/token_rotated and no audit entry carries a token or a credential. **Language** is now on the account (`users.language`, `PATCH /api/auth/preferences`): English and French, applied to the menu, phone bar, More sheet and sign-out, with the two dictionaries proved identical key-for-key (116 keys, no blanks) and the Settings screen stating plainly that long reports stay English. **Regional hosting** is stated rather than sold: `GET /api/admin/region` names the platform and region, says the demo database is in `/tmp` and **not durable**, and lists what is *not offered* — no per-company region, no residency guarantee, no failover — plus the three real options with their trade-offs (one is labelled "not built"). Hardening pass on the same build: **redirects are re-checked hop by hop** (a source that 302s to the metadata service is refused, and a loop stops at 3), the push endpoint now answers **413** for an oversized body instead of a generic 500 and **429 with `Retry-After`** past 60 pushes per token / 300 per address per 10 minutes (nothing stored, both audited), and the screen states that limit before you create anything. `step9-tests.js` (120 checks) |
| **MBP Step 8** | this branch | Ask: plain-English answers with citations, computed by server code. Four real defects found by the new proof suite and fixed: **(1)** "How much is my biggest leakage?" quoted **₦1,138,872,844,160.48** - the company-screening figure the dashboards had already stopped counting as leakage - so Ask now uses the same `moneyTrio` as the dashboards and agrees with them to the naira (₦2,665,334,730.48); **(2)** "How healthy is my data?" had been **throwing** (`perDataset` does not exist on `dataHealth()`) and silently falling back to the help text - it now answers 93/100 with the file count, newest import and flagged rows; **(3)** Ask handed **department users the company-wide Decision Ledger** through the chat endpoint while `/api/ledger` refuses them (403) - it now answers with the entries on their own cases and says so; **(4)** "how much have we recovered" called the completer's own `recovered_amount` "cash" - it now separates **verified receipts** from **reported-as-recovered** and says plainly when nothing has been second-checked. New **three-amounts** question (identified / approved / received, never summed, plus the unverified claim as its own labelled figure), questions audited as `chat.asked` by intent and size (**never the wording**), and ledger citations now deep-link to the exact entry (`#/reports?entry=N`, highlighted). `step8-tests.js` (53 checks) |
| **MBP Step 7** | this branch | Security, alerts and collaboration. The security page now carries a **check-up** (eight controls, each with a plain verdict: sessions, second check on admins, locked accounts, failed sign-ins, audit chain verified, backups, retention, rules switched off) and a live **sessions & devices** list — who, which browser, which address, how long idle — with **Sign out** per session; revoking really does sign that person out on their next request and is audited (`security.session.revoked`). Gaps closed while proving it: the digest queue (recipients + stakeholder figures) was readable by **every** signed-in role and is now Admin/Executive only; a department user's alerts were company-wide and are now scoped to their own cases with a visible "Limited to your cases" badge; every `/api/schedules` response now carries the honest "no SMTP, never claimed as sent" note, not just the list. `step7-tests.js` (78 checks) |
| **MBP Step 6** | this branch | Dashboards and reports: every role gets its own dashboard (executive / finance / operations / department) built from its own figures, and the three money numbers — **identified, approved, received** — are shown side by side and never added together. Company-screening findings are excluded from "identified" so a ₦1.14tn screening figure can no longer pose as leakage (now ₦2.67bn). Finance gets ageing buckets and average days to pay; operations gets the delivery-vs-billing gap and stuck work; department users get their own tasks and cases (with a case-membership fallback when their unit has no rows) instead of an empty screen. The case report now states **what was decided** in plain words, the **next steps** generated from the case's current state, and a **one-page stakeholder summary**; the portfolio report prints as PDF. `step6-tests.js` (59 checks) |
| **MBP Step 4** | this branch | Actions, approvals and the Decision Ledger: propose → approve (note required, proposer refused) → start → complete, rejection needs a reason and is a ledger entry, **executive sign-off fixed (was a 500)**, one second-check per receipt (was double counting), append-only + two-person triggers **in the database**, case ledger now shows its hash chain; `step4-tests.js` (100 checks) |

Production: https://decision-layer-green.vercel.app — promoted to the Step 9 build (see the
deployment line in the release notes for the current deployment id). Preview deployments are created automatically per push.

**Serverless caveat:** that URL runs as a Vercel function, so the SQLite database lives in `/tmp`
per instance and is re-seeded on cold start (`server/paths.js`, `api/index.js`). Sign-in now survives
this - the session cookie is signed and an instance rebuilds the row from it (`auth.session.resumed`)
- but data written at runtime (new cases, comments, uploads) still disappears when the instance
recycles. A durable database is the fix for that; see docs/BUILD-VERIFICATION.md §7.

---

## 2. DONE — complete and tested

### Platform (Phases 1–5)
- Email/password login, sessions (timeout, revoke-others, sign-out-everywhere),
  password reset (single-use tokens), rate-limited/lockout on failures.
- Extra sign-in check (TOTP MFA + backup codes), required for Admin/Executive/
  Analyst in policy text; enforced at login.
- Four global roles + **company data isolation** (every query scoped by
  `company_id`; second demo company proves it).
- Tamper-evident **audit log** (hash chain, UI verification “CHAIN INTACT”)
  and hash-chained **Decision Ledger** (canonical field list unchanged across
  phases — chain verifies).
- Upload (CSV/XLSX) → mapping → quality checks → cleaning → datasets;
  spreadsheet-formula-as-text defence; file type/size checks.
- Dashboards (5, ≤6 KPIs), detection rules → findings with evidence rows,
  dismiss/restore with reason.
- Two-person actions workflow (propose → approve/reject → start → complete),
  stakeholder report with approved/recovered figures + CSV.
- **Ask** with row citations; **forecast** with what-ifs and explicit
  assumptions; **alerts** evaluated against stored rows; **digests** written
  to outbox (`logged`, never claimed sent).
- **Screening** (Phase 5): entity ranking, entity detail with source lines,
  scenarios, honest “—” when components are missing; persona access
  (`/api/admin/roles`, `/me` capabilities, 28 capabilities, D-group asserts).
- Admin: users, metric definitions, rules, FX, security settings, audit
  verify, **backups** (manual trigger + list + `backup_log`), retention page.

### Phase 6 — case-first layer
- **Case list** as first screen: tabs (Waiting/My/All), search, sort, SAMPLE
  labels, waiting badges with reasons, attention top-3, friendly empties,
  `.case-card` rendering (ui-smoke-verified).
- **3 SAMPLE cases** seeded with public-report figures, linked findings
  (CWG 5, SCOA 12, Transcorp Power 6 = 23 screening flags), 13 memberships,
  4 case actions, 4 ledger entries (expected/approved), 3 comments,
  2 open handoffs, stage events.
- **Per-case roles + units**, team tab with add/remove (owner), read-only
  matrix display.
- **Access matrix** server-enforced: 9 tabs × 4 roles, stored in settings
  (`case_matrix`), editable at `#/admin/matrix` (Admin only; non-admin PUT →
  403). Non-member case fetch → **404**; wrong-level tab → **403**
  (proven in scenario group E).
- **Test-user switcher**: sample-mode + Admin only, real session swap with
  `switched_from`, `viewingAs` on `/me`, banner + switch-back, scoped lists
  (switched identity never sees a case they are not on).
- **Case Workspace** with all 9 tabs and four role-built views (Admin quick
  links, Analyst full detail, Executive decision view, Department “My part”);
  stage bar with responsible person; forward confirm, backward **reason
  required**, close **sign-off note required**.
- **4-step wizard** (Describe → Team → Data → Review) creating Draft cases;
  device-local draft persistence.
- **Actions UI**: propose/approve/reject/start/complete with required notes,
  SoD badges, expected-value wording.
- **Decision Ledger UI**: totals kept separate, enter-expected (Analyst),
  sign-off (Exec), confirm-with-proof (Dept), second-check (different person).
- **Collaboration**: comments with @mentions (visible to case team only;
  409 keep-both on concurrent edit), four handoff kinds with required notes,
  outbox email for mentions + handoffs, merged Activity timeline.
- **Portfolio** `#/portfolio` (6 KPIs, table with overdue/critical highlight,
  attention list).
- **Case report** with watermark, Print/PDF, CSV export (level-gated,
  audited).
- **Global search includes cases** (visibility-filtered); admin extra pages.
- **Glossary/plain language** applied (labels table in PRODUCT.md), “What does
  this mean?” tooltips, plain error messages.
- **Themes** light/dark/high-contrast, reduced motion, bottom nav ≤760px,
  table→cards, ≥1600 layout, print/watermark styles.
- **Incident plan** written (`INCIDENT-PLAN.md`).

### Master Build Prompt — Step 4 (actions, approvals, decision ledger)

- **The workflow is enforced on the server**: an Analyst proposes; only an
  Executive (or Admin) on the case may approve, and **never the proposer**;
  approval needs a note (400 without), rejection needs a reason (400 without)
  and the reason is kept; work starts only after approval and only the
  Department can start/complete it, with a completion note; case actions never
  book cash — "if money was received, confirm it in the Decision Ledger".
- **Fixed: Executive sign-off returned a 500.** The sign-off branch wrote
  `caseId: c.id` where only `ctx` was in scope, so every sign-off threw a
  ReferenceError after the ledger entry was built. It now writes the entry and
  answers 201 (`step4-tests` group 4 is the regression proof).
- **Fixed: a receipt could be verified twice, and the cash counted twice.**
  `received_verified` now refuses if the receipt it would confirm already has a
  later verification, `can.canVerify` goes false afterwards, and "pending second
  check" means *receipts newer than the last verification*.
- **Fixed: the "confirm money received" card never came back** for a Department
  user whose last receipt had already been verified (`iConfirmedLast` now means
  "mine and still awaiting someone else").
- **Rejections are decisions too**: they now write a Decision Ledger entry
  (`case_action_rejected`) with the amount that will **not** be pursued, so the
  trail covers money we chose not to chase.
- **The database itself now holds the two guarantees**: triggers refuse any
  `UPDATE`/`DELETE` on `ledger` (append-only) and refuse an approval whose
  approver is the proposer (separation of duties). Proven by writing directly
  to the file in SQL.
- **The case ledger shows its chain**: every entry returns `hash`, `prevHash`
  and a short code, the page shows **Hash chain verified / N entries** or, if it
  is broken, **Chain BROKEN at entry #N** with the incident-plan instruction.
  A `VACUUM INTO` copy with one number edited fails verification at exactly that
  entry — proof that the record is tamper-evident, not just append-only.
- **Actions tab now shows what the spec asks for**: proposer *and when*,
  status in words, approver and their note (or "not yet decided"), expected
  value as expected-not-received, plus start/complete times.
- **Proven**: `scripts/step4-tests.js` (100 checks).

### Master Build Prompt — Step 3 (case workspace)

- **All nine tabs are there for everyone who may see them** — Overview, Data,
  Findings, Analysis, Actions, Decision Ledger, Team, Activity, Report — and the
  server refuses the ones a role may not open (Executive and Department: no
  Data tab at all; Department: no Analysis, Team or Report either). The
  refusal is a server 403, not a hidden button.
- **Overview now answers the spec's question “who is waiting on whom”.**
  `GET /api/cases/:id` returns `waitingOn[]` — `{who, whoRole, what, since,
  kind}` — built from four honest sources: the person who owns the next stage,
  open hand-offs, proposed actions waiting for an approval, and money recorded
  as received but not yet second-checked. Nothing is invented: a closed case
  returns an empty list and the page says nobody is waiting.
- **Overview also shows the plain summary, the stage, the next step** (stage,
  responsible role, named person, due date) **and the three amounts** kept
  apart (found / approved / received).
- **The case header** carries sector, owner, when it was opened and **last
  activity** (plain words, who, when) so the workspace never opens on an
  anonymous case.
- **Team tab shows each person's access level** in the spec's words — None,
  View, Comment, Edit, Approve — worked out from the access table for their
  role on *that* case, with the tabs they can open and a plain list of what
  they can do (see it, change it, propose, approve, sign off, confirm money
  received, export). Adding/removing people stays owner-only and is audited
  (`case.team.added` / `case.team.removed`).
- **Stage tracking** proven end to end on a throwaway case: the responsible
  role may move forward, anyone else is refused by name, skipping a stage and
  unknown stages are 400, going back needs a reason, closing needs an
  Executive sign-off note, and every move lands in the timeline with its
  reason and in the audit trail (`case.stage.changed`).
- **Proven**: `scripts/step3-tests.js` (96 checks).

### Master Build Prompt — Step 2 (case list)

- **Every case row now carries everything the spec lists**: name (+ SAMPLE
  badge), **sector**, stage, **owner** (a named person), **people involved**
  (count, first names, full team + case roles in the tooltip), **last activity**
  (plain words + when + who, read from the case timeline), severity, due date,
  and the three amounts kept separate (identified / approved / received).
- **Filters run on the server**: search (name, summary, sector, owner), stage,
  sector, owner (including “Me”) and “Waiting on me only”, plus clear-filters.
  Dropdown values come from the server and only list what the person may
  already see; counts follow the filters; a note states which filters are on.
  Junk values are ignored; a no-match filter is an empty list, not an error.
- **Sector** is a real column (`cases.sector`, added by an idempotent
  migration): set from the new-case wizard (with suggestions), seeded on the
  three sample cases (Technology services / Vehicles and equipment / Power
  generation), shown on the list and on the case header.
- **Owner** can be chosen in the wizard (defaults to the creator) and must be
  an active person in the same company — checked on the server (400 otherwise).
- **Proven**: `scripts/step2-tests.js` (81 checks) — row shape, filters,
  cross-company isolation, teams + 9×4 access table, the sample-mode
  test-user switch (including the refusal for a real non-sample company and
  for non-admins), and the new-case flow end to end through the real UI.
- **Test-order note**: scenario-tests E3 needs a global analyst who is on no
  case, so it runs **before** the step suites; documented in TESTING.md.

### Master Build Prompt — Step 1 (foundation)

- **Sign-up** (`#/signup`) is now self-serve. `POST /api/auth/signup` validates
  the company name, the person's name, the email, the currency and the password
  policy (leaked-password list included), then in **one transaction** creates the
  company (not flagged as sample), the Admin profile, and the audit entries
  `company.created` + `auth.signup.company_created`; the first
  `auth.login.success` follows the session. If any part fails, nothing is
  written. Proven in `scripts/step1-tests.js` (§3).
- **Company setup on sign-up**: reporting currency (server-supplied list via
  `GET /api/signup-options`), a plain-language note that the workspace starts
  empty, a live password checklist, and a required acknowledgement that sample
  cases stay labelled as sample. A brand-new workspace shows **empty states**
  that say what to do next on Home, Cases, Findings, Ledger, Data, Settings,
  Profile and the Admin pages.
- **Signed-out deep links** to signed-in pages now show sign-in with “Sign in to
  open that page.” and rewrite the URL, instead of rendering a page the visitor
  has no session for.
- **Welcome/log-in copy corrected**: the closing call to action no longer says
  accounts are invite-only; invitations now mean “invite your team”.
- **Not yet proven in a real browser**: the four-size × three-theme check is a
  CSS/DOM audit (no headless browser is available in this environment) — see
  the “Not tested” note in the Step 1 report.

### Phase 7 (public layer, sign-up, home)
- **Welcome page** is the first screen when there is no session — the app never
  opens straight onto login. Promise headline, Sign in + See a sample case,
  how-it-works (3 steps), audience strip, trust note, footer help/contact/legal,
  **language switch (en/fr)** and **3-theme switch**, no sideways scroll at 360 px.
- **Guest sample page** (`#/sample`): the 3 SAMPLE cases from the unauthenticated
  `/api/sample-cases` — server-computed figures only, labelled not-verified.
- **Sign-up by invite** (no open registration): admin issues a 7-day, single-use
  token stored as SHA-256; link shown once; the accept page sets name + password
  and signs the user in with the invited role; revoke + status list; audited.
  Honest copy: “no email is sent — deliver the link yourself”.
- **Leaked-password check** on every password-set path (change / reset /
  admin-create / invite-accept) via an embedded common-password list — no
  network call ever carries the candidate password.
- **Home**: case-money trio (identified / approved / received — kept separate),
  waiting-on-me state, recent cases, + New case (admin/analyst only);
  role-varied and summed server-side over visible cases only.

### Phase 8 (design refresh, stakeholder reports)
- **Design language codified** in `design.md` (charcoal + gold, split hero,
  numbered 01/02/03 steps, SAMPLE stat pill, ghost/solid header CTAs) and
  applied to the welcome surface; generated hero asset `public/img/hero-gold.jpg`.
- **Workspace chrome only after login**: public welcome / sample / invite /
  report pages carry no menu, tab strip or case tabs — asserted in ui-smoke.
- **Sample case detail** (`#/sample/:id` + `GET /api/sample-cases/:id`): money
  trio, 8-stage track with responsible level, top findings with explanations +
  source links, decisions taken — public, no account, SAMPLE labelled.
- **Stakeholder reports** for SAMPLE (`#/sample/:id/report`, public) and
  signed-in cases (`#/cases/:id/report`): 6-KPI band, money + severity bars,
  stage track, findings/actions tables, Print/PDF (`window.print()`) + CSV,
  print stylesheet; role-scoped data server-side for signed-in reports.

### Phase 9 (enterprise redesign)
- **Three separated surfaces, one design system** (`design-system.md`):
  public marketing site (minimal header: Product/Solutions/About, log in,
  Get Started), auth screens, and the authenticated app — navigation only
  exists after login; logout returns to the public homepage.
- **Grouped collapsible sidebar** with the full validated IA (Main /
  Intelligence / Analytics / Data management / Administration), disclosure
  toggles + icon-only collapse (persisted), consistent SVG icons,
  Portfolio added, account block at the foot, duplicate topbar menu links
  removed; slim header with global search + notifications bell (active
  alerts, linked).
- **Executive Overview homepage** (`#/home`, post-login landing): greeting
  + live date + reporting-period selector + primary action; 6 linked KPIs
  from `GET /api/home` (server-computed, role-scoped); case-money trio
  kept separate and labelled; severity-ranked decision intelligence;
  period-scoped findings-by-severity + case-stage charts (real counts,
  linked); priority-action queue from `/api/actions` (status/due/expected,
  overdue flags); quick actions (real routes only); Decision-Ledger
  activity timeline filtered by period (findings fallback for department
  roles).
- **Visual language**: restrained deep-green accent, charcoal-navy
  sidebar, token scale (radius/spacing/shadows), reusable components
  (KPI link cards, money cells, bars, activity, empty states), print and
  760/420 responsive rules. Public site keeps charcoal + gold.

### Test evidence (last full run)
- ui-smoke **182/182** (23 groups incl. grouped-IA/Overview/public-header checks)
- scenario-tests **100/100** (A–E, incl. 40 case-layer checks)
- verify-security **70/70**
- restore-test **PASSED** (audit + ledger chains verified on restored copy)
- `npm run build` clean

---

## 3. PARTIAL — exists but with limits

| Area | What exists | Limit |
|---|---|---|
| Email | Outbox writes for @mentions, handoffs, digests (status `logged`) | **No SMTP** — never sent, never claimed sent |
| New-case drafts | Saved per device (localStorage) until “Create case” | No server-side draft rows; drafts don’t follow you across devices |
| Concurrent editing | Comments: 409 + keep both versions | Other forms fail safely on stale save but do **not** offer keep-both |
| Notifications | In-app attention/waiting/alerts page; settings toggles (in-app, email digests) | Email digests only; stage changes/approvals have no email; no per-user notification preferences persisted as a matrix |
| Undo | Restore dismissed finding; stage-move-back with reason; wizard draft | No general undo/redo across forms |
| Settings hub | All 8 cards present and linked | Language & currency cards are informational (no i18n, no currency picker beyond NGN default + FX table) |
| Backups | Manual backup trigger, list, `backup_log`, restore-test script | No automatic schedule in-app (scheduler covers digests only); no offsite/encrypted copies |
| Retention / delete-on-request | Admin security page + retention notes; data is all local | No self-serve DSAR export/delete flow |
| Accessibility | aria labels, focus states, reduced motion, semantic tables, ≥44px targets | No formal WCAG 2.2 AA audit, no screen-reader pass, no200%-zoom verification recorded |
| Offline / slow network | Small static pages, skeletons | No cached-last-view, no offline message, no upload retry UI |
| Alerts coverage | Alert rules engine + `#/alerts` + attention feed | No new-device sign-in alert (devices are listed, not alerted); no odd-hours/large-export admin alerts beyond audit entries |
| Case editing | Stage moves, team edits, actions | No edit of case name/summary/due date/severity after creation (`PUT /api/cases/:id` not built) |
| Screening data | 4 entities (CWG, SCOA, Transcorp Power, Transcorp Group) | One period set each; no automated filing ingestion |

---

## 4. NOT DONE

- **Case copy-as-template** (spec: “any case copyable as template”) — hint
  text only.
- **Server-side case drafts** and draft listing/resume across devices.
- **Keep-both concurrent-edit UI** outside comments.
- **SMTP / real email delivery** and delivery receipts.
- **Language & currency switching** (i18n), non-NGN display currency.
- **New-device alerts**, odd-hours/large-export admin alerting rules.
- **Formal accessibility audit** (WCAG 2.2 AA) and assistive-tech pass.
- **Offline mode** (cached last view, offline banner, safe upload retry).
- **Independent security test** before real data (internal battery only —
  required by spec before loading real customer data).
- **Real-data operation** — app technically accepts uploads, but the standing
  rule is sample-mode only until the independent test happens.
- **Keyboard shortcut map** (global search exists; shortcut help does not).
- **Automated backups** (schedule, encryption, offsite) and restore drills on
  a timer.
- **CI pipeline** — tests are manual scripts; no GitHub Actions running them
  on push.
- **Observability** — no error tracking/monitoring service, no structured
  logs beyond stdout.
- **API versioning / public API** for integrations.
- **SSO/SCIM**, WebAuthn security keys.
- **Pagination** on largest lists (findings/screens assume demo scale).

---

## 5. Known quirks / notes for maintainers

- `node:sqlite` is experimental — the flag `--experimental-sqlite` is
  required everywhere (npm scripts and Vercel `NODE_OPTIONS`).
- ui-smoke must run **serially** (shared DB); never two suites concurrently.
- The ledger hash chain uses a fixed canonical field list — do not add fields
  to hashed rows without a migration + chain regeneration plan.
- Seed is deterministic: `rm -f data/decisionlayer.db* && npm run seed`
  before preview/deploy (standing rule).
- Scenario group E creates a throwaway case per run — reseed afterwards.
- `public/app.js` and `public/cases.js` are single-file IIFEs; batch edits to
  the same file race — edit one file per operation and `node --check` after.
