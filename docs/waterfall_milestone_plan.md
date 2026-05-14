# Waterfall Milestone Plan

This plan divides the final design into implementation milestones. It does not reduce scope. Each milestone produces production-intended code and must satisfy its acceptance gates before the next dependent milestone is considered complete.

## Milestone 1 — Repository, Build, Config, and Shared Types

Input specs:

- `00-overview.md`
- `01-project-layout.md`
- `12-redaction-spec.md` for config-sensitive data handling
- `99-decisions.md` ADR-001, ADR-007, ADR-008, ADR-009, ADR-018

Build outputs:

- monorepo structure,
- npm workspaces,
- TypeScript/tsup/Biome/Vitest setup,
- shared types package,
- config loader and zod schemas,
- root CLI shell without runtime side effects.

Acceptance gates:

- `npm install`, `npm run build`, `npm test`, `npm run check` pass on a clean checkout.
- Config validation rejects missing Discord/pi required values with actionable errors.
- No package dependency cycles exist.

## Milestone 2 — Storage, Migrations, Locking, and Repositories

Input specs:

- `02-storage-spec.md`
- `13-platform-spec.md` locking/path rules
- `99-decisions.md` ADR-004, ADR-016, ADR-019, ADR-020, ADR-021

Build outputs:

- SQLite schema and migrations,
- backup/restore guard,
- repository layer,
- snowflake helper,
- message cursor repository,
- process-level DB lock.

Acceptance gates:

- All migrations apply from empty DB.
- Schema constraints reject invalid enum transitions.
- `message_cursors` advances independently from `inbox`.
- `outbox.markSent()` persists `discord_message_id`.
- Concurrent parent startup is rejected by lock.

## Milestone 3 — Platform and Process Supervision

Input specs:

- `13-platform-spec.md`
- `07-job-runtime-spec.md` spawn requirements
- `99-decisions.md` ADR-005, ADR-013, ADR-022

Build outputs:

- PlatformAdapter,
- POSIX process group management,
- Go-based Windows `pi-via-discord-win-supervisor.exe`,
- retry/backoff filesystem helpers,
- pi binary resolution cache.

Acceptance gates:

- POSIX process-group kill terminates child-of-child fixtures.
- Windows Job Object supervisor terminates child-of-child fixtures.
- Windows supervisor emits `ready`/`child_exit` frames over the named control pipe and preserves child stdout/stderr byte-for-byte.
- Windows graceful cancel closes child stdin before force-stop escalation.
- Happy-path Windows process cleanup calls supervisor protocol only; `taskkill` call count must be zero.
- Emergency `taskkill` fallback is reachable only through supervisor startup/protocol failure and is marked `cleanup_uncertain=true`.
- Long path and WSL path normalization tests pass.

## Milestone 4 — Redaction and Observability

Input specs:

- `12-redaction-spec.md`
- `15-observability-spec.md`
- `99-decisions.md` ADR-006, ADR-017

Build outputs:

- stream redactor,
- root logger,
- job logger,
- internal RollingFileStream,
- metrics registry,
- `/info` data model foundation.

Acceptance gates:

- Critical secrets are redacted before persistent write.
- JSONL logs remain parseable after rotation.
- Rotation produces bounded `main.log` files.
- Per-job log cap behavior is deterministic.

## Milestone 5 — Pairing and Project Binding

Input specs:

- `03-pairing-spec.md`
- `04-project-binding-spec.md`
- `10-discord-spec.md` command definitions

Build outputs:

- owner pairing,
- guild pairing,
- collaborator management,
- project bind/move/unbind/status handlers,
- repo detection and origin normalization.

Acceptance gates:

- Raw pairing code is never stored.
- Rebind behavior follows `active`/`unbound`/`deleted` policy.
- Same-origin conflicts require explicit `/project move` path.
- Unauthorized users cannot bind or approve high-risk actions.

## Milestone 6 — Git Worktree and Workspace Lifecycle

Input specs:

- `05-workspace-spec.md`
- `11-git-worktree-spec.md`
- `14-recovery-spec.md` workspace recovery portions

Build outputs:

- workspace creation/adoption,
- task thread lifecycle,
- worktree create/remove/quarantine,
- managed hook installation/removal,
- lifecycle baseline persistence,
- close/reset flows.

Acceptance gates:

- `creating` rows are idempotent locks.
- Create failures move to `failed_create` and preserve audit state.
- `workspaces.baseline_commit` is written after create/adopt/reset.
- Close/reset never silently destroys user work.

