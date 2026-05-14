import type { ProjectRow } from "@pi-via-discord/storage";

export interface BindRequest {
  readonly guildId: string;
  readonly channelId: string;
  readonly channelName: string;
  readonly channelType: "text" | "forum";
  readonly repoPath: string;
  readonly name?: string;
  readonly canonicalRemote?: string;
  readonly mainBranch?: string;
  readonly runtimeMode?: "windows-native" | "wsl" | "posix";
  readonly moveExistingProjectId?: string;
  readonly skipRepoValidation?: boolean;
  /**
   * If true and `repoPath` doesn't exist, create the directory (mkdir -p).
   * Useful when starting a brand-new project from Discord without
   * terminal access. Default false — protects against typo'd paths
   * accidentally creating directories.
   */
  readonly createIfMissing?: boolean;
}

export type BindFailReason =
  | "channel_already_bound"
  | "origin_already_bound"
  | "repo_not_found"
  | "not_a_git_repo"
  | "remote_not_found"
  | "path_traversal"
  | "channel_type_mismatch"
  | "missing_branch";

export interface BindWarning {
  readonly code: string;
  readonly message: string;
}

export type BindResult =
  | { ok: true; project: ProjectRow; warnings: BindWarning[] }
  | { ok: false; reason: BindFailReason; details: Record<string, unknown> };

export type UnbindResult =
  | { ok: true; removedProject: ProjectRow; preservedWorkspaces: number }
  | { ok: false; reason: "not_bound" };

export interface MoveRequest {
  readonly fromChannelId: string;
  readonly toChannelId: string;
  readonly toChannelName: string;
  readonly toChannelType: "text" | "forum";
  readonly guildId: string;
  readonly force?: boolean;
}

export type MoveResult =
  | { ok: true; fromChannel: string; toChannel: string; preservedWorkspaces: number }
  | { ok: false; reason: "source_not_bound" | "target_already_bound" | "different_guild" };

export interface ProjectStatusReport {
  project: ProjectRow;
  workspaceCount: {
    active: number;
    quarantined: number;
    closed: number;
    failed_create: number;
  };
  lastActivity: string | null;
  repoStatus: {
    exists: boolean;
    isGitRepo: boolean;
    currentBranch: string | null;
    aheadBehind: { ahead: number; behind: number } | null;
    dirty: boolean | null;
    checked: boolean;
    unavailableReason: string | null;
  };
  remote: {
    canonical: string;
    url: string | null;
    matchesStored: boolean;
  };
}

export type CwdMatchResult =
  | { kind: "exact_path"; project: ProjectRow }
  | {
      kind: "origin_url";
      project: ProjectRow;
      oldPath: string;
      newPath: string;
    }
  | { kind: "origin_url_conflict"; conflict: ProjectRow[] }
  | { kind: "no_match" };

export interface RepoDetectionResult {
  isRepo: boolean;
  repoRoot: string | null;
  originUrl: string | null;
  remotes: Array<{
    name: string;
    url: string;
    fetchUrl: string;
    pushUrl: string;
  }>;
  mainBranchCandidate: string;
  isSubmodule: boolean;
  isBareRepo: boolean;
}
