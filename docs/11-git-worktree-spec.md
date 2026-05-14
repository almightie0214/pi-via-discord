# 11 — Git / Worktree

이 문서는 git worktree 생성/제거, integrity check, managed hook 설치, commit author 정책의 명세다. 설계서 §16 전체와 §18.10/§18.11 (protected branch + git hook)의 git 측 동작을 커버한다.

> Revision note: 최종 통합본은 workspace lifecycle 기준점과 job 기준점을 분리한다. `workspaces.baseline_commit`은 생성/adopt/reset 직후 기준점이며 restart 후 첫 job 전 integrity check에 사용한다. `jobs.baseline_commit`은 각 job 시작 직전 기준점이며 changed files 렌더링에 사용한다. `WorktreeCreateRequest`는 `projectId`와 `canonicalRemote`를 명시적으로 받는다.

## 1. 책임 범위

이 패키지는 다음을 한다.

- Git worktree 생성/제거 (`git worktree add`, `remove`, `prune`).
- Branch naming 정책 (`discord/<thread-id>-<slug>`).
- Worktree path 결정 (long path 자동 감지 포함).
- Worktree integrity check (path 존재, branch 일치, 외부 변경 감지).
- Baseline commit 기록과 changed files 계산.
- Managed git hook 설치/제거 (marker 기반, 사용자 hook 보존).
- Commit author env 빌딩 (`GIT_AUTHOR_*`).
- Protected branch glob 매칭.
- 외부 git 조작 감지 (base branch force-push 등).
- 일반 git 명령 wrapper (read-only ops: status, diff, log, rev-parse, etc.).

이 패키지는 다음을 하지 않는다.

- Workspace lifecycle 관리 (§05 책임). 본 spec은 worktree 자체만.
- Job 실행 (§07 책임).
- Approval gate 결정 (§08 책임). 본 spec은 protected branch *체크*만 제공.
- Branch push/pull 결정 (§07/§08이 호출자).
- Discord와의 상호작용 (§10).

## 2. 인터페이스 정의

`packages/git/src/index.ts`:

```typescript
export {
  type GitService,
  createGitService,
} from "./git-service.js";

export {
  type WorktreeService,
  createWorktreeService,
} from "./worktree-service.js";

export {
  type HookManager,
  createHookManager,
  type ManagedHookInstallResult,
} from "./hook-manager.js";

export {
  type CommitAuthorBuilder,
  createCommitAuthorBuilder,
  type CommitAuthorEnv,
} from "./commit-author.js";

export {
  type IntegrityCheckResult,
  type IntegrityCheckReason,
  type ChangedFile,
  type BaselineInfo,
  type WorktreeCollision,
  type WorktreeCreateRequest,
  type WorktreeCreateResult,
} from "./types.js";

export {
  type ProtectedBranchChecker,
  createProtectedBranchChecker,
  type ProtectedBranchDecision,
} from "./protected-branch.js";

export {
  GitError,
  WorktreeAddFailed,
  BranchAlreadyExists,
  BaseBranchNotFound,
  WorktreePathConflict,
  IntegrityCheckFailed,
  HookInstallFailed,
  HookExistingUserHook,
} from "./errors.js";

export { normalizeBranchSlug } from "./slug.js";
```

### GitService (read-only ops)

```typescript
export interface GitService {
  detectRepository(opts: { cwd: string }): Promise<RepoDetectionResult>;
  status(opts: { cwd: string }): Promise<GitStatus>;
  currentBranch(opts: { cwd: string }): Promise<string | null>;
  revParse(opts: { cwd: string; ref: string }): Promise<string>;
  showRef(opts: { cwd: string; ref: string }): Promise<string | null>;
  branchExists(opts: { cwd: string; branch: string }): Promise<boolean>;
  remoteBranchExists(opts: { cwd: string; remote: string; branch: string }): Promise<boolean>;
  fetchRemote(opts: { cwd: string; remote: string; refspec?: string; depth?: number; timeoutMs?: number }): Promise<void>;
  diffShort(opts: { cwd: string; ref?: string; nameOnly?: boolean; timeoutMs?: number }): Promise<string>;
  diffStats(opts: { cwd: string; from: string; to?: string }): Promise<ChangedFile[]>;
  log(opts: { cwd: string; from?: string; to?: string; limit?: number; format?: string }): Promise<string>;
  isAncestor(opts: { cwd: string; ancestor: string; descendant: string }): Promise<boolean>;
  configGet(opts: { cwd: string; key: string }): Promise<string | null>;
  hooksPath(opts: { cwd: string }): Promise<string | null>;
}

export interface RepoDetectionResult {
  isRepo: boolean;
  repoRoot: string | null;
  originUrl: string | null;
  remotes: Array<{ name: string; url: string; fetchUrl: string; pushUrl: string }>;
  mainBranchCandidate: string;
  isSubmodule: boolean;
  isBareRepo: boolean;
}

export interface GitStatus {
  currentBranch: string | null;       // detached면 null
  detached: boolean;
  dirty: boolean;                      // working tree 변경 또는 staged
  staged: number;                      // staged file count
  unstaged: number;
  untracked: number;
  aheadBehind: { ahead: number; behind: number } | null;   // tracking branch 있을 때만
}

export interface ChangedFile {
  path: string;
  status: "A" | "M" | "D" | "R" | "C" | "T" | "U" | "?";   // git status code
  oldPath?: string;                   // rename/copy
  additions?: number;
  deletions?: number;
}
```

### WorktreeService

```typescript
export interface WorktreeService {
  /**
   * worktree 생성. workspaces.status='creating' row가 lock 역할.
   * 호출자(§05)가 row를 INSERT한 후 본 메서드를 호출.
   */
  create(req: WorktreeCreateRequest): Promise<WorktreeCreateResult>;
  
  /**
   * worktree 제거. dirty이거나 push 안 된 변경이 있으면 거절 (force flag 별도).
   */
  remove(opts: { repoPath: string; worktreePath: string; branchName?: string; force?: boolean; removeBranch?: boolean }): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** remove 대신 사용자 데이터를 보존해야 할 때 quarantine 후 git metadata를 prune한다. */
  removeOrQuarantine(opts: { repoPath: string; worktreePath: string; branchName?: string; quarantineRoot: string; workspaceId: string; reason: string; force?: boolean; removeBranch?: boolean }): Promise<{ ok: true; mode: "removed" | "quarantined"; quarantinePath?: string } | { ok: false; reason: string }>;
  
  /**
   * git worktree prune 호출. dangling reference 정리.
   */
  prune(opts: { repoPath: string }): Promise<void>;
  
  /**
   * worktree integrity 검사. job 시작 전 / startup에서 호출.
   */
  integrityCheck(opts: {
    workspaceId: string;
    repoPath: string;
    worktreePath: string;
    branchName: string;
    baseBranch: string;
    baselineCommit: string | null;
    lastJobFinishedAt: string | null;     // 외부 변경 감지에 사용
  }): Promise<IntegrityCheckResult>;
  
  /**
   * baseline commit + changed files 계산 (job 결과 표시용).
   */
  computeChangedFiles(opts: { worktreePath: string; baselineCommit: string }): Promise<ChangedFile[]>;
  
  /**
   * 새 baseline 기록 (job 시작 직전 또는 close 시).
   */
  computeBaseline(opts: { worktreePath: string }): Promise<BaselineInfo>;
  
  /**
   * external 변경 감지 (config-aware).
   */
  detectExternalChanges(opts: {
    worktreePath: string;
    lastBaseline: string;
    lastJobFinishedAt: string | null;
  }): Promise<{ hasChanges: boolean; modifiedFiles: number; commitsAhead: number; commitsBehind: number }>;
}

export interface WorktreeCreateRequest {
  workspaceId: string;
  projectId: string;
  repoPath: string;            // project.repo_path
  threadId: string;
  slug: string;                 // already-normalized
  baseBranch: string;
  /** project.canonical_remote. 기본 origin이지만 호출자가 명시한다. */
  canonicalRemote: string;
  /** worktree root (config.storage.worktreeRoot). */
  worktreeRoot: string;
  /** branch 충돌 시 동작. 기본 fail. */
  branchConflictPolicy?: "fail" | "rename_suffix";
  /** path 충돌 시 동작. 기본 fail. */
  pathConflictPolicy?: "fail" | "rename_suffix";
  /** Long path workaround 강제 적용. 기본 auto-detect. */
  forceLongPath?: boolean;
}

export interface WorktreeCreateResult {
  ok: true;
  branchName: string;
  worktreePath: string;
  baselineCommit: string;
  baseBranchCommit: string;
  warnings: WorktreeWarning[];
} | {
  ok: false;
  reason: WorktreeCreateFailReason;
  details: Record<string, unknown>;
}

export type WorktreeCreateFailReason =
  | "base_branch_not_found"
  | "branch_collision"
  | "path_collision"
  | "fetch_failed"
  | "git_command_failed"
  | "long_path_unsupported";

export interface WorktreeWarning {
  code: "long_path_workaround" | "fetch_skipped" | "shallow_repo" | "submodule_not_init" | "branch_renamed" | "path_renamed";
  message: string;
}

export interface BaselineInfo {
  baselineCommit: string;
  branchName: string;
  worktreePath: string;
  recordedAt: string;
}

export interface IntegrityCheckResult {
  ok: boolean;
  reason?: IntegrityCheckReason;
  details?: Record<string, unknown>;
}

export type IntegrityCheckReason =
  | "worktree_missing"
  | "not_inside_worktree"
  | "branch_mismatch"
  | "detached_head"
  | "base_branch_missing"
  | "external_changes";
```

