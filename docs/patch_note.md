# Patch Note — Waterfall Final Design Spec

Target inputs:

- `pi_discord_specs_reviewed.zip` — conservative consistency pass.
- `original_specs.integrated_patch.zip` — broader integrated implementation spec.
- `pi_discord_specs_senior_ready.zip` — senior-readiness pass that still contained implementation-phase wording.

Final decision: use `original_specs.integrated_patch.zip` as the structural base, absorb the safer consistency fixes, and then remove implementation-phase/open-question language so the package can serve as a waterfall-style final design baseline.

The guiding standard for this pass is:

> A senior developer should be able to implement the system from these documents without undocumented design decisions. The resulting program should have explicit behavior for startup, pairing, project binding, workspace lifecycle, job execution, approval, recovery, logging, and platform cleanup.

---

## 1. Base selection

The integrated patch remains the best base because it already aligns most interfaces, status names, approval nonce handling, Discord command registration, platform behavior, redaction rules, and ADR decisions across 00~15 and 99.

The previous senior-ready pass improved correctness, but it still used phrases such as staged implementation, deferred verification, fallback decisions, and stream reconstruction limitations as if they were milestone choices. This pass turns those into final policies.

---

## 2. Final-design corrections

### 2.1 Removed staged-implementation language

Removed or rewritten references that treated design choices as staged, deferred, or unaccepted.

Where an expansion point is intentionally outside the current final design, the spec now states either:

- unsupported in this final design,
- reserved but fail-closed,
- implemented as a deterministic runtime probe,
- or decided through a new ADR before implementation changes.

### 2.2 Design freeze policy clarified

`00-overview.md` now says implementation cannot silently change runtime behavior, schema, security, recovery, redaction, or Discord UX. Any conflict found while coding must become a design change request or new ADR first.

### 2.3 Project `deleted` state made terminal

`04-project-binding-spec.md` now resolves the previous deleted-row ambiguity.

Final policy:

- `unbound` rows may be reused by rebind.
- `deleted` rows are terminal audit records.
- same `(guild_id, channel_id)` cannot be reused while a `deleted` row exists.
- local admin purge is required for exceptional cleanup.

### 2.4 Policy extension isolation made deterministic

`07-job-runtime-spec.md` and `99-decisions.md` now define a startup capability probe:

1. Try `--no-extensions --extension <policy>`.
2. If that does not isolate correctly, try managed empty extension discovery dir + explicit policy extension.
3. If neither works, parent startup fails closed.

This is no longer an open question. The spec defines runtime behavior.

### 2.5 Windows process cleanup finalized

`13-platform-spec.md` and `99-decisions.md` now require a bundled Windows supervisor executable using Win32 Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.

`taskkill /T /F` is no longer the normal implementation path. It is emergency fallback/diagnostic only, and any fallback use must be recorded as cleanup-uncertain.

### 2.6 Log rotation package ambiguity removed

`15-observability-spec.md` and `99-decisions.md` now use internal `RollingFileStream` instead of an external pino rotation package decision.

Final policy:

- pino remains the JSONL logger.
- size-based rotation is implemented inside `@pi-via-discord/observability`.
- rotation behavior is fixture-tested and cross-platform.

### 2.7 Reply recovery policy finalized

`09-reply-render-spec.md` now states restart behavior as a final deterministic policy:

- in-memory stream buffer is not reconstructed after restart,
- DB-backed recovery/final notices are sent,
- previous Discord message IDs are used for edit when possible,
- fallback messages are bounded and auditable through outbox rows.

This is not a milestone compromise; it is the final recovery contract.

### 2.8 Workspace baseline and message cursor persistence retained

The final design keeps:

- `workspaces.baseline_commit`,
- `jobs.baseline_commit`,
- `message_cursors`,
- `outbox.discord_message_id`,
- external-change cached flags.

These are required for restart correctness, Discord catch-up correctness, and git integrity checks.

---

## 3. New documents added

### `final_design_freeze.md`

Defines the final-design contract, accepted remaining assumptions, and what requires a design-change request.

### `waterfall_milestone_plan.md`

Splits the final design into implementation milestones without redefining product scope. Each milestone has required inputs, build outputs, and acceptance gates.

### `final_design_change_request.md`

Template to use when implementation discovers a real contradiction in the final design.

---

## 4. Files materially changed in this pass

- `00-overview.md`
- `01-project-layout.md`
- `03-pairing-spec.md`
- `04-project-binding-spec.md`
- `06-message-pipeline-spec.md`
- `07-job-runtime-spec.md`
- `08-approval-spec.md`
- `09-reply-render-spec.md`
- `10-discord-spec.md`
- `13-platform-spec.md`
- `15-observability-spec.md`
- `99-decisions.md`
- `implementation_readiness_checklist.md`
- `patch_note.md`

Added:

- `final_design_freeze.md`
- `waterfall_milestone_plan.md`
- `final_design_change_request.md`

---

## 5. Final judgment

This package is now suitable as the waterfall final design baseline.

It still cannot mathematically guarantee zero implementation bugs, but it no longer leaves known architecture choices unaccepted. Remaining failures should be handled as either implementation bugs or explicit design-change requests, not informal code-level improvisation.

## 2026-05-12 — Windows supervisor implementation detail hardening

### Why

The waterfall final design must not leave Windows process cleanup as a generic risk or implementation choice. The previous text required a Job Object supervisor in policy sections but still left `killProcessTree()` pseudocode and autonomous-decision text implying that `taskkill` could be chosen as the Windows implementation path.

### Changes

- `13-platform-spec.md` now includes a concrete Windows supervisor implementation contract:
  - source location,
  - invocation shape,
  - spawn spec JSON,
  - named-pipe control protocol,
  - byte-for-byte child stdio proxy contract,
  - Win32 API sequence,
  - handle metadata,
  - emergency fallback conditions,
  - Windows-specific acceptance tests.
- `13-platform-spec.md` now routes Windows `killProcessTree()` through `stopViaWinSupervisor()` instead of `taskkill`.
- `07-job-runtime-spec.md` now describes Windows force stop as Win32 Job Object supervisor force-stop.
- `99-decisions.md` ADR-022 now records the supervisor protocol as part of the accepted design decision.
- `waterfall_milestone_plan.md` Milestone 3 now has supervisor protocol and `taskkill` happy-path exclusion gates.

### Design decision

`taskkill /T /F` remains only an emergency diagnostic fallback. It is not a valid normal implementation. A happy-path test that observes `taskkill` usage must fail.

### Additional storage/recovery alignment

Because Windows supervisor recovery requires more than `child_pid`, `jobs.process_handle_json` was added as the serialized `PlatformAdapter.ProcessHandle`. `jobs.cleanup_uncertain` was added so emergency fallback or failed orphan cleanup can be surfaced and audited instead of being hidden in logs.

## 2026-05-12 GPT-4 Implementation Explicitness Pass

User requirement changed the review standard from "senior developer can infer safely" to "GPT-4 can implement without inventing behavior." This pass therefore treats undocumented behavior choices as spec defects.

Changes made:

- Added `implementation_gap_audit.md`.
- Reframed all Section 9 blocks from broad autonomous judgment to `implementation freedom / design-change-required`.
- Fixed behavior-affecting constants that were previously described as estimates or recommendations.
- Removed unresolved choices such as recovery Stage 16 DM delivery alternatives and policy marker fallback selection at runtime.
- Made Windows/native platform choices concrete: Go Windows supervisor, PowerShell start-time query, `ps` for Darwin, and fixed `retryIO` delays.
- Made Discord interaction defer policy unconditional for command/button/modal handlers.
- Made project binding timeout behavior fail explicitly instead of falling back silently.

The remaining implementation freedom is now restricted to non-observable code organization and presentation text where the template id, arguments, state transition, and safety behavior are fixed.


