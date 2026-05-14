# 00 — Implementation Spec Overview

이 문서 묶음은 `pi-via-discord` 구현을 위한 **시니어 엔지니어용 implementation spec**이다. 별도 설계 없이 코딩만 하면 되도록 인터페이스 시그니처, 알고리즘 의사코드, 상태기계, 라이브러리 선택, 파일 배치까지 모두 박혀 있다. 설계서(`pi_discord_architecture_final_v2.md`)가 "무엇을 만드는가"라면 이 문서들은 "어떻게 만드는가"다.

## 1. 책임 범위

이 문서 묶음은 다음을 한다.

- 설계서의 모든 결정을 코드로 옮길 때 필요한 구체 명세를 제공한다.
- 인터페이스(TypeScript signature), 데이터 모델(SQL DDL), 알고리즘(pseudocode), 라이브러리, 파일 경로, 명령어를 박는다.
- 시니어 엔지니어가 추가 설계 결정 없이 PR을 낼 수 있게 한다.
- 구현 자유 영역은 코드 구조·이름·내부 helper처럼 **외부 동작을 바꾸지 않는 영역**으로 제한한다. timeout, retry, fallback, 상태 전이, 보안 정책, DB schema, protocol은 모두 문서의 확정값을 따른다.

이 문서 묶음은 다음을 하지 않는다.

- 마일스톤/일정 정의 (별도 문서).
- 운영 가이드, 사용자 매뉴얼, 마케팅 자료.
- 설계서가 다루지 않은 새로운 기능 추가 (있다면 설계서를 먼저 갱신).

## 2. 문서 간 관계

```
                     ┌──────────────────────────────┐
                     │  설계서                       │
                     │  pi_discord_architecture_    │
                     │  final_v2.md (§1 ~ §32)      │
                     └───────────────┬──────────────┘
                                     │ 구현 명세화
                                     ▼
                     ┌──────────────────────────────┐
                     │  00 — overview (이 문서)      │
                     │  99 — decisions (ADR)         │
                     └───────────────┬──────────────┘
                                     │
        ┌───────────┬───────────────┼───────────────┬───────────┐
        ▼           ▼               ▼               ▼           ▼
   01 layout   13 platform     02 storage      12 redaction  15 obs
   (workspace) (adapter)       (sqlite)        (stream)      (logs)
                                     │
   ┌─────────┬──────────┬────────────┼────────────┬──────────┬─────────┐
   ▼         ▼          ▼            ▼            ▼          ▼         ▼
   03        04         11           14 recovery  05 ws      06 msg    07 job
   pairing   project    git/wt                                           runtime
                                     │
                              ┌──────┴──────┬────────┐
                              ▼             ▼        ▼
                              08 approval   09 reply 10 discord
```

의존 방향: 위에서 아래로. 한 문서가 다른 문서의 인터페이스를 사용할 때는 cross-ref(§문서번호.절번호)로 명시한다.

| # | 파일 | 의존하는 문서 | 핵심 책임 |
|---|---|---|---|
| 00 | this | — | 사용법 |
| 99 | decisions | — | ADR |
| 01 | project-layout | 99 | monorepo, build, tooling |
| 02 | storage | 99 | SQLite, repositories, migration |
| 03 | pairing | 02 | pairing handshake, owner CLI |
| 04 | project-binding | 02, 11 | repo detect, bind/unbind |
| 05 | workspace | 02, 11, 14 | creating lifecycle, adopt |
| 06 | message-pipeline | 02, 12 | inbox, lane, NL, debounce |
| 07 | job-runtime | 02, 13, 08, 12 | child pi 실행, watchdog |
| 08 | approval | 02, 07 | fingerprint, enforcement |
| 09 | reply-render | 02, 10 | coalescer, continuation |
| 10 | discord | 02 | gateway, defer, presence, command reg |
| 11 | git-worktree | 13 | worktree manager, hooks, commit author |
| 12 | redaction | — | stream redactor |
| 13 | platform | 99 | PlatformAdapter |
| 14 | recovery | 02, 03 | startup sequence |
| 15 | observability | 99, 02 | jsonl logs, metrics |

