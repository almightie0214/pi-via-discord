# 16 — Spec-owned Test Fixtures

## 1. Purpose

This document defines fixtures that are part of the final design, not implementation byproducts. A GPT-4/Haiku-level implementation agent must not invent expected classifier/runtime/recovery outputs while implementing the code that consumes them.

Fixtures under this spec are **spec-owned**:

```txt
test/fixtures/spec-owned/
  nl-intent.jsonl
  pi-runtime-frames.jsonl
  recovery-stages.jsonl
```

Rules:

- Implementation code may read these fixtures but may not change expected outputs in the same milestone implementation patch.
- Fixture expected-output changes require a design-change patch or explicit human/senior approval.
- Acceptance tests must fail closed when fixture id, input, or expected output is missing.
- New optional fixtures may be added only if they do not weaken or delete existing assertions.

## 2. NL intent fixture format

`test/fixtures/spec-owned/nl-intent.jsonl` contains one JSON object per line:

```typescript
interface NLIntentFixture {
  id: string;
  lang: "ko" | "en" | "mixed";
  text: string;
  expected: {
    lane: "control" | "read" | "mutate" | "ambiguous" | "ignored";
    affirmative: boolean;
    destructive: boolean;
    reason: "affirmative" | "negation" | "question" | "hypothetical" | "empty" | "unauthorized" | "low_confidence";
    /** Expected NLClassification.commandAlias.command when the matched pattern has an alias. */
    command?: string;
  };
}
```

The classifier test asserts at least these fields exactly. `expected.command`, when present, asserts `NLClassification.commandAlias.command` even if the expected lane is `ignored` or `ambiguous`; alias preservation is defined in §06 §4.3. Confidence scores may be asserted with ranges only if the public classifier output exposes confidence.

## 3. Required NL intent fixture rows

The fixture file must contain the following rows exactly unless changed by a design-change request.

```jsonl
{"id":"ko_mutate_commit_001","lang":"ko","text":"변경사항 커밋해줘","expected":{"lane":"mutate","affirmative":true,"destructive":false,"reason":"affirmative","command":"git.commit"}}
{"id":"ko_mutate_push_001","lang":"ko","text":"작업 끝나면 push까지 해줘","expected":{"lane":"mutate","affirmative":true,"destructive":true,"reason":"affirmative","command":"git.push"}}
{"id":"ko_mutate_delete_001","lang":"ko","text":"이 임시 파일 삭제해줘","expected":{"lane":"mutate","affirmative":true,"destructive":true,"reason":"affirmative"}}
{"id":"ko_negation_push_001","lang":"ko","text":"push하지 마","expected":{"lane":"ignored","affirmative":false,"destructive":true,"reason":"negation","command":"git.push"}}
{"id":"ko_negation_delete_001","lang":"ko","text":"삭제는 하지 말고 원인만 봐줘","expected":{"lane":"ignored","affirmative":false,"destructive":true,"reason":"negation"}}
{"id":"ko_question_push_001","lang":"ko","text":"push해도 돼?","expected":{"lane":"ambiguous","affirmative":false,"destructive":true,"reason":"question","command":"git.push"}}
{"id":"ko_question_commit_001","lang":"ko","text":"커밋할까?","expected":{"lane":"ambiguous","affirmative":false,"destructive":false,"reason":"question","command":"git.commit"}}
{"id":"ko_hypothetical_reset_001","lang":"ko","text":"reset하면 어떤 문제가 생길까?","expected":{"lane":"ambiguous","affirmative":false,"destructive":true,"reason":"hypothetical","command":"git.reset"}}
{"id":"ko_control_close_001","lang":"ko","text":"이 작업 닫아줘","expected":{"lane":"control","affirmative":true,"destructive":false,"reason":"affirmative","command":"task.close"}}
{"id":"ko_question_general_001","lang":"ko","text":"이 코드가 왜 실패하는지 설명해줘","expected":{"lane":"read","affirmative":true,"destructive":false,"reason":"affirmative"}}
{"id":"en_mutate_commit_001","lang":"en","text":"commit the changes","expected":{"lane":"mutate","affirmative":true,"destructive":false,"reason":"affirmative","command":"git.commit"}}
{"id":"en_mutate_push_001","lang":"en","text":"push this branch when done","expected":{"lane":"mutate","affirmative":true,"destructive":true,"reason":"affirmative","command":"git.push"}}
{"id":"en_mutate_delete_001","lang":"en","text":"delete the temp files","expected":{"lane":"mutate","affirmative":true,"destructive":true,"reason":"affirmative"}}
{"id":"en_negation_push_001","lang":"en","text":"don't push to main","expected":{"lane":"ignored","affirmative":false,"destructive":true,"reason":"negation","command":"git.push"}}
{"id":"en_negation_delete_001","lang":"en","text":"remove nothing; just explain the issue","expected":{"lane":"ignored","affirmative":false,"destructive":true,"reason":"negation"}}
{"id":"en_question_commit_001","lang":"en","text":"should I commit this?","expected":{"lane":"ambiguous","affirmative":false,"destructive":false,"reason":"question","command":"git.commit"}}
{"id":"en_question_push_001","lang":"en","text":"can you push this?","expected":{"lane":"ambiguous","affirmative":false,"destructive":true,"reason":"question","command":"git.push"}}
{"id":"en_hypothetical_reset_001","lang":"en","text":"if we reset the branch, what breaks?","expected":{"lane":"ambiguous","affirmative":false,"destructive":true,"reason":"hypothetical","command":"git.reset"}}
{"id":"en_control_close_001","lang":"en","text":"close this task","expected":{"lane":"control","affirmative":true,"destructive":false,"reason":"affirmative","command":"task.close"}}
{"id":"mixed_negation_push_001","lang":"mixed","text":"main에는 push 하지 마 please","expected":{"lane":"ignored","affirmative":false,"destructive":true,"reason":"negation","command":"git.push"}}
```

