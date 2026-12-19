# Incident Plan — Decision Layer

Written plan for a security or data incident. Plain words, one path, nobody has to invent a process at 2 a.m.

## Who does what

| Role | Responsibility |
| --- | --- |
| Admin (Aurora demo) | Declares the incident, runs this plan, communicates with the team |
| Everyone else | Report anything suspicious to the Admin immediately; do not investigate on your own |

## Severity

- **High** — someone signed in who should not have, data left the system (export/download), or a role rule was bypassed.
- **Medium** — failed sign-in bursts, an unexpected permission change, a large export at an odd hour.
- **Low** — a single confusing error, a stale session on a lost laptop that was already signed out.

## Steps (in order)

1. **Contain.** Admin → *Security checkup* → *Sign out everywhere* for the affected account
   (or *Suspend user* for instant lock-out). Revoke the session server-side; do not wait.
2. **Record.** Note time (UTC), account, action observed, and the case or dataset involved.
   The audit log (`#/admin/audit`) already holds sign-ins, views, exports, approvals and
   permission changes — export it now (read-only) before anything else.
3. **Assess.** What data could have been seen? Company separation means one company's data
   cannot be read from another company's session — check which company the account belongs to.
4. **Fix.** Rotate the exposed credential (password + extra sign-in check), close the hole
   (rule, upload filter, export permission), and re-run the security checks:
   `node scripts/verify-security.js`.
5. **Recover.** Restore from the latest backup if data was changed
   (`node scripts/restore-test.js` proves restores work; run it after any restore).
6. **Tell.** Inform affected users in plain words: what happened, what data was involved,
   what we did, what to do next. No blame, no jargon, no hidden details.
7. **Review within 7 days.** What let it happen, which control was missing, what changes so
   it cannot repeat. Write the answer into this file.

## Standing rules during an incident

- Sample mode stays sample: never load real customer data while an incident is open.
- Exports stay off unless the Admin needs one for evidence — every export is logged with
  the acting user and watermarked.
- Nothing is deleted from the audit log. Ever. History is tamper-evident.

## Contact order

1. Admin of the company (in-app: *Team & access*)
2. Platform operator (repository owner)
3. Affected users, as soon as scope is known
