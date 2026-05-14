import { access } from "node:fs/promises";
import type { Config } from "@pi-via-discord/config";
import type {
  GitService,
  HookManager,
  HookName,
  WorktreeCreateFailReason,
  WorktreeService,
} from "@pi-via-discord/git";
import { makeBranchName, normalizeBranchSlug } from "@pi-via-discord/git";
import type { Logger } from "@pi-via-discord/observability";
import {
  type AuditContext,
  type Database,
  type JobRepo,
  type OutboxRepo,
  type ProjectRepo,
  type ProjectRow,
  type WorkspaceRepo,
  type WorkspaceRow,
  createJobRepo,
  createOutboxRepo,
  createProjectRepo,
  createWorkspaceRepo,
} from "@pi-via-discord/storage";
import { ulid } from "ulid";
import type {
  AdoptDecision,
  AdoptFailReason,
  AdoptRequest,
  AdoptResult,
  TaskCloseRequest,
  TaskCloseResult,
  TaskListEntry,
  TaskListOptions,
  TaskResetRequest,
  TaskResetResult,
  TaskStartFailReason,
  TaskStartRequest,
  TaskStartResult,
} from "./types.js";

const ADOPT_CONFIRM_TTL_MS = 86_400_000;

export interface WorkspaceService {
  startTask(req: TaskStartRequest, context: AuditContext): Promise<TaskStartResult>;
  tryAdoptThread(req: AdoptRequest, context: AuditContext): Promise<AdoptResult>;
  resolveAdoptConfirm(
    opts: {
      threadId: string;
      decision: AdoptDecision;
      clickedBy: string;
      nonce: string;
    },
    context: AuditContext,
  ): Promise<AdoptResult>;
  closeTask(req: TaskCloseRequest, context: AuditContext): Promise<TaskCloseResult>;
  resetTask(req: TaskResetRequest, context: AuditContext): Promise<TaskResetResult>;
  listTasks(opts: TaskListOptions): TaskListEntry[];
  getByThread(threadId: string): WorkspaceRow | null;
  getById(workspaceId: string): WorkspaceRow | null;
  cleanupCreatingFromRecovery(): Promise<{ cleanedUp: number }>;
  setPiSessionId(workspaceId: string, sessionId: string, context: AuditContext): void;
  incrementIgnoredMessageCount(workspaceId: string): void;
  markOrphaned(
    threadId: string,
    reason: "thread_deleted" | "no_permission",
    context: AuditContext,
  ): void;
  /**
   * Full cleanup for a workspace whose Discord thread no longer exists.
   * Caller (ThreadDispatcher) is expected to have already cancelled any
   * active pi job. We:
   *   1) Uninstall workspace git hooks
   *   2) Remove or quarantine the worktree directory
   *   3) Delete the branch
   *   4) Drop any pending outbox rows for this thread (Discord will reject)
   *   5) Transition workspace status → orphaned
   * Idempotent — safe to call on already-orphaned/closed workspaces.
   */
  cleanupOrphaned(
    opts: {
      threadId: string;
      reason: "thread_deleted" | "no_permission";
    },
    context: AuditContext,
  ): Promise<{
    ok: boolean;
    workspaceId: string | null;
    warnings: readonly string[];
  }>;
}

export interface CreateWorkspaceServiceOptions {
  readonly db: Database;
  readonly config: Config;
  readonly git: GitService;
  readonly worktree: WorktreeService;
  readonly hook: HookManager;
  readonly logger: Logger;
  readonly hookBinPath: () => string;
}

