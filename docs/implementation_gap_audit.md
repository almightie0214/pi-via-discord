# implementation_gap_audit.md

# Implementation Gap Audit

## Purpose

This pass reviews the final waterfall specification for places where a developer, including a weaker implementation agent, would still have to invent behavior rather than implement documented behavior.

The audit rule is:

> Refactoring and internal helper layout may be implementation-free. Runtime behavior, security posture, protocol shape, state transitions, retry/timeout policy, persistence, recovery, and external integration behavior must be explicit.

## Result

The reviewed spec is now treated as GPT-4-implementable baseline. Remaining implementation freedom is restricted to non-behavioral code organization and wording. Behavior-affecting choices now either have fixed values or are listed as design-change-required.

## Gaps found and resolved

### 1. Section 9 wording implied broad autonomous judgment

Previous wording used "autonomous judgment / confirmation required". This was too permissive for waterfall implementation.

Resolution:

- Reframed all Section 9 blocks as `implementation freedom / design-change-required`.
- Implementation freedom is explicitly limited to behavior-preserving refactors, helper placement, and presentation wording.
- Timeout, retry, fallback, DB schema, protocol, state transitions, and security policy are not implementation freedom.

### 2. Pairing implementation details were partly open

Open areas included DM code alphabet, rate-limit persistence, and CLI output format.

Resolution:

- DM code alphabet is fixed to `ABCDEFGHJKMNPQRSTUVWXYZ23456789`.
- DM code length remains 6.
- Mismatch tracking is fixed as in-memory and intentionally resets on process restart.
- Persistent DB rate limiting is excluded from this final design.
- CLI JSON schema remains fixed; only human-readable wording may vary.

### 3. Project binding timeout and retry behavior was underspecified

`detectRepo` timeout previously looked like a graceful fallback choice.

Resolution:

- `repoDetectionTimeoutMs=7000` is fixed.
- Timeout returns `TransientError(code="repo_detection_timeout")`.
- Bind fails with a user-facing retry message; no silent fallback or automatic retry.
- `detectRepo` caching is explicitly not implemented.

### 4. Workspace/adopt defaults were too configurable

Some defaults such as tag key form, task sort order, temporary slug, and adopt timeout were described as configurable or recommended.

Resolution:

- Forum tag mapping key is fixed to tag name.
- Discord tag ids are converted to names in the Discord layer before calling WorkspaceService.
- Task list sort is fixed to `updated_at DESC, id ASC`.
- Temporary slug is fixed to `task-<workspaceIdLast6>`.
- Adopt-confirm timeout remains the specified 24h behavior and is no longer left as arbitrary config freedom.

### 5. Job runtime constants were described as estimates

Frame size, watchdog tick, ready timeout, cancel grace, and stderr level were not all expressed as final behavior.

Resolution:

- `maxFrameBytes=16777216` is fixed.
- `readyTimeoutMs=30000` is fixed.
- `cancelGraceMs=5000` is fixed.
- Stderr log level is fixed to `warn`.
- Queue ordering remains workspace FIFO + global FIFO.

### 6. Approval policy extension had an unresolved fallback path

The policy load marker transport previously said smoke testing could fall back to another API. That left runtime behavior open.

Resolution:

- Startup probe chooses exactly one marker transport: `appendEntry` first, `ctx.ui.notify` second.
- The selected transport is persisted in settings.
- If neither transport verifies within 2 seconds during probe, startup fails closed.
- Runtime jobs do not select per-job fallback transport.
- Bash command-content inspection is part of the policy extension path, not an unimplemented wrapper.

### 7. Discord interaction ack/defer policy was too loose

The previous wording allowed simple commands to skip defer.

Resolution:

- All ChatInput commands defer before handler execution.
- Buttons and modal submits defer ephemerally before handler execution.
- Handlers must use `editReply()` or follow-up helpers, not direct `reply()`.
- Defer failure stops handler execution.

### 8. Platform implementation had remaining choices

Windows supervisor language, macOS start-time API, Windows start-time API, and `retryIO` backoff were still partly open. The previous draft over-corrected this by choosing Rust, which introduced avoidable toolchain risk.

Resolution:

- Windows supervisor implementation language is fixed to Go. Rust/Cargo is explicitly not used.
- Darwin process start time uses `ps -o lstart= -p <pid>` only.
- Windows process start time uses PowerShell `Get-Process` only.
- `retryIO` retryable error codes and delays are fixed.
- Long path registry probing uses `reg query`; failure means disabled.

### 9. Recovery stage 16 DM dispatch was ambiguous

The spec noted two possible solutions for post-ready DM delivery.

Resolution:

- Stage 16 keeps its stage order.
- Stage 16 owner DMs are sent immediately with `sendOwnerDmNow()`.
- `pendingOwnerDms` is not used after `ready_handshake`.
- Stage 5 and Stage 7 recovery loops are sequential.
- Non-fatal recovery stages are enumerated explicitly.

### 10. Observability buffers and metrics had open implementation choices

Ring buffer truncation and metric extension policy were too broad.

Resolution:

- Buffer cap behavior is fixed: append a truncation line and start a new in-memory buffer.
- Pino redact paths are mandatory in addition to stream redaction.
- New metrics may be added, but existing metric removal or renaming requires design change.

## Remaining allowed implementation freedom

The following remain intentionally open because they do not affect product behavior:

- private helper names,
- file splitting inside a package,
- internal data structures where output ordering and semantics are fixed,
- human-readable message wording where template id, variables, and state transition are fixed,
- adding logs or metrics without removing or renaming existing ones.

## Acceptance addition

A milestone is not implementation-complete unless the developer can point to the spec section that defines each behavior-affecting choice made in code. If no section exists, the implementation must stop and create a design-change request rather than invent behavior.


### 11. Independent fixtures for weak-model implementation

Problem:

NL classifier, runtime framing, and recovery tests can become circular if the same implementation agent creates both the behavior and the expected outputs. This is especially risky for Korean/English NL classification and idempotent recovery.

Resolution:

- Added `16-test-fixtures-spec.md` as a spec-owned fixture contract.
- M7 must use canonical NL fixture rows rather than implementation-generated expectations.
- M8 must use canonical runtime frame fixtures for partial frames, malformed JSON, oversized frames, and handshake timeout.
- M11 must run each recovery fixture twice and assert the second run is a no-op.
- Fixture weakening requires a design-change patch.


### 12. Recovery fixture coverage was still too weak for Haiku-level implementation

The previous draft required idempotent recovery fixtures but listed only a minimum subset. That still allowed a weak implementation agent to leave untested stages or invent expected outcomes during M11.

Resolution:

- `16-test-fixtures-spec.md` now requires one fixture row for every recovery stage 1 through 17.
- Crash-point fixtures are required after stages 5, 10, and 11 because those stages have process cleanup, inbox requeue, and outbox retry side effects.
- M11 acceptance now fails if any referenced fixture row/file is missing.
- `nonFatalStages` must use exact `RecoveryStage` names and type-check with `satisfies RecoveryStage[]`.
