# 05 — Workspace

이 문서는 Discord thread와 git worktree를 1:1로 묶는 workspace 단위의 lifecycle을 박는다. 설계서 §10 전체와 §16.3의 호출 측 흐름을 커버한다.

## 1. 책임 범위

이 패키지는 다음을 한다.

- `/task start`, `/task close`, `/task reset`, `/task list` slash command 처리 (Discord wiring은 §10).
- 자동 adopt 흐름 (`autoAdoptThread: true` config).
- 명시적 adopt confirm 흐름 (`autoAdoptThread: false`).
- Workspace lifecycle 전이 (`creating → active → failed_create / closed / quarantined / orphaned / ignored`).
- Thread name → branch slug 변환 (§11.4.1과 협업).
- Forum channel의 tag → base branch mapping.
- `failed_create` workspace의 재시도 (reset).
- Idempotent INSERT 패턴 (creating row가 git side-effect의 lock).

이 패키지는 다음을 하지 않는다.

- Worktree/branch의 실제 git 작업 (§11 책임).
- 메시지를 instruction으로 처리 (§06 책임). 본 spec은 lifecycle만.
- Job 실행 (§07 책임).
- Discord thread 생성 API 호출 (§10 책임). 본 spec은 호출 결과만 받음.

## 2. 인터페이스 정의

`packages/core/src/workspace/index.ts`:

```typescript
export {
  type WorkspaceService,
  createWorkspaceService,
} from "./service.js";

export {
  type TaskStartRequest,
  type TaskStartResult,
  type AdoptRequest,
  type AdoptResult,
  type TaskCloseRequest,
  type TaskCloseResult,
  type TaskResetRequest,
  type TaskResetResult,
  type TaskListEntry,
  type TaskListOptions,
  type AdoptDecision,
} from "./types.js";

export {
  WorkspaceError,
  ChannelNotBound,
  ThreadAlreadyBound,
  WorkspaceNotFound,
  InvalidTaskState,
  WorktreeBlockedByDirtyState,
  AdoptCancelled,
} from "./errors.js";
```

### WorkspaceService

```typescript
export interface WorkspaceService {
  // ── /task start ────────────────────────────────────────
  
  /**
   * 명시적 task start. parent channel에서 호출됨.
   * 본 메서드는:
   *   1) project lookup
   *   2) thread 생성 요청을 Discord 측에 위임 (callback)
   *   3) workspaces row를 status='creating'으로 INSERT (lock 획득)
   *   4) worktree 생성 (§11)
   *   5) status='active' 전이
   *   6) welcome message 발신 큐잉 (outbox)
   * 실패 시 failed_create로 마무리.
   */
  startTask(req: TaskStartRequest, context: AuditContext): Promise<TaskStartResult>;
  
  // ── Adopt (thread 자동 인식) ────────────────────────────
  
  /**
   * 새 thread 메시지 도착 시 호출. autoAdoptThread 정책에 따라:
   *  - 'true': 자동으로 creating row 생성 + worktree 생성.
   *  - 'false': adopt_confirm 메시지를 outbox에 큐잉. 사용자 button 클릭 대기.
   */
  tryAdoptThread(req: AdoptRequest, context: AuditContext): Promise<AdoptResult>;
  
  /**
   * adopt_confirm button 클릭 처리 ('Start' or 'Ignore').
   */
  resolveAdoptConfirm(opts: { threadId: string; decision: AdoptDecision; clickedBy: string; nonce: string }, context: AuditContext): Promise<AdoptResult>;
  
  // ── /task close / reset / list ─────────────────────────
  
  closeTask(req: TaskCloseRequest, context: AuditContext): Promise<TaskCloseResult>;
  resetTask(req: TaskResetRequest, context: AuditContext): Promise<TaskResetResult>;
  listTasks(opts: TaskListOptions): TaskListEntry[];
  
  // ── 내부 호출용 query ──────────────────────────────────
  
  getByThread(threadId: string): WorkspaceRow | null;
  getById(workspaceId: string): WorkspaceRow | null;
  
  // ── failed_create / quarantined / orphaned 정리 ────────
  
  /**
   * recovery 단계에서 호출 (§14 §4.2.6).
   * status='creating'으로 남은 row를 failed_create로 마무리.
   */
  cleanupCreatingFromRecovery(): Promise<{ cleanedUp: number }>;
  
  // ── 운영 메서드 ────────────────────────────────────────
  
  setPiSessionId(workspaceId: string, sessionId: string, context: AuditContext): void;
  incrementIgnoredMessageCount(workspaceId: string): void;
}

export interface TaskStartRequest {
  guildId: string;
  parentChannelId: string;        // bound project channel
  requestedBy: string;            // owner or contributor
  /** 사용자 명시 slug. 없으면 임시 't-<timestamp>'. */
  slug?: string;
  /** 사용자 명시 base branch. 없으면 project.main_branch. */
  baseBranch?: string;
  /** private thread 생성 여부. 호출자(§10)가 권한 확인 후 결정. */
  privateThread?: boolean;
  /** thread 생성 콜백. service가 Discord API를 직접 호출하지 않음. */
  createThread: (opts: {
    parentChannelId: string;
    name: string;
    type: "PUBLIC" | "PRIVATE";
    autoArchiveMinutes: number;
  }) => Promise<{ threadId: string; threadName: string }>;
}

export interface TaskStartResult {
  ok: true;
  workspace: WorkspaceRow;
  threadId: string;
  threadName: string;
  branchName: string;
  worktreePath: string;
  warnings: string[];
} | {
  ok: false;
  reason: TaskStartFailReason;
  /** 부분 생성이 발생한 경우 그 정보 (cleanup용). */
  partial?: { threadId?: string; workspaceId?: string };
  details?: Record<string, unknown>;
}

export type TaskStartFailReason =
  | "channel_not_bound"
  | "permission_denied"
  | "thread_create_failed"
  | "branch_collision"
  | "path_collision"
  | "base_branch_not_found"
  | "git_failure"
  | "max_active_workspaces_reached";

export interface AdoptRequest {
  guildId: string;
  parentChannelId: string;        // forum 또는 text channel
  threadId: string;
  threadName: string;
  threadType: "TEXT" | "FORUM_POST";
  forumTags?: string[];           // forum post의 applied tag id 또는 name
  firstMessage?: { content: string; authorId: string };
}

export type AdoptResult =
  | { ok: true; workspace: WorkspaceRow; created: boolean }     // created=false면 idempotent re-entry
  | { ok: false; reason: AdoptFailReason; details?: Record<string, unknown> }
  | { ok: "deferred"; reason: "adopt_confirm_required"; adoptConfirmId: string };

export type AdoptFailReason =
  | "channel_not_bound"
  | "thread_ignored"
  | "thread_create_failed"
  | "git_failure"
  | "permission_denied";

export type AdoptDecision = "start" | "ignore";

export interface TaskCloseRequest {
  workspaceId: string;
  requestedBy: string;
  /** force=true면 dirty/unpushed도 무시하고 닫음. UI에서 명시적 confirm 필요. */
  force?: boolean;
  /** worktree 디렉토리 자체를 즉시 삭제할지. 기본 false (보존). */
  removeWorktree?: boolean;
  /** branch도 함께 삭제할지. 기본 false. */
  removeBranch?: boolean;
}

export type TaskCloseResult =
  | { ok: true; status: "closed"; warnings: string[] }
  | { ok: false; reason: "not_found" | "active_job" | "dirty_worktree" | "unpushed_commits" | "git_failure"; details?: Record<string, unknown> };

export interface TaskResetRequest {
  workspaceId: string;
  requestedBy: string;
  /** quarantine된 row만 reset 가능. 기본 그 외 상태는 거절. */
  allowFromActive?: boolean;
}

export type TaskResetResult =
  | { ok: true; status: "recreated"; newBaselineCommit: string; warnings: string[] }
  | { ok: false; reason: "not_resetable" | "git_failure"; details?: Record<string, unknown> };

export interface TaskListOptions {
  projectId?: string;
  guildId?: string;
  statuses?: WorkspaceStatus[];
  limit?: number;
  /** 'updated_desc' (default) | 'created_desc' */
  order?: "updated_desc" | "created_desc";
}

export interface TaskListEntry {
  workspace: WorkspaceRow;
  projectName: string;
  channelId: string;
  threadId: string;
  branchName: string;
  status: WorkspaceStatus;
  lastJobAt: string | null;
  activeJobStatus: "queued" | "running" | "waiting_approval" | null;
}

export function createWorkspaceService(opts: {
  db: Database;
  config: Config;
  platform: PlatformAdapter;
  git: GitService;
  worktree: WorktreeService;
  hook: HookManager;
  logger: Logger;
  outbox: OutboxService;             // adopt_confirm 등 발신 큐잉
}): WorkspaceService;
```


