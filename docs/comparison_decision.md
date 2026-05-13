# Comparison Decision — Which Spec Should Be the Base?

## Decision

Use `original_specs.integrated_patch.zip` as the base, then apply selected correctness fixes from `pi_discord_specs_reviewed.zip` and the final senior-readiness fixes described in `patch_note.md`.

## Why the integrated patch wins as base

The integrated patch is broader and more implementation-oriented. It already contains:

- source-of-truth and conflict-resolution rules,
- standardized job and approval status names,
- explicit approval nonce/fingerprint handling,
- command registration split for global `/pair` and guild-scoped project commands,
- GitService / WorktreeService interface separation,
- more complete redaction stream handling,
- clearer ADR updates.

That makes it the better baseline for a developer who will build directly from the documents.

## Where the conservative reviewed version was safer

The conservative reviewed version preserved or added several safeguards that the integrated patch simplified away:

- explicit pairing hash key naming,
- no dispatch while workspace is still `creating`,
- persistent workspace integrity fields,
- DB-row-based reprocessing instead of assuming Discord event replay.

Those safeguards were absorbed into the final version because they prevent real implementation bugs.

## Final architecture posture

The final version is deliberately more conservative around durability:

- Persist lifecycle baseline at the workspace level.
- Persist job baseline at the job level.
- Persist Discord message cursor independently from inbox.
- Persist sent outbox Discord message id.
- Treat `external_changes` as a warning cache, not as sole truth.

This slightly increases schema size, but it removes ambiguity during restart, catch-up, and external-edit recovery.

## Rejected alternatives

### Use only `pi_discord_specs_reviewed.zip`

Rejected because it is a narrower consistency pass and does not contain the integrated patch’s broader implementation guidance.

### Use `original_specs.integrated_patch.zip` unchanged

Rejected because it leaves several edge cases under-specified or too optimistic:

- restart before first job loses workspace baseline,
- inbox-derived catch-up cursor can stall/re-fetch ignored messages,
- creating workspaces can receive messages before worktree readiness,
- WorktreeCreateRequest call sites did not fully match the interface,
- hook install call sites omitted required `workspaceId`.

## Practical instruction for implementation

A developer should treat this final zip as the implementation source of truth. The earlier two zips are now historical inputs only.
