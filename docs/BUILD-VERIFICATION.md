# Build verification — is the MVP built, and is the full build complete?

Two different questions, answered separately and honestly:

- **MVP built?** Yes — every MVP page and API endpoint exists, answers with real
  data, and is covered by a proof suite. Evidence below.
- **Full build complete?** **No.** The MVP and Master Build Prompt steps 1–4 are
  built and proven. Steps 5–9 exist as working features but are **not yet proven
  by a dedicated acceptance suite**, and one Step 9 item (connectors to billing /
  ERP systems) is **not built at all**.

Everything here is reproducible: `npm run audit` prints the feature table below
from a running, seeded app; the suites are listed with their exact scores.

---

## 1. How this was verified

| Tool | What it answers | Command |
|---|---|---|
| **Build audit** (read-only, 47 probes) | does this feature exist and serve data right now, for this role? | `npm run audit` |
| **Eight proof suites** (619 checks) | does it behave correctly, including refusals? | see [TESTING.md](TESTING.md) |
| **Restore test** | can the records survive a backup/restore with both hash chains intact? | `npm run restore-test` |
| **Syntax gate** | does the code parse, is `node:sqlite` available? | `npm run build` |

The audit signs in as Admin, Analyst, Executive, Department and the second
company's Admin, and writes nothing.

**Last audit run (seeded database):** 44 built and serving data · 1 built but
empty (the access table is a map, not a list) · 2 refused by design · **0 missing
· 0 errors**.

---

## 2. MVP — built and proven