### HookManager

```typescript
export interface HookManager {
  /**
   * worktree에 managed hook을 설치. 사용자 기존 hook은 절대 덮어쓰지 않음.
   * 기존 hook이 있으면 mode에 따라 wrapper 설치 또는 skip.
   */
  install(opts: {
    workspaceId: string;
    worktreePath: string;
    hooks: HookName[];          // ['pre-push'] 등
    mode: "prompt" | "auto" | "force" | "disabled";
    /** prompt 모드에서 사용자 confirm을 위한 콜백 (UI 비종속). 미지정 시 prompt → skip. */
    confirmExistingHook?: (info: ExistingHookInfo) => Promise<"wrap" | "skip" | "force">;
    backupDir?: string;
    hookBin: string;            // pi-via-discord-hook-bin 절대 경로 (pi-via-discord binary 자체)
  }): Promise<ManagedHookInstallResult>;
  
  /**
   * managed hook 제거. marker가 있는 파일만 삭제. wrapper의 경우 원본 복원.
   */
  uninstall(opts: { worktreePath: string; hooks: HookName[] }): Promise<{ removed: HookName[]; preserved: HookName[] }>;
  
  /**
   * 현재 hook 상태 진단 (디버깅용).
   */
  diagnose(opts: { worktreePath: string }): Promise<HookDiagnosisReport>;
}

export type HookName = "pre-push" | "pre-commit" | "post-commit";  // 현재 pre-push만 사용

export interface ExistingHookInfo {
  hookName: HookName;
  path: string;
  isManaged: boolean;          // marker 보유
  preview: string;             // 첫 500 bytes
}

export interface ManagedHookInstallResult {
  installed: Array<{ hook: HookName; mode: "managed" | "wrapper"; path: string }>;
  skipped: Array<{ hook: HookName; reason: string }>;
  warnings: string[];
}

export interface HookDiagnosisReport {
  hooksPath: string;
  hooks: Array<{
    name: HookName;
    present: boolean;
    managed: boolean;
    wrapped: boolean;
    path: string | null;
  }>;
}
```

### CommitAuthorBuilder

```typescript
export interface CommitAuthorEnv {
  GIT_AUTHOR_NAME?: string;
  GIT_AUTHOR_EMAIL?: string;
  GIT_COMMITTER_NAME?: string;
  GIT_COMMITTER_EMAIL?: string;
}

export interface CommitAuthorBuilder {
  /**
   * 현재 job/workspace context로 author env 생성.
   * mode === "user" → 빈 객체 (git의 user.* config 사용).
   * mode === "bot"  → 고정 identity.
   * mode === "discord_user" → mapping에서 lookup.
   */
  build(opts: {
    requestedBy: string;        // Discord user id
    workspaceId: string;
  }): CommitAuthorEnv;
  
  /**
   * Commit trailer를 생성 (config.commitTrailer.enabled 시 호출자가 사용).
   * 호출자가 commit message에 직접 append (pi-via-discord 직접 commit 시).
   * pi child가 commit 시는 trailer 강제 어려움 — 옵션 hint로만.
   */
  buildTrailer(opts: { workspaceName: string; jobId: string; requestedBy: string }): string;
}
```

### ProtectedBranchChecker

```typescript
export interface ProtectedBranchChecker {
  /**
   * 어떤 branch가 protected인지 glob 매칭.
   */
  isProtected(branchName: string): boolean;
  
  /**
   * destructive op (push/force-push/reset/branch-delete)가 protected branch 대상이면 정책에 따라 결정.
   */
  decide(opts: {
    action: "push" | "force_push" | "reset" | "branch_delete";
    targetBranch: string;
  }): ProtectedBranchDecision;
  
  /**
   * matched protected branch globs (디버깅).
   */
  matchedGlobs(branchName: string): string[];
}

export type ProtectedBranchDecision =
  | { allowed: true }
  | { allowed: false; reason: "blocked_unconditional" }
  | { allowed: "approval_required"; reason: "block_with_override" };
```

## 3. 데이터 모델

이 패키지는 storage spec §02의 다음 row를 사용한다.

- `workspaces.branch_name`, `worktree_path`, `base_branch`, `pi_session_id`, `status`.
- `jobs.baseline_commit`, `jobs.finished_at` — job 시작/종료 기준 changed files 계산에 사용.
- `projects.repo_path`, `canonical_remote`, `main_branch`.

추가로 in-memory:

- HookManager가 marker 정의:

```typescript
const HOOK_MARKER_LINE = "# pi-via-discord-managed-hook v1";
const HOOK_BANNER_TEMPLATE = `#!/usr/bin/env sh
${HOOK_MARKER_LINE}
# Hook: {{hookName}}
# Generated: {{ts}}
# Workspace: {{workspaceId}}
# Do not edit. Remove via \`pi-via-discord uninstall-hooks\`.
`;
```

- backup directory: `.pi-via-discord/hook-backup/<timestamp>/<hookName>`.

### 3.1 Baseline / external change 저장 위치

02/05/07 최종 기준으로 `workspaces` 테이블에는 lifecycle baseline과 integrity cache를 저장한다.

- job 시작 직전 `WorktreeService.computeBaseline()`을 호출한다.
- worktree 생성/adopt/reset 직후 반환된 `baselineCommit`은 `workspaces.baseline_commit`에 저장한다.
- job 시작 직전 HEAD는 `jobs.baseline_commit`에 저장한다.
- job 종료 후 changed files는 `jobs.baseline_commit`과 현재 worktree 상태로 계산한다.
- 외부 변경 감지는 `workspaces.baseline_commit`과 `workspaces.last_job_finished_at`을 기본 입력으로 수행한다. job 성공 후 baseline advance 정책은 §07 finalize 정책을 따른다.

이렇게 해야 workspace lifecycle state와 job execution snapshot이 섞이지 않는다.

