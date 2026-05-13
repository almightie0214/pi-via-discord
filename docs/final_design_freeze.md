# Final Design Freeze

This document defines the baseline contract for waterfall implementation.

## 1. Scope statement

The final design covers:

- Discord bot startup and command registration,
- owner/guild/user/project pairing,
- project binding and channel-to-repository mapping,
- workspace/thread lifecycle,
- git worktree lifecycle and hook management,
- message pipeline and catch-up,
- pi child runtime invocation,
- approval/risk/fingerprint system,
- reply rendering and outbox durability,
- redaction,
- platform behavior for Windows/POSIX/WSL,
- restart/recovery behavior,
- observability and logs,
- accepted ADRs.

No reduced-scope runtime target is defined by this package. Milestones are sequencing units only.

## 2. Final-design invariants

- Channel = project.
- Thread = workspace/task.
- Discord snowflakes are strings, stored as zero-padded 19-character TEXT when ordering matters.
- Raw pairing codes are never stored.
- Child jobs run only after workspace creation/adoption is complete.
- Mutating child jobs must pass approval/risk policy.
- Workspace lifecycle baseline and per-job baseline are separate persisted concepts.
- Catch-up cursor is stored in `message_cursors`, not inferred from `inbox`.
- Outbox rows are the only path for Discord side effects.
- Recovery is idempotent and DB-led.
- Windows process cleanup uses the bundled Go-based Job Object supervisor as the normal path. Rust/Cargo is not part of the frozen design.
- Logs are JSONL and redacted before persistent write.

## 3. Accepted external assumptions

These assumptions are allowed because the design defines failure behavior if they are false:

- Discord command registration may fail: startup reports a permanent configuration error.
- Message Content Intent may be unavailable: project natural-language mode is disabled with an explicit error.
- pi extension isolation may not be supported by the installed pi binary: parent startup fails closed.
- Windows supervisor may not start: child jobs cannot start on Windows until the supervisor is available.
- Git hooks may not be writable: workspace creation/adoption fails safely and preserves audit state.

## 4. What requires a design-change request

A design-change request is required for any change to:

- DB schema or status enum semantics,
- approval risk policy or fingerprint normalization,
- redaction boundary,
- workspace cleanup/destructive behavior,
- Discord command UX,
- process cleanup guarantees,
- recovery ordering,
- outbox durability semantics,
- project/channel/workspace mapping model,
- accepted ADRs.

## 5. What does not require a design-change request

No design-change request is required for:

- typo fixes,
- file path typo fixes,
- TypeScript type spelling corrections that preserve semantics,
- adding tests for already specified behavior,
- refactoring private implementation code without changing public behavior.

## 6. Freeze rule

Implementation must not introduce behavior that is not traceable to one of:

- spec `00` through `16`,
- `99-decisions.md`,
- an accepted design-change request,
- a new accepted ADR.
