# Decision Layer — SAMPLE data & the three cases

Everything the demo seeds, where the numbers come from, and the honesty rules
around them. **All of this is sample data: public annual-report figures, not
verified findings, not accusations.**

---

## 1. Honesty rules (enforced in code + copy)

1. Cases created for the demo carry
   `kind='sample'` and the banner:
   **“SAMPLE: based on public company reports, not verified findings —
   public annual-report figures, not verified findings.”**
2. Every figure row stores its **source** (publisher + URL slug) and renders
   “Source: …” next to the number.
3. Ledger entries on sample cases are **expected values only** —
   no recovered amounts are seeded.
4. Found ≠ approved ≠ received: the UI keeps the three totals separate
   everywhere (list cards, workspace, portfolio, report).
5. Admin can delete sample cases like any row (they are ordinary rows).
6. Where sources disagree (audited vs unaudited, conflicting provisions) the
   app **flags the conflict** instead of picking a winner.

---

## 2. The three cases (seeded by `npm run seed`)

### Case 1 — “Work done but not yet billed”
- **Entity:** CWG Plc (technology services, NGX)
- **Seed state:** stage `Action proposed`, severity **high**, due
  **2026-12-26**, owner **Tunde**, team Ada (Admin), Tunde (Analyst),
  Ngozi (Executive), Emeka (Billing)
- **Linked screening findings:** 5
- **Seed ledger:** expected **₦8,070,400,000** (case_action entries: none
  approved yet)
- **Seed actions:** proposals in `proposed` status; one open handoff
  (*Send for approval* → Ngozi)
- **Story in plain words:** revenue grew ~41% to ₦65.6bn while “work done
  but not yet billed” jumped 1.6 → 11.6bn and operating cash flow swung from
  **+5.805bn to −2.168bn** — growth that hasn’t turned into cash; dividend
  declared ₦1.767bn.
- **What-ifs (Analysis tab):** payment-slip and never-paid scenarios run on
  the linked figures.

### Case 2 — “Customers owe more than a year of sales”
- **Entity:** SCOA Nigeria (vehicle distribution, NGX)
- **Seed state:** stage `Findings`, severity **critical**, due
  **2027-01-09**, owner **Bisi**, team Ada, Bisi (Executive), Yusuf,
  Chika (Credit Control), Dayo (Sales)
- **Linked screening findings:** 12 (highest count — includes the
  audited-vs-unaudited conflict)
- **Seed ledger:** expected **₦11,490,000,000**
- **Story:** revenue −38.4% to ₦8.36bn while money customers owe rose
  0.904 → **11.49bn** (more than a year of sales), borrowings +115% to
  12.017bn, cash down ~74%; two sources disagree on audit status → action is
  “request the NGX filing”.

### Case 3 — “One large customer pays slowly”
- **Entity:** Transcorp Power Plc (power generation, NGX)
- **Seed state:** stage `In progress`, severity **critical**, due
  **2026-12-31**, owner **Tunde**, team Ada, Tunde (Analyst), Ngozi
  (Executive), Femi (Revenue Collections)
- **Linked screening findings:** 6
- **Seed ledger:** expected **₦23,679,000,000** + **case_action_approved
  ₦23,679,000,000** (seeded approval by the Revenue Collections unit)
- **Seed actions:** one approved action (`expected ₦23.679bn`); open handoff
  *Assign to department* → Femi
- **Story:** money owed by customers 298.39 → **468.39bn** (+57%), provision
  for money-we-may-not-get-back 15.47 → 23.16bn, one government buyer
  (NBET) dominates; settlement talks reported (Presidential Committee,
  March 2026). What-ifs: **12-month delay**, **10% never paid**.

Seed counts printed at the end of `npm run seed`:

```
Cases: 3 sample cases, 13 team memberships, 4 case actions
Case findings linked: CWG=5, SCOA=12, Transcorp Power=6
```

---

## 3. Source register (external)

Figures embodied as seed rows; sources kept for citation. All fetched during
the build; URLs are the publishers’ pages.

