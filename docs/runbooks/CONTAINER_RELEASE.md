# Container release and platform acceptance

**Production deployment remains gated.** Preparing code and passing CI do not
approve a merge, change live settings, stop writers, or apply database repairs.
Use this alongside [PRODUCTION_SCHEMA_REPAIR.md](PRODUCTION_SCHEMA_REPAIR.md).

## Immutable container preparation

The root Dockerfile pins official Node **22.23.5 bookworm-slim** to image index
`sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb`.
It installs the package-manager/lockfile-pinned dependencies and copies the
entire split server build, static client build, manual migration history,
fonts and other runtime assets. The complete frozen dependency tree is needed
because normal business startup imports Vite and its plugins. The default-deny
build context excludes environment files and customer source documents.

Node runs as the non-root `node` user, directly as PID 1 through exec-form
`ENTRYPOINT`, with `STOPSIGNAL SIGTERM`. No pnpm/shell wrapper is involved.
Any platform start override or UID override requires independent review.

The five allowed public frontend build arguments are `VITE_GOOGLE_CLIENT_ID`,
`VITE_GOOGLE_MAPS_API_KEY`, `VITE_INSPECTRA_WEBSITE_URL`,
`VITE_ANALYTICS_ENDPOINT`, and `VITE_ANALYTICS_WEBSITE_ID`. Supply approved
values at build time; runtime values cannot change the compiled client. Keep
all backend credentials out of build arguments. Review analytics build/runtime
endpoint agreement because server CSP also uses its runtime value.

For GitHub-triggered Railway builds, the public `RAILWAY_GIT_COMMIT_SHA` build
argument supplies the revision label. Manual builds must supply a reviewed
`VCS_REF`. An empty/`unknown` label or a label unequal to the approved commit
blocks release. Record the final image digest, commit, Node version, lockfile,
build-input identity and test results. A source label alone is insufficient
proof of the final artifact's bytes.

## Explicit service settings before any deployment

Legacy `railway.json` and `nixpacks.toml` are removed to leave one build/start
definition. Removing them does **not** write their deploy settings into Railway.
Stage the settings below, read back the whole patch, and obtain deployment
approval before accepting it. Do not accept unrelated staged changes.

| Setting | Required value or evidence |
| --- | --- |
| Source | Exact approved commit/artifact; review branch/PR automatic deploy triggers |
| Build | Root `Dockerfile`; build log confirms detected Dockerfile |
| Overrides | No conflicting build/start command or stale custom Config as Code path |
| `healthcheckPath` | `/health` |
| `healthcheckTimeout` | `30` seconds |
| `restartPolicyType` | `ON_FAILURE` |
| `restartPolicyMaxRetries` | `3` |
| `INSPECTRA_MAINTENANCE_MODE` | `true` for the maintenance-first promotion |
| `INSPECTRA_AUTO_SCHEDULER_ENABLED` | `false` for the maintenance-first promotion |
| `INSPECTRA_DRAIN_TIMEOUT_MS` | `30000` |
| `drainingSeconds` | `35` seconds, or a separately reviewed greater host grace |
| `overlapSeconds` | Explicit `0` for the freeze transition |

Host grace must be **greater than** the actual app deadline. Reject a final
configuration whose app deadline reaches or exceeds host grace. Railway's
documented default teardown grace is zero; do not infer the required value from
an application default or a local test. Verify effective deployment settings,
including equivalent Railway variables, after staging and after deployment.

Maintenance exposes `/health` as liveness 200 while `/ready` remains 503. Use
`/health` for that deployment's promotion check; it does not establish business
readiness or a writer freeze. Before normal startup opens its listener, probes
may be unreachable. After shutdown closes it, probes are unreachable again.
Independent writer/session checks must prove the previous image and every other
writer have stopped or been fenced; the new flags cannot retrofit old images.

## Container evidence and maintenance platform proof

The dedicated Container lifecycle CI builds and tests the real image without
a database, network access, provider credentials, or a registry push. It checks
PID 1, exact runtime/migration/assets, public frontend build inputs, maintenance
for at least 125 seconds **with the scheduler flag enabled**, clean SIGTERM
drain with 35 seconds of host grace, normal database-free UI startup/readiness,
and nonzero rejection of invalid flags. The Maps component is currently unused
and tree-shaken: its ARG is supplied but its compiled value is not claimed as
exercised. The other four public values require compiled output sentinels.

CI uses synthetic frontend values. A final build with different public values
is a different artifact and needs its own identity and release validation.
Keep the test report bound to the exact commit and image it exercised.

After explicit maintenance-deployment approval, the exact maintenance-only
candidate can supply the platform proof on the intended service. Pin the source
commit before main-branch merges can trigger an intermediate rollout. Verify
the effective grace/overlap, running image/runtime/PID 1/flags, business and
readiness 503 responses, and retirement of every old deployment. Independently
fence database writers and prove reconnects are denied; stop before backup or repair if
any ownership or session check fails.

That first promotion tests replacement of the old image. To prove the new
image's hosted SIGTERM behavior, perform a bounded maintenance-to-maintenance
replacement while the database fence remains intact. Require its complete drain
receipt, exit before host escalation, and the sole intended replacement. An
isolated Railway service is an alternative for this proof. Docker's idle stop
check and runtime unit tests do not prove Railway teardown or a global writer
freeze. Keep database mutation blocked until the required platform evidence
exists; normal startup and reopening require their separate acceptance gates.

All fresh frozen backup/baseline, production executor, schema, principal,
integration and reopening gates in the schema repair runbook still apply.

## Platform references

- [Dockerfile detection and public build ARGs](https://docs.railway.com/builds/dockerfiles)
- [Provided Git variables](https://docs.railway.com/variables/reference)
- [Image entrypoint and start overrides](https://docs.railway.com/builds/build-and-start-commands)
- [Deployment lifecycle and grace](https://docs.railway.com/deployments/reference)
- [Deployment teardown](https://docs.railway.com/deployments/deployment-teardown)
- [Promotion health checks](https://docs.railway.com/deployments/healthchecks)
- [Config as Code deprecation and 2027-01-01 cutoff](https://docs.railway.com/config-as-code)
