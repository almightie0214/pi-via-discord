# 13 — Platform Adapter

이 문서는 OS별 차이를 흡수하는 PlatformAdapter 계층의 명세다. 다른 모든 도메인 패키지는 OS-specific 코드를 직접 호출하지 않고 이 계층을 통과한다.

## 1. 책임 범위

PlatformAdapter는 다음을 한다.

- child process 시작/종료 (process tree 단위 kill 포함).
- process liveness 확인 (PID 재사용에 강건한 start time 비교).
- 파일 경로 정규화 (Windows long path, UNC, drive letter casing 등).
- repo path 비교 (case-insensitive on Windows/macOS, sensitive on Linux).
- pi binary resolution과 결과 캐싱.
- OS별 environment injection (locale, PATH, code page 등).
- antivirus/file lock으로 인한 transient I/O 오류 retry.
- POSIX setsid + pgid kill / Windows Job Object의 추상화.

PlatformAdapter는 다음을 하지 않는다.

- 비즈니스 로직 (job lifecycle, approval 등). 그건 도메인 패키지 책임.
- file locking — `proper-lockfile` 직접 사용 (spec §02).
- network I/O — Discord, pi 모두 자기 라이브러리 사용.

## 2. 인터페이스 정의

`packages/platform/src/index.ts`:

```typescript
export type PlatformId = "win32" | "linux" | "darwin" | "wsl";

export interface PlatformAdapter {
  readonly id: PlatformId;
  readonly nodeVersion: string;
  readonly osRelease: string;
  readonly isWsl: boolean;

  // Process lifecycle
  spawnChild(opts: SpawnOptions): Promise<ManagedChild>;
  killProcessTree(handle: ProcessHandle, signal: KillSignal): Promise<KillResult>;
  isProcessAlive(handle: ProcessHandle): Promise<boolean>;
  getProcessStartTime(pid: number): Promise<bigint | null>;

  // Path
  resolvePath(p: string): string;
  normalizeRepoPath(p: string): string;
  pathsEqual(a: string, b: string): boolean;
  toPosixPath(p: string): string;
  toLongPathIfNeeded(p: string): string;

  // Pi binary
  resolvePiBinary(opts: PiResolveOptions): Promise<ResolvedPiBinary>;

  // Environment
  buildChildEnv(opts: BuildEnvOptions): NodeJS.ProcessEnv;

  // Antivirus / transient I/O
  retryIO<T>(op: () => Promise<T>, opts?: RetryIOOptions): Promise<T>;

  // Long path support
  isLongPathEnabled(): Promise<boolean>;
}

export interface SpawnOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio?: "pipe" | "inherit" | StdioConfig;
  detach?: boolean;          // POSIX: setsid, Windows: DETACHED_PROCESS not used
  jobName?: string;          // Windows Job Object name; informational
  abortSignal?: AbortSignal;
}

export interface StdioConfig {
  stdin: "pipe" | "ignore" | "inherit";
  stdout: "pipe" | "ignore" | "inherit";
  stderr: "pipe" | "ignore" | "inherit";
}

export interface ManagedChild {
  readonly pid: number;
  readonly startTime: bigint;            // ns since boot or epoch (platform-specific origin)
  readonly handle: ProcessHandle;        // opaque, for killProcessTree
  readonly processHandle: ProcessHandle; // §07 JobRuntime compatibility alias. handle과 동일 객체.
  readonly stdin: NodeJS.WritableStream | null;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  exit: Promise<ExitInfo>;
  detach(): void;                        // remove parent reference (unref)
}

export interface ProcessHandle {
  readonly pid: number;
  readonly startTime: bigint;
  readonly platformData: unknown;        // Win32 supervisor/job metadata or POSIX pgid
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  killedByUs: boolean;
  durationMs: number;
}

export type KillSignal = "graceful" | "force";

export interface KillResult {
  attempted: number;
  killed: number;
  remaining: number;
  durationMs: number;
}

export interface PiResolveOptions {
  configured?: string;            // 사용자 명시
  allowNpx?: boolean;             // npx fallback
  cacheKey: string;               // 통상 'global'
}

export interface ResolvedPiBinary {
  command: string;                // 절대 경로 또는 'npx'
  args: readonly string[];        // npx 사용 시 prefix args
  version: string;                // semver
  source: "configured" | "path" | "npm-global" | "npx-fallback";
}

export interface BuildEnvOptions {
  baseEnv: NodeJS.ProcessEnv;     // 기본 시작점 (보통 빈 객체 또는 ALLOW set만)
  inject: Record<string, string>;
  preservePath: boolean;
  injectLocale: boolean;
}

export interface RetryIOOptions {
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  jitter?: boolean;
  retryableErrnos?: readonly string[];
}

export function getPlatformAdapter(): PlatformAdapter;
export function createAdapter(id: PlatformId): PlatformAdapter;
```

기본 export는 singleton `getPlatformAdapter()` — 한 process에 한 adapter. `createAdapter()`는 테스트용 (fake/specific id 강제).

### Adapter 분기