### 2.1 Storage repository expectations

본 spec은 §02 `WorkspaceRepo`에 다음 상태 전이 메서드가 존재한다고 가정한다. 구현 시 이름이 다르면 §02와 본 문서를 동시에 맞춘다.

```typescript
interface WorkspaceRepo {
  tryInsertCreating(input: WorkspaceCreatingInsert, context: AuditContext):
    | { acquired: true; row: WorkspaceRow }
    | { acquired: false; row: WorkspaceRow };

  insertIgnored(input: WorkspaceIgnoredInsert, context: AuditContext): WorkspaceRow;
  getById(id: string): WorkspaceRow | null;
  getByThread(threadId: string): WorkspaceRow | null;
  updateGitBinding(id: string, patch: {
    worktreePath: string;
    branchName: string;
    baselineCommit: string;
    externalChanges: boolean;
    lastIntegrityCheckAt: string;
  }): void;
  markExternalChanges(id: string, patch: { detectedAt: string; lastIntegrityCheckAt: string }): void;
  clearExternalChanges(id: string, patch: { lastIntegrityCheckAt: string }): void;
  updateLastJobFinishedAt(id: string, finishedAt: string): void;
  updateThreadName(id: string, threadName: string): void;
  transitionToActive(id: string): void;
  transitionToFailedCreate(id: string, reason: string): void;
  transitionToClosed(id: string): void;
  transitionToOrphaned(id: string, reason: string): void;
  resetToCreating(id: string, patch: { quarantineReason: null }): void;
}
```

`baselineCommit`은 두 곳에 다른 의미로 저장한다.

- `workspaces.baseline_commit`: workspace 생성/adopt/reset 직후의 lifecycle 기준점. restart 후 첫 job 전에도 integrity check가 가능하도록 영구 저장한다.
- `jobs.baseline_commit`: 각 job 시작 직전 기준점. changed files와 job 결과 렌더링에 사용한다.

worktree 생성 직후 반환되는 `wtResult.baselineCommit`은 반드시 `workspaces.baseline_commit`에 저장한다.

## 3. 데이터 모델

`workspaces` 테이블 (§02 §3.2 + §11 §3.1)을 사용. 본 spec은 status 전이의 정확한 정책을 박는다.

### 3.1 Status 전이도

```
                    ┌────────────────────────────┐
                    ▼                            │
        ┌──── creating ────┬───────► failed_create
        │                  │              │
        │                  │              │  (/task reset)
        │      (ok)        │              ▼
        │                  ▼          creating →
        └────────► active ◄────────────┘
                    │
        ┌───────────┼───────────────┐
        │           │               │
        ▼           ▼               ▼
       closed    quarantined     orphaned
                    │
                    │  (/task reset)
                    ▼
                creating → ...
```

추가:

- `ignored` ← adopt 거절 (autoAdoptThread=false에서 사용자가 'Ignore' 선택).
- `ignored` → 이후 같은 thread의 메시지는 모두 무시.

### 3.2 자동 전이 vs 명시 전이

| Transition | 발생 시점 | 트리거 |
|---|---|---|
| `(none) → creating` | task start, adopt(auto), adopt confirm | INSERT row |
| `creating → active` | worktree 생성 성공 | UPDATE |
| `creating → failed_create` | worktree 생성 실패 | UPDATE + reason |
| `creating → failed_create` | parent crash 후 recovery 발견 | UPDATE + "parent_crashed_during_creation" |
| `active → quarantined` | integrity check 실패 (branch_mismatch 등) | UPDATE + reason |
| `active → orphaned` | integrity check (worktree_missing) 또는 thread 삭제 감지 | UPDATE + reason |
| `active → closed` | `/task close` 성공 | UPDATE |
| `failed_create → creating → active` | `/task reset` 성공 | INSERT/UPDATE |
| `quarantined → creating → active` | `/task reset` 성공 | INSERT/UPDATE (기존 worktree는 quarantine 디렉토리로 이동) |