## Milestone 7 — Discord Gateway, Commands, and Message Pipeline

Input specs:

- `06-message-pipeline-spec.md`
- `10-discord-spec.md`
- `02-storage-spec.md` inbox/outbox/cursor tables

Build outputs:

- Discord client lifecycle,
- command registration,
- gateway event conversion,
- authorization routing,
- lane routing,
- attachment processing,
- debounce,
- catch-up cursor handling.

Acceptance gates:

- Bot/empty/unauthorized ignored messages still advance cursor.
- `creating` workspace messages are persisted but not dispatched.
- Active transition or adopt confirmation reprocesses DB rows, not cached Discord events.
- Spec-owned Korean, English, and mixed-language intent fixtures classify exactly as `16-test-fixtures-spec.md` requires.

## Milestone 8 — Pi Runtime, Job Queue, and Policy Extension

Input specs:

- `07-job-runtime-spec.md`
- `08-approval-spec.md` policy extension sections
- `13-platform-spec.md`
- `16-test-fixtures-spec.md` pi runtime frame fixtures
- `99-decisions.md` ADR-011, ADR-012, ADR-014, ADR-015

Build outputs:

- dispatcher,
- global/workspace concurrency control,
- pi child RPC adapter,
- extension isolation probe,
- policy extension injection,
- watchdog/timeout/cancel handling,
- job lifecycle persistence.

Acceptance gates:

- Mutating job start writes `jobs.baseline_commit`.
- Extension isolation either proves safe or parent startup fails closed.
- Job timeout/cancel leaves no unmanaged process tree.
- Job event stream is persisted and renderable.

## Milestone 9 — Approval, Risk, Grants, and External Change Gate

Input specs:

- `08-approval-spec.md`
- `11-git-worktree-spec.md` integrity checks
- `14-recovery-spec.md` approval recovery portions

Build outputs:

- risk classifier,
- approval rows,
- fingerprint normalization,
- nonce custom IDs,
- grant/deny/expire flows,
- external-change approval gate.

Acceptance gates:

- Replay, stale nonce, expired approval, wrong user, and fingerprint mismatch are rejected.
- External git changes set workspace warning flags and require approval before mutation.
- Protected branch policy is enforced fail-closed.

## Milestone 10 — Reply Renderer and Outbox Delivery

Input specs:

- `09-reply-render-spec.md`
- `10-discord-spec.md` REST sender details
- `15-observability-spec.md` metrics/logging

Build outputs:

- in-progress rendering,
- coalesced edits,
- continuations,
- final summaries,
- approval/adopt/system notices,
- outbox sender,
- retry/edit fallback.

Acceptance gates:

- `outbox.discord_message_id` is persisted after send/edit success.
- Edit failure creates bounded fallback rows.
- Allowed mentions are fail-closed.
- Restart behavior follows final deterministic notice policy.

## Milestone 11 — Recovery and Operational Commands

Input specs:

- `14-recovery-spec.md`
- `10-discord-spec.md` status/info commands
- `15-observability-spec.md`

Build outputs:

- startup recovery stages,
- orphan process detection,
- unfinished job finalization,
- pending approval restore,
- unacked inbox reprocessing,
- catch-up scheduling,
- `/info` snapshot,
- local admin purge/export commands.

Acceptance gates:

- Every one of the 17 recovery stages has a spec-owned fixture row in `16-test-fixtures-spec.md`, and each fixture passes on first run and second-run no-op.
- Recovery crash-point fixtures after stages 5, 10, and 11 converge to the same terminal state without duplicate outbox or duplicate cleanup.
- `nonFatalStages` type-checks with `satisfies RecoveryStage[]`; stale stage names are acceptance failures.
- Recovery does not send Discord messages before gateway readiness, except the explicitly immediate Stage 16 owner DM path.
- Catch-up uses `message_cursors`, not `inbox.MAX()`.
- External changes found at startup are reported and not auto-approved.

## Milestone 12 — System Integration and Release Acceptance

Input specs:

- all specs,
- `final_design_freeze.md`,
- `implementation_readiness_checklist.md`.

Build outputs:

- sandbox Discord deployment,
- end-to-end test script,
- release packaging,
- operator README,
- troubleshooting guide.

Acceptance gates:

- Complete Discord sandbox scenario passes: pair, bind, task start, job run, approval, result, changed files, restart, recovery, close.
- Windows and POSIX cleanup tests pass.
- No final-design invariant is violated.
- All design-change requests are either accepted into specs or closed as implementation bugs.
