# 15 — Observability

이 문서는 로그, metric, 사용자 노출 진단 데이터의 명세다. 모든 logging 호출은 이 패키지를 통과한다.

## 1. 책임 범위

이 패키지는 다음을 한다.

- pino 기반 logger 구성 (main + per-job).
- jsonl 로그 schema와 rotation 정책.
- redactor 통합 (write 직전 통과).
- in-memory metrics registry (counter / gauge / histogram).
- `job_events` kind enum 정의와 append helper.
- `/info`, `/logs` 명령에서 노출되는 데이터 추출 helper.

이 패키지는 다음을 하지 않는다.

- 외부 monitoring 시스템 export (설계서 §22.3 의도적 비범위).
- log 파일 archiving / 압축 (rotation 만 처리).
- distributed tracing (단일 프로세스이므로 의미 약함).

## 2. 인터페이스 정의

`packages/observability/src/index.ts`:

```typescript
export {
  createRootLogger,
  type Logger,
  type LoggerOptions,
  type LogLevel,
} from "./logger.js";

export {
  createJobLogger,
  type JobLogger,
} from "./job-logger.js";

export {
  createMetricsRegistry,
  type MetricsRegistry,
  type Counter,
  type Gauge,
  type Histogram,
} from "./metrics.js";

export {
  JOB_EVENT_KINDS,
  type JobEventKind,
  type JobEventPayload,
  serializeJobEventPayload,
} from "./job-events.js";

export {
  buildInfoSnapshot,
  type InfoSnapshot,
} from "./info.js";
```

### Logger 인터페이스

설계 상 pino의 `Logger` interface를 그대로 export하되, 우리 컨벤션을 좁힌다.

```typescript
import type { Logger as PinoLogger } from "pino";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface LoggerOptions {
  /** root log file path. rotation은 size 기반. */
  filePath: string;
  /** rotation 크기 (bytes). default 16 MiB. */
  rotationSize?: number;
  /** rotation 보관 개수. default 5. */
  rotationFiles?: number;
  /** root level. 환경변수 PI_VIA_DISCORD_LOG_LEVEL이 우선. */
  level?: LogLevel;
  /** dev/test 시 pretty print. */
  pretty?: boolean;
  /** secret redaction을 매 write 직전에 통과. default true. */
  redact?: boolean;
  /** 호출자 정의 context (모든 record에 자동 포함). */
  base?: Record<string, unknown>;
}

export interface Logger {
  readonly level: LogLevel;
  child(bindings: Record<string, unknown>): Logger;
  trace(obj: object, msg?: string): void;
  trace(msg: string): void;
  debug(obj: object, msg?: string): void;
  debug(msg: string): void;
  info(obj: object, msg?: string): void;
  info(msg: string): void;
  warn(obj: object, msg?: string): void;
  warn(msg: string): void;
  error(obj: object, msg?: string): void;
  error(msg: string): void;
  fatal(obj: object, msg?: string): void;
  fatal(msg: string): void;
  flush(): Promise<void>;
}

export function createRootLogger(opts: LoggerOptions): Logger;
```

내부적으로 pino의 `Logger`를 wrapping해서 우리 메서드 시그니처만 노출. 이렇게 하면 pino 버전 변경 시 호출자 영향 최소화.

### JobLogger

```typescript
export interface JobLogger extends Logger {
  readonly jobId: string;
  readonly filePath: string;
  /** child stream을 닫고 fsync. */
  close(): Promise<void>;
}

export function createJobLogger(opts: {
  parent: Logger;
  jobId: string;
  workspaceId: string;
  logDir: string;          // ~/.pi-via-discord/logs/jobs/
  sizeCapMb?: number;      // default 50
  ringBufferOnOverflow?: boolean;  // default true
}): JobLogger;
```

per-job logger는 root logger와 별도 파일에 기록한다. root logger에는 모든 raw job record를 중복 emit하지 않는다. 대신 `job_started`, `job_finished`, `child_stderr_summary`, `redaction_blocked` 같은 짧은 summary만 호출자가 명시적으로 root logger에 남긴다. 중복 emit을 자동화하면 대용량 child output이 main.log를 오염시키고 redaction 비용이 두 배가 된다.

