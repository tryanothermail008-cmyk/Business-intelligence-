# Book Principles Verification

**Question:** Does this system use the principles from the three attached books to get work done?

**Method:** Full text extracted from all three PDFs (pypdf), principles identified per
source, then each principle traced to concrete code/UI evidence in this repository.
Verdicts: ✅ implemented · 🟡 partial · ❌ not implemented (honest gap).

---

## Sources verified

| # | File | Identification |
|---|------|----------------|
| A | `27299.pdf` (16 pp.) | Chuah & Wong, *Construct an Enterprise Business Intelligence Maturity Model (EBI2M) Using an Integration Approach* (2018) |
| B | `DCAP606_BUSINESS_INTELLIGENCE.pdf` (208 pp.) | Singh (ed.), *Business Intelligence*, Directorate of Distance Education, LPU — Units 1–14 |
| C | `Business-Intelligence-and-Analytics-PDFDrive-_compressed.pdf` (317 pp.) | Bentley (ed.), *Business Intelligence and Analytics*, Library Press 2017 — Ch. 1–7 |

---

## Verification matrix

### 1. BI turns raw data into information for decision-making
*All three books (B Unit 1 "raw data → significant and useful data"; C Ch.1 definition; A §2.1)*

✅ **Implemented.** The full pipeline exists: `datasets` upload → **map → clean → import**
(`server/routes/datasets.js:3`), then dashboards/findings/actions consume the imported
rows. `db.js` tables `raw_rows → invoices/payments/contracts → findings → actions`
are literally raw facts → analysed information → decisions.

### 2. BI structure = applications + decision-support tools + access enablers + data management
*B Unit 1 §1.4 "Structure of Intelligence Systems"*

✅ **Implemented, 1:1.**
| Book component | System evidence |
|---|---|
| BI applications | 5 dashboards `executive, finance, operations, department, data-health` (`routes/dashboards.js:16`) |
| Decision-support tools | Actions state machine + Decision Ledger (`actionflow.js`, `ledger.js`) |
| Access enablers | RBAC 4 roles (`rbac.js:9`), export gating, `unitScope()` (`rbac.js:45`) |
| Data management | 22-table schema incl. `metric_definitions`, `fx_rates`, `settings`, `backup_log` (`db.js`) |

### 3. ETL: extract, transform, validate, merge, aggregate
*B Unit 1 §1.2.2 (deriving values, merging sources, summarising, resolving discrepancies,
validating); C Ch.4 "Extract, Transform, Load"*

✅ **Implemented.** Dataset pipeline does exactly the book's list: column **mapping**,
**cleaning** with quality checks — missing required values, duplicates, invalid
dates/amounts, blank keys (`datasets.js:190` clean endpoint; `metrics.js` dataHealth
reads `byIssue.{missing_required, duplicate, invalid_date, invalid_amount}`), then
**import**. FX conversion (`metrics.js:32 toBase`) is transform-to-common-currency —
"resolving discrepancies between similar data items".

### 4. Dashboards with drill-down for managers
*B Unit 1 §1.2.4 "graphical view… drills down at will"; C Ch.6 Data Visualization*

✅ **Implemented.** 5 role-aware dashboards, `headline()` caps **max 6 figures**
(`metrics.js:490`), 48 chart/visualization references in `public/app.js`, and true
drill-down: `GET /:name/evidence/:entityId` (`routes/dashboards.js:47`) plus finding
detail with grouped evidence rows (`routes/findings.js:180-240`).

### 5. Data marts = subject/department-scoped warehouses
*B Unit 1 §1.2.5; C Ch.4 Data Mart*

✅ **Implemented.** Department users are scoped to their business unit everywhere:
`unitScope()` (`rbac.js:45`), `AND unit = ?` in findings/actions/reports
(`findings.js:22`, `actions.js:35`, `reports.js:28`), and a dedicated `department`
dashboard. Company-level isolation via `company_id` on every table.

### 6. Reporting tools; historical/current views of operations
*B Unit 14 Reporting Tools; C Ch.1 "historical, current and predictive views"*

✅ **Historical/current implemented; predictive = gap.** CSV + Excel (xlsx) exports on
actions/dashboards/datasets/reports/misc routes, print/PDF via `window.print()` +
`@media print` (`app.js:1170,2351`, `styles.css:521`). Period comparison
`whatChanged()` (`metrics.js:258`) gives historical-vs-current deltas. **Predictive
views are explicitly deferred to Phase 4** (README roadmap: forecasting/alerts).

### 7. Anomaly detection / data mining to spot exceptions
*C Ch.3 Anomaly Detection; B Unit 11–13 Data Mining*

🟡 **Rule-based, not statistical.** 7 detection rules — `OVERDUE_INVOICE`,
`UNAPPROVED_DISCOUNT`, `TERMS_NOT_ENFORCED`, `NO_ACTIVE_CONTRACT`,
`CONTRACT_NOT_BILLED`, `OVERPAYMENT`, `PAYMENT_WITHOUT_INVOICE` (`detect.js:27-109`) —
each finding carries severity, value, reason and evidence rows, i.e. genuine anomaly
*finding* with root-cause detail. This is descriptive/rule mining; clustering,
regression and association rules (C Ch.3) are **not** implemented.

