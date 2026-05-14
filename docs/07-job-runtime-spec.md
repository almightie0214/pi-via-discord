# 07 — Job Runtime

이 문서는 pi child process를 spawn하고 RPC로 통신하며 lifecycle을 관리하는 핵심 layer다. 설계서 §14 (Job & Lane), §17 (pi 실행 모델), §28 (Tool trace) 그리고 pi의 RPC 프로토콜 사용 명세를 모두 박는다.

## 1. 책임 범위

이 패키지는 다음을 한다.

- Job (mutate/read) dispatcher와 queue 관리 (workspace 1개 = 동시 mutate job 1개).
- pi child process spawn (`pi --mode rpc ...`) — execa 기반.
- RPC framing: LF-delimited JSONL stdin/stdout (Node `readline` 사용 금지 — U+2028/U+2029 분리 문제).
- RPC ready handshake (`{"type":"ready"}` 대기).
- RPC command/response 매칭 (id 기반).
- pi event stream 처리 (`agent_start`, `message_update`, `agent_end`, `auto_retry_*`, `extension_ui_request/response`).
- Watchdog: idle timeout + hard timeout + cancel.
- Cancel/abort cooperative → forceful 흐름 (RPC abort → SIGTERM → SIGKILL).
- Child env injection (BLOCK list + ALLOW list, `GIT_AUTHOR_*` 포함).
- Tool trace 추출 (pi의 message_update에서 `assistantMessageEvent.type === "tool_call"` 등).
- Auto-retry 정보 forwarding (pi 자체 auto_retry 이벤트 그대로 표시).
- Control lane bus (cancel/mode 같은 즉시 명령 처리).

이 패키지는 다음을 하지 않는다.

- Approval 결정 (§08 책임). 본 spec은 `extension_ui_request`를 받아 §08에 넘기고 응답을 child에 돌려주는 router 역할만.
- Reply 표시 (§09 책임). 본 spec은 event를 받아 §09에 stream payload 전달.
- Discord API 호출 (§10).
- Job 결과의 사용자 친화적 rendering — `JobEvent` 적재까지만, 시각화는 §09.

## 2. 인터페이스 정의

`packages/core/src/job-runtime/index.ts`:

```typescript
export {
  type JobDispatcher,
  createJobDispatcher,
} from "./dispatcher.js";

export {
  type PiRpcClient,
  createPiRpcClient,
  type RpcRequest,
  type RpcResponse,
  type RpcEvent,
  type RpcExtensionUiRequest,
  type RpcExtensionUiResponse,
} from "./rpc-client.js";

export {
  type ControlBus,
  createControlBus,
} from "./control-bus.js";

export {
  type Watchdog,
  createWatchdog,
} from "./watchdog.js";

export {
  type JobRunner,
  type JobRunRequest,
  type JobRunResult,
} from "./job-runner.js";

export {
  type ChildEnvBuilder,
  createChildEnvBuilder,
} from "./child-env.js";

export {
  JobRuntimeError,
  PiChildSpawnFailed,
  PiRpcReadyTimeout,
  PiRpcProtocolError,
  PiChildCrashed,
  JobAborted,
  JobWatchdogTimeout,
} from "./errors.js";
```

### JobDispatcher

```typescript
export interface JobDispatcher {
  /**
   * Mutate job 요청. workspace당 동시 1개. queue가 있으면 enqueue.
   */
  dispatchMutateJob(req: {
    workspace: WorkspaceRow;
    role: "owner" | "contributor";
    batch: DebounceBatch;
    riskRaised: boolean;
  }): Promise<JobEnqueueResult>;
  
  /**
   * Read job 요청. mutate와 별개로 병렬 실행 가능. read 자체도 cap 적용.
   */
  dispatchReadJob(req: {
    msg: IncomingMessage;
    workspace: WorkspaceRow;
    role: "owner" | "contributor" | "viewer";
    classification: NLClassification;
    content: string;
  }): Promise<JobEnqueueResult>;
  
  /**
   * 강제 cancel. 호출자(§06 control bus)가 사용.
   */
  cancel(opts: { jobId?: string; workspaceId: string; reason: string; requestedBy: string }): Promise<{ cancelled: boolean; reason: string }>;
  
  /**
   * Job 상태 query.
   */
  getActiveJob(workspaceId: string): JobHandle | null;
  
  /**
   * Shutdown: 모든 active job graceful cancel + queue drain.
   */
  shutdown(opts: { timeoutMs?: number }): Promise<{ active: number; cancelled: number; forced: number }>;
}

export interface JobEnqueueResult {
  ok: true;
  jobId: string;
  queuePosition: number;            // 0이면 즉시 실행 시작
} | {
  ok: false;
  reason: "workspace_quarantined" | "workspace_not_active" | "queue_full" | "global_cap_reached" | "duplicate_request";
}

export interface JobHandle {
  jobId: string;
  workspaceId: string;
  status: "queued" | "running" | "waiting_approval" | "cancelling";
  pid: number | null;
  startedAt: string | null;
  queuedAt: string;
}

export type JobKind = "mutate" | "read";

export interface JobRunRequest {
  kind: JobKind;
  workspace: WorkspaceRow;
  role: "owner" | "contributor" | "viewer";
  requestedBy: string;
  content: string;
  messageIds: string[];
  classification?: NLClassification;
  riskRaised: boolean;
}

export type JobStatus = "queued" | "running" | "waiting_approval" | "success" | "failed" | "cancelled" | "timed_out";
```

### PiRpcClient

```typescript
export interface PiRpcClient {
  readonly child: execa.ExecaChildProcess;
  /** PlatformAdapter가 반환한 OS process handle. killProcessTree에는 이 값을 넘긴다. */
  readonly processHandle: ManagedChildHandle;
  readonly pid: number;
  readonly startTime: bigint;
  readonly sessionId: string | null;        // ready event 시 채워짐
  
  /** ready 확인용 promise. spawn 직후 await. */
  readonly readyPromise: Promise<void>;
  
  /** stdout event stream. */
  on(event: "event", handler: (e: RpcEvent) => void): this;
  on(event: "ui_request", handler: (r: RpcExtensionUiRequest) => void): this;
  on(event: "stderr", handler: (chunk: string) => void): this;
  on(event: "exit", handler: (info: ChildExitInfo) => void): this;
  on(event: "rpc_error", handler: (err: Error) => void): this;
  off(...args: any[]): this;
  
  /** RPC command 전송 + response 대기 (id 기반 매칭). */
  call<R = unknown>(command: string, params?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<R>;
  
  /** UI response (extension_ui_request → response) 전송. */
  sendUiResponse(response: RpcExtensionUiResponse): void;
  
  /** stdin close (graceful shutdown 시작). */
  closeStdin(): void;
  
  /** 모든 listener 제거 + 내부 state cleanup. exit 후 호출. */
  dispose(): void;
}

export interface RpcRequest {
  id: string;
  command: string;
  params?: Record<string, unknown>;
}

export interface RpcResponse {
  id: string;
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: { message: string; code?: string };
}

export interface RpcEvent {
  type: string;            // "agent_start" | "message_update" | "agent_end" | "auto_retry_start" | "auto_retry_end" | etc.
  [key: string]: unknown;  // event-specific fields
}

export interface RpcExtensionUiRequest {
  type: "extension_ui_request";
  id: string;              // ui_42 형식
  method: "confirm" | "select" | "input" | "editor" | "notify" | "setStatus" | "setWidget" | "setTitle" | string;
  /** dialog 메서드용: title, message, choices etc. fire-and-forget 메서드는 다른 필드. */
  [key: string]: unknown;
}

export interface RpcExtensionUiResponse {
  type: "extension_ui_response";
  id: string;
  value?: unknown;          // confirm: boolean, select: string, input: string, editor: string
  error?: { message: string };
}

export interface ChildExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  killedByUs: boolean;
  reason: "completed" | "cancelled" | "watchdog_timeout" | "crashed" | "rpc_error" | "shutdown";
}

export function createPiRpcClient(opts: {
  platform: PlatformAdapter;
  logger: Logger;
  jobId: string;
  workspaceId: string;
  spawnOptions: PiSpawnOptions;
  readyTimeoutMs?: number;          // default 30000
}): Promise<PiRpcClient>;          // resolves AFTER ready event

export interface PiSpawnOptions {
  piBinary: ResolvedPiBinary;       // §13 resolvePiBinary 결과
  cwd: string;                       // worktree path
  env: NodeJS.ProcessEnv;            // 이미 sanitize된
  /** session id. null이면 새 session. */
  sessionId?: string | null;
  /** 전용 session 디렉토리. 우리가 격리하여 관리. */
  sessionDir: string;
  /** policy extension 파일 경로 (절대). */
  policyExtensionPath: string;
  /** 허용된 built-in tool 목록. config.pi.tools. */
  tools: readonly string[];
  /** 추가 extension 경로 (config.pi.extraExtensions). */
  extraExtensions?: readonly string[];
  /** 사용자 글로벌 extensions/skills 무시. default true. */
  noUserExtensions?: boolean;
  noUserSkills?: boolean;
  /** thinking level. */
  thinking?: "low" | "medium" | "high";
  /** provider / model overrides. */
  provider?: string;
  model?: string;
}
```

