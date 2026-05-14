# 14 — Recovery (Startup Sequence)

이 문서는 parent process 시작 시 실행되는 전체 sequence를 박는다. 이 sequence는 idempotent하며, 어느 단계에서든 process가 다시 죽어도 다음 시작에서 정확히 이어진다.

## 1. 책임 범위

이 패키지는 다음을 한다.

- parent process 시작 시 모든 복구 단계를 정확한 순서로 수행.
- 각 단계의 부분 실패에 대한 graceful handling.
- 사용자에게 복구 상태를 알리는 사용자-facing 메시지 생성 트리거.
- recovery 후 정상 운영 모드로 전이.

이 패키지는 다음을 하지 않는다.

- 운영 중 발생하는 reconnect/disconnect 처리 (spec §10 discord 책임).
- 개별 단계의 실제 작업 수행 (storage open은 §02, child orphan 회수는 §07 등 — recovery는 *오케스트레이션*만).
- DB 자체의 백업/복원 (§02).

## 2. 인터페이스 정의

`packages/core/src/recovery/index.ts`:

```typescript
export {
  recoverAndStart,
  type RecoveryContext,
  type RecoveryResult,
  type RecoveryStage,
  type RecoveryError,
} from "./recover.js";
```

### 메인 진입

```typescript
export interface RecoveryContext {
  /** 시작 시점. monotonic. */
  startTs: number;
  
  /** 핵심 서비스 핸들. recovery 안에서 채워질 수도 (lazy). */
  services: {
    config: Config;
    platform: PlatformAdapter;
    db?: Database;                       // 1단계에서 열림
    settings?: SettingsRepo;             // load_settings 이후
    discordClient?: DiscordClient;       // connect_gateway 이후
    pairingReady?: boolean;              // verify_pairing 결과
    logger: Logger;
    metrics: MetricsRegistry;
    redactor: CompiledPatternSet;
  };
  
  /** 사용자에게 보낼 안내 메시지를 큐잉. recovery 끝나고 Discord 연결 후 전달. */
  pendingOwnerDms: PendingDm[];
  
  /** Discord connect 후 활성화될 처리 큐. */
  pendingThreadCatchup: PendingCatchup[];
}

export interface PendingDm {
  kind: "info" | "warn" | "error";
  templateId: string;        // i18n key
  args: Record<string, string | number>;
}

export interface PendingCatchup {
  workspaceId: string;
  threadId: string;
  lastSeenSnowflake: string;
}

export interface RecoveryResult {
  /** 어느 단계까지 진행됐는가. */
  reachedStage: RecoveryStage;
  /** stage별 소요 시간. */
  stageDurations: Record<RecoveryStage, number>;
  /** 발생한 비치명 에러 (process는 계속). */
  warnings: RecoveryWarning[];
  /** Pairing까지 완료되어 workspace/job 정상 운영 진입 가능하면 true. pairing wait mode는 false. */
  ready: boolean;
}

export type RecoveryStage =
  | "open_db"
  | "migrate"
  | "load_settings"
  | "verify_pairing"
  | "recover_orphan_children"
  | "cleanup_creating_workspaces"
  | "integrity_check"
  | "finalize_unfinished_jobs"
  | "restore_pending_approvals"
  | "drain_inbox_unacked"
  | "prepare_outbox_pending"
  | "connect_gateway"
  | "verify_application_id"
  | "register_slash_commands"
  | "ready_handshake"
  | "match_cwd_to_project"
  | "schedule_thread_catchup";

export interface RecoveryWarning {
  stage: RecoveryStage;
  code: string;
  message: string;
  context?: Record<string, unknown>;
}

export class RecoveryError extends BaseError {
  constructor(
    public readonly stage: RecoveryStage,
    public readonly code: string,
    message: string,
  ) { super(message); }
}

/**
 * 전체 시작 시퀀스 실행.
 * Discord 연결 전에 모든 storage/job cleanup이 끝난다.
 * Discord 연결 후 ready handshake와 catch-up이 이어진다.
 */
export async function recoverAndStart(opts: {
  config: Config;
  logger: Logger;
}): Promise<{ ctx: RecoveryContext; result: RecoveryResult }>;
```