```typescript
export function detectPlatform(): PlatformId {
  if (process.platform === "win32") return "win32";
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "linux") {
    // WSL detection: /proc/version contains "microsoft" or "WSL"
    try {
      const release = readFileSync("/proc/version", "utf8").toLowerCase();
      if (release.includes("microsoft") || release.includes("wsl")) return "wsl";
    } catch { /* fall through */ }
    return "linux";
  }
  throw new InvariantViolation(`Unsupported platform: ${process.platform}`);
}
```

WSL은 Linux 기반이지만 Windows host 경로(`/mnt/c/...`)를 다룰 가능성이 있어 별도 분기. WSL에서 `\\?\` long path는 무관.

## 3. 데이터 모델

이 패키지는 SQLite를 직접 쓰지 않는다. pi binary resolution 결과도 settings에 영구 저장하지 않는다. ADR-013 기준으로 `resolvePiBinary()` 결과는 PlatformAdapter instance의 in-memory cache만 사용한다. DB backup을 다른 머신에 복원했을 때 오래된 절대 경로가 재사용되는 문제를 피하기 위해서다.

필요 시 runtime cache를 둘 수 있지만, 그 경우에도 `device_id`/`host_fingerprint` scoped cache여야 하며 settings source of truth가 되어서는 안 된다.

in-memory:

```typescript
interface ProcessTreeNode {
  pid: number;
  startTime: bigint;
  children: ProcessTreeNode[];
}
```

(Windows에서 Job Object 사용 시는 노드 추적 불필요 — Job이 자식을 자동 포함.)

## 4. 알고리즘

### 4.1 spawnChild

```typescript
async spawnChild(opts: SpawnOptions): Promise<ManagedChild> {
  // 1. resolvePath(opts.cwd) 검증, 디렉토리 존재 확인
  // 2. opts.command 절대 경로화 (resolvePiBinary 결과 받은 경우 이미 절대)
  // 3. buildChildEnv로 env 최종화
  // 4. POSIX: execa(command, args, { shell:false, detached:true, cleanup:false, forceKillAfterDelay:false })
  // 5. Windows: create control named pipe, write WinSupervisorSpawnSpec JSON, spawn pi-via-discord-win-supervisor.exe,
  //    wait for ready frame, and expose supervisor-proxied child stdio as ManagedChild stdio
  // 6. POSIX: pgid = child.pid 기록
  //    Windows: WinSupervisorHandle(supervisorPid, childPid, controlPipeName, jobName) 기록
  // 7. ProcessHandle 구성
  // 8. ManagedChild 반환
}
```

**POSIX detail**:

- `detached: true` → child가 새 process group의 leader. `kill(-pid, sig)`로 group 전체 kill 가능.
- `unref()`는 호출하지 않음 — parent가 child의 stdout/stderr를 읽어야 하므로.
- `PR_SET_PDEATHSIG`은 Linux 한정, Node에서 직접 호출 어려움 — child가 자체적으로 parent 감지 (pi가 stdin EOF로 감지).

**Windows detail**:

- Windows는 process tree 단위 kill을 Win32 Job Object supervisor로 구현한다. `taskkill`은 정상 경로가 아니다.
- parent Node process는 bundled `pi-via-discord-win-supervisor.exe`를 직접 spawn한다. supervisor가 실제 pi child를 spawn하고 Job Object에 assign한다.
- supervisor는 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`를 설정한다. cancel/timeout/recovery 시 parent가 supervisor에게 stop 명령을 보내고, deadline 초과 시 supervisor process를 종료하여 Job handle close를 유도한다.
- parent crash 시에도 supervisor는 parent liveness monitor를 통해 parent pipe EOF를 감지하고 Job handle을 close한다. 이 경로가 child-of-child cleanup의 핵심 보장이다.
- `ManagedChild.pid`는 논리 child인 pi process PID다. `ManagedChild.stdout/stderr/stdin`은 supervisor가 pi child로 proxy한 stream이다. `ManagedChild.exit`은 supervisor가 보고한 child exit 결과를 따른다.
- `ManagedChild.processHandle`은 POSIX에서는 pgid, Windows에서는 `WinSupervisorHandle` metadata를 숨기는 opaque handle이다.

### 4.1.1 Windows supervisor native implementation

Windows supervisor는 구현 선택지가 아니라 필수 산출물이다. 구현자는 아래 프로토콜과 lifecycle을 그대로 구현한다. 중요한 원칙은 **child stdout/stderr/stdin을 절대 control protocol과 섞지 않는 것**이다. pi runtime은 stdout을 RPC/event stream으로 사용할 수 있으므로 control frame을 stdout에 multiplex하면 안 된다.

**Source location**:

```txt
packages/platform/native/win-supervisor/
  go.mod                                # Go native helper module. Rust/Cargo는 사용하지 않는다.
  cmd/pi-via-discord-win-supervisor/main.go
  internal/protocol/*.go
  internal/winjob/*_windows.go
  README.md
```