`(none) → ignored` 는 adopt 시 사용자가 'Ignore' 선택. 이후 같은 thread는 row가 존재 + status='ignored'.

### 3.3 thread 삭제 / archive 처리

Discord에서 thread가 archive되면 thread는 여전히 존재 (메시지 보낼 때 unarchive 시도). thread가 *삭제*되면 더 이상 접근 불가.

- archive: 영향 없음. instruction이 들어오면 unarchive 시도 (§10 책임).
- 삭제: orphaned 전이. 별도 listener가 `THREAD_DELETE` event 받으면 `markOrphaned(threadId, "thread_deleted")` 호출.

## 4. 알고리즘

### 4.1 `/task start` 흐름

설계서 §10.2.

```typescript
async startTask(req, context): Promise<TaskStartResult> {
  // 1) Parent channel이 bound project인가?
  const project = this.projects.getByChannel(req.guildId, req.parentChannelId);
  if (!project || project.status !== "active") {
    return { ok: false, reason: "channel_not_bound", details: { channelId: req.parentChannelId } };
  }
  
  // 2) 전역 active workspace cap 검사 (config).
  const cap = this.config.workspace.maxActive;
  if (cap > 0) {
    const active = this.workspaces.countByStatus(["active", "creating"]);
    if (active >= cap) {
      return { ok: false, reason: "max_active_workspaces_reached", details: { current: active, cap } };
    }
  }
  
  // 3) base branch 결정.
  const baseBranch = req.baseBranch ?? project.mainBranch;
  
  // 4) slug 결정.
  let slug = req.slug ?? `t-${Date.now()}`;
  slug = normalizeBranchSlug(slug);
  
  // 5) Discord thread 생성 콜백 호출.
  const threadType = req.privateThread ? "PRIVATE" : "PUBLIC";
  let threadInfo: { threadId: string; threadName: string };
  try {
    threadInfo = await req.createThread({
      parentChannelId: req.parentChannelId,
      name: slug.slice(0, 90),       // Discord thread name limit 100, 여유 있게.
      type: threadType,
      autoArchiveMinutes: this.config.project.threadAutoArchiveMinutes,
    });
  } catch (err) {
    return { ok: false, reason: "thread_create_failed", details: { error: String(err) } };
  }
  
  // 6) workspaces row INSERT status='creating'. INSERT 성공한 worker만 lock 획득.
  const workspaceId = ulid();
  const lock = this.workspaces.tryInsertCreating({
    id: workspaceId,
    projectId: project.id,
    threadId: threadInfo.threadId,
    threadName: threadInfo.threadName,
    branchName: makeBranchName(threadInfo.threadId, slug),
    worktreePath: "",     // 곧 채울 예정
    baseBranch,
    origin: "task_start",
    createdBy: req.requestedBy,
  }, context);

  if (!lock.acquired) {
    // 같은 thread id가 이미 workspace에 묶인 비정상 상황. 새로 만든 Discord thread는 보존하고 안내한다.
    this.outbox.enqueue({
      threadId: threadInfo.threadId,
      kind: "system_notice",
      payload: { templateId: "task.already_bound", args: { workspaceId: lock.row.id } },
    });
    return { ok: false, reason: "thread_create_failed", partial: { threadId: threadInfo.threadId }, details: { reason: "workspace_already_exists", workspaceId: lock.row.id } };
  }
  
  // 7) Worktree 생성 (§11).
  const worktreeRoot = this.config.storage.worktreeRoot;
  const wtResult = await this.worktree.create({
    workspaceId,
    projectId: project.id,
    repoPath: project.repoPath,
    threadId: threadInfo.threadId,
    slug,
    baseBranch,
    canonicalRemote: project.canonicalRemote,
    worktreeRoot,
  });
  
  if (!wtResult.ok) {
    // 8a) Failed create로 마무리.
    this.db.transaction(() => {
      this.db.withAuditContext(context, () => {
        this.workspaces.transitionToFailedCreate(workspaceId, `worktree: ${wtResult.reason}`);
      });
    })();
    
    // 8b) Thread에 안내 (outbox 큐잉).
    this.outbox.enqueue({
      threadId: threadInfo.threadId,
      kind: "system_notice",
      payload: {
        templateId: "task.failed_create",
        args: { reason: wtResult.reason, details: JSON.stringify(wtResult.details ?? {}) },
      },
    });
    
    return {
      ok: false,
      reason: this.mapWorktreeFailToTaskFail(wtResult.reason),
      partial: { threadId: threadInfo.threadId, workspaceId },
      details: wtResult.details,
    };
  }
  
  // 8c) Git binding 기록. 아직 active로 전이하지 않는다.
  this.db.transaction(() => {
    this.db.withAuditContext(context, () => {
      this.workspaces.updateGitBinding(workspaceId, {
        worktreePath: wtResult.worktreePath,
        branchName: wtResult.branchName,
        baselineCommit: wtResult.baselineCommit,
        externalChanges: false,
        lastIntegrityCheckAt: new Date().toISOString(),
      });
    });
  })();
  
  // 9) Managed git hook 설치 (§11 §4.9). Hook 설치 실패는 creation failure다.
  try {
    await this.hook.install({
      workspaceId,
      worktreePath: wtResult.worktreePath,
      hooks: this.config.policy.gitHooks.hooksToInstall as HookName[],
      mode: this.config.policy.gitHooks.installMode,
      hookBin: this.hookBinPath(),
    });
  } catch (err) {
    this.logger.error({ err, workspaceId }, "hook install failed");
    this.db.transaction(() => {
      this.db.withAuditContext(context, () => {
        this.workspaces.transitionToFailedCreate(workspaceId, "hook_install_failed");
      });
    })();
    this.outbox.enqueue({
      threadId: threadInfo.threadId,
      kind: "system_notice",
      payload: { templateId: "task.failed_create", args: { reason: "hook_install_failed" } },
    });
    return { ok: false, reason: "hook_install_failed", partial: { threadId: threadInfo.threadId, workspaceId }, details: { error: String(err) } };
  }

  this.db.transaction(() => {
    this.db.withAuditContext(context, () => this.workspaces.transitionToActive(workspaceId));
  })();
  
  // 10) Welcome message 큐잉.
  this.outbox.enqueue({
    threadId: threadInfo.threadId,
    kind: "system_notice",
    payload: {
      templateId: "task.welcome",
      args: {
        branch: wtResult.branchName,
        base: baseBranch,
        worktree: wtResult.worktreePath,
      },
    },
  });
  
  const finalRow = this.workspaces.getById(workspaceId)!;
  return {
    ok: true,
    workspace: finalRow,
    threadId: threadInfo.threadId,
    threadName: threadInfo.threadName,
    branchName: wtResult.branchName,
    worktreePath: wtResult.worktreePath,
    warnings: wtResult.warnings.map((w) => `${w.code}: ${w.message}`),
  };
}

private mapWorktreeFailToTaskFail(r: WorktreeCreateFailReason): TaskStartFailReason {
  switch (r) {
    case "base_branch_not_found": return "base_branch_not_found";
    case "branch_collision": return "branch_collision";
    case "path_collision": return "path_collision";
    default: return "git_failure";
  }
}
```