호출자 (`@pi-via-discord/cli`)는 result.ready를 확인 후 long-running event loop에 진입.

## 3. 데이터 모델

이 spec은 자체 데이터 모델 없음. storage spec §02의 모든 테이블을 읽고/쓴다. recovery 안에서 새로 생성하는 row는 없고, 상태 전이만 수행.

특히 사용하는 row:

- `workspaces`: `status` 전이 (creating → failed_create, active → orphaned 등).
- `jobs`: `status` 전이 (running → failed/timed_out + termination_reason).
- `approvals`: pending row의 outbox 재발신. timeout 만료 상태는 `expired`를 사용한다. `timed_out`는 job status 전용이다.
- `inbox`: acked_at IS NULL row 처리.
- `outbox`: pending row 재발신 준비. 실제 Discord 발신은 §10 OutboxSender가 담당한다.
- `settings`: paired_owner_id 등 확인, paired_application_id 검증.

## 4. 알고리즘

### 4.1 전체 흐름

```typescript
export async function recoverAndStart(opts): Promise<{ ctx, result }> {
  const ctx: RecoveryContext = {
    startTs: Date.now(),
    services: {
      config: opts.config,
      platform: getPlatformAdapter(),
      logger: opts.logger,
      metrics: createMetricsRegistry(),
      redactor: compilePatterns(builtinPatterns),
    },
    pendingOwnerDms: [],
    pendingThreadCatchup: [],
  };
  
  const stageDurations: Record<RecoveryStage, number> = {} as any;
  const warnings: RecoveryWarning[] = [];
  let reachedStage: RecoveryStage = "open_db";
  
  // 모든 단계가 try 안에서 실행. 치명 에러는 throw, 비치명은 warnings.
  try {
    await runStage("open_db", () => openDbStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "open_db";
    
    await runStage("migrate", () => migrateStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "migrate";
    
    await runStage("load_settings", () => loadSettingsStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "load_settings";
    
    const pairingReady = await runStage("verify_pairing", () => verifyPairingStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "verify_pairing";
    // pairing이 없어도 여기서 종료하지 않는다. /pair는 DM global command이므로
    // Discord gateway와 slash command registration까지 진행해야 pairing wait mode가 동작한다.
    ctx.services.pairingReady = pairingReady;
    
    await runStage("recover_orphan_children", () => recoverOrphanChildrenStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "recover_orphan_children";
    
    await runStage("cleanup_creating_workspaces", () => cleanupCreatingWorkspacesStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "cleanup_creating_workspaces";
    
    await runStage("integrity_check", () => integrityCheckStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "integrity_check";
    
    await runStage("finalize_unfinished_jobs", () => finalizeUnfinishedJobsStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "finalize_unfinished_jobs";
    
    await runStage("restore_pending_approvals", () => restorePendingApprovalsStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "restore_pending_approvals";
    
    await runStage("drain_inbox_unacked", () => drainInboxUnackedStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "drain_inbox_unacked";
    
    await runStage("prepare_outbox_pending", () => prepareOutboxPendingStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "prepare_outbox_pending";
    
    await runStage("connect_gateway", () => connectGatewayStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "connect_gateway";
    
    await runStage("verify_application_id", () => verifyApplicationIdStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "verify_application_id";
    
    await runStage("register_slash_commands", () => registerSlashCommandsStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "register_slash_commands";
    
    await runStage("ready_handshake", () => readyHandshakeStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "ready_handshake";
    
    await runStage("match_cwd_to_project", () => matchCwdToProjectStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "match_cwd_to_project";
    
    await runStage("schedule_thread_catchup", () => scheduleThreadCatchupStage(ctx), ctx, stageDurations, warnings);
    reachedStage = "schedule_thread_catchup";
    
    return { ctx, result: { reachedStage, stageDurations, warnings, ready: Boolean(ctx.services.pairingReady) } };
  } catch (err) {
    ctx.services.logger.error({ err, stage: reachedStage }, "recovery failed");
    throw err;
  }
}

async function runStage<T>(
  stage: RecoveryStage,
  fn: () => Promise<T>,
  ctx, durs, warnings,
): Promise<T> {
  const start = Date.now();
  ctx.services.logger.info({ stage }, "recovery stage start");
  try {
    const result = await fn();
    durs[stage] = Date.now() - start;
    ctx.services.logger.info({ stage, duration: durs[stage] }, "recovery stage ok");
    return result;
  } catch (err) {
    durs[stage] = Date.now() - start;
    throw err instanceof RecoveryError ? err : new RecoveryError(stage, "unexpected", String(err));
  }
}
```

