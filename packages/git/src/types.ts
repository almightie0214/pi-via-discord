// docs/11-git-worktree-spec.md §2.

export interface GitRemote {
  readonly name: string;
  readonly url: string;
  readonly fetchUrl: string;
  readonly pushUrl: string;
}

export interface DetectRepositoryResult {
  readonly isRepo: boolean;
  readonly repoRoot: string;
  readonly originUrl: string | null;
  readonly remotes: readonly GitRemote[];
  readonly mainBranchCandidate: string | null;
  readonly isSubmodule: boolean;
  readonly isBareRepo: boolean;
}

export interface GitStatus {
  readonly currentBranch: string | null;
  readonly detached: boolean;
  readonly dirty: boolean;
  readonly staged: number;
  readonly unstaged: number;
  readonly untracked: number;
  readonly aheadBehind: { ahead: number; behind: number } | null;
}

export interface RepoStatusResult {
  readonly currentBranch: string | null;
  readonly aheadBehind: { ahead: number; behind: number } | null;
  readonly dirty: boolean;
}

export type ChangedFileStatus = "A" | "M" | "D" | "R" | "C" | "T" | "U" | "?";

export interface ChangedFile {
  readonly path: string;
  readonly status: ChangedFileStatus;
  readonly oldPath?: string;
  readonly additions?: number;
  readonly deletions?: number;
}

export interface BaselineInfo {
  readonly baselineCommit: string;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly recordedAt: string;
}

export type IntegrityCheckReason =
  | "worktree_missing"
  | "not_inside_worktree"
  | "branch_mismatch"
  | "detached_head"
  | "base_branch_missing"
  | "external_changes";

export type IntegrityCheckResult =
  | { ok: true }
  | {
      ok: false;
      reason: IntegrityCheckReason;
      details?: Record<string, unknown>;
    };

export type WorktreeCreateFailReason =
  | "base_branch_not_found"
  | "branch_collision"
  | "path_collision"
  | "fetch_failed"
  | "git_command_failed"
  | "long_path_unsupported";

export interface WorktreeWarning {
  readonly code:
    | "long_path_workaround"
    | "fetch_skipped"
    | "shallow_repo"
    | "submodule_not_init"
    | "branch_renamed"
    | "path_renamed";
  readonly message: string;
}

export interface WorktreeCreateRequest {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly repoPath: string;
  readonly threadId: string;
  readonly slug: string;
  readonly baseBranch: string;
  readonly canonicalRemote: string;
  readonly worktreeRoot: string;
  readonly branchConflictPolicy?: "fail" | "rename_suffix";
  readonly pathConflictPolicy?: "fail" | "rename_suffix";
  readonly forceLongPath?: boolean;
}

export type WorktreeCreateResult =
  | {
      ok: true;
      branchName: string;
      worktreePath: string;
      baselineCommit: string;
      baseBranchCommit: string;
      warnings: WorktreeWarning[];
    }
  | {
      ok: false;
      reason: WorktreeCreateFailReason;
      details: Record<string, unknown>;
    };

export interface WorktreeCollision {
  readonly kind: "branch" | "path";
  readonly value: string;
}

export type ProtectedBranchDecision =
  | { allowed: true }
  | { allowed: false; reason: "blocked_unconditional" }
  | { allowed: "approval_required"; reason: "block_with_override" };

export type ProtectedBranchAction = "push" | "force_push" | "reset" | "branch_delete";

export interface CommitAuthorEnv {
  GIT_AUTHOR_NAME?: string;
  GIT_AUTHOR_EMAIL?: string;
  GIT_COMMITTER_NAME?: string;
  GIT_COMMITTER_EMAIL?: string;
}

export type HookName = "pre-push" | "pre-commit" | "post-commit";

export interface ExistingHookInfo {
  readonly hookName: HookName;
  readonly path: string;
  readonly isManaged: boolean;
  readonly preview: string;
}

export interface ManagedHookInstallResult {
  readonly installed: Array<{
    hook: HookName;
    mode: "managed" | "wrapper";
    path: string;
  }>;
  readonly skipped: Array<{ hook: HookName; reason: string }>;
  readonly warnings: string[];
}

export interface HookDiagnosisReport {
  readonly hooksPath: string;
  readonly hooks: Array<{
    name: HookName;
    present: boolean;
    managed: boolean;
    wrapped: boolean;
    path: string | null;
  }>;
}

