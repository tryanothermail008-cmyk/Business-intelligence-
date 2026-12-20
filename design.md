# Decision Layer — Design Direction

Reference: the uploaded **"Digital Banking website landing page"** image
(`Digital Banking website landing page.jpeg`) is the design source of truth
for the public-facing pages. This file translates it into concrete rules so
every screen, now and later, stays on-style.

---

## 1. What the reference gives us

| Element | In the reference | Our translation |
|---|---|---|
| Mood | Premium, dark, confident; luxury-fintech | Landing & report pages ship in **premium dark + gold**; the signed-in workspace keeps its calm light/dark/contrast system with gold accents carried over |
| Palette | Deep charcoal gradients, warm gold / champagne accents, off-white text, muted grey body | `--w-bg #0c0b0e`, panels `#17161b`, gold `#d9b472`→`#f0d9a8`, ink `#f6f2ea`, muted `#a29d93` |
| Typography | Very large, tight, geometric sans headline; small quiet body copy | Hero headline `clamp(40px, 6vw, 64px)`, weight 800, tight tracking; body 15–16px muted |
| Header | Wordmark left; **Log In** (ghost) + **Sign Up** (gold) right — *no section tabs on the landing page* | Welcome header: brand · language · theme · **Log in** (ghost) · **Sign up** (gold → invite page). **Section/nav tabs never appear before login — tabs belong to the logged-in workspace only** (see §4) |
| Hero | Split: copy left (3-line headline, one quiet paragraph, two CTAs) + hero visual right | Promise headline + sub + CTAs (**See a sample case** gold, **Sign in** ghost) left; generated gold hero visual + sparkles + live stat pill right |
| Numbered features | `01 / 02` gold numerals, short title, microcopy | How-it-works steps render as **01 · 02 · 03** gold numerals |
| Social proof | Rotating stamp badge, big stat pill with avatars ("1.24M users") | Honest equivalent: **stat pill with server-computed sample count** ("3 SAMPLE cases — figures from public filings"). *No invented user counts, ever.* |
| Ornaments | Four-point sparkles ✦, soft radial glow | Used sparingly, `aria-hidden`, never over content |
| Buttons | Gold solid primary, ghost secondary, small radius | `.btn-gold` primary, ghost gold-outline secondary |

## 2. Where the design applies

- **Welcome page (`#/`)** — the full reference treatment: header actions,
  split hero, gold visual, 01/02/03 steps, audience chips, stat pill, trust
  panel, footer. Always readable at 360 px (single column, full-width CTAs).
- **Guest sample pages (`#/sample`, `#/sample/:id`, `#/sample/:id/report`)** —
  same header/footer/palette; content in dark-friendly panels.
- **Reports (`#/sample/:id/report`, `#/cases/:id/report`)** — "Power BI /
  Tableau grade": KPI band, bar charts, stage track, findings table,
  watermark, and a clean **Print / Save as PDF** layout (toolbar hidden in
  print, page breaks between sections).
- **Signed-in workspace** — unchanged layout system; themes (light / dark /
  contrast) still honoured via the header switch. The landing pages follow
  their own `--w-*` palette per theme (dark default, cream light, black+gold
  contrast).

## 3. Reports (stakeholder-grade)

Both a **sample case** (public) and a **real case** (signed in) must produce
the same report structure:

1. Report header — title, organisation line, SAMPLE / INTERNAL badge,
   generated-on date, generating role.
2. KPI band — max **6 figures**: Identified · Approved · Received · Open
   findings · Stage · Severity (money kept separate, as everywhere).
3. Charts — money comparison bars, findings-by-severity bars, 8-stage track.
4. Findings table — title, severity, subject, value, status (+ explanation).
5. Actions table (if any) — title, status, expected value.
6. Footer — methodology, source honesty ("public filings / your uploaded
   data"), watermark, "no AI acted without approval" note.
7. Exports — **Print / Save as PDF** (browser dialog) and **Download CSV**
   of the findings table. No server-side PDF service; no external CDNs.

## 4. Hard rules

- **No workspace chrome before login.** The menu, sidebar, bottom nav, case
  tabs and tab-strips render only inside the authenticated app shell
  (`#app-root`). Public pages are verified by test (ui-smoke: "welcome shows
  no workspace chrome").
- **Figures are server-computed.** The stat pill, KPIs and charts only ever
  render numbers returned by the API — never client-invented ones.
- **≤ 6 headline figures per view**, everywhere, reports included.
- **SAMPLE is loud.** Sample-derived pages carry the SAMPLE badge and the
  "not verified findings" watermark on screen and in print.
- **No fake social proof.** No invented user counts, logos, or testimonials —
  the stat pill shows real sample-case counts only.
- **Offline-first styling.** All CSS is in `public/styles.css`; the only
  image asset is `public/img/hero-gold.jpg`. No web-font or CDN requests.

## 5. Asset

- Hero visual: `public/img/hero-gold.jpg` — gold hand + floating dashboard
  cards on charcoal (generated for this direction; no text in the image).