이 함수의 본질은: 각 단계를 순서대로, 멱등성을 보장하며, 실패 시 정확한 단계 정보와 함께 throw.

### 4.2 Stage 별 명세

#### Stage 1: open_db

```typescript
async function openDbStage(ctx) {
  const db = await openDatabase({
    path: ctx.services.config.storage.dbPath,
    busyTimeoutMs: 5000,
  });
  ctx.services.db = db;
}
```

실패 케이스:

- `SingleWriterViolation` (다른 instance 실행 중) → `RecoveryError`로 wrap 후 종료.
- file 접근 권한 부재 → `RecoveryError` 후 종료.

#### Stage 2: migrate

```typescript
async function migrateStage(ctx) {
  const result = await runMigrations({
    db: ctx.services.db!,
    migrationsDir: path.join(__dirname, "../../migrations"),
    backupBeforeApply: true,
    expectMaxKnownVersion: KNOWN_MAX_VERSION,
  });
  if (result.applied.length > 0) {
    ctx.pendingOwnerDms.push({
      kind: "info",
      templateId: "recovery.migrated",
      args: {
        from: String(result.startVersion),
        to: String(result.endVersion),
        backup: result.backupPath ?? "",
      },
    });
  }
}
```

실패 케이스:

- `SchemaDowngradeError` → wrap 후 종료.
- 부분 migration 실패 → migrate runner가 transaction rollback. 다음 시작은 동일 상태에서 재시도.

#### Stage 3: load_settings

```typescript
async function loadSettingsStage(ctx) {
  const settings = createSettingsRepo(ctx.services.db!);
  ctx.services.settings = settings;
}
```

이 단계는 단순 핸들 보관. 실제 값 검증은 verify_pairing.

#### Stage 4: verify_pairing

```typescript
async function verifyPairingStage(ctx): Promise<boolean> {
  const ownerId = ctx.services.settings.get("paired_owner_id");
  if (!ownerId) {
    // config에 PI_VIA_DISCORD_OWNER_USER_ID가 있는지 확인 (autopair)
    const fromEnv = ctx.services.config.pairing.ownerUserId;
    if (fromEnv) {
      ctx.services.settings.set("paired_owner_id", fromEnv);
      ctx.pendingOwnerDms.push({ kind: "info", templateId: "recovery.autopair", args: { ownerId: fromEnv } });
      return true;
    }
    // pairing 모드 진입 후 종료. CLI가 사용자에게 안내.
    return false;
  }
  return true;
}
```

`false`를 return해도 recovery는 gateway 연결과 `/pair` global command 등록까지 계속 진행한다. 최종 `RecoveryResult.ready=false`로 표시하고 pairing wait mode로 남는다. 일반 workspace/job 처리는 pairing 완료 전까지 비활성화된다.

#### Stage 5: recover_orphan_children

설계서 §17.6. 이전 parent가 비정상 종료 후 child pi process가 남아 있을 수 있다.