문서 묶음은 다음 레이어로 읽는다. 실제 작업은 ticket에 해당하는 문서부터 읽되, 하위 레이어의 인터페이스는 먼저 확인한다.

```txt
Foundation:
  99 decisions
  01 project-layout
  02 storage
  12 redaction
  13 platform
  15 observability

Core domain:
  03 pairing
  04 project-binding
  05 workspace
  11 git-worktree

Runtime:
  06 message-pipeline
  07 job-runtime
  08 approval
  09 reply-render
  10 discord

Recovery:
  14 recovery
```

`99-decisions.md`는 ADR 역할을 한다. 특히 다음 결정의 이유와 trade-off를 기록한다.

- 왜 Node.js를 기본 런타임으로 선택했는가.
- 왜 SQLite WAL + single-writer lock인가.
- 왜 외부 daemon이 아니라 embedded extension인가.
- 왜 sharding을 사용하지 않는가.
- 왜 worktree 기반 workspace인가.
- 왜 Message Content Intent 기반 자연어 UX를 기본값으로 삼는가.
- 왜 Bun을 기본 런타임에서 제외했는가.

## 3. 권위 순서 / 충돌 해결

문서 또는 코드 사이에 충돌이 생기면 다음 원칙을 따른다.

1. 보안 invariant, 사용자 데이터 보존, approval/redaction 정책은 설계서가 최상위 권위다.
2. 코드 수준 인터페이스, 파일 경로, 함수 시그니처, 알고리즘 의사코드는 implementation spec이 권위다.
3. 설계서와 implementation spec이 충돌하면 구현하지 않고 `Spec ambiguity: <ref>` 이슈 또는 PR 코멘트를 남긴다.
4. implementation spec과 코드가 충돌하면 spec을 먼저 갱신한 뒤 코드 변경 PR을 낸다.
5. 이미 merge된 코드가 spec과 다르게 동작하는 것을 발견하면 버그로 취급한다. 단, spec 자체가 틀렸다면 spec 변경 PR을 먼저 낸다.

문서 성숙도는 다음 세 단계로 표기할 수 있다. 각 spec 문서 상단에 필요 시 명시한다.

```txt
draft      아직 인터페이스가 흔들릴 수 있음. 구현 전 owner 확인 필요.
locked     인터페이스와 정책이 고정됨. 구현은 이 문서를 따른다.
deprecated 대체 spec이 있음. 새 구현에서 사용하지 않는다.
```

기본값은 `locked`다.

## 4. 각 문서의 고정 섹션

문서 11~15와 02~10은 모두 다음 11개 섹션을 가진다.

1. **책임 범위** — 한다/하지 않는다
2. **인터페이스 정의** — exported types, classes, functions의 정확한 시그니처
3. **데이터 모델** — 관련 SQL fragment, in-memory types
4. **알고리즘** — 의사코드 또는 상세 sequence diagram
5. **외부 의존성** — 사용하는 npm 패키지, env, 파일 경로. Version floor/ceiling은 §01 `Dependency and Toolchain Matrix`가 단일 권위다.
6. **에러 처리** — 각 실패 모드의 처리 정책
7. **동시성 정책** — lock 위치, race 시나리오, idempotency 보장
8. **테스트 전략** — unit/integration 시나리오와 mock 정책
9. **구현 자유 영역 / 설계 변경 필수 영역** — §6 참고
10. **설계서 cross-ref** — 설계서의 어느 §과 대응되는지
11. **변경 영향** — 이 문서를 수정했을 때 어느 다른 문서를 같이 봐야 하는지

00과 99, 01은 책임이 다르므로 자체 구조를 가진다.

## 5. 시니어 엔지니어의 작업 흐름

```
1. 작업 ticket을 받음 (예: "/task start 명령 구현")
2. 설계서에서 해당 절을 읽음 (§10.2)
3. 이 문서 묶음에서 매핑되는 spec을 찾음 (§05-workspace-spec)
4. 그 spec의 §10 (cross-ref)를 보고 의존 spec을 확인 (§02, §11, §14)
5. 의존 spec들의 §2 (인터페이스)를 훑음
6. 작업 spec의 §2~4 (인터페이스, 데이터, 알고리즘)를 코드로 옮김
7. §6 (에러 처리), §7 (동시성), §8 (테스트)로 채움
8. §9에 "구현 자유"로 표시된 부분은 외부 동작을 바꾸지 않는 범위에서만 자기 스타일로 결정
9. §9에 "설계 변경 필수"로 표시된 부분이 모호하면 코드를 우회하지 말고 `final_design_change_request.md`로 처리
```

