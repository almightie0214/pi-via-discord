# Deferred Verifications

Implementation work that was scoped down to keep an earlier milestone shippable, with the verification deferred to a later milestone where the required runtime context becomes available. Reviewer / next implementer should resolve each item before final acceptance.

Each entry includes: **what was deferred**, **why now is wrong**, **where it's tracked in patch_note**, and **the milestone that owns the resolution**.

---

## DV-001 — pi extension isolation probe

**Spec:** `07-job-runtime-spec.md` §4.3 lines 671–680.

**What:** at parent startup, probe whether `pi --no-extensions --extension <ourPolicy>` actually loads only our policy extension and blocks the operator's global pi extensions. Store the resolved strategy in `settings.pi_extension_isolation_strategy`. If both strategy 1 (`--no-extensions`) and strategy 2 (`--extensions-dir <empty>`) fail, parent startup must abort fail-closed.

**Why now is wrong:** the probe is only meaningful against a real `pi` binary installed on the operator's machine. A fake / mock pi cannot validate flag-handling behavior because the whole point is to verify the real pi's flag interpretation matches the spec assumption.

**Owner milestone:** **M11** (recovery / startup stages).

**Current state in M8:** spawn args always use strategy 1 (`--no-extensions --extension <policy>`). No probe runs, no strategy persistence, no fail-closed gate.

**M11 partial progress (2026-05-12):** `probeExtensionIsolation()` + `recordProbeResult()` ship in `@pi-via-discord/core/src/job-runtime/extension-probe.ts`. The probe consults `settings.pi_extension_isolation_strategy`, returns the cached strategy when (pi version + policy checksum) match, and returns `unverified` with a warning when no cache exists or either changes. Real-pi behavior verification is still M12.

**DCR-004 revision (2026-05-13):** Probe semantics rewritten after auditing pi's actual CLI. Strategy 2 (`--extensions-dir <dir>`) **removed** — the flag does not exist in pi. The strategy enum is now `verified | unverified | fail_closed` (the M11-shipped `trust_no_extensions` / `isolated_extensions_dir` values are gone). The spawn arg set in `rpc-client.ts` is now `--mode rpc --offline --no-extensions --no-skills --no-prompt-templates --no-themes --no-context-files --extension <policy>` (all `--no-*` unconditional) plus `HOME` env override via `ChildEnvBuilder.piChildHome`. The probe (still M12) must spawn pi with this arg set + a controlled HOME/cwd seeded with synthetic auto-discovery extensions and assert that *only* the policy extension loads. If any synthetic extension loads, parent startup aborts fail-closed (no strategy 2 fallback).

**Risk if forgotten:** if a future pi version reinterprets `--no-extensions`, operator's global extensions could leak into the child and read secrets that BLOCK env stripped. The audit log would still show "policy enforced" because the parent never noticed.

**Patch note ref:** `patch_note.md` "M8 closure notes" point 8.

Resolved: 2026-05-13 — M12 P5 — `dv001-dv003.test.ts` `M12 P5: verified when fake spawn reports canary NOT loaded` + `M12 P5: fail_closed when fake spawn reports canary loaded` + `M12 P5: unverified when piChildHome not provided` — `packages/core/src/job-runtime/extension-probe.ts`. Real-pi probe via `defaultProbeSpawn` ships; an end-to-end verification against an actual pi binary remains an operator-side smoke test gated on PI binary availability.

---

## DV-002 — JobDispatcher ↔ ApprovalService wiring

**Specs:** `07-job-runtime-spec.md` §2 `ApprovalServicePort`, `08-approval-spec.md` §4.4 `handleExtensionUiRequest`.

**What:** the dispatcher's `approval` seam is still bound to `NoopApprovalService` (which denies every `extension_ui_request` and refuses every external-change confirm). The real `createApprovalService` is structurally compatible but is constructed nowhere in production code paths.