```typescript
async function recoverOrphanChildrenStage(ctx) {
  const jobsRepo = createJobRepo(ctx.services.db!);
  // running 또는 waiting_approval 상태로 child_pid가 기록된 job 조회
  const candidates = jobsRepo.findOrphanCandidates();
  
  for (const job of candidates) {
    if (job.childPid === null) continue;
    const handle: ProcessHandle = job.processHandleJson
      ? deserializeProcessHandle(JSON.parse(job.processHandleJson))
      : {
          pid: job.childPid,
          startTime: BigInt(job.childStartTime ?? "0"),
          platformData: null,
        };

    const alive = await ctx.services.platform.isProcessAlive(handle);
    if (!alive) {
      // 이미 죽음. job을 failed로 finalize는 다음 stage에서.
      continue;
    }

    // 살아있음. 재attach하지 않고 설계된 process-tree cleanup 경로로 강제 종료.
    // Windows에서는 process_handle_json의 WinSupervisorHandle을 통해 supervisor stop을 먼저 시도한다.
    try {
      await ctx.services.platform.killProcessTree(handle, "force");
      ctx.services.logger.warn({ jobId: job.id, pid: job.childPid }, "killed orphan child");
    } catch (err) {
      // kill 실패는 비치명 — 다음 stage에서 process_alive 재검사 후 처리.
      ctx.services.logger.error({ err, jobId: job.id, pid: job.childPid }, "orphan kill failed");
      jobsRepo.markCleanupUncertain(job.id, { source: "recovery", reason: "orphan_kill_failed" });
    }
  }
}
```

#### Stage 6: cleanup_creating_workspaces

설계서 §10.2, §20.1 step 7. partial state cleanup.

```typescript
async function cleanupCreatingWorkspacesStage(ctx) {
  const wsRepo = createWorkspaceRepo(ctx.services.db!);
  const candidates = wsRepo.findByStatus(["creating"]);
  
  for (const ws of candidates) {
    // 1) worktree 디렉토리가 존재하면? — 정리 또는 quarantine.
    const wtExists = await ctx.services.platform.retryIO(async () => {
      try { await fs.access(ws.worktreePath); return true; }
      catch (e: any) { if (e.code === "ENOENT") return false; throw e; }
    });
    
    // 2) branch가 존재하면? — git command로 확인은 §11 책임.
    // 여기선 git 호출하지 않고 ws.branch_name 기록만 보존.
    
    // 3) workspaces row를 failed_create로 마무리.
    wsRepo.transitionToFailedCreateFromCreating(ws.id, "parent crashed during creation");
    
    ctx.pendingOwnerDms.push({
      kind: "warn",
      templateId: "recovery.failed_create_cleanup",
      args: {
        threadId: ws.threadId,
        worktreeExists: wtExists ? "1" : "0",
      },
    });
  }
}
```

worktree가 존재하면 사용자가 결정해야 한다. 자동 삭제 안 함 (설계서 invariant). 사용자가 `/task reset` 또는 `/task close` 명령으로 처리.

#### Stage 7: integrity_check

```typescript
async function integrityCheckStage(ctx) {
  const wsRepo = createWorkspaceRepo(ctx.services.db!);
  const active = wsRepo.findByStatus(["active"]);
  const gitService = createGitWorktreeService(ctx.services);
  
  for (const ws of active) {
    const result = await gitService.integrityCheck(ws);
    if (result.ok) continue;
    
    if (result.reason === "worktree_missing") {
      wsRepo.transitionToOrphaned(ws.id, result.reason);
      ctx.pendingOwnerDms.push({ kind: "warn", templateId: "recovery.orphaned_workspace", args: { ... }});
    } else if (result.reason === "external_changes") {
      // 사용자 외부 편집. 자동 quarantine 하지 않음. 캐시 flag를 set하고 다음 mutate job에서 다시 검증한다.
      wsRepo.markExternalChanges(ws.id, {
        detectedAt: nowIso(),
        lastIntegrityCheckAt: nowIso(),
      });
      ctx.pendingOwnerDms.push({ kind: "info", templateId: "recovery.external_changes_pending", args: { ... }});
    } else {
      wsRepo.transitionToQuarantined(ws.id, result.reason);
      ctx.pendingOwnerDms.push({ kind: "warn", templateId: "recovery.quarantined", args: { ... }});
    }
  }
}
```