### Metrics

```typescript
export interface MetricsRegistry {
  counter(name: string, labels?: Record<string, string>): Counter;
  gauge(name: string, value: number, labels?: Record<string, string>): void;
  histogram(name: string, value: number, labels?: Record<string, string>): void;
  
  /** 현재 값을 plain object로 dump. /info에서 사용. */
  snapshot(): MetricsSnapshot;
  
  /** 모든 카운터/게이지 리셋. test에서 사용. */
  reset(): void;
}

export interface Counter {
  inc(by?: number): void;
  value(): number;
}

export interface MetricsSnapshot {
  ts: number;
  counters: Record<string, { value: number; labels: Record<string, string> }>;
  gauges: Record<string, { value: number; labels: Record<string, string> }>;
  histograms: Record<string, HistogramSnapshot>;
}

export interface HistogramSnapshot {
  count: number;
  sum: number;
  buckets: Record<string, number>;  // "p50", "p95", "p99"
  min: number;
  max: number;
}

export function createMetricsRegistry(): MetricsRegistry;
```

### JobEvent

```typescript
export const JOB_EVENT_KINDS = [
  "queued",
  "started",
  "tool_started",
  "tool_finished",
  "tool_blocked",
  "stdout_chunk_summary",
  "approval_requested",
  "approval_decided",
  "approval_fingerprint_mismatch",
  "approval_expired",
  "cancel_requested",
  "killed",
  "finished",
  "auto_retry_start",
  "auto_retry_end",
  "parser_failed",
  "redaction_applied",
  "redaction_blocked",
  "nl_command_classified",
  "external_changes_detected",
  "rpc_ready",
  "rpc_disconnected",
] as const;

export type JobEventKind = typeof JOB_EVENT_KINDS[number];

export type JobEventPayload =
  | { kind: "queued"; queuedAt: string }
  | { kind: "started"; pid: number; startTime: string; childCmd: string; sessionId: string | null }
  | { kind: "tool_started"; toolCallId: string; toolName: string; argsSummary: string }
  | { kind: "tool_finished"; toolCallId: string; toolName: string; durationMs: number; ok: boolean }
  | { kind: "tool_blocked"; toolCallId: string; toolName: string; reason: string }
  | { kind: "stdout_chunk_summary"; bytes: number; lines: number }
  | { kind: "approval_requested"; approvalId: string; risk: string; action: string }
  | { kind: "approval_decided"; approvalId: string; decision: "approved" | "denied"; decidedBy: string; durationMs: number }
  | { kind: "approval_fingerprint_mismatch"; approvalId: string; expected: string; actual: string }
  | { kind: "approval_expired"; approvalId: string }
  | { kind: "cancel_requested"; requestedBy: string; reason: string }
  | { kind: "killed"; signal: string; reason: string }
  | { kind: "finished"; exitCode: number | null; durationMs: number; status: string }
  | { kind: "auto_retry_start"; reason: string; attempt: number }
  | { kind: "auto_retry_end"; ok: boolean; attempt: number }
  | { kind: "parser_failed"; where: string; detail: string }
  | { kind: "redaction_applied"; patternId: string; count: number }
  | { kind: "redaction_blocked"; patternId: string; line: number }
  | { kind: "nl_command_classified"; messageHash: string; classified: string; confidence: number }
  | { kind: "external_changes_detected"; files: number; commitsAhead: number }
  | { kind: "rpc_ready"; ts: string }
  | { kind: "rpc_disconnected"; reason: string };

export function serializeJobEventPayload(p: JobEventPayload): string;
```

JobEventRepo의 `append(jobId, kind, payload)` 호출자는 이 enum에 박힌 kind만 쓴다 (typesafe).

상태명 기준:

- job terminal status: `success | failed | cancelled | timed_out`
- approval terminal status: `approved | denied | expired | superseded`

따라서 observability에서도 `succeeded`/`approval_timed_out` 표현을 사용하지 않는다.

### Info snapshot