Native supervisor 구현 언어는 Go로 확정한다. 이유는 Windows 전용 단일 실행 파일을 만들 수 있고, Node ABI/native addon을 피하며, Rust ownership/lifetime 설계 부담을 이 프로젝트 구현 범위에 추가하지 않기 위해서다. Node package public API에는 native 언어가 노출되지 않는다. Repository에 Rust/Cargo 기반 supervisor 구현을 추가하는 것은 설계 변경 없이는 금지한다.

**Build contract**:

```powershell
cd packages/platform/native/win-supervisor
go build -trimpath -ldflags "-s -w" -o ../../dist/win32-x64/pi-via-discord-win-supervisor.exe ./cmd/pi-via-discord-win-supervisor
```

- CI는 Windows runner에서 위 명령으로 supervisor를 빌드한다. Cross-compile은 release optimization일 뿐 acceptance requirement가 아니다.
- `go.mod`는 native helper 내부에만 존재한다. TypeScript workspace의 package manager graph에 Go dependency를 숨기지 않는다.
- `internal/winjob`는 Win32 Job Object P/Invoke/syscall wrapper를 최소 surface로 유지한다: `CreateJob`, `Assign`, `CloseKillOnJobClose`, `TerminateIfUnassigned`, `QueryProcessStartTime`.
- supervisor는 shell command를 실행하지 않는다. `command`와 `args`에서 직접 child process를 생성한다.

**Invocation**:

```txt
pi-via-discord-win-supervisor.exe --spec-file <absolute-json-file> --control-pipe <pipe-name>
```

`--spec-file`을 쓰는 이유는 Windows command line length/quoting/env escaping 문제를 피하기 위해서다. parent는 `%TEMP%\pi-via-discord\supervisor-specs\<uuid>.json`에 owner-only ACL로 spec을 작성하고, supervisor가 spec parse 성공 후 파일을 삭제한다. 삭제 실패는 warning log이며 job 실패 사유가 아니다.

`--control-pipe`는 parent가 미리 생성한 Windows named pipe다. Node 구현은 `net.createServer()`와 pipe path `\\.\pipe\pi-via-discord-<uuid>`를 사용한다. supervisor는 process 시작 직후 이 pipe에 client로 connect하고, ready/error/exit frame과 stop command를 모두 이 pipe의 NDJSON protocol로 교환한다.

**Spawn spec JSON**:

```typescript
interface WinSupervisorSpawnSpec {
  protocolVersion: 1;
  jobName: string;                 // pi-via-discord:<workspaceId>:<jobId>
  command: string;                 // absolute executable path
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: "pipe" | "ignore";
  stdout: "pipe" | "ignore";
  stderr: "pipe" | "ignore";
  gracefulStopMs: number;          // default from runtime.cancelGraceMs
  parentHeartbeatMs: number;       // default 1000; pipe disconnect is still authoritative
}
```

**Stream wiring**:

- parent `ManagedChild.stdin` → supervisor stdin → child stdin.
- child stdout → supervisor stdout → parent `ManagedChild.stdout`.
- child stderr → supervisor stderr → parent `ManagedChild.stderr`.
- supervisor control messages never use stdout/stderr/stdin. They use only the named pipe.

This preserves pi stdout byte-for-byte. Any implementation that emits supervisor metadata on stdout is invalid.

**Control pipe protocol**:

The control pipe is UTF-8 NDJSON. Each line is one JSON frame. Unknown frame `type` is a protocol error.

```typescript
type WinSupervisorFrame =
  | { type: "ready"; supervisorPid: number; childPid: number; jobName: string }
  | { type: "child_exit"; code: number | null; signal: string | null; durationMs: number }
  | { type: "error"; code: string; message: string; retryable: boolean };

type WinSupervisorCommand =
  | { type: "stop"; mode: "graceful" | "force"; deadlineMs: number }
  | { type: "close_stdin" };
```

`spawnChild()` must wait for a `ready` frame over the control pipe before returning `ManagedChild`. If no `ready` frame arrives within `config.runtime.supervisorStartTimeoutMs` (default 5000ms), spawn fails with `ProcessSupervisorStartFailed` and no job is considered started.

**Win32 API requirements**:

Supervisor MUST perform the following sequence:

1. Parse `--spec-file`; validate `protocolVersion === 1`; delete spec file after successful parse.
2. Connect to `--control-pipe`; emit `error` and exit non-zero if connection fails.
3. `CreateJobObjectW(NULL, jobName)`.
4. `SetInformationJobObject(JobObjectExtendedLimitInformation)` with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
5. Create child process with `CreateProcessW` using explicit command/args from the parsed spec. No shell execution is allowed.
6. `AssignProcessToJobObject(jobHandle, childProcessHandle)` immediately after successful child creation.
7. Emit `ready` frame on the control pipe only after job assignment succeeds.
8. Forward child stdout/stderr to supervisor stdout/stderr and supervisor stdin to child stdin.
9. On `close_stdin`, close child stdin.
10. On `stop:graceful`, close child stdin, wait `deadlineMs`, then terminate by closing Job handle if still alive.
11. On `stop:force`, close Job handle immediately.
12. On control pipe disconnect, parent process death, or supervisor termination signal, close Job handle before supervisor exit.
13. Wait for child exit and emit `child_exit` frame if the control pipe is still connected.