§11 (git-worktree) spec의 `IntegrityCheck` 인터페이스에 위임.

#### Stage 8: finalize_unfinished_jobs

```typescript
async function finalizeUnfinishedJobsStage(ctx) {
  const jobs = createJobRepo(ctx.services.db!);
  const evts = createJobEventRepo(ctx.services.db!);
  
  const orphaned = jobs.findByStatus(["running", "waiting_approval", "queued"]);
  for (const job of orphaned) {
    jobs.transitionToFailed(job.id, {
      finishedAt: new Date().toISOString(),
      terminationReason: "parent_exit",
      exitCode: null,
    });
    evts.append(job.id, "killed", { reason: "parent_exit", recoveredAt: new Date().toISOString() });
  }
}
```

이 단계는 row만 정리. Discord에 알림은 보내지 않는다 — 어차피 다음 stage에서 outbox로 final reply가 발신될 수 있다 (있다면).

#### Stage 9: restore_pending_approvals

설계서 §18.6 그대로.

```typescript
async function restorePendingApprovalsStage(ctx) {
  const apps = createApprovalRepo(ctx.services.db!);
  const out = createOutboxRepo(ctx.services.db!);
  
  // pending 상태이지만 연결된 job이 방금 'failed'된 approval은 'superseded'로 닫음.
  const pendingWithDeadJob = apps.findPendingWithJobStatus(["success", "failed", "cancelled", "timed_out"]);
  for (const a of pendingWithDeadJob) {
    apps.transitionToSuperseded(a.id, "job_finalized_during_recovery");
  }
  
  // 살아있는 pending approval은 그대로 두고, outbox에 reminder/refresh job을 큐잉.
  // (실제 Discord 발신은 Discord connect 후)
  const stillPending = apps.findPending();
  for (const a of stillPending) {
    out.upsertPending({
      kind: "approval",
      refId: a.id,
      threadId: getThreadIdForApproval(a),
      payload: serializeApprovalRefresh(a),
    });
  }
}
```

#### Stage 10: drain_inbox_unacked

inbox에 acked_at IS NULL인 메시지가 남아 있으면 다음 단계 흐름으로 다시 들어가게 한다.

```typescript
async function drainInboxUnackedStage(ctx) {
  const cursors = createMessageCursorRepo(ctx.services.db!);
  const unacked = inbox.findUnacked();
  
  // 처리 자체는 정상 운영 시 inbox processor에 위임. recovery 단계에서는 단지
  // 상태를 로깅하고 사용자 안내 큐잉.
  if (unacked.length > 0) {
    ctx.pendingOwnerDms.push({
      kind: "info",
      templateId: "recovery.unacked_inbox",
      args: { count: unacked.length },
    });
  }
}
```

별도 처리는 하지 않는다. `connect_gateway` 후 정상 inbox processor가 이 row들을 dequeue.

#### Stage 11: prepare_outbox_pending

```typescript
async function prepareOutboxPendingStage(ctx) {
  const out = createOutboxRepo(ctx.services.db!);
  const pending = out.findPending();
  if (pending.length > 0) {
    ctx.services.metrics.gauge("outbox.pending_on_startup", pending.length);
  }
  // outbox sender는 gateway 연결 후 정상 운영에서 처리. 여기서는 큐잉된 항목 카운트만.
  // 09/10 revised 기준으로 sent callback은 process-local이므로 재시작 후 in-progress edit row는
  // 기존 message id를 알 수 없다. 이런 row는 recovery/final notice로 대체하거나 failed 처리한다.
}
```

#### Stage 12: connect_gateway

```typescript
async function connectGatewayStage(ctx) {
  const client = createDiscordClient(ctx.services.config.discord);
  ctx.services.discordClient = client;
  await client.start();
}
```

#### Stage 13: verify_application_id

설계서 §8.9.