### 3.2 Worktree root 구조

```
~/.pi-via-discord/worktrees/
├─ <projectId-short>/
│  ├─ <workspaceId-short>/      ← 실제 worktree
│  └─ ...
└─ ...
```

`<projectId-short>` = ULID의 마지막 10자. 충돌 가능성 낮음. 디렉토리 이름 짧게 해서 long path 회피.

`<workspaceId-short>` = 동일.

Windows에서 길이 부족하면 `forceLongPath` 또는 short alias 사용.

## 4. 알고리즘

### 4.1 Branch naming

설계서 §16.1.

```typescript
export function normalizeBranchSlug(input: string): string {
  let s = input.toLowerCase().normalize("NFKD");
  // 1) ASCII 외 문자는 dash로
  s = s.replace(/[^\x00-\x7f]/g, "-");
  // 2) git ref 금지 문자 제거 (.., ~, ^, :, ?, *, [, \, @{, //)
  s = s.replace(/[\u0000-\u001f\u007f~^:?*[\\]/g, "-");
  // 3) 공백 → dash
  s = s.replace(/\s+/g, "-");
  // 4) 연속 dash 통합
  s = s.replace(/-+/g, "-");
  // 5) leading/trailing dash, dot 제거
  s = s.replace(/^[-.]+|[-.]+$/g, "");
  // 6) 빈 결과면 fallback
  if (!s) s = "task";
  // 7) 최대 50자
  if (s.length > 50) s = s.slice(0, 50).replace(/-+$/, "");
  return s;
}

function makeBranchName(threadId: string, slug: string): string {
  return `discord/${threadId}-${normalizeBranchSlug(slug)}`;
}
```

테스트 케이스:

```
"My Feature!" → "my-feature"
"한글 작업" → "task"  (모든 non-ASCII가 dash로, 비어버려서 fallback)
" / .. ~ " → "task"
"trailing-dashes--" → "trailing-dashes"
"VERY-LONG-NAME-THAT-EXCEEDS-FIFTY-CHARACTERS-FOR-SURE-EXTRA" → 50자로 truncate
```

한글 슬러그가 사라지는 동작은 설계서의 의도된 영어 branch name 정책. 사용자가 의미 있는 slug를 원하면 영어로 명시.

### 4.2 Worktree path 결정

```typescript
function decideWorktreePath(opts: {
  worktreeRoot: string;
  projectId: string;
  workspaceId: string;
  platform: PlatformAdapter;
  forceLongPath: boolean;
}): { path: string; usedLongPath: boolean } {
  const projShort = opts.projectId.slice(-10);
  const wsShort = opts.workspaceId.slice(-10);
  const base = path.join(opts.worktreeRoot, projShort, wsShort);
  const resolved = opts.platform.resolvePath(base);
  
  // long path 자동 판단
  if (opts.platform.id === "win32") {
    const usesLong = opts.forceLongPath || resolved.length >= 220;
    return {
      path: usesLong ? opts.platform.toLongPathIfNeeded(resolved) : resolved,
      usedLongPath: usesLong,
    };
  }
  return { path: resolved, usedLongPath: false };
}
```

설계서 §25.3 long path 정책과 일관.

### 4.3 Worktree 생성 절차

```typescript
async create(req: WorktreeCreateRequest): Promise<WorktreeCreateResult> {
  const warnings: WorktreeWarning[] = [];
  
  // 1) base branch fetch.
  try {
    await this.git.fetchRemote({
      cwd: req.repoPath,
      remote: req.canonicalRemote,
      refspec: req.baseBranch,
      timeoutMs: 60_000,
    });
  } catch (err) {
    // fetch 실패는 fatal 아님 (offline 가능). 로그만.
    this.logger.warn({ err, baseBranch: req.baseBranch }, "fetch failed; proceeding with local refs");
    warnings.push({ code: "fetch_skipped", message: "Could not fetch from remote. Using local refs." });
  }
  
  // 2) base branch 존재 확인.
  const baseExistsLocal = await this.git.branchExists({ cwd: req.repoPath, branch: req.baseBranch });
  const baseExistsRemote = !baseExistsLocal && await this.git.remoteBranchExists({
    cwd: req.repoPath,
    remote: req.canonicalRemote,
    branch: req.baseBranch,
  });
  if (!baseExistsLocal && !baseExistsRemote) {
    return { ok: false, reason: "base_branch_not_found", details: { baseBranch: req.baseBranch } };
  }
  
  // 3) branch name 결정 + 충돌 검사
  let branchName = makeBranchName(req.threadId, req.slug);
  if (await this.git.branchExists({ cwd: req.repoPath, branch: branchName })) {
    if (req.branchConflictPolicy === "rename_suffix") {
      branchName = await this.findUniqueBranchName(req.repoPath, branchName);
      warnings.push({ code: "branch_renamed", message: `Branch suffix added: ${branchName}` });
    } else {
      return { ok: false, reason: "branch_collision", details: { branchName } };
    }
  }
  
  // 4) worktree path 결정 + 충돌 검사
  let { path: wtPath, usedLongPath } = decideWorktreePath({
    worktreeRoot: req.worktreeRoot,
    projectId: req.projectId,
    workspaceId: req.workspaceId,
    platform: this.platform,
    forceLongPath: req.forceLongPath ?? false,
  });
  
  if (usedLongPath) {
    warnings.push({ code: "long_path_workaround", message: `Using long-path prefix: ${wtPath}` });
  }
  
  // path가 이미 존재? 그러면 충돌 (이전 workspace의 잔재 가능성)
  const pathExists = await this.pathExists(wtPath);
  if (pathExists) {
    if (req.pathConflictPolicy === "rename_suffix") {
      wtPath = await this.findUniquePath(wtPath);
      warnings.push({ code: "path_renamed", message: `Path suffix added: ${wtPath}` });
    } else {
      return { ok: false, reason: "path_collision", details: { worktreePath: wtPath } };
    }
  }
  
  // 5) 부모 디렉토리 보장.
  await fs.mkdir(path.dirname(wtPath), { recursive: true });
  
  // 6) git worktree add.
  const baseRef = baseExistsLocal
    ? req.baseBranch
    : `${req.canonicalRemote}/${req.baseBranch}`;
  
  try {
    await execa("git", [
      "-C", req.repoPath,
      "worktree", "add",
      "-b", branchName,
      wtPath,
      baseRef,
    ], { timeout: 120_000 });
  } catch (err: any) {
    // worktree add 실패. branch가 부분 생성됐을 수 있음 → cleanup.
    await this.cleanupPartialWorktree(req.repoPath, branchName, wtPath);
    return {
      ok: false,
      reason: "git_command_failed",
      details: { stderr: err.stderr, stdout: err.stdout },
    };
  }
  
  // 7) baseline commit 기록.
  const baselineCommit = await this.git.revParse({ cwd: wtPath, ref: "HEAD" });
  const baseBranchCommit = await this.git.revParse({
    cwd: req.repoPath,
    ref: baseExistsLocal ? req.baseBranch : `${req.canonicalRemote}/${req.baseBranch}`,
  });
  
  // 8) submodule init. default off. config.git.initSubmodules=true일 때만 실행.
  if (this.config.git.autoInitSubmodules) {
    try {
      await execa("git", ["submodule", "update", "--init", "--recursive"], { cwd: wtPath, timeout: 300_000 });
    } catch (err) {
      this.logger.warn({ err, worktreePath: wtPath }, "submodule init failed");
      warnings.push({ code: "submodule_not_init", message: "Submodules not initialized." });
    }
  }
  
  // 9) hook 설치는 §11 §4.9에서. 호출자가 별도 호출 (workspaceService).
  
  return {
    ok: true,
    branchName,
    worktreePath: wtPath,
    baselineCommit,
    baseBranchCommit,
    warnings,
  };
}

private async findUniqueBranchName(repoPath: string, base: string): Promise<string> {
  for (let i = 2; i < 100; i++) {
    const candidate = `${base}-${i}`;
    if (!await this.git.branchExists({ cwd: repoPath, branch: candidate })) return candidate;
  }
  throw new WorktreeAddFailed("could not find unique branch name");
}

private async findUniquePath(base: string): Promise<string> {
  for (let i = 2; i < 100; i++) {
    const candidate = `${base}-${i}`;
    if (!await this.pathExists(candidate)) return candidate;
  }
  throw new WorktreeAddFailed("could not find unique worktree path");
}

private async cleanupPartialWorktree(repoPath: string, branchName: string, wtPath: string) {
  // worktree 디렉토리는 git이 partial state를 만든 뒤 실패할 수 있으므로 git cleanup을 먼저 시도한다.
  try { await execa("git", ["-C", repoPath, "worktree", "remove", wtPath, "--force"]); } catch {}
  try { await execa("git", ["-C", repoPath, "branch", "-D", branchName]); } catch {}
  try { await fs.rm(wtPath, { recursive: true, force: true }); } catch {}
}

// remote 이름은 `WorktreeCreateRequest.canonicalRemote`로 호출자가 전달한다.
// WorktreeService는 project lookup을 하지 않는다.
```