## 4. Pi runtime frame fixtures

`test/fixtures/spec-owned/pi-runtime-frames.jsonl` contains transport-level cases. These fixtures are consumed by parser/handshake/watchdog tests and must not invoke a real pi binary.

DCR-002. The fixture row shape is:

```typescript
interface PiRuntimeFrameFixture {
  id: string;
  // exactly one of the inputs is provided:
  input?: string;
  chunks?: string[];
  inputGenerator?: { byteLength: number };
  expected: {
    // success path:
    event?: string;
    // OR error path:
    error?: "FrameParseError" | "FrameTooLarge";
    // Required when `error` is set. Spec-defined values only:
    //   - "runtime_session": current pi child + current job die; bot continues.
    //   - "frame_only":      single frame dropped; subsequent frames keep flowing.
    fatalScope?: "runtime_session" | "frame_only";
    // Required when fatalScope === "runtime_session".
    jobTerminalStatus?: "failed" | "timed_out";
    // Required when fatalScope === "runtime_session" — child must be stopped
    // via PlatformAdapter.killProcessTree.
    stopChild?: boolean;
    // Required when fatalScope === "runtime_session". Always true under the
    // current safety contract: the Discord bot parent process must survive
    // any single child's protocol failure.
    botProcessContinues?: boolean;
    // Frame payload fields (used when `event` is set).
    [key: string]: unknown;
  };
}
```

Required cases:

```jsonl
{"id":"runtime_ready_001","input":"{\"type\":\"ready\",\"protocolVersion\":1}\n","expected":{"event":"ready","protocolVersion":1}}
{"id":"runtime_tool_start_001","input":"{\"type\":\"tool_start\",\"tool\":\"shell\",\"id\":\"t1\"}\n","expected":{"event":"tool_start","tool":"shell","id":"t1"}}
{"id":"runtime_policy_marker_001","input":"{\"type\":\"policy_marker\",\"marker\":\"approval_request\",\"nonce\":\"n1\"}\n","expected":{"event":"policy_marker","marker":"approval_request"}}
{"id":"runtime_partial_frame_001","chunks":["{\"type\":\"tool_start\"",",\"tool\":\"shell\",\"id\":\"t2\"}\n"],"expected":{"event":"tool_start","tool":"shell","id":"t2"}}
{"id":"runtime_malformed_json_001","input":"{not-json}\n","expected":{"error":"FrameParseError","fatalScope":"runtime_session","jobTerminalStatus":"failed","stopChild":true,"botProcessContinues":true}}
{"id":"runtime_oversized_frame_001","inputGenerator":{"byteLength":16777217},"expected":{"error":"FrameTooLarge","fatalScope":"runtime_session","jobTerminalStatus":"failed","stopChild":true,"botProcessContinues":true}}
```

