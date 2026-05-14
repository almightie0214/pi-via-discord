// docs/14-recovery-spec.md §4.2.
//
// One function per stage. All stages are idempotent — a second run finds the
// system already at the target state and is a no-op (the acceptance gate of
// "first run AND second-run no-op").
//
// Stages that depend on external runtimes (Discord client, git worktree
// service) take those as optional services on the context. When absent (in
// unit tests or pre-M12 CLI wiring) the stage logs a warning instead of
// throwing, except where the spec says the stage is fatal.

import { access } from "node:fs/promises";
import type { WorktreeService } from "@pi-via-discord/git";
import {
  type ApprovalRepo,
  type InboxRepo,
  type JobEventRepo,
  type JobRepo,
  MAX_KNOWN_MIGRATION_VERSION,
  MIGRATIONS_DIR,
  type MessageCursorRepo,
  type OutboxRepo,
  type ProjectRepo,
  type WorkspaceRepo,
  createApprovalRepo,
  createInboxRepo,
  createJobEventRepo,
  createJobRepo,
  createMessageCursorRepo,
  createOutboxRepo,
  createProjectRepo,
  createSettingsRepo,
  createWorkspaceRepo,
  openDatabase,
  runMigrations,
} from "@pi-via-discord/storage";
import { RecoveryError } from "./errors.js";
import type { PendingDm, RecoveryContext, RecoveryStage, RecoveryWarning } from "./types.js";

const STARTUP_AUDIT = { source: "startup" as const, actor: "system" };