### 4.4 Integrity check

설계서 §16.4.

```typescript
async integrityCheck(opts): Promise<IntegrityCheckResult> {
  // 1) Worktree 디렉토리 존재 확인.
  if (!await this.pathExists(opts.worktreePath)) {
    return { ok: false, reason: "worktree_missing", details: { path: opts.worktreePath } };
  }
  
  // 2) is-inside-work-tree
  try {
    const r = await execa("git", ["rev-parse", "--is-inside-work-tree"], { cwd: opts.worktreePath, timeout: 5000 });
    if (r.stdout.trim() !== "true") {
      return { ok: false, reason: "not_inside_worktree" };
    }
  } catch {
    return { ok: false, reason: "not_inside_worktree" };
  }
  
  // 3) 현재 branch.
  const currentBranch = await this.git.currentBranch({ cwd: opts.worktreePath });
  if (!currentBranch) {
    return { ok: false, reason: "detached_head" };
  }
  if (currentBranch !== opts.branchName) {
    return { ok: false, reason: "branch_mismatch", details: { expected: opts.branchName, actual: currentBranch } };
  }
  
  // 4) base branch 존재 (project repo 측).
  try {
    const baseRef = await this.git.showRef({ cwd: opts.repoPath, ref: opts.baseBranch });
    if (!baseRef) {
      return { ok: false, reason: "base_branch_missing", details: { baseBranch: opts.baseBranch } };
    }
  } catch { /* fall through; not fatal */ }
  
  // 5) 외부 변경 감지.
  if (opts.baselineCommit) {
    const ext = await this.detectExternalChanges({
      worktreePath: opts.worktreePath,
      lastBaseline: opts.baselineCommit,
      lastJobFinishedAt: opts.lastJobFinishedAt,
    });
    if (ext.hasChanges) {
      return {
        ok: false,
        reason: "external_changes",
        details: {
          modifiedFiles: ext.modifiedFiles,
          commitsAhead: ext.commitsAhead,
          commitsBehind: ext.commitsBehind,
        },
      };
    }
  }
  
  return { ok: true };
}
```

**의미 분기**: `external_changes`는 quarantine으로 격상하지 *않음*. 호출자가 사용자 confirm 후 진행할지 결정. 다른 reason은 quarantine 또는 orphan으로.

### 4.5 Baseline commit과 changed files

```typescript
async computeBaseline(opts: { worktreePath: string }): Promise<BaselineInfo> {
  const baselineCommit = await this.git.revParse({ cwd: opts.worktreePath, ref: "HEAD" });
  const branchName = await this.git.currentBranch({ cwd: opts.worktreePath });
  if (!branchName) throw new IntegrityCheckFailed("computeBaseline: detached HEAD");
  return {
    baselineCommit,
    branchName,
    worktreePath: opts.worktreePath,
    recordedAt: new Date().toISOString(),
  };
}

async computeChangedFiles(opts: { worktreePath: string; baselineCommit: string }): Promise<ChangedFile[]> {
  // 1) staged + working changes (uncommitted).
  // 2) committed since baseline.
  // 합쳐서 path-deduped 결과.
  
  const committed = await this.git.diffStats({ cwd: opts.worktreePath, from: opts.baselineCommit });
  
  // working changes
  const workingNameStatus = await execa("git", [
    "status", "--porcelain=v1", "-z",
    "--untracked-files=normal",
  ], { cwd: opts.worktreePath, timeout: 10_000 });
  const working = parsePorcelainV1Z(workingNameStatus.stdout);
  
  // merge: committed 결과에 working을 overlay
  const byPath = new Map<string, ChangedFile>();
  for (const f of committed) byPath.set(f.path, f);
  for (const f of working) {
    const existing = byPath.get(f.path);
    if (!existing) {
      byPath.set(f.path, f);
    } else {
      // 같은 path가 committed에도 있고 uncommitted에도 있음.
      // 상태를 합산: status는 working 우선 (가장 최근 상태).
      byPath.set(f.path, { ...existing, status: f.status });
    }
  }
  
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function parsePorcelainV1Z(stdout: string): ChangedFile[] {
  // -z: NUL-separated. rename은 두 NUL로 구분 (old + new).
  const items = stdout.split("\u0000").filter(Boolean);
  const out: ChangedFile[] = [];
  for (let i = 0; i < items.length; i++) {
    const raw = items[i];
    if (raw.length < 3) continue;
    const xy = raw.slice(0, 2);
    const path1 = raw.slice(3);
    
    // rename/copy 인 경우 다음 entry가 new path
    if (xy[0] === "R" || xy[0] === "C") {
      const oldPath = path1;
      const newPath = items[i + 1] ?? "?";
      i += 1;
      out.push({ path: newPath, status: xy[0] as "R" | "C", oldPath });
    } else {
      const code = (xy.trim()[0] ?? "?") as ChangedFile["status"];
      out.push({ path: path1, status: code });
    }
  }
  return out;
}
```

### 4.6 Collision 정책

설계서 §16.6.

#### Branch collision

- `discord/<thread-id>-<slug>` 가 이미 존재.
- 기본 policy: `fail`. `branchConflictPolicy: 'rename_suffix'`이면 `-2`, `-3` 붙임.
- 같은 thread_id가 있다면 사실상 같은 workspace의 재시도 — fail이 맞음 (idempotency).

#### Path collision

- worktree path가 이미 disk에 존재.
- 가능한 케이스:
  - 이전 시도의 dangling 디렉토리 (cleanup 실패).
  - 동시 시도의 race (workspace creating lock으로 이미 막힘. 그래도 정합성을 위해 check).
- 기본 policy: `fail`. 사용자가 알아야 함.

#### Quarantine

설계서 §16.6:

- 사용자가 `/task reset` 호출 시 기존 worktree를 quarantine 디렉토리로 이동.
- 위치: `~/.pi-via-discord/quarantine/<workspaceId>/<timestamp>/`.
- 본 패키지는 quarantine 메서드만 제공:

```typescript
async quarantineWorktree(opts: { worktreePath: string; quarantineRoot: string; workspaceId: string; reason: string }): Promise<{ quarantinePath: string }> {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const dst = path.join(opts.quarantineRoot, opts.workspaceId, ts);
  await fs.mkdir(path.dirname(dst), { recursive: true });
  // 이동 (cross-device fallback에 대비해 copy + remove).
  try {
    await fs.rename(opts.worktreePath, dst);
  } catch (err: any) {
    if (err.code === "EXDEV") {
      await this.copyTree(opts.worktreePath, dst);
      await fs.rm(opts.worktreePath, { recursive: true, force: true });
    } else throw err;
  }
  // 사유 기록.
  await fs.writeFile(path.join(dst, ".pi-via-discord-quarantine.json"), JSON.stringify({
    reason: opts.reason,
    quarantinedAt: new Date().toISOString(),
    workspaceId: opts.workspaceId,
    originalPath: opts.worktreePath,
  }, null, 2));
  return { quarantinePath: dst };
}
```

### 4.7 Worktree prune

설계서 §16.7 + §19.13.

```typescript
async prune(opts: { repoPath: string }): Promise<void> {
  await execa("git", ["-C", opts.repoPath, "worktree", "prune"], { timeout: 30_000 });
}

async remove(opts: { repoPath: string; worktreePath: string; branchName?: string; force?: boolean; removeBranch?: boolean }): Promise<{ ok: true } | { ok: false; reason: string }> {
  // 1) integrity 미체크. 호출자가 사전 검사.
  // 2) dirty check (force가 아니면).
  if (!opts.force) {
    const status = await this.git.status({ cwd: opts.worktreePath });
    if (status.dirty) {
      return { ok: false, reason: "dirty_worktree" };
    }
    if (status.aheadBehind?.ahead && status.aheadBehind.ahead > 0) {
      return { ok: false, reason: "unpushed_commits" };
    }
  }
  
  // 3) git worktree remove. repoPath는 호출자가 명시한다.
  try {
    const args = ["-C", opts.repoPath, "worktree", "remove"];
    if (opts.force) args.push("--force");
    args.push(opts.worktreePath);
    await execa("git", args, { timeout: 60_000 });
  } catch (err: any) {
    return { ok: false, reason: `git_remove_failed: ${err.message}` };
  }
  
  // 4) branch 삭제 (옵션). worktree remove 후에는 currentBranch를 조회할 수 없으므로
  // 호출자가 branchName을 넘긴 경우에만 삭제한다.
  if (opts.removeBranch && opts.branchName) {
    try {
      await execa("git", ["-C", opts.repoPath, "branch", "-D", opts.branchName], { timeout: 10_000 });
    } catch { /* 무시 */ }
  }
  
  return { ok: true };
}

async removeOrQuarantine(opts: { repoPath: string; worktreePath: string; branchName?: string; quarantineRoot: string; workspaceId: string; reason: string; force?: boolean; removeBranch?: boolean }): Promise<{ ok: true; mode: "removed" | "quarantined"; quarantinePath?: string } | { ok: false; reason: string }> {
  const removed = await this.remove({
    repoPath: opts.repoPath,
    worktreePath: opts.worktreePath,
    branchName: opts.branchName,
    force: opts.force,
    removeBranch: opts.removeBranch,
  });
  if (removed.ok) return { ok: true, mode: "removed" };

  // 사용자 데이터 보존 원칙: remove 실패 시 강제 삭제하지 않고 quarantine으로 이동한다.
  const q = await this.quarantineWorktree({
    worktreePath: opts.worktreePath,
    quarantineRoot: opts.quarantineRoot,
    workspaceId: opts.workspaceId,
    reason: `${opts.reason}: ${removed.reason}`,
  });
  try { await this.prune({ repoPath: opts.repoPath }); } catch {}
  return { ok: true, mode: "quarantined", quarantinePath: q.quarantinePath };
}
```

#### Closed worktree 자동 cleanup

설계서 §19.13의 `closedWorktreeAutoRemoveDays`. 본 패키지는 메서드만 제공:

```typescript
async sweepClosedWorktrees(opts: {
  candidates: Array<{ workspaceId: string; repoPath: string; worktreePath: string; branchName?: string; closedAt: string }>;
  quarantineRoot: string;
  closedDaysThreshold: number;
  onlyIfClean: boolean;
}): Promise<{ removed: string[]; skipped: Array<{ path: string; reason: string }>; quarantined: string[] }> {
  const removed: string[] = [];
  const quarantined: string[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  const cutoff = Date.now() - opts.closedDaysThreshold * 24 * 60 * 60 * 1000;
  
  for (const c of opts.candidates) {
    if (new Date(c.closedAt).getTime() > cutoff) {
      skipped.push({ path: c.worktreePath, reason: "too_recent" });
      continue;
    }
    const result = await this.removeOrQuarantine({
      repoPath: c.repoPath,
      worktreePath: c.worktreePath,
      branchName: c.branchName,
      quarantineRoot: opts.quarantineRoot,
      workspaceId: c.workspaceId,
      reason: "closed_worktree_retention",
      force: !opts.onlyIfClean,
      removeBranch: false,
    });
    if (!result.ok) {
      skipped.push({ path: c.worktreePath, reason: result.reason });
    } else if (result.mode === "removed") {
      removed.push(c.worktreePath);
    } else {
      quarantined.push(result.quarantinePath!);
    }
  }
  return { removed, skipped, quarantined };
}
```

retention worker 자체는 §05 WorkspaceService 또는 별도 `retention-service.ts` 책임이다. 본 패키지는 후보 목록을 받아 worktree 제거/quarantine primitive만 제공한다.

### 4.8 외부 git 조작 감지

설계서 §16.8 (base force-push) + §16.4 (외부 IDE 편집).

```typescript
async detectExternalChanges(opts): Promise<{ hasChanges: boolean; modifiedFiles: number; commitsAhead: number; commitsBehind: number }> {
  // 1) working tree dirty 또는 staged.
  const status = await this.git.status({ cwd: opts.worktreePath });
  const dirtyFiles = status.staged + status.unstaged + status.untracked;
  
  // 2) baseline 이후 commit이 추가되었는가.
  let commitsAhead = 0;
  try {
    const r = await execa("git", ["-C", opts.worktreePath, "rev-list", "--count", `${opts.lastBaseline}..HEAD`], { timeout: 10_000 });
    commitsAhead = parseInt(r.stdout.trim() || "0", 10);
  } catch { /* 무시 */ }
  
  // 3) 시간 비교 (lastJobFinishedAt 이후 file mtime).
  // 정확도가 낮으므로 기본 사용하지 않는다. config.git.detectLfs=false가 default.
  
  const hasChanges = dirtyFiles > 0 || commitsAhead > 0;
  
  return {
    hasChanges,
    modifiedFiles: dirtyFiles,
    commitsAhead,
    commitsBehind: 0,
  };
}

async detectBaseForcePush(opts: {
  repoPath: string;
  baseBranch: string;
  baselineCommit: string;
  remote: string;
}): Promise<{ baselineUnreachable: boolean }> {
  // baseline_commit이 base branch의 ancestor인가?
  // (force-push 후엔 ancestor 관계가 깨질 수 있음)
  try {
    const baseRef = `${opts.remote}/${opts.baseBranch}`;
    await this.git.fetchRemote({ cwd: opts.repoPath, remote: opts.remote, refspec: opts.baseBranch, timeoutMs: 30_000 });
    const isAnc = await this.git.isAncestor({
      cwd: opts.repoPath,
      ancestor: opts.baselineCommit,
      descendant: baseRef,
    });
    return { baselineUnreachable: !isAnc };
  } catch (err) {
    this.logger.warn({ err }, "detectBaseForcePush failed");
    return { baselineUnreachable: false };
  }
}
```

`detectBaseForcePush`는 mutate job 시작 직전 호출. unreachable이면 사용자에게 안내:

```
Base branch '<branch>' was force-pushed since baseline.
The current workspace's baseline (<sha>) is no longer reachable from <remote>/<branch>.
Recommended: /task reset to rebase, or /task close to abandon.
```

### 4.9 Managed git hooks

설계서 §16.10 + §18.10/§18.11.

#### Hook 식별 (marker)

```typescript
const HOOK_MARKER_REGEX = /^#\s*pi-via-discord-managed-hook v(\d+)/m;

function isManagedHookContent(content: string): { managed: boolean; version: number; wrapped: boolean } {
  const m = HOOK_MARKER_REGEX.exec(content);
  if (!m) return { managed: false, version: 0, wrapped: false };
  return {
    managed: true,
    version: parseInt(m[1], 10),
    wrapped: /pi-via-discord-managed-hook v\d+ \(wrapper\)/.test(content),
  };
}
```

#### Default hooks dir resolution

Git worktree에서는 `.git`이 directory가 아니라 `gitdir: ...` 내용을 가진 file일 수 있다. 따라서 `path.join(worktreePath, ".git", "hooks")`를 직접 사용하지 않는다. 기본 hook dir은 `git rev-parse --git-common-dir` 기준으로 구한다.

```typescript
private async resolveDefaultHooksDir(worktreePath: string): Promise<string> {
  const r = await execa("git", ["-C", worktreePath, "rev-parse", "--git-common-dir"], { timeout: 5000 });
  const common = r.stdout.trim();
  const commonAbs = path.isAbsolute(common) ? common : path.resolve(worktreePath, common);
  return path.join(commonAbs, "hooks");
}
```

#### 설치 절차

```typescript
async install(opts): Promise<ManagedHookInstallResult> {
  if (opts.mode === "disabled") {
    return { installed: [], skipped: opts.hooks.map((h) => ({ hook: h, reason: "mode_disabled" })), warnings: [] };
  }

  const customHooksPath = await this.git.hooksPath({ cwd: opts.worktreePath });
  const hooksDir = customHooksPath
    ? path.resolve(opts.worktreePath, customHooksPath)
    : await this.resolveDefaultHooksDir(opts.worktreePath);

  const inside = await this.isInsideWorktreeOrGitDir(hooksDir, opts.worktreePath);
  if (!inside && customHooksPath) {
    return {
      installed: [],
      skipped: opts.hooks.map((h) => ({ hook: h, reason: "custom_hooks_path_outside_worktree" })),
      warnings: [`core.hooksPath points outside worktree/gitdir: ${customHooksPath}. Hooks not installed.`],
    };
  }

  await fs.mkdir(hooksDir, { recursive: true });

  const installed: ManagedHookInstallResult["installed"] = [];
  const skipped: ManagedHookInstallResult["skipped"] = [];
  const warnings: string[] = [];

  for (const hookName of opts.hooks) {
    const hookPath = path.join(hooksDir, hookName);
    const exists = await this.pathExists(hookPath);

    if (!exists) {
      const content = renderManagedHook({ hookName, hookBin: opts.hookBin, workspaceId: opts.workspaceId });
      await fs.writeFile(hookPath, content);
      await fs.chmod(hookPath, 0o755);
      installed.push({ hook: hookName, mode: "managed", path: hookPath });
      continue;
    }

    const currentContent = await fs.readFile(hookPath, "utf8");
    const info = isManagedHookContent(currentContent);

    if (info.managed) {
      const content = info.wrapped
        ? renderWrapperHookFromExisting({ currentContent, hookName, hookBin: opts.hookBin, workspaceId: opts.workspaceId })
        : renderManagedHook({ hookName, hookBin: opts.hookBin, workspaceId: opts.workspaceId });
      await fs.writeFile(hookPath, content);
      await fs.chmod(hookPath, 0o755);
      installed.push({ hook: hookName, mode: info.wrapped ? "wrapper" : "managed", path: hookPath });
      continue;
    }

    if (opts.mode === "prompt") {
      const decision = opts.confirmExistingHook
        ? await opts.confirmExistingHook({ hookName, path: hookPath, isManaged: false, preview: currentContent.slice(0, 500) })
        : "skip";
      if (decision === "skip") {
        skipped.push({ hook: hookName, reason: "user_skipped_existing_hook" });
        continue;
      }
      if (decision === "wrap") {
        const backupTarget = await this.backupExistingHook(hookPath, opts.backupDir);
        const content = renderWrapperHook({ hookName, hookBin: opts.hookBin, workspaceId: opts.workspaceId, wrappedPath: backupTarget });
        await fs.writeFile(hookPath, content);
        await fs.chmod(hookPath, 0o755);
        installed.push({ hook: hookName, mode: "wrapper", path: hookPath });
        continue;
      }
      // decision === "force"
    }

    if (opts.mode === "auto") {
      const backupTarget = await this.backupExistingHook(hookPath, opts.backupDir);
      const content = renderWrapperHook({ hookName, hookBin: opts.hookBin, workspaceId: opts.workspaceId, wrappedPath: backupTarget });
      await fs.writeFile(hookPath, content);
      await fs.chmod(hookPath, 0o755);
      installed.push({ hook: hookName, mode: "wrapper", path: hookPath });
      continue;
    }

    if (opts.mode === "force" || opts.mode === "prompt") {
      const backupTarget = await this.backupExistingHook(hookPath, opts.backupDir);
      const content = renderManagedHook({ hookName, hookBin: opts.hookBin, workspaceId: opts.workspaceId });
      await fs.writeFile(hookPath, content);
      await fs.chmod(hookPath, 0o755);
      installed.push({ hook: hookName, mode: "managed", path: hookPath });
      warnings.push(`Existing ${hookName} hook backed up to ${backupTarget}.`);
      continue;
    }
  }

  return { installed, skipped, warnings };
}

private async backupExistingHook(hookPath: string, backupDir?: string): Promise<string> {
  const dir = backupDir ?? path.join(this.config.storage.dataDir, "hook-backup");
  await fs.mkdir(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const dst = path.join(dir, `${path.basename(hookPath)}.${ts}`);
  await fs.copyFile(hookPath, dst);
  return dst;
}
```

#### Hook 콘텐츠 템플릿

```typescript
function renderManagedHook(opts: { hookName: HookName; hookBin: string; workspaceId: string }): string {
  return `#!/usr/bin/env sh
# pi-via-discord-managed-hook v1
# Hook: ${opts.hookName}
# Workspace: ${opts.workspaceId}
# Generated: ${new Date().toISOString()}
# Do not edit. Remove via \`pi-via-discord uninstall-hooks\`.

exec "${opts.hookBin}" hook ${opts.hookName} --workspace ${opts.workspaceId} "$@"
`;
}

function renderWrapperHook(opts: { hookName: HookName; hookBin: string; workspaceId: string; wrappedPath: string }): string {
  return `#!/usr/bin/env sh
# pi-via-discord-managed-hook v1 (wrapper)
# Hook: ${opts.hookName}
# Workspace: ${opts.workspaceId}
# Wrapping user hook at: ${opts.wrappedPath}
# Do not edit. Remove via \`pi-via-discord uninstall-hooks\`.

"${opts.hookBin}" hook ${opts.hookName} --workspace ${opts.workspaceId} "$@" || exit $?

if [ -x "${opts.wrappedPath}" ]; then
  exec "${opts.wrappedPath}" "$@"
fi
`;
}
```

`pi-via-discord hook <name>` 처리:

- DB는 read-only로 연다. parent가 떠 있어도 hook check는 가능해야 한다.
- pre-push stdin 형식 `<local-ref> <local-sha> <remote-ref> <remote-sha>`를 읽어 target branch를 추출한다.
- protected branch가 `block`이면 exit 1, `block_with_override`이면 parent approval 없이는 exit 1이다. Git hook은 Discord button interaction을 기다리지 않는다.
- hook이 판단 불가하면 fail-closed가 기본이다. config로 `policy.gitHooks.failOpenOnError=true`일 때만 exit 0.