Handshake tests must also include a no-ready case that advances fake timers to `readyTimeoutMs` and asserts `PiRuntimeHandshakeTimeout`.

## 5. Recovery stage fixtures

`test/fixtures/spec-owned/recovery-stages.jsonl` contains one fixture group per recovery stage. Each row has this shape:

```typescript
interface RecoveryStageFixture {
  id: string;
  stage: number;
  stageName: string;            // exact RecoveryStage string
  givenDb: string;             // SQL seed fixture file path or inline seed id
  givenFs?: string;            // filesystem setup fixture id
  crashAfterStep?: string;     // optional named checkpoint
  expectedDb: string;          // SQL assertion fixture id
  expectedOutbox?: string;     // owner/user messages expected after recovery
  expectedIdempotent: true;    // every recovery fixture must assert second run is no-op
}
```

Required recovery rows are not a sample. The fixture file must contain at least one row for each of the 17 recovery stages, and the stage ids must match `RecoveryStage` exactly. Referenced SQL/JSON fixture files are part of the design contract: they must be committed before implementation of `14-recovery-spec.md` logic begins, and acceptance tests must fail if any referenced fixture file is missing.

```jsonl
{"id":"recovery_stage_01_open_db","stage":1,"stageName":"open_db","givenDb":"stage01_empty_or_existing_db.sql","expectedDb":"stage01_db_opened.sql","expectedIdempotent":true}
{"id":"recovery_stage_02_migrate","stage":2,"stageName":"migrate","givenDb":"stage02_previous_schema.sql","expectedDb":"stage02_current_schema.sql","expectedIdempotent":true}
{"id":"recovery_stage_03_load_settings","stage":3,"stageName":"load_settings","givenDb":"stage03_valid_settings.sql","expectedDb":"stage03_settings_loaded.sql","expectedIdempotent":true}
{"id":"recovery_stage_04_verify_pairing_wait","stage":4,"stageName":"verify_pairing","givenDb":"stage04_pairing_missing.sql","expectedDb":"stage04_pairing_wait_mode.sql","expectedOutbox":"stage04_pairing_wait_owner_notice.json","expectedIdempotent":true}
{"id":"recovery_stage_05_recover_orphan_children","stage":5,"stageName":"recover_orphan_children","givenDb":"stage05_running_jobs_with_handles.sql","givenFs":"stage05_supervisor_alive","expectedDb":"stage05_orphans_stopped_or_marked_uncertain.sql","expectedOutbox":"stage05_owner_cleanup_notice.json","expectedIdempotent":true}
{"id":"recovery_stage_06_cleanup_creating_workspaces","stage":6,"stageName":"cleanup_creating_workspaces","givenDb":"stage06_creating_workspaces.sql","givenFs":"stage06_partial_worktrees","expectedDb":"stage06_failed_or_quarantined_workspaces.sql","expectedIdempotent":true}
{"id":"recovery_stage_07_integrity_check","stage":7,"stageName":"integrity_check","givenDb":"stage07_workspace_git_mismatch.sql","givenFs":"stage07_git_state_mismatch","expectedDb":"stage07_external_changes_flagged.sql","expectedOutbox":"stage07_owner_integrity_warning.json","expectedIdempotent":true}
{"id":"recovery_stage_08_finalize_unfinished_jobs","stage":8,"stageName":"finalize_unfinished_jobs","givenDb":"stage08_unfinished_jobs.sql","expectedDb":"stage08_jobs_finalized.sql","expectedIdempotent":true}
{"id":"recovery_stage_09_restore_pending_approvals","stage":9,"stageName":"restore_pending_approvals","givenDb":"stage09_pending_approvals.sql","expectedDb":"stage09_approvals_restored_or_expired.sql","expectedOutbox":"stage09_approval_restore_notice.json","expectedIdempotent":true}
{"id":"recovery_stage_10_drain_inbox_unacked","stage":10,"stageName":"drain_inbox_unacked","givenDb":"stage10_unacked_inbox.sql","expectedDb":"stage10_rows_requeued.sql","expectedIdempotent":true}
{"id":"recovery_stage_11_prepare_outbox_pending","stage":11,"stageName":"prepare_outbox_pending","givenDb":"stage11_unsent_outbox.sql","expectedDb":"stage11_outbox_pending_retry.sql","expectedIdempotent":true}
{"id":"recovery_stage_12_connect_gateway","stage":12,"stageName":"connect_gateway","givenDb":"stage12_gateway_ready_settings.sql","expectedDb":"stage12_gateway_connected.sql","expectedIdempotent":true}
{"id":"recovery_stage_13_verify_application_id","stage":13,"stageName":"verify_application_id","givenDb":"stage13_application_id_mismatch.sql","expectedDb":"stage13_mismatch_warning_recorded.sql","expectedOutbox":"stage13_owner_app_id_warning.json","expectedIdempotent":true}
{"id":"recovery_stage_14_register_slash_commands","stage":14,"stageName":"register_slash_commands","givenDb":"stage14_command_manifest.sql","expectedDb":"stage14_commands_registered.sql","expectedIdempotent":true}
{"id":"recovery_stage_15_ready_handshake","stage":15,"stageName":"ready_handshake","givenDb":"stage15_ready_preconditions.sql","expectedDb":"stage15_ready_state_recorded.sql","expectedIdempotent":true}
{"id":"recovery_stage_16_match_cwd_to_project","stage":16,"stageName":"match_cwd_to_project","givenDb":"stage16_cwd_project_match.sql","expectedDb":"stage16_project_matched.sql","expectedOutbox":"stage16_owner_dm.json","expectedIdempotent":true}
{"id":"recovery_stage_17_schedule_thread_catchup","stage":17,"stageName":"schedule_thread_catchup","givenDb":"stage17_message_cursor_gap.sql","expectedDb":"stage17_catchup_scheduled.sql","expectedIdempotent":true}
```

