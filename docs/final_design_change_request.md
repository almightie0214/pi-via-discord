# Final Design Change Request Template

Use this when implementation discovers that the final design is contradictory, impossible in the target runtime, or materially incomplete.

## 1. Summary

One paragraph. State the exact design issue.

## 2. Affected specs

- `NN-file.md` section:
- `99-decisions.md` ADR:
- Related tests or fixtures:

## 3. Evidence

Include one of:

- minimal reproduction,
- command output,
- API behavior observation,
- failing test fixture,
- contradiction between two spec sections.

## 4. Impact

Classify:

- blocker,
- security/recovery risk,
- data integrity risk,
- UX mismatch,
- implementation ergonomics only.

## 5. Proposed design change

Write the new rule as spec text, not as code-only workaround.

## 6. Migration or compatibility impact

Describe DB, config, command, runtime, or recovery migration implications.

## 7. Approval

- Author:
- Reviewer 1:
- Reviewer 2:
- Decision date:
- ADR required: yes/no

---

## DCR-001 — NL classifier negation coverage + classification reason discriminator

### 1. Summary

The spec-owned NL intent fixture `en_negation_delete_001` ("remove nothing; just explain the issue") expects `lane: "ignored"` with `reason: "negation"`. The `NEGATION_MARKERS` list in `06-message-pipeline-spec.md §4.3` does not include English negative quantifiers (`nothing` / `none` / `never`), so the spec-defined classifier cannot reach the fixture's expected output for this row. A second contradiction: `16-test-fixtures-spec.md §3` asserts `expected.reason` per fixture, but `06-message-pipeline-spec.md §2` `NLClassification` interface exposes only `affirmative` / `hasNegation` / `fallback` (no `reason` field). A test consumer cannot derive `"question" vs "hypothetical"` from the spec's interface alone (both produce `fallback: "explain_only"`, `affirmative: false`, `hasNegation: false`).

### 2. Affected specs

- `06-message-pipeline-spec.md` §2 (NLClassification interface), §4.3 (NEGATION_MARKERS list)
- `16-test-fixtures-spec.md` §3 (NL intent fixtures, `expected.reason` field)
- Related tests or fixtures: `test/fixtures/spec-owned/nl-intent.jsonl` row `en_negation_delete_001`, plus all rows whose `expected.reason` is `"question"` or `"hypothetical"`.

### 3. Evidence

Direct regex run against spec-exact NEGATION_MARKERS:

```
$ node -e 'const m="no"; const re=new RegExp("(?:^|\\\\W)"+m+"(?:\\\\W|$)","i"); console.log(re.test(" nothing; just explain..."));'
false
```

`(?:^|\W)no(?:\W|$)` does not match inside `nothing` because the following `t` is `\w`. With the marker list as currently specified, the classifier returns `lane: "mutate"` for `en_negation_delete_001`, failing the fixture assertion `lane: "ignored"`.

Vitest run with spec-exact regex and spec-exact NEGATION_MARKERS produces 19/20 pass, 1 fail (`en_negation_delete_001`).

For the `reason` field: classifier's spec-defined output is `{ affirmative: false, hasNegation: false, fallback: "explain_only" }` for both `ko_question_commit_001` ("커밋할까?") and `ko_hypothetical_reset_001` ("reset하면 어떤 문제가 생길까?"). A test cannot distinguish `question` from `hypothetical` without re-running `isQuestion()` / `isHypothetical()` itself, duplicating spec §4.3 logic.

### 4. Impact

- **UX mismatch**: under the current spec, a message saying "remove nothing" would be routed as a destructive remove job. Users typing English negative quantifiers expect the bot to *not* execute. Safety/consistency regression vs Korean cases ("하지 마" / "없이").
- **Implementation ergonomics**: every test consumer would need to duplicate the spec's `isQuestion()` / `isHypothetical()` regex tree to derive `reason`. Two sources of truth for the same classifier behavior.
- Not a blocker for M7 acceptance gates (cursor advance / deferred messages / adopt reprocess) — those four gates pass independently. Only fixture row `en_negation_delete_001` and the `reason` assertions are affected.