```typescript
export interface InfoSnapshot {
  pi_discord: {
    version: string;
    buildDate: string;
    nodeVersion: string;
    platform: string;
  };
  pairing: {
    ownerId: string | null;
    applicationId: string | null;
    pairedAt: string | null;
    deviceHostname: string | null;
  };
  runtime: {
    pid: number;
    uptimeSec: number;
    cwd: string;
    runtimeMode: string;          // windows-native | wsl | posix
  };
  discord: {
    connectionStatus: "ready" | "reconnecting" | "degraded" | "disconnected";
    latencyMs: number | null;
    activeGuilds: number;
    lastReady: string | null;
  };
  pi: {
    binary: string;
    version: string;
    source: string;
  };
  workspaces: {
    active: number;
    running: number;
    queued: number;
    quarantined: number;
    failedCreate: number;
  };
  approvals: {
    pending: number;
    decided24h: number;
    expired24h: number;
  };
  jobs: {
    last24h: { success: number; failed: number; cancelled: number; timedOut: number };
  };
  policy: {
    enforcement: "strong" | "mediated" | "best_effort";
    protectedBranches: string[];
    childPiToolHook: boolean;
    commandWrapper: boolean;
  };
  redaction: {
    matchesLast24h: Record<string, number>;
    blockedLast24h: number;
  };
}

export function buildInfoSnapshot(opts: {
  db: Database;
  metrics: MetricsRegistry;
  config: Config;
  startTs: number;
  discordClient: DiscordClient | null;
  piResolution: ResolvedPiBinary | null;
}): InfoSnapshot;
```

## 3. 데이터 모델

### 3.1 Log record schema

모든 record는 pino 표준 + 우리 확장:

```jsonc
{
  "time": 1715000000000,           // ms epoch
  "level": 30,                     // pino numeric; 30=info
  "pid": 12345,                    // process pid
  "hostname": "...",
  
  // 우리 확장 (base 또는 child binding)
  "v": 1,                          // schema version
  "component": "core" | "discord" | "storage" | "pi-runner" | "approval" | "git" | "platform" | "redaction" | "observability" | "cli",
  "workspaceId": "01ARZ3..." ,    // optional
  "jobId": "01ARZ4...",            // optional
  "threadId": "133...",            // optional
  "userId": "222...",              // optional
  "correlationId": "...",          // 외부 발신 추적
  
  // 메시지
  "msg": "...",
  
  // 임의 payload (호출자가 첨부)
  ...
}
```

`v`는 schema version. 변경 시 증가 (현재 1).

### 3.2 Log root 디렉토리 구조

```
~/.pi-via-discord/logs/
├─ main.log                        # current
├─ main.log.1
├─ main.log.2                      # rotated
├─ ...
├─ recovery/
│  └─ <startTs>.log                # 시작 시퀀스 별도 분리
└─ jobs/
   └─ <workspaceId>/
      └─ <jobId>.log               # per-job
```

- `main.log`: internal `RollingFileStream`으로 size rotation (default 16 MiB × 5).
- `recovery/<startTs>.log`: parent 시작 sequence 전체 (recovery만). 새 parent 시작 시 새 파일.
- `jobs/<wsId>/<jobId>.log`: job 생명주기 동안. size cap 도달 시 ring-buffer로 head truncate (설계서 §22.4).

### 3.3 Metrics 카탈로그

핵심 metric. 새 metric 추가는 가능하지만 기존 metric 제거 또는 이름 변경은 설계 변경 필수다.

```
# Counter
inbox.messages_total                  labels: lane, source
inbox.ignored_total                   labels: reason (auth | adopt_disabled | ...)
outbox.sent_total                     labels: kind
outbox.failed_total                   labels: kind, errno
jobs.started_total                    labels: lane
jobs.finished_total                   labels: status (success|failed|cancelled|timed_out)
approval.requested_total              labels: risk
approval.decided_total                labels: decision (approved|denied|expired)
approval.fingerprint_mismatch_total
redaction.matches_total               labels: patternId, category
redaction.blocked_total
discord.gateway_disconnect_total      labels: reason
discord.rate_limit_total              labels: route
pi.spawn_total                        labels: result (ok|fail)
pi.exit_total                         labels: code

# Gauge
workspaces.active
workspaces.running
workspaces.quarantined
jobs.queued
outbox.pending
inbox.unacked
discord.gateway_latency_ms

# Histogram
job.duration_ms                       labels: status
approval.decision_latency_ms          labels: decision
discord.edit_latency_ms
pi.startup_ms
recovery.stage_duration_ms            labels: stage
```