#### Uninstall

```typescript
async uninstall(opts): Promise<{ removed: HookName[]; preserved: HookName[] }> {
  const removed: HookName[] = [];
  const preserved: HookName[] = [];

  const customHooksPath = await this.git.hooksPath({ cwd: opts.worktreePath });
  const hooksDir = customHooksPath
    ? path.resolve(opts.worktreePath, customHooksPath)
    : await this.resolveDefaultHooksDir(opts.worktreePath);

  for (const hookName of opts.hooks) {
    const hookPath = path.join(hooksDir, hookName);
    if (!await this.pathExists(hookPath)) {
      preserved.push(hookName);
      continue;
    }
    const content = await fs.readFile(hookPath, "utf8");
    const info = isManagedHookContent(content);
    if (!info.managed) {
      preserved.push(hookName);
      continue;
    }

    const wrapMatch = /Wrapping user hook at: (.+)/.exec(content);
    if (wrapMatch && wrapMatch[1]) {
      const wrappedPath = wrapMatch[1].trim();
      if (await this.pathExists(wrappedPath)) {
        await fs.copyFile(wrappedPath, hookPath);
        await fs.chmod(hookPath, 0o755);
        removed.push(hookName);
        continue;
      }
    }

    await fs.rm(hookPath);
    removed.push(hookName);
  }

  return { removed, preserved };
}
```

### 4.10 Commit author 정책

설계서 §16.9.

```typescript
build(opts): CommitAuthorEnv {
  const cfg = this.config.git.commitAuthor;
  if (cfg === "user") return {};
  
  if (cfg === "bot") {
    return {
      GIT_AUTHOR_NAME: this.config.git.botIdentity.name,
      GIT_AUTHOR_EMAIL: this.config.git.botIdentity.email,
      GIT_COMMITTER_NAME: this.config.git.botIdentity.name,
      GIT_COMMITTER_EMAIL: this.config.git.botIdentity.email,
    };
  }
  
  if (cfg === "discord_user") {
    const mapping = this.config.git.discordUserMapping?.[opts.requestedBy];
    if (!mapping) {
      // Fallback to user. 안전한 default.
      return {};
    }
    return {
      GIT_AUTHOR_NAME: mapping.name,
      GIT_AUTHOR_EMAIL: mapping.email,
      GIT_COMMITTER_NAME: mapping.name,
      GIT_COMMITTER_EMAIL: mapping.email,
    };
  }
  
  return {};
}

buildTrailer(opts): string {
  if (!this.config.git.commitTrailer.enabled) return "";
  return [
    "",
    `Pi-Discord-Workspace: ${opts.workspaceName}`,
    `Pi-Discord-Job: ${opts.jobId}`,
    `Pi-Discord-Requested-By: ${opts.requestedBy}`,
  ].join("\n");
}
```

config:

```yaml
git:
  commitAuthor: user            # user | bot | discord_user
  botIdentity:
    name: "pi-via-discord"
    email: "pi-via-discord@local"
  discordUserMapping:
    "222222222222222222":
      name: "Alice"
      email: "alice@example.com"
  commitTrailer:
    enabled: true
```

### 4.11 Protected branch check

설계서 §18.10.

```typescript
export function createProtectedBranchChecker(opts: {
  protectedBranches: readonly string[];
  policy: "block" | "block_with_override";
}): ProtectedBranchChecker {
  // glob 컴파일 (minimatch)
  const matchers = opts.protectedBranches.map((pat) => minimatch.makeRe(pat, { nocase: false }) || null).filter(Boolean) as RegExp[];
  
  return {
    isProtected(branchName) {
      return matchers.some((r) => r.test(branchName));
    },
    
    decide({ action, targetBranch }) {
      if (!this.isProtected(targetBranch)) return { allowed: true };
      
      // destructive actions만 protected check
      const destructive: Array<typeof action> = ["push", "force_push", "reset", "branch_delete"];
      if (!destructive.includes(action)) return { allowed: true };
      
      if (opts.policy === "block") {
        return { allowed: false, reason: "blocked_unconditional" };
      }
      // block_with_override
      return { allowed: "approval_required", reason: "block_with_override" };
    },
    
    matchedGlobs(branchName) {
      return opts.protectedBranches.filter((pat, i) => matchers[i]?.test(branchName));
    },
  };
}
```

### 4.12 Common git ops

`GitService`의 주요 메서드는 §2 인터페이스에서 시그니처 박혀 있다. 구현 디테일:

```typescript

async detectRepository(opts: { cwd: string }): Promise<RepoDetectionResult> {
  const cwd = this.platform.resolvePath(opts.cwd);
  try {
    const root = await execa("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 5000 });
    const repoRoot = this.platform.normalizeRepoPath(root.stdout.trim());
    const bare = await execa("git", ["-C", cwd, "rev-parse", "--is-bare-repository"], { timeout: 5000 }).catch(() => null);
    const gitDir = await execa("git", ["-C", cwd, "rev-parse", "--git-dir"], { timeout: 5000 }).catch(() => null);
    const remotesRaw = await execa("git", ["-C", repoRoot, "remote", "-v"], { timeout: 5000 }).catch(() => ({ stdout: "" } as any));
    const remotes = parseRemoteV(remotesRaw.stdout);
    const origin = remotes.find((r) => r.name === "origin") ?? null;
    const mainBranchCandidate = await detectMainBranchCandidate(this, repoRoot);
    return {
      isRepo: true,
      repoRoot,
      originUrl: origin?.fetchUrl ?? origin?.url ?? null,
      remotes,
      mainBranchCandidate,
      isSubmodule: Boolean(gitDir && !path.isAbsolute(gitDir.stdout.trim()) && gitDir.stdout.trim().startsWith("../")),
      isBareRepo: bare?.stdout.trim() === "true",
    };
  } catch {
    return {
      isRepo: false,
      repoRoot: null,
      originUrl: null,
      remotes: [],
      mainBranchCandidate: "main",
      isSubmodule: false,
      isBareRepo: false,
    };
  }
}

function parseRemoteV(stdout: string): RepoDetectionResult["remotes"] {
  const byName = new Map<string, { name: string; url: string; fetchUrl: string; pushUrl: string }>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
    if (!m) continue;
    const [, name, url, kind] = m;
    const row = byName.get(name) ?? { name, url, fetchUrl: "", pushUrl: "" };
    if (kind === "fetch") row.fetchUrl = url;
    if (kind === "push") row.pushUrl = url;
    if (!row.url) row.url = url;
    byName.set(name, row);
  }
  return [...byName.values()];
}

async function detectMainBranchCandidate(git: GitService, repoRoot: string): Promise<string> {
  const symbolic = await execa("git", ["-C", repoRoot, "symbolic-ref", "--short", "HEAD"], { timeout: 5000 }).catch(() => null);
  if (symbolic?.stdout.trim()) return symbolic.stdout.trim();
  for (const c of ["main", "master", "develop"]) {
    if (await git.branchExists({ cwd: repoRoot, branch: c })) return c;
  }
  return "main";
}

async status(opts: { cwd: string }): Promise<GitStatus> {
  const r = await execa("git", ["-C", opts.cwd, "status", "--branch", "--porcelain=v2", "--untracked-files=normal"], { timeout: 10_000 });
  return parsePorcelainV2(r.stdout);
}

async currentBranch(opts: { cwd: string }): Promise<string | null> {
  const r = await execa("git", ["-C", opts.cwd, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: 5000 });
  const ref = r.stdout.trim();
  if (!ref || ref === "HEAD") return null;
  return ref;
}

async revParse(opts: { cwd: string; ref: string }): Promise<string> {
  const r = await execa("git", ["-C", opts.cwd, "rev-parse", opts.ref], { timeout: 5000 });
  return r.stdout.trim();
}

async showRef(opts: { cwd: string; ref: string }): Promise<string | null> {
  try {
    const r = await execa("git", ["-C", opts.cwd, "show-ref", "--verify", "--", `refs/heads/${opts.ref}`], { timeout: 5000 });
    return r.stdout.trim().split(/\s+/)[0] ?? null;
  } catch { return null; }
}

async fetchRemote(opts): Promise<void> {
  const args = ["-C", opts.cwd, "fetch"];
  if (opts.depth) args.push("--depth", String(opts.depth));
  args.push(opts.remote);
  if (opts.refspec) args.push(opts.refspec);
  await execa("git", args, { timeout: opts.timeoutMs ?? 60_000 });
}

async configGet(opts: { cwd: string; key: string }): Promise<string | null> {
  try {
    const r = await execa("git", ["-C", opts.cwd, "config", "--get", opts.key], { timeout: 5000 });
    return r.stdout.trim() || null;
  } catch (err: any) {
    if (err.exitCode === 1) return null;       // not set
    throw err;
  }
}

async hooksPath(opts: { cwd: string }): Promise<string | null> {
  return this.configGet({ cwd: opts.cwd, key: "core.hooksPath" });
}

async isAncestor(opts): Promise<boolean> {
  try {
    await execa("git", ["-C", opts.cwd, "merge-base", "--is-ancestor", opts.ancestor, opts.descendant], { timeout: 10_000 });
    return true;
  } catch (err: any) {
    if (err.exitCode === 1) return false;
    throw err;
  }
}
```