async function pathExists(p: string): Promise<boolean> {
  if (p === "") return false;
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function mapWorktreeFailToTaskFail(r: WorktreeCreateFailReason): TaskStartFailReason {
  switch (r) {
    case "base_branch_not_found":
      return "base_branch_not_found";
    case "branch_collision":
      return "branch_collision";
    case "path_collision":
      return "path_collision";
    default:
      return "git_failure";
  }
}

function mapTaskFailToAdoptFail(r: TaskStartFailReason): AdoptFailReason {
  if (r === "channel_not_bound") return "channel_not_bound";
  if (r === "permission_denied") return "permission_denied";
  if (r === "thread_create_failed") return "thread_create_failed";
  return "git_failure";
}

export function createWorkspaceService(opts: CreateWorkspaceServiceOptions): WorkspaceService {
  const { db, config, git, worktree, hook, logger, hookBinPath } = opts;
  const workspaces: WorkspaceRepo = createWorkspaceRepo(db);
  const projects: ProjectRepo = createProjectRepo(db);
  const jobs: JobRepo = createJobRepo(db);
  const outbox: OutboxRepo = createOutboxRepo(db);

  function resolveBaseBranchForAdopt(req: AdoptRequest, project: ProjectRow): string {
    if (project.type === "forum" && req.forumTags !== undefined && req.forumTags.length > 0) {
      const mapped = tryForumTagMapping(req.forumTags);
      if (mapped !== null) return mapped;
    }
    return project.mainBranch;
  }

  function tryForumTagMapping(forumTags: readonly string[]): string | null {
    const mapping = config.project.forumTagMapping;
    if (!mapping.enabled) return null;
    for (const [tag, baseBranch] of Object.entries(mapping.tagToBaseBranch)) {
      if (forumTags.includes(tag)) return baseBranch;
    }
    return mapping.defaultBaseBranch ?? null;
  }

  async function completeWorkspaceCreation(opts: {
    workspaceId: string;
    project: ProjectRow;
    threadId: string;
    slug: string;
    baseBranch: string;
    branchConflictPolicy?: "fail" | "rename_suffix";
    pathConflictPolicy?: "fail" | "rename_suffix";
    context: AuditContext;
  }): Promise<TaskStartResult> {
    const worktreeRoot = config.storage.worktreeRoot ?? `${config.paths.home}/worktrees`;
    const wtReq: Parameters<WorktreeService["create"]>[0] = {
      workspaceId: opts.workspaceId,
      projectId: opts.project.id,
      repoPath: opts.project.repoPath,
      threadId: opts.threadId,
      slug: opts.slug,
      baseBranch: opts.baseBranch,
      canonicalRemote: opts.project.canonicalRemote,
      worktreeRoot,
      ...(opts.branchConflictPolicy !== undefined
        ? { branchConflictPolicy: opts.branchConflictPolicy }
        : {}),
      ...(opts.pathConflictPolicy !== undefined
        ? { pathConflictPolicy: opts.pathConflictPolicy }
        : {}),
    };
    const wtResult = await worktree.create(wtReq);

    if (!wtResult.ok) {
      db.transaction(() => {
        db.withAuditContext(opts.context, () => {
          workspaces.transitionToFailedCreate(opts.workspaceId, `worktree: ${wtResult.reason}`);
        });
      })();

      outbox.enqueue({
        threadId: opts.threadId,
        kind: "system_notice",
        payload: {
          templateId: "task.failed_create",
          args: { reason: wtResult.reason },
        },
      });

      return {
        ok: false,
        reason: mapWorktreeFailToTaskFail(wtResult.reason),
        partial: { threadId: opts.threadId, workspaceId: opts.workspaceId },
        details: wtResult.details,
      };
    }

    db.transaction(() => {
      db.withAuditContext(opts.context, () => {
        workspaces.updateGitBinding(opts.workspaceId, {
          worktreePath: wtResult.worktreePath,
          branchName: wtResult.branchName,
          baselineCommit: wtResult.baselineCommit,
          externalChanges: false,
          lastIntegrityCheckAt: new Date().toISOString(),
        });
      });
    })();

    try {
      await hook.install({
        workspaceId: opts.workspaceId,
        worktreePath: wtResult.worktreePath,
        hooks: config.policy.gitHooks.hooksToInstall as HookName[],
        mode: config.policy.gitHooks.installMode,
        hookBin: hookBinPath(),
      });
    } catch (err) {
      logger.error({ err, workspaceId: opts.workspaceId }, "hook install failed");
      db.transaction(() => {
        db.withAuditContext(opts.context, () => {
          workspaces.transitionToFailedCreate(opts.workspaceId, "hook_install_failed");
        });
      })();
      outbox.enqueue({
        threadId: opts.threadId,
        kind: "system_notice",
        payload: {
          templateId: "task.failed_create",
          args: { reason: "hook_install_failed" },
        },
      });
      return {
        ok: false,
        reason: "hook_install_failed",
        partial: { threadId: opts.threadId, workspaceId: opts.workspaceId },
        details: { error: String(err) },
      };
    }

    db.transaction(() => {
      db.withAuditContext(opts.context, () => workspaces.transitionToActive(opts.workspaceId));
    })();

    const final = workspaces.getById(opts.workspaceId);
    if (final === null) {
      return {
        ok: false,
        reason: "git_failure",
        partial: { threadId: opts.threadId, workspaceId: opts.workspaceId },
        details: { reason: "workspace_disappeared_after_active_transition" },
      };
    }

    return {
      ok: true,
      workspace: final,
      threadId: opts.threadId,
      threadName: final.threadName,
      branchName: wtResult.branchName,
      worktreePath: wtResult.worktreePath,
      warnings: wtResult.warnings.map((w) => `${w.code}: ${w.message}`),
    };
  }

  async function doAutoAdopt(
    req: AdoptRequest,
    project: ProjectRow,
    context: AuditContext,
  ): Promise<AdoptResult> {
    const baseBranch = resolveBaseBranchForAdopt(req, project);
    const slug = normalizeBranchSlug(req.threadName);
    const workspaceId = ulid();
    const lock = workspaces.tryInsertCreating({
      id: workspaceId,
      projectId: project.id,
      threadId: req.threadId,
      threadName: req.threadName,
      branchName: makeBranchName(req.threadId, slug),
      worktreePath: "",
      baseBranch,
      origin: "adopt",
      createdBy: req.firstMessage?.authorId ?? "system",
    });
    if (!lock.acquired) {
      return { ok: true, workspace: lock.row, created: false };
    }

    const completion = await completeWorkspaceCreation({
      workspaceId,
      project,
      threadId: req.threadId,
      slug,
      baseBranch,
      context,
    });
    if (!completion.ok) {
      return {
        ok: false,
        reason: mapTaskFailToAdoptFail(completion.reason),
        ...(completion.details ? { details: completion.details } : {}),
      };
    }
    const fresh = workspaces.getById(workspaceId);
    if (fresh === null) {
      return {
        ok: false,
        reason: "git_failure",
        details: { reason: "workspace_disappeared" },
      };
    }
    return { ok: true, workspace: fresh, created: true };
  }

  async function startAdoptConfirm(
    req: AdoptRequest,
    _context: AuditContext,
    project: ProjectRow,
  ): Promise<AdoptResult> {
    const existing = outbox.findExistingAdoptConfirm(req.threadId);
    if (existing !== null) {
      return {
        ok: "deferred",
        reason: "adopt_confirm_required",
        adoptConfirmId: existing.id,
      };
    }
    const adoptConfirmId = ulid();
    const nonce = ulid();
    outbox.enqueue({
      id: adoptConfirmId,
      threadId: req.threadId,
      kind: "adopt_confirm",
      refId: req.threadId,
      payload: {
        templateId: "adopt.confirm",
        projectId: project.id,
        guildId: req.guildId,
        parentChannelId: req.parentChannelId,
        threadId: req.threadId,
        threadName: req.threadName,
        threadType: req.threadType,
        forumTags: req.forumTags ?? [],
        nonce,
        args: {
          baseBranch: resolveBaseBranchForAdopt(req, project),
          slug: normalizeBranchSlug(req.threadName),
        },
        buttons: [
          {
            customId: `adopt:${adoptConfirmId}:${nonce}:start`,
            label: "Start workspace",
            style: "primary",
          },
          {
            customId: `adopt:${adoptConfirmId}:${nonce}:ignore`,
            label: "Ignore this thread",
            style: "secondary",
          },
        ],
      },
    });
    return {
      ok: "deferred",
      reason: "adopt_confirm_required",
      adoptConfirmId,
    };
  }

  const service: WorkspaceService = {
    async startTask(req, context) {
      const project = projects.getByChannel(req.guildId, req.parentChannelId);
      if (!project || project.status !== "active") {
        return {
          ok: false,
          reason: "channel_not_bound",
          details: { channelId: req.parentChannelId },
        };
      }

      const cap = config.workspace.maxActive;
      if (cap > 0) {
        const active = workspaces.countByStatus(["active", "creating"]);
        if (active >= cap) {
          return {
            ok: false,
            reason: "max_active_workspaces_reached",
            details: { current: active, cap },
          };
        }
      }

      const baseBranch = req.baseBranch ?? project.mainBranch;
      const requestedSlug = req.slug ?? `t-${Date.now()}`;
      const slug = normalizeBranchSlug(requestedSlug);

      const threadType: "PUBLIC" | "PRIVATE" = req.privateThread ? "PRIVATE" : "PUBLIC";
      let threadInfo: { threadId: string; threadName: string };
      try {
        threadInfo = await req.createThread({
          parentChannelId: req.parentChannelId,
          name: slug.slice(0, 90),
          type: threadType,
          autoArchiveMinutes: config.project.threadAutoArchiveMinutes,
        });
      } catch (err) {
        return {
          ok: false,
          reason: "thread_create_failed",
          details: { error: String(err) },
        };
      }

      const workspaceId = ulid();
      const lock = workspaces.tryInsertCreating({
        id: workspaceId,
        projectId: project.id,
        threadId: threadInfo.threadId,
        threadName: threadInfo.threadName,
        branchName: makeBranchName(threadInfo.threadId, slug),
        worktreePath: "",
        baseBranch,
        origin: "task_start",
        createdBy: req.requestedBy,
      });

      if (!lock.acquired) {
        outbox.enqueue({
          threadId: threadInfo.threadId,
          kind: "system_notice",
          payload: {
            templateId: "task.already_bound",
            args: { workspaceId: lock.row.id },
          },
        });
        return {
          ok: false,
          reason: "thread_create_failed",
          partial: { threadId: threadInfo.threadId },
          details: {
            reason: "workspace_already_exists",
            workspaceId: lock.row.id,
          },
        };
      }

      const completion = await completeWorkspaceCreation({
        workspaceId,
        project,
        threadId: threadInfo.threadId,
        slug,
        baseBranch,
        context,
      });

      if (completion.ok) {
        outbox.enqueue({
          threadId: threadInfo.threadId,
          kind: "system_notice",
          payload: {
            templateId: "task.welcome",
            args: {
              branch: completion.branchName,
              base: baseBranch,
              worktree: completion.worktreePath,
            },
          },
        });
      }

      return completion;
    },

    async tryAdoptThread(req, context) {
      const existing = workspaces.getByThreadId(req.threadId);
      if (existing !== null) {
        if (existing.status === "ignored") {
          return { ok: false, reason: "thread_ignored" };
        }
        if (existing.status === "active" || existing.status === "creating") {
          return { ok: true, workspace: existing, created: false };
        }
        return {
          ok: false,
          reason: "thread_ignored",
          details: {
            reason: "workspace_not_active",
            currentStatus: existing.status,
          },
        };
      }

      const project = projects.getByChannel(req.guildId, req.parentChannelId);
      if (!project || project.status !== "active") {
        return { ok: false, reason: "channel_not_bound" };
      }

      const mode: "auto" | "confirm" = config.project.autoAdoptThread ? "auto" : "confirm";
      if (mode === "confirm") {
        return startAdoptConfirm(req, context, project);
      }
      return doAutoAdopt(req, project, context);
    },

    async resolveAdoptConfirm(opts, context) {
      const confirm = outbox.findByRefId(opts.threadId, "adopt_confirm");
      if (confirm === null) {
        return {
          ok: false,
          reason: "channel_not_bound",
          details: { reason: "no_pending_confirm" },
        };
      }
      if (Date.now() - new Date(confirm.createdAt).getTime() > ADOPT_CONFIRM_TTL_MS) {
        outbox.invalidateAdoptConfirm(confirm.id);
        return {
          ok: false,
          reason: "thread_ignored",
          details: { reason: "adopt_confirm_expired" },
        };
      }
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(confirm.payloadJson) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          reason: "thread_ignored",
          details: { reason: "confirm_payload_unreadable" },
        };
      }
      if (payload.nonce !== opts.nonce) {
        return {
          ok: false,
          reason: "thread_ignored",
          details: { reason: "stale_or_duplicate_confirm" },
        };
      }
      outbox.invalidateAdoptConfirm(confirm.id);

      if (opts.decision === "ignore") {
        const projectId = String(payload.projectId ?? "");
        const threadName = String(payload.threadName ?? "");
        workspaces.insertIgnored({
          id: ulid(),
          projectId,
          threadId: opts.threadId,
          threadName,
          createdBy: opts.clickedBy,
        });
        outbox.enqueue({
          threadId: opts.threadId,
          kind: "system_notice",
          refId: confirm.id,
          payload: { templateId: "adopt.ignored", args: {} },
        });
        return { ok: false, reason: "thread_ignored" };
      }

      const projectId = String(payload.projectId ?? "");
      const project = projects.getById(projectId);
      if (!project || project.status !== "active") {
        return { ok: false, reason: "channel_not_bound" };
      }
      const guildId = String(payload.guildId ?? "");
      const threadName = String(payload.threadName ?? "");
      const forumTagsRaw = payload.forumTags;
      const forumTags = Array.isArray(forumTagsRaw)
        ? (forumTagsRaw.filter((t) => typeof t === "string") as string[])
        : [];
      const adoptReq: AdoptRequest = {
        guildId,
        parentChannelId: project.channelId,
        threadId: opts.threadId,
        threadName,
        threadType: "TEXT",
        forumTags,
      };
      return doAutoAdopt(adoptReq, project, context);
    },

    async closeTask(req, context) {
      const ws = workspaces.getById(req.workspaceId);
      if (!ws) return { ok: false, reason: "not_found" };
      if (ws.status === "closed" || ws.status === "ignored") {
        return { ok: true, status: "closed", warnings: [] };
      }

      const activeJob = jobs.findActiveByWorkspace(req.workspaceId);
      if (activeJob !== null) {
        return {
          ok: false,
          reason: "active_job",
          details: { jobId: activeJob.id, status: activeJob.status },
        };
      }

      const project = projects.getById(ws.projectId);
      if (!project) {
        return {
          ok: false,
          reason: "not_found",
          details: { reason: "project_missing" },
        };
      }

      if (!req.force) {
        try {
          const status = await git.fullStatus({ cwd: ws.worktreePath });
          if (status.dirty) {
            return {
              ok: false,
              reason: "dirty_worktree",
              details: {
                staged: status.staged,
                unstaged: status.unstaged,
                untracked: status.untracked,
              },
            };
          }
          if (status.aheadBehind?.ahead !== undefined && status.aheadBehind.ahead > 0) {
            return {
              ok: false,
              reason: "unpushed_commits",
              details: { ahead: status.aheadBehind.ahead },
            };
          }
        } catch (err) {
          logger.warn(
            { err, workspaceId: ws.id },
            "closeTask: status check failed; allowing close",
          );
        }
      }

      try {
        await hook.uninstall({
          worktreePath: ws.worktreePath,
          hooks: config.policy.gitHooks.hooksToInstall as HookName[],
        });
      } catch (err) {
        logger.warn({ err, workspaceId: ws.id }, "hook uninstall failed");
      }

      const warnings: string[] = [];
      if (req.removeWorktree) {
        const removeOpts: Parameters<WorktreeService["removeOrQuarantine"]>[0] = {
          repoPath: project.repoPath,
          worktreePath: ws.worktreePath,
          branchName: ws.branchName,
          quarantineRoot: config.storage.quarantineRoot ?? `${config.paths.home}/quarantine`,
          workspaceId: ws.id,
          reason: "task_close",
          force: req.force ?? false,
          removeBranch: req.removeBranch ?? false,
        };
        const removeResult = await worktree.removeOrQuarantine(removeOpts);
        if (!removeResult.ok) {
          warnings.push(`worktree removal failed: ${removeResult.reason}`);
        }
      }

      db.transaction(() => {
        db.withAuditContext(context, () => {
          workspaces.transitionToClosed(req.workspaceId);
        });
      })();

      outbox.enqueue({
        threadId: ws.threadId,
        kind: "system_notice",
        payload: { templateId: "task.closed", args: {} },
      });

      return { ok: true, status: "closed", warnings };
    },

    async resetTask(req, context) {
      const ws = workspaces.getById(req.workspaceId);
      if (!ws) {
        return {
          ok: false,
          reason: "not_resetable",
          details: { reason: "not_found" },
        };
      }

      const resetable = new Set<typeof ws.status>(["failed_create", "quarantined"]);
      if (req.allowFromActive) resetable.add("active");
      if (!resetable.has(ws.status)) {
        return {
          ok: false,
          reason: "not_resetable",
          details: { currentStatus: ws.status },
        };
      }

      const project = projects.getById(ws.projectId);
      if (!project) {
        return {
          ok: false,
          reason: "not_resetable",
          details: { reason: "project_missing" },
        };
      }

      if (await pathExists(ws.worktreePath)) {
        try {
          await worktree.removeOrQuarantine({
            repoPath: project.repoPath,
            worktreePath: ws.worktreePath,
            branchName: ws.branchName,
            quarantineRoot: config.storage.quarantineRoot ?? `${config.paths.home}/quarantine`,
            workspaceId: ws.id,
            reason: `reset_from_${ws.status}`,
            force: true,
            removeBranch: false,
          });
        } catch (err) {
          logger.error({ err, workspaceId: ws.id }, "quarantine on reset failed");
        }
      }

      const newSlug = normalizeBranchSlug(ws.threadName);

      db.transaction(() => {
        db.withAuditContext(context, () => {
          workspaces.resetToCreating(ws.id, { quarantineReason: null });
        });
      })();

      const completion = await completeWorkspaceCreation({
        workspaceId: ws.id,
        project,
        threadId: ws.threadId,
        slug: newSlug,
        baseBranch: ws.baseBranch,
        branchConflictPolicy: "rename_suffix",
        pathConflictPolicy: "rename_suffix",
        context,
      });

      if (!completion.ok) {
        if (completion.reason === "hook_install_failed") {
          db.transaction(() => {
            db.withAuditContext(context, () => {
              workspaces.transitionToQuarantined(ws.id, "hook_install_failed_after_reset");
            });
          })();
        }
        return {
          ok: false,
          reason:
            completion.reason === "hook_install_failed" ? "hook_install_failed" : "git_failure",
          ...(completion.details ? { details: completion.details } : {}),
        };
      }

      outbox.enqueue({
        threadId: ws.threadId,
        kind: "system_notice",
        payload: {
          templateId: "task.reset_success",
          args: { branch: completion.branchName, base: ws.baseBranch },
        },
      });

      return {
        ok: true,
        status: "recreated",
        newBaselineCommit: completion.workspace.baselineCommit ?? "",
        warnings: completion.warnings,
      };
    },

    listTasks(opts) {
      const listArgs: Parameters<WorkspaceRepo["list"]>[0] = {
        statuses: opts.statuses ?? ["active", "creating"],
        limit: opts.limit ?? 50,
        order: opts.order ?? "updated_desc",
        ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
      };
      const rows = workspaces.list(listArgs);
      const entries: TaskListEntry[] = [];
      for (const ws of rows) {
        const project = projects.getById(ws.projectId);
        if (!project) continue;
        const lastJob = jobs.lastForWorkspace(ws.id);
        const activeJob = jobs.findActiveByWorkspace(ws.id);
        entries.push({
          workspace: ws,
          projectName: project.name,
          channelId: project.channelId,
          threadId: ws.threadId,
          branchName: ws.branchName,
          status: ws.status,
          lastJobAt: lastJob?.finishedAt ?? lastJob?.startedAt ?? null,
          activeJobStatus:
            activeJob !== null
              ? (activeJob.status as "queued" | "running" | "waiting_approval")
              : null,
        });
      }
      return entries;
    },

    getByThread(threadId) {
      return workspaces.getByThreadId(threadId);
    },

    getById(workspaceId) {
      return workspaces.getById(workspaceId);
    },

    async cleanupCreatingFromRecovery() {
      const creatingRows = workspaces.findByStatus(["creating"]);
      let cleaned = 0;
      for (const ws of creatingRows) {
        const wtExists = ws.worktreePath.length > 0 ? await pathExists(ws.worktreePath) : false;
        db.transaction(() => {
          db.withAuditContext({ source: "startup", actor: "system" }, () => {
            workspaces.transitionToFailedCreate(
              ws.id,
              `parent_crashed_during_creation${wtExists ? "_with_partial_worktree" : ""}`,
            );
          });
        })();
        cleaned += 1;
      }
      return { cleanedUp: cleaned };
    },

    setPiSessionId(workspaceId, sessionId, context) {
      db.transaction(() => {
        db.withAuditContext(context, () => {
          workspaces.updatePiSessionId(workspaceId, sessionId);
        });
      })();
    },

    incrementIgnoredMessageCount(workspaceId) {
      workspaces.incrementIgnoredMessageCount(workspaceId);
    },

    markOrphaned(threadId, reason, context) {
      const ws = workspaces.getByThreadId(threadId);
      if (!ws) return;
      if (ws.status === "closed" || ws.status === "orphaned" || ws.status === "ignored") {
        return;
      }
      db.transaction(() => {
        db.withAuditContext(context, () => {
          workspaces.transitionToOrphaned(ws.id, reason);
        });
      })();
      logger.warn({ workspaceId: ws.id, threadId, reason }, "workspace orphaned");
    },

    async cleanupOrphaned(opts2, context) {
      const ws = workspaces.getByThreadId(opts2.threadId);
      if (!ws) {
        return { ok: true, workspaceId: null, warnings: ["workspace_not_found"] };
      }
      if (ws.status === "closed" || ws.status === "orphaned") {
        // Already cleaned. Idempotent.
        return { ok: true, workspaceId: ws.id, warnings: [`already_${ws.status}`] };
      }
      const project = projects.getById(ws.projectId);
      const warnings: string[] = [];

      // Best-effort hook uninstall — fine to fail if worktree is already gone.
      try {
        await hook.uninstall({
          worktreePath: ws.worktreePath,
          hooks: config.policy.gitHooks.hooksToInstall as HookName[],
        });
      } catch (err) {
        logger.warn(
          { err, workspaceId: ws.id },
          "hook uninstall during orphan cleanup failed (continuing)",
        );
        warnings.push("hook_uninstall_failed");
      }

      if (project !== null) {
        try {
          const removeResult = await worktree.removeOrQuarantine({
            repoPath: project.repoPath,
            worktreePath: ws.worktreePath,
            branchName: ws.branchName,
            quarantineRoot: config.storage.quarantineRoot ?? `${config.paths.home}/quarantine`,
            workspaceId: ws.id,
            reason: opts2.reason,
            force: true,
            removeBranch: true,
          });
          if (!removeResult.ok) {
            warnings.push(`worktree_remove_failed:${removeResult.reason}`);
          }
        } catch (err) {
          logger.warn(
            { err, workspaceId: ws.id },
            "worktree remove during orphan cleanup threw (continuing)",
          );
          warnings.push("worktree_remove_threw");
        }
      } else {
        warnings.push("project_missing_skipped_worktree_remove");
      }

      // Drop any pending outbox rows targeting this thread — Discord will
      // reject sends to a deleted thread, generating noise + retries.
      try {
        const pending = outbox.listPending(500);
        let dropped = 0;
        for (const row of pending) {
          if (row.threadId !== opts2.threadId) continue;
          try {
            outbox.markFailed(row.id, `thread_deleted: ${opts2.reason}`);
            dropped += 1;
          } catch {
            /* ignore */
          }
        }
        if (dropped > 0) {
          logger.info(
            { threadId: opts2.threadId, dropped },
            "dropped pending outbox rows for deleted thread",
          );
        }
      } catch (err) {
        logger.warn({ err, workspaceId: ws.id }, "outbox sweep on orphan cleanup failed");
      }

      db.transaction(() => {
        db.withAuditContext(context, () => {
          workspaces.transitionToOrphaned(ws.id, opts2.reason);
        });
      })();
      logger.warn(
        { workspaceId: ws.id, threadId: opts2.threadId, reason: opts2.reason, warnings },
        "workspace cleanup-orphaned",
      );
      return { ok: true, workspaceId: ws.id, warnings };
    },
  };

  return service;
}