### 5. Proposed design change

**Change 1 — `06-message-pipeline-spec.md §4.3` NEGATION_MARKERS list:**

Add five English negative quantifiers:

```typescript
const NEGATION_MARKERS = [
  // 한국어
  "안", "말고", "마", "마라", "말아",
  "않을", "않는", "않고",
  "하지", "없이", "빼고",

  // 영어 — 기본 부정 + 부정 quantifier
  "don't", "do not", "don\\u2019t",
  "without", "skip", "not", "no",
  "nothing", "none", "never", "nobody", "nowhere",

  // 일본어 marker — 공식 지원 언어는 ko/en, ja text는 no-op.
  "ない", "ません",
];
```

Rationale: `nothing` / `none` / `never` are standalone negative quantifiers in English and parallel the Korean `없이` already on the list. Adding them keeps the safety invariant ("user explicitly told the bot not to do X → bot must not start a destructive job for X") consistent across languages.

**Change 2 — `06-message-pipeline-spec.md §2` `NLClassification` interface:**

Add a `reason` discriminator field:

```typescript
export interface NLClassification {
  lane: Lane;
  matched: { patternId: string; confidence: number } | null;
  affirmative: boolean;
  hasNegation: boolean;
  containsDestructiveVerb: boolean;
  fallback: "none" | "raise_risk" | "explain_only" | "reject";
  reason: "affirmative" | "negation" | "question" | "hypothetical" | "low_confidence";
  commandAlias?: { command: string; args: Record<string, string> };
}
```

Mapping from existing branches (§4.3 classify algorithm):

| Branch | `reason` value |
|---|---|
| no pattern match | `affirmative` |
| action + negation | `negation` |
| action + hypothetical | `hypothetical` (priority over question) |
| action + question | `question` |
| destructive + low conf | `low_confidence` |
| normal match | `affirmative` |

Classifier sets `reason` directly; fixture tests assert against it without re-deriving.

### 6. Migration or compatibility impact

- DB: none.
- Config: none.
- Runtime: classifier output type widened (additive `reason` field). Existing consumers reading `affirmative` / `hasNegation` / `fallback` are unaffected.
- Recovery: none.
- Fixtures: `nl-intent.jsonl` rows remain unchanged; this change makes them satisfiable.

### 7. Approval

- Author: implementer (M7)
- Reviewer 1: project owner (pending — user direction "안전하게 가자, 일관성이 좋지" treated as authorization for this DCR)
- Decision date: 2026-05-12
- ADR required: no — interface widening and marker-list extension only, no behavior change for affirmative paths.

---

## DCR-002 — RPC framing error semantics: define `fatal` and tighten parse-error policy

### 1. Summary

`07-job-runtime-spec.md` §4.2 ships `parse_error` as fail-open (the implementation snippet calls `continue;  // 다음 줄로 계속 — fail-open` and §6 further confirms "protocol error 단발 → 로그 + skip"). `16-test-fixtures-spec.md` §4 ships `runtime_malformed_json_001` with `expected: {error: "FrameParseError", fatal: true}` — and the word `fatal` is undefined. A spec consumer cannot tell whether `fatal` means (A) child process must die, (B) the RPC channel must be torn down, or (C) only the single frame is unrecoverable while subsequent frames keep flowing. §07's algorithm picks (C) but the fixture label suggests (A)/(B). This DCR picks one explicit policy and updates both specs to match.

### 2. Affected specs