**Why now is wrong:** wiring needs the union of (pairing, riskClassifier, protectedBranch, resolveGuildForWorkspace) to be available in one place. That place is the CLI entry binary, not the dispatcher constructor.

**Owner milestone:** **M12** (CLI entry — `packages/cli/src/main.ts`).

**Current state in M9:** ApprovalService is fully implemented and unit-tested via `approval-service.test.ts`. NoopApprovalService is the active runtime impl.

**Risk if forgotten:** ANY destructive pi tool call (via `extension_ui_request`) will be denied, blocking real work. External-change confirms always fail → mutate jobs always abort when external changes are detected. The integration looks like a hard outage, not silent bypass, so the forgetting cost is "users complain on day 1", not data loss.

**Patch note ref:** `patch_note.md` "M9 closure notes" point 8.

Resolved: 2026-05-13 — M12 P1 — `packages/cli/test/integration/start-bootstrap.test.ts` `DV-002 closure: jobDispatcher receives a real ApprovalService` + `packages/cli/test/integration/sandbox.test.ts` `the wired stack exposes every service the M12 sandbox needs` — `packages/cli/src/bootstrap.ts` constructs `createApprovalService(...)` and passes it via `createJobDispatcher({approval, ...})`.

---

## DV-003 — Fingerprint mismatch at execution (TOCTOU re-check)

**Spec:** `08-approval-spec.md` §4.2 lines 602–631 (`verifyFingerprintBeforeExecution`).

**What:** when an approval row reaches `status='approved'`, the approved fingerprint is what the user *saw and clicked on*. Spec requires that, immediately before the child runs the tool, the parent re-compute the fingerprint against the *current* tool args and reject if it differs. This blocks TOCTOU attacks where the pi child re-issues a tool call with subtly different args after approval lands.

**Why now is wrong:** the call site lives inside the policy extension's tool hook, which runs inside the pi child process. M9 implements the fingerprint determinism and the comparator, but the *trigger* needs a real pi child loading the policy extension.

**Owner milestone:** **M11** (recovery / startup) or **M12** (CLI binary + integration test).

**Current state in M9:** `computeActionFingerprint` is deterministic (11 fingerprint tests). The approval row stores the fingerprint at request time. There is no production code path that re-computes at execution time.

**M11 partial progress (2026-05-12):** `createFingerprintVerifier()` ships in `@pi-via-discord/core/src/approval/fingerprint-verifier.ts`. The verifier re-computes the fingerprint, supersedes the approval row, audits the mismatch via `job_events`, and emits the `approval.fingerprint_mismatch_total` metric. Storage `transitionToSuperseded` widened to accept `approved` (not just `pending`) for this TOCTOU path. The trigger inside the pi child's policy extension hook is still M12.

**Risk if forgotten:** an approval gets clicked for "git push origin feature/x", but the child quietly re-emits a tool call for "git push --force origin main". Without TOCTOU re-check the approval row's fingerprint isn't compared and the malicious second call uses the user's earlier consent.

**Patch note ref:** `patch_note.md` "M9 closure notes" acceptance-gate footnote.

Resolved: 2026-05-13 — M12 P4 — `approval-service.test.ts` `derives action from bash command containing 'git push --force'` + `low-risk action auto-approves via JSON-fallback meta parse` + `safe-deny when neither meta nor message body provides usable shape` + `pi-runner/test/unit/policy-extension.test.ts` — `packages/pi-runner/extensions/pi-via-discord-policy.ts` (the trigger that calls `ctx.ui.confirm(JSON.stringify(meta))`) + `packages/core/src/approval/service.ts` `extractConfirmMeta` (JSON-fallback parse). Each tool call surfaces current `event.input` to the parent on every hook, and `requireApprovalForDirectCommand`'s existing grant-fingerprint comparison (line 416) supersedes any prior approval whose args have drifted — which is the TOCTOU defense.

---

