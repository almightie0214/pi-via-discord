# Implementation Readiness Checklist

This checklist verifies that implementation starts from the final design, not from informal assumptions. It is not a reduced-scope plan and does not introduce a smaller product target.

## 1. Design freeze checks

Before coding begins:

- All engineers have access to the same final spec package.
- `99-decisions.md` contains no unaccepted decisions.
- `final_design_freeze.md` has been reviewed by the tech lead.
- Any required local secrets or Discord application values are documented outside the repo.
- The implementation branch references the final spec package checksum in its planning issue.

Exit criterion: implementation starts only after the final spec package is pinned.

## 2. Cross-document consistency checks

Verify manually or with scripts:

- Every DB column referenced outside `02-storage-spec.md` exists in the schema.
- Every status enum referenced in service specs exists in the corresponding data model.
- Every interface callsite passes the fields required by the interface definition.
- Every Discord command in `10-discord-spec.md` has a handler owner in the relevant spec.
- Every ADR in `99-decisions.md` is reflected in the affected detailed spec.

Exit criterion: no cross-reference mismatch remains.

## 3. Implementation entry checklist

A developer may begin a milestone only when:

- its input specs are read,
- its upstream milestones are accepted,
- spec-owned fixtures from `16-test-fixtures-spec.md` are prepared before implementation,
- acceptance tests are defined before implementation,
- any contradiction is filed through `final_design_change_request.md`.

## 4. Global definition of done

The full implementation is not complete until these pass:

- storage migration tests,
- repository constraint tests,
- project binding integration tests with real git repositories,
- worktree create/reset/close tests,
- managed hook installation/removal tests,
- message pipeline fixture tests in Korean, English, and mixed-language cases from `16-test-fixtures-spec.md`,
- Discord gateway/catch-up fake tests,
- approval nonce/fingerprint replay tests,
- policy extension isolation tests,
- fake pi runtime tests,
- Go supervisor build test on Windows runner,
- Windows supervisor named-pipe protocol test,
- Windows supervisor process-tree cleanup test,
- POSIX process-group cleanup test,
- restart/recovery scenario tests,
- outbox retry/edit/fallback tests,
- log rotation and redaction tests,
- final end-to-end Discord sandbox test.
