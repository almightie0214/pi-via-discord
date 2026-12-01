# pi-via-discord

[![CI](https://github.com/almightie0214/pi-via-discord/actions/workflows/build.yml/badge.svg?branch=main&event=push)](https://github.com/almightie0214/pi-via-discord/actions/workflows/build.yml)

*Read this in [English](./README.md).*

각 디스코드 스레드를 **장기간 살아있는 pi 코딩 에이전트 세션**으로 만들어주는
디스코드 봇이다. 각 스레드마다 자체 git worktree를 가지며, 봇이 재시작돼도
메모리가 유지되고, 위험한 도구 호출은 디스코드 안의 승인 버튼으로 통과해야
한다. 명시적으로 협업자를 추가하기 전까지는 단 한 명의 디스코드 사용자에게만
응답한다.

- **워크스페이스마다 pi 하나, 계속 켜진 상태로 유지** — 각 태스크 스레드는
  전용 pi RPC 프로세스를 점유한다. 후속 메시지는 5–10초의 spawn 비용을
  건너뛰고, pi는 그 태스크에 대한 이해를 쌓아온 대화 기록을 그대로 가지고
  있다.
- **봇 재시작 후에도 메모리가 살아남는다** — pi 세션은 JSONL로 디스크에
  쓰이고, 봇은 크래시나 업그레이드 이후에도 같은 세션 ID로 재진입한다.
  오래 걸리는 작업이 컨텍스트를 잃지 않는다.
- **워크스페이스를 가로지르는 메모리 스택** *(선택)* — 세 개의 pi 익스텐션
  (`pi-hermes-memory`, `pi-llm-wiki`, `graphify`) 으로 프로젝트별 위키,
  코드 그래프 인덱스, 구조화된 노트 저장소를 `~/.pi-via-discord/shared/` 아래에
  엮는다. 각 worktree 안의 junction이 그것들을 워크스페이스 안의 로컬
  경로처럼 pi에게 보여준다.
- **태스크마다 git worktree** — 모든 스레드는 프로젝트 메인 브랜치에서
  분기된 자체 브랜치 + worktree를 가져서, 병렬 태스크끼리 서로 밟지 않는다.
- **디스코드 안의 승인 플로우** — `tool_call` 훅이 pi가 시도하는 모든 위험한
  액션(push, force-push, `rm -rf`, …)을 가로채서 스레드에 Approve / Deny
  버튼을 띄운다. Approve면 진행, Deny면 pi가 차단됐다는 걸 알고 대안을 찾는다.
- **신뢰된 프로젝트 존** — `/safe-path add` 로 pi가 매번 묻지 않고 편집할 수
  있는 디렉토리를 선언한다. 실제 코드를 만지는 동안 승인 요청에 파묻히지
  않게 해준다.
- **복구에 안전한 설계** — 봇 상태는 SQLite + git worktree에 살고, 프로세스
  메모리에 쌓이지 않는다. 잡 도중에 크래시가 나도 다음 시작 때 깔끔하게
  재생된다.
- **기본은 오너 한 명** — 봇은 한 명의 디스코드 사용자에게만 응답한다.
  협업자 (viewer / contributor) 는 슬래시 커맨드나 CLI로 명시적으로 추가한다.

문제 해결은 [TROUBLESHOOTING.md](./TROUBLESHOOTING.md),
개발 환경 셋업은 [CONTRIBUTING.md](./CONTRIBUTING.md) 참고.

---

## 동작 원리

### 워크스페이스마다 하나, 오래 사는 pi

`/task start` 를 실행하면 봇이 디스코드 스레드, git worktree, SQLite 안의
*워크스페이스* 레코드를 만든다. 그 스레드에 첫 메시지를 보내면 해당
worktree에 묶인 `pi --mode rpc` 자식 프로세스가 spawn된다. 자식은 pi가
응답을 마친 뒤에도 살아있으므로, 후속 메시지는 같은 프로세스로 들어가서
pi는 이전 답변을 만들 때 가졌던 대화 기록을 그대로 유지한다.

워크스페이스 풀이 워크스페이스당 pi 하나를 추적한다. `runtime.piIdleKillMs`
(기본 4시간) 동안 활동이 없으면 메모리를 위해 자식을 죽인다. 다음 메시지가
들어오면 pi를 `--session <id>` 로 다시 spawn해서 JSONL에서 이어받는다 —
kill을 통해서도 컨텍스트는 보존된다.

같은 resume 메커니즘이 봇 재시작도 다룬다. 봇을 끄고 다시 켜도, 스레드의
다음 메시지는 pi가 멈춘 지점부터 정확히 이어진다.

### 메모리 스택 (선택, 추천)

세 개의 pi 익스텐션을 설치하면 pi가 모든 워크스페이스와 태스크를 가로질러
지속적인 메모리를 가지게 된다:

| 익스텐션 | 저장하는 것 | 스코프 |
|---|---|---|
| [`pi-hermes-memory`](https://www.npmjs.com/package/pi-hermes-memory) | 구조화된 노트 저장소 (태그 달린 key/value) | 워크스페이스 가로지름 (전역) |
| [`pi-llm-wiki`](https://www.npmjs.com/package/pi-llm-wiki) | 마크다운 위키 페이지 + 링크 | **프로젝트별** |
| [`graphifyy`](https://pypi.org/project/graphifyy/) (pi 스킬 — 설치하면 `graphify` 바이너리로 노출됨) | 코드 그래프 인덱스 (함수, 호출자, 의존성) | **프로젝트별** |

봇은 이렇게 배선한다:
- **Hermes** 는 `~/.pi-via-discord/shared/hermes-memory/` 에 쓴다 — 모든 프로젝트
  공통의 전역 저장소다.
- **Wiki** 는 `~/.pi-via-discord/shared/wiki/<projectId>/` 에 쓴다 — 페이지는
  만들어진 프로젝트 안에서만 보인다. 프로젝트 A에서 만든 "Bot Memory Stack"
  페이지는 프로젝트 B에서 안 보인다.
- **Graphify** 는 `~/.pi-via-discord/shared/graphify-out/<projectId>/` 에 쓴다 —
  같은 프로젝트별 네임스페이싱.

각 worktree 안에서 봇은 파일시스템 junction (`shared/wiki`,
`shared/graphify-out`, `memory/`) 을 만들어서 알맞은 프로젝트별 디렉토리를
가리키게 한다. 그래서 pi는 그것들을 작업 디렉토리 안의 상대 경로처럼 본다.
태스크마다 복사할 필요도, 익스텐션 재설정도 없다.

설정 방법은 아래 [메모리 스택 설치](#메모리-스택-설치-선택) 섹션.

### 승인 모델

pi LLM이 시도하는 모든 도구 호출은 `pi-via-discord-policy.ts` 의 `tool_call`
훅을 거친다. 훅이 액션을 분류한다:

- **저위험** (읽기 전용: `read`, `git_status`, `git_diff`, 위키 `_search`,
  …) — 자동 승인.
- **메모리 네임스페이스** (위키/hermes 쓰기를 위한 `memory.*`, 메모리 존
  안의 bash) — 자동 승인.
- **등록된 safe path 안** — 자동 승인.
- **`/project bind create:true` 로 만든 프로젝트 repo 안** — 자동 승인
  (봇이 그 디렉토리를 만들었고, 사용자가 opt-in했다).
- **위 어디에도 해당 안되는 경우** — 봇이 Approve / Deny 버튼을 띄운다.
  pi는 응답이 올 때까지 멈춰있다. 반복되는 액션은 `/approval grant` 로 미리
  승인 가능.
- **항상 묻는 액션** (보호 브랜치에 push, force-push, `rm -rf`, 브랜치
  삭제) — safe-path 안에 있든 말든 매번 묻는다.

`/safe-path add path:./src` 로 코드 디렉토리를 등록하면 그 안의 pi의
`fs.edit`/`fs.write`/`fs.read` 가 프롬프트를 건너뛴다. 한 번 승인하고
끝낸다, 200번 승인 안한다.

### 세션 분기

pi 세션은 `~/.pi-via-discord/pi-sessions/<workspaceId>/` 의 JSONL 파일들이다.
봇이 슬래시 커맨드로 그 트리를 노출한다:

- `/pi tree` — 이 워크스페이스의 세션 목록을 id, 첫 user 프롬프트, 마지막
  수정 시각과 함께 보여준다. 현재 세션은 `← current` 로 표시.
- `/pi branch [from:<id>]` — `<id>` (기본값: 현재) 로부터 메모리를 이어받는
  새 세션을 시작한다. 원래 대화를 잃지 않고 다른 계획을 탐색할 때 쓴다.
- `/pi clone` — 현재 세션을 복제한다.
- `/pi new` — 새로 시작 (pi의 컨텍스트에서 메모리가 떨어지지만, 디스크의
  JSONL은 보존됨).

`/pi tree` 가 메뉴, `/pi branch from:<id>` 가 분기점이다.

---

## 사전 요구사항

- **Node.js** `>=20.18.0 <25` (LTS 20 / 22 / 24; nvm 사용 권장: `nvm install`)
- **npm** `>=10 <12` (Node 20에 번들)
- **git** `>=2.30` — 봇이 repo에서 worktree를 만든다
- **pi 코딩 에이전트** `>=0.74.0` (RPC 모드 필수) — 설치 방법은 자유. 봇의
  resolver가 (1) `PI_COMMAND` 환경변수, (2) `PATH` 상의 `pi`, (3) npm 글로벌
  `bin/pi` 순서로 찾는다.
  ```bash
  # 공식 인스톨러
  curl -fsSL https://pi.dev/install.sh | sh
  # 또는 npm
  npm install -g @earendil-works/pi-coding-agent
  ```
  `pi-via-discord start` 를 돌릴 쉘에서 `pi --version` 으로 확인.
- **디스코드 애플리케이션 + 봇 유저** — [디스코드 앱 만들기](#디스코드-앱-만들기) 참고.

**Windows 11** 과 **POSIX (Linux / macOS)** 에서 검증됨. Windows에서는 봇이
자식 PATH 앞에 Git for Windows의 `bash` 를 자동으로 넣어준다 (WSL 없이도 pi의
bash 도구가 동작한다).

## 디스코드 앱 만들기

1. [디스코드 개발자 포털](https://discord.com/developers/applications) 에서
   **New Application** 클릭.
2. **Bot** 에서 **Reset Token** 으로 봇 토큰 받기. **복사해두기** — 다시
   안 보여준다.
3. **Bot → Privileged Gateway Intents** 에서 다음 활성화:
   - **Message Content Intent** (스레드 메시지 읽기)
   - **Server Members Intent** (멘션을 user ID로 매핑)
4. **OAuth2 → URL Generator** 에서 스코프 `bot`, `applications.commands`
   선택. 봇 권한은 최소 권한으로:
   - View Channels, Send Messages, Send Messages in Threads, Read Message
     History, Create Public Threads, Create Private Threads
     (`/task start private:true` 쓸 때만), Manage Threads, Embed Links.

   또는 권한 정수 `395137076224` 로 직접 URL 만들기:
   `https://discord.com/api/oauth2/authorize?client_id=<APPLICATION_ID>&permissions=395137076224&scope=bot%20applications.commands`
5. 생성된 URL을 열어서 봇을 서버에 초대.
6. **General Information** 에서 **Application ID** 복사.

## pi-via-discord 설치

```bash
git clone https://github.com/almightie0214/pi-via-discord.git
cd pi-via-discord
npm install
npm run build
```

전역 `pi-via-discord` 바이너리를 `PATH` 에 두려면:

```bash
cd packages/cli
npm link
```

## 메모리 스택 설치 (선택)

pi가 태스크들을 가로질러 기억하길 원하면 pi 옆에 같이 설치. 단일 세션 용도면
스킵 가능.

```bash
# hermes-memory + llm-wiki (npm 패키지 pi 익스텐션)
npm install -g pi-hermes-memory pi-llm-wiki
pi install npm:pi-hermes-memory
pi install npm:pi-llm-wiki

# graphify (Python pi 스킬 — PyPI 이름은 y 두 개 짜리 `graphifyy`,
# 설치되는 실행 파일은 `graphify`)
uv tool install graphifyy    # 또는: pipx install graphifyy / pip install --user graphifyy
graphify install --platform pi
```

그리고 pi-via-discord에 로드하라고 알려준다 — 환경변수든 설정 파일이든 (env가
우선):

```bash
# .env
PI_VIA_DISCORD_USER_EXTENSIONS=pi-hermes-memory,pi-llm-wiki
PI_VIA_DISCORD_USER_SKILLS=graphify
```

bootstrap이 각 이름을 설치 위치로 resolve해서 모든 pi 자식에 `--extension
<abs>` / `--skill <abs>` 로 전달한다. 위키/graphify의 프로젝트별 네임
스페이싱과 worktree 안의 junction은 자동으로 처리된다.

## 환경 설정

repo에 모든 키가 필수/권장/선택으로 그룹화된 [`.env.example`](./.env.example)
이 포함돼 있다. 인라인 주석으로 각 키 설명도 적혀있음. 한 번만 복사해서 실제
값 채우면 된다:

```bash
cp .env.example .env
# 그 다음 .env 에 DISCORD_TOKEN, DISCORD_APPLICATION_ID,
# PI_VIA_DISCORD_OWNER_USER_ID, … 채워넣기
```

`.env` 는 git-ignored — 값 채운 파일 커밋 금지.

최소 환경변수:

| 변수 | 필수 | 설명 |
|---|---|---|
| `DISCORD_TOKEN` | 예 | 개발자 포털에서 받은 봇 토큰. |
| `DISCORD_APPLICATION_ID` | 예 | 애플리케이션 snowflake (17~20 자리). |
| `PI_VIA_DISCORD_HOME` | 권장 | SQLite, worktree, 세션, shared 메모리가 사는 곳. 기본값 `~/.pi-via-discord`. |
| `PI_VIA_DISCORD_OWNER_USER_ID` | 선택 | 사용자의 디스코드 user snowflake. 설정하면 첫 시작 때 자동으로 페어링한다. |

선택 fine-tuning:

| 변수 | 설명 |
|---|---|
| `PI_COMMAND` | `pi` 바이너리의 절대 경로. 기본값: `PATH` 검색 → npm 글로벌. |
| `PI_VIA_DISCORD_USER_EXTENSIONS` | 로드할 pi 익스텐션 패키지 이름 CSV (메모리 스택). |
| `PI_VIA_DISCORD_USER_SKILLS` | 로드할 pi 스킬 이름 CSV (예: `graphify`). |
| `PI_VIA_DISCORD_PROVIDER_ENV_ALLOW` | pi 자식에 전달할 provider env key (예: `OPENAI_API_KEY`) CSV. 기본: 차단. |
| `PI_VIA_DISCORD_CHILD_ENV_EXTRA_ALLOW` | pi 자식에 전달할 추가 env key CSV. |
| `PI_VIA_DISCORD_PROTECTED_BRANCHES` | push/force-push 부터 보호되는 브랜치 이름 CSV (기본: `main,master`). |
| `PI_VIA_DISCORD_LOG_LEVEL` | `trace` / `debug` / `info` (기본) / `warn` / `error` / `fatal`. |
| `PI_VIA_DISCORD_LOG_QUIET` | `1` / `true` — stdout 억제 (파일에는 계속 기록). |
| `PI_VIA_DISCORD_LOG_RAW` | `1` / `true` — stdout 에 raw JSON (기본: 한 줄 pretty 포맷). |

환경변수가 없는 설정값 (JSON/yaml 설정 파일을 만들거나 기본값 수용):
`runtime.piIdleKillMs` (4시간), `platform.mode` (`windows-native` / `wsl` /
`posix`), `pi.thinking`, `pi.model`, `approval.timeouts` 등. 전체 목록은
[`packages/config/src/schema.ts`](./packages/config/src/schema.ts) 참고.

`.env` 예시:

```env
DISCORD_TOKEN=MTAxxxxxxxxxxxxxxxxxxxxx.GxxxxXxx
DISCORD_APPLICATION_ID=111111111111111111
PI_VIA_DISCORD_HOME=/home/me/.pi-via-discord
PI_VIA_DISCORD_OWNER_USER_ID=999999999999999999
PI_VIA_DISCORD_USER_EXTENSIONS=pi-hermes-memory,pi-llm-wiki
PI_VIA_DISCORD_USER_SKILLS=graphify
```

## 첫 시작

```bash
pi-via-discord start
```

이렇게 나와야 한다:

```
pi-via-discord start: configuration validated
  paths.home:            /home/me/.pi-via-discord
  discord.applicationId: 111111111111111111
pi-via-discord ready=true.
```

**`PI_VIA_DISCORD_OWNER_USER_ID` 가 설정 안된 경우:**

```
pi-via-discord ready=false — pairing wait mode. Owner must run /pair from DM.
```

DM으로 페어링:
```bash
pi-via-discord status      # 6글자짜리 새 페어링 코드를 출력
```
디스코드에서 봇에 DM으로 `/pair <code>` 보내기. 봇이
`Paired as owner (<your-id>)` 라고 답하고 즉시 ready 상태가 된다.

또는 CLI에서 바로 (디스코드 라운드트립 없이):
```bash
pi-via-discord set-owner --user-id <디스코드-user-snowflake>
```

디스코드 user ID 얻는 법: **Settings → Advanced → Developer Mode → ON**, 그
다음 자기 이름 우클릭 → **Copy User ID**.

## 채널에 프로젝트 바인딩

pi를 굴리고 싶은 채널 안에서:

```
/project bind repo:/path/to/your/repo
```

옵션:
- `name` — 친근한 프로젝트 이름 (기본: repo 디렉토리 이름에서 추출).
- `remote` — 표준 git 원격 (기본: `origin`).
- `skip-validation:true` — 원격 없는 로컬 전용 repo용.
- `create:true` — 디렉토리가 없으면 만든다. 슬래시/역슬래시/드라이브 문자 없는
  bare 이름과 같이 쓰면 봇이 새 repo를 `<PI_VIA_DISCORD_HOME>/workspaces/<name>/`
  아래에 두고, `git init` 한 뒤, 그 경로를 safe zone으로 자동 등록한다.
  임시 프로젝트에 좋다:

  ```
  /project bind repo:my-experiment create:true
  ```

봇은 경로가 git repo인지 확인하고, SQLite에 등록하고, 프로젝트 id를 출력한다.
`/project list`, `/project status`, `/project unbind`, `/project move` 로
관리.

## 봇 사용하기

바인딩된 채널에서:

```
/task start slug:fix-login
```

봇이 스레드와 프로젝트 메인 브랜치에서 분기된 git worktree를 만든다. 스레드
안에서는 pi와 직접 대화한다 — 슬래시 커맨드가 아닌 모든 메시지는 LLM이
실행하는 프롬프트다.

pi가 위험한 도구를 시도하면 Approve / Deny 버튼이 나타난다. Approve면 진행,
Deny면 pi가 차단을 본다. pi가 생성하는 동안 봇은 답장을 인라인 편집한다.
완료되면 메시지가 더 이상 자동 업데이트되지 않는다.

`/git status`, `/git diff`, `/git log` 로 디스코드 안에서 worktree를 검사.
코딩 세션 초반에 `/safe-path add path:./src` 로 코드 디렉토리를 등록해서
승인 폭주를 막는 게 좋다.

끝나면:

```
/task close                # 스레드 archive; 선택적으로 worktree + 브랜치 제거
```

스레드를 디스코드 UI에서 직접 삭제해도 cleanup이 발동한다 — 봇이
`ThreadDelete` 를 감지해서 자기 쪽 worktree + 브랜치를 제거한다.

### 메모리 & 세션 컨트롤

| 커맨드 | 용도 |
|---|---|
| `/pi tree` | 이 워크스페이스의 세션을 첫 프롬프트 + 타임스탬프와 함께 나열. |
| `/pi branch [from:<id>]` | `<id>` (기본: 현재) 에서 메모리 이어받은 새 세션. |
| `/pi clone` | 현재 세션을 복제. |
| `/pi new` | 새로 시작 (pi의 컨텍스트에서 메모리 떨어짐). |
| `/pi rename name:<text>` | 현재 세션 이름 변경. |
| `/pi stats` | 토큰 사용량 + 메시지 수. |
| `/pi compact [instructions:<text>]` | 긴 세션의 컨텍스트를 수동으로 압축. |
| `/pi models` | 사용 가능한 모델 목록. |
| `/pi model provider:<p> model-id:<m>` | 모델 전환. |
| `/pi thinking level:<low\|medium\|high>` | 추론 깊이 설정. |
| `/pi cancel` | 활성 잡 중지. |

### Safe path

| 커맨드 | 용도 |
|---|---|
| `/safe-path add path:<path>` | pi가 매번 묻지 않고 편집할 수 있는 경로 등록. |
| `/safe-path list` | 이 프로젝트의 등록된 safe path 보기. |
| `/safe-path remove path:<path>` | safe path 제거. |

경로는 절대 경로든 worktree 상대 경로든 OK (예: `./src`, `packages/foo/`,
`/abs/path`). 스코프는 프로젝트별 — 한 프로젝트 안의 모든 스레드가 allowlist
를 공유한다.

### 진단

| 커맨드 | 용도 |
|---|---|
| `/pwd` | 모든 resolved 파일시스템 경로 표시 (home, db, worktree, shared root, 현재 프로젝트의 repo + worktree). |
| `/logs lines:<n>` | 이 워크스페이스의 최근 로그 라인 tail (n ≤ 200). |
| `/info` | 봇 페어링 상태, application id, 협업자 수. |

### 그 외 슬래시 커맨드

| 커맨드 | 용도 |
|---|---|
| `/pair code:<code>` | (DM 전용) 페어링 코드로 오너십 주장. |
| `/project bind` / `unbind` / `move` / `list` / `status` | 채널 ↔ repo 바인딩. |
| `/task start` / `close` / `reset` / `list` | 워크스페이스 + worktree 라이프사이클. |
| `/git diff` / `status` / `log` | 워크스페이스 worktree 검사. |
| `/approval grant` / `revoke` / `list-grants` / `history` | 반복 액션 사전 승인. |
| `/guild allow` / `revoke` / `list` | 길드 allow-list (오너 전용). |
| `/collaborator add` / `remove` / `list` | 비-오너 사용자 관리. |
| `/help` | 간단한 사용법 안내. |

## 운영자 CLI 레퍼런스

```
pi-via-discord start                                       봇 실행.

pi-via-discord set-owner --user-id <id> [--force]          페어링 (또는 재페어링).
pi-via-discord reset-pair --confirm                        오너 초기화, 길드 + 협업자는 유지.
pi-via-discord hard-reset --confirm                        모든 것 초기화.

pi-via-discord allow-guild --guild-id <id>                 길드를 whitelist에 추가.
pi-via-discord revoke-guild --guild-id <id>                길드를 whitelist에서 제거.
pi-via-discord list-guilds                                 길드 whitelist 출력.

pi-via-discord add-collaborator --user-id <id> --role <viewer|contributor> [--note <text>]
pi-via-discord remove-collaborator --user-id <id>
pi-via-discord list-collaborators

pi-via-discord status [--json]                             페어링 상태 출력.

pi-via-discord --version | --help
```

## 데이터 레이아웃

```
~/.pi-via-discord/
├─ pi-via-discord.sqlite                 봇 상태 — 페어링, 프로젝트, 워크스페이스, 잡, safe path.
├─ pi-child-home/                    pi 자식의 HOME. 시작할 때마다 재생성.
│   └─ .pi/agent/
│       ├─ auth.json                 실제 ~/.pi/agent/auth.json 에서 미러링.
│       ├─ multi-auth.json           미러링.
│       ├─ settings.json             미러링 (npm 설치된 pi 익스텐션 목록).
│       ├─ skills/                   미러링된 auto-discovery 디렉토리.
│       ├─ prompt-templates/         미러링.
│       └─ hermes-memory-config.json 봇이 작성: memoryDir 을 ~/.pi-via-discord/shared/hermes-memory/ 로.
├─ pi-sessions/<wsId>/                pi 세션 JSONL 파일들. `/pi tree` 가 여기서 읽는다.
├─ worktrees/<wsId>/                  봇이 태스크마다 만드는 git worktree.
│   ├─ shared/wiki/                   (junction → ~/.pi-via-discord/shared/wiki/<projectId>/)
│   └─ shared/graphify-out/           (junction → ~/.pi-via-discord/shared/graphify-out/<projectId>/)
├─ workspaces/                        `/project bind create:true <bare-name>` 으로 자동 생성된 프로젝트 repo.
├─ shared/
│   ├─ hermes-memory/                 워크스페이스를 가로지르는 구조화 노트 저장소.
│   ├─ wiki/<projectId>/              프로젝트별 위키 페이지.
│   └─ graphify-out/<projectId>/      프로젝트별 코드 그래프 인덱스.
├─ quarantine/                        실패한/위험한 worktree 가 격리된 곳.
└─ logs/
    ├─ pi-via-discord.log                 루트 봇 로그 (rotate, 16 MiB × 5).
    └─ <wsId>/<jobId>.log             잡별 로그 (pi 자식 실행마다 파일 하나).
```

봇이 멈춘 상태에서 안전하게 지울 수 있는 것: `pi-child-home/` (다음 시작에서
재생성), 닫힌 워크스페이스의 `worktrees/<wsId>/`, `quarantine/`. 공장 초기화
의도가 아니면 `pi-via-discord.sqlite` 는 건드리지 말 것. 메모리 전체를 날리는
의도가 아니면 `shared/` 도 건드리지 말 것.

## 보안 모델

- **기본은 오너 한 명** — 처음에는 디스코드 사용자 한 명만 페어링한다. 다른
  사람은 `/collaborator add` 로 명시적으로 추가 (viewer / contributor).
- **pi 자식을 위한 미러된 HOME** — 봇은 매 pi 자식마다 `HOME`/`USERPROFILE` 을
  부모가 관리하는 `pi-child-home/` 으로 설정한다. 실제 `~/.pi/agent/` 는 매
  부팅마다 자식 HOME 으로 **복사**된다 (auth 파일, `settings.json`,
  `skills/`, `prompt-templates/`) — 공유가 아니므로 자식이 글로벌 설정에
  쓰기 못한다. 익스텐션은 `npm root -g` (시스템 전역, HOME 비종속) 로
  resolve된다 — 사용자가 `pi install` 한 것만 로드된다. pi는 시작 surface 를
  최소화하기 위해 `--offline --no-themes --no-context-files` 로 spawn 된다.
- **Provider env 는 명시적 opt-in** — `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`
  등은 pi 자식 env에서 기본적으로 제거된다. 키마다
  `PI_VIA_DISCORD_PROVIDER_ENV_ALLOW` 로 opt-in.
- **보호 브랜치** — `main`/`master` (`PI_VIA_DISCORD_PROTECTED_BRANCHES` 로 설정
  가능) 는 명시 승인 없이는 push 불가, force-push 는 무조건 매번 묻는다.
- **신뢰된 프로젝트 존** — `/safe-path` 는 프로젝트별이고 SQLite에 저장된다.
  safe path는 그 안의 `fs.edit` / `fs.write` / `fs.read` 와 *그 경로만*
  타게팅하는 bash 커맨드를 자동 승인한다. 항상 묻는 액션 (파괴적 bash, 보호
  브랜치 push, 브랜치 삭제) 은 safe-path 와 무관하게 그대로 묻는다.
- **메모리 네임스페이스 자동 승인** — `wiki_*`, `memory_*`, hermes 도구
  호출, `pi-child-home/memory/` 나 `shared/wiki/` 만 만지는 bash 커맨드는
  자동 승인된다. pi가 승인 인터럽트 없이 노트를 적을 수 있게 해주는 부분.
- **감사 로그** — 모든 상태 전이는 source/actor 태그와 함께 SQLite에 기록.
  아무 SQLite 리더로든 검사 가능.

## 24시간 서비스로 운영 (PM2)

repo 에 [`ecosystem.config.cjs`](./ecosystem.config.cjs) 가 포함돼 있어.
single-process, 자동 재시작, 1 GiB 메모리 상한, 로그는
`~/.pi-via-discord/logs/pm2/` 아래. `cwd` 가 설정 파일 위치로 잡혀서
`.env` 자동 로드.

```bash
npm install -g pm2
pm2 start ecosystem.config.cjs
pm2 save                          # boot resurrection 을 위해 영속화
pm2 logs pi-via-discord            # 라이브 tail
pm2 status                         # 상태 + 메모리
```

**Windows 부팅 자동시작** — PM2 자체는 service 등록 안 됨.
[`pm2-installer`](https://github.com/jessety/pm2-installer) 와 같이:

```powershell
npm install -g pm2-installer
# 관리자 PowerShell 에서:
pm2-installer install
# prompt에서 "사용자 계정으로 실행" 선택 — PM2가 운영자의 npm-global /
# ~/.pi/agent 를 공유해야 `pi update` 가 동작
```

**Linux / macOS 부팅 자동시작**:

```bash
pm2 startup       # sudo 명령 출력 → 그걸 실행
pm2 save
```

셋업 후 코드 업데이트는 디스코드에서:

```
/admin self-update     # 봇이 pull, rebuild, exit 0 → PM2가 다시 띄움
/admin pi-update       # `pi update` + idle child 회수 + 활성은 큐
```

## 더 읽을거리

- [TROUBLESHOOTING.md](./TROUBLESHOOTING.md) — 흔한 부팅/런타임 이슈.
- [docs/00-overview.md](./docs/00-overview.md) — 시스템 개요.
- [docs/07-job-runtime-spec.md](./docs/07-job-runtime-spec.md) — pi 자식 런타임, RPC, 익스텐션 격리.
- [docs/08-approval-spec.md](./docs/08-approval-spec.md) — 승인 플로우 + 위험도 분류기.
- [docs/14-recovery-spec.md](./docs/14-recovery-spec.md) — 복구 계약.

## 라이선스

MIT.