### Watchdog

```typescript
export interface Watchdog {
  /** 새 timer 등록. event가 도착하면 reset. */
  arm(opts: {
    jobId: string;
    idleMs: number;
    hardMs: number;
    onIdleTimeout: () => void;
    onHardTimeout: () => void;
  }): void;
  
  /** event 발생 시 idle 카운터 reset. */
  notifyActivity(jobId: string): void;
  
  /** disarm. */
  disarm(jobId: string): void;
  
  /** 디버깅. */
  stats(): { armed: number; idleResets: number };
}
```

### ControlBus

```typescript
export interface ControlBus {
  /**
   * control lane 메시지 처리. 본 메서드는 NL classify 후 명령으로 dispatch.
   * 가능한 action:
   *   - 'cancel': 현재 active job cancel
   *   - 'mode_switch': pi의 steering/interrupt mode 전환
   *   - 'follow_up': pi의 follow-up mode
   *   - 'session_branch': pi session branch
   */
  dispatch(opts: {
    msg: IncomingMessage;
    workspace: WorkspaceRow;
    role: "owner" | "contributor" | "viewer";
    classification: NLClassification;
    riskRaised: boolean;
  }): Promise<void>;
}
```

### ChildEnvBuilder

```typescript
export interface ChildEnvBuilder {
  /**
   * pi child process용 env. BLOCK list 적용 + ALLOW list + 명시 inject.
   * `GIT_AUTHOR_*`, `GIT_COMMITTER_*`은 §11.4.10에서 결정 후 injection.
   */
  build(opts: {
    workspaceId: string;
    jobId: string;
    requestedBy: string;
    projectRepoPath: string;
    worktreePath: string;
  }): NodeJS.ProcessEnv;
}
```

## 3. 데이터 모델

### 3.1 jobs 테이블 (§02 §3.2)

본 spec이 직접 INSERT/UPDATE/SELECT.

핵심 transition:
- queue 진입 시 status='queued'.
- spawn 직후 status='running' + child_pid + child_start_time + process_handle_json + started_at.
- 정상 종료 시 status='success' / 'failed' / 'cancelled' / 'timed_out' + finished_at + exit_code + termination_reason.
- approval 대기 중 status='waiting_approval'.
- `process_handle_json`에는 `PlatformAdapter`가 반환한 `ProcessHandle`을 JSON-safe 형태로 serialize한다. BigInt 값은 decimal string으로 저장한다. Windows에서는 `WinSupervisorHandle` metadata(supervisorPid, childPid, controlPipeName, jobName)를 포함해야 recovery가 supervisor 정상 stop을 시도할 수 있다.
- `cleanup_uncertain=1`은 Windows emergency fallback 또는 orphan cleanup 실패처럼 process tree cleanup 완전성이 증명되지 않은 경우에만 설정한다.

### 3.2 job_events 테이블

22가지 kind (§15 §2 JOB_EVENT_KINDS) 모두 본 spec에서 발생 가능. 주요 사용:

- `queued` (dispatch 시)
- `started` (spawn 후 ready 받았을 때)
- `tool_started`, `tool_finished`, `tool_blocked` (pi message_update에서 추출)
- `approval_requested`, `approval_decided` (§08 호출)
- `extension_ui_request` 도착 시 (디버그 trace)
- `cancel_requested`, `killed`, `finished`
- `auto_retry_start`, `auto_retry_end`
- `parser_failed` (RPC frame 파싱 실패)
- `rpc_ready`, `rpc_disconnected`

### 3.3 In-memory job 상태

```typescript
interface ActiveJob {
  jobId: string;
  workspaceId: string;
  handle: JobHandle;
  rpcClient: PiRpcClient | null;       // null이면 아직 spawn 안 됨
  watchdog: { idleMs: number; hardMs: number };
  abortController: AbortController;
  startedAt: number;
  baselineCommit: string | null;
  originalReq: JobRunRequest;
  terminationIntent: "normal" | "cancelled" | "watchdog_timeout" | "shutdown" | null;
  // ... 메타데이터
}

class JobRegistry {
  // workspaceId → ActiveJob
  private active = new Map<string, ActiveJob>();
  // workspaceId → queued ActiveJob[]
  private queues = new Map<string, ActiveJob[]>();
  
  // global concurrency cap
  private globalRunning = 0;
}
```

## 4. 알고리즘

### 4.1 Dispatcher: queue + concurrency


Global cap은 workspace queue와 별개로 적용한다. 구현은 다음 원칙을 따른다.

- workspace에 이미 active mutate job이 있으면 해당 workspace queue에 넣는다.
- workspace는 비어 있지만 global cap이 꽉 찼으면 global ready queue에 넣는다.
- job 종료 시 먼저 같은 workspace queue를 확인하고, 그 다음 global ready queue에서 실행 가능한 job을 FIFO로 시작한다.
- queued row는 이미 DB에 존재하므로 recovery가 재시작 후 다시 dispatch할 수 있다.

```typescript
private async tryStartOrQueue(activeJob: ActiveJob): Promise<void> {
  if (this.registry.active.has(activeJob.workspaceId)) {
    this.enqueueWorkspace(activeJob);
    return;
  }
  if (this.registry.globalRunning >= this.config.job.globalConcurrentMutate) {
    this.registry.globalReadyQueue.push(activeJob);
    return;
  }
  await this.startActiveJob(activeJob, activeJob.originalReq);
}
```

```typescript
async dispatchMutateJob(req): Promise<JobEnqueueResult> {
  // 1) workspace 상태 검증.
  if (req.workspace.status !== "active") {
    return { ok: false, reason: "workspace_not_active" };
  }
  
  // 2) 중복 enqueue 방지 — 같은 batch가 이미 큐에 있으면.
  const dedupeKey = makeBatchDedupeKey(req.batch);
  if (this.recentDispatches.has(dedupeKey)) {
    return { ok: false, reason: "duplicate_request" };
  }
  this.recentDispatches.set(dedupeKey, Date.now());
  
  // 3) global cap.
  if (this.registry.globalRunning >= this.config.job.globalConcurrentMutate) {
    // 아주 큰 부하 — 대기열로 들어가며 admission policy가 순서를 보장한다.
    if (this.queueLengthForWorkspace(req.workspace.id) >= this.config.job.maxQueuedPerWorkspace) {
      return { ok: false, reason: "queue_full" };
    }
  }
  
  // 4) jobs row INSERT.
  const jobId = ulid();
  // workspace.baseline_commit은 lifecycle 기준점, jobs.baseline_commit은 job 시작 기준점이다.
  const job: JobRow = this.jobs.insert({
    id: jobId,
    workspaceId: req.workspace.id,
    discordMessageId: req.batch.messageIds[0],
    requestedBy: this.deriveRequestedBy(req.batch),
    command: "instruction",
    promptSummary: req.batch.combinedContent.slice(0, 200),
    status: "queued",
    baselineCommit: null,
    logPath: this.makeJobLogPath(req.workspace.id, jobId),
  });
  
  this.jobEvents.append(jobId, "queued", { queuedAt: new Date().toISOString() });
  
  // 5) ActiveJob 생성 후 enqueue.
  const activeJob: ActiveJob = {
    jobId,
    workspaceId: req.workspace.id,
    handle: { jobId, workspaceId: req.workspace.id, status: "queued", pid: null, startedAt: null, queuedAt: job.queuedAt },
    rpcClient: null,
    watchdog: this.config.runtime.watchdog,
    abortController: new AbortController(),
    startedAt: 0,
    baselineCommit: null,
    originalReq: toJobRunRequest(req),
    terminationIntent: null,
  };
  
  if (this.registry.active.has(req.workspace.id)) {
    // 이미 running. queue에.
    const queue = this.registry.queues.get(req.workspace.id) ?? [];
    queue.push(activeJob);
    this.registry.queues.set(req.workspace.id, queue);
    return { ok: true, jobId, queuePosition: queue.length };
  }
  
  // 즉시 실행.
  this.tryStartOrQueue(activeJob).catch((err) => {
    this.logger.error({ err, jobId }, "startActiveJob failed");
  });
  return { ok: true, jobId, queuePosition: 0 };
}

private async startActiveJob(active: ActiveJob, req: any): Promise<void> {
  this.registry.active.set(active.workspaceId, active);
  this.registry.globalRunning += 1;
  
  try {
    await this.runJob(active, req);
  } catch (err) {
    this.logger.error({ err, jobId: active.jobId }, "runJob exception");
    this.finalizeJobFailure(active, err);
  } finally {
    this.registry.active.delete(active.workspaceId);
    this.registry.globalRunning -= 1;
    this.dispatchNextFromQueue(active.workspaceId);
  }
}

private dispatchNextFromQueue(workspaceId: string): void {
  const queue = this.registry.queues.get(workspaceId);
  if (!queue || queue.length === 0) return;
  const next = queue.shift()!;
  this.registry.queues.set(workspaceId, queue);
  // 같은 workspace에 대해 다음 job 즉시 시작. ActiveJob.originalReq를 사용한다.
  this.tryStartOrQueue(next).catch((err) => {
    this.logger.error({ err, jobId: next.jobId }, "dequeue startActiveJob failed");
  });
}
```