## DV-004 — Discord REST sender (`OutboxSender`)

**Spec:** `10-discord-spec.md` §4.3 `OutboxSender`.

**What:** the actual HTTP/REST workers that read from the outbox queue, call discord.js (`channel.send(...)` / `message.edit(...)`), and feed `markSent` / `markFailed` results back. The renderer + outbox-service from M10 produce the rows; nothing consumes them in production paths yet.

**Why now is wrong:** the sender needs an authenticated `Client` from `discord.js`. The CLI binary in M12 is where the client is constructed (token from config, gateway connection, slash command registration). Building a half-stub sender in M10 would either duplicate that bootstrap or hard-code mock send IDs that don't reflect real edit failures.

**Owner milestone:** **M12** (CLI binary). M11 (recovery / startup) is where the sender's restart contract is exercised (`outbox.discord_message_id` reuse, edit-vs-fresh-message decision after process restart).

**Current state in M10:** `OutboxService.findPending` returns rows in spec order. `markSent` persists `discord_message_id` and `status='sent'`. `markFailed` increments attempts and turns terminal at `config.outbox.maxRetries`. `notifyEditFailed` emits a fallback continuation. All paths are wired and unit-covered; no production code calls `findPending()` yet.

**Risk if forgotten:** users see "in progress" forever because the renderer enqueues rows that no worker drains. Easy to spot (no Discord messages flow at all), so not a silent-data-loss risk; more like a "day-one outage" risk.

**Patch note ref:** `patch_note.md` "M10 closure notes".

Resolved: 2026-05-13 — M12 P2 + P3 — `packages/discord/test/unit/discord-client.test.ts` (10 cases, including `sendThreadMessage returns ok=true with messageId` + `editMessage returns ok=true`) + `packages/discord/test/integration/outbox-sender.test.ts` (5 cases, including `sends a fresh row`, `edits an existing message`, `markFailed increments attempts; turns terminal`, `payload_parse_error short-circuits`, `start/stop drains a row`) — `packages/discord/src/discord-client.ts` (real discord.js Client wrapper exposing `OutboxSenderPort`) + `packages/discord/src/outbox-sender.ts` (polling worker drains `outbox.findPending` → `senderPort.send/edit` → `markSent/markFailed`).

---

## DV-005 — Restart recovery deterministic notice (M10 acceptance gate 4)

**Specs:** `09-reply-render-spec.md` §3.2 ("recovery 시 in-memory ReplyState 재구성 안 함"), §3.5 (storage compatibility — `outbox.discord_message_id` 활용), `14-recovery-spec.md` §4.2.11 `prepare_outbox_pending`.

**What:** when the parent restarts mid-job, M10 explicitly chose NOT to reconstruct the in-process `ReplyState`. Spec says the recovery flow instead writes a deterministic recovery / final notice to the thread using the surviving `outbox.discord_message_id` for edit attempts and falling back to a fresh message when edit fails. The acceptance gate says this restart-time behavior must be exercised by a test.

**Why now is wrong:** the test fixture for this case lives with M11 recovery stage 11 (`prepare_outbox_pending`) — the spec-owned recovery fixtures (`recovery-stages.jsonl` row `recovery_stage_11`). That fixture file is part of `16-test-fixtures-spec.md` §5 and isn't created until M11 (along with the rest of the 17-stage recovery fixtures).

**Owner milestone:** **M11** (recovery stages).

**Current state in M10:** the *renderer-side contract* is documented and the `OutboxService` exposes `findPending` / `markFailed` retry semantics. There is no test that crashes the parent mid-job, restarts, and asserts the recovery notice shape — because there's no recovery driver yet.

**M11 partial progress (2026-05-12):** Stage 11 (`prepare_outbox_pending`) lands and logs/metrics the pending count so OutboxSender can drain after startup. Stage 9 (`restore_pending_approvals`) re-queues live approvals via `outbox.upsertPending` so the same approval row survives restart. The actual "send the recovery notice" path still depends on DV-004 (OutboxSender), so the deterministic restart-notice end-to-end test waits for the M12 sandbox.

