# Production schema repair and controlled release

**Status: BLOCKED pending the production gates below.** The isolated P0 rehearsal
is complete. Production execution remains blocked until a fresh frozen baseline
and a separately reviewed fixed-target executor/manifest are approved. This
document contains no operational apply commands and does not authorize a live change.

## Scope and evidence

This is the handoff for the observed legacy schema drift. For that installation,
it supersedes the standalone two-file execution/resume snippets in
[MAIN_SCHEMA_RECOVERY.md](MAIN_SCHEMA_RECOVERY.md) and
[PR18_RELEASE_SAFETY.md](PR18_RELEASE_SAFETY.md), and the historical automatic
migration wording in `MIGRATION_RUNBOOK.md`. Their preservation and recovery
requirements still apply. Do not run 0086/0087 alone, the entire manual directory,
the journal, `RAILWAY_CATCHUP.sql`, or `db:push` to reconcile this installation.

The private P0 report and evidence manifest record the approved target identity,
backup hashes, complete inventories, and execution receipts. Keep target IDs,
connection details, credentials, and customer records out of this repository.
The reference application was commit `3b199f2aa04dbd5a35d21fc8cc5d72a74c8e6f84`.
Its logical restore, database restart, 90-statement repair, independent 19-gate
verification, two bounded actual application starts, and five backend payment
cases passed on isolated copies. Original data and inspection snapshots survived.

That proof applies to the captured dataset and artifact. It does not establish a
current write freeze, historical snapshot authenticity, native-volume restore,
provider/browser/device acceptance, or long-running background behavior. Retain
the untouched baseline and original failed/corrected receipts. The final derived
column count is 1,361; the historical 1,363 expectation is superseded evidence.
An unfrozen readback matching the old shape/counts is not a frozen data digest.

## Process controls and readiness

See [CONTAINER_RELEASE.md](CONTAINER_RELEASE.md) for the exact container,
required service settings, artifact identity, and maintenance platform acceptance.

The new candidate provides startup controls; verify them in the exact release
artifact. Boolean flags accept only unset or lowercase `true`/`false`; maintenance
defaults to false and the scheduler defaults to true. Invalid values stop startup.

| Control or signal | Intended behavior and boundary |
| --- | --- |
| `INSPECTRA_MAINTENANCE_MODE=true` | Start only the maintenance HTTP surface; do not initialize business routes, database clients, provider integrations, or schedulers. This process cannot serve business traffic. |
| `INSPECTRA_AUTO_SCHEDULER_ENABLED=false` | Disable this process's automatic scheduler. Keep it explicit during maintenance and initial release validation; this is not a gate for every integration or explicit action. |
| `INSPECTRA_DRAIN_TIMEOUT_MS=30000` | Total application drain deadline; 30,000 ms by default, accepting only integer values from 1,000 through 120,000 ms. The platform must allow more time than this deadline. |
| `/health` | Process liveness while the listener is available. A successful response does not prove readiness, schema compatibility, a writer freeze, or the intended deployment identity. |
| `/ready` | When reachable, 200 only while serving after normal initialization with a configured database URL; 503 in maintenance/drain or with missing database configuration. No continuous database round-trip; still require runtime/schema verification. |
| `SIGTERM` / `SIGINT` | Begin one-way drain: become non-ready, reject requests except liveness/readiness, stop future scheduling, and bound completion of admitted owned work and resource shutdown. Incomplete drain exits nonzero and does not establish a freeze. |

Normal startup opens the HTTP listener only after business initialization passes.
Before that, and after listener closure, probes may be unreachable rather than
returning 503. Registering the probe handlers does not open a startup listener.

These controls are **process-scoped**. They do not fence other replicas, workers,
direct database clients, old images, or already dispatched provider operations.
Changing variables cannot retrofit code absent from the serving image. The last
private readback identified serving commit `87a23db` on Node 20.18.1 with
privileged database access; recheck the actual serving image before maintenance.