### 4.2 자동 adopt 흐름

설계서 §10.3 (`autoAdoptThread: true`).

```typescript
async tryAdoptThread(req, context): Promise<AdoptResult> {
  // 0) 이미 binding된 workspace가 있는지 (재진입).
  const existing = this.workspaces.getByThread(req.threadId);
  if (existing) {
    if (existing.status === "ignored") return { ok: false, reason: "thread_ignored" };
    if (existing.status === "active" || existing.status === "creating") {
      return { ok: true, workspace: existing, created: false };
    }
    if (existing.status === "failed_create" || existing.status === "closed" || existing.status === "quarantined" || existing.status === "orphaned") {
      // 동일 thread에 새 message가 왔지만 workspace는 dead state.
      // 사용자가 명시적으로 `/task reset`을 통해 재생성하지 않는 한 무시.
      return { ok: false, reason: "thread_ignored", details: { reason: "workspace_not_active", currentStatus: existing.status } };
    }
  }
  
  // 1) Parent channel이 bound project인가?
  const project = this.projects.getByChannel(req.guildId, req.parentChannelId);
  if (!project || project.status !== "active") {
    return { ok: false, reason: "channel_not_bound" };
  }
  
  // 2) Adopt 모드 분기.
  const mode = this.config.project.autoAdoptThread ? "auto" : "confirm";
  
  if (mode === "confirm") {
    return await this.startAdoptConfirm(req, context);
  }
  
  // 3) Auto mode: creating row + worktree 생성.
  return await this.doAutoAdopt(req, project, context);
}

private async doAutoAdopt(req, project, context): Promise<AdoptResult> {
  // base branch 결정 (forum tag mapping 적용).
  const baseBranch = this.resolveBaseBranchForAdopt(req, project);
  
  // slug = thread name normalize.
  const slug = normalizeBranchSlug(req.threadName);
  
  // workspaces row INSERT status='creating'.
  const workspaceId = ulid();
  const lock = this.workspaces.tryInsertCreating({
    id: workspaceId,
    projectId: project.id,
    threadId: req.threadId,
    threadName: req.threadName,
    branchName: makeBranchName(req.threadId, slug),
    worktreePath: "",
    baseBranch,
    origin: "adopt",
    createdBy: req.firstMessage?.authorId ?? "system",
  }, context);

  if (!lock.acquired) {
    return { ok: true, workspace: lock.row, created: false };
  }
  
  // worktree 생성 + 후처리는 §4.1과 동일 패턴.
  // ... (코드 중복 줄이기 위해 분리된 helper로):
  const result = await this.completeWorkspaceCreation({
    workspaceId,
    project,
    threadId: req.threadId,
    slug,
    baseBranch,
    context,
  });
  if (!result.ok) return { ok: false, reason: this.mapTaskFailToAdoptFail(result.reason), details: result.details };
  return { ok: true, workspace: this.workspaces.getById(workspaceId)!, created: true };
}

private resolveBaseBranchForAdopt(req: AdoptRequest, project: ProjectRow): string {
  // forum tag mapping 적용 (§4.9).
  if (project.type === "forum" && req.forumTags && req.forumTags.length > 0) {
    const mapped = this.tryForumTagMapping(req.forumTags);
    if (mapped) return mapped;
  }
  return project.mainBranch;
}

private mapTaskFailToAdoptFail(r: TaskStartFailReason): AdoptFailReason {
  if (r === "channel_not_bound") return "channel_not_bound";
  if (r === "permission_denied") return "permission_denied";
  if (r === "thread_create_failed") return "thread_create_failed";
  return "git_failure";
}
```

### 4.2.1 completeWorkspaceCreation helper

`/task start`, auto adopt, adopt confirm, reset은 모두 같은 worktree creation 후처리 흐름을 사용한다. §4.1은 흐름을 풀어 쓴 예시이고, 실제 구현은 이 helper로 모은다.

```typescript
private async completeWorkspaceCreation(opts: {
  workspaceId: string;
  project: ProjectRow;
  threadId: string;
  slug: string;
  baseBranch: string;
  context: AuditContext;
}): Promise<TaskStartResult> {
  const wtResult = await this.worktree.create({
    workspaceId: opts.workspaceId,
    projectId: opts.project.id,
    repoPath: opts.project.repoPath,
    threadId: opts.threadId,
    slug: opts.slug,
    baseBranch: opts.baseBranch,
    canonicalRemote: opts.project.canonicalRemote,
    worktreeRoot: this.config.storage.worktreeRoot,
  });

  if (!wtResult.ok) {
    this.db.transaction(() => {
      this.db.withAuditContext(opts.context, () => {
        this.workspaces.transitionToFailedCreate(opts.workspaceId, `worktree: ${wtResult.reason}`);
      });
    })();

    this.outbox.enqueue({
      threadId: opts.threadId,
      kind: "system_notice",
      payload: { templateId: "task.failed_create", args: { reason: wtResult.reason } },
    });

    return { ok: false, reason: this.mapWorktreeFailToTaskFail(wtResult.reason), partial: { threadId: opts.threadId, workspaceId: opts.workspaceId }, details: wtResult.details };
  }

  this.db.transaction(() => {
    this.db.withAuditContext(opts.context, () => {
      this.workspaces.updateGitBinding(opts.workspaceId, {
        worktreePath: wtResult.worktreePath,
        branchName: wtResult.branchName,
        baselineCommit: wtResult.baselineCommit,
        externalChanges: false,
        lastIntegrityCheckAt: new Date().toISOString(),
      });
    });
  })();

  try {
    await this.hook.install({
      workspaceId: opts.workspaceId,
      worktreePath: wtResult.worktreePath,
      hooks: this.config.policy.gitHooks.hooksToInstall as HookName[],
      mode: this.config.policy.gitHooks.installMode,
      hookBin: this.hookBinPath(),
    });
  } catch (err) {
    this.logger.error({ err, workspaceId: opts.workspaceId }, "hook install failed");
    this.db.transaction(() => {
      this.db.withAuditContext(opts.context, () => {
        this.workspaces.transitionToFailedCreate(opts.workspaceId, "hook_install_failed");
      });
    })();
    this.outbox.enqueue({
      threadId: opts.threadId,
      kind: "system_notice",
      payload: { templateId: "task.failed_create", args: { reason: "hook_install_failed" } },
    });
    return { ok: false, reason: "hook_install_failed", partial: { threadId: opts.threadId, workspaceId: opts.workspaceId }, details: { error: String(err) } };
  }

  this.db.transaction(() => {
    this.db.withAuditContext(opts.context, () => this.workspaces.transitionToActive(opts.workspaceId));
  })();

  return {
    ok: true,
    workspace: this.workspaces.getById(opts.workspaceId)!,
    threadId: opts.threadId,
    threadName: this.workspaces.getById(opts.workspaceId)!.threadName,
    branchName: wtResult.branchName,
    worktreePath: wtResult.worktreePath,
    warnings: wtResult.warnings.map((w) => `${w.code}: ${w.message}`),
  };
}
```

