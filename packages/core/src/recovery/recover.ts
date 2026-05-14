// docs/14-recovery-spec.md §4.1.

import type { Config } from "@pi-via-discord/config";
import type { WorktreeService } from "@pi-via-discord/git";
import { type Logger, createMetricsRegistry } from "@pi-via-discord/observability";
import type { PlatformAdapter } from "@pi-via-discord/platform";
import { compilePatterns } from "@pi-via-discord/redaction";
import { RecoveryError } from "./errors.js";
import {
  cleanupCreatingWorkspacesStage,
  connectGatewayStage,
  drainInboxUnackedStage,
  finalizeUnfinishedJobsStage,
  integrityCheckStage,
  loadSettingsStage,
  matchCwdToProjectStage,
  migrateStage,
  openDbStage,
  prepareOutboxPendingStage,
  readyHandshakeStage,
  recoverOrphanChildrenStage,
  registerSlashCommandsStage,
  restorePendingApprovalsStage,
  scheduleThreadCatchupStage,
  verifyApplicationIdStage,
  verifyPairingStage,
} from "./stages.js";
import {
  type DiscordRecoveryPort,
  type RecoveryContext,
  type RecoveryResult,
  type RecoveryStage,
  type RecoveryWarning,
  isNonFatalStage,
} from "./types.js";

export interface RecoverAndStartOptions {
  readonly config: Config;
  readonly logger: Logger;
  readonly platform: PlatformAdapter;
  /** Provided by M6+ wiring; recovery skips stage 7 with a warning when absent. */
  readonly worktreeService?: WorktreeService;
  /** Provided by M12 CLI binary; stages 12–16 degrade gracefully when absent. */
  readonly discord?: DiscordRecoveryPort;
}

export interface RecoverAndStartResult {
  readonly ctx: RecoveryContext;
  readonly result: RecoveryResult;
}

interface StageRunner {
  readonly stage: RecoveryStage;
  readonly run: (ctx: RecoveryContext, warnings: RecoveryWarning[]) => Promise<unknown>;
}

export async function recoverAndStart(
  opts: RecoverAndStartOptions,
): Promise<RecoverAndStartResult> {
  const ctx: RecoveryContext = {
    startTs: Date.now(),
    services: {
      config: opts.config,
      platform: opts.platform,
      logger: opts.logger,
      metrics: createMetricsRegistry(),
      redactor: compilePatterns([]),
      ...(opts.discord !== undefined ? { discord: opts.discord } : {}),
    },
    pendingOwnerDms: [],
    pendingThreadCatchup: [],
  };

  const stageDurations: Partial<Record<RecoveryStage, number>> = {};
  const warnings: RecoveryWarning[] = [];

  const stages: StageRunner[] = [
    { stage: "open_db", run: openDbStage },
    { stage: "migrate", run: migrateStage },
    { stage: "load_settings", run: loadSettingsStage },
    {
      stage: "verify_pairing",
      run: async (c) => {
        ctx.services.pairingReady = await verifyPairingStage(c);
      },
    },
    {
      stage: "recover_orphan_children",
      run: (c, w) => recoverOrphanChildrenStage(c, w),
    },
    {
      stage: "cleanup_creating_workspaces",
      run: cleanupCreatingWorkspacesStage,
    },
    {
      stage: "integrity_check",
      run: (c, w) => integrityCheckStage(c, opts.worktreeService, w),
    },
    { stage: "finalize_unfinished_jobs", run: finalizeUnfinishedJobsStage },
    { stage: "restore_pending_approvals", run: restorePendingApprovalsStage },
    { stage: "drain_inbox_unacked", run: drainInboxUnackedStage },
    { stage: "prepare_outbox_pending", run: prepareOutboxPendingStage },
    { stage: "connect_gateway", run: (c, w) => connectGatewayStage(c, w) },
    {
      stage: "verify_application_id",
      run: (c, w) => verifyApplicationIdStage(c, w),
    },
    {
      stage: "register_slash_commands",
      run: (c, w) => registerSlashCommandsStage(c, w),
    },
    { stage: "ready_handshake", run: (c, w) => readyHandshakeStage(c, w) },
    {
      stage: "match_cwd_to_project",
      run: (c, w) => matchCwdToProjectStage(c, w),
    },
    { stage: "schedule_thread_catchup", run: scheduleThreadCatchupStage },
  ];

  let reachedStage: RecoveryStage = "open_db";

  for (const s of stages) {
    const start = Date.now();
    opts.logger.info({ stage: s.stage }, "recovery stage start");
    try {
      await s.run(ctx, warnings);
      stageDurations[s.stage] = Date.now() - start;
      reachedStage = s.stage;
      opts.logger.info({ stage: s.stage, duration: stageDurations[s.stage] }, "recovery stage ok");
    } catch (err) {
      stageDurations[s.stage] = Date.now() - start;
      const recErr =
        err instanceof RecoveryError
          ? err
          : new RecoveryError(
              s.stage,
              "unexpected",
              err instanceof Error ? err.message : String(err),
            );
      if (isNonFatalStage(s.stage)) {
        warnings.push({
          stage: s.stage,
          code: recErr.code,
          message: recErr.message,
        });
        opts.logger.warn(
          { stage: s.stage, code: recErr.code, err: recErr },
          "recovery stage non-fatal failure",
        );
        reachedStage = s.stage;
        continue;
      }
      opts.logger.error({ stage: s.stage, code: recErr.code, err: recErr }, "recovery stage fatal");
      throw recErr;
    }
  }

  const ready = ctx.services.pairingReady === true;
  return {
    ctx,
    result: { reachedStage, stageDurations, warnings, ready },
  };
}