## 4. 알고리즘

### 4.1 createRootLogger

```typescript
import pino from "pino";
import { pipeline } from "node:stream/promises";
import { createStreamRedactor } from "@pi-via-discord/redaction";
import { createRollingFileStream } from "./rolling-file-stream";

export function createRootLogger(opts: LoggerOptions): Logger {
  const level = process.env.PI_VIA_DISCORD_LOG_LEVEL as LogLevel | undefined ?? opts.level ?? "info";
  
  // 1) base file stream with deterministic size rotation
  const fileStream = createRollingFileStream({
    filePath: opts.filePath,
    maxBytes: opts.rotationSize ?? 16 * 1024 * 1024,
    maxFiles: opts.rotationFiles ?? 5,
    mkdir: true,
  });
  
  // 2) redactor pipeline (write 직전)
  let downstream: NodeJS.WritableStream = fileStream;
  if (opts.redact !== false) {
    const redactor = createStreamRedactor({
      patterns: compilePatterns(builtinPatterns),
      onCritical: "redact",              // logger는 raise 안 함 — 가시성 우선
      placeholder: (p) => `[REDACTED:${p.id}]`,
    });
    redactor.pipe(fileStream);
    downstream = redactor;
  }
  
  // 3) optional pretty (dev)
  if (opts.pretty) {
    const prettyStream = new PrettyTransform();  // 자체 작성 또는 pino-pretty CLI
    prettyStream.pipe(process.stderr);
    // dev 시 file과 pretty 둘 다 출력
    const tee = multistream([{ stream: downstream }, { stream: prettyStream }]);
    return wrapPino(pino({ level, base: opts.base ?? null, formatters: customFormatters }, tee));
  }
  
  return wrapPino(pino({ level, base: opts.base ?? null, formatters: customFormatters }, downstream));
}

function wrapPino(p: PinoLogger): Logger {
  // pino의 API를 우리 Logger 인터페이스로 좁히는 thin wrapper
  return {
    level: p.level as LogLevel,
    child: (b) => wrapPino(p.child(b)),
    trace: ((a: any, b?: any) => p.trace(a, b)) as Logger["trace"],
    debug: ((a: any, b?: any) => p.debug(a, b)) as Logger["debug"],
    info:  ((a: any, b?: any) => p.info(a, b))  as Logger["info"],
    warn:  ((a: any, b?: any) => p.warn(a, b))  as Logger["warn"],
    error: ((a: any, b?: any) => p.error(a, b)) as Logger["error"],
    fatal: ((a: any, b?: any) => p.fatal(a, b)) as Logger["fatal"],
    flush: () => new Promise((resolve) => p.flush(() => resolve())),
  };
}

const customFormatters = {
  level: (label: string, _num: number) => ({ level: label }),
  bindings: (b: any) => ({ ...b, v: 1 }),
};
```

pino의 default는 `level: 30` 같은 숫자. 우리는 `level: "info"` 같은 문자열로 변경 (formatter override).

### 4.2 JobLogger 구현