### 4.1.1 Read job dispatch

Read job은 worktree를 변경하지 않는 short-running task다. mutate job과 병행 가능하다. Active mutate job이 있으면 read 결과는 해당 시점 파일시스템 snapshot이며, reply renderer에는 `in_progress_snapshot=true`를 전달한다.

정책:

- workspace당 read 동시 실행 cap: `config.job.readLaneConcurrency`
- global read cap: `config.job.globalConcurrentRead`
- cap 초과 시 50ms까지 대기 후 `queue_full` 반환
- read job도 jobs/job_events에 기록하지만 `command`는 `read:<alias>` 형식
- read job은 child pi를 띄우지 않는 것이 기본이다. `git.diff`, `git.status`, `logs.read`는 GitService/Storage query로 직접 처리한다. pi가 필요한 read action만 child pi를 사용한다.

```typescript
async dispatchReadJob(req): Promise<JobEnqueueResult> {
  if (req.workspace.status !== "active") return { ok: false, reason: "workspace_not_active" };
  if (!this.readLimiter.tryAcquire(req.workspace.id)) {
    await sleep(50);
    if (!this.readLimiter.tryAcquire(req.workspace.id)) return { ok: false, reason: "queue_full" };
  }
  const job = this.jobs.insert({
    workspaceId: req.workspace.id,
    discordMessageId: pad19(req.msg.messageId),
    requestedBy: req.msg.authorId,
    command: `read:${req.classification.commandAlias?.command ?? "unknown"}`,
    promptSummary: req.content.slice(0, 200),
    status: "running",
    baselineCommit: null,
    logPath: this.makeJobLogPath(req.workspace.id, ulid()),
  });
  this.runReadJob(job.id, req).finally(() => this.readLimiter.release(req.workspace.id));
  return { ok: true, jobId: job.id, queuePosition: 0 };
}
```

### 4.2 RPC framing: LF-delimited JSONL

설계서 §17 + pi의 RPC docs. **Node `readline` 사용 금지** — readline은 U+2028, U+2029도 line terminator로 인식해 JSON 안에 들어간 이 문자가 frame을 깰 수 있음.

```typescript
class RpcReader extends EventEmitter {
  private buffer = Buffer.alloc(0);
  private maxFrameBytes: number;
  private logger: Logger;
  
  constructor(opts: { maxFrameBytes?: number; logger: Logger }) {
    super();
    this.maxFrameBytes = opts.maxFrameBytes ?? 16 * 1024 * 1024;     // 16 MB
    this.logger = opts.logger;
  }
  
  feed(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    
    while (true) {
      const lfIndex = this.buffer.indexOf(0x0a);            // LF만 (\n)
      if (lfIndex === -1) {
        // 한 줄도 완성 안 됨. 너무 크면 errno.
        if (this.buffer.length > this.maxFrameBytes) {
          this.emit("error", new PiRpcProtocolError(`frame exceeds maxFrameBytes (${this.maxFrameBytes}) without LF`));
          this.buffer = Buffer.alloc(0);
          return;
        }
        return;
      }
      
      // line 추출 (LF 제외).
      const lineBytes = this.buffer.slice(0, lfIndex);
      this.buffer = this.buffer.slice(lfIndex + 1);
      
      // CR 처리 (CRLF → LF만 유지). pi는 LF only지만 안전망.
      const cleanBytes = lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === 0x0d
        ? lineBytes.slice(0, -1)
        : lineBytes;
      
      if (cleanBytes.length === 0) continue;       // 빈 줄 무시
      
      const line = cleanBytes.toString("utf8");
      
      // JSON parse.
      let frame: any;
      try {
        frame = JSON.parse(line);
      } catch (err) {
        // DCR-002: parse error is fatal to the current pi runtime session.
        // Discard the buffer, emit a protocol error, and stop processing.
        // The PiRpcClient / JobDispatcher escalates to child stop + job=failed.
        this.logger.warn({ linePreview: line.slice(0, 200) }, "rpc parse failed");
        this.buffer = Buffer.alloc(0);
        this.emit("error", new PiRpcProtocolError(`malformed JSON frame: ${err}`));
        return;
      }
      
      this.emit("frame", frame);
    }
  }
  
  end(): void {
    if (this.buffer.length > 0) {
      // tail에 LF 없는 데이터 남음.
      this.logger.warn({ tailBytes: this.buffer.length }, "rpc stream ended with partial frame");
      this.buffer = Buffer.alloc(0);
    }
  }
}

class RpcWriter {
  private stream: NodeJS.WritableStream;
  constructor(stream: NodeJS.WritableStream) {
    this.stream = stream;
  }
  
  send(frame: object): void {
    const line = JSON.stringify(frame) + "\n";
    if (!this.stream.write(line)) {
      // backpressure. 다음 drain 까지 기다림.
      // child stdin에서 drain 처리.
    }
  }
  
  end(): void {
    this.stream.end();
  }
}
```

### 4.3 Child spawn