If `CreateProcessW` succeeds but `AssignProcessToJobObject` fails, supervisor MUST terminate the child immediately, emit `error(code="ASSIGN_JOB_FAILED")`, and exit non-zero. Running an unassigned child is forbidden.

**Windows handle metadata**:

```typescript
interface WinSupervisorHandle {
  kind: "win32-supervisor";
  supervisorPid: number;
  supervisorStartTime: bigint;
  childPid: number;
  childStartTime: bigint;
  jobName: string;
  controlPipeName: string;
  protocolVersion: 1;
}

interface SerializedProcessHandle {
  pid: number;
  startTime: string;               // decimal BigInt string
  platformData: unknown;           // BigInt fields inside platformData are decimal strings
}
```

`ProcessHandle.pid` equals `childPid`; `ProcessHandle.startTime` equals `childStartTime`; `platformData` contains `WinSupervisorHandle`. Recovery stores `SerializedProcessHandle` in `jobs.process_handle_json` so it can identify and terminate the supervisor if the parent process restarts before receiving `child_exit`.

**Emergency fallback**:

`taskkill /T /F` may only run when all of the following are true:

- a supervisor startup or protocol failure occurred,
- a concrete PID is known,
- normal supervisor stop cannot be attempted,
- the job is immediately marked `cleanup_uncertain=true`, and
- owner-facing recovery output says manual process cleanup may be required.

Fallback use is a degraded recovery event, not a valid implementation path. A CI acceptance test must fail if the happy path uses `taskkill`.

### 4.2 killProcessTree

```typescript
async killProcessTree(handle: ProcessHandle, signal: KillSignal): Promise<KillResult> {
  const start = Date.now();
  
  if (!await this.isProcessAlive(handle)) {
    return { attempted: 0, killed: 0, remaining: 0, durationMs: 0 };
  }
  
  if (this.id === "win32") {
    return this.stopViaWinSupervisor(handle, signal);
  } else {
    // POSIX
    const pgid = handle.pid;  // detached: true 이므로 pid === pgid
    const sig = signal === "graceful" ? "SIGTERM" : "SIGKILL";
    try {
      process.kill(-pgid, sig);
    } catch (err: any) {
      if (err.code === "ESRCH") {
        return { attempted: 1, killed: 0, remaining: 0, durationMs: Date.now() - start };
      }
      throw err;
    }
    return this.waitForExit(handle, signal);
  }
}

private async waitForExit(handle, signal, timeoutMs = 5000): Promise<KillResult> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!await this.isProcessAlive(handle)) return { attempted: 1, killed: 1, remaining: 0, durationMs: Date.now() - deadline + timeoutMs };
    await sleep(100);
  }
  if (signal === "graceful") {
    // escalate
    return this.killProcessTree(handle, "force");
  }
  return { attempted: 1, killed: 0, remaining: 1, durationMs: timeoutMs };
}
```

POSIX의 escalation policy: graceful(SIGTERM) → 5초 대기 → force(SIGKILL). 호출자가 grace period를 명시할 수 있도록 spec §07에서 wrap.

Windows escalation policy: `graceful`은 supervisor command `{type:"stop", mode:"graceful"}`로 child stdin close 후 deadline 대기, deadline 초과 시 supervisor가 Job handle을 close한다. `force`는 `{type:"stop", mode:"force"}`로 Job handle close를 즉시 요청한다. parent가 supervisor와 통신할 수 없으면 `ProcessKillFailed`를 던지고, 호출자는 recovery policy에 따라 emergency fallback 여부를 결정한다.

```typescript
private async stopViaWinSupervisor(handle: ProcessHandle, signal: KillSignal): Promise<KillResult> {
  const meta = assertWinSupervisorHandle(handle.platformData);
  const start = Date.now();
  const mode = signal === "graceful" ? "graceful" : "force";

  await this.sendSupervisorCommand(meta, {
    type: "stop",
    mode,
    deadlineMs: mode === "graceful" ? this.config.runtime.cancelGraceMs : 0,
  });

  const stopped = await this.waitForExit(handle, signal,
    mode === "graceful" ? this.config.runtime.cancelGraceMs + 5000 : 5000);

  if (stopped.remaining === 0) return stopped;

  // Last resort inside normal path: terminate the supervisor process itself.
  // Because the supervisor owns the Job handle with KILL_ON_JOB_CLOSE, this must close the Job.
  await this.terminateSupervisorProcess(meta.supervisorPid, meta.supervisorStartTime);
  const final = await this.waitForExit(handle, "force", 5000);
  if (final.remaining !== 0) {
    throw new ProcessKillFailed(`Windows supervisor failed to terminate child ${meta.childPid}`);
  }
  return {
    attempted: 1,
    killed: 1,
    remaining: 0,
    durationMs: Date.now() - start,
  };
}
```

### 4.3 isProcessAlive (with start time)

PID 재사용 방어. 단순 `process.kill(pid, 0)`은 다른 프로세스가 같은 pid를 갖게 되면 오인.