```typescript
export function createJobLogger(opts): JobLogger {
  const jobDir = path.join(opts.logDir, opts.workspaceId);
  fs.mkdirSync(jobDir, { recursive: true });
  const filePath = path.join(jobDir, `${opts.jobId}.log`);
  
  // size-capped ring buffer 파일 stream
  const cap = (opts.sizeCapMb ?? 50) * 1024 * 1024;
  const stream = createRingBufferFileStream({ filePath, sizeCap: cap });
  
  // redactor 통과
  const redactor = createStreamRedactor({
    patterns: compilePatterns(builtinPatterns),
    onCritical: "redact",
    placeholder: (p) => `[REDACTED:${p.id}]`,
  });
  redactor.pipe(stream);
  
  const jobPino = pino({
    level: opts.parent.level,
    base: { jobId: opts.jobId, workspaceId: opts.workspaceId, v: 1 },
    formatters: customFormatters,
  }, redactor);
  
  const wrapped = wrapPino(jobPino) as JobLogger;
  // root logger summary는 자동 mirror하지 않는다. 호출자가 명시적으로 parent.child(...).info(...) 한다.

  return {
    ...wrapped,
    jobId: opts.jobId,
    filePath,
    close: async () => {
      await wrapped.flush();
      redactor.end();
      await new Promise<void>((res) => stream.end(() => res()));
    },
  };
}
```

`createRingBufferFileStream` 구현 핵심:

- 파일이 cap 도달 시 앞쪽을 truncate. 실제 구현은:
  - 파일을 두 segment로 운영 (`.log` + `.log.prev`)
  - cap 도달 시 `.log` → `.log.prev`로 rename, 새 `.log` 시작
  - 둘 합쳐 보면 ring buffer 효과
- 또는 간단히 `tail -c` 효과: cap에 도달하면 파일 truncate 후 마지막 절반만 보존
- 확정 정책: cap 도달 시 `... truncated ...` 알림 한 줄을 추가하고 새 in-memory buffer를 시작한다. 기존 buffer의 뒤쪽 tail을 보존하지 않는다.

### 4.3 MetricsRegistry 구현

```typescript
export function createMetricsRegistry(): MetricsRegistry {
  const counters = new Map<string, { value: number; labels: Record<string, string> }>();
  const gauges = new Map<string, { value: number; labels: Record<string, string> }>();
  const histograms = new Map<string, HistogramState>();
  
  function key(name: string, labels?: Record<string, string>): string {
    if (!labels) return name;
    const sorted = Object.keys(labels).sort();
    return name + "{" + sorted.map((k) => `${k}=${labels[k]}`).join(",") + "}";
  }
  
  return {
    counter(name, labels) {
      const k = key(name, labels);
      let row = counters.get(k);
      if (!row) {
        row = { value: 0, labels: labels ?? {} };
        counters.set(k, row);
      }
      return {
        inc: (by = 1) => { row!.value += by; },
        value: () => row!.value,
      };
    },
    
    gauge(name, value, labels) {
      const k = key(name, labels);
      gauges.set(k, { value, labels: labels ?? {} });
    },
    
    histogram(name, value, labels) {
      const k = key(name, labels);
      let h = histograms.get(k);
      if (!h) {
        h = createHistogramState(labels ?? {});
        histograms.set(k, h);
      }
      h.observe(value);
    },
    
    snapshot() {
      return {
        ts: Date.now(),
        counters: Object.fromEntries(counters),
        gauges: Object.fromEntries(gauges),
        histograms: Object.fromEntries(
          [...histograms.entries()].map(([k, h]) => [k, h.snapshot()]),
        ),
      };
    },
    
    reset() {
      counters.clear();
      gauges.clear();
      histograms.clear();
    },
  };
}

interface HistogramState {
  observe(value: number): void;
  snapshot(): HistogramSnapshot;
}

function createHistogramState(labels: Record<string, string>): HistogramState {
  // 단순 reservoir sampling 또는 quantile sketch.
  // 작은 cardinality라 sliding window 1024 sample로 충분.
  const samples: number[] = [];
  const MAX = 1024;
  let count = 0;
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  
  return {
    observe(v) {
      count += 1;
      sum += v;
      min = Math.min(min, v);
      max = Math.max(max, v);
      if (samples.length < MAX) samples.push(v);
      else samples[Math.floor(Math.random() * MAX)] = v;
    },
    snapshot() {
      const sorted = [...samples].sort((a, b) => a - b);
      const p = (q: number) => {
        if (sorted.length === 0) return 0;
        return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
      };
      return {
        count, sum,
        buckets: { p50: p(0.5), p95: p(0.95), p99: p(0.99) },
        min: count > 0 ? min : 0,
        max: count > 0 ? max : 0,
      };
    },
  };
}
```