핵심은: **§9를 보지 않고 결정하지 않는다**. 시니어라도 "이 정도는 알아서"가 적용되는 영역과 "이건 명세를 따라야 한다"가 적용되는 영역의 구분이 다르다.

## 6. 구현 자유 영역 / 설계 변경 필수 영역

각 spec의 §9는 두 그룹으로 항목을 나눈다.

### 구현 자유 (동작 불변 범위)

다음은 구현자가 선택해도 되는 영역이다. 단, 외부 관찰 동작, security posture, retry/timeout, protocol, DB shape, 상태 전이는 바꾸지 않는다.

- 함수/변수 이름 (인터페이스가 박혀 있다면 그 안에서)
- 디렉토리 안의 파일 분할 단위
- 내부 helper 함수의 시그니처
- 자료구조 선택 (Map vs Object, Array vs Set)
- 알고리즘의 구체 구현 디테일 (시그니처와 정책이 박혀 있다면)
- error message 텍스트와 i18n key
- 코드 스타일 (Biome rule 안에서)
- spec-owned test fixture 구성 (`16-test-fixtures-spec.md`)
- inline 주석의 양과 형식
- 라이브러리의 advanced option 사용

### 설계 변경 필수

다음은 절대 코드 레벨에서 임의 변경하지 않는다. 필요하면 설계 변경 요청을 먼저 작성한다.

- **Approval gate 우회 또는 약화** — risk 분류 변경, fingerprint 검증 skip, approval 조건 완화
- **Redaction pattern 누락 또는 약화** — 패턴 제거, threshold 완화, output 출력 확대
- **Foreign key 또는 schema 무결성 약화** — FK 제거, UNIQUE 제거, NOT NULL 완화
- **Env whitelist의 ALLOW 추가** — `DISCORD_TOKEN`/`*_API_KEY` 같은 BLOCK 패턴은 절대 추가/제거 금지. Canonical env allow/block enumeration은 §07 `Child env builder`의 `BLOCK_PATTERNS`와 `ALLOW_BUT_OVERRIDE`가 단일 권위다.
- **Protected branch policy default 완화** — `block` → `block_with_override` 같은 default 변경
- **pi-via-discord invariant 위반 가능성** — child가 Discord와 직접 통신 가능해지는 변경
- **사용자 데이터 자동 폐기** — worktree dirty 상태에서 자동 cleanup, branch 자동 삭제 등
- **Spec에 명세된 정책의 default 값 변경** — config의 default를 코드로 override
- **외부 API의 가정을 변경** — Discord, pi 측 동작 가정에 의문이 들면 검증 후 진행
- **Message ordering / idempotency 약화** — inbox PK 변경, snowflake ordering 변경, catch-up 기준 변경
- **Process lifecycle 약화** — child process tree kill 제거, Windows Job Object / POSIX pgid 비활성화
- **Recovery 정책 변경** — running job 자동 재실행, `failed_create` 자동 삭제, outbox 재시도 방식 변경
- **Natural language command safety 완화** — 부정문/질문문을 destructive command로 해석 가능하게 하는 변경
- **Attachment security default 완화** — archive/svg/binary include 기본값 변경, size limit 확대, redaction skip

설계 변경이 필요한 경우 코드를 우회하지 않고 `final_design_change_request.md`에 "Spec ambiguity: §X.Y" 형태로 변경 요청을 남긴다.

## 7. cross-ref 컨벤션

세 종류의 참조가 등장한다.

### 설계서 참조

`설계서 §10.2`, `§10.2 (설계서)` — pi-via-discord 설계서(`pi_discord_architecture_final_v2.md`)의 절 번호.

### Spec 문서 간 참조

`spec §02.4.3`, `§02 (storage) §4.3` — 이 implementation spec 묶음 안의 문서 번호와 절. 같은 문서 안의 참조는 `§4.3`만 쓴다.