// Full GitService surface (M6). M5 used a subset that this extends.
export interface GitService {
  detectRepository(opts: { cwd: string }): Promise<DetectRepositoryResult>;
  /**
   * `git init` at the given path. Idempotent: calling on an existing
   * repository succeeds without side effects. When `withInitialCommit`
   * is set, also creates a single empty commit on the initial branch
   * — without that, the repo has no refs and downstream operations
   * (worktree-add, branch -b) fail with "base_branch_not_found".
   * The empty commit uses author `pi-via-discord <pi-via-discord@local>`
   * inline so the operator doesn't need git user.name/email set.
   * Returns the absolute path of the initialized repo.
   */
  init(opts: {
    cwd: string;
    initialBranch?: string;
    withInitialCommit?: boolean;
  }): Promise<{ repoPath: string }>;
  status(opts: { cwd: string }): Promise<RepoStatusResult>;
  fullStatus(opts: { cwd: string }): Promise<GitStatus>;
  currentBranch(opts: { cwd: string }): Promise<string | null>;
  revParse(opts: { cwd: string; ref: string }): Promise<string>;
  showRef(opts: { cwd: string; ref: string }): Promise<string | null>;
  branchExists(opts: { cwd: string; branch: string }): Promise<boolean>;
  remoteBranchExists(opts: {
    cwd: string;
    remote: string;
    branch: string;
  }): Promise<boolean>;
  fetchRemote(opts: {
    cwd: string;
    remote: string;
    refspec?: string;
    depth?: number;
    timeoutMs?: number;
  }): Promise<void>;
  diffStats(opts: {
    cwd: string;
    from: string;
    to?: string;
  }): Promise<ChangedFile[]>;
  diffShort(opts: {
    cwd: string;
    ref?: string;
    nameOnly?: boolean;
    timeoutMs?: number;
  }): Promise<string>;
  log(opts: {
    cwd: string;
    from?: string;
    to?: string;
    limit?: number;
    format?: string;
  }): Promise<string>;
  isAncestor(opts: {
    cwd: string;
    ancestor: string;
    descendant: string;
  }): Promise<boolean>;
  configGet(opts: { cwd: string; key: string }): Promise<string | null>;
  hooksPath(opts: { cwd: string }): Promise<string | null>;
}

export interface WorktreeRemoveResult {
  ok: true;
}

export interface WorktreeRemoveFail {
  ok: false;
  reason: string;
}

export type WorktreeRemoveOrQuarantineResult =
  | { ok: true; mode: "removed" }
  | { ok: true; mode: "quarantined"; quarantinePath: string }
  | { ok: false; reason: string };

export interface ExternalChangesReport {
  readonly hasChanges: boolean;
  readonly modifiedFiles: number;
  readonly commitsAhead: number;
  readonly commitsBehind: number;
}

export interface SweepCandidate {
  readonly workspaceId: string;
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly branchName?: string;
  readonly closedAt: string;
}

export interface SweepResult {
  readonly removed: string[];
  readonly skipped: Array<{ path: string; reason: string }>;
  readonly quarantined: string[];
}

export type HookInstallMode = "prompt" | "auto" | "force" | "disabled";

export type HookConfirmDecision = "wrap" | "skip" | "force";

export interface HookInstallOptions {
  readonly workspaceId: string;
  readonly worktreePath: string;
  readonly hooks: readonly HookName[];
  readonly mode: HookInstallMode;
  readonly confirmExistingHook?: (info: ExistingHookInfo) => Promise<HookConfirmDecision>;
  readonly backupDir?: string;
  readonly hookBin: string;
}

export interface HookUninstallResult {
  readonly removed: HookName[];
  readonly preserved: HookName[];
}

export interface HookManager {
  install(opts: HookInstallOptions): Promise<ManagedHookInstallResult>;
  uninstall(opts: {
    worktreePath: string;
    hooks: readonly HookName[];
  }): Promise<HookUninstallResult>;
  diagnose(opts: { worktreePath: string }): Promise<HookDiagnosisReport>;
}

export interface WorktreeService {
  create(req: WorktreeCreateRequest): Promise<WorktreeCreateResult>;
  remove(opts: {
    repoPath: string;
    worktreePath: string;
    branchName?: string;
    force?: boolean;
    removeBranch?: boolean;
  }): Promise<WorktreeRemoveResult | WorktreeRemoveFail>;
  removeOrQuarantine(opts: {
    repoPath: string;
    worktreePath: string;
    branchName?: string;
    quarantineRoot: string;
    workspaceId: string;
    reason: string;
    force?: boolean;
    removeBranch?: boolean;
  }): Promise<WorktreeRemoveOrQuarantineResult>;
  quarantineWorktree(opts: {
    worktreePath: string;
    quarantineRoot: string;
    workspaceId: string;
    reason: string;
  }): Promise<{ quarantinePath: string }>;
  prune(opts: { repoPath: string }): Promise<void>;
  integrityCheck(opts: {
    workspaceId: string;
    repoPath: string;
    worktreePath: string;
    branchName: string;
    baseBranch: string;
    baselineCommit: string | null;
    lastJobFinishedAt: string | null;
  }): Promise<IntegrityCheckResult>;
  computeChangedFiles(opts: {
    worktreePath: string;
    baselineCommit: string;
  }): Promise<ChangedFile[]>;
  computeBaseline(opts: { worktreePath: string }): Promise<BaselineInfo>;
  detectExternalChanges(opts: {
    worktreePath: string;
    lastBaseline: string;
    lastJobFinishedAt: string | null;
  }): Promise<ExternalChangesReport>;
  detectBaseForcePush(opts: {
    repoPath: string;
    baseBranch: string;
    baselineCommit: string;
    remote: string;
  }): Promise<{ baselineUnreachable: boolean }>;
  sweepClosedWorktrees(opts: {
    candidates: SweepCandidate[];
    quarantineRoot: string;
    closedDaysThreshold: number;
    onlyIfClean: boolean;
  }): Promise<SweepResult>;
}