### 8. Business Performance Management: KPIs, baseline, benchmarking
*C Ch.6 Business Performance Management; A §2.2.3 BPM; C Ch.1 KPI optimisation*

✅ **Implemented.** `metric_definitions` table; dashboards KPIs; baseline capture +
change-vs-baseline (`reports.js:138-139`); Stakeholder Report keeps **identified ≠
approved ≠ recovered ≠ prevented** separate (`reports.js:135-141`) — the book-precise
BPM discipline of not conflating measures. Headline ≤6 figures enforces KPI focus.

### 9. Metadata & data quality as first-class concerns
*C Ch.6 Data Profiling/Cleansing, Ch.7 Metadata; B Unit 1 §1.4.4*

✅ **Implemented.** Glossary endpoint (`misc.js:260`), `rules` catalogue with
thresholds (`detect.js`), `metric_definitions`, per-dataset cleaning reports, and a
**data-health dashboard** with a computed 0–100 health score (`metrics.js:422`).

### 10. Permissions / access control
*C Ch.7 "Permissions"; B Access Enablers*

✅ **Implemented.** Roles `admin, analyst, executive, department` (`rbac.js:9`),
`requireAuth/requireRole`, masked rows by role, export permission gates
(`requireExportRows/Dashboard`), login throttling + session table.

### 11. Business Process Management: nothing executes without a governed process
*C Ch.7 Business Process Management; A §2.2.3 BPM*

✅ **Implemented.** `actionflow.js` state machine
`proposed → approved → in_progress → completed | rejected | cancelled` with:
two-person rule (proposer never approves, `actionflow.js:11,58-66`), role gates
(executives approve but never propose, `:88`), required completion notes, and every
transition writing **audit + ledger in one transaction**.

### 12. Collect-and-react: insights must lead to action
*C Ch.1 (Devens/Furnese: "collect and react accordingly… at the very heart of BI")*

✅ **Implemented — this is the system's signature loop.** Finding → *Propose action*
→ approve → execute → complete with recovered amount; home feed surfaces
"what needs my attention today" including `awaits your approval` items
(`misc.js:17,117-128`). Insights never die as reports; they become tracked, audited
decisions.

### 13. Audit trail & decision accountability
*C Ch.7 Metadata/Version control; A integration approach*

✅ **Implemented beyond the books.** Hash-chained `audit_log` (`audit.js:46`) plus the
**Decision Ledger** — sha256 chain from `GENESIS` with server-side `verifyChain()`
(`ledger.js:11-59`). Every decision (proposal, approval, rejection, dismissal,
baseline) is append-only and tamper-evident.

### 14. Staged BI maturity (CMM-style)
*A — the entire EBI2M paper (§2.3 CMM, §2.4 BI Maturity Model, Key Process Areas)*

✅ **Implemented as the build plan.** The 4-phase roadmap *is* a staged maturity model:
Phase 1 data+security foundation → Phase 2 analytics/findings → Phase 3 decision
layer → Phase 4 predictive/alerts/chat. Exposed live at `/api/phase-status`
(`[(1,live),(2,live),(3,live),(4,planned)]`), documented in README roadmap, and the
UI honestly shows "coming in Phase N" for unlive features (`misc.js:169`) — maturity
transparency the EBI2M paper calls for.

### 15. OLAP / multidimensional analysis
*B Units 2, 4 (cubes, multidimensional analysis)*

🟡 **Partial.** Multidimensional *slicing* exists — filters by date range, business
unit, dataset kind; `trendSeries` (time dimension), `contributionByUnit` (unit
dimension), group-by-rule in findings summary. There is **no OLAP cube /
roll-up-drill-across engine** (B Units 7–10). SQLite aggregates fill the role at
demo scale.

### 16. Real-time BI / Business Activity Monitoring
*C Ch.1 Real-time BI, Ch.7 BAM/CEP*

🟡 **Partial.** Home attention feed + approval pending items behave like lightweight
activity monitoring, but detection runs are **batch** (offline ETL model, B §1.2.2),
not continuous CEP. Explicitly Phase 4 ("alerts").

---

## Honest gaps (not implemented)

| Gap | Book reference | Status |
|---|---|---|
| Predictive / prescriptive analytics | C Ch.2 | Phase 4 (forecasting) |
| Statistical data mining (clustering, regression, association rules) | C Ch.3, B Unit 11 | Not planned; rule engine used instead |
| OLAP cubes, roll-up/drill-across | B Units 4, 7–10 | Not planned; SQL aggregates used |
| Star schema / SCD / data vault modelling | C Ch.4 | Relational fact tables used instead |
| Complex event processing, process mining | C Ch.7, Ch.6 | Not planned |
| Competitive/social/behavioral analytics, market research | C Ch.2, Ch.5 | Out of scope (internal BI per C Ch.1 comparison) |

---

## Verdict

**Yes — verified.** 13 of 16 traced principles are fully implemented with direct code
evidence, 3 are partial by honest design (rule-based mining instead of statistical,
SQL slicing instead of OLAP cubes, batch instead of real-time), and every gap is
either explicitly deferred to Phase 4 or outside the system's stated scope. The
books' core loop — *raw data → ETL → analysed information → dashboards/reporting →
insight → governed decision → audited action* — is exactly the pipeline this
repository implements end-to-end, and the EBI2M staged-maturity approach is the
project's own 4-phase roadmap.
