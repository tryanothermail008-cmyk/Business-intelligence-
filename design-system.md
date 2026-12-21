# Decision Layer — Product Audit, IA & Design System

Status: authoritative spec for the enterprise redesign (Phase 9).
Companion to `design.md` (public marketing surface, charcoal + gold).

---

## 0. Product audit (as-found)

**What works and is kept**
- Public welcome page (Phase 7/8): promise headline, 3 how-it-works steps,
  SAMPLE case previews, trust note, en/fr + 3-theme switches, footer.
- Auth: login (demo accounts), MFA challenge, forgot/reset password, invite
  accept/paste — server-enforced, rate-limited, audited.
- App shell: left sidebar + topbar + phone drawer/bottom-nav, global search
  (`/`), help (`?`), toast/modal system, viewing-as + offline banners.
- Case-first workspace, dashboards (≤6 KPIs), findings/actions/ledger
  workflow, Ask, forecast, alerts, screening, reports (print + CSV).
- Server-side RBAC on every route; money figures always kept separate.

**Problems found**
1. Navigation: sidebar mixed four flat groups with placeholder `.dot` icons,
   no Portfolio entry, no collapsible groups, no icon-only collapse; the
   topbar user-menu **duplicated** sidebar links (Cases/Settings/Profile/
   Home); stale "Phase 6 live" note; login landed on `#/cases` instead of an
   overview; logout went to the login form instead of the public site.
2. Homepage was a raw attention feed: no KPI band with links, no analytics,
   no priority-action queue, no quick actions, no activity timeline, no
   reporting-period control, no date/greeting hierarchy.
3. No notifications control although alerts are first-class data.
4. Public header had no Product/Solutions/About navigation; no capabilities
   or closing-CTA sections.
5. Visual: indigo accent fought the charcoal/gold brand; icons mixed SVG,
   emoji and text glyphs; inline styles instead of components; no documented
   token scale.

**Nothing was removed**: every route, API and workflow above still exists and
is reachable in the new IA.

---

## 1. Information architecture (validated against real routes)

```
SIDEBAR (collapsible groups; active item highlighted; account block at bottom)
MAIN           Overview #/home · Cases #/cases · Findings #/findings ·
               Actions #/actions · Reports #/reports
INTELLIGENCE   Ask P4 #/ask · Forecasting #/forecast · Alerts #/alerts
ANALYTICS      Executive #/dashboards/executive · Finance · Operations ·
               Departments · Data Health · Portfolio #/portfolio
DATA           Data & Uploads #/data (admin/analyst) ·
               Company Screening #/screening (admin/analyst)
ADMIN          Administration #/admin/users (admin) · Settings #/settings
ACCOUNT (bottom) avatar/name → Profile & security · Switch test user · Sign out

TOPBAR (slim)  nav toggle (phone) · brand · SAMPLE badge · company ·
               global search · notifications bell (→ alerts) · theme · help
PHONE          bottom-nav (Home/Cases/Actions/Reports/More) + More sheet
```

Rules: one global nav (sidebar); topbar and bottom-nav are thin access
strips, not second menus; case workspace tabs stay contextual (inside a
case); role-gated items hidden client-side and enforced server-side.

**Journey**: public homepage → Login / Get Started → auth screen →
authenticated **Overview** (navigation appears only now) → logout →
public homepage. Protected routes 401 → session-ended login screen;
`#/login` while authenticated → Overview.

---

## 2. Surfaces

| Surface | Layout | Purpose |
|---|---|---|
| Public (`#/`, sample, reports) | Charcoal/gold, minimal header (logo, Product, Solutions, About, lang, theme, Log in, Get Started) | Trust, value, sample proof |
| Auth (`#/login`, `#/forgot`, `#/reset`, invite) | Split brand panel + form card | Simple, labelled, honest feedback |
| Application (everything else) | Sidebar + topbar + content column | Decision intelligence |

All three share one token layer (colour semantics, type scale, radii,
shadows, spacing) but keep distinct layouts.

---

## 3. Tokens (implemented in `styles.css`)

**Colour — app (light default)**
- `--bg #f4f6fb` page, `--surface #fff` cards, `--surface-2` subtle fills
- `--ink #0f172a` / `--ink-2` / `--ink-3` text ramp, `--line`/`--line-2`
- `--accent #0d7a5a` restrained deep green (primary actions, active nav);
  `--accent-ink #fff`; `--accent-soft` tint
- Status: `--good` (confirmed money), `--warn` (attention), `--bad`
  (critical/overdue), `--info` (neutral) + `-soft` companions
- `--sidebar #10151d` deep charcoal-navy; `--sidebar-ink`, `--sidebar-active`
- Brand gold (`#d9b472`) stays on the public marketing surface only.
- Dark: `--accent #2ea07a`; contrast: `--accent #ffe600` (unchanged WCAG
  AAA-leaning scheme). Severity colours unchanged across themes.

**Type**: system sans ramp — 23/17/15/14/13/12 px; KPI values 22 px,
tabular numerals; uppercase 12 px labels with .04em tracking.
**Radii**: `--radius 10`, `--radius-sm 7`. **Shadows**: `--shadow`, `--shadow-lg`.
**Grid**: `.kpis` auto-fit min 170px; `.grid-2/3/4`; breakpoints 980 / 760 /
420 px. **Icons**: inline SVG, 18 px stroke-2, one set, no emoji in chrome.

## 4. Components

- **KPI card** `.kpi` — label, value, hint; tone bars (good/warn/bad);
  link variant `a.kpi` for drill-down. Max **6 headline figures per view**
  (money trio is a separate, explicitly-labelled section and is never
  rendered with `.kpi`, so the count rule stays honest).
- **Money trio** `.money-cell` — Identified ≠ Approved ≠ Received, always
  with the plain-language hints.
- **Sidebar**: `.nav-group` with disclosure buttons (state persisted),
  `.nav-list a[data-nav]` active/aria-current, icon-only collapse
  (`.nav-collapsed`), account block pinned to the foot.
- **Notification bell**: count badge from `GET /api/alerts`, dropdown of
  active alerts linking to their records; “View all” → `#/alerts`.
- **Section header** `.spread` + h2 + badge; **panel** `.card`/`.chart-card`;
  **bars** `.hbar` (analytics, tooltip via `title`); **table** `.data`
  (existing); **chip** `.badge-*`; **empty state** `.attention.info`;
  **skeleton** `.skeleton`; **buttons** `.btn` + `.btn-primary/danger/ghost`.
- **Homepage sections** (in order): overview header (greeting + live date +
  period selector + primary action) → KPI band → case money → decision
  intelligence (severity-ranked attention) → analytics (findings by
  severity, case-stage distribution — both period-aware, every bar links)
  → priority actions (real queue from `/api/actions`) → quick actions →
  recent activity (Decision Ledger, period-filtered).

## 5. Data honesty rules (unchanged, restated)

- Every figure comes from the server; the client never invents numbers.
- Money never merged; SAMPLE surfaces stay labelled; empty states instead of
  fabricated metrics; comparisons shown only when a real second value exists
  (e.g. “N new this week”, “awaiting approval”).
