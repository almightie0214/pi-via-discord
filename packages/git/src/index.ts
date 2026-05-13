export type {
  BaselineInfo,
  ChangedFile,
  ChangedFileStatus,
  CommitAuthorEnv,
  DetectRepositoryResult,
  ExistingHookInfo,
  GitRemote,
  GitService,
  GitStatus,
  HookDiagnosisReport,
  HookName,
  IntegrityCheckReason,
  IntegrityCheckResult,
  ManagedHookInstallResult,
  ProtectedBranchAction,
  ProtectedBranchDecision,
  RepoStatusResult,
  WorktreeCollision,
  WorktreeCreateFailReason,
  WorktreeCreateRequest,
  WorktreeCreateResult,
  WorktreeWarning,
} from "./types.js";

export { createGitService } from "./service.js";

export type {
  ExternalChangesReport,
  SweepCandidate,
  SweepResult,
  WorktreeRemoveFail,
  WorktreeRemoveOrQuarantineResult,
  WorktreeRemoveResult,
  WorktreeService,
} from "./types.js";

export {
  createWorktreeService,
  type CreateWorktreeServiceOptions,
  type WorktreeServiceConfig,
} from "./worktree.js";

export type {
  HookConfirmDecision,
  HookInstallMode,
  HookInstallOptions,
  HookManager,
  HookUninstallResult,
} from "./types.js";

export {
  createHookManager,
  type CreateHookManagerOptions,
} from "./hooks.js";

export {
  BaseBranchNotFound,
  BranchAlreadyExists,
  GitCommandFailed,
  GitCommandTimedOut,
  GitError,
  GitNotFound,
  HookExistingUserHook,
  HookInstallFailed,
  IntegrityCheckFailed,
  WorktreeAddFailed,
  WorktreePathConflict,
} from "./errors.js";

export { makeBranchName, normalizeBranchSlug } from "./slug.js";

export {
  createProtectedBranchChecker,
  type ProtectedBranchChecker,
} from "./protected-branch.js";

export {
  type BotIdentity,
  type CommitAuthorBuilder,
  type CommitAuthorConfig,
  type CommitAuthorMode,
  type CommitTrailerConfig,
  createCommitAuthorBuilder,
  type DiscordUserMapping,
} from "./commit-author.js";