```typescript
async isProcessAlive(handle: ProcessHandle): Promise<boolean> {
  try {
    process.kill(handle.pid, 0);   // 0 signal: existence check
  } catch (err: any) {
    if (err.code === "ESRCH") return false;
    if (err.code === "EPERM") {
      // 다른 user의 process — 우리 child가 아님. dead 취급.
      return false;
    }
    throw err;
  }
  
  // PID 재사용 검증
  const currentStart = await this.getProcessStartTime(handle.pid);
  if (currentStart === null) return false;          // 막 사라짐
  return currentStart === handle.startTime;
}
```

### 4.4 getProcessStartTime

OS별 구현:

**Linux/WSL**: `/proc/<pid>/stat` 22번째 필드 (process start time in clock ticks since boot).

```typescript
async getProcessStartTime_linux(pid: number): Promise<bigint | null> {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    // /proc/<pid>/stat: pid (comm) state ppid pgrp session tty_nr ... starttime
    // comm은 ( ) 포함, 공백 들어갈 수 있음. 마지막 ) 위치로 분리.
    const lastParen = stat.lastIndexOf(")");
    const after = stat.slice(lastParen + 2).split(" ");
    const startTimeTicks = BigInt(after[19]);  // 22nd field (0-indexed after rest)
    return startTimeTicks;
  } catch (err: any) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}
```

**Darwin**: `ps -o lstart= -p <pid>`를 사용한다. `sysctl kern.proc.pid.<pid>` 기반 native 의존은 도입하지 않는다.

```typescript
async getProcessStartTime_darwin(pid: number): Promise<bigint | null> {
  try {
    const { stdout } = await execa("ps", ["-o", "lstart=", "-p", String(pid)]);
    if (!stdout.trim()) return null;
    return BigInt(Date.parse(stdout.trim()));  // epoch ms as bigint
  } catch (err: any) {
    if (err.exitCode === 1) return null;
    throw err;
  }
}
```

**Win32**: PowerShell `Get-Process -Id <pid> | Select-Object StartTime` 경로만 사용한다. `wmic`는 사용하지 않는다.

```typescript
async getProcessStartTime_win32(pid: number): Promise<bigint | null> {
  try {
    const { stdout } = await execa("powershell.exe", [
      "-NoProfile", "-Command",
      `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.Ticks`,
    ]);
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    return BigInt(trimmed);
  } catch {
    return null;
  }
}
```

성능 우려: `Get-Process` 매 호출에 ~200~500ms. 호출 빈도가 낮으므로 OK. 핫 패스에서는 spec §07이 결과를 캐싱(workspace당 1회 측정 후 cache).

### 4.5 resolvePath, normalizeRepoPath

```typescript
resolvePath(p: string): string {
  // Windows: drive letter uppercase (C:\), backslash 통일, expand `~`
  // POSIX: tilde expand, absolute 변환
  // WSL: Linux path 그대로 유지한다. /mnt/c/... ↔ C:\... 변환은 자동 수행하지 않는다.
  const expanded = p.startsWith("~")
    ? path.join(os.homedir(), p.slice(1))
    : p;
  return path.resolve(expanded);
}

normalizeRepoPath(p: string): string {
  const resolved = this.resolvePath(p);
  if (this.id === "win32") {
    // drive letter을 대문자로 통일, 슬래시는 path.normalize가 처리
    if (resolved.length >= 2 && resolved[1] === ":") {
      return resolved[0].toUpperCase() + resolved.slice(1);
    }
  }
  return resolved;
}

pathsEqual(a: string, b: string): boolean {
  const na = this.normalizeRepoPath(a);
  const nb = this.normalizeRepoPath(b);
  if (this.id === "win32") return na.toLowerCase() === nb.toLowerCase();
  if (this.id === "darwin") {
    // macOS는 보통 case-insensitive지만 case-sensitive APFS도 가능하다.
    // createAdapter({ darwinCaseSensitive: true }) 같은 test/runtime option이 있으면 exact compare로 전환한다.
    if ((this as any).darwinCaseSensitive === true) return na.normalize("NFC") === nb.normalize("NFC");
    return na.normalize("NFC").toLowerCase() === nb.normalize("NFC").toLowerCase();
  }
  return na === nb;
}
```

macOS는 case-insensitive but case-preserving이 일반적. 같은 path를 다르게 표기한 두 string을 같다고 판단해야 함. NFC normalize는 macOS의 NFD 기본을 보정.

### 4.6 toLongPathIfNeeded (Windows)

```typescript
toLongPathIfNeeded(p: string): string {
  if (this.id !== "win32") return p;
  const resolved = this.resolvePath(p);
  if (resolved.length < 240) return resolved;        // safe margin
  if (resolved.startsWith("\\\\?\\")) return resolved;
  if (resolved.startsWith("\\\\")) return `\\\\?\\UNC\\${resolved.slice(2)}`;
  return `\\\\?\\${resolved}`;
}

async isLongPathEnabled(): Promise<boolean> {
  if (this.id !== "win32") return true;
  // Registry: HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled = 1
  // 확정 경로: reg query만 사용한다. 실패하면 long path disabled로 본다.
  try {
    const { stdout } = await execa("reg", [
      "query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem",
      "/v", "LongPathsEnabled",
    ]);
    return /LongPathsEnabled\s+REG_DWORD\s+0x1/.test(stdout);
  } catch {
    return false;
  }
}
```