function warn(
  warnings: RecoveryWarning[],
  stage: RecoveryStage,
  code: string,
  message: string,
  context?: Record<string, unknown>,
): void {
  const w: RecoveryWarning = {
    stage,
    code,
    message,
    ...(context !== undefined ? { context } : {}),
  };
  warnings.push(w);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 1: open_db
// ─────────────────────────────────────────────────────────────────────────

export async function openDbStage(ctx: RecoveryContext): Promise<void> {
  if (ctx.services.db !== undefined) return; // idempotent: already open.
  const dbPath = ctx.services.config.storage.dbPath ?? "pi-via-discord.sqlite";
  try {
    const db = await openDatabase({ path: dbPath });
    ctx.services.db = db;
  } catch (err) {
    throw new RecoveryError(
      "open_db",
      err && typeof err === "object" && "name" in err
        ? String((err as { name: unknown }).name)
        : "open_failed",
      err instanceof Error ? err.message : String(err),
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 2: migrate
// ─────────────────────────────────────────────────────────────────────────

export async function migrateStage(ctx: RecoveryContext): Promise<void> {
  const db = ctx.services.db;
  if (db === undefined) {
    throw new RecoveryError("migrate", "no_db", "db not opened");
  }
  const result = await runMigrations({
    db,
    migrationsDir: MIGRATIONS_DIR,
    backupBeforeApply: true,
    expectMaxKnownVersion: MAX_KNOWN_MIGRATION_VERSION,
  });
  if (result.applied.length > 0) {
    ctx.pendingOwnerDms.push({
      kind: "info",
      templateId: "recovery.migrated",
      args: {
        from: result.startVersion,
        to: result.endVersion,
        backup: result.backupPath ?? "",
      },
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 3: load_settings
// ─────────────────────────────────────────────────────────────────────────

export async function loadSettingsStage(ctx: RecoveryContext): Promise<void> {
  const db = ctx.services.db;
  if (db === undefined) {
    throw new RecoveryError("load_settings", "no_db", "db not opened");
  }
  ctx.services.settings = createSettingsRepo(db);
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 4: verify_pairing
// ─────────────────────────────────────────────────────────────────────────

export async function verifyPairingStage(ctx: RecoveryContext): Promise<boolean> {
  const settings = ctx.services.settings;
  const db = ctx.services.db;
  if (settings === undefined || db === undefined) {
    throw new RecoveryError("verify_pairing", "no_settings", "settings repo not loaded");
  }
  const ownerId = settings.get("paired_owner_id");
  if (ownerId !== null) return true;

  const fromConfig = ctx.services.config.pairing.ownerUserId;
  if (fromConfig !== undefined) {
    db.withAuditContext(STARTUP_AUDIT, () => {
      settings.set("paired_owner_id", fromConfig);
      settings.set("paired_mode", "config");
      settings.set("paired_at", new Date().toISOString());
    });
    ctx.pendingOwnerDms.push({
      kind: "info",
      templateId: "recovery.autopair",
      args: { ownerId: fromConfig },
    });
    return true;
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 5: recover_orphan_children
// ─────────────────────────────────────────────────────────────────────────

export async function recoverOrphanChildrenStage(
  ctx: RecoveryContext,
  warnings: RecoveryWarning[],
): Promise<void> {
  const db = ctx.services.db;
  if (db === undefined) {
    throw new RecoveryError("recover_orphan_children", "no_db", "db missing");
  }
  const jobs: JobRepo = createJobRepo(db);
  const events: JobEventRepo = createJobEventRepo(db);
  const candidates = jobs.findOrphanCandidates();

  for (const job of candidates) {
    if (job.childPid === null) continue;
    const handle = {
      pid: job.childPid,
      startTime: BigInt(job.childStartTime ?? "0"),
      platformData: job.processHandleJson !== null ? safeParse(job.processHandleJson) : null,
    };

    let alive = false;
    try {
      alive = await ctx.services.platform.isProcessAlive(handle);
    } catch (err) {
      warn(
        warnings,
        "recover_orphan_children",
        "is_alive_failed",
        err instanceof Error ? err.message : String(err),
        { jobId: job.id, pid: job.childPid },
      );
      continue;
    }
    if (!alive) {
      events.insert({
        jobId: job.id,
        kind: "killed",
        payloadJson: JSON.stringify({
          reason: "orphan_already_dead",
          recoveredAt: new Date().toISOString(),
        }),
      });
      continue;
    }

    try {
      await ctx.services.platform.killProcessTree(handle, "force");
      events.insert({
        jobId: job.id,
        kind: "killed",
        payloadJson: JSON.stringify({
          reason: "orphan_force_killed",
          pid: job.childPid,
          recoveredAt: new Date().toISOString(),
        }),
      });
      ctx.services.logger.warn(
        { jobId: job.id, pid: job.childPid },
        "recovery: killed orphan child",
      );
    } catch (err) {
      jobs.updateCleanupUncertain(job.id, true);
      warn(
        warnings,
        "recover_orphan_children",
        "orphan_kill_failed",
        err instanceof Error ? err.message : String(err),
        { jobId: job.id, pid: job.childPid },
      );
    }
  }
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 6: cleanup_creating_workspaces
// ─────────────────────────────────────────────────────────────────────────

export async function cleanupCreatingWorkspacesStage(ctx: RecoveryContext): Promise<void> {
  const db = ctx.services.db;
  if (db === undefined) {
    throw new RecoveryError("cleanup_creating_workspaces", "no_db", "db missing");
  }
  const workspaces: WorkspaceRepo = createWorkspaceRepo(db);
  const candidates = workspaces.findByStatus(["creating"]);

  for (const ws of candidates) {
    const wtExists = ws.worktreePath.length > 0 ? await pathExists(ws.worktreePath) : false;
    db.withAuditContext(STARTUP_AUDIT, () => {
      try {
        workspaces.transitionToFailedCreate(ws.id, "parent_crashed_during_creation");
      } catch {
        // Already not in 'creating' — idempotent: skip.
      }
    });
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

// ─────────────────────────────────────────────────────────────────────────
// Stage 7: integrity_check
// ─────────────────────────────────────────────────────────────────────────

export async function integrityCheckStage(
  ctx: RecoveryContext,
  worktreeService: WorktreeService | undefined,
  warnings: RecoveryWarning[],
): Promise<void> {
  if (worktreeService === undefined) {
    warn(
      warnings,
      "integrity_check",
      "worktree_service_missing",
      "WorktreeService not wired; skipping integrity check until M12 CLI binds it",
    );
    return;
  }
  const db = ctx.services.db;
  if (db === undefined) {
    throw new RecoveryError("integrity_check", "no_db", "db missing");
  }
  const workspaces: WorkspaceRepo = createWorkspaceRepo(db);
  const projects: ProjectRepo = createProjectRepo(db);
  const active = workspaces.findByStatus(["active"]);

  for (const ws of active) {
    const project = projects.getById(ws.projectId);
    if (project === null) continue;
    let result: Awaited<ReturnType<WorktreeService["integrityCheck"]>>;
    try {
      result = await worktreeService.integrityCheck({
        workspaceId: ws.id,
        repoPath: project.repoPath,
        worktreePath: ws.worktreePath,
        branchName: ws.branchName,
        baseBranch: ws.baseBranch,
        baselineCommit: ws.baselineCommit,
        lastJobFinishedAt: ws.lastJobFinishedAt,
      });
    } catch (err) {
      warn(
        warnings,
        "integrity_check",
        "check_threw",
        err instanceof Error ? err.message : String(err),
        { workspaceId: ws.id },
      );
      continue;
    }
    if (result.ok) continue;

    const reason = result.reason;
    if (reason === "worktree_missing") {
      try {
        db.withAuditContext(STARTUP_AUDIT, () => {
          workspaces.transitionToOrphaned(ws.id, reason);
        });
      } catch {
        /* already moved */
      }
      ctx.pendingOwnerDms.push({
        kind: "warn",
        templateId: "recovery.orphaned_workspace",
        args: { threadId: ws.threadId, reason },
      });
    } else if (reason === "external_changes") {
      try {
        const nowIso = new Date().toISOString();
        workspaces.markExternalChanges(ws.id, {
          detectedAt: nowIso,
          lastIntegrityCheckAt: nowIso,
        });
      } catch {
        /* already flagged */
      }
      ctx.pendingOwnerDms.push({
        kind: "info",
        templateId: "recovery.external_changes_pending",
        args: { threadId: ws.threadId },
      });
    } else {
      try {
        db.withAuditContext(STARTUP_AUDIT, () => {
          workspaces.transitionToQuarantined(ws.id, reason);
        });
      } catch {
        /* already moved */
      }
      ctx.pendingOwnerDms.push({
        kind: "warn",
        templateId: "recovery.quarantined",
        args: { threadId: ws.threadId, reason },
      });
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 8: finalize_unfinished_jobs
// ─────────────────────────────────────────────────────────────────────────

export async function finalizeUnfinishedJobsStage(ctx: RecoveryContext): Promise<void> {
  const db = ctx.services.db;
  if (db === undefined) {
    throw new RecoveryError("finalize_unfinished_jobs", "no_db", "db missing");
  }
  const jobs: JobRepo = createJobRepo(db);
  const events: JobEventRepo = createJobEventRepo(db);
  const outbox: OutboxRepo = createOutboxRepo(db);
  const workspaces: WorkspaceRepo = createWorkspaceRepo(db);
  const unfinished = jobs.listUnfinished();
  for (const job of unfinished) {
    try {
      jobs.finishFailed(job.id, null, "parent_exit");
    } catch {
      // already terminal — idempotent.
      continue;
    }
    events.insert({
      jobId: job.id,
      kind: "killed",
      payloadJson: JSON.stringify({
        reason: "parent_exit",
        recoveredAt: new Date().toISOString(),
      }),
    });
    // DV-005: enqueue a deterministic recovery notice for the user's thread.
    // The OutboxSender (M12 P3) will deliver it on its next drain pass.
    // `upsertPending` keys on (threadId, kind, refId) so a second recovery
    // run on the same job doesn't enqueue twice.
    const ws = workspaces.getById(job.workspaceId);
    if (ws !== null) {
      outbox.upsertPending({
        threadId: ws.threadId,
        kind: "system_notice",
        refId: job.id,
        payloadJson: JSON.stringify({
          refKind: "send_initial",
          jobId: job.id,
          text:
            "_pi-via-discord_ ⚠ Job did not finish before the bot restarted." +
            " The previous run has been marked as failed; please re-issue the request if needed.",
          allowedMentions: { parse: [] },
        }),
      });
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 9: restore_pending_approvals
// ─────────────────────────────────────────────────────────────────────────

export async function restorePendingApprovalsStage(ctx: RecoveryContext): Promise<void> {
  const db = ctx.services.db;
  if (db === undefined) {
    throw new RecoveryError("restore_pending_approvals", "no_db", "db missing");
  }
  const approvals: ApprovalRepo = createApprovalRepo(db);
  const outbox: OutboxRepo = createOutboxRepo(db);
  const workspaces: WorkspaceRepo = createWorkspaceRepo(db);

  const closables = approvals.findPendingWithJobStatus([
    "success",
    "failed",
    "cancelled",
    "timed_out",
  ]);
  for (const a of closables) {
    try {
      approvals.transitionToSuperseded(a.id);
    } catch {
      /* idempotent */
    }
  }

  const stillPending = approvals.listPending();
  for (const a of stillPending) {
    const ws = workspaces.getById(a.workspaceId);
    if (ws === null) continue;
    outbox.upsertPending({
      kind: "approval",
      refId: a.id,
      threadId: ws.threadId,
      payloadJson: JSON.stringify({
        refKind: "approval_refresh",
        approvalId: a.id,
        action: a.action,
        risk: a.risk,
        nonce: a.nonce,
        targetRef: a.targetRef,
        timeoutAt: a.timeoutAt,
        isResume: true,
      }),
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 10: drain_inbox_unacked
// ─────────────────────────────────────────────────────────────────────────

export async function drainInboxUnackedStage(ctx: RecoveryContext): Promise<void> {
  const db = ctx.services.db;
  if (db === undefined) {
    throw new RecoveryError("drain_inbox_unacked", "no_db", "db missing");
  }
  const inbox: InboxRepo = createInboxRepo(db);
  const unacked = inbox.findUnacked();
  if (unacked.length > 0) {
    ctx.pendingOwnerDms.push({
      kind: "info",
      templateId: "recovery.unacked_inbox",
      args: { count: unacked.length },
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 11: prepare_outbox_pending
// ─────────────────────────────────────────────────────────────────────────

export async function prepareOutboxPendingStage(ctx: RecoveryContext): Promise<void> {
  const db = ctx.services.db;
  if (db === undefined) {
    throw new RecoveryError("prepare_outbox_pending", "no_db", "db missing");
  }
  const outbox: OutboxRepo = createOutboxRepo(db);
  const pending = outbox.listPending(1000);
  if (pending.length > 0) {
    try {
      ctx.services.metrics.counter("outbox.pending_on_startup", {}).inc(pending.length);
    } catch {
      /* metrics is best-effort */
    }
    ctx.services.logger.info(
      { count: pending.length },
      "recovery: outbox pending rows ready for OutboxSender",
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 12: connect_gateway
// ─────────────────────────────────────────────────────────────────────────

export async function connectGatewayStage(
  ctx: RecoveryContext,
  warnings: RecoveryWarning[],
): Promise<void> {
  if (ctx.services.discord === undefined) {
    warn(
      warnings,
      "connect_gateway",
      "no_discord_port",
      "DiscordRecoveryPort not wired; M12 CLI provides the real client",
    );
    return;
  }
  await ctx.services.discord.start();
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 13: verify_application_id
// ─────────────────────────────────────────────────────────────────────────

export async function verifyApplicationIdStage(
  ctx: RecoveryContext,
  warnings: RecoveryWarning[],
): Promise<void> {
  const discord = ctx.services.discord;
  const settings = ctx.services.settings;
  const db = ctx.services.db;
  if (discord === undefined || settings === undefined || db === undefined) {
    warn(
      warnings,
      "verify_application_id",
      "no_dependencies",
      "skipping until Discord port + settings are wired",
    );
    return;
  }
  const appId = discord.applicationId;
  if (appId === null) {
    throw new RecoveryError(
      "verify_application_id",
      "no_app_id",
      "Discord client.applicationId missing",
    );
  }
  const stored = settings.get("paired_application_id");
  if (stored === null) {
    db.withAuditContext(STARTUP_AUDIT, () => {
      settings.set("paired_application_id", appId);
    });
    return;
  }
  if (stored !== appId) {
    ctx.pendingOwnerDms.push({
      kind: "warn",
      templateId: "recovery.application_changed",
      args: { old: stored, new: appId },
    });
    const approvals = createApprovalRepo(db);
    approvals.markAllPendingSuperseded("application_id_changed");
    db.withAuditContext(STARTUP_AUDIT, () => {
      settings.set("paired_application_id", appId);
      // Force slash-command re-registration on the next stage.
      settings.set("last_command_hash_global", "");
      settings.set("last_command_hash_guild", "");
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 14: register_slash_commands
// ─────────────────────────────────────────────────────────────────────────

export async function registerSlashCommandsStage(
  ctx: RecoveryContext,
  warnings: RecoveryWarning[],
): Promise<void> {
  if (ctx.services.discord === undefined) {
    warn(
      warnings,
      "register_slash_commands",
      "no_discord_port",
      "skipping until Discord port is wired",
    );
    return;
  }
  // Read the allowed-guild allowlist from settings (populated earlier in
  // load_settings / verify_pairing). Per-guild registration propagates
  // instantly on Discord, vs the up-to-1h cache on globally-registered
  // commands. Empty list → wrapper falls back to global registration.
  let guildIds: readonly string[] = [];
  const settings = ctx.services.settings;
  if (settings !== undefined) {
    const raw = settings.get("allowed_guild_ids");
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          guildIds = parsed.filter((g): g is string => typeof g === "string");
        }
      } catch {
        /* tolerate malformed entry — fall through to global registration */
      }
    }
  }
  await ctx.services.discord.registerSlashCommandsIfChanged({ guildIds });
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 15: ready_handshake
// ─────────────────────────────────────────────────────────────────────────

export async function readyHandshakeStage(
  ctx: RecoveryContext,
  warnings: RecoveryWarning[],
): Promise<void> {
  if (ctx.services.discord === undefined) {
    warn(
      warnings,
      "ready_handshake",
      "no_discord_port",
      "skipping owner DM flush until Discord port is wired",
    );
    return;
  }
  if (ctx.services.pairingReady !== true) {
    // Pairing wait mode: don't send DMs (we don't know an owner). Clear the
    // queue so a later run doesn't double-send if pairing completes.
    ctx.pendingOwnerDms.length = 0;
    return;
  }
  const dms: PendingDm[] = [
    ...ctx.pendingOwnerDms,
    {
      kind: "info",
      templateId: "recovery.online",
      args: {},
    },
  ];
  await ctx.services.discord.sendOwnerDms(dms);
  ctx.pendingOwnerDms.length = 0;
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 16: match_cwd_to_project
// ─────────────────────────────────────────────────────────────────────────

export async function matchCwdToProjectStage(
  ctx: RecoveryContext,
  warnings: RecoveryWarning[],
): Promise<void> {
  if (ctx.services.pairingReady !== true) return;
  if (ctx.services.discord === undefined) {
    warn(
      warnings,
      "match_cwd_to_project",
      "no_discord_port",
      "skipping owner DM until Discord port is wired",
    );
    return;
  }
  const db = ctx.services.db;
  if (db === undefined) {
    throw new RecoveryError("match_cwd_to_project", "no_db", "db missing");
  }
  const projects: ProjectRepo = createProjectRepo(db);
  const cwd = ctx.services.platform.normalizeRepoPath(process.cwd());

  const byPath = projects.findByRepoPath(cwd);
  if (byPath !== null) {
    await ctx.services.discord.sendOwnerDmNow({
      kind: "info",
      templateId: "recovery.cwd_matched",
      args: { projectName: byPath.name },
    });
    return;
  }

  // origin URL fallback is deferred until WorktreeService provides a
  // direct `detectOriginUrl(cwd)` helper. For M11 we just send an
  // "unbound" DM so the owner knows the CLI didn't auto-bind.
  await ctx.services.discord.sendOwnerDmNow({
    kind: "info",
    templateId: "recovery.cwd_unbound",
    args: { cwd },
  });
}

// ─────────────────────────────────────────────────────────────────────────
// Stage 17: schedule_thread_catchup
// ─────────────────────────────────────────────────────────────────────────

export async function scheduleThreadCatchupStage(ctx: RecoveryContext): Promise<void> {
  if (ctx.services.pairingReady !== true) return;
  const db = ctx.services.db;
  if (db === undefined) {
    throw new RecoveryError("schedule_thread_catchup", "no_db", "db missing");
  }
  const cursors: MessageCursorRepo = createMessageCursorRepo(db);
  const workspaces: WorkspaceRepo = createWorkspaceRepo(db);
  const active = workspaces.findByStatus(["active"]);
  for (const ws of active) {
    const cursor = cursors.get(ws.threadId);
    ctx.pendingThreadCatchup.push({
      workspaceId: ws.id,
      threadId: ws.threadId,
      lastSeenSnowflake: cursor !== null ? cursor.lastSeenSnowflake : "0".repeat(19),
    });
  }
}