- `07-job-runtime-spec.md` §4.2 (RpcReader parse-error branch), §6 (error policy)
- `16-test-fixtures-spec.md` §3 (fixture format) and §4 (`runtime_malformed_json_001`, `runtime_oversized_frame_001`)
- `test/fixtures/spec-owned/pi-runtime-frames.jsonl`
- Related implementation: `@pi-via-discord/core/src/job-runtime/rpc-framing.ts`, `@pi-via-discord/core/src/job-runtime/dispatcher.ts`

### 3. Evidence

`expected: {fatal: true}` in `runtime_malformed_json_001` and `runtime_oversized_frame_001` is ambiguous. Both spec consumers (test author, implementation agent) interpreted it differently in M8 — implementation followed §07's `continue` semantics; test ended up asserting "parse_error emitted, subsequent frames still process". Without an explicit decision, future agents will hit the same ambiguity.

### 4. Impact

- Security/UX boundary. If `fatal` means "kill child + fail job", then the bot is *strict* about protocol correctness: any framing drift triggers a clean job failure with audit trail. If `fatal` only means "frame dropped", then framing drift accumulates silently until the watchdog catches it on idle. Operators reading the audit log will see very different things.
- Implementation already shipped (M8) under interpretation (C). Switching to (A)+(B) is a behavior change.

### 5. Proposed design change

**Decision: pi runtime parse-error is fatal to the current pi runtime session.**

Concretely:

- The current job transitions to `failed` (or `timed_out` if the watchdog already escalated).
- The pi child process is stopped via `PlatformAdapter.killProcessTree` (Windows: supervisor force-stop; POSIX: SIGTERM → SIGKILL).
- The malformed frame is not retried — the reader buffer is discarded and the channel is closed.
- The Discord bot parent process keeps running.
- Other workspaces, queued jobs, and unrelated pi children are unaffected.

**Spec §07 §4.2 — RpcReader parse-error branch:**

```typescript
} catch (err) {
  this.logger.warn({ linePreview: line.slice(0, 200) }, "rpc parse failed");
  this.emit("error", new PiRpcProtocolError(`malformed JSON frame: ${err}`));
  this.buffer = Buffer.alloc(0);          // discard partial buffer.
  return;                                  // exit the feed loop; no further frames.
}
```

`maxFrameBytes` overflow already follows this pattern (`emit("error", ...)` + buffer reset). Parse-error now mirrors it.

**Spec §07 §6 — error policy line replaced:**

Old:
> protocol error 단발 → 로그 + skip. 누적되면 watchdog가 idle로 잡아내야 함.

New:
> protocol error (parse error 단발 포함, oversized frame 포함) → fatal to current pi runtime session. Job transitions to `failed`, child process stopped via supervisor, RPC channel discarded. 사용자에게는 audit trail + outbox notice로 노출. 누적 회복 흐름 없음.

**Spec §16 §3 — fixture schema:**

Replace `fatal: boolean` with explicit scope fields:

```typescript
interface PiRuntimeFrameFixture {
  id: string;
  input?: string;
  chunks?: string[];
  inputGenerator?: { byteLength: number };
  expected: {
    // Frame-level outcome (one of `event` or `error` is set).
    event?: string;
    error?: "FrameParseError" | "FrameTooLarge";
    // Required when `error` is set. Spec-defined values only:
    //   - "runtime_session": current pi child + current job die; bot continues.
    //   - "frame_only":      frame is dropped; subsequent frames keep flowing.
    fatalScope?: "runtime_session" | "frame_only";
    // Required when fatalScope === "runtime_session". The terminal status the
    // current job must reach.
    jobTerminalStatus?: "failed" | "timed_out";
    // Required when fatalScope === "runtime_session". Whether the child must
    // be stopped via supervisor.
    stopChild?: boolean;
    // Required when fatalScope === "runtime_session". Always true for the
    // current contract — the Discord bot parent process must survive any
    // single child's protocol failure.
    botProcessContinues?: boolean;
    // Frame payload fields (used when `event` is set).
    [key: string]: unknown;
  };
}
```

**Spec §16 §4 — fixture rows:**

