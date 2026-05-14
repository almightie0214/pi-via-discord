import { BaseError, PermanentError, TransientError } from "@pi-via-discord/types";

export class GitError extends BaseError {}
export class GitCommandFailed extends GitError {}
export class GitCommandTimedOut extends TransientError {}
export class GitNotFound extends PermanentError {}
export class WorktreeAddFailed extends GitError {}
export class BranchAlreadyExists extends GitError {}
export class BaseBranchNotFound extends GitError {}
export class WorktreePathConflict extends GitError {}
export class IntegrityCheckFailed extends GitError {}
export class HookInstallFailed extends GitError {}
export class HookExistingUserHook extends GitError {}