## 5. 외부 의존성

- `@pi-via-discord/storage` — settings 일부 (worktreeRoot 등은 config 경유), AuditContext.
- `@pi-via-discord/platform` — resolvePath, normalizeRepoPath, toLongPathIfNeeded, retryIO.
- `@pi-via-discord/observability` — Logger.
- `@pi-via-discord/config` — Config schema.
- `execa@^9` — git CLI.
- `minimatch@^10` — protected branch glob.
- `node:fs/promises`, `node:path`, `node:crypto` (file hash 필요 시).

git CLI는 시스템 git binary를 사용한다. 필수 버전은 git >= 2.30이다 (`--porcelain=v2`, `worktree` 안정성). recovery 또는 startup에서 `git --version`을 1회 체크하고, 2.30 미만이면 startup fail-closed한다.

## 6. 에러 처리

```typescript
export class GitError extends BaseError {}
export class WorktreeAddFailed extends GitError {}
export class BranchAlreadyExists extends GitError {}
export class BaseBranchNotFound extends GitError {}
export class WorktreePathConflict extends GitError {}
export class IntegrityCheckFailed extends GitError {}
export class HookInstallFailed extends GitError {}
export class HookExistingUserHook extends GitError {}
```

대부분 `WorktreeCreateResult` 또는 `IntegrityCheckResult` 같은 discriminated union으로 호출자에게 전달. throw는 invariant violation일 때만.

git 명령 timeout은 `TransientError` 격상. 호출자가 retry 또는 user에게 안내.

`HookInstallFailed`는 user-facing — 사용자가 권한 또는 hooksPath 설정 확인.

## 7. 동시성 정책

- worktree 생성은 workspaces.creating row가 lock. 본 패키지는 그 보호 안에서 동작 가정.
- hook 설치는 worktree 단위 critical section. proper-lockfile 또는 git 명령 자체 lock (`.git/index.lock`) 의존.
- prune은 repo-global이다. 동시에 여러 worktree 정리가 있으면 호출자는 `ProjectRepo` 기준 mutex로 직렬화해야 한다.
- protected branch checker는 stateless.

## 8. 테스트 전략

### Unit

- `normalizeBranchSlug`의 모든 경계 케이스 (한글, 특수문자, 빈 string, 매우 긴 string).
- `makeBranchName` format.
- `decideWorktreePath` Windows long path 분기.
- `parsePorcelainV1Z` rename + 일반 케이스.
- `isManagedHookContent` marker 인식.
- protected branch glob 매칭 (release/*, hotfix/* 등).

### Integration (실제 git 사용)

- 빈 git repo에 `create` → worktree 정상 생성 + baseline 기록.
- 같은 thread_id로 두 번 create → 두 번째 `branch_collision`.
- worktree path가 이미 존재 시 `path_collision`.
- create 후 disk에서 worktree 디렉토리 삭제 → integrityCheck `worktree_missing`.
- integrityCheck 후 branch 직접 변경 (git checkout) → `branch_mismatch`.
- baseline 이후 working tree 편집 → `external_changes`.
- hook install: 새 hook, 기존 managed hook 갱신, 기존 user hook → wrap.
- uninstall로 원본 복원.
- 사용자가 base branch force-push 시뮬레이션 → `detectBaseForcePush` 동작.

### Cross-platform

- Windows에서 220자 근처 path → long path workaround 작동.
- macOS HFS+ 케이스에서 worktree 정상.
- WSL 환경 (Linux 그대로 동작 예상).

## 9. 구현 자유 영역 / 설계 변경 필수 영역

### 구현 자유

- `normalizeBranchSlug` helper 내부 구현. External result는 §4.1 algorithm과 fixtures를 따른다.
- hook 콘텐츠의 추가 comment. Managed marker와 policy logic은 변경하지 않는다.

### 설계 변경 필수

- `normalizeBranchSlug`의 ASCII-only 정책 변경 (한글/유니코드 branch 허용).
- `isManagedHookContent` marker 형식 변경 (기존 hook과 호환 깨짐).
- `cleanupPartialWorktree`의 force 옵션 약화.
- protected branch glob 매칭 알고리즘 변경 (minimatch → 다른 라이브러리).
- `force` flag의 default 변경.
- `remove`의 dirty/unpushed 검사 우회.
- managed hook 설치 시 사용자 hook 자동 덮어쓰기 (force가 아닌 default).
- commit author default를 user에서 다른 값으로 변경.
- `discord_user` mode의 fallback을 user 외 다른 것으로.

## 10. 설계서 cross-ref

- 설계서 §16.1 (Branch naming): §4.1.
- 설계서 §16.2 (Worktree path): §4.2.
- 설계서 §16.3 (생성 절차): §4.3.
- 설계서 §16.4 (Integrity check): §4.4.
- 설계서 §16.5 (Baseline + changed files): §4.5.
- 설계서 §16.6 (Collision): §4.6.
- 설계서 §16.7 (Prune): §4.7.
- 설계서 §16.8 (외부 git 조작): §4.8.
- 설계서 §16.9 (Commit author): §4.10.
- 설계서 §16.10 (Managed hooks): §4.9.
- 설계서 §18.10 (Protected branch policy): §4.11.
- 설계서 §18.11 (Enforcement boundary — git hook 부분): §4.9.
- 설계서 §25.3 (Long path): §4.2.

## 11. 변경 영향

이 문서가 변경되면:

- WorktreeService 인터페이스 변경: §05 (workspace), §14 (recovery), §07 (job-runtime) wiring.
- branch naming 변경: §05의 slug 정책 + 사용자 가이드 갱신.
- HookManager 인터페이스 변경: CLI 명령 (`pi-via-discord hook`, `uninstall-hooks`) wiring + §08 wiring.
- ProtectedBranchChecker 변경: §08 enforcement boundary 영향.
- CommitAuthorBuilder 변경: §07 child env injection + config schema.
- integrity check reason 추가: §05, §14의 분기 처리 갱신.