설계서 §25.3 long path 자동 감지 정책: worktree path 220자 근접 시 short alias 또는 사용자 경고. 이건 storage/git spec에서 사용.

### 4.6.1 retryIO 확정 알고리즘

`retryIO`는 filesystem rename/remove/open 같은 transient I/O에만 사용한다. Network, Discord REST, git command retry에는 사용하지 않는다.

```typescript
const RETRY_IO_DELAYS_MS = [50, 100, 200, 400];
const RETRY_IO_RETRYABLE_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EMFILE"]);

async function retryIO<T>(op: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt <= RETRY_IO_DELAYS_MS.length; attempt++) {
    try { return await op(); }
    catch (err: any) {
      last = err;
      if (!RETRY_IO_RETRYABLE_CODES.has(err?.code) || attempt === RETRY_IO_DELAYS_MS.length) throw err;
      await sleep(RETRY_IO_DELAYS_MS[attempt]);
    }
  }
  throw last;
}
```


### 4.7 resolvePiBinary

```typescript
private piResolutionCache: Map<string, ResolvedPiBinary> = new Map();

async resolvePiBinary(opts: PiResolveOptions): Promise<ResolvedPiBinary> {
  const cached = this.piResolutionCache.get(opts.cacheKey);
  if (cached) return cached;
  
  // 1. configured 우선
  if (opts.configured) {
    const resolved = await this.tryPath(opts.configured);
    if (resolved) {
      const version = await this.queryPiVersion(resolved);
      const out: ResolvedPiBinary = { command: resolved, args: [], version, source: "configured" };
      this.piResolutionCache.set(opts.cacheKey, out);
      return out;
    }
    throw new PiBinaryNotFound(`Configured pi path not found: ${opts.configured}`);
  }
  
  // 2. PATH
  const onPath = await this.findOnPath("pi");
  if (onPath) {
    const version = await this.queryPiVersion(onPath);
    const out = { command: onPath, args: [], version, source: "path" as const };
    this.piResolutionCache.set(opts.cacheKey, out);
    return out;
  }
  
  // 3. npm prefix
  const npmGlobal = await this.findInNpmGlobal();
  if (npmGlobal) {
    const version = await this.queryPiVersion(npmGlobal);
    const out = { command: npmGlobal, args: [], version, source: "npm-global" as const };
    this.piResolutionCache.set(opts.cacheKey, out);
    return out;
  }
  
  // 4. npx fallback
  if (opts.allowNpx) {
    const npx = await this.findOnPath("npx");
    if (npx) {
      // npx -y @earendil-works/pi-coding-agent <args>
      const out = {
        command: npx,
        args: ["-y", "@earendil-works/pi-coding-agent"],
        version: "unknown",                   // 매 호출 시 다를 수 있음
        source: "npx-fallback" as const,
      };
      this.piResolutionCache.set(opts.cacheKey, out);
      return out;
    }
  }
  
  throw new PiBinaryNotFound("pi binary not found in PATH or npm global");
}

private async tryPath(p: string): Promise<string | null> {
  try {
    await fs.access(p, fs.constants.X_OK);
    return this.resolvePath(p);
  } catch {
    return null;
  }
}

private async findOnPath(name: string): Promise<string | null> {
  if (this.id === "win32") {
    const candidates = [`${name}.cmd`, `${name}.exe`, `${name}.ps1`, name];
    for (const c of candidates) {
      try {
        const { stdout } = await execa("where.exe", [c]);
        const lines = stdout.split(/\r?\n/).filter(Boolean);
        if (lines.length > 0) return this.resolvePath(lines[0]);
      } catch { /* not found */ }
    }
    return null;
  }
  try {
    const { stdout } = await execa("which", [name]);
    return this.resolvePath(stdout.trim());
  } catch {
    return null;
  }
}

private async findInNpmGlobal(): Promise<string | null> {
  try {
    const { stdout } = await execa("npm", ["prefix", "-g"]);
    const prefix = stdout.trim();
    const candidate = this.id === "win32"
      ? path.join(prefix, "pi.cmd")
      : path.join(prefix, "bin", "pi");
    return (await this.tryPath(candidate)) ?? null;
  } catch {
    return null;
  }
}

private async queryPiVersion(piCmd: string): Promise<string> {
  const { stdout } = await execa(piCmd, ["--version"], { timeout: 10_000 });
  // pi --version 출력 형식: "pi 0.73.1" 또는 "0.73.1"
  const match = stdout.match(/(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/);
  if (!match) throw new PiBinaryNotFound(`pi --version output not parseable: ${stdout}`);
  return match[1];
}
```

캐시는 `cacheKey`별 1개. 통상 `'global'` 사용. parent process 수명 동안 유효 (PATH 변경은 재시작 필요).

### 4.8 buildChildEnv