| Used by | Source | Take-away |
|---|---|---|
| Case 1 (CWG) | technext24.com/fjrz — CWG FY2025 audited | rev 65.6/46.4 (+41%), PAT 4.975, OCF −2.168 vs +5.805, contract assets 1.6→11.6bn, receivables 5.4→8.3bn, ECL 102.3/127.3m, cash 6→5.2, ST debt 2→4.6, dividend 1.767 |
| Case 2 (SCOA) | nairametrics.com/2026/04/09/scoa-… — SCOA audited NGX, 8 Apr 2026 | rev 8.36 (−38.4%), debt 12.017 (+115.2%), liabilities 19.87 / equity 1.73, cash 1.05, receivables 0.904→11.49bn, finance cost 0 vs 4.01m, PBT 804.70m, PAT 553.75m, assets 22.99 |
| Case 2 conflict | africanfinancials.com/document/ng-scoa-2025-ab-00/ | “UNAUDITED” header vs “audited” claims → seeded as data-check conflict |
| Case 3 group | africanfinancials.com/document/ng-transc-2025-ab-00/ | group rev 544.1 (+33%), PAT 135.9, op profit 197.3, dividend 2.00, ECL critical |
| Case 3 (TPOWER) | nairametrics.com/2026/02/06/transcorp-power-… | FY25 rev 398.27 (+30%), PBT 120, PAT 91.42, receivables 298.39→468.39, assets 563.48, equity 183.40, liabilities 380.08, finance costs 10.71/9.86 |
| Case 3 HY | africanfinancials.com/document/ng-tpower-2026-ir-hy/ | HY2026 receivables 529.42 (net 501.62), OCF −4.22/+49.38, unrecognised interest 72.2bn, borrowings 63.63, cash 667.93 |
| Case 3 talks | allafrica.com/stories/202603180363.html | reconciliations “signed by us and NBET” + Presidential Committee (18 Mar 2026) |
| Case 3 provisions | BusinessDay 14 Oct 2025 | provisions ₦23.16bn from ₦15.47bn; ₦418.5 of ₦432.15bn unpaid “primarily NBET”; unrecognised 126bn Sep-25 |
| Case 3 variant | thesun.ng 20 Jul 2026 | receivables 501.62 from 419.68, borrowings 63.63, cash 667.93 from 2.22, OCF −5.57 conflict, unrecognised 72.2 |
| Case 3 carry cost | BusinessDay 26 Mar 2026 | FY25 borrowings 30.7bn → implied rate ≈35% used for slip carry-cost |
| Case 3 variant | HiAltitude | gross receivables 447.3, impairment 27.6 / 6.2% → provision conflict variant |
| Case 3 cash | MetroBusinessNews | TPOWER cash FY2024 8.34bn |

Seeded **source conflicts** (intentional, flagged by detection):
provisions (23.16 vs 27.6), operating cash flow (−4.22 vs −5.57),
receivables close (468.39 vs 501.62 vs 529.42), audit status (SCOA).

---

## 4. Other seeded content (Phases 1–5)

- **Two companies:** Aurora Analytics Demo (sample) + Zenith Demo (isolation
  proof). Base currency NGN; `fx_rates` includes USD→NGN sample rates
  (labelled SAMPLE).
- **Five core users** + **eight case personas** (13 total, password
  `ChangeMe!2026`), business units: Billing, Credit Control, Sales, Revenue
  Collections (+ earlier demo units).
- **Sample CSVs** in `data/samples/` (also written by seed): financials,
  invoices/contracts-style files with deliberate quality issues (duplicate
  rows, blanks) for the cleaning flow — prefixed `SAMPLE_*`.
- **Detection baseline (Aurora):** 124 findings; Zenith 58. Identified
  ≈ ₦1.1387tn across companies (computed by seed; see seed log for the
  exact figure at your revision).
- **Decision Ledger baseline:** identified ≈ ₦1,138,668,328,360.07,
  approved ≈ ₦65,788,587.57, recovered ≈ ₦31,534,846.35, 1 awaiting —
  *company-level*, distinct from case ledgers.
- **Screening entities (4):** CWG Plc, SCOA Nigeria, Transcorp Power Plc,
  Transcorp Group. Scores at seed: SCOA 82.46 > TPOWER 48.66 > CWG 24.69 >
  TG **null** (honest “—”: not enough components). 23 flags total
  (source conflicts 5, audit conflicts 4, spikes 3, OCF 3, thin provisions 3,
  unbilled 1, divergence 1, mix 1, leverage 1, finance-cost 1,
  concentration 1).
- **Alerts & digests:** starter alert rules + a schedule whose digest lands
  in `email_outbox` with status `logged`.
- **Backups:** none until you run one; `npm run seed` never touches
  `backups/`.

---

## 5. Reproducing the demo world

```bash
rm -f data/decisionlayer.db* && npm run seed
npm start
```

Deterministic: same inputs → same figures, same findings links, same scores.
Re-run before every preview/deploy (standing rule).