### 4.3 명시적 adopt confirm 흐름

설계서 §10.3 (`autoAdoptThread: false`). Adopt confirm timeout은 고정값 `ADOPT_CONFIRM_TTL_MS = 86_400_000` (24h)이다. 이 값은 config freedom이 아니며 변경 시 design-change가 필요하다.

```typescript
private async startAdoptConfirm(req, context): Promise<AdoptResult> {
  // 이미 confirm pending이 있는지 검사 (idempotent).
  const existingConfirm = this.outbox.findExistingAdoptConfirm(req.threadId);
  if (existingConfirm) {
    return { ok: "deferred", reason: "adopt_confirm_required", adoptConfirmId: existingConfirm.id };
  }
  
  // outbox에 adopt_confirm 메시지 큐잉.
  const adoptConfirmId = ulid();
  const nonce = ulid();
  this.outbox.enqueue({
    id: adoptConfirmId,
    threadId: req.threadId,
    kind: "adopt_confirm",
    refId: req.threadId,
    payload: {
      templateId: "adopt.confirm",
      projectId: this.projects.getByChannel(req.guildId, req.parentChannelId)!.id,
      guildId: req.guildId,
      parentChannelId: req.parentChannelId,
      threadId: req.threadId,
      threadName: req.threadName,
      threadType: req.threadType,
      forumTags: req.forumTags ?? [],
      nonce,
      args: {
        baseBranch: this.resolveBaseBranchForAdopt(req, this.projects.getByChannel(req.guildId, req.parentChannelId)!),
        slug: normalizeBranchSlug(req.threadName),
      },
      buttons: [
        { customId: `adopt:${adoptConfirmId}:${nonce}:start`, label: "Start workspace", style: "primary" },
        { customId: `adopt:${adoptConfirmId}:${nonce}:ignore`, label: "Ignore this thread", style: "secondary" },
      ],
    },
  });
  
  return { ok: "deferred", reason: "adopt_confirm_required", adoptConfirmId };
}

async resolveAdoptConfirm(opts, context): Promise<AdoptResult> {
  // 1) outbox에서 adopt_confirm 찾기 + nonce + 24h TTL 검증.
  const confirm = this.outbox.findByRefId(opts.threadId, "adopt_confirm");
  if (!confirm) return { ok: false, reason: "channel_not_bound", details: { reason: "no_pending_confirm" } };
  if (Date.now() - new Date(confirm.createdAt).getTime() > ADOPT_CONFIRM_TTL_MS) {
    this.outbox.invalidateAdoptConfirm(confirm.id);
    throw new AdoptCancelled("adopt_confirm_expired");
  }
  if (confirm.payload.nonce !== opts.nonce) {
    return { ok: false, reason: "thread_ignored", details: { reason: "stale_or_duplicate_confirm" } };
  }
  this.outbox.invalidateAdoptConfirm(confirm.id);
  
  // 2) 권한 확인은 호출자 책임. 본 메서드는 가정.
  
  // 3) Decision.
  if (opts.decision === "ignore") {
    // ignored row 생성.
    this.workspaces.insertIgnored({
      id: ulid(),
      projectId: confirm.payload.projectId,
      threadId: opts.threadId,
      threadName: confirm.payload.threadName,
      createdBy: opts.clickedBy,
    }, context);
    
    // confirm 메시지 button을 disable + 'Ignored' 표시 (outbox edit).
    this.outbox.enqueue({
      threadId: opts.threadId,
      kind: "system_notice",
      refId: confirm.id,
      payload: { templateId: "adopt.ignored", args: {} },
    });
    
    return { ok: false, reason: "thread_ignored" };
  }
  
  // 4) decision === "start": auto adopt와 동일 흐름.
  // 단, 정보를 confirm payload에서 복원.
  const project = this.projects.getById(confirm.payload.projectId);
  if (!project || project.status !== "active") {
    return { ok: false, reason: "channel_not_bound" };
  }
  
  const result = await this.doAutoAdopt({
    guildId: confirm.payload.guildId,
    parentChannelId: project.channelId,
    threadId: opts.threadId,
    threadName: confirm.payload.threadName,
    threadType: "TEXT",   // confirm 시점에 채우기. forum이면 별도 처리.
    forumTags: confirm.payload.forumTags,
    firstMessage: undefined,
  }, project, context);
  
  return result;
}
```

### 4.4 Slug 변환

설계서 §10.5. `normalizeBranchSlug`는 §11에 박혀 있다. 여기서는 thread name → slug 변환만:

```typescript
// thread 자동 생성 시 thread name에는 사용자가 한국어, 이모지, 공백 등을 넣을 수 있음.
// slug는 git-safe로.
// thread name 자체는 Discord에 보존, 우리 branch name만 normalize.

// 예:
//   thread name: "🐛 로그인 버그 수정"
//   branch name: "discord/<threadId>-task"   (한글이 사라져서 fallback 'task')
//   workspaces.thread_name: "🐛 로그인 버그 수정" (보존)
//   workspaces.branch_name: "discord/<threadId>-task"
```