이 구현은 in-memory로 고정한다. process 재시작 시 모두 리셋된다. 24h sliding window persistence는 이 최종 설계에 포함하지 않는다.

### 4.4 InfoSnapshot 구성

```typescript
export function buildInfoSnapshot(opts): InfoSnapshot {
  const { db, metrics, config, startTs, discordClient, piResolution } = opts;
  const settings = createSettingsRepo(db);
  const wsRepo = createWorkspaceRepo(db);
  const jobsRepo = createJobRepo(db);
  const approvalsRepo = createApprovalRepo(db);
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  
  return {
    pi_discord: {
      version: PKG_VERSION,
      buildDate: BUILD_DATE,
      nodeVersion: process.versions.node,
      platform: `${process.platform}/${process.arch}`,
    },
    pairing: {
      ownerId: settings.get("paired_owner_id"),
      applicationId: settings.get("paired_application_id"),
      pairedAt: settings.get("paired_at"),
      deviceHostname: settings.get("paired_device_hostname"),
    },
    runtime: {
      pid: process.pid,
      uptimeSec: Math.floor((Date.now() - startTs) / 1000),
      cwd: process.cwd(),
      runtimeMode: config.platform.mode,
    },
    discord: {
      connectionStatus: discordClient ? discordClient.status().state : "disconnected",
      latencyMs: discordClient?.status().pingMs ?? null,
      activeGuilds: discordClient?.guildCache.size ?? 0,
      lastReady: discordClient?.raw.readyAt?.toISOString() ?? null,
    },
    pi: {
      binary: piResolution?.command ?? "(not resolved)",
      version: piResolution?.version ?? "unknown",
      source: piResolution?.source ?? "unknown",
    },
    workspaces: {
      active: wsRepo.countByStatus(["active"]),
      running: jobsRepo.countActiveRunning(),
      queued: jobsRepo.countByStatus(["queued"]),
      quarantined: wsRepo.countByStatus(["quarantined"]),
      failedCreate: wsRepo.countByStatus(["failed_create"]),
    },
    approvals: {
      pending: approvalsRepo.countByStatus(["pending"]),
      decided24h: approvalsRepo.countDecidedSince(since24h),
      expired24h: approvalsRepo.countByStatusSince(["expired"], since24h),
    },
    jobs: {
      last24h: {
        success: jobsRepo.countByStatusSince(["success"], since24h),
        failed: jobsRepo.countByStatusSince(["failed"], since24h),
        cancelled: jobsRepo.countByStatusSince(["cancelled"], since24h),
        timedOut: jobsRepo.countByStatusSince(["timed_out"], since24h),
      },
    },
    policy: {
      enforcement: deriveEnforcementLevel(config),
      protectedBranches: config.git.protectedBranches,
      childPiToolHook: config.policy.enforcement.childPiToolHook !== "disabled",
      commandWrapper: config.policy.enforcement.commandWrapper !== "disabled",
    },
    redaction: {
      matchesLast24h: extractRedactionCounters(metrics.snapshot(), since24h),
      blockedLast24h: metrics.snapshot().counters["redaction.blocked_total"]?.value ?? 0,
    },
  };
}
```

`/info` slash command가 이 snapshot을 받아 단축 형식으로 reply한다 (§10 spec).

### 4.5 redaction과 logger 통합

logger 안에 redactor pipeline을 두는 이유:

- pino가 직렬화한 JSONL 그대로가 redactor의 입력 (line 단위).
- redactor가 critical 발견 시 placeholder로 대체 (logger는 'redact' 모드, throw 안 함).
- log 파일에는 절대로 평문 token이 들어가지 않음.

별도로 pino의 `redact` 옵션도 반드시 사용한다. 알려진 *키 이름* (`req.headers.authorization` 등)을 직접 보호한다. 우리는 두 layer 모두 사용:

- pino redact: 호출자가 의도적으로 logger에 secret 객체를 넘긴 경우 (`logger.info({ token })` 같은 실수) — key 기반 mask.
- redactor pipeline: stdin/stdout 패턴 기반 — content 검사.