Railway [healthchecks](https://docs.railway.com/deployments/healthchecks) require a
2xx response before promotion and are not continuous readiness monitoring.
A maintenance candidate intentionally fails `/ready`; using that endpoint as its
promotion check can leave the previous deployment active. Review the healthcheck
policy for each deployment phase and prove old replicas have stopped. A healthy
maintenance process alone is not proof that the old writer has been displaced.

### Platform drain prerequisite

Railway's [deployment reference](https://docs.railway.com/deployments/reference)
documents a default **zero-second** SIGTERM-to-SIGKILL grace period. The latest
private inspection found the Teardown override off and no draining variable in
the name inventory; sufficient host grace has not been established. Before a
deployment, configure and read back the effective
[`drainingSeconds`/`RAILWAY_DEPLOYMENT_DRAINING_SECONDS`](https://docs.railway.com/deployments/deployment-teardown)
so host grace exceeds the application deadline: for example, **35 seconds for a
30-second app deadline**. Explicitly verify zero deployment overlap for the freeze,
or review any overlap while the old writer remains independently fenced.

Inspect the built container entrypoint and any shell/package-manager wrapper,
and prove that SIGTERM reaches Node and shutdown completes before host SIGKILL.
Unit and local process tests do not prove Railway teardown, signal forwarding,
or graceful shutdown of the old Node 20 image. Keep this platform gate blocked
until that evidence exists. This code/documentation change alters no live settings.

## Required gates: record evidence, not checkboxes alone

| Gate | Required evidence; absent or changed evidence means stop |
| --- | --- |
| Release artifact | Exact new commit, immutable artifact/image digest, runtime version, dependency lockfile, required CI results, and maintenance/drain acceptance. P0 used Node 24.22.3; the candidate Dockerfile pins Node 22.23.5. Verify the final image identity and observed runtime. |
| Platform teardown | Effective host grace greater than the configured app drain deadline, explicitly reviewed overlap, and tested container SIGTERM forwarding and bounded shutdown. Application tests alone do not satisfy this gate. |
| Target and scope | Fresh private service/environment/server UUID/schema/version/principal readback, bound to the production manifest; no unrelated staged changes or automatic deploy path that can reintroduce an incompatible writer. |
| Writer freeze | All writers and replicas inventoried, incompatible images/workers stopped or fenced, in-flight operations drained, unexpected sessions/transactions absent, and reconnects unable to resume writes. Cover clients without a default database too. |
| Fresh recovery point | Consistent full backup within the freeze, recorded bytes/hash/time, protected storage, verified restore route, and a defined recovery decision owner. Record actual PITR/binlog availability; do not invent a position when logging is off. |
| Frozen baseline | Complete authoritative DDL/counters, original row digests/counts, original ledger rows, foreign keys, defaults, indexes, and stored objects bound to that backup. Prove equivalence to P0 or rehearse the changed snapshot on a fresh isolated copy. |
| Starting shape | Reviewed manual history through 0085, selected 0086/0087 absent, empty journal, recognized InnoDB definitions, no unexpected stored objects or cross-schema dependencies, and no unexplained contract drift. |
| Data prerequisites | Recheck empty `approved_work`, `invoices`, and `invoice_line_items`; zero null `itemSnapshot` values; and zero duplicate full catalog keys under the reviewed collation. Populated financial tables require a separate reviewed conversion. |
| Executor | A separately reviewed fixed-target production runner and immutable manifest, with exact ordered statement hashes, creation context, pre/postconditions, durable receipts, bounds, and stop/recovery behavior. The rehearsal runner intentionally rejects production. |
| Runtime identity | Intended non-root runtime principal and effective grants verified; exact guard/attestor definitions and matching definer; scoped attestor EXECUTE; matching `INSPECTRA_PAYMENT_GUARD_DEFINER`; required nullable, no-default `confirmedTax` shape. |
| Reopening | Independent repair verification, exact-candidate runtime acceptance, unresolved integration/payment decisions addressed or kept unavailable, and an explicit decision to restore each class of writer. |

MySQL's [backup lock](https://dev.mysql.com/doc/refman/9.7/en/lock-instance-for-backup.html)
permits DML. It is not a writer freeze. A session-count snapshot is not a durable
fence. If database read-only controls are selected, verify actual privileges and
their transition: `read_only` permits privileged writers; `super_read_only` also
blocks the maintenance writes. Do not copy the rehearsal's socket-only server
configuration or change production global settings merely to satisfy its pins.

## Ordered maintenance handoff

1. **Prepare the exact candidate and plan.** Review this runbook, the private
   target manifest, healthcheck/admission and platform teardown settings,
   least-privilege account plan, restore route, and bounded maintenance window. Disable unreviewed automated
   deployment paths. No SQL execution follows from publishing this document.
2. **Establish the real freeze.** Use controls available in the actual serving
   deployment. If a new maintenance image participates, verify its promotion and
   the removal of every old writer. Confirm the database fence and drained state
   independently; a banner, `/ready` status, or variable edit is insufficient.
3. **Capture and approve the frozen inputs.** Take the fresh backup and complete
   baseline, recheck every semantic prerequisite, and bind all evidence to the
   new manifest. A changed shape, ledger, or dataset requires reviewed acceptance.
   The previous production observations and P0 hashes are reference evidence.
4. **Execute only the reviewed production plan.** Preserve the P0 SQL and receipts
   unchanged. The new package must retain the reviewed prerequisite repair,
   selected 0086/0087, nullable tax storage, and exact attestor sequence. Set and
   verify SQL mode, charset/collation, and UTC handling on the same connection.
   Verify complete effects before adding each selected migration ledger entry.
5. **Verify while writers remain fenced.** Independently compare original records,
   inspection snapshots, legacy columns, original ledger rows, indexes/FKs, exact
   guard/routine definitions, defaults, and the complete contract. Expect only
   the reviewed additions, two ledger rows, and the retained review findings.
   Cached `INFORMATION_SCHEMA` counters cannot replace authoritative table DDL.
6. **Prove the real runtime handoff.** Establish the intended scoped account and
   attestor access, then validate the exact compatible artifact under controlled
   admission. Maintenance-only startup does not exercise normal database preflight.
   Keep the auto-scheduler and automated email paused; verify restart and drain.
   Do not expose normal business routes merely because `/health` succeeds.
7. **Reopen deliberately.** Release the fence only after all evidence passes and
   the intended image/principal is confirmed. Restore integrations and background
   work separately under their acceptance decisions. Monitor readiness, errors,
   pending operations, and actual database activity; retain the recovery material.

## Execution receipts and failure handling

[MySQL DDL implicitly commits](https://dev.mysql.com/doc/refman/9.7/en/implicit-commit.html).
The repair is not one rollbackable transaction. Require a unique operation ID,
exclusive durable lock, and flushed begin/success/failure receipts for each
statement, plus independent final verification bound to the frozen inputs.
The generic runner's duplicate-name skipping does not validate existing objects
and is not the production continuation procedure. Do not use `--force`, replay
historical migrations, delete ledger entries, or remove a failed lock to retry.

On any failed/uncertain response, retain the freeze and all original evidence.
Determine committed DDL and transaction/session state before reviewing an exact
continuation or restore. A timeout does not prove rollback. A checker correction
requires fresh evidence and a separately recorded, narrowly bound decision; the
P0 count-resolution and app-sanitization recovery exceptions are not reusable
production bypasses. Never sanitize production records or insert rehearsal
payment fixtures as part of this schema repair.

Keep protocol guards and immutable payment receipts intact during forward
recovery. Old `87a23db` writers are incompatible after guard activation, even
before the first new payment. An older-image rollback needs a verified full
restore and reconciliation of every post-backup operation, not removal of guards.
Railway native restore is a staged volume replacement on the source service;
the P0 logical restore did not test that cutover. Preserve the failed state and
use the specifically reviewed recovery route.

## Acceptance limits and follow-up

Prefer a dedicated runtime account with ordinary schema-local DML and EXECUTE
on the exact attestor; no routine/trigger creation, DDL, account administration,
or maintenance credentials in the app. Verify effective grants and definer
lifetime before cutover. Credential changes belong to the private deployment
plan; this document does not rotate or disclose existing credentials.

Keep `EMAIL_AUTOMATION_ENABLED=false` during the pause. That gate does not disable
explicit send routes, OAuth/Calendar operations, or every background capability.
Reconcile ambiguous provider operations before any retry. P0's backend checks
do not establish browser/Android durability, real dropped-response transport,
external-provider behavior, or long-running scheduler acceptance.

The reviewed payment path accepts an amount above the remaining balance; P0
recorded that behavior without claiming a credit/refund workflow. Resolve the
overpayment policy and route-level acceptance before enabling that capability.
Unknown historical captures, tax decisions, and Calendar owners remain unknown;
schema repair must not manufacture evidence or inferred accounting history.