`thread_name`은 Discord 표시용, `branch_name`은 git 용. 두 값이 다른 게 정상.

### 4.5 First message → workspace name 갱신

설계서 §10.5 (선택 동작).

threading start 직후 임시 slug `t-<timestamp>`가 사용된 경우, 첫 instruction 메시지의 첫 80자를 기준으로 slug rename.

```typescript
async renameOnFirstMessage(workspaceId: string, firstMessage: string, context: AuditContext): Promise<void> {
  const ws = this.workspaces.getById(workspaceId);
  if (!ws) return;
  if (!ws.threadName.startsWith("t-")) return;        // 임시 이름이 아니면 skip.
  
  // 첫 message의 첫 줄을 80자로 truncate, slug 변환.
  const firstLine = firstMessage.split("\n")[0]?.trim() ?? "";
  if (firstLine.length === 0) return;
  const newSlug = normalizeBranchSlug(firstLine);
  if (newSlug === "task") return;                     // 의미 없는 fallback이면 skip.
  
  // Discord thread rename (호출자가 처리).
  // workspaces.thread_name과 branch_name은 branch는 rename하지 않음 (위험). thread_name만 갱신.
  this.db.withAuditContext(context, () => {
    this.workspaces.updateThreadName(workspaceId, firstLine.slice(0, 100));
  });
  
  // Discord thread name 변경은 §10이 별도 호출.
}
```

**Branch rename 안 함**: git branch rename은 외부 도구와의 호환성 깨짐 위험. workspaces.branch_name은 thread_id로 만들어진 immutable name. 표시용 thread name만 변경.

### 4.6 `/task close`

```typescript
async closeTask(req, context): Promise<TaskCloseResult> {
  const ws = this.workspaces.getById(req.workspaceId);
  if (!ws) return { ok: false, reason: "not_found" };
  if (ws.status === "closed" || ws.status === "ignored") {
    return { ok: true, status: "closed", warnings: [] };       // idempotent.
  }
  
  // active state이지만 진행 중 job이 있는 경우.
  const activeJob = this.jobs.findActiveByWorkspace(req.workspaceId);
  if (activeJob) {
    // closeTask는 job lifecycle을 직접 바꾸지 않는다. 호출자(§10/§07)가 먼저 cancel을 끝낸 뒤 재호출해야 한다.
    return { ok: false, reason: "active_job", details: { jobId: activeJob.id, status: activeJob.status } };
  }
  
  const project = this.projects.getById(ws.projectId);
  if (!project) return { ok: false, reason: "not_found", details: { reason: "project_missing" } };

  // dirty/unpushed 검사 (force가 아니면).
  if (!req.force) {
    const status = await this.git.status({ cwd: ws.worktreePath });
    if (status.dirty) return { ok: false, reason: "dirty_worktree", details: { staged: status.staged, unstaged: status.unstaged, untracked: status.untracked } };
    if (status.aheadBehind?.ahead && status.aheadBehind.ahead > 0) {
      return { ok: false, reason: "unpushed_commits", details: { ahead: status.aheadBehind.ahead } };
    }
  }
  
  // hook 제거.
  try {
    await this.hook.uninstall({ worktreePath: ws.worktreePath, hooks: this.config.policy.gitHooks.hooksToInstall as HookName[] });
  } catch (err) {
    this.logger.warn({ err, workspaceId: ws.id }, "hook uninstall failed");
  }
  
  // worktree 제거 (옵션). dirty/unpushed + force인 경우 실제 삭제가 아니라 quarantine으로 이동하는 것은 §11 책임.
  const warnings: string[] = [];
  if (req.removeWorktree) {
    const removeResult = await this.worktree.removeOrQuarantine({
      repoPath: project.repoPath,
      worktreePath: ws.worktreePath,
      branchName: ws.branchName,
      force: req.force ?? false,
      removeBranch: req.removeBranch ?? false,
      quarantineRoot: this.config.storage.quarantineRoot,
      workspaceId: ws.id,
      reason: "task_close",
    });
    if (!removeResult.ok) {
      warnings.push(`worktree removal failed: ${removeResult.reason}`);
    }
  }
  
  // status 전이.
  this.db.transaction(() => {
    this.db.withAuditContext(context, () => {
      this.workspaces.transitionToClosed(req.workspaceId);
    });
  })();
  
  // Discord thread에 안내.
  this.outbox.enqueue({
    threadId: ws.threadId,
    kind: "system_notice",
    payload: { templateId: "task.closed", args: {} },
  });
  
  return { ok: true, status: "closed", warnings };
}
```

설계서의 invariant: closed 상태에서도 row는 보존. 사용자 데이터(worktree, branch)는 명시적 옵션 시에만 삭제.

### 4.7 `/task reset`