### 코드 참조

`packages/storage/src/db.ts:openDatabase()` — 파일 경로 + 함수/클래스 이름. 줄 번호는 변동성 때문에 피한다.

## 8. 용어집

설계서의 용어를 그대로 따른다. 구현 단계에서 등장하는 추가 용어만 정리한다.

| 용어 | 정의 |
|---|---|
| **parent process** | 사용자가 띄운 `pi-via-discord` 프로세스. Discord gateway 연결, Discord bot lifecycle 보유. |
| **child process** | parent가 spawn한 `pi --mode rpc` subprocess. 한 workspace당 0~1개. |
| **worker** | parent process 안의 비동기 작업 단위(예: inbox processor, job dispatcher). 별도 OS process가 아닌 async task. |
| **session** | pi 본체의 conversation session (JSONL tree). pi-via-discord는 session_id만 추적. |
| **owner** | pairing된 Discord user. parent 1개당 1명. |
| **invariant** | 코드 전체에서 깨지면 안 되는 조건. README와 인접 주석에 명시. |
| **outbox row** | 발신 idempotency를 위한 SQLite row. approval message 생성 등에 사용. |
| **inbox row** | 수신 idempotency를 위한 SQLite row. `discord_message_id`가 PK. |
| **fingerprint** | approval action의 deterministic hash. sha256 hex. |
| **lane** | 메시지 처리 분류 (control / read / mutate). 동시성에 영향. |
| **policy extension** | pi-via-discord가 자체 제작해 child에 `--extension`으로 inject하는 ts 파일. tool_call event 차단을 담당한다. lifecycle은 §07(job-runtime), approval enforcement는 §08(approval)에서 정의한다. |

## 9. 코딩 표준

### TypeScript

- `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`.
- `any` 금지. `unknown` + 명시적 narrow는 허용.
- `as` 타입 단언은 narrowing 후 마지막 수단으로만. 정당화 주석 필수.
- Discord/SQLite/pi의 외부 데이터는 모두 zod로 parse 후 internal type으로.
- 모든 exported function/class는 jsdoc 한 줄 description 필수.

### ESM only

- `"type": "module"` in every package.json.
- `.js` extension required in import paths within source: `import { foo } from './bar.js';`.
- top-level await OK.

### 에러

- 외부 환경(Discord API, file system, child process, network)의 에러는 모두 `BaseError` 상속 클래스로 wrap. raw `Error`나 unknown 던지지 않음.
- 에러 hierarchy:
  ```
  BaseError
  ├─ TransientError      (재시도 가능: rate limit, network blip)
  ├─ PermanentError      (코드/설정/입력 문제: 재시도 무의미)
  ├─ UserDataError       (사용자가 결정해야 함: dirty worktree 등)
  └─ InvariantViolation  (있을 수 없는 일: log 후 crash)
  ```
- `InvariantViolation`은 process exit code 70(`EX_SOFTWARE`)로 종료. 그 외는 retry 또는 user-facing message.

### 비동기

- `setTimeout` 직접 호출 금지. `node:timers/promises`의 `setTimeout`(named: `import { setTimeout as sleep } from 'node:timers/promises'`).
- Timeout 구현은 `AbortController`를 기본으로 사용한다. `Promise.race`를 사용하는 경우에도 winner cleanup을 반드시 수행한다.
- 모든 long-running 작업은 `AbortSignal`을 받는다.

### 로깅

- console.log/error 직접 호출 금지. 모든 로그는 `@pi-via-discord/observability`의 logger를 통과.
- log level: `trace | debug | info | warn | error`. 외부 의존(Discord, pi child)의 raw payload는 `trace` 또는 `debug`에만.
- 사용자 메시지/secret/file content는 logger를 통과해도 별도 redactor를 거친다.

## 10. Runtime validation boundary

외부에서 들어오는 데이터는 boundary에서 한 번만 zod로 parse하고, 내부에서는 parse된 internal type만 사용한다.

