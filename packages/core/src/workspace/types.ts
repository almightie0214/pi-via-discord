import type { WorkspaceRow, WorkspaceStatus } from "@pi-via-discord/storage";

export interface TaskStartRequest {
  guildId: string;
  parentChannelId: string;
  requestedBy: string;
  slug?: string;
  baseBranch?: string;
  privateThread?: boolean;
  createThread: (opts: {
    parentChannelId: string;
    name: string;
    type: "PUBLIC" | "PRIVATE";
    autoArchiveMinutes: number;
  }) => Promise<{ threadId: string; threadName: string }>;
}

export type TaskStartFailReason =
  | "channel_not_bound"
  | "permission_denied"
  | "thread_create_failed"
  | "branch_collision"
  | "path_collision"
  | "base_branch_not_found"
  | "git_failure"
  | "max_active_workspaces_reached"
  | "hook_install_failed";

export type TaskStartResult =
  | {
      ok: true;
      workspace: WorkspaceRow;
      threadId: string;
      threadName: string;
      branchName: string;
      worktreePath: string;
      warnings: string[];
    }
  | {
      ok: false;
      reason: TaskStartFailReason;
      partial?: { threadId?: string; workspaceId?: string };
      details?: Record<string, unknown>;
    };

export interface AdoptRequest {
  guildId: string;
  parentChannelId: string;
  threadId: string;
  threadName: string;
  threadType: "TEXT" | "FORUM_POST";
  forumTags?: string[];
  firstMessage?: { content: string; authorId: string };
}

export type AdoptFailReason =
  | "channel_not_bound"
  | "thread_ignored"
  | "thread_create_failed"
  | "git_failure"
  | "permission_denied";

export type AdoptResult =
  | { ok: true; workspace: WorkspaceRow; created: boolean }
  | { ok: false; reason: AdoptFailReason; details?: Record<string, unknown> }
  | { ok: "deferred"; reason: "adopt_confirm_required"; adoptConfirmId: string };

export type AdoptDecision = "start" | "ignore";

export interface TaskCloseRequest {
  workspaceId: string;
  requestedBy: string;
  force?: boolean;
  removeWorktree?: boolean;
  removeBranch?: boolean;
}

export type TaskCloseResult =
  | { ok: true; status: "closed"; warnings: string[] }
  | {
      ok: false;
      reason: "not_found" | "active_job" | "dirty_worktree" | "unpushed_commits" | "git_failure";
      details?: Record<string, unknown>;
    };

export interface TaskResetRequest {
  workspaceId: string;
  requestedBy: string;
  allowFromActive?: boolean;
}

export type TaskResetResult =
  | {
      ok: true;
      status: "recreated";
      newBaselineCommit: string;
      warnings: string[];
    }
  | {
      ok: false;
      reason: "not_resetable" | "git_failure" | "hook_install_failed";
      details?: Record<string, unknown>;
    };

export interface TaskListOptions {
  projectId?: string;
  guildId?: string;
  statuses?: WorkspaceStatus[];
  limit?: number;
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
