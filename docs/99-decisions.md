# 99 — Decisions (ADR)

이 문서는 pi-via-discord 구현 과정에서 박은 결정들을 ADR(Architecture Decision Record) 형식으로 기록한다. 각 ADR은 후행 결정의 근거가 되며, 변경 시 reviewer가 영향 범위를 추적할 수 있게 한다.

ADR 상태:
- `accepted` — 채택됨, 코드에 반영됨/될 예정
- `accepted — requires architecture update` — 채택됐지만 상위 설계서/관련 spec 갱신이 함께 필요함
- `superseded by ADR-NNN` — 이후 결정으로 대체됨
- `deprecated` — 더 이상 유효하지 않음

ADR 작성 규칙:
- ADR은 결정을 기록한다. 단순 아이디어나 빈 번호 예약은 ADR로 만들지 않는다.
- 설계서와 ADR이 충돌하면 구현을 멈추고 `Spec ambiguity` 이슈를 남긴다.
- `accepted — requires architecture update` 상태는 구현 PR 전에 설계서/spec 갱신 PR이 선행되어야 한다.
- 외부 API/CLI 동작에 의존하는 ADR은 runtime compatibility check와 fail-closed behavior를 함께 명시한다.

---

## ADR-001 — TypeScript / Node 20+ / npm workspaces

**Status**: accepted

**Context**: pi 본체가 TypeScript + Node + npm workspaces 기반이고, 우리 stack도 이와 일관되어야 한다. 패키지 매니저는 익숙함(팀 경험)과 pi와의 일관성을 가중치로 평가했다.

**Decision**:

- Language: TypeScript 5.6+, `strict: true`, ESM only.
- Runtime: Node.js >= 20.18.0 LTS.
- Package manager: npm 10+ (Node 20 내장).
- Workspaces: npm workspaces (root `package.json`의 `"workspaces"` field).
- Module resolution: `node16` (TypeScript의 `module` & `moduleResolution`).
- Build target: ES2022.

**Rationale for `node16`**:

- pi 본체 tsconfig와 맞추는 것을 우선한다.
- `NodeNext`도 ESM 패키지에는 자연스럽지만, package exports resolution 차이로 pi 패키지와 불일치가 생기면 spec §01에서 재검토한다.
- spec §01에서 실제 tsconfig 작성 시 pi 본체 설정과 비교해 `NodeNext`가 더 안전하다고 확인되면 새 ADR로 supersede한다.

**Consequences**:

- pi 패키지(@earendil-works/*)와 동일 매니저, 일관된 dependency resolution.
- pnpm의 strict hoisting 이점은 잃지만, monorepo 규모가 작아 영향 미미.
- ES2022 + ESM은 `import.meta.url`, top-level await, native fetch 등을 자유 사용 가능.

**Alternatives considered**:

- pnpm workspaces — 더 strict한 hoisting과 빠른 install이 이점이지만 팀이 미경험. 학습 비용 > 이점.
- Bun — 호환성 불확실 (사용자가 명시적 배제).
- Deno — pi와 stack 불일치.

---

## ADR-002 — pi와의 통합: 별도 binary + RPC subprocess

**Status**: accepted — requires architecture update

**Context**: 기존 설계서는 “사용자가 pi를 실행하면 pi-via-discord extension이 로드된다”는 모델로 작성됐다. 그러나 pi의 lifecycle은 prompt 단위 응답을 위한 것이고, Discord bot은 long-running 프로세스다. pi extension으로 동작하면 사용자가 pi를 종료할 때 bot도 죽고, pi의 `/clear`나 session 전환이 bot에 영향을 줄 수 있다.

**Decision**:

pi-via-discord는 **자체 별도 binary**(`pi-via-discord`)다.

- `@earendil-works/pi-coding-agent`를 npm dependency로 import한다. 단, 주로 **type definitions와 일부 util** 용도이며 AgentSession을 in-process로 임베드하지 않는다.
- 각 active workspace에 대해 `pi --mode rpc` **subprocess**를 spawn한다.
- pi-via-discord parent와 pi child의 관계는 **두 개의 독립된 Node 프로세스**다.
- pi child binary는 PATH에서 찾는다. 사용자가 `npm i -g @earendil-works/pi-coding-agent` 또는 `pi.dev/install.sh`로 설치한 글로벌 binary를 사용한다. PATH miss 시 fallback은 ADR-013 참고.

**Architecture update required**:

이 결정은 상위 설계서의 실행 모델을 변경한다. 설계서와 spec에서 다음 표현을 갱신해야 한다.

- `parent pi process` → `pi-via-discord parent process` 또는 `orchestrator process`
- `pi-via-discord extension` → `pi-via-discord standalone orchestrator / CLI process`
- 시작 명령 예시 `pi dev` → `pi-via-discord start` 또는 `pi discord start`
- child-side self-disable invariant(기존 설계서 §17.7)는 의미가 사라진다. child는 pi 본체이며 pi-via-discord 코드를 로드하지 않는다.
- child gateway invariant는 “child에 Discord secret이 전달되지 않고, child는 Discord client를 생성하지 않는다”로 재정의한다.
- policy enforcement는 ADR-011/ADR-012의 policy extension injection을 통해 수행한다.

**Consequences**:

- child process model은 그대로 유효하다. kill tree, orphan, watchdog 정책 모두 적용된다.
- pi를 글로벌로 설치한 사용자라면 추가 의존성 없음. 단, 우리 npm 패키지에 명시적 install 안내가 필요하다.
- in-process embedding보다 process boundary가 있어 crash isolation이 우수하다.
- Discord bot lifecycle이 pi interactive session lifecycle에서 분리된다.
- 설계서와 spec 문서 전체에서 “parent” 용어를 재정렬해야 한다.

**Alternatives considered**:

- in-process SDK embedding (`createAgentSession`) — 가볍지만 한 workspace의 leak이 다른 workspace에 영향. crash 격리 불가.
- pi의 extension으로 동작 — Discord bot lifecycle이 pi interactive lifecycle에 종속됨. 부적합.
- 두 모델 hybrid — 복잡도만 증가.

---

## ADR-003 — Discord library: discord.js v14

**Status**: accepted

**Context**: Discord bot 라이브러리는 사실상 두 선택지: `discord.js`와 `eris`. discord.js가 maintenance 활발성, slash command/interaction 지원, TypeScript 타입 품질 모두 우수.

**Decision**:

- `discord.js@^14`
- 보조: `@discordjs/builders`, `@discordjs/rest`
- intents: `Guilds`, `GuildMessages`, `MessageContent`, `DirectMessages`, optionally `GuildMembers`.
- shard 사용 안 함 (pi-via-discord invariant per 설계서 §8.2).

**Consequences**:

- discord.js의 ratelimit handler 자체 동작에 의존 (§09, §10 spec에서 명세).
- discord.js의 `Client.user.id`가 application id가 아님에 주의 — `Client.application.id` 사용.
- Typings가 대체로 좋지만 일부 raw payload는 `zod` parse 후 internal type으로 변환한다.

**Alternatives considered**:

- `eris` — TypeScript 타입 품질 낮음.
- raw WebSocket — 우리가 만들 가치 없음.

---

## ADR-004 — SQLite library: better-sqlite3

**Status**: accepted

**Context**: SQLite 접근은 sync API가 우리 유스케이스에 더 적합하다. 이유:

- single-writer model이라 transaction 안에서 sync 처리가 자연스러움.
- 모든 RW가 parent process 한 곳에서 발생.
- transaction-heavy 작업이 별로 없음 (대부분 single statement 또는 짧은 statement 묶음).
- better-sqlite3의 file-lock 동작이 잘 알려져 있음.

**Decision**:

- `better-sqlite3@^11`
- WAL mode 사용.
- prepare/cache statement 적극 활용.
- migration runner는 자체 구현 (ADR-020, spec §02 §4.2).

**Consequences**:

- 모든 DB 호출이 sync이므로 logical concurrent worker가 같은 statement를 호출하면 parent event loop 안에서 직렬화된다.
- native 빌드 필요. `@discordjs/voice` 등을 쓰지 않으므로 추가 native dep 부담은 제한적이다.
- DB transaction은 반드시 짧아야 한다.

**Transaction rule**:

DB transaction 안에서는 외부 I/O를 절대 수행하지 않는다.

금지:
- Discord API call
- child process spawn
- git command
- filesystem scan / recursive read
- network call
- long-running computation

transaction은 SQLite statement 묶음만 수행하고 즉시 종료한다. 외부 side effect는 `creating`/`pending`/`outbox` 같은 row를 먼저 commit한 뒤 수행한다. 이 규칙은 workspace creation, outbox send, approval recovery, migration runner에 모두 적용된다.

**Alternatives considered**:

- `node:sqlite` (Node 22+ experimental) — Node 20 LTS와 충돌, API 변동 위험.
- `kysely` + `@libsql/client` — type-safe query builder가 매력적이지만 better-sqlite3 직접 사용보다 추상화 비용이 크고, sync 처리가 어색.
- `drizzle-orm` — migration tooling이 좋지만 ORM 레벨에서 단순성과 충돌.

---

## ADR-005 — Child process: execa

**Status**: accepted

**Context**: Node `child_process.spawn`은 cross-platform 차이(Windows args quoting, exit signal 등)와 boilerplate가 많다. execa는 args 배열 보존, AbortSignal 지원, Promise + streaming 모두 제공.

**Decision**:

- `execa@^9` (Node 18+ requirement는 우리 20 LTS와 호환).
- 기본 child process spawn은 execa를 통과한다.
- `shell: false` 강제 (raw shell은 spec §07/§13에서 명세된 경우만 wrapper에서 enable).
- AbortController 기반 cancel.

**Consequences**:

- Windows에서 `.cmd` resolution이 자동 처리됨.
- args 배열로 quoting 위험 제거.
- execa의 streaming API (`subprocess.stdout`)로 line-based 처리 가능.

**Windows supervisor integration**:

Windows에서는 parent가 pi child를 직접 Job Object에 attach하지 않는다. `@pi-via-discord/platform`이 bundled `pi-via-discord-win-supervisor.exe`를 실행하고, supervisor가 Win32 Job Object 생성, child spawn, kill-on-close를 담당한다. Node 쪽 public `PlatformAdapter` 인터페이스는 POSIX와 동일하게 유지된다.

**Alternatives considered**:

- `node:child_process` 직접 — Windows quoting을 우리가 다시 만들어야 함. 단, Windows Job Object binding이 요구하면 adapter 내부에서만 예외 허용.
- `tinyspawn`, `nano-spawn` — 적당히 가볍지만 execa의 안정성과 cross-platform 경험치가 더 높음.

---

## ADR-006 — Logger: pino

**Status**: accepted

**Context**: 설계서 §22가 jsonl 포맷 명시 + per-job 로그 + size cap을 요구한다. pino가 jsonl, child logger, transport 모델에서 표준이다.

**Decision**:

- `pino@^9`
- child logger로 component/workspace/job context 주입.
- log root: `~/.pi-via-discord/logs/`.
- per-job 로그는 별도 pino instance 또는 dedicated writable stream으로 생성한다.
- file rotation library는 ADR-017에서 결정했다.

**Consequences**:

- 모든 로그가 jsonl이라 후속 분석 도구 활용 가능.
- console transport는 development 모드만 (`PINO_PRETTY=1`).
- redaction boundary는 logger 앞단에서 적용한다. raw external payload는 trace/debug level에서만 허용하되 redactor를 통과해야 한다.

**Alternatives considered**:

- `winston` — flexible하지만 jsonl 기본이 pino보다 약함.
- `bunyan` — 유지보수 둔화.
- base logger 자체 구현 — JSONL serialization, child logger, transport 관리를 다시 만들 가치 없음. File rotation은 ADR-017에 따라 우리 코드로 한정 구현한다.

---

## ADR-007 — Test framework: vitest

**Status**: accepted

**Context**: vitest는 ESM-native, TypeScript 직접 실행, snapshot, fixture, mock 등 표준 기능 갖춤. jest의 ESM 지원이 여전히 거친 데 반해 vitest는 깔끔.

**Decision**:

- `vitest@^2`
- `@vitest/coverage-v8` (coverage)
- `vitest-mock-extended` (interface mocking)
- 통합 테스트용 fake Discord gateway는 자체 작성 (spec §10).
- pi child mock은 fixture script (`fixtures/fake-pi.mjs`).

**Consequences**:

- 모든 패키지가 동일 framework로 test 실행. CI 단순.
- vitest의 in-source test는 사용 안 함 (test 분리가 spec 명확성에 더 좋음).

**Alternatives considered**:

- `jest` — ESM 지원 불완전.
- `node:test` (Node 20 내장) — fixture/mock 생태계 약함.
- `mocha` + `chai` — 모던 TypeScript 생태와 거리감.

---

## ADR-008 — Build: tsup, dev: tsx

**Status**: accepted

**Context**: 패키지 빌드는 단순한 ESM 출력이 필요. dev 시에는 watch + restart가 필요.

**Decision**:

- `tsup@^8` — esbuild 기반, 빠른 빌드. `--dts`로 type declaration까지.
- `tsx@^4` — dev runner (`tsx watch src/main.ts`).
- 각 패키지 `package.json`의 build script: `tsup src/index.ts --format esm --dts --clean`.
- bin 패키지(`@pi-via-discord/cli`)는 `tsup src/bin/pi-via-discord.ts --format esm --dts --clean` + `chmod +x dist/bin/pi-via-discord.js`.

**Consequences**:

- tsc-direct가 아니므로 type 검증은 별도 `tsc --noEmit` step 필요 (CI에서 분리).
- watch dev가 빠름 (esbuild incremental).

**Alternatives considered**:

- `tsc` 직접 — 빌드 속도 느림.
- `swc` 직접 — tsup이 esbuild로 충분.
- `rollup` — 복잡도만 추가.

---

## ADR-009 — Lint/format: Biome

**Status**: accepted

**Context**: pi 본체가 Biome 사용 중. 우리도 동일하게 가서 코드 스타일 일관성을 유지하고, 시니어 onboarding 시 mental switch 비용을 줄인다.

**Decision**:

- `@biomejs/biome@^1.9`
- root에 `biome.json` 두고 모든 패키지에 적용.
- ESLint + Prettier 사용 안 함.
- husky/lefthook 등 git hook 도구는 도입 안 함 (CI에서 검증). pre-commit이 필요하면 `simple-git-hooks`만 옵션.

**Consequences**:

- 단일 도구로 lint + format + import 정렬.
- ESLint plugin 생태계의 일부(e.g. typescript-eslint의 깊은 rule)를 잃지만 Biome의 rule set이 충분.

**Alternatives considered**:

- ESLint + Prettier — pi와 일관성 깨짐.
- dprint — Biome보다 ecosystem 작음.

---

## ADR-010 — Config and runtime validation: zod + typebox boundary

**Status**: accepted

**Context**: 설계서의 config YAML, Discord/pi 외부 payload, slash command 인자 모두 schema validation이 필요하다. typebox와 zod이 후보. pi 본체는 typebox 사용.

**Decision**:

- `zod@^3` — config, Discord payload selected fields, SQLite rows, child pi RPC frames, internal IPC.
- `@sinclair/typebox@^0.32` — pi extension tool parameters 정의용으로만 사용.
- 두 라이브러리를 혼용한다. 역할은 명확히 분리한다.

**Validation boundary**:

- config YAML: config loader에서 zod parse 후 readonly internal config로 변환.
- Discord REST/Gateway payload: `@pi-via-discord/discord` entrypoint에서 필요한 selected fields만 zod parse.
- SQLite rows: repository layer에서 row schema parse.
- child pi RPC frames: parser boundary에서 zod parse.
- env: startup 시 env schema parse.
- pi extension tool parameter schema: typebox only.

**Consequences**:

- 두 라이브러리 의존 추가. 하지만 역할이 명확하므로 혼동 없음.
- 모든 패키지에서 zod export type을 inferred type으로 사용 (`z.infer<typeof Schema>`).
- typebox schema를 zod schema로 중복 작성하지 않는다. pi extension API boundary에만 typebox를 둔다.

**Alternatives considered**:

- zod 단일 — typebox로 정의된 pi extension parameter를 zod로 또 작성하는 중복.
- typebox 단일 — 우리 internal에서 zod 수준의 transformer/refine 표현이 어색.
- valibot — zod 대비 성숙도 낮음.

---

## ADR-011 — Policy extension 패턴

**Status**: accepted

**Context**: 설계서 §18.11 Path 1은 “pi tool policy hook 연동”이라 했다. pi 조사에서 `tool_call` 이벤트를 가로채는 extension 방식이 가능하다고 확인됐다. 이 결정은 child pi 내부의 위험 tool 호출을 approval gate와 연결하는 핵심 경로다.

**Decision**:

- pi-via-discord는 `pi-via-discord-policy.ts` extension을 자체 ship.
- 위치: `packages/pi-runner/dist/extensions/pi-via-discord-policy.js` (build output).
- child spawn 시 `--extension <absolute-path-to-this-file>` 옵션으로 inject.
- 사용자의 `~/.pi/agent/extensions/`에 설치하지 않는다. 사용자 환경 오염 방지, child에만 적용.
- 이 extension의 책임:
  1. `tool_call` event 가로채기 (특히 `bash`, `edit`, `write`).
  2. 위험 패턴 분류 (`rm -rf`, protected branch push, package publish 등).
  3. `ctx.ui.confirm()` 또는 `ctx.ui.select()` 호출 → pi가 RPC stdout에 `extension_ui_request` JSON emit.
  4. response가 deny면 `return { block: true, reason }`.

**Runtime compatibility check**:

parent startup은 policy extension compatibility probe를 실행한다.

- `pi --version`이 최소 버전보다 낮으면 startup fail.
- `--extension <path>`가 child RPC mode에서 작동하지 않으면 startup fail.
- policy extension이 test fixture의 synthetic tool call을 intercept하지 못하면 startup fail.
- user/global extension isolation은 ADR-015 전략으로 fail-closed 처리한다.
- probe 결과는 settings에 기록하고 pi binary path/version 또는 policy checksum 변경 시 재실행한다.

**Compatibility**:

- Requires pi >= 0.73.0 unless spec §07에서 더 높은 minimum을 명시한다.
- startup must verify policy extension support. Unsupported면 `PiVersionUnsupported` 또는 `PolicyExtensionUnsupported`로 startup 중단.

**Consequences**:

- §08 approval spec은 pi의 `extension_ui_request`/`extension_ui_response` sub-protocol을 사용한다.
- policy extension 자체는 우리가 작성/관리한다. spec §08에 코드 골격까지 박는다.
- pi 본체 API 변화에 영향받음. pi version upgrade 시 타입/API 검증이 필요하다.

**Alternatives considered**:

- 사용자 글로벌 extension으로 설치 — 사용자 환경 오염, 설치 절차 추가.
- pi 본체 패치 — 우리 통제 밖.
- bash wrapper만 별도로 사용하는 방식 — bash 안의 위험은 일부 잡지만 pi native tool 호출(`edit`, `write` 등)을 가로채지 못하므로 채택하지 않는다. Bash command-content inspection은 Path 1 policy extension 안에서 처리한다.

---

## ADR-012 — Approval IPC: pi의 extension_ui_request/response 사용

**Status**: accepted

**Context**: 설계서 §18.11 Path 1의 IPC 프로토콜을 우리가 직접 설계할 필요가 없다. pi 조사에서 이미 정의된 sub-protocol이 있음을 확인했다.

**Decision**:

```json
{"type":"extension_ui_request","id":"ui_42","method":"confirm","title":"...","message":"..."}
```

parent response:

```json
{"type":"extension_ui_response","id":"ui_42","value":true}
```

- pi-via-discord parent는 child의 stdout에서 `extension_ui_request` frame을 만나면:
  1. payload(`title`, `message`, etc.)를 pi-via-discord의 `ApprovalRequest`로 변환.
  2. Discord에 approval message 발신 (§09 reply renderer + §08 approval gate).
  3. owner 응답 또는 timeout 대기.
  4. `extension_ui_response` frame을 child stdin에 보냄.
- timeout 처리: pi가 `timeout` 필드를 지원하면 사용한다. 명시하지 않으면 parent가 자체 timeout(설계서 §18.5)을 적용한다.

**Protocol requirements**:

- `id`는 child process lifetime 안에서 unique하다고 가정한다. parent는 `(job_id, ui_request_id)`로 매핑한다.
- parent는 unknown `method`를 `unsupported_ui_method`로 거절하고 child에 deny/empty response를 보낸다.
- approval recovery 시 outbox에 저장된 `ApprovalRequest`를 다시 사용해 새 Discord message를 만들고, `extension_ui_request.id`와 새 button mapping을 유지한다.
- parent crash 후 child는 재attach하지 않는 정책이므로, crash 이전의 live UI request는 child 회수와 함께 failed/cancelled 처리된다.

**Compatibility**:

- Requires pi >= 0.73.0 unless spec §07에서 더 높은 minimum을 명시한다.
- startup must verify child pi emits/accepts this protocol in `--mode rpc`.

**Consequences**:

- §08 spec에 wire format이 명확.
- pi의 다른 ui 메서드(`select`, `input`, `editor`)도 동일 sub-protocol을 통과하므로 parent 측에서 분기 처리.
- 자체 IPC 채널을 만들지 않는다.

**Alternatives considered**:

- 자체 IPC 채널(unix socket, named pipe) — pi의 RPC가 이미 제공하는 채널을 두고 또 만들 가치 없음.

---

## ADR-013 — pi binary resolution

**Status**: accepted

**Context**: pi-via-discord가 child를 spawn할 때 `pi` binary를 어떻게 찾는가.

**Decision**:

Resolution 순서:

1. **config 명시**: `pi.command` (절대 경로) — 사용자가 명시한 경우 최우선.
2. **PATH 검색**: `which pi` (Windows: `where pi`) — 글로벌 npm install 또는 `pi.dev/install.sh`.
3. **npm global path 추론**: `npm prefix -g` + OS별 bin location (`{prefix}/bin/pi` POSIX, `{prefix}/pi.cmd` Windows).
4. **npx fallback (옵션)**: `npx -y @earendil-works/pi-coding-agent --mode rpc ...`. 첫 실행이 느림. config flag로 enable.

캐싱:
- 시작 시 1회 resolution 후 **in-memory cache**로 유지한다.
- `settings`에 machine-independent permanent value로 저장하지 않는다.
- 성능 최적화가 필요하면 spec §02에서 `runtime_cache` 테이블을 별도로 정의하고 `device_id` scope로 저장한다.

검증:
- spawn 전 `pi --version` 또는 lightweight probe를 1회 호출해 버전 추출 + RPC support 확인.
- 실패 시 `PiBinaryNotFound` 또는 `PiVersionUnsupported` 에러로 startup 중단.
- 버전 호환성: spec §07에서 minimum pi version 명시(현재 0.73+). 더 낮으면 명확한 에러.

**Consequences**:

- 사용자가 어떤 방식으로 pi를 설치했든 동작.
- PATH 변경은 process 재시작 필요 — 일반적 운영 모델에 부합.
- DB backup을 다른 머신에 restore해도 stale absolute binary path 문제를 만들지 않는다.

**Alternatives considered**:

- npx 강제 — 매 spawn마다 무거움.
- `@earendil-works/pi-coding-agent`를 우리 dep으로 박고 in-process 호출 — ADR-002의 process boundary 잃음.
- settings에 resolved path 영구 저장 — machine 이동/restore 시 stale path 위험.

---

## ADR-014 — pi session 활용

**Status**: accepted

**Context**: pi는 JSONL tree session을 자체 관리하고 `--session <id>`로 재진입을 지원한다. 우리가 conversation history를 다시 구현할 필요는 없다.

**Decision**:

- `workspaces` 테이블에 `pi_session_id TEXT` 컬럼 추가 (DDL은 §02 spec).
- workspace 처음 생성 시 child spawn에 `--no-session` 사용 안 함. 대신 `--session-dir <our-managed-dir>`를 추가해 우리가 관리하는 디렉토리에 격리.
- 첫 spawn에서 `get_state` 응답으로 sessionId 획득 후 workspaces row에 update.
- 후속 spawn은 `--session <pi_session_id>`로 history 복원.
- session storage 위치: `~/.pi-via-discord/pi-sessions/<workspace_id>/`. workspace 별 격리.
- workspace close 시 session file은 정리하지 않음 (감사/복구용 보존, retention 정책은 §15에서 정의).

**Boundary**:

pi-via-discord는 session content/history를 해석하거나 압축하지 않는다. 다만 workspace ↔ `pi_session_id` mapping과 session-dir isolation은 orchestration 책임으로 관리한다.

**Consequences**:

- 설계서의 “pi가 memory/session 책임” 원칙과 양립한다.
- thread 재진입 → workspace lookup → session 복원 자동 동작.
- session file이 누적되므로 retention 정책 필요 (§15 spec).

**Alternatives considered**:

- `--no-session`으로 매번 ephemeral — instruction이 누적되어 의미가 있는 작업이 단발성이 되어 UX 손상.
- 우리 SQLite에 message history 저장 — pi가 이미 하는 일을 중복.

---

## ADR-015 — Tool allowlist and extension isolation (pi child)

**Status**: accepted

**Context**: pi의 기본 tool은 `read`, `write`, `edit`, `bash` + 옵션 `grep`, `find`, `ls`. 추가로 사용자가 설치한 extension의 tool이 있을 수 있다. child에 어떤 tool을 허용할지 명시해야 한다.

**Decision**:

- 기본 child spawn arguments: `--tools read,write,edit,bash,grep,find,ls`.
- 명시적 allow-list. 사용자가 추가 tool을 원하면 명시적으로 config로 추가.
- policy extension은 ADR-011에 따라 명시 경로로 inject.
- 외부 extension(`~/.pi/agent/extensions/`)은 child에 inherit되지 않는다.
- 사용자 글로벌 pi 환경의 다른 tool은 명시적으로 enable 안 하면 사용 안 됨. 이건 의도된 격리.

```yaml
# .pi-via-discord.yml
pi:
  tools: ["read", "write", "edit", "bash", "grep", "find", "ls"]
  loadUserExtensions: false
  loadUserSkills: false
  extraExtensions: []   # absolute path list
```

**Extension isolation probe**:

parent startup은 policy extension 로딩을 runtime capability로 확인한다.

```bash
pi --mode rpc --no-extensions --extension /abs/pi-via-discord-policy.js
```

정식 전략:

1. 위 조합이 user/global extension auto-load를 막고 explicit policy extension만 로드하면 그대로 사용한다.
2. 그렇지 않고 pi CLI가 `--extensions-dir <empty-managed-dir>` 또는 동등 옵션을 지원하면, discovery path를 parent가 만든 빈 디렉토리로 고정하고 explicit policy extension을 추가한다.
3. 두 전략 모두 실패하면 parent는 fail-closed로 시작하지 않는다.

선택된 전략은 `settings.pi_extension_isolation_strategy`에 기록한다. pi binary path, `pi --version`, policy extension checksum 중 하나가 바뀌면 probe를 다시 수행한다.

**Consequences**:

- 예측 가능한 tool 표면. spec §08 위험 분류가 명확.
- 사용자가 자기 extension을 원하면 config로 enable해야 함. UX 약간 손해. 안전성 win.

**Alternatives considered**:

- 사용자 환경 inherit — 위험 표면 예측 불가, approval gate 우회 위험.
- bash까지 차단 — 너무 restrictive, 실제 작업 거의 안 됨.

---

## ADR-016 — Snowflake encoding

**Status**: accepted

**Context**: Discord snowflake는 64bit 정수. SQLite의 INTEGER는 64bit signed라 표현 가능하지만, JavaScript의 number는 53bit safe integer. 잘못 다루면 정밀도 손실.

**Decision**:

- SQLite에는 **TEXT (zero-padded 19자리)** 로 저장.
- 모든 snowflake는 `string` 타입으로 코드에서 다룬다.
- 비교/정렬은 문자열 lexicographic 비교 사용 (zero-padded이므로 Discord snowflake time component 기준의 정렬과 일치).
- REST pagination의 권위는 Discord API의 `after`/`before` semantics에 둔다.
- `discord.js`는 snowflake를 string으로 반환하므로 추가 변환 없음.
- helper: `packages/storage/src/snowflake.ts`에 `pad19(id: string): string`, `compare(a, b): number`.

**Consequences**:

- 설계서 §19.10 inbox에서 `discord_message_id TEXT PRIMARY KEY`와 일관.
- BigInt 변환 불필요 — JSON 직렬화도 안전.
- 19자리가 깨질 위험은 현실적으로 무시.

**Alternatives considered**:

- BigInt 사용 — JSON 직렬화 복잡.
- INTEGER (64bit) 저장 — JavaScript number 정밀도 위험.

---

## ADR-017 — Log file rotation: internal RollingFileStream

**Status**: accepted

**Context**: ADR-006은 logger로 pino를 선택했다. 로그 회전은 size-based, deterministic, cross-platform이어야 한다. 외부 rotation package를 고정하면 package availability와 option shape가 설계 리스크가 된다.

**Decision**:

- 외부 rotation package를 사용하지 않는다.
- `@pi-via-discord/observability`에 `RollingFileStream`을 구현한다.
- main pi-via-discord log는 size-based rotation을 적용한다: 기본 16 MiB × 5 files.
- rotation algorithm은 `main.log.N`을 역순 rename하고 새 `main.log`를 연다. Windows rename 실패는 retry/backoff 후 stderr fallback으로 기록한다.
- per-job log file은 job별 dedicated stream을 사용한다. rotation 대신 설계서 §15의 `sizeCapMb` ring-buffer/truncate 정책을 적용한다.

**Consequences**:

- package name 불확정성이 사라진다.
- rotation behavior를 fixture test로 완전히 고정할 수 있다.
- pino는 JSONL 생성에 집중하고 file lifecycle은 우리 코드가 담당한다.

**Alternatives considered**:

- third-party pino rotation packages — package별 option compatibility를 프로젝트가 떠안아야 한다.
- `pino-rotating-file-stream` — 가능하지만 이번 요구에는 기능이 과하다.
- OS logrotate 의존 — Windows-first 요구와 충돌한다.

---

## ADR-018 — Internal ID 생성: ULID

**Status**: accepted

**Context**: jobs, approvals, workspaces, outbox 등에 PK가 필요. `uuid v4`는 시간 순서 정보 없음. `cuid2`는 충돌 가능성 매우 낮지만 정렬 무용. ULID는 lexicographic sortable + time-prefixed.

**Decision**:

- `ulid@^2` 사용.
- 모든 internal id는 ULID.
- format: `01ARZ3NDEKTSV4RRFFQ69G5FAV` (26 chars, base32).

**Consequences**:

- `ORDER BY id`가 자연스럽게 시간순.
- Discord snowflake와 형식이 달라 혼동 없음.
- 사이즈 26 chars로 적당.

**Alternatives considered**:

- uuid v7 — ULID와 유사하나 팀 경험/라이브러리 성숙도 기준으로 ULID 우선.
- nanoid — sortable 아님.
- crypto.randomUUID() — uuid v4, sortable 아님.

---

## ADR-019 — File locking 라이브러리

**Status**: accepted

**Context**: single-writer SQLite lock 외에 다음 케이스에서 file lock 필요:

- process-level lock 파일 (두 instance 동시 실행 방지).
- worktree-level critical section (managed hook 설치, cleanup, reset).
- DB file 자체는 SQLite/better-sqlite3가 DB-level lock을 처리하지만, process-level ownership은 별도 lock으로 더 명확히 한다.

**Decision**:

- Process-level lock: `proper-lockfile@^4`로 `<dbPath>.lock` 또는 configured lock path 사용.
- Worktree-level critical section: `proper-lockfile@^4` 동일 라이브러리 사용.
- SQLite DB-level locking은 better-sqlite3/SQLite가 담당한다. process-level lock은 동시 parent instance를 빠르게 거절하기 위한 상위 가드다.

**Consequences**:

- POSIX, Windows 양쪽에서 동일 API.
- stale lock 자동 cleanup (`stale: 60000`). stale 값은 설계 변경 없이 조정하지 않는다.
- locking library 선택은 본 ADR로 종료한다.

**Alternatives considered**:

- `node:fs`의 `O_EXCL` flag 직접 — stale handling을 우리가 구현해야 함.
- `@isaacs/lockfile` — 가능하지만 현재는 proper-lockfile로 결정.
- `lockfile` (older) — proper-lockfile이 후속.

---

## ADR-020 — Migration runner: 자체 구현

**Status**: accepted

**Context**: 마이그레이션 runner는 외부 라이브러리(`umzug`, `node-pg-migrate` 등)와 자체 구현 두 선택지. better-sqlite3 + 단순 forward-only는 자체 구현이 충분히 가볍다.

**Decision**:

자체 구현. spec §02 §4.2에 알고리즘 명세.

핵심 책임:
- `migrations/NNNN-name.sql` 파일을 순서대로 읽고 적용.
- `schema_migrations` 테이블에 version 기록.
- 각 migration은 `BEGIN IMMEDIATE TRANSACTION`.
- 실패 시 rollback + 명확한 에러.
- 시작 전 자동 백업(설계서 §19.3).

**Consequences**:

- 라이브러리 의존 절약.
- TypeScript code 마이그레이션은 지원하지 않는다. SQL 파일만 사용한다.
- ADR-004의 transaction rule 적용: migration transaction 안에서도 외부 I/O 금지. 백업은 transaction 시작 전 수행한다.

**Alternatives considered**:

- `umzug` — 풍부한 hook이지만 우리 use case에 과함.
- `kysely-migrator` — kysely를 안 쓰므로 부적합.

---

## 결정 변경 절차

1. 변경하려는 ADR의 `Status`를 `superseded by ADR-NNN`으로 marking.
2. 새 ADR 추가 — 새로운 결정 + 이전 결정과의 차이.
3. 영향받는 spec 문서들의 §10 (cross-ref)에 변경 영향 반영.
4. ADR 번호는 영구히 재사용하지 않는다. 결번은 허용한다.
5. 외부 API/CLI 동작을 새로 가정하는 경우 runtime compatibility check와 fail-closed behavior를 함께 추가한다.



## ADR-021 — Workspace lifecycle baseline and message cursor persistence

Status: accepted

결정:

- `workspaces.baseline_commit`은 workspace 생성/adopt/reset 직후 기준점으로 저장한다.
- `jobs.baseline_commit`은 job 시작 직전 기준점으로 별도 저장한다.
- catch-up 기준은 `message_cursors` 테이블에 저장하고, `inbox.MAX(discord_message_id)`에 의존하지 않는다.
- outbox 발신 성공 후 `outbox.discord_message_id`를 저장한다.

이유:

- restart 후 첫 job 전에도 external change를 감지하려면 workspace 기준점이 필요하다.
- inbox는 처리 대상 메시지 저장소이며, bot/empty/unauthorized처럼 저장하지 않는 메시지를 catch-up cursor로 삼을 수 없다.
- Discord message id를 저장하면 final/edit fallback/recovery audit이 명확해진다.

## ADR-022 — Windows process supervision

**Status**: accepted

**Context**: Windows에서 `taskkill /T /F`만으로는 parent crash, 권한 경계, detached child-of-child 누락을 완전히 제어하기 어렵다. Discord bot이 장시간 실행되고 approval/cancel/recovery를 제공하려면 process-tree cleanup이 설계상 확정되어야 한다.

**Decision**:

- Windows 정상 실행 경로는 bundled `pi-via-discord-win-supervisor.exe`를 사용한다.
- supervisor implementation language is Go; Rust/Cargo is not part of the project design.
- supervisor는 Win32 Job Object를 생성하고 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`를 설정한다.
- parent Node process는 `--spec-file <json> --control-pipe <pipe-name>`로 supervisor를 실행한다. command/args/cwd/env는 JSON spec으로 전달하여 Windows quoting과 command-line length 문제를 피한다.
- supervisor가 child pi를 spawn하고 해당 process를 Job Object에 assign한다. `AssignProcessToJobObject` 실패 시 child를 즉시 종료하고 non-zero로 실패한다.
- supervisor control protocol은 Windows named pipe의 NDJSON frame으로만 교환한다. child stdout/stderr/stdin은 byte-for-byte proxy되어야 하며 control metadata와 섞이면 안 된다.
- parent cancel/timeout/recovery는 control pipe로 supervisor에게 `stop` command를 보낸다. graceful은 child stdin close 후 deadline 대기, force는 Job handle close다.
- parent crash/pipe EOF가 감지되면 supervisor는 Job handle을 close한 뒤 종료한다.
- `taskkill /T /F`는 emergency fallback/diagnostic으로만 허용한다. fallback 사용 시 job은 `cleanup_uncertain=true`로 기록한다. happy path에서 `taskkill`이 실행되면 acceptance failure다.

**Consequences**:

- Windows cleanup 정책이 POSIX process group kill과 같은 수준의 결정성을 갖는다.
- platform package에 Windows native build 산출물과 Go source가 추가된다. Rust toolchain은 요구하지 않는다.
- CI는 Windows supervisor smoke test를 포함해야 한다.
- `13-platform-spec.md`의 supervisor protocol이 구현 계약이므로 구현자가 `taskkill` 정상 경로로 대체할 수 없다.

**Alternatives considered**:

- `taskkill /T /F` 정상 경로 — 단순하지만 cleanup 보장이 약하다.
- Node native addon으로 직접 Job Object 관리 — 배포/ABI 리스크가 supervisor binary보다 크다.
- PowerShell wrapper — process handle lifetime과 Job Object ownership을 안정적으로 보장하기 어렵다.
- Rust supervisor — 안전한 native 구현은 가능하지만, 이 프로젝트의 주 언어가 TypeScript인 상황에서 ownership/lifetime/toolchain 부담이 커지고 GPT-4/Haiku급 구현자에게 불필요하게 M3 난도를 높인다.

---

## Final design closure

이 문서에는 unaccepted 상태의 결정 항목을 남기지 않는다. 구현 중 외부 API 또는 실제 런타임 관찰 결과가 accepted decision과 충돌하면, 코드를 우회 수정하지 않고 새 ADR로 설계 변경을 먼저 처리한다.