```typescript
export async function createPiRpcClient(opts): Promise<PiRpcClient> {
  // 1) Spawn arguments.
  // DCR-004: --no-update-check 제거 (pi에 해당 flag 없음 → --offline로 대체).
  //   --no-prompt-templates / --no-themes / --no-context-files 추가.
  //   noUserExtensions / noUserSkills 토글은 무조건 ON으로 고정 (배포 봇이 user
  //   auto-discovery channel을 honor할 정당한 사유 없음).
  const args = [
    "--mode", "rpc",
    "--offline",                       // disables update check + all startup network calls
    "--no-extensions",                 // block HOME + cwd extension auto-discovery
    "--no-skills",                     // block skill auto-discovery
    "--no-prompt-templates",           // block prompt template auto-discovery
    "--no-themes",                     // block theme auto-discovery
    "--no-context-files",              // block AGENTS.md / context-files auto-discovery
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
  


**Extension isolation policy** (DCR-004): parent는 모든 pi auto-discovery channel을 차단하면서 pi-via-discord policy extension만 로드해야 한다. pi가 auto-discovery하는 channel은:

- `~/.pi/agent/extensions/*.ts` (HOME global)
- `<cwd>/.pi/extensions/*.ts` (project-local)
- 동일 패턴의 skills / prompt-templates / themes / context-files

위 §4.3 spawn args block의 다섯 개 `--no-*` 플래그가 이를 차단한다. 추가로 parent는 spawn 시 **HOME 환경변수를 parent-managed 빈 디렉터리로 override**해야 한다 (§4.14 child-env). 이는 사용자가 우리 봇 외부에서 자신의 pi에 등록한 `~/.pi/agent/extensions/`가 우리 child에 새어들지 않도록 하는 마지막 방어선이다.

정식 invocation 전략 (유일):

1. 위 spawn arg set과 controlled HOME env로 spawn한다. `--extension <policy>`로 우리 policy extension만 명시 로드.
2. **Startup capability probe**: parent 부팅 시 일회성 pi instance를 spawn해 동일한 flag/env set으로 띄우고, HOME과 cwd auto-discovery root에 합성 테스트 extension을 미리 깔아둔다. probe는 "정책 extension만 로드되고 합성 테스트 extension은 로드되지 않음"을 확인한다. 결과는 `(piVersion, policyExtensionChecksum)` 키로 캐시.
3. probe가 실패하면 (합성 auto-discovery extension이 child에 로드됨) parent startup을 **중단**한다 (fail-closed). 대안 strategy 2는 없다 — `--extensions-dir` 플래그는 pi에 존재하지 않으며 안전한 fallback 자체가 없다. 새 pi 버전과의 호환성이 확인될 때까지 봇은 동작을 거부한다.

probe 결과는 `settings.pi_extension_isolation_strategy`에 저장. `pi --version` 또는 policy extension checksum이 바뀌면 다시 probe.

전략 enum:

```typescript
export type ExtensionIsolationStrategy =
  | "verified"        // probe 성공, spawn args 신뢰 가능
  | "unverified"      // probe 미실행 (M12 sandbox 전); 호출자가 진행 여부 결정
  | "fail_closed";    // probe 실패; parent가 child를 spawn하지 않음
```

  // 2) piBinary가 npx 사용 시 binary args가 prefix됨.
  const cmd = opts.spawnOptions.piBinary.command;
  const finalArgs = [...opts.spawnOptions.piBinary.args, ...args];
  
  // 3) Managed child spawn (§13).
  let managed: ManagedChild;
  try {
    managed = await opts.platform.spawnChild({
      command: cmd,
      args: finalArgs,
      cwd: opts.spawnOptions.cwd,
      env: opts.spawnOptions.env,
      stdio: { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      detach: true,                  // POSIX setsid
      jobName: `pi-via-discord-${opts.jobId}`,
    });
  } catch (err) {
    throw new PiChildSpawnFailed(`spawn failed: ${err}`);
  }
  
  // 4) RpcReader / Writer setup.
  const reader = new RpcReader({ maxFrameBytes: 16 * 1024 * 1024, logger: opts.logger });
  const writer = new RpcWriter(managed.stdin!);
  
  managed.stdout!.on("data", (chunk: Buffer) => reader.feed(chunk));
  managed.stdout!.on("end", () => reader.end());
  
  // 5) PiRpcClient 인스턴스.
  const client = new PiRpcClientImpl({
    managed,
    reader,
    writer,
    jobId: opts.jobId,
    workspaceId: opts.workspaceId,
    logger: opts.logger,
  });
  
  // 6) Ready handshake (timeout 적용).
  const readyTimeout = opts.readyTimeoutMs ?? 30_000;
  await Promise.race([
    client.waitForReady(),
    new Promise<void>((_, reject) =>
      setTimeout(() => reject(new PiRpcReadyTimeout(`ready not received in ${readyTimeout}ms`)), readyTimeout),
    ),
  ]).catch(async (err) => {
    // Cleanup.
    await opts.platform.killProcessTree(managed.handle, "force");
    throw err;
  });
  
  return client;
}
```

### 4.4 Ready handshake

pi RPC 프로토콜의 시작:

```jsonl
{"type": "ready"}
```

이 frame을 만나기 전까진 어떤 command도 보내면 안 됨 (pi가 garbage로 처리).

```typescript
class PiRpcClientImpl implements PiRpcClient {
  private readyResolve?: () => void;
  private readyReject?: (err: Error) => void;
  readyPromise: Promise<void>;
  
  constructor(...) {
    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    
    this.reader.on("frame", (frame: any) => this.handleFrame(frame));
    // DCR-002: RpcReader only emits "error" (fatal). parse_error is gone.
    this.reader.on("error", (err) => this.emit("rpc_error", err));
    
    this.managed.stderr?.on("data", (chunk: Buffer) => {
      this.emit("stderr", chunk.toString("utf8"));
    });
    
    this.managed.exit.then((info) => {
      const exitInfo: ChildExitInfo = {
        code: info.code,
        signal: info.signal,
        durationMs: info.durationMs,
        killedByUs: info.killedByUs,
        reason: this.deriveExitReason(info),
      };
      if (this.readyReject) {
        this.readyReject(new PiChildCrashed(`exit before ready: code=${info.code} signal=${info.signal}`));
        this.readyReject = undefined;
      }
      this.emit("exit", exitInfo);
    }).catch((err) => this.logger.error({ err }, "managed.exit failed"));
  }
  
  waitForReady(): Promise<void> { return this.readyPromise; }
  
  private handleFrame(frame: any): void {
    if (typeof frame !== "object" || frame === null) {
      this.emit("rpc_error", new PiRpcProtocolError("frame is not an object"));
      return;
    }
    
    // 1) ready
    if (frame.type === "ready") {
      // session_id는 후속 get_state로 얻을 수 있음. ready frame에 있으면 보존.
      if (typeof frame.sessionId === "string") this.sessionId = frame.sessionId;
      this.readyResolve?.();
      this.readyResolve = undefined;
      this.readyReject = undefined;
      return;
    }
    
    // 2) RPC response (id 매칭).
    if (frame.type === "response" && typeof frame.id === "string") {
      const p = this.pendingCalls.get(frame.id);
      if (!p) {
        this.logger.warn({ id: frame.id, command: frame.command }, "rpc response without pending call");
        return;
      }
      this.pendingCalls.delete(frame.id);
      if (frame.success) p.resolve(frame.data);
      else p.reject(new PiRpcProtocolError(`rpc error: ${frame.error?.message ?? "unknown"}`));
      return;
    }
    
    // 3) Extension UI request.
    if (frame.type === "extension_ui_request") {
      this.emit("ui_request", frame as RpcExtensionUiRequest);
      return;
    }
    
    // 4) Extension UI response — 우리가 보낸 것이므로 들어올 일 없음. 무시.
    if (frame.type === "extension_ui_response") {
      this.logger.warn({ frame }, "unexpected ui_response from child");
      return;
    }
    
    // 5) Event (agent_start, message_update, agent_end, etc.).
    if (typeof frame.type === "string") {
      this.emit("event", frame as RpcEvent);
      return;
    }
    
    this.logger.warn({ frame }, "unknown frame shape");
  }
}
```

### 4.5 Event stream 처리

pi의 event types와 우리 처리:

| Event type | 처리 |
|---|---|
| `agent_start` | sessionId 갱신, watchdog 시작, `job_events.started` 적재, §09에 turn 시작 알림 |
| `message_update` | assistantMessageEvent를 분석해 tool_call / tool_result / text_delta / thinking 등 추출. §09에 stream payload 전달 |
| `agent_end` | watchdog disarm, finalize 후보, §09에 turn 종료 알림 |
| `auto_retry_start` | `job_events.auto_retry_start`, §09에 안내 표시 |
| `auto_retry_end` | `job_events.auto_retry_end` |
| `extension_ui_request` | §08 (approval)에 forward + 응답 받아 stdin에 sendUiResponse |
| `session_start`, `session_switch` | session_id 갱신 |
| 알 수 없는 type | warn 로그, skip |

```typescript
class JobRunner {
  async runJob(active: ActiveJob, req: any): Promise<void> {
    const job = this.jobs.getById(active.jobId)!;
    const workspace = req.workspace;
    const project = this.projects.getById(workspace.projectId)!;

    // 0) Job baseline은 job 시작 직전에 git에서 읽고 jobs.baseline_commit에 저장한다.
    const baselineCommit = await this.git.revParseHead(workspace.worktreePath);
    active.baselineCommit = baselineCommit;
    this.jobs.updateBaselineCommit(active.jobId, baselineCommit);
    
    // 1) Worktree integrity check.
    const integrity = await this.git.integrityCheck({
      workspaceId: workspace.id,
      worktreePath: workspace.worktreePath,
      branchName: workspace.branchName,
      baseBranch: workspace.baseBranch,
      baselineCommit: this.jobs.lastSuccessfulBaselineForWorkspace(workspace.id),
      lastJobFinishedAt: this.jobs.lastFinishedAtForWorkspace(workspace.id),
    });
    if (!integrity.ok) {
      if (integrity.reason === "external_changes") {
        // confirm UX. 사용자 응답 대기.
        const proceed = await this.approval.confirmExternalChanges({
          workspaceId: workspace.id,
          jobId: active.jobId,
          details: integrity.details!,
        });
        if (!proceed) {
          return this.finalizeJob(active, "cancelled", "external_changes_denied");
        }
        this.workspaces.clearExternalChanges(workspace.id, { lastIntegrityCheckAt: new Date().toISOString() });
      } else {
        // quarantine 또는 orphan.
        await this.handleIntegrityFailure(active, workspace, integrity);
        return;
      }
    }
    
    // 2) Pi binary resolve.
    const piBinary = await this.platform.resolvePiBinary({
      configured: this.config.pi.command,
      allowNpx: this.config.pi.allowNpxFallback ?? false,
      cacheKey: "global",
    });
    
    // 3) Child env.
    const env = this.childEnv.build({
      workspaceId: workspace.id,
      jobId: active.jobId,
      requestedBy: job.requestedBy,
      projectRepoPath: project.repoPath,
      worktreePath: workspace.worktreePath,
    });
    
    // 4) Spawn.
    let client: PiRpcClient;
    try {
      client = await createPiRpcClient({
        platform: this.platform,
        logger: this.logger.child({ jobId: active.jobId, workspaceId: workspace.id }),
        jobId: active.jobId,
        workspaceId: workspace.id,
        spawnOptions: {
          piBinary,
          cwd: workspace.worktreePath,
          env,
          sessionId: workspace.piSessionId ?? null,
          sessionDir: this.config.storage.piSessionDir(workspace.id),
          policyExtensionPath: this.policyExtensionPath,
          tools: this.config.pi.tools,
          extraExtensions: this.config.pi.extraExtensions,
          noUserExtensions: this.config.pi.loadUserExtensions === false,
          noUserSkills: this.config.pi.loadUserSkills === false,
          thinking: this.config.pi.thinking,
          provider: this.config.pi.provider,
          model: this.config.pi.model,
        },
        readyTimeoutMs: this.config.pi.readyTimeoutMs ?? 30_000,
      });
    } catch (err) {
      this.jobEvents.append(active.jobId, "rpc_disconnected", { reason: "spawn_failed", error: String(err) });
      return this.finalizeJob(active, "failed", `spawn_failed: ${err}`);
    }
    
    active.rpcClient = client;
    this.jobs.transitionToRunning(active.jobId, {
      childPid: client.pid,
      childStartTime: client.startTime.toString(),
      processHandleJson: JSON.stringify(serializeProcessHandle(client.processHandle)),
      startedAt: new Date().toISOString(),
    });
    this.jobEvents.append(active.jobId, "rpc_ready", { ts: new Date().toISOString() });
    
    // 5) get_state로 sessionId 확인.
    if (!workspace.piSessionId) {
      try {
        const state = await client.call<{ sessionId: string }>("get_state", {}, { timeoutMs: 10_000 });
        if (state?.sessionId) {
          this.workspaces.setPiSessionId(workspace.id, state.sessionId, { source: "system", actor: "system" });
        }
      } catch (err) {
        this.logger.warn({ err, jobId: active.jobId }, "get_state failed");
      }
    }
    
    // 6) Event 핸들러 wiring.
    this.wireEventHandlers(client, active, req);
    
    // 7) Watchdog arm.
    this.watchdog.arm({
      jobId: active.jobId,
      idleMs: active.watchdog.idleMs,
      hardMs: active.watchdog.hardMs,
      onIdleTimeout: () => this.handleWatchdogTimeout(active, "idle"),
      onHardTimeout: () => this.handleWatchdogTimeout(active, "hard"),
    });
    
    // 8) prompt 명령 전송.
    const prompt = this.composePrompt(req);
    try {
      await client.call("prompt", { message: prompt, streamingBehavior: "followUp" }, { timeoutMs: 0 });
      // call은 RPC response를 기다리지만 prompt의 응답은 agent_end 후 또는 별도.
      // 실제 pi의 prompt RPC가 즉시 ack를 반환하면 다음 줄로. 아니면 별도 streaming.
    } catch (err) {
      this.logger.error({ err, jobId: active.jobId }, "prompt call failed");
      return this.finalizeJob(active, "failed", `prompt_failed: ${err}`);
    }
    
    // 9) Exit 대기 — 정상 종료 시 agent_end event 후 stdin close.
    await new Promise<void>((resolve) => {
      client.on("exit", (exitInfo) => {
        this.handleChildExit(active, exitInfo);
        resolve();
      });
    });
  }
  
  private wireEventHandlers(client: PiRpcClient, active: ActiveJob, req: any): void {
    client.on("event", (event) => {
      this.watchdog.notifyActivity(active.jobId);
      
      switch (event.type) {
        case "agent_start":
          this.handleAgentStart(active, event);
          break;
        case "message_update":
          this.handleMessageUpdate(active, event);
          break;
        case "agent_end":
          this.handleAgentEnd(active, event);
          break;
        case "auto_retry_start":
          this.jobEvents.append(active.jobId, "auto_retry_start", { reason: (event as any).reason ?? "unknown", attempt: (event as any).attempt ?? 0 });
          break;
        case "auto_retry_end":
          this.jobEvents.append(active.jobId, "auto_retry_end", { ok: (event as any).ok ?? true, attempt: (event as any).attempt ?? 0 });
          break;
        case "session_start":
        case "session_switch":
          if (typeof (event as any).sessionId === "string") {
            this.workspaces.setPiSessionId(active.workspaceId, (event as any).sessionId, { source: "system", actor: "system" });
          }
          break;
        default:
          this.logger.debug({ eventType: event.type }, "unhandled rpc event");
      }
    });
    
    client.on("ui_request", async (uiReq) => {
      this.watchdog.notifyActivity(active.jobId);
      try {
        const response = await this.approval.handleExtensionUiRequest({
          jobId: active.jobId,
          workspaceId: active.workspaceId,
          request: uiReq,
          requestedBy: this.jobs.getById(active.jobId)?.requestedBy ?? "unknown",
        });
        client.sendUiResponse(response);
      } catch (err) {
        this.logger.error({ err, uiReqId: uiReq.id }, "approval handling failed");
        // 안전 default: deny.
        client.sendUiResponse({ type: "extension_ui_response", id: uiReq.id, value: false, error: { message: String(err) } });
      }
    });
    
    client.on("stderr", (chunk) => {
      this.jobLogger(active).warn({ kind: "child_stderr" }, chunk);
    });
    
    client.on("rpc_error", (err) => {
      // DCR-002: rpc_error is fatal to the current pi runtime session.
      // Record audit trail, then escalate to child stop + job=failed.
      this.jobEvents.append(active.jobId, "parser_failed", { where: "rpc_stream", detail: err.message });
      active.terminationIntent = "cancelled";
      this.cancel({
        workspaceId: active.workspaceId,
        jobId: active.jobId,
        reason: `rpc_protocol_error: ${err.message}`,
        requestedBy: "system",
      }).catch((cancelErr) => this.logger.error({ err: cancelErr, jobId: active.jobId }, "rpc_error cancel failed"));
    });
  }
  
  private handleMessageUpdate(active: ActiveJob, event: any): void {
    // assistantMessageEvent에서 tool_call / text_delta 등을 추출.
    const ame = event.assistantMessageEvent;
    if (!ame || typeof ame !== "object") return;
    
    switch (ame.type) {
      case "text_delta":
        this.reply.appendTextDelta(active.jobId, ame.delta ?? "");
        break;
      case "tool_call":
        this.handleToolCall(active, ame);
        break;
      case "tool_result":
        this.handleToolResult(active, ame);
        break;
      case "thinking":
        // 보존만 (default off in UI).
        this.reply.appendThinking(active.jobId, ame.delta ?? "");
        break;
      default:
        this.logger.trace({ ameType: ame.type }, "unhandled assistantMessageEvent");
    }
  }
  
  private handleToolCall(active: ActiveJob, ame: any): void {
    const toolCallId = ame.toolCallId ?? ulid();
    const toolName = ame.toolName ?? "unknown";
    const argsSummary = this.summarizeToolArgs(toolName, ame.input);
    
    this.jobEvents.append(active.jobId, "tool_started", { toolCallId, toolName, argsSummary });
    this.reply.appendToolStart(active.jobId, { toolCallId, toolName, argsSummary });
  }
  
  private handleToolResult(active: ActiveJob, ame: any): void {
    const toolCallId = ame.toolCallId ?? "";
    const toolName = ame.toolName ?? "unknown";
    const durationMs = ame.durationMs ?? 0;
    const ok = ame.success !== false;
    
    this.jobEvents.append(active.jobId, "tool_finished", { toolCallId, toolName, durationMs, ok });
    this.reply.appendToolFinish(active.jobId, { toolCallId, toolName, durationMs, ok, resultPreview: this.summarizeToolResult(ame) });
  }
}
```

### 4.6 stdout chunk 처리

`RpcReader.feed(chunk)`가 이미 chunk 경계 안전. 추가 고려:

- pi가 한 줄에 여러 frame을 packing할 수 없으므로 LF가 frame separator.
- pi가 매우 큰 frame (예: 큰 attachment 전송)을 보내면 maxFrameBytes 초과 → protocol error로 처리.
- pi의 console output(stderr)은 별도 channel이므로 stdout만 RPC.

### 4.7 Cancel/abort 흐름

세 가지 layer로 escalate:

1. **RPC abort** (graceful, ms 단위) — pi가 현재 tool turn 후 정리 후 종료.
2. **stdin close** — pi가 stdin EOF 받고 cleanup 후 종료 (RPC abort보다 완전).
3. **SIGTERM** (POSIX) / stdin close (Windows) — OS 신호로 정리 요청.
4. **SIGKILL** — 강제 종료.

```typescript
async cancel(opts): Promise<{ cancelled: boolean; reason: string }> {
  const active = this.registry.active.get(opts.workspaceId);
  if (!active) {
    // queue에 있는지.
    const queue = this.registry.queues.get(opts.workspaceId) ?? [];
    const idx = queue.findIndex((q) => q.jobId === opts.jobId);
    if (idx >= 0) {
      const job = queue[idx];
      queue.splice(idx, 1);
      this.jobs.transitionToCancelled(job.jobId, { terminationReason: opts.reason, finishedAt: new Date().toISOString() });
      this.jobEvents.append(job.jobId, "cancel_requested", { requestedBy: opts.requestedBy, reason: opts.reason });
      return { cancelled: true, reason: "removed_from_queue" };
    }
    return { cancelled: false, reason: "no_active_job" };
  }
  
  if (opts.jobId && active.jobId !== opts.jobId) {
    return { cancelled: false, reason: "different_job_id" };
  }
  
  this.jobEvents.append(active.jobId, "cancel_requested", { requestedBy: opts.requestedBy, reason: opts.reason });
  active.handle.status = "cancelling";
  active.terminationIntent = opts.reason.startsWith("watchdog_") ? "watchdog_timeout" : "cancelled";
  
  // 1) RPC abort 시도.
  if (active.rpcClient) {
    try {
      await active.rpcClient.call("abort", {}, { timeoutMs: 5000 });
    } catch (err) {
      this.logger.warn({ err, jobId: active.jobId }, "rpc abort failed");
    }
    
    // 2) stdin close.
    try {
      active.rpcClient.closeStdin();
    } catch { /* 무시 */ }
  }
  
  // 3) Grace period.
  const graceMs = this.config.runtime.cancelGraceMs ?? 5000;
  const startWait = Date.now();
  while (Date.now() - startWait < graceMs) {
    if (!this.registry.active.has(opts.workspaceId)) return { cancelled: true, reason: "graceful" };
    await sleep(200);
  }
  
  // 4) Force kill.
  if (active.rpcClient) {
    await this.platform.killProcessTree(active.rpcClient.processHandle, "force").catch((err) => {
      this.logger.error({ err, jobId: active.jobId }, "force kill failed");
    });
  }
  
  // 5) Wait again briefly.
  const startWait2 = Date.now();
  while (Date.now() - startWait2 < 5000) {
    if (!this.registry.active.has(opts.workspaceId)) return { cancelled: true, reason: "forceful" };
    await sleep(200);
  }
  
  return { cancelled: true, reason: "force_unresponsive" };       // exit handler가 정리할 것.
}