```typescript
const customFormatters = { ... };
const logger = pino({
  level,
  redact: {
    paths: [
      "token", "DISCORD_TOKEN", "*.token", "*.password", "*.apiKey",
      "headers.authorization", "headers.cookie",
      "*.PI_VIA_DISCORD_*_KEY",
    ],
    censor: "[REDACTED:key]",
  },
  ...
});
```

## 5. 외부 의존성

- `pino@^9` — base logger.
- internal `RollingFileStream` — Node `fs` 기반 size rotation. 외부 rotation package 없음.
- `@pi-via-discord/redaction` — stream redactor.
- 내부: `@pi-via-discord/types`, `@pi-via-discord/config`, `@pi-via-discord/storage`.

dev:

- `pino-pretty@^11` — dev console rendering (옵션).

## 6. 에러 처리

- log file write 실패 (디스크 부족, 권한): pino가 자체 에러 emit. catch해서 stderr fallback. process는 계속 진행.
- redactor가 critical block: logger는 'redact' 모드라 throw 안 함. 단, raise 옵션 사용 시 emit error.
- ring buffer truncate 실패: 다음 시도까지 grow. cap을 약간 초과해도 invariant violation 아님.
- metric overflow: counter는 number (53bit) — 사실상 무한. histogram sample은 1024로 제한.

## 7. 동시성 정책

- pino는 multi-write에 안전 (atomic line write 보장 size < pipe atomic limit 4096 bytes).
- metrics registry는 single-threaded Node main에서 동작 — race 없음.
- job logger는 job 1개당 1개. 같은 job에서 동시 write 시 race 가능하지만, 우리 코드는 job 1개를 single worker가 다룸.

## 8. 테스트 전략

### Unit

- Logger의 child binding이 모든 record에 포함되는지.
- pino redact가 known key를 mask하는지.
- Metrics의 counter/gauge/histogram 정확성.
- HistogramState의 p50/p95/p99 계산.
- JOB_EVENT_KINDS와 JobEventPayload 타입 일관성 (compile-time).

### Integration

- root logger + redactor pipeline에 token을 흘려서 log 파일에 token 없는지 검증.
- file rotation: size cap 도달 시 .1, .2 파일 생성.
- ring buffer: cap 도달 시 head truncate 후 size가 cap 이내 유지.

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- log record의 추가 필드 (component-specific context). 기존 필드는 제거하지 않는다.
- metric 새 추가. 기존 metric 제거/이름 변경은 설계 변경 필수다.
- pretty rendering 형식. JSONL file format은 고정한다.

### 설계 변경 필수

- 로그 redactor를 빼는 변경.
- pino redact paths 축소 (특히 token, password, key 등).
- JOB_EVENT_KINDS의 enum 값 변경/제거.
- job/approval status label을 `success`/`expired`에서 다른 값으로 되돌리는 변경.
- log level의 default를 trace/debug로 변경 (정보 누출).
- main.log rotation cap 대폭 증가 (디스크 사용량).
- InfoSnapshot 필드 제거.
- metric naming 변경 (외부 consumer가 없지만 ADR 일관성).

## 10. 설계서 cross-ref

- 설계서 §22.1 (Logging 정책): §3, §4.1.
- 설계서 §22.3 (Health metrics): §3.3, §4.4.
- 설계서 §22.4 (Log size cap, ring buffer): §4.2.
- 설계서 §22.5 (Backup): 직접 영향 없음. spec §02.
- 설계서 §27.4 (Log redaction): §4.5.
- 설계서 §19.8 (job_events): §2 JOB_EVENT_KINDS.
- 설계서 §12.4 (/info command): §2 InfoSnapshot.

## 11. 변경 영향

이 문서가 변경되면:

- JOB_EVENT_KINDS 변경: spec §02 (schema CHECK 제약), §07 (호출자) 동시 갱신.
- InfoSnapshot 변경: spec §10 (discord, /info 구현) 갱신.
- Logger 인터페이스 변경: 모든 spec의 §5 logger 사용처 검토.
- redaction policy 변경: spec §12 (redaction) + §27.x 설계서 같이 봐야 함.