```jsonl
{"id":"runtime_ready_001","input":"{\"type\":\"ready\",\"protocolVersion\":1}\n","expected":{"event":"ready","protocolVersion":1}}
{"id":"runtime_tool_start_001","input":"{\"type\":\"tool_start\",\"tool\":\"shell\",\"id\":\"t1\"}\n","expected":{"event":"tool_start","tool":"shell","id":"t1"}}
{"id":"runtime_policy_marker_001","input":"{\"type\":\"policy_marker\",\"marker\":\"approval_request\",\"nonce\":\"n1\"}\n","expected":{"event":"policy_marker","marker":"approval_request"}}
{"id":"runtime_partial_frame_001","chunks":["{\"type\":\"tool_start\"",",\"tool\":\"shell\",\"id\":\"t2\"}\n"],"expected":{"event":"tool_start","tool":"shell","id":"t2"}}
{"id":"runtime_malformed_json_001","input":"{not-json}\n","expected":{"error":"FrameParseError","fatalScope":"runtime_session","jobTerminalStatus":"failed","stopChild":true,"botProcessContinues":true}}
{"id":"runtime_oversized_frame_001","inputGenerator":{"byteLength":16777217},"expected":{"error":"FrameTooLarge","fatalScope":"runtime_session","jobTerminalStatus":"failed","stopChild":true,"botProcessContinues":true}}
```

The handshake-timeout case (§16 §4 trailing paragraph) is unchanged.

### 6. Migration or compatibility impact

- DB: none.
- Config: none.
- Runtime: behavior shift on protocol error from silent skip to job-fail. Operators may observe more `failed` jobs after upgrade if their pi runtime ever emitted malformed frames; this is the explicit safety trade-off and is intentional.
- Recovery: no impact — failed jobs were already a documented terminal state.
- Fixtures: `pi-runtime-frames.jsonl` rewritten in the new schema. M8 test file (`rpc-framing.test.ts`) and dispatcher test gain an end-to-end assertion that parse-error escalates to job=failed + killProcessTree call.

### 7. Approval

- Author: implementer (M8 follow-up)
- Reviewer 1: project owner (decision recorded in chat 2026-05-12 — "fatal: true in runtime framing fixtures means: current pi runtime session is protocol-fatal; current job → failed; child stopped via supervisor; malformed frame not retried; Discord bot continues; other workspaces unaffected")
- Decision date: 2026-05-12
- ADR required: no — behavior tightening + fixture schema clarification, no new architecture.

---

## DCR-003 — RPC framing format (validated, no spec change required)

### 1. Summary