private handleChildExit(active: ActiveJob, exitInfo: ChildExitInfo): void {
  this.watchdog.disarm(active.jobId);
  
  const status = this.deriveFinalStatus(active, exitInfo);
  this.jobs.transitionToTerminal(active.jobId, {
    status,
    finishedAt: new Date().toISOString(),
    exitCode: exitInfo.code,
    terminationReason: exitInfo.reason,
  });
  this.jobEvents.append(active.jobId, "finished", {
    exitCode: exitInfo.code,
    durationMs: exitInfo.durationMs,
    status,
  });
  
  // §09 reply finalize.
  this.reply.finalize(active.jobId, { status, exitCode: exitInfo.code });
  
  if (active.rpcClient) {
    active.rpcClient.dispose();
  }
}

private deriveFinalStatus(active: ActiveJob, exitInfo: ChildExitInfo): JobStatus {
  if (active.terminationIntent === "watchdog_timeout" || exitInfo.reason === "watchdog_timeout") return "timed_out";
  if (active.terminationIntent === "cancelled" || exitInfo.reason === "cancelled") return "cancelled";
  if (exitInfo.code === 0) return "success";
  return "failed";
}
```

### 4.8 Watchdog

```typescript
export function createWatchdog(opts: { logger: Logger }): Watchdog {
  interface Timer {
    jobId: string;
    idleMs: number;
    hardMs: number;
    lastActivity: number;
    armedAt: number;
    onIdle: () => void;
    onHard: () => void;
    interval: NodeJS.Timer;
  }
  const timers = new Map<string, Timer>();
  let resetCount = 0;
  
  function tick(jobId: string) {
    const t = timers.get(jobId);
    if (!t) return;
    const now = Date.now();
    if (now - t.armedAt >= t.hardMs) {
      timers.delete(jobId);
      clearInterval(t.interval);
      try { t.onHard(); } catch (err) { opts.logger.error({ err, jobId }, "watchdog onHard failed"); }
      return;
    }
    if (now - t.lastActivity >= t.idleMs) {
      timers.delete(jobId);
      clearInterval(t.interval);
      try { t.onIdle(); } catch (err) { opts.logger.error({ err, jobId }, "watchdog onIdle failed"); }
      return;
    }
  }
  
  return {
    arm({ jobId, idleMs, hardMs, onIdleTimeout, onHardTimeout }) {
      this.disarm(jobId);
      const interval = setInterval(() => tick(jobId), 1000);
      timers.set(jobId, {
        jobId,
        idleMs,
        hardMs,
        lastActivity: Date.now(),
        armedAt: Date.now(),
        onIdle: onIdleTimeout,
        onHard: onHardTimeout,
        interval,
      });
    },
    
    notifyActivity(jobId) {
      const t = timers.get(jobId);
      if (!t) return;
      t.lastActivity = Date.now();
      resetCount += 1;
    },
    
    disarm(jobId) {
      const t = timers.get(jobId);
      if (!t) return;
      clearInterval(t.interval);
      timers.delete(jobId);
    },
    
    stats() {
      return { armed: timers.size, idleResets: resetCount };
    },
  };
}