| 입력원 | validation 위치 | 원칙 |
|---|---|---|
| Discord gateway / REST payload | `@pi-via-discord/discord` entrypoint | raw payload를 domain event로 변환한 뒤 core에 전달 |
| SQLite row | repository layer | row schema parse 후 domain model 반환 |
| config / env | config loader | startup 시 parse 후 readonly internal config로 변환 |
| child pi output | output parser boundary | structured event schema 우선, 실패 시 fallback parser |
| CLI args | CLI command handler | path/ID/flag normalize 후 service 호출 |
| attachment metadata/content | message pipeline boundary | size/MIME/extension/redaction 검증 후 prompt context로 변환 |

중복 parse는 피한다. 단, trust boundary를 다시 넘는 경우(예: DB에서 나온 JSON을 Discord renderer로 전달)는 해당 boundary의 output schema를 다시 검증할 수 있다.

## 11. Error rendering policy

내부 error hierarchy는 사용자에게 그대로 노출하지 않는다. Discord reply, CLI, log별로 노출 수준을 분리한다.

| Error class | Discord / CLI user-facing message | 로그 |
|---|---|---|
| `TransientError` | 일시적 오류. 재시도 중이거나 다시 시도 가능하다는 짧은 안내 | 원인, retry count, remote status |
| `PermanentError` | 설정/입력 문제와 수정 방법 | stack + sanitized context |
| `UserDataError` | 사용자가 선택해야 할 action 또는 next action | sanitized context |
| `InvariantViolation` | generic failure. 상세는 local log 확인 안내 | full sanitized diagnostic, process exit code 70 |

`InvariantViolation`의 상세 메시지, env key 목록, local path, raw payload는 Discord에 직접 출력하지 않는다. 필요하면 owner DM에도 generic summary만 보낸다.

## 12. Git workflow

이 spec 묶음에 변경이 필요하면:

1. spec 변경 PR을 따로 만든다 (코드 변경과 같은 PR에 섞지 않는다).
2. spec 변경은 reviewer 2명 필수 (의도가 정확하게 반영되는지).
3. spec 변경이 merge된 후에야 그에 의존한 코드 변경 PR을 만든다.
4. 설계서 변경이 필요할 정도로 큰 발견은 별도 issue로 escalate.

최종 설계서 확정 이후에는 구현 편의를 이유로 spec 의미를 암묵적으로 바꾸지 않는다.

- typo, 명백한 오탈자, 코드와 1:1 대응되는 signature 표기 오류는 문서 보정 PR로 처리한다.
- 런타임 동작, schema 무결성, approval/redaction/recovery/security, Discord UX, git cleanup 정책을 바꾸는 변경은 반드시 설계 변경 ADR이 먼저 accept되어야 한다.
- 구현 PR은 accepted spec 또는 accepted ADR을 근거로 해야 하며, 코드에서 새 정책을 선제 도입하지 않는다.
- 외부 API 관찰 결과가 spec과 다르면 구현을 계속 진행하지 않고, `final_design_change_request.md` 양식으로 설계 변경을 먼저 처리한다.

## 13. 빠른 시작 (시니어 onboarding)

```
1. 설계서 §1 ~ §10을 읽는다 (1시간).
2. 99-decisions.md를 훑는다 (15분).
3. 01-project-layout.md를 따라 monorepo를 clone & 빌드한다 (30분).
4. 처음 받는 ticket의 spec 문서 §1~§3을 읽는다 (15분).
5. 그 spec의 §10 cross-ref로 의존 spec을 확인한다 (15분).
6. 구현 시작.
```

전체 묶음을 다 읽을 필요는 없다. 작업할 영역만 깊게 보면 된다.

## 14. 문서 변경 영향

이 문서(00)가 변경되면:

- 모든 spec 문서의 §4 (고정 섹션 의미) 구조와 일관되어야 한다.
- §6 (구현 자유/설계 변경 필수 영역) 변경은 spec 문서들의 §9에도 반영되어야 한다.
- §8 용어집 변경은 설계서 및 다른 spec 문서들의 용어 사용과 일관되어야 한다.
- §10 runtime validation boundary 변경은 각 spec의 인터페이스/데이터 모델 절과 일관되어야 한다.
- §11 error rendering policy 변경은 observability, reply-render, CLI 관련 spec과 일관되어야 한다.