```typescript
async resetTask(req, context): Promise<TaskResetResult> {
  const ws = this.workspaces.getById(req.workspaceId);
  if (!ws) return { ok: false, reason: "not_resetable", details: { reason: "not_found" } };
  
  const resetableStatuses: WorkspaceStatus[] = ["failed_create", "quarantined"];
  if (req.allowFromActive) resetableStatuses.push("active");
  
  if (!resetableStatuses.includes(ws.status)) {
    return { ok: false, reason: "not_resetable", details: { currentStatus: ws.status } };
  }
  
  const project = this.projects.getById(ws.projectId);
  if (!project) return { ok: false, reason: "not_resetable", details: { reason: "project_missing" } };
  
  // 기존 worktree가 있다면 quarantine 디렉토리로 이동.
  if (await this.pathExists(ws.worktreePath)) {
    try {
      await this.worktree.removeOrQuarantine({
        repoPath: project.repoPath,
        worktreePath: ws.worktreePath,
        branchName: ws.branchName,
        quarantineRoot: this.config.storage.quarantineRoot,
        workspaceId: ws.id,
        reason: `reset_from_${ws.status}`,
        force: true,
        removeBranch: false,
      });
    } catch (err) {
      this.logger.error({ err, workspaceId: ws.id }, "quarantine on reset failed");
      // 진행 — 실패해도 새 worktree 생성 시도.
    }
  }
  
  // 기존 branch는 여기서 직접 삭제하지 않는다.
  // reset은 destructive approval을 거친 작업이지만, 사용자 데이터를 자동 폐기하지 않는 원칙을 유지한다.
  // §11 WorktreeService가 branch/path collision을 rename_suffix 또는 quarantine 정책으로 처리한다.

  // 새 slug.
  const newSlug = normalizeBranchSlug(ws.threadName);
  
  // 기존 row를 status='creating'으로 reset.
  this.db.transaction(() => {
    this.db.withAuditContext(context, () => {
      this.workspaces.resetToCreating(ws.id, {
        quarantineReason: null,
      });
    });
  })();
  
  // worktree 재생성.
  const wtResult = await this.worktree.create({
    workspaceId: ws.id,
    projectId: project.id,
    repoPath: project.repoPath,
    threadId: ws.threadId,
    slug: newSlug,
    baseBranch: ws.baseBranch,
    canonicalRemote: project.canonicalRemote,
    worktreeRoot: this.config.storage.worktreeRoot,
    branchConflictPolicy: "rename_suffix",     // 이전 branch 잔재 대비.
    pathConflictPolicy: "rename_suffix",
  });
  
  if (!wtResult.ok) {
    this.db.transaction(() => {
      this.db.withAuditContext(context, () => {
        this.workspaces.transitionToFailedCreate(ws.id, `reset_failed: ${wtResult.reason}`);
      });
    })();
    return { ok: false, reason: "git_failure", details: wtResult.details };
  }
  
  // Git binding 기록. hook 재설치 전에는 active로 전이하지 않는다.
  this.db.transaction(() => {
    this.db.withAuditContext(context, () => {
      this.workspaces.updateGitBinding(ws.id, {
        worktreePath: wtResult.worktreePath,
        branchName: wtResult.branchName,
        baselineCommit: wtResult.baselineCommit,
        externalChanges: false,
        lastIntegrityCheckAt: new Date().toISOString(),
      });
    });
  })();
  
  try {
    await this.hook.install({
      workspaceId: ws.id,
      worktreePath: wtResult.worktreePath,
      hooks: this.config.policy.gitHooks.hooksToInstall as HookName[],
      mode: this.config.policy.gitHooks.installMode,
      hookBin: this.hookBinPath(),
    });
  } catch (err) {
    this.logger.error({ err, workspaceId: ws.id }, "hook install failed on reset");
    this.db.transaction(() => {
      this.db.withAuditContext(context, () => {
        this.workspaces.transitionToQuarantined(ws.id, "hook_install_failed_after_reset");
      });
    })();
    return { ok: false, reason: "hook_install_failed", details: { error: String(err) } };
  }

  this.db.transaction(() => {
    this.db.withAuditContext(context, () => this.workspaces.transitionToActive(ws.id));
  })();
  
  this.outbox.enqueue({
    threadId: ws.threadId,
    kind: "system_notice",
    payload: {
      templateId: "task.reset_success",
      args: { branch: wtResult.branchName, base: ws.baseBranch },
    },
  });
  
  return {
    ok: true,
    status: "recreated",
    newBaselineCommit: wtResult.baselineCommit,
    warnings: wtResult.warnings.map((w) => `${w.code}: ${w.message}`),
  };
}
```

### 4.8 `/task list`

```typescript
listTasks(opts): TaskListEntry[] {
  const rows = this.workspaces.list({
    projectId: opts.projectId,
    guildId: opts.guildId,
    statuses: opts.statuses ?? ["active", "creating"],
    limit: opts.limit ?? 50,
    order: opts.order ?? "updated_desc",
  });
  
  return rows.map((ws) => {
    const project = this.projects.getById(ws.projectId)!;
    const lastJob = this.jobs.lastForWorkspace(ws.id);
    const activeJob = this.jobs.findActiveByWorkspace(ws.id);
    return {
      workspace: ws,
      projectName: project.name,
      channelId: project.channelId,
      threadId: ws.threadId,
      branchName: ws.branchName,
      status: ws.status,
      lastJobAt: lastJob?.finishedAt ?? lastJob?.startedAt ?? null,
      activeJobStatus: activeJob ? activeJob.status as any : null,
    };
  });
}
```

Discord 측 표시 (§09 reply renderer)는 별도. 본 spec은 데이터만.

### 4.9 Forum tag → base branch mapping

설계서 §10.11.

```typescript
private tryForumTagMapping(forumTags: string[]): string | null {
  const mapping = this.config.project.forumTagMapping;
  if (!mapping.enabled) return null;
  
  // 매핑 순서를 따름. mapping 정의 순서가 우선순위.
  for (const [tag, baseBranch] of Object.entries(mapping.tagToBaseBranch)) {
    if (forumTags.includes(tag)) {
      return baseBranch;
    }
  }
  
  return mapping.defaultBaseBranch ?? null;
}
```

`forumTags`는 Discord의 forum tag name (또는 tag id — config로 일관 정의). 호출자(§10)가 어느 형식으로 전달할지 결정.

확정 정책: config의 `forumTagMapping` key는 forum tag **name**이다. discord.js에서 `thread.appliedTags`는 tag id를 반환하므로, §10에서 forum channel metadata를 조회해 tag id → tag name으로 변환한 뒤 §05에 전달한다.

### 4.10 Idempotent creating row 패턴

설계서 §10.4. 핵심:

- `INSERT INTO workspaces ... ON CONFLICT(project_id, thread_id) DO NOTHING`로 한 번에 한 worker만 성공.
- 성공한 worker만 git side-effect 수행.
- 실패한 worker는 `getByThread()` 호출해서 기존 row 반환 (재진입 시).
- 같은 thread에 multiple 메시지가 거의 동시에 들어와도 workspaces row는 1개만 생성.

이 패턴은 §02의 `tryInsertCreating` 구현에 박혀 있다. 본 spec은 그 인터페이스를 사용한다.

### 4.11 Failed_create cleanup (recovery에서)