private handleWatchdogTimeout(active: ActiveJob, kind: "idle" | "hard"): void {
  this.logger.warn({ jobId: active.jobId, kind }, "watchdog timeout");
  this.jobEvents.append(active.jobId, "killed", { signal: "SIGKILL", reason: `watchdog_${kind}` });
  this.cancel({
    workspaceId: active.workspaceId,
    jobId: active.jobId,
    reason: `watchdog_${kind}_timeout`,
    requestedBy: "system",
  }).catch((err) => this.logger.error({ err, jobId: active.jobId }, "watchdog cancel failed"));
}
```

### 4.9 RPC framing helper 호출 예

```typescript
// abort 명령:
await client.call("abort", {});

// get_state:
const state = await client.call<{ sessionId: string; status: string }>("get_state", {});

// set_steering_mode:
await client.call("set_steering_mode", { mode: "all" });

// switch_session:
await client.call("switch_session", { sessionId: "new-id" });
```

각 command의 RPC wire format은 pi RPC docs (실제 명세는 `src/modes/rpc/rpc-types.ts`). 본 spec은 사용 패턴만.

### 4.10 prompt 명령과 steering

mutate batch가 들어오면:

```typescript
private composePrompt(req: { batch: DebounceBatch; workspace: WorkspaceRow; attachments?: AttachmentDecision[]; riskRaised: boolean }): string {
  const lines: string[] = [];
  
  // 1) requester identity prefix (안전한 attribution).
  // pi 안에서는 이 prefix가 user message로 prepend됨.
  lines.push(`[Discord workspace: ${req.workspace.threadName}, branch: ${req.workspace.branchName}]`);
  
  if (req.riskRaised) {
    lines.push(`[Note: parser confidence low; treat destructive operations with extra caution. Confirm before executing.]`);
  }
  
  // 2) attachment inline content.
  for (const a of req.attachments ?? []) {
    if (a.decision === "accepted_inline" || a.decision === "truncated_summary") {
      lines.push(`[Attachment: ${a.filename}]`);
      lines.push(a.inlineContent ?? "");
    }
  }
  
  // 3) Actual content (debounce batch combined).
  lines.push("");
  lines.push(req.batch.combinedContent);
  
  return lines.join("\n");
}
```

Steering: 사용자가 job 진행 중에 "잠깐, 그렇게 말고..." 같은 추가 메시지를 보낸 경우. `set_steering_mode`가 'all'이면 즉시 inject, 'after-current-tool'이면 다음 tool 호출 전 inject. config:

```yaml
runtime:
  steeringMode: all          # all | after_current_tool | block
  interruptMode: wait         # wait | always