```typescript
async function verifyApplicationIdStage(ctx) {
  const client = ctx.services.discordClient!;
  const appId = client.applicationId;
  if (!appId) {
    throw new RecoveryError("verify_application_id", "no_app_id", "Discord client.applicationId missing");
  }
  
  const stored = ctx.services.settings.get("paired_application_id");
  if (!stored) {
    // 최초 pairing: 이번에 저장.
    ctx.services.db!.withAuditContext({ source: "startup", actor: "system" }, () => {
      ctx.services.settings.set("paired_application_id", appId);
    });
    return;
  }
  
  if (stored !== appId) {
    // 다른 application의 token. 사용자 알림 + slash 재등록을 강제.
    ctx.pendingOwnerDms.push({
      kind: "warn",
      templateId: "recovery.application_changed",
      args: { old: stored, new: appId },
    });
    // 모든 active approval message를 'superseded'로 마킹. 새 application의 button이 작동 안 함.
    const apps = createApprovalRepo(ctx.services.db!);
    apps.markAllPendingSuperseded("application_id_changed");
    // 설정 갱신.
    ctx.services.db!.withAuditContext({ source: "startup", actor: "system" }, () => {
      ctx.services.settings.set("paired_application_id", appId);
      // command hash를 invalidate해서 register_slash_commands가 강제 재등록하게 함.
      ctx.services.settings.set("last_command_hash_global", "");
      ctx.services.settings.set("last_command_hash_guild", "");
    });
  }
}
```

#### Stage 14: register_slash_commands

설계서 §21.5.

```typescript
async function registerSlashCommandsStage(ctx) {
  const registry = createSlashCommandRegistry({ config: ctx.services.config, logger: ctx.services.logger });
  await registry.registerIfChanged({
    client: ctx.services.discordClient!,
    settings: ctx.services.settings,
    db: ctx.services.db!,
    auditContext: { source: "startup", actor: "system" },
  });
}
```

#### Stage 15: ready_handshake

```typescript
async function readyHandshakeStage(ctx) {
  if (!ctx.services.pairingReady) {
    // owner가 없으면 DM을 보낼 수 없다. CLI/stdout에 pairing 안내를 출력하고, /pair command를 기다린다.
    // 이 시점에는 gateway와 /pair global command가 준비되어 있어야 한다.
    ctx.services.logger.info("pairing not configured; Discord gateway is online for /pair DM command");
    ctx.pendingOwnerDms = [];
    return;
  }
  
  // pending DM을 owner에게 발송.
  const ownerId = ctx.services.settings.get("paired_owner_id")!;
  const owner = await ctx.services.discordClient!.raw.users.fetch(ownerId);
  const dmChannel = await owner.createDM();
  
  for (const dm of ctx.pendingOwnerDms) {
    const text = renderDmTemplate(dm.templateId, dm.args, ctx.services.config.locale);
    try {
      await dmChannel.send(text);
    } catch (err) {
      ctx.services.logger.error({ err, templateId: dm.templateId }, "owner DM failed");
    }
  }
  ctx.pendingOwnerDms = [];
  
  // 항상 보내는 online DM
  await dmChannel.send(renderDmTemplate("recovery.online", {
    version: getOurVersion(),
    host: os.hostname(),
  }, ctx.services.config.locale));
}
```

#### Stage 16: match_cwd_to_project

설계서 §9.3.

```typescript
async function matchCwdToProjectStage(ctx) {
  if (!ctx.services.pairingReady) return;
  const cwd = ctx.services.platform.normalizeRepoPath(process.cwd());
  const projects = createProjectRepo(ctx.services.db!);
  
  // 1) repo_path 일치 검색
  const byPath = projects.findByRepoPath(cwd);
  if (byPath) {
    await ctx.services.discord.sendOwnerDmNow({ kind: "info", templateId: "recovery.cwd_matched", args: { projectName: byPath.name } });
    return;
  }
  
  // 2) origin URL 매칭 (path 변경된 경우)
  const originUrl = await detectOriginUrl(cwd);
  if (originUrl) {
    const byOrigin = projects.findByOriginUrl(originUrl);
    if (byOrigin.length === 1) {
      projects.updateRepoPath(byOrigin[0].id, cwd);
      await ctx.services.discord.sendOwnerDmNow({ kind: "info", templateId: "recovery.cwd_repath", args: { projectName: byOrigin[0].name, oldPath: byOrigin[0].repoPath, newPath: cwd } });
      return;
    }
  }
  
  // 3) bound 안 됨. 안내만.
  await ctx.services.discord.sendOwnerDmNow({ kind: "info", templateId: "recovery.cwd_unbound", args: { cwd } });
}
```

