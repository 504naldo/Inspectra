# Deployment & Migration Safety Runbook

**Status:** active. Applies to the production Railway deployment of `504naldo/Inspectra`.

Do **not** run production migrations automatically. Do **not** run destructive
backfills. Never expose database credentials in logs, PRs, or docs.

## Background (how this app deploys)

- The candidate uses the root Dockerfile with **Node 22.23.5 pinned by image digest**. Legacy Nixpacks/config-as-code files are removed. Review the effective source trigger, explicit service settings, and deployment authorization before any merge or promotion; see [CONTAINER_RELEASE.md](CONTAINER_RELEASE.md). Repository preparation does not change the running image.
- **Two migration histories (intentional — see `CLAUDE.md`):**
  - `drizzle/*.sql` + journal: generated from `drizzle/schema.ts`; CI runs
    `npx drizzle-kit migrate` against a fresh `mysql:8`.
  - `drizzle/migrations/*.sql`: hand-numbered, applied only through explicitly reviewed
    maintenance (`server/runMigrations.ts` with `apply: true`), tracked in
    `__schema_migrations`. The runner ignores `ER_DUP_FIELDNAME`/`ER_DUP_KEYNAME`,
    so additive statements are idempotent. Manual migrations must be plain MySQL
    DDL (no MariaDB `IF NOT EXISTS` on `ADD COLUMN/INDEX`; no `AFTER <col>` that
    depends on apply order).

## Deployment sequence

1. **Create a backup.** Take/verify a backup/snapshot of the production database
   (via the DB provider — the DB is **external** to the Railway project). Record the
   snapshot id/time. Do not proceed without a verified, restorable backup.
2. **Review generated SQL.** Inspect any new `drizzle/migrations/*.sql` and the
   journal diff. Confirm statements are additive/non-destructive. Flag any
   `DROP`/`MODIFY`/data backfill for explicit review.
3. **Test in development/staging.** Apply migrations to a disposable MySQL 8
   (`drizzle-kit migrate` for the journal; run the manual files through a runner-like
   path) and run `pnpm test`.
4. **Apply production migration.** Only a separately authorized maintenance operator applies reviewed
   files under the required write freeze. Startup is read-only and refuses pending
   manual migrations; journal startup verifies required schema and guards. See
   [PR18_RELEASE_SAFETY.md](PR18_RELEASE_SAFETY.md) before any migration.
5. **Verify schema version.** Confirm the expected files appear in
   `__schema_migrations` and that boot logs show `[Migrations] Applied: …` with no
   repeating failures.
6. **Deploy the application.** Push to `main` (or trigger redeploy).
7. **Smoke test.** `GET /health` → 200; exercise the manual smoke checklist
   (auth redirect, one tenant-scoped read, invoice mark-paid guard, a customer PDF).
8. **Rollback procedure.** If a deploy regresses, freeze writes and verify exact-version
   compatibility before changing an image. Previous images are **not** assumed safe
   against migrated payment data. Prefer compatible forward recovery, retaining
   receipts and guards. Old-version recovery requires a verified full restore and
   reconciliation of all post-backup operations; see [PR18_RELEASE_SAFETY.md](PR18_RELEASE_SAFETY.md).
9. **Do not run destructive backfills automatically.** Backfills that mutate existing
   rows are applied manually, reviewed, and only after a backup.

## Temporary email automation pause

Automated email delivery is **off by default**. `EMAIL_AUTOMATION_ENABLED`
must be exactly `true` at server startup to enable it; unset, `false` and other
values keep it paused. Leave it unset or `false` while the safety pause is in
effect. This gate applies even when Resend credentials, per-customer notification
preferences and `REPORT_NOTIFICATIONS=true` are configured.

Paused paths: job/schedule notifications, automatic customer portal invitations,
customer report-ready emails, report-generated owner emails, and quote/report
approval owner notifications. Business operations still complete; suppressed
emails are dropped rather than queued for delivery when automation is restored.
Explicit Send actions for Gmail reports, quotes, repair quotes, invoices and the
admin owner-notification action remain available.

The code gate must be deployed before it can stop automation in a running
production instance. After deliberate approval to restore automation, set
`EMAIL_AUTOMATION_ENABLED=true` and restart/redeploy; report-generated owner
emails additionally require `REPORT_NOTIFICATIONS=true`. Keep credentials
unchanged. Local regression tests mock every outbound request and do not send
real email.

## Deployment mismatch detection

- For the observed main `179e8c8` failure on `jobs.googleCalendarOwnerId`, use
  [Main schema recovery](MAIN_SCHEMA_RECOVERY.md). It identifies existing manual
  0086/0087, distinguishes pending files from ledger/schema drift, and records a
  synthetic recovery-to-preflight rehearsal. Production maintenance remains
  separately authorized; publishing diagnostics does not repair live schema.
- The startup runner logging is the current mismatch signal: a chronically-failing
  `[Migrations] Failed to apply …` line means application code expects schema the DB
  lacks. Treat repeated failures as a release blocker (this was the root cause of the
  parts-import 500s — see `PRODUCTION_READINESS.md` PR-09).
- Startup now fails closed on pending manual history, missing required columns
  and absent protocol-v2 payment guards. Never let a warning substitute for a
  successful schema/ledger preflight.

## Backup checklist (pre-migration)

- [ ] Verified, restorable backup taken; id/time recorded.
- [ ] Generated SQL reviewed; additive/non-destructive confirmed.
- [ ] Migration tested on a disposable DB; `pnpm test` green.
- [ ] Rollback plan written for any high-risk change.
- [ ] No credentials in logs/PR/docs.

## Audit remediation release prerequisites (draft, 2026-10-02)

The audit branch prepares Node 22 runtime configuration, required schema checks,
receipt/outbox tables, and Calendar ownership columns. It has **not** been
merged or deployed. Main currently auto-deploys before CI finishes; retain the
draft until the readiness register's release blockers are resolved.

Journal migration `0036_opposite_franklin_richards.sql` initializes the CI schema.
Manual `0086_audit_receipts_outbox_calendar.sql` targets the separate manual
history. Both were tested on disposable MySQL only. Before a separately
approved release, inspect actual live DDL for manual 0014's non-null inspection
snapshot and 0044's sessionVersion. Startup now fails when required columns or
legacy non-null captures are missing. Review old records using original evidence;
do not fabricate snapshots or run automatic backfills. New Calendar pointers
record owner/calendar; legacy unknown owners require reconciliation before edits.

Manual Gmail/Resend operations reserve a durable email_outbox operation first.
`accepted` means provider acceptance, not confirmed recipient delivery. Reusing
the same accepted request ID returns its receipt. `sending`/`unknown` must be
reconciled against provider logs before any explicit new send; never automatically
replay an ambiguous operation. `rejected` requires an explicit corrected send
with a new operation ID. A reconciliation UI is still outstanding. Other manual
send routes require separate review. Automated delivery remains default-off;
this branch does not change EMAIL_AUTOMATION_ENABLED or any live settings.

Payments require a stable client request UUID and record cumulative receipts
under an invoice lock. Existing accounting history is not backfilled. Resolve
historical reconciliation and batch Sage concurrency before claiming full
accounting acceptance. Required built-server CI smoke runs without a database
or provider credentials; it proves boot/health/UI only, not live integrations.