```

control bus가 steering 결정. 본 spec의 `composePrompt`는 첫 prompt만.

### 4.11 Control bus

```typescript
export function createControlBus(opts: { jobDispatcher: JobDispatcher; jobs: JobRepo; outbox: OutboxService; logger: Logger }): ControlBus {
  return {
    async dispatch(opts2) {
      const { msg, workspace, role, classification } = opts2;
      
      if (!classification.commandAlias) {
        opts.logger.warn({ msgId: msg.messageId }, "control lane but no command alias");
        return;
      }
      
      const command = classification.commandAlias.command;
      
      // viewer는 자기 job의 cancel만.
      if (role === "viewer" && command !== "pi.cancel") {
        opts.logger.info({ msgId: msg.messageId, role, command }, "viewer command rejected");
        return;
      }
      
      switch (command) {
        case "pi.cancel": {
          const active = opts.jobDispatcher.getActiveJob(workspace.id);
          if (!active) {
            opts.outbox.enqueue({ threadId: workspace.threadId, kind: "system_notice", payload: { templateId: "job.no_active_job", args: {} } });
            return;
          }
          if (role === "viewer") {
            const jobRow = opts.jobs.getById(active.jobId);
            if (jobRow?.requestedBy !== msg.authorId) return;       // 자기 job 아님.
          }
          await opts.jobDispatcher.cancel({
            workspaceId: workspace.id,
            jobId: active.jobId,
            reason: "user_cancel",
            requestedBy: msg.authorId,
          });
          break;
        }
        case "pi.mode": {
          // mode 전환 명령. 자세한 args parsing은 classification.commandAlias.args.
          // 예시 구현 생략.
          break;
        }
      }
    },
  };
}
```

### 4.12 Graceful → force kill escalation

`§4.7 cancel`에서 이미 박힌 흐름:

1. `client.call("abort", {})` (timeoutMs 5000)
2. `client.closeStdin()`
3. config.runtime.cancelGraceMs (default 5000ms) 대기
4. `platform.killProcessTree(handle, "force")` (SIGKILL on POSIX, Win32 Job Object supervisor force-stop on Windows)
5. 추가 5000ms 대기 후 exit handler가 정리

이 5+5 초 합계가 cancel의 worst case latency. 사용자에게는 "Cancelling..." 상태로 표시 후 결과.

### 4.13 Stderr 처리

pi의 stderr는 사람-읽기 로그 (RPC 채널은 stdout). 모든 stderr는 child의 jobLogger에 그대로 적재. 사용자에게 표시 안 함 (디버그용).

```typescript
private jobLogger(active: ActiveJob): JobLogger {
  return this.observability.createJobLogger({
    parent: this.logger,
    jobId: active.jobId,
    workspaceId: active.workspaceId,
    logDir: this.config.observability.jobLogDir,
  });
}
```

### 4.14 Child env builder

This section is the canonical, complete env allow/block enumeration for child processes. `BLOCK_PATTERNS` and `ALLOW_BUT_OVERRIDE` below are not examples; they are the required implementation lists. §00 only states invariants and delegates list authority here.

```typescript
export function createChildEnvBuilder(opts: {
  platform: PlatformAdapter;
  config: Config;
  commitAuthor: CommitAuthorBuilder;
  /**
   * DCR-004: pi child가 사용할 격리된 HOME 디렉터리.
   * Parent process lifetime 동안 한 번 생성되는 빈 디렉터리.
   * pi의 `~/.pi/agent/extensions/` auto-discovery가 우리 child에 새어드는 것을 차단한다.
   * 권장 위치: `<config.paths.home>/pi-child-home/`.
   */
  piChildHome: string;
}): ChildEnvBuilder {
  const BLOCK_PATTERNS = [
    /^DISCORD_/i,
    /^PI_VIA_DISCORD_/i,
    /_API_KEY$/i,
    /^OPENAI_/i,
    /^ANTHROPIC_/i,
    /^GOOGLE_/i,
    /^AWS_/i,
    /^GITHUB_TOKEN$/i,
    /^GH_TOKEN$/i,
    /^NPM_TOKEN$/i,
    /^SLACK_/i,
    /^TWILIO_/i,
    /TOKEN/i,
    /PASSWORD/i,
    /SECRET/i,
  ];
  
  const ALLOW_BUT_OVERRIDE = new Set([
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TZ",
    "TMPDIR", "TEMP", "TMP",
    "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
    "LANG", "LC_ALL", "LC_CTYPE",
  ]);
  
  return {
    build({ workspaceId, jobId, requestedBy, projectRepoPath, worktreePath }) {
      // 1) baseEnv: ALLOW_BUT_OVERRIDE에 해당하는 키만 process.env에서 복사.
      const baseEnv: NodeJS.ProcessEnv = {};
      for (const key of ALLOW_BUT_OVERRIDE) {
        // Windows는 case-insensitive.
        const actualKey = Object.keys(process.env).find((k) => k.toUpperCase() === key.toUpperCase());
        if (actualKey && typeof process.env[actualKey] === "string") {
          baseEnv[actualKey] = process.env[actualKey];
        }
      }
      
      // 2) BLOCK 패턴 한 번 더 확인 (방어적).
      for (const key of Object.keys(baseEnv)) {
        if (BLOCK_PATTERNS.some((p) => p.test(key))) {
          delete baseEnv[key];
        }
      }

      // 3) provider env는 기본 차단이다. 꼭 필요한 경우에만 explicit allow.
      // 이 allowlist 변경은 §9 설계 변경 필수 영역이다.
      for (const key of opts.config.pi.providerEnvAllow ?? []) {
        if (BLOCK_PATTERNS.some((p) => p.test(key)) && !opts.config.runtime.childEnvExtraAllow.includes(key)) {
          continue;
        }
        if (typeof process.env[key] === "string") {
          baseEnv[key] = process.env[key];
        }
      }
      
      // 4) inject: GIT_AUTHOR_*, GIT_COMMITTER_*, 그리고 안내용 PI_VIA_DISCORD_*.
      const inject: Record<string, string> = {};
      
      const authorEnv = opts.commitAuthor.build({ requestedBy, workspaceId });
      Object.assign(inject, authorEnv);
      
      // commit trailer는 child env로 inject하지 않는다.
      // commit attribution은 GIT_AUTHOR_* / GIT_COMMITTER_*와 §11 managed hook 정책으로만 처리한다.
      
      // PI_VIA_DISCORD_* identity (child가 자기 컨텍스트 알게).
      inject["PI_VIA_DISCORD_WORKSPACE_ID"] = workspaceId;
      inject["PI_VIA_DISCORD_JOB_ID"] = jobId;
      inject["PI_VIA_DISCORD_WORKTREE"] = worktreePath;
      inject["PI_VIA_DISCORD_PROJECT_REPO"] = projectRepoPath;
      inject["PI_VIA_DISCORD_REQUESTED_BY"] = requestedBy;
      
      // protected branches (policy extension이 읽음).
      inject["PI_VIA_DISCORD_PROTECTED_BRANCHES"] = JSON.stringify(opts.config.git.protectedBranches);

      // DCR-004: HOME override — pi-via-discord-managed empty home dir로 강제 override.
      // 이유: pi가 ~/.pi/agent/extensions/ 를 auto-discover하므로, 사용자의 실제
      // HOME이 새어들면 --no-extensions로 차단했더라도 우회 가능성이 남는다.
      // piChildHome은 parent process lifetime 동안 한 번만 생성되는 빈 디렉터리
      // (예: <config.paths.home>/pi-child-home/) 이며, 부팅 시 비워둔다.
      // POSIX: HOME 하나만 override. Windows: USERPROFILE / HOMEDRIVE / HOMEPATH 세 개 모두.
      inject["HOME"] = opts.piChildHome;
      if (process.platform === "win32") {
        inject["USERPROFILE"] = opts.piChildHome;
        // HOMEDRIVE = "C:"  (드라이브 prefix); HOMEPATH = "\Users\..." (drive 이후).
        const m = /^([A-Za-z]:)(.*)$/.exec(opts.piChildHome);
        if (m !== null) {
          inject["HOMEDRIVE"] = m[1];
          inject["HOMEPATH"] = m[2];
        }
      }
      
      // 5) PlatformAdapter.buildChildEnv 호출.
      const finalEnv = opts.platform.buildChildEnv({
        baseEnv,
        inject,
        preservePath: true,
        injectLocale: true,
      });
      
      return finalEnv;
    },
  };
}
```

핵심 invariant:

- `DISCORD_TOKEN`은 절대 child에 전달되지 않는다.
- `*_API_KEY`도 명시적으로 `providerEnvAllow`에 박지 않은 한 차단.
- `PI_VIA_DISCORD_*` env는 우리가 명시 inject만 — process.env에 의도와 다른 PI_VIA_DISCORD_*가 있어도 차단.

## 5. 외부 의존성

- `@pi-via-discord/storage` — JobRepo, JobEventRepo, WorkspaceRepo, ProjectRepo.
- `@pi-via-discord/platform` — PlatformAdapter (spawn, killProcessTree, resolvePiBinary, buildChildEnv).
- `@pi-via-discord/git` — GitService, WorktreeService, CommitAuthorBuilder.
- `@pi-via-discord/observability` — Logger, JobLogger, MetricsRegistry.
- `@pi-via-discord/config` — Config.
- 내부: `WorkspaceService` (status query), `ApprovalService` (§08), `ReplyRenderer` (§09).
- npm: `execa@^9`, `ulid`, `node:events`, `node:stream`.

## 6. 에러 처리

```typescript
export class JobRuntimeError extends BaseError {}
export class PiChildSpawnFailed extends JobRuntimeError {}
export class PiRpcReadyTimeout extends JobRuntimeError {}
export class PiRpcProtocolError extends JobRuntimeError {}
export class PiChildCrashed extends JobRuntimeError {}
export class JobAborted extends JobRuntimeError {}
export class JobWatchdogTimeout extends JobRuntimeError {}
```

처리 정책:

- spawn 실패 → job status='failed' + reason. 다음 job 시작.
- ready timeout → child kill + job status='failed'.
- protocol error (단발 parse error 포함, oversized frame 포함) → current pi runtime session 에 fatal. DCR-002. child를 supervisor 통해 stop, job=failed (또는 watchdog 이미 escalate한 경우 timed_out), RpcReader buffer 폐기, 다음 frame 처리 안 함. Discord bot parent 프로세스는 살아남고 다른 workspace/job 영향 없음. 누적/회복 흐름 없음.
- exit code != 0 → status='failed' (단, killedByUs=true면 'cancelled' 또는 'timed_out').
- mutate job finalize 시 `workspaces.last_job_finished_at`을 갱신한다. 성공적으로 changed files 계산/사용자 안내까지 끝난 경우에는 정책에 따라 `workspaces.baseline_commit`을 새 HEAD로 advance할 수 있다. 단, job별 변경 표시에는 항상 `jobs.baseline_commit`을 사용한다.

## 7. 동시성 정책

- workspace당 동시 mutate job 1개.
- workspace당 동시 read job N개 (config로 cap, 기본 2).
- global concurrency cap (`config.job.globalConcurrentMutate`, 기본 4).
- queue는 FIFO. 같은 workspace에 한해.
- mutate job이 active이면 그 workspace의 control lane(cancel)은 즉시 처리 (queue 우회).
- recovery에서 jobs row가 running 상태로 발견되면: process가 죽었으므로 child도 죽었을 것 (orphan은 별도 stage 5에서 정리), row를 failed로 마무리.

## 8. 테스트 전략

### Unit

- RpcReader chunk 경계: 1byte씩 feed, 줄 단위로 frame 일치.
- U+2028, U+2029가 JSON 안에 있어도 frame 깨짐 없음.
- LF 없이 maxFrameBytes 초과 → error.
- ChildEnvBuilder가 BLOCK 패턴 차단 (모든 패턴 fixture).
- composePrompt format.

### Integration (fake pi binary)

- `test/fixtures/fake-pi.mjs` — RPC mode 모방. ready emit 후 prompt 받으면 단순 응답.
- Ready timeout: fake pi가 ready를 안 보내면 30s timeout 후 kill.
- Cancel cooperative: abort RPC 받으면 fake가 즉시 정리 + exit. measure가 graceMs 안.
- Cancel forceful: fake가 abort를 무시 → SIGTERM/SIGKILL 후 exit.
- Watchdog idle: fake가 event를 안 보내면 idleMs 후 kill.
- extension_ui_request → response 왕복.

### Integration (실제 pi)

- pi가 PATH에 있다면 실제 spawn + 단순 prompt "echo hello" → message_update text_delta 수신.
- session resume: 같은 workspace로 두 번 dispatch, sessionId 일관.

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- RpcReader의 내부 buffer 자료구조. 외부 동작은 `maxFrameBytes=16777216`, LF-delimited JSON, U+2028 비분리로 고정한다.
- 큐의 내부 자료구조. 외부 동작은 workspace FIFO + global FIFO로 고정한다.
- prompt format 내부 helper 분리. Attribution prefix 문자열은 §4.6의 값을 그대로 사용한다.
- stderr logger helper 이름. Log level은 `warn`으로 고정한다.

### 설계 변경 필수

- BLOCK 패턴 축소 (특히 TOKEN/SECRET/API_KEY/DISCORD/PI_DISCORD).
- ALLOW_BUT_OVERRIDE에 새 키 추가.
- providerEnvAllow 또는 childEnvExtraAllow에 secret-like env 추가.
- `noUserExtensions: false` default 변경.
- tools allowlist의 default 확장 (built-in 외 추가).
- ready timeout 변경 (`readyTimeoutMs=30000`).
- cancelGraceMs 변경 (`cancelGraceMs=5000`).
- prompt format의 attribution prefix 제거.
- watchdog의 default idle/hard timeout 변경.
- Node `readline` 사용 (U+2028 분리 문제로 금지).
- protocol error 자동 reconnect (현재 안 함).

## 10. 설계서 cross-ref

- 설계서 §14 (Job & Lane): §4.1 dispatcher.
- 설계서 §17.1 (pi 실행 모델): §4.3 spawn.
- 설계서 §17.2 (parent/child): §2 인터페이스.
- 설계서 §17.3 (env injection): §4.14 builder.
- 설계서 §17.4 (Watchdog): §4.8.
- 설계서 §17.5 (Process tree kill): §4.7, §4.12.
- 설계서 §17.6 (Orphan): §14 recovery에서.
- 설계서 §17.7 (Self-disable): 본 모델에서는 무의미 (재해석: child가 pi 본체이므로).
- 설계서 §17.8 (Child-of-child): §13 platform이 처리.
- 설계서 §28 (Tool trace): §4.5 message_update 처리.

## 11. 변경 영향

- PiRpcClient 인터페이스 변경: §08 (approval)의 UI request 처리 wiring.
- BLOCK env 패턴 변경: 99 ADR + 설계서 §17.3 갱신.
- watchdog 정책 변경: 사용자 가이드 (config defaults).
- prompt format 변경: pi child 동작 검증 + 설계서 §14 갱신.
- spawn argv 변경: pi 버전 호환성 점검.