```typescript
buildChildEnv(opts: BuildEnvOptions): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  
  // PATH는 항상 필요 (pi가 git 등을 호출)
  if (opts.preservePath) {
    if (this.id === "win32") {
      // Windows는 PATH 환경변수가 case-insensitive
      const pathKey = Object.keys(opts.baseEnv).find((k) => k.toUpperCase() === "PATH");
      if (pathKey) out[pathKey] = opts.baseEnv[pathKey];
    } else {
      if (opts.baseEnv.PATH) out.PATH = opts.baseEnv.PATH;
    }
  }
  
  // OS-specific essentials
  if (this.id === "win32") {
    // SYSTEMROOT, SYSTEMDRIVE는 Windows의 거의 모든 API가 요구
    for (const k of ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA"]) {
      if (opts.baseEnv[k]) out[k] = opts.baseEnv[k];
    }
  } else {
    // POSIX essentials
    for (const k of ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TZ"]) {
      if (opts.baseEnv[k]) out[k] = opts.baseEnv[k];
    }
  }
  
  // Locale injection (안전한 default, child가 UTF-8 처리하게)
  if (opts.injectLocale) {
    if (this.id === "win32") {
      out.LANG = opts.baseEnv.LANG ?? "en_US.UTF-8";
      out.LC_ALL = opts.baseEnv.LC_ALL ?? "en_US.UTF-8";
    } else {
      out.LANG = opts.baseEnv.LANG ?? "C.UTF-8";
      out.LC_ALL = opts.baseEnv.LC_ALL ?? "C.UTF-8";
    }
  }
  
  // pi-via-discord 명시 inject. 호출자가 sanitize한 값만 넣어야 한다.
  Object.assign(out, opts.inject);

  // Defense-in-depth: final env에 secret-like key가 실수로 들어오면 제거한다.
  // provider key 전달은 §07의 explicit allow 두 단계(providerEnvAllow + childEnvExtraAllow)를 통과해야 한다.
  for (const key of Object.keys(out)) {
    if (/^(DISCORD_|PI_VIA_DISCORD_SECRET|.*(?:TOKEN|PASSWORD|SECRET|API_KEY).*)$/i.test(key) && !key.startsWith("PI_VIA_DISCORD_")) {
      delete out[key];
    }
  }

  return out;
}
```

이 함수는 child env whitelist의 **ALLOW set**을 적용한다. BLOCK list(`DISCORD_TOKEN`, `*_API_KEY` 등)는 명시적으로 제외 — `opts.baseEnv`에 없어서 자연스럽게 빠짐 (호출자가 `process.env` 전체가 아니라 sanitized base를 넘김). 자세한 BLOCK 정책은 spec §07 §3.

### 4.9 retryIO (antivirus 등)

Windows에서 antivirus가 파일을 일시적으로 lock하는 `EBUSY`, `EACCES`, `EPERM` 케이스.

```typescript
async retryIO<T>(op: () => Promise<T>, opts?: RetryIOOptions): Promise<T> {
  const max = opts?.maxAttempts ?? 5;
  const initial = opts?.initialDelayMs ?? 100;
  const maxDelay = opts?.maxDelayMs ?? 2000;
  const jitter = opts?.jitter ?? true;
  const retryable = new Set(opts?.retryableErrnos ?? [
    "EBUSY", "EACCES", "EPERM", "ENOTEMPTY", "EAGAIN", "EMFILE", "ENFILE",
  ]);
  
  let attempt = 0;
  let delay = initial;
  while (true) {
    try {
      return await op();
    } catch (err: any) {
      attempt += 1;
      if (attempt >= max || !retryable.has(err.code)) throw err;
      const actualDelay = jitter ? delay * (0.5 + Math.random()) : delay;
      await sleep(actualDelay);
      delay = Math.min(delay * 2, maxDelay);
    }
  }
}
```

호출자는 `await adapter.retryIO(() => fs.rm(path, { recursive: true }))` 같은 식으로 wrap.

## 5. 외부 의존성

- `execa@^9` (subprocess spawn).
- `node:fs/promises`, `node:os`, `node:path` (built-in).
- Windows 전용 bundled supervisor: `packages/platform/native/win-supervisor/`의 Go source에서 빌드 산출물을 생성한다. Release package는 prebuilt `pi-via-discord-win-supervisor.exe`를 포함해야 한다. 개발 환경에서 prebuilt binary가 없으면 Windows에서만 `go build`로 생성할 수 있고, Go toolchain도 없으면 startup fail-closed 한다.
- `taskkill`은 emergency fallback/diagnostic 용도이며 정상 kill 경로가 아니다.

## 6. 에러 처리

이 패키지의 에러 hierarchy:

```typescript
export class PlatformError extends BaseError {}
export class PiBinaryNotFound extends PlatformError {}
export class UnsupportedPlatform extends PlatformError {}
export class ProcessSupervisorStartFailed extends PlatformError {}
export class ProcessKillFailed extends PlatformError {}
export class PathResolutionFailed extends PlatformError {}
```

처리 정책:

- `PiBinaryNotFound`: 호출자에게 user-facing 메시지로 변환. parent 시작 시점 발생 시 즉시 종료(exit 1).
- `UnsupportedPlatform`: `InvariantViolation`으로 격상 후 exit 70.
- `ProcessSupervisorStartFailed`: Windows에서 supervisor ready frame을 받지 못했거나 native binary protocol mismatch. job은 시작 실패로 처리하고 pi child는 실행하지 않는다.
- `ProcessKillFailed`: 로그만, 호출자가 처리 (orphan 정책 spec §07).
- `PathResolutionFailed`: PermanentError. user 입력 sanitize 단계로 끌어올림.

## 7. 동시성 정책

이 패키지는 stateless에 가깝다. 단:

- `piResolutionCache`는 instance 한 곳에 in-memory. concurrent access 안전 (Map의 atomic put/get).
- `spawnChild`는 호출자가 직렬화 책임 (job runtime에서 1 child / workspace).
- `killProcessTree`의 escalation 중에 외부에서 같은 handle을 또 kill해도 무해 (ESRCH).

## 8. 테스트 전략

### Unit

- `normalizeRepoPath`, `pathsEqual` 의 platform별 결과.
- `toLongPathIfNeeded`의 220자 경계.
- `buildChildEnv`가 BLOCK 키를 인접 포함하지 않음.
- `retryIO`의 max attempt 도달, 그리고 non-retryable errno에서 즉시 throw.

### Integration

- `spawnChild` + `killProcessTree`로 자식 + 손자 process tree 정리. 손자는 `node -e "setInterval(() => {}, 1000)"` 같은 dummy.
- POSIX에서 SIGTERM → SIGKILL escalation 동작 검증.
- Windows는 GitHub Actions의 `windows-latest` runner에서 supervisor happy path를 검증한다.
- Windows test fixture:
  - supervisor가 named control pipe로 `ready` frame을 내보낸다.
  - child stdout/stderr가 control metadata 없이 원본 byte-for-byte로 parent에 도착한다.
  - control pipe disconnect 시 Job handle close가 실행된다.
  - `graceful` stop은 child stdin EOF를 먼저 전달한다.
  - EOF를 무시하는 child는 deadline 후 Job handle close로 종료된다.
  - child가 grandchild를 만든 뒤 parent만 종료해도 grandchild가 남지 않는다.
  - happy path 실행 중 `taskkill` 호출이 0회임을 spy/fake로 검증한다.
  - `AssignProcessToJobObject` 실패 fixture는 child를 즉시 종료하고 `ProcessSupervisorStartFailed`로 실패한다.
- `isProcessAlive`가 PID 재사용을 잡는지 — 일부러 PID 재사용을 만들기 어려우므로 mock으로 startTime 다르게 한 케이스만.

### CI matrix

```yaml
jobs:
  test:
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest, macos-latest]
        node: ['20.18.0']
```

WSL 케이스는 별도 manual smoke test (CI에서 흔히 안 됨).

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- `getProcessStartTime`의 in-memory cache helper 배치. TTL은 사용하지 않고 per-call 조회가 기본이다.
- platform별 helper 모듈 분리 방식 (`adapter.win32.ts`, `adapter.posix.ts`).

### 설계 변경 필수

- `buildChildEnv`의 ALLOW set 변경 — 새 키 추가, 특히 secret 가능성 있는 키.
- Windows supervisor protocol, frame prefix, Job Object flags, or fallback 조건 변경.
- `killProcessTree`의 escalation 정책 완화 (graceful 단계 제거 등).
- `isProcessAlive`의 startTime 검증 skip — PID 재사용 방어 약화.
- `resolvePiBinary`의 순서 변경.
- resolved pi binary를 settings에 영구 저장하는 변경.
- 새 platform 추가 (BSD 등).

## 10. 설계서 cross-ref

- 설계서 §17.5 (Process tree kill): §4.2.
- 설계서 §17.6 (Child orphan): §4.3, §4.4 (isProcessAlive + startTime).
- 설계서 §17.8 (Child-of-child): §4.1.1, §4.2의 POSIX setsid / Windows Job Object supervisor.
- 설계서 §17.3 (Env injection): §4.8.
- 설계서 §25.1 (Windows-native 실행 모델): §2 PlatformAdapter 전반.
- 설계서 §25.3 (Long path 자동 감지): §4.6.
- 설계서 §25.4 (Locale): §4.8 injectLocale.
- 설계서 §25.5 (Antivirus): §4.9.
- 설계서 §22.5 (DB backup): 무관, spec §02 책임.

## 11. 변경 영향

이 문서가 변경되면:

- `spawnChild` / `killProcessTree` 인터페이스 변경: spec §07 job-runtime의 lifecycle, spec §14 recovery의 orphan handling 영향.
- `resolvePiBinary` 변경: spec §07, ADR-013 갱신.
- `buildChildEnv` 변경: spec §07의 env injection, 설계서 §17.3 검토.
- `ManagedChild.processHandle` 변경: spec §07의 killProcessTree 호출부와 같이 봐야 함.
- 새 OS 지원: 99 ADR에 새 ADR 추가, 본 spec §2의 PlatformId 확장.