`detectOriginUrl`은 §11 (git-worktree) spec.

이 단계는 stage 15 (`ready_handshake`) 이후이므로 `pendingOwnerDms`를 사용하지 않는다. Stage 16에서 생성되는 owner DM은 반드시 `ctx.services.discord.sendOwnerDmNow()`로 즉시 발송한다. `match_cwd_to_project` stage 순서를 이동하지 않는다.

#### Stage 17: schedule_thread_catchup

설계서 §21.3. 실제 catch-up은 정상 운영 모드에서 비동기로 진행. recovery는 스케줄만.

```typescript
async function scheduleThreadCatchupStage(ctx) {
  if (!ctx.services.pairingReady) return;
  const cursors = createMessageCursorRepo(ctx.services.db!);
  const wsRepo = createWorkspaceRepo(ctx.services.db!);
  
  const active = wsRepo.findByStatus(["active"]);
  for (const ws of active) {
    // message_cursors는 ADR-016 기준 zero-padded TEXT를 보관한다.
    // §10 CatchupWorker는 Discord REST 호출 전에 leading zero를 제거한다.
    const lastSeen = cursors.getLastSeen(ws.threadId);
    ctx.pendingThreadCatchup.push({
      workspaceId: ws.id,
      threadId: ws.threadId,
      lastSeenSnowflake: lastSeen ?? snowflakeFromIsoTime(ws.createdAt),
    });
  }
}
```

catch-up worker는 §10 (discord) spec에서 이 list를 받아 비동기 fetch.

### 4.3 멱등성 보장

각 stage는 idempotent:

- `open_db` — file lock이 already-held면 같은 process이므로 OK (재시작은 lock 해제 후).
- `migrate` — schema_migrations 기반, 이미 적용된 version은 skip.
- `recover_orphan_children` — child가 이미 죽었으면 skip.
- `cleanup_creating_workspaces` — creating row만 처리. 이미 failed_create면 skip.
- `integrity_check` — 매번 동일한 검증.
- `finalize_unfinished_jobs` — 이미 finalize된 job은 skip.
- `restore_pending_approvals` — outbox upsert 패턴.
- `verify_application_id` — 같은 app이면 no-op.
- `register_slash_commands` — hash 비교로 no-op.

부분 실패 후 재시작 → 같은 sequence 재실행 → 동일 결과.

### 4.4 Pairing wait mode

`verify_pairing`이 false여도 recovery는 gateway 연결과 `/pair` global command 등록까지 계속 진행한다. 최종 `RecoveryResult.ready`만 `false`가 된다. CLI는 이 상태를 "pairing wait mode"로 표시하고, workspace/job/message pipeline은 pairing 완료 전까지 비활성화한다.

## 5. 외부 의존성

이 패키지는 다른 모든 도메인 패키지의 service factory를 호출. 직접 import:

- `@pi-via-discord/storage` — Repository factories.
- `@pi-via-discord/platform` — PlatformAdapter.
- `@pi-via-discord/git` — IntegrityCheck.
- `@pi-via-discord/discord` — Discord client, slash command builder.
- `@pi-via-discord/observability` — Logger, MetricsRegistry.
- `@pi-via-discord/config` — Config schema.

외부 npm:

- 별도 의존 없음 (모두 위 packages를 통과).

## 6. 에러 처리

```typescript
export class RecoveryError extends BaseError {
  readonly stage: RecoveryStage;
  readonly code: string;
}
```