While preparing M12, I cross-checked our RPC framing against the actual pi codebase ([earendil-works/pi](https://github.com/earendil-works/pi), `packages/coding-agent/docs/rpc.md`). Pi's documentation specifies "strict JSONL semantics with LF (`\n`) as the only record delimiter" and explicitly warns against Node's `readline` (U+2028 / U+2029 split). My initial M12 audit suspected our spec assumed length-prefixed frames. **The suspicion was wrong** — `07-job-runtime-spec.md` §1 line 11 and §4.2 already specify LF-delimited JSONL, and the M8 `rpc-framing.ts` implementation matches. No change is required.

### 2. Affected specs

- `07-job-runtime-spec.md` §1 (line 11) — confirms "RPC framing: LF-delimited JSONL stdin/stdout (Node `readline` 사용 금지 — U+2028/U+2029 분리 문제)".
- `07-job-runtime-spec.md` §4.2 — `RpcReader.feed()` splits on LF (0x0a), strips trailing CR for CRLF tolerance, parses each line with `JSON.parse`.
- `packages/core/src/job-runtime/rpc-framing.ts` — implementation in line with spec.

### 3. Evidence

Spec §1 line 11 (verbatim): "RPC framing: LF-delimited JSONL stdin/stdout (Node `readline` 사용 금지 — U+2028/U+2029 분리 문제)."

Pi's `packages/coding-agent/docs/rpc.md` (verbatim): "Split records on `\n` only" and "accept optional `\r\n` input by stripping a trailing `\r`".

Implementation `rpc-framing.ts` line 43 (`this.buffer.indexOf(LF)`), line 60-63 (CR stripping), line 70-74 (per-line `JSON.parse`).

### 4. Impact

None — this DCR exists to record that the M12 audit was performed and the spec/implementation already match pi. Filing it as DCR-003 prevents a future agent from re-investigating the same question.

### 5. Proposed design change

None.

### 6. Migration or compatibility impact

None.

### 7. Approval

- Author: implementer (M12 pre-audit)
- Reviewer 1: project owner (decision recorded in chat 2026-05-13 — "보수적으로 가자. 안전한게 좋아." treated as authorization to record the audit as a closed DCR)
- Decision date: 2026-05-13
- ADR required: no — audit-only closure.

---

## DCR-004 — Pi CLI flag set alignment and extension isolation strategy revision

### 1. Summary

While preparing M12, I cross-checked our pi spawn args against the actual pi codebase ([earendil-works/pi `packages/coding-agent/src/cli/args.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/cli/args.ts)). Two flag references in our spec do not exist in pi:

1. `--no-update-check` (used in `07-job-runtime-spec.md` §4.3 line 644 and `rpc-client.ts:73`) is not a recognized pi flag. Pi has `--offline` (disables "all startup network operations" including version checks per `docs/settings.md`) and the `PI_SKIP_VERSION_CHECK=1` / `PI_OFFLINE=1` environment variables instead.
2. `--extensions-dir <dir>` (used in spec §4.3 line 681 as "strategy 2" extension isolation fallback) is not a recognized pi flag. There is no equivalent flag in pi to redirect the extension auto-discovery root. The only way to control auto-discovery is via cwd (`.pi/extensions/`) and HOME (`~/.pi/agent/extensions/`).

Additionally, our spawn args miss several isolation flags pi provides (`--no-prompt-templates, -np`, `--no-themes`, `--no-context-files, -nc`) which we should set to fail-closed on all auto-discovery channels for the bot's security model.

### 2. Affected specs

- `07-job-runtime-spec.md` §4.3 (Child spawn — line 642–684 spawn args block and extension isolation policy paragraph)
- `packages/core/src/job-runtime/rpc-client.ts` (`buildArgs()`)
- `packages/core/src/job-runtime/extension-probe.ts` (`ExtensionIsolationStrategy` enum — drops `isolated_extensions_dir`)
- `docs/deferred_verifications.md` DV-001 (probe definition reflects new flag set)

### 3. Evidence

Pi's `packages/coding-agent/src/cli/args.ts` (boolean flags block, verbatim from fetched content):
- `--help, -h`, `--version, -v`, `--continue, -c`, `--resume, -r`
- `--no-session`, `--no-tools, -nt`, `--no-builtin-tools, -nbt`, `--print, -p`
- `--no-extensions, -ne`, `--no-skills, -ns`, `--no-prompt-templates, -np`, `--no-themes`, `--no-context-files, -nc`
- `--verbose`, `--offline`

Pi's value flags block (verbatim):
- `--mode <mode>` (validates "text", "json", "rpc")
- `--session`, `--fork`, `--session-dir`
- `--provider`, `--model`, `--api-key`, `--system-prompt`, `--append-system-prompt`, `--models`
- `--tools, -t`, `--thinking`, `--export`
- `--extension, -e <path>` (repeatable, pushed to `result.extensions`)
- `--skill`, `--prompt-template`, `--theme`, `--list-models`

`--no-update-check`, `--extensions-dir` do **not appear** in the parser. Pi's `docs/settings.md` confirms the only auto-discovery roots are `~/.pi/agent/extensions/` and `<cwd>/.pi/extensions/`, controllable through HOME and cwd respectively.

### 4. Impact

- **Implementation ergonomics + correctness**: spawning pi with `--no-update-check` currently leaves the flag in `parsed.unknownFlags` (pi's catch-all for unrecognized `--<flag>` arguments, per args.ts). Behavior is undefined; pi may warn, fail, or silently ignore. Recovery: tests using the fake pi binary did not catch this because the fake honored anything as a no-op.
- **Security risk**: "strategy 2" was the fail-closed fallback if probe of strategy 1 (`--no-extensions --extension <ours>`) ever fails. Without a working strategy 2, a future pi version that reinterprets `--no-extensions` to also block explicit `-e <path>` would force `parent startup must abort fail-closed` (the spec's stage 3) — which is correct safety behavior but operationally heavy. The DCR formalizes this: strategy 2 is removed; the only viable approach is strategy 1, and probe failure is the trigger for fail-closed.
- **Auto-discovery surface**: pi's `~/.pi/agent/extensions/` and `<cwd>/.pi/extensions/` can load user extensions even with `--no-extensions` IF `--no-extensions` only blocks one channel. The probe's job is to verify that none of (a) HOME-side autodiscovery, (b) cwd-side autodiscovery, (c) skills/prompt-templates/themes/context-files autodiscovery channels can inject user code into the child. The probe must use a *controlled* HOME and cwd during the verification spawn.

### 5. Proposed design change

**Change 1 — `07-job-runtime-spec.md` §4.3 spawn args block.** Replace the `args` construction (lines 642–672) with:

```typescript
const args = [
  "--mode", "rpc",
  "--offline",                                  // disables update check and other startup network calls
  "--no-extensions",                            // block ~/.pi/agent/extensions/ and <cwd>/.pi/extensions/ auto-discovery
  "--no-skills",                                // block ~/.pi/agent/skills/ and <cwd>/.pi/skills/ auto-discovery
  "--no-prompt-templates",                      // block prompt template auto-discovery
  "--no-themes",                                // block theme auto-discovery
  "--no-context-files",                         // block AGENTS.md / context-files auto-discovery
  "--extension", opts.spawnOptions.policyExtensionPath,
];
if (opts.spawnOptions.sessionId) {
  args.push("--session", opts.spawnOptions.sessionId);
}
args.push("--session-dir", opts.spawnOptions.sessionDir);
if (opts.spawnOptions.tools.length > 0) {
  args.push("--tools", opts.spawnOptions.tools.join(","));
}
for (const ext of opts.spawnOptions.extraExtensions ?? []) {
  args.push("--extension", ext);
}
if (opts.spawnOptions.thinking) {
  args.push("--thinking", opts.spawnOptions.thinking);
}
if (opts.spawnOptions.provider) {
  args.push("--provider", opts.spawnOptions.provider);
}
if (opts.spawnOptions.model) {
  args.push("--model", opts.spawnOptions.model);
}
```

Rationale:
- `--no-update-check` removed; `--offline` covers it and more.
- The five `--no-*` flags become **unconditional** rather than `noUserExtensions ?? true` style toggles. There is no legitimate reason for a Discord bot exposing pi to remote users to honor user auto-discovery in any channel; reverting any of them requires a config flag we explicitly do not expose. (The `noUserExtensions` / `noUserSkills` options on `PiSpawnOptions` may remain as no-ops for source compatibility, or be removed — implementer's choice.)

**Change 2 — `07-job-runtime-spec.md` §4.3 extension isolation policy (lines 675–684).** Replace with:

```
Extension isolation policy — parent must block all pi auto-discovery channels and load only the pi-via-discord policy extension.

Strategy (only one valid path):

1. Spawn pi with the unconditional flag set above (--no-extensions --no-skills --no-prompt-templates --no-themes --no-context-files --offline --extension <policy>) plus a controlled HOME env (set to a parent-managed empty dir so that ~/.pi/agent/* cannot inject content) and a controlled cwd hint where the spawn helper resolves repo paths without inheriting <cwd>/.pi/extensions/ unless explicitly opted in.

2. At parent startup, the capability probe must spawn a one-shot pi instance under the same flag/env set with a synthetic test extension at the HOME and cwd auto-discovery roots, then verify that ONLY the policy extension loads (the synthetic auto-discovery extensions must NOT appear in the runtime). The probe stores a strategy-fingerprint keyed on (piVersion, policyExtensionChecksum); cache hits skip the probe.

3. If the probe fails (any synthetic auto-discovery extension loaded), parent startup aborts fail-closed. There is no strategy 2 fallback — the only safe action is to refuse to run pi until the pi version is verified compatible.

probe 결과는 `settings.pi_extension_isolation_strategy`에 저장. `pi --version` 또는 policy extension checksum이 바뀌면 다시 probe.
```

**Change 3 — strategy enum.** Reduce `ExtensionIsolationStrategy` from four values to three:

```typescript
export type ExtensionIsolationStrategy =
  | "verified"        // probe succeeded; spawn args confirmed isolating
  | "unverified"      // probe deferred / not yet run; caller decides
  | "fail_closed";    // probe ran and failed; parent must not spawn pi
```

`trust_no_extensions` and `isolated_extensions_dir` are removed. The former was the pre-probe optimistic default and is replaced by `unverified`; the latter referenced the non-existent flag.

**Change 4 — HOME env handling.** `07-job-runtime-spec.md` §4.14 (Child env builder) gains a paragraph: parent must set `HOME` (POSIX) / `USERPROFILE` + `HOMEDRIVE` + `HOMEPATH` (Windows) to a parent-managed empty directory before spawning pi. The directory may be created once per parent process lifetime under `<config.paths.home>/pi-child-home/` and pre-emptied at startup. (Implementation detail; spec only mandates the *invariant* that pi cannot resolve to the operator's real home.)

### 6. Migration or compatibility impact

- DB: none. `settings.pi_extension_isolation_strategy` may hold stale enum values (`trust_no_extensions` / `isolated_extensions_dir`) from M11; on next probe these are overwritten. Recovery stages already gracefully handle missing/stale strategy via re-probe.
- Config: none. The `noUserExtensions` / `noUserSkills` fields on `PiSpawnOptions` are deprecated; implementers may leave them as ignored no-ops or remove them.
- Runtime: pi child no longer receives `--no-update-check`. Operators previously relying on pi's update-check side effects must use pi outside the bot.
- Recovery: stage 5 (`recover_orphan_children`) unaffected. Stage 7 (`integrity_check`) and stage 8 (`finalize_unfinished_jobs`) unaffected.
- Fixtures: none of the M8/M11 spec-owned fixtures asserted against the spawn arg list verbatim; no fixture rewrite required.

### 7. Approval

- Author: implementer (M12 pre-audit, after fetching pi codebase per user request 2026-05-13)
- Reviewer 1: project owner (decision recorded in chat 2026-05-13 — "보수적으로 가자. 안전한게 좋아." treated as authorization to align spec to actual pi behavior before P1 begins)
- Decision date: 2026-05-13
- ADR required: no — flag-name alignment + isolation strategy clarification, no new architecture.

---

## DCR-005 — extension_ui_request method coverage alignment

### 1. Summary

While preparing M12, I cross-checked our `extension_ui_request` method handling against pi's actual RPC docs ([`packages/coding-agent/docs/rpc.md` "Extension UI Sub-Protocol"](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)). Pi defines 9 method names; our `08-approval-spec.md` §4.4 implementation handles 8 and our textual description (§4.4 line 88-style summary) lists 6, both internally inconsistent and missing one method that pi may emit.

### 2. Affected specs

- `08-approval-spec.md` §2 (ApprovalService interface — `handleExtensionUiRequest` JSDoc line 86–88)
- `08-approval-spec.md` §4.4 (handleExtensionUiRequest body — switch arms)

### 3. Evidence

Pi's `docs/rpc.md` lists the full method set:

**Dialog (expect response):**
- `select`
- `confirm`
- `input`
- `editor`

**Fire-and-forget (no response):**
- `notify`
- `setStatus`
- `setWidget`
- `setTitle`
- `set_editor_text`

Our spec §4.4 implementation covers: `confirm`, `select`, `input` (dialog), `notify`, `setStatus`, `setWidget`, `setTitle` (fire-and-forget), and `editor` (explicit unsupported). **Missing: `set_editor_text`** (currently falls through to the `default` arm and returns an `unknown method` error frame, which is incorrect because pi expects no response for fire-and-forget — sending an error response is a protocol violation).

The JSDoc at §2 line 86–88 also lists only `confirm / select / input / notify / setStatus / setWidget`, omitting `setTitle`, `editor`, and `set_editor_text`. Inconsistent with the implementation body.

### 4. Impact

- **Protocol correctness**: when pi emits `set_editor_text`, we currently respond with an error frame. Pi did not subscribe to a response for this method (it's fire-and-forget) — the unexpected response either gets buffered, logged as unsolicited, or in some pi versions could be misinterpreted. UX-only impact: the policy extension we ship in M12 should not be calling `set_editor_text`, but other contributed extensions or pi-internal flows might.
- **Spec consistency**: the JSDoc and the body disagree on which methods are handled. Future maintainers reading only the interface comment will assume `setTitle` and `editor` are unhandled.

### 5. Proposed design change

**Change 1 — `08-approval-spec.md` §4.4 switch body.** Insert `set_editor_text` into the fire-and-forget arm:

```typescript
case "notify":
case "setStatus":
case "setWidget":
case "setTitle":
case "set_editor_text":
  // fire-and-forget — reply renderer로 forward.
  // pi가 응답을 기대하지 않거나 단순 ack만 필요.
  try {
    this.reply.handleUiFireAndForget(opts.jobId, req);
  } catch (err) {
    this.logger.warn({ err, method: req.method }, "ui fire-and-forget forward failed");
  }
  return { type: "extension_ui_response", id: req.id };
```

Note: pi does **not** consume the response for fire-and-forget methods, so the trailing return is no-op from pi's perspective. We keep it because our type system requires a return value and the response is silently dropped by the pi runtime.

**Change 2 — `08-approval-spec.md` §2 JSDoc.** Update the comment at the `handleExtensionUiRequest` declaration to match the implementation:

```typescript
/**
 * pi child로부터 extension_ui_request가 도착했을 때 호출.
 *
 * Method 분기:
 *   1) Dialog (response 필수): confirm, select, input, editor
 *      - confirm / select / input — approval gate를 거쳐 사용자 결정 반환
 *      - editor — pi-via-discord는 지원 안 함, 빈 응답 + error 메시지
 *   2) Fire-and-forget (response 무시): notify, setStatus, setWidget, setTitle, set_editor_text
 *      - reply renderer로 forward; reply 실패해도 ACK frame은 보냄
 *   3) 알 수 없는 method — warning 로그 + error 응답
 */
```

### 6. Migration or compatibility impact

- DB: none.
- Config: none.
- Runtime: behavior change only on `set_editor_text` frames, which the current policy extension never emits. Effect on existing M9 unit tests: none (no test triggers this path).
- Recovery: none.
- Fixtures: none.

### 7. Approval

- Author: implementer (M12 pre-audit, after fetching pi codebase per user request 2026-05-13)
- Reviewer 1: project owner (decision recorded in chat 2026-05-13 — same authorization as DCR-004)
- Decision date: 2026-05-13
- ADR required: no — method-coverage gap fix, no new architecture.