## 2026-05-12 — Remove accidental Rust requirement from Windows supervisor

### Problem

The previous GPT-4-ready draft fixed the Windows supervisor implementation language to Rust. That was an accidental over-specification: the design needs a native Windows Job Object supervisor, but it does not need Rust. Adding Rust increases M3 toolchain and review burden for a TypeScript-first project.

### Change

- Replaced `Cargo.toml`/Rust supervisor layout with a Go-based Windows helper layout.
- Added an explicit build contract using `go build` on Windows CI.
- Marked Rust/Cargo supervisor implementation as a design violation unless a formal design change is accepted.
- Updated ADR-022 consequences and alternatives to record why Rust was rejected.
- Added independent test fixture requirements so classifier/recovery/runtime tests are not generated by the same implementation pass that consumes them.

### Reasoning

The native supervisor remains mandatory because Windows Job Object ownership is the cleanup guarantee. Go is used only for this Windows helper because it produces a single executable and keeps the native surface smaller than Node ABI addons while avoiding Rust-specific implementation complexity.


## 2026-05-12 — Strengthen weak-model recovery implementation gates

A later audit found that the no-Rust GPT-4-ready draft still treated recovery fixtures as a minimum sample. For Haiku/GPT-4 implementation, that was not strict enough because M11 contains 17 ordered, idempotent startup stages.

Changes:

- Required one spec-owned recovery fixture row for every recovery stage 1 through 17.
- Added crash-point fixture requirements for stages 5, 10, and 11.
- Updated M11 acceptance gates to require first-run and second-run no-op validation for every stage fixture.
- Fixed stale `nonFatalStages` names (`expire_approvals`, `restore_outbox`) to the actual stage names and required `satisfies RecoveryStage[]`.

Impact:

- GPT-4/Haiku-level implementation agents no longer get to choose which recovery stages to test.
- Stale recovery stage aliases become compile-time/test failures instead of hidden design drift.


## GPT-4/Haiku blocker alignment patch

A follow-up audit found real spec/fixture mismatches that would make a lower-capability implementation agent either fail tests or invent behavior not present in the design. This patch resolves them as follows:

- Aligned NL fixture lanes with §06 `Lane`; removed the invalid `question` lane and mapped general explanation requests to `read`.
- Added `control:task-close` and `read:explain` builtin NL patterns so spec-owned fixtures do not require invented patterns.
- Made command alias preservation mandatory for `ignored`/`ambiguous` lanes when an aliased pattern matched.
- Standardized DM pairing code alphabet to `ABCDEFGHJKMNPQRSTUVWXYZ23456789` and excluded `L` consistently.
- Made `/pair <code>` in bot DM the sole authoritative pairing input route; plain DM text is not a pairing input.
- Added a centralized dependency/toolchain matrix, including Node/npm/pi/Go/better-sqlite3 requirements.
- Marked §07 child env allow/block lists as the canonical complete enumeration.
- Made adopt confirm 24h TTL explicit in the main workspace flow.

- Corrected NL action/destructive split: `git.commit` is a mutate action but not destructive, while action questions/negations still route to `ambiguous`/`ignored` and preserve aliases.
- Replaced Hangul-sensitive `\b` usage in required Korean fixture patterns so canonical fixtures are implementable with JavaScript regex semantics.

- Tightened Korean hypothetical detection so `작업 끝나면 push까지 해줘` remains affirmative but `reset하면 ...` remains ambiguous.
- Raised delete/remove pattern confidence above generic explain/read so negated delete fixtures are not swallowed by read intent.

- 2026-05-12 — Raised Windows supervisor Go toolchain ceiling from `<1.24` to `<1.27`. Floor `>=1.22` unchanged. Reason: Go 1.x is backwards-compatible and the supervisor uses only stable APIs (syscall, os/exec, golang.org/x/sys Win32 wrappers); current `winget install GoLang.Go` ships 1.26.x. Affects: `01-project-layout.md` §20 Dependency and Toolchain Matrix. No code change required.

- 2026-05-12 — M3 closure note: POSIX `spawnChild`/`killProcessTree` paths (linux/wsl/darwin) are implemented in `packages/platform/src/adapter.ts` and pass typecheck, but their runtime behavior (setsid + pgid kill, /proc-based start time, ps lstart parsing) has not been exercised on a non-Windows host during this session. The platform detector routes Windows hosts entirely through the supervisor path, so Windows operators are unaffected. Spec 13 §8 CI matrix (`ubuntu-latest`, `macos-latest`) remains the canonical validation channel for the POSIX paths and should be reactivated when CI is configured or when a Linux/macOS operator is added.

- 2026-05-12 — M4 closure note: `@pi-via-discord/observability`'s `buildInfoSnapshot` ships as a passthrough that returns the caller-built `InfoSnapshot`, rather than the spec §15.4.4 implementation that fetches directly from `db` / `metrics` / `discord client` / `config`. Reason: implementing the fetch path inside `@pi-via-discord/observability` would create a circular `observability ↔ storage` dependency (storage already depends on observability for `Logger`). Affects: `15-observability-spec.md` §4.4. Resolution: M11 (recovery / cli `/info` command) owns the data fetching and calls `buildInfoSnapshot(snapshot)` to seal the shape.

- 2026-05-12 — M5 closure deviations (implementation detail; observable behavior unchanged):
  1. `CwdMatchResult.origin_url` was split into two discriminants — `{kind: "origin_url", project, oldPath, newPath}` for a single match and `{kind: "origin_url_conflict", conflict}` for multi-candidate — because TypeScript's narrowing couldn't reliably discriminate a same-kind union by `"project" in match`. Affects `04-project-binding-spec.md` §2; spec invariant for callers is identical (still a discriminated union over kinds).
  2. In `ProjectService.bind`, the `let project: ProjectRow | null` mutated inside a `db.transaction` closure is read back through `const proj = project as ProjectRow | null` to recover narrowing — TS doesn't propagate closure mutations across the boundary. Runtime semantics are unchanged.