에러 처리 정책:

- DB open 실패 → exit 1.
- migration downgrade 거부 → exit 1.
- pairing 미설정 → gateway와 `/pair` global command까지 기동한 뒤 pairing wait mode로 진입. workspace/job 처리는 비활성화.
- application_id 불일치 → 경고 + 진행 (사용자에게 DM).
- gateway 연결 실패 → 30초 timeout 후 exit 1.
- 그 외 stage 실패 → `nonFatalStages`에 등록된 stage만 warning 누적 후 다음 stage 진행. 등록되지 않은 stage 실패는 exit 1. `nonFatalStages = ["recover_orphan_children", "integrity_check", "restore_pending_approvals", "prepare_outbox_pending", "schedule_thread_catchup"] satisfies RecoveryStage[]`.

비치명 에러는 `warnings` 배열에 누적. 정상 운영 중 `/info`에서 노출.

`nonFatalStages` MUST be declared with `satisfies RecoveryStage[]` so stale stage names are compile-time failures. Stage names not present in the `RecoveryStage` union are invalid design text, not implementation aliases.


## 7. 동시성 정책

recovery는 single-threaded sequence. 단:

- stage 5의 `recover_orphan_children`은 child별 sequential로 처리한다.
- stage 7의 `integrity_check`도 workspace별 sequential로 처리한다.
- 재시작 race: 두 instance 동시 시작 → file lock으로 한쪽이 즉시 종료 (§02).

## 8. 테스트 전략

### Unit

- 각 stage의 입력 fixture → DB 상태 transition 검증.
- `cleanup_creating_workspaces`: worktree가 있는 경우 / 없는 경우 / 디렉토리 존재하지만 git이 아닌 경우.
- `verify_application_id`: 같은 app, 다른 app, 첫 pairing.
- `register_slash_commands`: hash 동일하면 API 호출 없음.

### Integration (E2E light)

- fake Discord gateway + temp DB로 전체 sequence end-to-end.
- mid-stage SIGKILL 후 재시작 → 동일 종착 상태 검증.
- non-network stage duration P99가 5s 미만인지 검증. 5s 이상이면 test failure.

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- stage별 helper 함수의 내부 분할.
- DM template의 번역 문장. Template id와 인자는 고정한다.
- `runStage` wrapper의 logger field 추가. Stage order, fatality, retry 정책은 고정한다.

### 설계 변경 필수

- **stage 순서 변경**. 의존성이 있으므로 순서가 정책의 일부.
- 새 stage 추가/삭제.
- pairing 미설정 시 동작 변경 (`/pair` DM을 위한 gateway 기동을 생략하는 변경 포함).
- application_id 불일치 시 자동 동작 (자동 reset 등) — 사용자 알림 + 수동 명령 외 변경 금지.
- migration 다운그레이드 자동 처리 허용.
- creating workspace의 자동 정리 정책 변경 (worktree 자동 삭제 등).
- `pairing_not_set`에서 wait 모드 vs exit 정책 변경.

## 10. 설계서 cross-ref

- 설계서 §20.1 (Startup 절차): §4 전반.
- 설계서 §17.6 (Orphan): §4.2.5.
- 설계서 §10.2 / §10.4 (creating): §4.2.6.
- 설계서 §16.4 (integrity check): §4.2.7.
- 설계서 §18.6 (approval recovery): §4.2.9.
- 설계서 §21.5 (slash command versioning): §4.2.14.
- 설계서 §21.3 (snowflake catch-up): §4.2.17.
- 설계서 §8.9 (token rotation / application_id): §4.2.13.
- 설계서 §9.3 (cwd 자동 매칭): §4.2.16.

## 11. 변경 영향

이 문서가 변경되면:

- stage 순서 변경: 설계서 §20.1 + 의존 stage들의 spec 같이 봐야 함.
- pairing 모드 진입 정책: spec §03 (pairing) 갱신.
- catch-up 스케줄 정책: spec §10 (discord) 갱신.
- DM template id 변경: i18n table 갱신.