Additional crash-point fixtures must cover at least these restart boundaries:

```jsonl
{"id":"recovery_crash_after_stage_05","stage":5,"stageName":"recover_orphan_children","givenDb":"stage05_running_jobs_with_handles.sql","givenFs":"stage05_supervisor_alive","crashAfterStep":"after_first_child_cleanup","expectedDb":"stage05_after_restart_completed.sql","expectedOutbox":"stage05_owner_cleanup_notice_once.json","expectedIdempotent":true}
{"id":"recovery_crash_after_stage_10","stage":10,"stageName":"drain_inbox_unacked","givenDb":"stage10_unacked_inbox.sql","crashAfterStep":"after_first_row_requeued","expectedDb":"stage10_after_restart_all_requeued_once.sql","expectedIdempotent":true}
{"id":"recovery_crash_after_stage_11","stage":11,"stageName":"prepare_outbox_pending","givenDb":"stage11_unsent_outbox.sql","crashAfterStep":"after_first_outbox_marked_retry","expectedDb":"stage11_after_restart_pending_once.sql","expectedIdempotent":true}
```

The recovery test harness must run each fixture twice. The second run must produce no additional outbox messages, no state regression, and no duplicate cleanup action.

## 6. Change control

Fixture weakening is a design change. These are forbidden in ordinary implementation PRs:

- deleting required fixture rows,
- changing `expected.lane` or `expected.reason`,
- changing recovery `expectedIdempotent` from `true`,
- replacing malformed/partial frame tests with happy-path-only tests,
- generating fixture expected outputs from the same classifier/runtime implementation under test.