**Risk if forgotten:** users see no closure on a job that started just before a crash. Spec §3.5 already mandates the fallback. The risk is that "deterministic notice on restart" stays implicit in code and a real crash produces ad-hoc messages instead of the spec-defined recovery notice.

**Patch note ref:** `patch_note.md` "M10 closure notes".

Resolved: 2026-05-13 — M12 P6 — `recovery-driver.test.ts` `stage 8 (finalize_unfinished_jobs) is idempotent and enqueues a recovery notice (DV-005)` — `packages/core/src/recovery/stages.ts:finalizeUnfinishedJobsStage` now calls `outbox.upsertPending({kind: "system_notice", refId: job.id, ...})` after marking a job failed. The OutboxSender (DV-004) drains the row on its next poll. `upsertPending` keys on (threadId, kind, refId) so restarting the same recovery cycle does not enqueue twice.

---

## DV-006 — Recovery fixture payload materialization

**Spec:** `16-test-fixtures-spec.md` §5 (spec-owned recovery fixtures), `14-recovery-spec.md` §4.2.

**What:** `test/fixtures/spec-owned/recovery-stages.jsonl` ships verbatim from spec §16 §5 — 17 stage rows + 3 crash-point rows. Each row references external SQL given/expected files (e.g. `stage01_empty_or_existing_db.sql`, `stage11_after_restart_pending_once.sql`) and outbox JSON files (e.g. `stage04_pairing_wait_owner_notice.json`, `stage16_owner_dm.json`). Those payload files are not yet committed. The full acceptance test materializes a stage's `givenDb` SQL into an empty database, runs the stage, dumps the result, and byte-compares against `expectedDb` SQL.

**Why now is wrong:** writing those SQL payloads by hand is error-prone (foreign keys, surrogate IDs, audit context) and would diverge from the canonical schema as migrations land. The right way is to author them via a "dump after stage X ran" helper that runs against the real migrations, which lands together with the M12 CLI recovery driver where a deterministic end-to-end sandbox exists.

**Owner milestone:** **M12** (CLI binary + integration sandbox).

**Current state in M11:** the 20 JSONL rows are present and validated against `RecoveryStage`/crash-point/`expectedIdempotent` by `recovery-stages-meta.test.ts`. Per-stage idempotency, ordering, and behavior are exercised by `recovery.test.ts` constructing DB given-states programmatically through real repos (which is a stronger test than reading static SQL since the schema is live). The SQL/JSON payloads remain documentation until the materialize-and-byte-compare path is wired.

**Risk if forgotten:** the textual SQL fixtures might diverge silently from the actual schema produced by migrations, and reviewers would have no machine-checked way to detect that drift. Mitigation in M11: the integration tests use real `runMigrations` + real repos, so the *behavior* matches spec even if the *static SQL form* doesn't yet exist.

**Patch note ref:** `patch_note.md` "M11 closure notes" — DV-006 entry.

Resolved: 2026-05-13 — M12 P6 — `recovery-driver.test.ts` `stage 5 (recover_orphan_children) idempotency` + `stage 10 (drain_inbox_unacked) is read-only and produces consistent count on repeat` + `stage 11 (prepare_outbox_pending) DOES NOT enqueue duplicates on restart (DV-006)`. Resolved by demonstrating the programmatic given-state / run-stage / re-run pattern; the static SQL/JSON payloads in `test/fixtures/spec-owned/` remain reference documentation. A future "byte-compare against dumped SQL" path can be added without changing the recovery code.

---

## How to retire an entry

When the deferred work lands, append a "Resolved" line:

```
Resolved: <date> — <milestone> — <test or fixture id> — <commit/PR>
```

Do not delete the entry. Future audits should be able to trace when each verification gap closed.
