# Decision Layer — Roadmap: future improvements

Prioritised suggestions for what to build next. Items marked **[spec gap]**
come straight from the original product spec and are still outstanding;
**[hardening]** items are engineering/security hygiene.

---

## P0 — before real data (spec-critical)

1. **Independent security test** [spec gap] — third-party/external review of
   the app before any real customer data is loaded. The internal 70-check
   battery is necessary, not sufficient. Output: findings list → fix → re-run.
2. **Hard MFA enforcement** [hardening] — server-side gate: block login for
   Admin/Executive/Analyst accounts without the extra sign-in check (today it
   is policy text + soft flows).
3. **Ephemeral-DB story for the hosted demo** [hardening] — serverless `/tmp`
   means state resets on cold start. Options: managed SQLite/Turso, Postgres,
   or a reseed-on-boot + “reset sample data” admin button with clear UX.
4. **Automated backups with encryption + offsite** [spec gap] — scheduled
   (nightly) backups, encrypted at rest, copied outside the host, retention
   policy, quarterly restore drill recorded in `backup_log`.

## P1 — completing the case-first spec

5. **Case copy-as-template** [spec gap] — “duplicate case” action: copies
   describe/team/rules (not figures), lands as Draft; template gallery of the
   three SAMPLE cases.
6. **Server-side drafts** [spec gap] — persist wizard drafts as rows
   (`cases.stage='Draft'` + `draft_step`), list “My drafts”, resume on any
   device, discard with confirm.
7. **Edit case details** — `PUT /api/cases/:id` for name/summary/due date/
   severity with reason-logged edits + concurrent-edit keep-both.
8. **Keep-both for all forms** [spec gap] — extend the comments 409 pattern
   to actions/ledger/team edits: show both versions, pick or merge.
9. **Notification matrix** — per-user preferences (in-app / email / digest)
   persisted in settings; email on stage changes, approvals waiting,
   handoffs, mentions (currently only mentions + handoffs hit the outbox).
10. **New-device & anomaly alerts** [spec gap] — email/in-app alert when a
    session appears from a new device/IP; admin alerts for failed sign-in
    bursts, large exports, odd-hours activity (audit data already exists).
11. **Language & currency** [spec gap] — i18n scaffolding (en + one more),
    currency display switch (NGN default, USD via existing FX table),
    settings cards become functional.
12. **Case closure checklist** — before Closed: all actions resolved, ledger
    signed, evidence attached; block close otherwise (today: note required
    only).

## P2 — product depth

13. **Portfolio analytics** — cross-case trends (found vs received over
    time), severity heat map, due-date burndown; export portfolio CSV.
14. **More screening coverage** — additional entities/periods, filing
    ingestion pipeline (upload → auto-map → screening), source URL snapshot
    stored with each figure for citation permanence.
15. **Alert rules per case** — attach existing alert engine to case metrics
    (e.g. “DSO > 400 days on case 3”).
16. **Ask scoped to a case** — “Ask this case” box in the workspace using
    chat.js restricted to the case’s rows (respecting tab levels).
17. **Forecast inside cases** — wire forecast.js to case entities with the
    case’s own what-if presets (12-month slip, 10% loss are seeded already).
18. **Evidence locker** — file attachments per case (uploads scoped to
    `case_id`, virus/type scanning, short-lived signed links) [spec gap:
    private storage, short-lived links].
19. **Undo/redo everywhere** — extend the safe-undo pattern (finding
    restore) to stage moves, team removals, comment deletes (soft).
20. **Recently opened + shortcuts** — persist recents per user; keyboard
    shortcut overlay (`?`) [spec gap].

## P3 — engineering quality

21. **CI pipeline** [hardening] — GitHub Actions: build → verify-security →
    scenario-tests → ui-smoke → restore-test on a seeded DB (serial in one
    job); block merges on red.
22. **Dependency scanning in CI** [hardening] — `npm audit` / OSV scan on
    schedule; the spec’s “package scanning” is manual today.
23. **Split the frontend** — `app.js` (~4k lines) and `cases.js` (~1.3k) into
    modules with a bundler (esbuild/vite), keeping zero-framework runtime;
    enables code-splitting (smaller first paint on slow networks).
24. **Type safety** — JSDoc → TypeScript incrementally, especially
    `server/routes/*` input schemas (zod-style) shared with the client.
25. **Pagination & limits** — findings/search/rows endpoints: cursor
    pagination + `LIMIT` defaults; demo-scale assumptions removed.
26. **Observability** [hardening] — structured JSON logs, request IDs, error
    tracking (Sentry or self-hosted), uptime probe on `/api/health`,
    latency metrics.
27. **Load & soak tests** — k6/artillery profiles for login, case list,
    export paths; seed a 10× dataset to find N+1 queries.
28. **node:sqlite graduation** — track stable status; drop the experimental
    flag when Node ships it stable; consider better-sqlite3 fallback.
29. **Migration framework** — versioned migrations table instead of
    idempotent-on-boot alters; chain-regeneration tooling if ledger fields
    ever change.
30. **API versioning** — `/api/v1` prefix + deprecation policy before any
    external integration.

## P4 — security & compliance depth

31. **SSO (OIDC/SAML) + SCIM** for enterprise identity.
32. **WebAuthn/passkeys** as the extra sign-in check (replace TOTP-only).
33. **Export watermarking hardening** — visible + metadata watermark, per-user
    export quotas, “large export” admin alert [spec gap].
34. **Retention automation** — scheduled purge jobs per retention policy,
    legal-hold flag, DSAR self-serve export/delete [spec gap].
35. **Audit log external anchoring** — publish daily head-hash to a
    transparency log / notary for third-party verifiability.
36. **Per-company encryption keys** and encrypted backups (see P0 #4).
37. **WAF/rate-limit tuning** per route class; bot management on login.
38. **Privacy page content** — data inventory, subprocessors, training
    statement (“no training on your data”) surfaced in-app, not just docs.

## P5 — UX polish

39. **Offline mode** [spec gap] — service worker caching of last-viewed
    case/list, offline banner, safe upload retry queue.
40. **Accessibility audit** [spec gap] — formal WCAG 2.2 AA pass: axe-core
    in ui-smoke, screen-reader walkthrough, focus-trap tests for modals,
    200% zoom screenshots.
41. **Onboarding tour** — first-run guided flow per role (sample mode).
42. **Empty-state illustrations + microcopy** pass; loading skeletons audit
    for every route.
43. **Print/PDF polish** — case report print stylesheet review, page breaks,
    footer with generated-at.
44. **Mobile gestures** — swipeable case tabs on phone (spec) with
    keyboard/AT equivalents.
45. **Digest email templates** — HTML emails when SMTP lands; unsubscribe
    preferences.

---

## Explicitly out of scope (by design)

- Replacing the underlying BI/warehouse — Decision Layer sits on top.
- Invented/estimated figures — computed-only stays a hard rule.
- Sending email without SMTP configured — outbox honesty stays until a
  provider is deliberately added.
- Loading real customer data before P0 items are done.