| Area | Evidence | Status |
|---|---|---|
| Sign-up creates company + Admin + audit in one transaction | `step1-tests` (70) | Built, proven |
| Sign-in, sessions, MFA (TOTP), password reset, lockout | `verify-security` G/F/E (75) | Built, proven |
| Roles + server-side enforcement (Admin/Analyst/Executive/Department) | `verify-security` D, `step3-tests` | Built, proven |
| Company isolation (one tenant cannot see another's rows) | `verify-security` C, `step2-tests` | Built, proven |
| Case list, sector/owner/people/last activity, server filters | `step2-tests` (81) | Built, proven |
| Nine-tab case workspace, role views, stages, team, timeline | `step3-tests` (96) | Built, proven |
| Propose → approve → start → complete, SoD, Decision Ledger | `step4-tests` (100) | Built, proven |
| Uploads, cleaning, data health, findings engine | `verify-security` I, `ui-smoke` | Built, proven |
| Dashboards (4 roles + data health), exports (CSV/xlsx) | `verify-security` J, `ui-smoke` | Built, proven |
| Ask (server-computed answers with row citations) | `verify-security` J10 | Built, proven |
| Audit trail + ledger: append-only, hash-chained, DB-enforced | `verify-security` H, `step4-tests` 5 | Built, proven |
| Backup / restore with chain verification | `restore-test` | Built, proven |
| Themes, plain language, responsive shell | `ui-smoke` group 8 (DOM/CSS audit only — see gaps) | Built, **partly proven** |

---

## 3. Master Build Prompt, step by step

| Step | Scope | Status | Evidence |
|---|---|---|---|
| 1 | Foundation: welcome, sample pages, sign-in/up, roles, audit, settings, themes | **Built + proven** | `step1-tests` 70/70 |
| 2 | Case list, three sample cases, teams, access table, switch user, new case | **Built + proven** | `step2-tests` 81/81 |
| 3 | Case workspace: nine tabs, role views, stages, team, timeline | **Built + proven** | `step3-tests` 96/96 |
| 4 | Actions, approvals, Decision Ledger, SoD in the database | **Built + proven** | `step4-tests` 100/100 |
| 5 | Upload and cleaning, data health, findings engine on sample data | **Built, not yet proven by a Step-5 suite** | audit rows; `verify-security` I covers upload + cleaning + duplicates + missing values |
| 6 | Role dashboards, what-if, case/portfolio reports, exports | **Built, not yet proven by a Step-6 suite** | audit rows; `verify-security` J covers exports and sample labelling |
| 7 | Security check-up, devices, alerts, comments, hand-offs | **Built, not yet proven by a Step-7 suite** | audit rows; `step3-tests` covers comments + hand-offs; `verify-security` covers sessions/MFA |
| 8 | Ask and forecast (clearly labelled, code-calculated) | **Built, not yet proven by a Step-8 suite** | audit rows; `verify-security` J10 covers Ask |
| 9 | Connectors, multi-language, regional hosting | **Partly built** | English + French strings exist (`public/i18n.js`); connectors **not built**; regional hosting **not built** |

---

## 4. What is built but not yet proven

These answer 200 with real data (see the audit) but have no acceptance suite of
their own yet. They are the work of MBP steps 5–9:

- upload → preview → cleaning rules → import → quality checks, end to end on the
  screen (API behaviour is covered, the full screen flow is not)
- the four role dashboards and data health at 360/768/1280/1920 px
- what-if runs and the forecast chart
- alerts: rules, catalogue, in-app attention, digest/outbox (the outbox is
  honest — nothing is ever claimed as "sent")
- comments with @mentions, hand-offs, notifications
- Ask across the full question set
- multi-language coverage beyond the welcome/shell strings

## 5. What is not built at all

- **Connectors to billing / ERP systems** (Step 9). The app reads uploaded CSVs
  only; `GET /api/connectors` is 404 by design.
- **Regional hosting options** (Step 9). One deployment, one region.
- Nothing else from the MVP or steps 1–8 is missing.

---

## 6. Standing gaps (things no suite proves yet)

1. **No real-browser visual acceptance.** All UI checks run in jsdom, which has
   no layout engine. "No sideways scrolling at 360/768/1280/1920 px in light,
   dark and high contrast" is a CSS/DOM audit, not a measurement. This is the
   longest-standing gap in the project.
2. **No keyboard-only walkthrough** automated end to end (focus order and
   traps are asserted in pieces).
3. **No concurrency testing** (two people acting on the same row at once).
4. **Multi-currency on case ledgers**: case ledger entries carry
   `amount_base = null`, so a case mixing currencies would add unlike numbers.
   Sample data is all NGN.
5. **Vercel previews sit behind SSO** — deployments are checked as READY at the
   right commit, not clicked through.

---

## 7. Deployment reality: the Vercel preview cannot keep a session

`decision-layer-green.vercel.app` runs as a Vercel **serverless function**. The
serverless filesystem is read-only except `/tmp`, so `server/paths.js` puts the
SQLite database in `/tmp/decisionlayer` — **per function instance**, auto-seeded
on cold start (see `api/index.js`). Consequences, stated plainly:

- every cold start (or different instance) is a fresh database, so the session
  row written at sign-in may not exist when the next request arrives → the
  person appears **signed out** even though the cookie is valid;
- anything created in the session (a new case, a comment, a ledger entry) is
  visible until the instance recycles, then gone.

That is why the production URL signs people out quickly — it is not the cookie
(app-side sessions now slide correctly, see §7). Sessions that survive instances
need either a **stateless signed cookie** (no database lookup; revocation only
while the row exists) or **a durable database**. Neither is in place yet; the
local/long-running deployment on `:4100` behaves correctly.

## 8. Fixed while verifying this

- **"Login session signs out too quickly."** The session cookie was issued once
  with `Max-Age` = the idle window (30 min) and never renewed, while the server
  slid the session on every request. An *active* person was therefore signed out
  30 minutes after signing in. The cookie is now re-issued whenever the idle
  window slides (capped by the absolute 12-hour limit), and the 401 now says why
  the session ended (`idle` with the number of minutes, `expired`, `revoked`,
  `disabled`) so the sign-in screen shows a real sentence instead of a generic
  one. Proven by `verify-security` G5–G7.