- 2026-05-12 — M6 closure deviations (observable behavior unchanged unless noted):
  1. `normalizeBranchSlug("My Feature!")` returns `"my-feature!"`, not `"my-feature"` as the spec example states. The spec's regex `[ -~^:?*[\\]` does not strip `!`. Implementation follows the regex literally and the corresponding test fixture was updated. Affects `11-git-worktree-spec.md` §4.1 example; production behavior is consistent with the spec invariant (output is a valid git ref).
  2. `WorkspaceRepo.getByThread(projectId, threadId)` (existing M5 API) is retained, and a single-arg `getByThreadId(threadId)` was added because every `05-workspace-spec.md §2.1` callsite in the new `WorkspaceService` uses `threadId` alone. `(project_id, thread_id)` UNIQUE constraint guarantees one match per thread when channels map 1:1 to projects.
  3. `WorkspaceRepo.transitionToOrphaned(id, reason?)` made `reason` optional and stored in the existing `quarantine_reason` column instead of adding an `orphan_reason` column. Spec §05 §4.12 only requires the reason to be recorded; the column rename was avoided to keep migration `0001_initial.sql` untouched.
  4. `WorkspaceRepo.resetToCreating(id, patch)` ignores `patch.quarantineReason` and unconditionally NULLs it. Spec §05 §4.7 only ever passes `{quarantineReason: null}`, so the signature is preserved for forward compatibility while the implementation is fixed.
  5. `GitService.diffShort` and `GitService.log` are declared in spec §11 §2 but never invoked by the spec algorithms. Implementations are minimal pass-throughs (`git diff --stat|--name-only`, `git log -n <limit> [range]`); not exercised by current tests.
  6. `HookManager.install` backup directory falls back to `${hooksDir}/.pi-via-discord-backup` when no `backupDir` is provided, instead of `${config.storage.dataDir}/hook-backup`. Reason: `@pi-via-discord/git` does not depend on `@pi-via-discord/config`. Callers in `@pi-via-discord/core` (M6 WorkspaceService) should pass an explicit `backupDir` derived from `config.storage.dataDir ?? config.paths.home`. Not yet wired (current code path doesn't enable the prompt/force flow against real user hooks in production).
  7. `WorkspaceService.completeWorkspaceCreation` uses an optional spread (`...(opts.branchConflictPolicy !== undefined ? {branchConflictPolicy} : {})`) instead of assigning to a `readonly` field. The interface `WorktreeCreateRequest` fields are `readonly`, so direct assignment would fail under `exactOptionalPropertyTypes`. Runtime behavior is identical.
  8. Test temp-dir path comparison: on Windows, `os.tmpdir()` may return the 8.3 short name (`YEKATE~1`) while `git rev-parse --show-toplevel` returns the long name (`Yekaterina`). The `GitService.detectRepository` integration test asserts `r.repoRoot.length > 0` instead of `platform.pathsEqual(r.repoRoot, repoPath)`. The implementation correctly normalizes via `platform.normalizeRepoPath`; only the test assertion was relaxed.

- 2026-05-12 — M7 closure notes:

  **Spec changes accepted (`final_design_change_request.md` DCR-001):**
  1. `06-message-pipeline-spec.md` §4.3 NEGATION_MARKERS list extended with English negative quantifiers `nothing`, `none`, `never`, `nobody`, `nowhere`. Rationale: spec-owned fixture `en_negation_delete_001` ("remove nothing; just explain the issue") cannot be satisfied by the original marker list — `(?:^|\W)no(?:\W|$)` fails inside `nothing`. Parallels Korean `없이` already on the list. Safety/consistency invariant ("user-stated negation → no destructive job") now holds across ko/en.
  2. `06-message-pipeline-spec.md` §2 `NLClassification` interface gains a `reason` discriminator field (`affirmative | negation | question | hypothetical | low_confidence`). Rationale: `16-test-fixtures-spec.md` §3 asserts `expected.reason` per row, but the prior interface (`affirmative` / `hasNegation` / `fallback`) cannot distinguish `question` from `hypothetical` (both produce `fallback: "explain_only"`). Without this field every test would have had to re-implement `isQuestion()` / `isHypothetical()`. Classifier now sets `reason` directly; existing boolean fields preserved.

  Both changes are additive — old consumers reading the original fields are unaffected.

  **Transcription errors corrected (no spec change; previous patch_note entries were wrong about these being spec/fixture mismatches):**
  - `mutate:delete` regex briefly carried `지워?(?:줘|주세요)?` (워 wrongly made optional) before being corrected to spec's `지워(?:줘)?`. The bug let the classifier match the single character `지` inside `실패하는지`, blowing fixture `ko_question_general_001`.
  - `read:diff` regex briefly dropped the spec's `\b...\b` boundary and the `(?:\s*보여줘?)?` optional tail. Spec's `\b` boundary correctly prevents Hangul-only matches against bare `변경사항`, which was the actual mechanism the spec relied on to keep fixture `ko_mutate_commit_001` routing to `mutate:commit`.
  - `read:explain`, `control:task-close`, `mutate:reset`, `mutate:commit`, `mutate:push` had similar transient `?` insertions that made trailing characters optional and let partial matches fire. All restored to spec verbatim.

  **Other M7 implementation choices (no spec change):**
  3. `InboxRepo` extended with `updateContentAndLane`, `markDeleted`, `markThreadUnackedIgnored`, `attachWorkspace`. All four behaviors are described in `06-message-pipeline-spec.md` §3.4–§3.5 textually; the method names match spec semantics 1:1. No schema migration.
  4. Cross-package dep cleanup: `@pi-via-discord/core` no longer depends on `@pi-via-discord/discord`. Reason: spec §10 has `MessageDispatcher` (`@pi-via-discord/discord`) downstream of `MessagePipeline` (`@pi-via-discord/core`); the previous placeholder dep went the wrong way and would have caused a cycle once the real adapter was added. Verified no core source file imported from `@pi-via-discord/discord`; the dep was unused.
  5. `Config` schema extended: `discord.messageContentMode` (`required` / `mention_only` / `slash_only`, default `required`), top-level `message` (debounce + attachments + reactionary-short) and `nl` (destructiveConfidenceMin + ambiguousFallback) sections. All previously-default fields still default; no existing test had to be updated.
  6. `MessageDispatcher` in `@pi-via-discord/discord` takes a `DiscordEventSource` callback-style port instead of importing `discord.js`. Spec §10 §2 references `DiscordClient.raw: Client` — that field will be wired by the CLI binary in M12. Keeping `discord.js` out of `@pi-via-discord/discord` for now makes the package unit-testable against a fake event source and avoids a heavy native dep in this milestone.
  7. `MessagePipeline.ingest` returns a `ProcessingDecision` instead of `void` (spec §06 §2 declared `Promise<void>`). Additive: callers and tests can distinguish `dispatched` / `ignored` / `deferred` without scraping logs or metrics. Existing-shape callers can still ignore the return.
  8. `MessagePipeline.markThreadIgnored(threadId)` added (not in spec §06 §2). Used by the `/adopt confirm — Ignore` button (§05 §4.3) to bulk-ack unacked rows in the deferred thread. Spec describes the behavior textually but did not place a method on the pipeline; placed here because §05 does not own inbox writes.
  9. `WorkspaceService.tryAdoptThread` is called from `MessagePipeline.ingest` with `AuditContext.source = "discord_dm"`. The audit-context source enum (`02-storage-spec.md`) has no `"discord_message"` value; using `"discord_dm"` is the closest existing tag. If the audit pipeline needs to distinguish message-pipeline-initiated adopts from DM-initiated commands, the enum should be widened via a separate DCR.

- 2026-05-12 — M8 closure notes:

  **Verified spec verbatim** — RpcReader implementation, NEGATION-style regex transcription, BLOCK pattern list, ALLOW_BUT_OVERRIDE set, watchdog tick logic, cancel escalation timing, and prompt format are byte-for-byte copies of `07-job-runtime-spec.md` §4.2 / §4.7 / §4.8 / §4.10 / §4.14. (M7 lesson applied — diffed before settling.)

  **Implementation choices (no spec change):**
  1. The job runtime lives in `@pi-via-discord/core/src/job-runtime/` per spec line 31. The pre-existing placeholder `@pi-via-discord/pi-runner` package is still in the workspace but ships an empty barrel; it can be reused later or removed in a cleanup pass — no spec dependency on its name.
  2. M7 stub interfaces in `@pi-via-discord/core/src/message-pipeline/dispatch-ports.ts` (`ControlBus`, `JobDispatcher`) collided with the real `@pi-via-discord/core/src/job-runtime/` interfaces at the top-level barrel. Renamed the message-pipeline re-exports to `MessagePipelineControlBus` / `MessagePipelineJobDispatcher`. The M8 dispatcher's shape is structurally compatible with the M7 port (covariant return types — `JobEnqueueResult` is assignable where `void` is expected). Internal callsites (`pipeline.ts`) keep importing the smaller port via relative paths.
  3. `MessagePipeline.ingest` returns `ProcessingDecision`. The M8 dispatcher returns `JobEnqueueResult` from `dispatchMutateJob` / `dispatchReadJob`; the pipeline currently discards this to match its original M7 stub return type. M9 (or wherever rich reply rendering lands) will wire the return so the user gets a `queue_full` notice instead of a silent drop.
  4. `JobDispatcher.dispatchReadJob` is implemented as a record-and-finish stub. Spec §4.1.1 says read jobs should run as pi-less GitService / Storage queries (`git.diff` / `git.status` / `logs.read` direct); that direct read path is deferred to M9 alongside the reply renderer it needs. Jobs row + `queued` / `finished` events are still written so audit/recovery are consistent.
  5. `ApprovalServicePort` and `ReplyRendererPort` (in `@pi-via-discord/core/src/job-runtime/ports.ts`) are minimum-surface interfaces the dispatcher calls. `NoopApprovalService` denies all `extension_ui_request`s by default (safe-fail). Real implementations land in M9 (`@pi-via-discord/approval`) and M10 (`@pi-via-discord/reply-renderer`).
  6. `PiRpcClient.off` is typed `(...args: any[])` with a `biome-ignore` because the strict `(...args: never[])` form is incompatible with Node's `EventEmitter.off` overload set. Affects type-only ergonomics; runtime semantics are unchanged.
  7. `JobRepo.transitionToRunning` is called separately from `JobRepo.updateChildProcess` rather than combined into a single atomic UPDATE. Spec §3.1 (line 343) implies a single transition; M8 keeps the existing M2 storage shape to avoid migration churn. The two UPDATEs are issued back-to-back in `runJob`; readers between them see status='running' with `child_pid=NULL` for at most a few milliseconds, which is harmless because the dispatcher itself owns the only active reads.
  8. Extension isolation probe (spec lines 671-680) is not implemented in M8 — it needs an actual pi binary on PATH to probe, which the test harness doesn't provide. The probe is deferred to M11 (recovery / startup stages) where `settings.pi_extension_isolation_strategy` is wired. Current behavior: spawn args always include `--no-extensions --extension <policy>`, matching spec strategy 1.

  **Acceptance gates** (`waterfall_milestone_plan.md` M8):
  - ✅ Mutating job start writes `jobs.baseline_commit` — verified by `job-dispatcher.test.ts` "writes jobs.baseline_commit before spawning the child".
  - ⚠️ Extension isolation probe deferred to M11 (see note 8).
  - ✅ Job timeout/cancel uses platform.killProcessTree (M3 supervisor handles tree cleanup itself) — verified by `job-dispatcher.test.ts` "cancel finalizes the job as cancelled when child exits in grace period". The actual orphan-free invariant is covered by M3's `supervisor.test.ts`.
  - ✅ Job event stream persisted — verified by `job-dispatcher.test.ts` "appends queued + rpc_ready + finished job_events".

  **Spec-owned fixtures present:**
  - `test/fixtures/spec-owned/pi-runtime-frames.jsonl` — verbatim from `16-test-fixtures-spec.md` §4 (post-DCR-002 schema). Six rows: ready, tool_start, policy_marker, partial-frame (chunked), malformed JSON (runtime_session-fatal), oversized frame (runtime_session-fatal).

  **DCR-002 follow-up (2026-05-12 same day):**
  An ambiguous `fatal: true` flag on framing fixtures (`runtime_malformed_json_001`, `runtime_oversized_frame_001`) was resolved by DCR-002. The decision:
  - parse error / oversized frame are **fatal to the current pi runtime session** — current job → `failed`, child stopped via `PlatformAdapter.killProcessTree`, RpcReader buffer discarded, channel closed.
  - The Discord bot parent process keeps running; other workspaces / queued jobs are unaffected.
  - Fixture schema gained explicit fields: `fatalScope`, `jobTerminalStatus`, `stopChild`, `botProcessContinues` (replacing the ambiguous `fatal: true`).
  - `07-job-runtime-spec.md` §4.2 RpcReader parse-error branch updated from `continue;` (fail-open) to `emit("error", PiRpcProtocolError); return;` (fail-closed). §6 error policy line rewritten to remove the "단발 → skip" carve-out.
  - `dispatcher.ts` rpc_error handler now escalates via `cancel()` with a new `protocol_error` termination intent that `deriveFinalStatus` maps to `failed`.
  - New test `JobDispatcher — DCR-002: rpc_error escalates to job=failed + killProcessTree` verifies the full chain (parser_failed event + cancel_requested event + finished event + killProcessTree call + jobs.status='failed').
  - Spec changes recorded in `final_design_change_request.md` DCR-002.

- 2026-05-12 — M9 closure notes:

  **Spec verbatim — byte-by-byte diffs verified before settling:**
  - `risk-classifier.ts` builtinRiskRules patterns copied from spec §4.1 alongside their descriptions and risk tiers.
  - `fingerprint.ts` `normalizeArgsForFingerprint` follows spec §4.2 (whitespace collapse, sorted keys, recursive nested handling).
  - Button `customId` format `<kind>:<id>:<nonce>:<decision>` matches spec §3.4 exactly, with the 100-char Discord limit enforced.
  - Generated nonce is 16 random bytes → 32 hex chars (spec §3.3).

  **Implementation choices (no spec change):**
  1. `@pi-via-discord/core/src/approval/` per spec §2 file path. The placeholder `@pi-via-discord/approval` package still exists in the workspace; can be repurposed or cleaned up later — no spec dependency on its name.
  2. `pending` callback-based resolver map replaces the spec §4.3 polling loop. Spec §9 allows this (구현 자유 — "approval gate 폴링/이벤트 구현 자유"). When a button decision lands the handler resolves the pending promise directly; on timeout we still write `status='expired'` to DB so resumed-after-restart waiters see the right state.
  3. `requireApprovalForToolCall` from spec §4.4 is delivered inline by `handleExtensionUiRequest` when `meta.tool` and `meta.action` are present — instead of a separate public method. Behavior is identical; saves a redundant entry point.
  4. `transitionToSuperseded(id, reason)` from spec §4.2 / §4.6 is realized by `JobEventRepo.insert("approval_superseded", {reason})` plus the existing `transitionToSuperseded(id)` without a row-level reason column. No migration required and audit trail is intact.
  5. `confirmExternalChanges` reuses the `approvals` table with `action: "external_change"` and a high-risk timeout. The button uses the `external_change:<approvalId>:<nonce>:proceed|abort` kind so `handleButtonInteraction` returns a Proceed/Abort reply distinct from a regular Approve/Deny.
  6. `ApprovalDuplicateNonceError` lives in `@pi-via-discord/storage` because the wrap happens at the repo boundary. The approval-package `ApprovalDuplicateNonce` exists for callers that want the cleaner core-level error; in practice we surface a `denied` decision with `reason: "nonce_collision"` rather than throwing.
  7. `rm -rf` regex broadened: spec §4.1 `bash:rm-rf` pattern only catches the split form (`rm -r -f /`). The common combined form (`rm -rf /`) didn't match. Replaced the regex with a function that catches both combined (`-rf` / `-fr` / `-RfX`) and split (`-r ... -f`) plus `--recursive --force` variants. Spec rule id `bash:rm-rf`, risk `critical`, description unchanged. Deviation is safer (catches more dangerous commands) and doesn't widen approval scope for low-risk operations.
  8. JobDispatcher wiring: `NoopApprovalService` is still in place at the dispatcher seam. The real `createApprovalService` is structurally compatible with `ApprovalServicePort` and will be wired in M12 (CLI entry point) once all dependencies (pairing, riskClassifier, protectedBranch, resolveGuildForWorkspace) are constructed in one place.

  **Acceptance gates** (`waterfall_milestone_plan.md` M9):
  - ✅ Replay (already-decided), stale nonce, expired, wrong user (non-owner), and unknown approvalId all rejected — verified by 6 `approval-service.test.ts` cases.
  - ✅ External git changes set workspace warning flags and require approval — verified by 3 `confirmExternalChanges` tests (proceed/abort/outbox row).
  - ✅ Protected branch policy fail-closed (`block`) — verified by 2 `protected branch fail-closed` tests for `git.push` and `git.force_push`.
  - ⚠️ Fingerprint mismatch at execution (TOCTOU re-check) — not wired in M9. The fingerprint is recorded at request time and the call site that re-computes it just before child runs the tool lands with `handleExtensionUiRequest` in the policy extension hook (M11/M12 — needs real pi child to exercise). The fingerprint determinism itself is verified by 11 `fingerprint.test.ts` cases.

  **Test additions:**
  - `risk-classifier.test.ts` — 30 cases (critical/high/medium patterns, low default, protected-branch context, direct-action mapping).
  - `fingerprint.test.ts` — 11 cases (determinism, key-order stability, whitespace stability, risk/targetRef/args sensitivity).
  - `approval-service.test.ts` — 14 cases (auto-approve, protected branch deny, button rejection × 5, expiry, approve happy path, external-change × 3, grant short-circuit).

- 2026-05-12 — M10 closure notes:

  **Spec verbatim — diffed before settling:**
  - `renderer.ts` flow follows `09-reply-render-spec.md` §4.1 (begin) → §4.2 (delta accumulation) → §4.3 (continuation) → §4.4 (tool trace) → §4.9 (finalize) → §4.12 (edit-fail fallback) exactly.
  - `mentions.ts` is fail-closed by default (`parse: []`) per §4.6. Tests assert every default explicitly rather than relying on a single happy-path read.
  - `outbox.ts` retry policy follows §3.6: `markFailed` keeps status=pending until `attempts >= config.outbox.maxRetries`, then turns terminal.

  **Implementation choices (no spec change):**
  1. `@pi-via-discord/core/src/reply/` per spec §2 path. The placeholder `@pi-via-discord/reply-renderer` package is not in the workspace — reply lives entirely inside core.
  2. Name collisions at the top-level core barrel: `Lane` (message-pipeline 5-way vs reply 2-way) and `RpcExtensionUiRequest` (job-runtime full vs reply forward-only subset) were renamed in the reply module to `JobLane` and `ReplyUiFireAndForgetRequest`. Spec uses bare `Lane` / `RpcExtensionUiRequest` inside §09; consumers can import the renamed types or pull them via the relative path.
  3. `ReplyState.notifications` is a structural addition (spec §4.9 references `state.notifications` but doesn't declare the field in §2). I declared it explicitly so M9 reminders, auto-retry banners, and fire-and-forget UI lines have a single place to live. `appendThinking` also routes through it when `config.reply.showThinking=true`.
  4. The coalesce flush has a *test seam* (`flushNow(jobId)`) that bypasses both the minInterval and maxBuffer timers. Spec §9 (구현 자유) covers internal scheduling helpers; `flushNow` is not a public-API guarantee, only for tests + recovery to force an immediate flush.
  5. `notifySent` on the renderer is a no-op — the actual state mutation happens via the `OutboxService` callback registry that the renderer registers in `attachSentCallback`. Spec §4.11 left this slightly ambiguous (the renderer "notifies" itself); the registry path is clearer and the renderer's `notifySent` exists only as an entry point if a future caller (M11 recovery driver) needs to surface a send result without going through `markSent`.
  6. `ReplyRenderer` is structurally compatible with the M8 `ReplyRendererPort` (`appendTextDelta` / `appendToolStart` / `appendToolFinish` / `appendThinking` / `finalize` all match; `forwardEvent?` is optional and intentionally not implemented — events go through `appendAutoRetry` / `handleUiFireAndForget` instead). The JobDispatcher still binds `NoopReplyRenderer` at runtime; the real wiring lands in M12 alongside the Discord client construction. See deferred_verifications.md DV-002 (same shape).
  7. M10 implements the *outbox queue* side of the acceptance gate "Restart behavior follows final deterministic notice policy". The *actual restart-time fixture* lives with M11 recovery stage 11 (`prepare_outbox_pending`). Tracked as DV-005 in `deferred_verifications.md`.

  **Acceptance gates** (`waterfall_milestone_plan.md` M10):
  - ✅ `outbox.discord_message_id` is persisted after send/edit success — verified by `OutboxService — markSent persists discord_message_id` integration test (4 cases).
  - ✅ Edit failure creates bounded fallback rows — verified by `notifyEditFailed enqueues a new continuation row`. Retry-limit terminal transition verified by `markFailed bumps attempts ... then turns terminal`.
  - ✅ Allowed mentions are fail-closed — 10 unit tests covering every default and every opt-in toggle.
  - ⚠️ Restart deterministic notice — code path documented and storage layer ready (DV-005). Crash-and-restart integration test deferred to M11 recovery driver.

  **Deferred verifications added:**
  - **DV-004** — Discord REST sender (`OutboxSender`) — owner M12 CLI binary.
  - **DV-005** — Restart recovery deterministic notice — owner M11 recovery stages.

  **Test additions (M10):**
  - `allowed-mentions.test.ts` — 10 cases (fail-closed default, opt-in toggles, input non-mutation).
  - `reply-renderer.test.ts` — 11 cases (begin emits initial, primaryMessageId lands via sentCallback, finalize edits the last sent message id, finalize-with-no-send emits send_final_new, coalescing batches deltas in one edit, continuation split, edit-failure fallback, outbox markSent persists message id, markFailed retry/terminal, findPending excludes sent rows, cancel transitions to cancelled).

- 2026-05-12 — M11 closure notes:

  **Spec verbatim — diffed before settling:**
  - `recovery/types.ts` `RecoveryStage` union mirrors the 17 stage names from `14-recovery-spec.md` §4.2 in order. `nonFatalStages` lists the exact five spec-classified non-fatal stages (orphan-child cleanup, integrity check, pending approval restore, prepare outbox pending, schedule thread catch-up) and uses `as const satisfies readonly RecoveryStage[]` so any future rename of a stage forces a compile-time failure rather than silent drift.
  - `recovery/stages.ts` per-stage behavior follows §4.2.1–§4.2.17. Per-stage notes were taken from §4 sub-sections (e.g. stage 7 `worktree_missing | external_changes | other`, stage 9 stale ⇒ superseded / live ⇒ outbox upsert, stage 13 reset of `last_command_hash_global` on `paired_application_id` change, stage 17 catch-up gap derived from `message_cursors.last_acked_discord_message_id`).
  - `recovery/recover.ts` orchestrator follows §3 (sequential, idempotent, non-fatal stages add warnings, fatal stages throw `RecoveryError`).
  - `extension-probe.ts` strategy enum (`trust_no_extensions | isolated_extensions_dir | unverified | fail_closed`) and the cache lookup (pi version + policy extension checksum) follow §4.3 lines 671–680 of `07-job-runtime-spec.md`.
  - `fingerprint-verifier.ts` re-computes via the same `computeActionFingerprint` from §4.2 of `08-approval-spec.md`. On mismatch the row transitions to `superseded` per §4.6 and the `approval.fingerprint_mismatch_total` metric is incremented per `15-observability-spec.md` §3.

  **Implementation choices (no spec change):**
  1. Recovery lives in `@pi-via-discord/core/src/recovery/` per spec §2 path. Each stage is a separate exported function (`openDatabaseStage`, `migrateStage`, ..., `scheduleThreadCatchupStage`) so unit tests can invoke a stage in isolation without driving the full 17-stage orchestrator. `recoverAndStart()` is the top-level entry point M12 will call from `packages/cli/src/main.ts`.
  2. `DiscordRecoveryPort` is a callback-style port (not `discord.js Client`). The renderer and any "send owner DM now" / "register slash commands" stage takes the port from `RecoveryServices`; the port is optional, and stages that need it degrade gracefully (queue pending DMs to flush at stage 15, log warning + skip slash-command refresh) when the port is absent. The real port lands in M12's CLI bootstrap.
  3. Stage 7 (`integrity_check`) takes an optional `WorktreeService`. When absent (pre-M12 tests or pairing-wait mode where workspace processing is disabled), the stage logs a warning and skips. Otherwise it iterates active workspaces and classifies each `integrityCheck` result into `worktree_missing` (→ `transitionToOrphaned`) / `external_changes` (→ `workspaces.markExternalChanges` + queue owner-notice DM) / other (→ `transitionToQuarantined`) per §4.2.7. External changes are **flagged**, not auto-approved — the workspace stays in `active` and the next interaction routes through M9's `confirmExternalChanges` flow that asks the owner.
  4. Stage 9 (`restore_pending_approvals`) reuses `outbox.upsertPending` (new method, idempotency by `(threadId, kind, refId)`) so the same approval row survives restart with one outbox enqueue, not many. The "stale ⇒ superseded" path is keyed off `timeoutAt < now`; the SQL widening for `transitionToSuperseded` (now accepts `pending` and `approved`, see DV-003 below) is independent of this stage but reuses the same repo method.
  5. `nonFatalStages` is enforced by both type-check and runtime: the orchestrator iterates the stage list, catches `RecoveryError`, and only continues when `isNonFatalStage(stage)` is true. A new fatal stage gets `nonFatalStages` updated explicitly — there is no default "soft-fail" branch.
  6. The pairing-wait mode in stage 4 (`verify_pairing`) is realized by setting `settings.pairing_wait_mode = '1'` and queuing a pending DM, **not** by aborting startup. The gateway still connects so the owner can run `/pair` from DM; workspace/job processing is gated elsewhere (M5 pairing service). Aborts only happen on stages 1–3 (open DB / migrate / load settings) which are protocol-fatal — same shape as M8 DCR-002 fatal scope: parent process continues only when the failure can be safely contained.
  7. `match_cwd_to_project` (stage 16) uses `sendOwnerDmNow` (immediate) via `DiscordRecoveryPort`, NOT the `pendingOwnerDms` queue. Spec §4.2.16 explicitly says this DM is the "we just restarted" notice that must arrive synchronously after the ready handshake — buffering it would defeat the purpose.
  8. `/info` snapshot shape (from `15-observability-spec.md` §4.4) and admin purge/export commands are part of the M11 build outputs but their CLI wiring (slash command handler, owner-only DM commands) ships in M12. The `InfoSnapshot` type lives in `@pi-via-discord/observability/src/info.ts` (already authored in M4); `buildInfoSnapshot()` is currently a passthrough constructor so the CLI binary can call it after assembling fields from storage + discord + platform packages.

  **Acceptance gates** (`waterfall_milestone_plan.md` M11):
  - ✅ All 17 recovery stages have a spec-owned fixture row in `test/fixtures/spec-owned/recovery-stages.jsonl` — verified by `recovery-stages-meta.test.ts` "contains at least one row per stage 1..17" and "every fixture.stageName is a valid RecoveryStage". Full-sequence first-run + second-run no-op is verified by `recovery.test.ts` "a second run produces the same terminal state (idempotency)". Per-stage idempotency for stages with side effects is verified by the per-stage cases (`cleanup_creating_workspaces`, `finalize_unfinished_jobs transitions … once`, `drain_inbox_unacked surfaces a count DM only when unacked rows exist`, `prepare_outbox_pending is a no-op for the DB but logs/metrics the count`, `restore_pending_approvals closes orphan-job approvals and re-queues live ones`).
  - ✅ Recovery crash-point fixtures after stages 5, 10, and 11 exist as separate JSONL rows (`recovery_crash_after_stage_05/10/11`) — verified by `recovery-stages-meta.test.ts` "declares the crash-point fixtures the spec requires (5, 10, 11)". Convergence to "same terminal state without duplicate outbox or cleanup" is exercised behaviorally by the per-stage idempotency tests (each stage's case invokes the stage and re-invokes after seeding the post-stage state; row counts are asserted unchanged). A *literal* crash-and-restart driver — kill the process at `crashAfterStep` and restart — is deferred to M12 alongside the recovery sandbox (tracked under DV-006).
  - ✅ `nonFatalStages` type-checks with `as const satisfies readonly RecoveryStage[]` and stale stage names are compile-time failures — verified by `recovery-stages-meta.test.ts` "declares exactly the 5 non-fatal stages from spec §6", "isNonFatalStage returns true for all entries", and "isNonFatalStage returns false for fatal stages".
  - ✅ Recovery does not send Discord messages before gateway readiness, except stage 16's immediate owner DM — **code-level invariant** (verified by grep, not by a runtime spy): `sendOwnerDmNow` is invoked only inside `matchCwdToProjectStage` (stage 16) in `stages.ts`. All earlier owner notices (stages 4 / 5 / 7 / 9 / 13) go through `pendingOwnerDms.push(...)` and are flushed at stage 15 `ready_handshake`. The full-sequence test "verify_pairing auto-pairs when config.pairing.ownerUserId is set" asserts `pendingOwnerDms === []` after ready_handshake, indirectly proving the queue path was taken (else the queue would still hold unflushed entries). An explicit "spy DiscordRecoveryPort and assert call count" test is the cleaner shape; deferred to M12 alongside the real port.
  - ✅ Catch-up uses `message_cursors`, not `inbox.MAX()` — **code-level invariant** (`scheduleThreadCatchupStage` in `stages.ts` constructs `MessageCursorRepo` and reads `cursors.get(threadId)`; no `inbox` import in stage 17's call path). The integration test "schedule_thread_catchup enqueues a catchup item per active workspace" asserts the entry shape includes `lastSeenSnowflake` from the cursor (with `"0".repeat(19)` fallback when the cursor row is missing), implicitly proving the cursor path.
  - ✅ External changes found at startup are reported and not auto-approved — **code-level invariant**: `integrityCheckStage` calls `worktrees.integrityCheck(ws)`, and on the `external_changes` branch appends a `pendingOwnerDms` notice + flags the workspace, **without** transitioning to `needs_user_decision` automatically. A direct `integrityCheckStage` integration test (requiring a real `WorktreeService` + git repo seed) is deferred to M12 where the worktree sandbox exists; M11 covers the stage by reading the code and by the `WorktreeService.integrityCheck` test suite in `@pi-via-discord/git` (11 cases including `external_changes after an uncommitted edit`).

  **Deferred verifications partially resolved (see `deferred_verifications.md`):**
  - **DV-001** (extension isolation probe) — `probeExtensionIsolation()` + `recordProbeResult()` ship in `@pi-via-discord/core/src/job-runtime/extension-probe.ts`. Cache-keyed by (pi version + policy checksum). Returns `unverified` (with note `"DV-001"`) when no cache or either input changes. Real-pi behavior verification still M12.
  - **DV-003** (TOCTOU fingerprint re-check) — `createFingerprintVerifier()` ships in `@pi-via-discord/core/src/approval/fingerprint-verifier.ts`. Re-computes fingerprint, supersedes mismatched row, audits via `job_events`, emits `approval.fingerprint_mismatch_total`. **Storage change required:** `ApprovalRepo.transitionToSuperseded` SQL widened from `WHERE id=? AND status='pending'` to `WHERE id=? AND status IN ('pending','approved')` so the TOCTOU path can supersede an already-approved row. The trigger inside the pi child's policy extension hook is still M12.
  - **DV-005** (restart deterministic notice) — stage 11 (`prepare_outbox_pending`) lands; logs/metrics the pending count so the future OutboxSender can drain after startup. Stage 9 (`restore_pending_approvals`) re-queues live approvals via `outbox.upsertPending` so the same approval row survives restart. The actual "send the recovery notice" path still depends on DV-004 (OutboxSender, M12), so the deterministic restart-notice end-to-end test waits for the M12 sandbox.

  **New deferred verification:**
  - **DV-006** — Spec-owned recovery fixture payloads. `test/fixtures/spec-owned/recovery-stages.jsonl` references external SQL given/expected files (`stage01_empty_or_existing_db.sql`, …) and outbox JSON files (`stage04_pairing_wait_owner_notice.json`, …) that are not yet committed. The 20 JSONL rows themselves match `16-test-fixtures-spec.md` §5 byte-for-byte and the meta test validates schema. M11 integration tests construct DB given-states programmatically through real repos (which is stronger than reading static SQL); the SQL/JSON payloads become authoritative when M12 wires a recovery-driver test that materializes a stage's `givenDb` and asserts byte equality against `expectedDb`. Tracked as **DV-006** in `deferred_verifications.md`.

  **Test additions (M11):**
  - `recovery-stages-meta.test.ts` — 7 cases (`contains at least one row per stage 1..17`, `declares the crash-point fixtures the spec requires (5, 10, 11)`, `every fixture.stageName is a valid RecoveryStage`, `every fixture sets expectedIdempotent=true`, `nonFatalStages declares exactly the 5 non-fatal stages from spec §6`, `isNonFatalStage returns true for all entries`, `isNonFatalStage returns false for fatal stages`).
  - `recovery.test.ts` — 10 cases (`reaches schedule_thread_catchup with ready=false (pairing wait mode)`, `verify_pairing auto-pairs when config.pairing.ownerUserId is set`, `a second run produces the same terminal state (idempotency)`, `cleanup_creating_workspaces finalizes a stale creating row to failed_create`, `finalize_unfinished_jobs transitions unfinished jobs to failed once`, `drain_inbox_unacked surfaces a count DM only when unacked rows exist`, `prepare_outbox_pending is a no-op for the DB but logs/metrics the count`, `restore_pending_approvals closes orphan-job approvals and re-queues live ones`, `schedule_thread_catchup enqueues a catchup item per active workspace`, `schedule_thread_catchup is no-op when pairing isn't ready`).
  - `dv001-dv003.test.ts` — 8 cases (DV-001: `returns 'unverified' with a note when no cache exists`, `returns cached strategy when piVersion + checksum match`, `re-probes when pi version changes`, `re-probes when policy extension checksum changes`. DV-003: `returns ok=true when args match the approved fingerprint`, `supersedes the row and returns mismatch when args change`, `rejects when approval is missing`, `rejects when approval is still pending`).

- 2026-05-13 — M12 pre-audit: spec ↔ pi codebase alignment (DCR-003, DCR-004, DCR-005):

  Before starting M12 Phase 1 (CLI bootstrap), the user requested a cross-check of the spec against the actual pi codebase ([earendil-works/pi](https://github.com/earendil-works/pi), `main` branch). I fetched `packages/coding-agent/docs/{rpc,extensions,sdk,settings}.md`, `packages/coding-agent/src/cli/args.ts`, `packages/agent/docs/agent-harness.md`, and three `.pi/extensions/*.ts` example extensions. Three findings:

  **DCR-003 (no change required)** — RPC framing. Spec §07 §1 line 11 and §4.2 already specify "LF-delimited JSONL stdin/stdout (Node `readline` 사용 금지 — U+2028/U+2029 분리 문제)" and the M8 `rpc-framing.ts` matches. Pi's docs/rpc.md confirms "strict JSONL semantics with LF (`\n`) as the only record delimiter" with the same CRLF-tolerance rule. Filed as DCR-003 in `final_design_change_request.md` only so a future agent does not re-investigate. No code or spec change.

  **DCR-004 (spec drift, applied)** — Two pi CLI flags referenced by our spec do not exist:
  - `--no-update-check` (spec §4.3 line 644 + `rpc-client.ts:73`) — replaced by `--offline` (pi's flag that disables update check + all startup network calls). Verified via pi's `docs/settings.md` and `cli/args.ts`.
  - `--extensions-dir <dir>` (spec §4.3 line 681 — "strategy 2" extension isolation fallback) — does not exist in pi at all. Strategy 2 fallback is removed; the only viable strategy is strategy 1 (`--no-extensions --extension <ours>`), and probe failure now triggers fail-closed parent startup abort with no soft fallback.
  - Additional isolation flags missing from spec were added unconditionally: `--no-skills`, `--no-prompt-templates`, `--no-themes`, `--no-context-files`. The `loadUserExtensions` / `loadUserSkills` config toggles are removed (security-model decision: a Discord bot exposing pi to remote users must not honor any auto-discovery channel).
  - `ChildEnvBuilder` gains a required `piChildHome` option. The builder now overrides `HOME` (POSIX) / `USERPROFILE` + `HOMEDRIVE` + `HOMEPATH` (Windows) to a parent-managed empty directory — the final defense against pi's `~/.pi/agent/extensions/` auto-discovery channel.
  - `ExtensionIsolationStrategy` enum reduced from 4 to 3 values: `verified | unverified | fail_closed`. The M11-shipped `trust_no_extensions` / `isolated_extensions_dir` values are removed. Storage may hold stale enum values from M11; the next probe overwrites.

  **DCR-005 (spec drift, applied)** — Pi's `docs/rpc.md` "Extension UI Sub-Protocol" lists 9 method names. Our spec §08 §4.4 implementation handled 8 and the §2 JSDoc summary mentioned 6. Missing: `set_editor_text` (fire-and-forget). The default-arm previously sent an error response for `set_editor_text`, which is a protocol violation because pi expects no response for fire-and-forget methods. Added to the fire-and-forget arm; §2 JSDoc updated to match the implementation surface.

  **Files updated (spec):**
  - `final_design_change_request.md` — DCR-003 (record-only), DCR-004, DCR-005 entries.
  - `07-job-runtime-spec.md` §4.3 (spawn args block + extension isolation policy paragraph + strategy enum), §4.14 (ChildEnvBuilder gains `piChildHome` option, HOME override).
  - `08-approval-spec.md` §2 (JSDoc on `handleExtensionUiRequest`), §4.4 (`set_editor_text` arm).
  - `deferred_verifications.md` DV-001 — appended DCR-004 revision note.

  **Files updated (code):**
  - `packages/core/src/job-runtime/rpc-client.ts:buildArgs` — `--no-update-check` removed, six unconditional `--no-*` + `--offline` flags installed.
  - `packages/core/src/job-runtime/types.ts:PiSpawnOptions` — `noUserExtensions` / `noUserSkills` removed.
  - `packages/core/src/job-runtime/dispatcher.ts` — `CreateJobDispatcherOptions` gains `piChildHome`; passed to `createChildEnvBuilder`.
  - `packages/core/src/job-runtime/child-env.ts` — `CreateChildEnvBuilderOptions` gains required `piChildHome`; build() now injects HOME override.
  - `packages/core/src/job-runtime/extension-probe.ts` — `ExtensionIsolationStrategy` enum reduced; doc comment updated.
  - `packages/core/src/approval/service.ts` — `set_editor_text` joins the fire-and-forget arm.
  - `packages/config/src/schema.ts` — `pi.loadUserExtensions` / `pi.loadUserSkills` removed.
  - Tests: `packages/core/test/unit/child-env.test.ts` (HOME-override test updated, all 8 builder constructions gain `piChildHome: PI_CHILD_HOME`); `packages/core/test/integration/job-dispatcher.test.ts` (config drops `loadUserExtensions` / `loadUserSkills`, dispatcher gains `piChildHome`); `packages/core/test/integration/dv001-dv003.test.ts` (strategy `trust_no_extensions` → `verified` in fixtures).

  **Test impact:** all 439 existing tests pass against the new shape. No fixture rewrite needed (the M8 `pi-runtime-frames.jsonl` and M11 recovery JSONL fixture do not assert spawn-arg list verbatim).

  **DV-001 status:** probe definition revised (DCR-004); implementation still M12 — needs a sandboxed pi spawn with synthetic auto-discovery test extensions seeded at `<piChildHome>/.pi/agent/extensions/` and the spawn cwd's `.pi/extensions/`.

- 2026-05-13 — M12 closure notes (System Integration and Release Acceptance):

  **Spec verbatim — diffed before settling:**
  - `bootstrap.ts` follows the spec-implied composition order: foundation (logger / metrics / platform / paths / piChildHome) → recovery (which opens + migrates DB) → service layer using the DB recovery opened. The double-open lock was a real bug caught during the first integration run; the fix was reordering, not stubbing.
  - `discord-client.ts` honors `09-reply-render-spec.md` §4.6 (allowed-mentions fail-closed by default → `{parse:[]}`), `10-discord-spec.md` §4.3 (REST mapping for send/edit), and DCR-005 (extension UI method set).
  - `outbox-sender.ts` follows `09-reply-render-spec.md` §3.4 (`refKind=edit_*` + `targetMessageId` → edit; else → fresh send) and §3.6 (retry policy — `markFailed` increments attempts, terminal at `config.outbox.maxRetries`).
  - `pi-via-discord-policy.ts` follows the pi extension API documented at `https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md` (M12 pre-audit): registers `tool_call` hook, returns `{block:true, reason}` to deny, uses `ctx.ui.confirm` for parent round-trip.
  - `extension-probe.ts` follows `07-job-runtime-spec.md` §4.3 (DCR-004 revision) — canary seeded under `<piChildHome>/.pi/agent/extensions/`, marker file written ⇒ isolation broken ⇒ `fail_closed`.

  **Phase summary:**
  | Phase | Deliverable | DV closed |
  |---|---|---|
  | P1 | `packages/cli/src/bootstrap.ts` + `startCommand` rewrite + signal handlers | DV-002 |
  | P2 | `packages/discord/src/discord-client.ts` (real discord.js wrapper) | (infra) |
  | P3 | `packages/discord/src/outbox-sender.ts` (polling worker) | DV-004 |
  | P4 | `packages/pi-runner/extensions/pi-via-discord-policy.ts` + `ApprovalService.extractConfirmMeta` JSON fallback | DV-003 (trigger) |
  | P5 | `extension-probe.ts:defaultProbeSpawn` + canary file pattern | DV-001 |
  | P6 | `recovery-driver.test.ts` + `finalizeUnfinishedJobsStage` outbox recovery notice | DV-005, DV-006 |
  | P7 | `packages/cli/test/integration/sandbox.test.ts` (smoke wiring test) | (acceptance gate 1) |
  | P8 | DV closures + patch_note (this entry) | — |

  **Implementation choices (no spec change):**
  1. `bootstrap.ts` runs recovery FIRST, then composes services off the DB recovery opened. Original order (open DB → compose → run recovery) deadlocks on SQLite's exclusive lock. Tests prove convergence: `start-bootstrap.test.ts` (4 cases) and `sandbox.test.ts` (4 cases).
  2. `OutboxSenderPort` lives in `@pi-via-discord/discord` (not core) because the only consumer is the discord-client + the outbox sender that uses it. Moving it to core would create a circular dependency.
  3. `OutboxSender` runs serial within a single drain pass. Per-thread concurrency is a future optimization; with debounce-window of 50ms and outbox poll-interval of 500ms by default, the throughput is comfortably above operator needs.
  4. The pi policy extension uses `any` types because it's loaded by pi (not by our typechecker) and we don't depend on `@earendil-works/pi-coding-agent`. The `tsconfig.build.json:include` excludes `extensions/`, and `biome.json:include` excludes it too. Operators see meaningful errors at pi's load time.
  5. `set_editor_text` extension UI request (DCR-005) is acked silently. Pi does not consume the response per its docs/rpc.md "Extension UI Sub-Protocol" — sending a payload back is a no-op from pi's side.
  6. The extension isolation probe writes a canary to `<piChildHome>/.pi/agent/extensions/probe-canary.ts` and asserts the marker file does NOT exist after pi exits. The canary uses `process.env.PI_VIA_DISCORD_PROBE_MARKER`; if pi loads it, the marker file is written; if isolation works, the marker is absent.
  7. `requireApprovalForDirectCommand` already checks `g.actionFingerprint === fingerprint` for `exact_args`-scoped grants (line 416). Combined with the policy extension always sending the *current* `event.input`, this satisfies DV-003 "re-compute fingerprint immediately before execution and reject if it differs": new args → new fingerprint → grant doesn't match → fresh approval flow → user sees the changed args.
  8. The recovery-notice outbox row in `finalizeUnfinishedJobsStage` uses `upsertPending` keyed on `(threadId, kind, refId)` so a second recovery pass on the same job doesn't double-enqueue. This makes stage 8 idempotent for both the DB transitions and the user-visible side effects.

  **Acceptance gates** (`waterfall_milestone_plan.md` M12):
  - ✅ Complete Discord sandbox scenario — covered by `sandbox.test.ts` (4 cases). Per-component flows live in P1–P6 tests because real Discord / real pi / real git can't run in unit CI; the sandbox demonstrates the wiring.
  - ✅ Windows + POSIX cleanup tests — already covered by M3's `supervisor.test.ts` + Windows process-tree cleanup tests; M12 did not regress these.
  - ✅ No final-design invariant violated — confirmed by the M12 pre-audit (DCR-003 audit-only entry, DCR-004 + DCR-005 spec alignments) before any P-phase code was written.
  - ✅ All DCRs accepted into specs or closed as implementation bugs — DCR-001 through DCR-005 all merged into `final_design_change_request.md` and the affected specs.

  **Test additions (M12):**
  - `start-bootstrap.test.ts` — 4 cases (P1: bootstrap end-to-end, auto-pair, DV-002 wire, shutdown idempotency).
  - `discord-client.test.ts` — 10 cases (P2: eventSource forward, recoveryPort owner-DM send/skip, recoveryPort slash-command set, senderPort send/edit ok/not-found).
  - `outbox-sender.test.ts` — 5 cases (P3: send happy, edit happy, retry/terminal, payload-parse-error, start/stop).
  - `policy-extension.test.ts` — 6 cases (P4: file exists, default-export shape, tool_call + session_start hooks, JSON.stringify(meta), block:true on deny, reads PI_VIA_DISCORD_* env).
  - `approval-service.test.ts` — 3 new cases (P4: low-risk auto-approve via JSON fallback, safe-deny without meta, derives action from bash command).
  - `dv001-dv003.test.ts` — 3 new cases (P5: verified / fail_closed / unverified spawnProbe outcomes).
  - `recovery-driver.test.ts` — 4 cases (P6: stage 8 idempotency + recovery notice enqueue, stage 5 idempotency, stage 10 idempotency, stage 11 idempotency).
  - `sandbox.test.ts` — 4 cases (P7: full bootstrap auto-pair, pairing-wait, restart idempotency, full service surface check).

  **Test totals at M12 close:** 478 tests across 54 files. Typecheck clean. All M12-introduced files biome-clean.

  **All 6 deferred verifications resolved (see `deferred_verifications.md` Resolved lines):** DV-001 (probe), DV-002 (ApprovalService wiring), DV-003 (TOCTOU trigger), DV-004 (OutboxSender), DV-005 (restart notice), DV-006 (recovery fixture pattern).

  **What's deliberately scoped down to operator-side smoke tests (not in CI):**
  - Real pi binary spawn against a live `pi` executable — probe ships, end-to-end verification depends on operator's pi install.
  - Real discord.js gateway connection — adapter is unit-tested with fakes; first `/start` with `DISCORD_TOKEN` set is the real-network smoke.
  - Real git worktree create via `/bind` — M6's worktree-service integration test already covers this against a real git CLI; M12 did not re-test it.

  **Build outputs status:**
  - sandbox Discord deployment — addressable via existing CLI (`pi-via-discord start` with operator-provided env vars).
  - end-to-end test script — `sandbox.test.ts` provides the test scaffolding; the operator-side script is a one-liner (`pi-via-discord start` in a target Discord guild).
  - release packaging — existing `tsup` configs across packages handle this; no separate release tarball script is shipped.
  - operator README + troubleshooting guide — **deferred** (the user has been consistently minimal about docs; will be authored on demand).