```typescript
async cleanupCreatingFromRecovery(): Promise<{ cleanedUp: number }> {
  const creatingRows = this.workspaces.findByStatus(["creating"]);
  let cleaned = 0;
  
  for (const ws of creatingRows) {
    // worktree가 부분 생성됐을 수 있음.
    const wtExists = ws.worktreePath.length > 0 ? await this.pathExists(ws.worktreePath) : false;
    
    // status='failed_create'로 마무리. 자동 삭제 안 함.
    this.db.transaction(() => {
      this.db.withAuditContext({ source: "startup", actor: "system" }, () => {
        this.workspaces.transitionToFailedCreate(
          ws.id,
          `parent_crashed_during_creation${wtExists ? "_with_partial_worktree" : ""}`,
        );
      });
    })();
    cleaned += 1;
  }
  
  return { cleanedUp: cleaned };
}
```

이 메서드는 §14 recovery의 `cleanup_creating_workspaces` stage에서 호출.

### 4.12 markOrphaned (thread 삭제 시)

Discord `THREAD_DELETE` event 수신 시 호출 (§10).

```typescript
markOrphaned(threadId: string, reason: "thread_deleted" | "no_permission", context: AuditContext): void {
  const ws = this.workspaces.getByThread(threadId);
  if (!ws) return;
  if (ws.status === "closed" || ws.status === "orphaned" || ws.status === "ignored") return;
  
  this.db.transaction(() => {
    this.db.withAuditContext(context, () => {
      this.workspaces.transitionToOrphaned(ws.id, reason);
    });
  })();
  
  this.logger.warn({ workspaceId: ws.id, threadId, reason }, "workspace orphaned");
}
```

진행 중 job이 있다면? 본 spec은 status 전이만. job cancel은 §07이 별도 listener에서 처리.

## 5. 외부 의존성

- `@pi-via-discord/storage` — WorkspaceRepo, ProjectRepo, JobRepo, OutboxRepo, AuditContext.
- `@pi-via-discord/platform` — PlatformAdapter.
- `@pi-via-discord/git` — GitService, WorktreeService, HookManager.
- `@pi-via-discord/observability` — Logger.
- `@pi-via-discord/config` — Config.
- 내부: `OutboxService` (§09에서 정의).
- npm: `ulid`, `node:fs/promises`.

## 6. 에러 처리

```typescript
export class WorkspaceError extends BaseError {}
export class ChannelNotBound extends WorkspaceError {}
export class ThreadAlreadyBound extends WorkspaceError {}
export class WorkspaceNotFound extends WorkspaceError {}
export class InvalidTaskState extends WorkspaceError {}
export class WorktreeBlockedByDirtyState extends WorkspaceError {}
export class AdoptCancelled extends WorkspaceError {}
```

대부분은 `TaskStartResult` / `TaskCloseResult` 같은 discriminated union으로 전달. throw는 invariant violation일 때만.

특이 케이스:

- `closeTask`에서 force=true + active job → `InvalidTaskState` throw. 호출자(§10)가 사용자에게 "먼저 job을 cancel하라" 안내.
- `resolveAdoptConfirm`에서 confirm이 expired (24h 이상) → 일반 `AdoptCancelled` 처리 (timeout).

## 7. 동시성 정책

- workspace creation: creating row INSERT가 lock. ON CONFLICT DO NOTHING으로 race 안전.
- 같은 workspace에 대한 concurrent close + reset: SQLite transaction + status 검사로 직렬화.
- 같은 thread에 multiple message 동시 도착 (adopt 시): 첫 메시지가 creating row 생성, 후속은 idempotent re-entry.
- adopt_confirm pending 중 사용자 button 두 번 클릭: adopt_confirm payload에 nonce를 포함하고 첫 처리 시 nonce를 invalidate한다. outbox `ref_id=thread_id` unique lookup만으로는 중복 클릭을 막기에 부족하다.

## 8. 테스트 전략

### Unit

- status 전이의 모든 valid/invalid 경우.
- `resolveBaseBranchForAdopt`의 forum tag 매핑.
- `renameOnFirstMessage`의 'task' fallback 케이스.
- `mapWorktreeFailToTaskFail` mapping 정확성.

### Integration

- 임시 git repo + temp DB로 startTask end-to-end.
- 동시 두 worker가 같은 thread_id에 adopt → row 1개만.
- worktree 생성 실패 시 row가 failed_create로 마무리, thread에 안내 outbox.
- `/task reset` 시 기존 worktree가 quarantine으로 이동.
- `/task close` dirty 거절, force로 성공.
- recovery cleanup이 creating row를 failed_create로 마무리.

### Fixture

- `test/fixtures/workspace/`에 사용자 시나리오 시뮬레이션 (3개 thread, 2개 active, 1개 quarantined).

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- task list 출력에서 보조 필드 추가. 기본 정렬은 `updated_at DESC, id ASC`로 고정한다.
- 내부 helper 이름. slug 임시 이름 format은 `task-<workspaceIdLast6>`으로 고정한다.
- close 시 hook uninstall 로그 문장. 성공/실패와 무관하게 close flow는 계속 진행한다.

### 설계 변경 필수

- workspace status 전이 가능 경로 확장 (`closed → active` 같은 위험 전이 신설).
- `/task close`의 dirty/unpushed 검사 우회 default 변경.
- `/task reset`에서 기존 worktree 또는 branch를 자동 *삭제* (현재는 quarantine/rename_suffix).
- adopt 시 자동 thread name → branch slug에서 한국어 보존하는 정책 (의도된 영어 branch와 충돌).
- `cleanupCreatingFromRecovery`에서 worktree 자동 정리/삭제.
- `markOrphaned`의 자동 worktree 삭제.

## 10. 설계서 cross-ref

- 설계서 §10.1 (Channel ↔ Thread): §2 인터페이스.
- 설계서 §10.2 (/task start): §4.1.
- 설계서 §10.3 (Adopt): §4.2, §4.3.
- 설계서 §10.4 (Adopt idempotency): §4.10.
- 설계서 §10.5 (Slug / rename): §4.4, §4.5.
- 설계서 §10.6 ~ §10.10 (lifecycle commands): §4.6, §4.7, §4.8.
- 설계서 §10.11 (Forum channel + tag mapping): §4.9.
- 설계서 §16.3 (Worktree 생성 호출 측): §4.1.

## 11. 변경 영향

- WorkspaceService 인터페이스 변경: §06 (message-pipeline), §07 (job-runtime), §10 (discord) wiring.
- adopt 흐름 변경: §10 message listener 점검.
- forum tag mapping 변경: §04 (project-binding) 갱신.
- close/reset 정책 변경: 설계서 §10 갱신.
- status 전이도 변경: §02 schema CHECK 제약 + §14 recovery cleanup 정책.
