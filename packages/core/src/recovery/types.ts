// docs/14-recovery-spec.md §2.

import type { Config } from "@pi-via-discord/config";
import type { Logger, MetricsRegistry } from "@pi-via-discord/observability";
import type { PlatformAdapter } from "@pi-via-discord/platform";
import type { CompiledPatternSet } from "@pi-via-discord/redaction";
import type { Database, SettingsRepo } from "@pi-via-discord/storage";

export type RecoveryStage =
  | "open_db"
  | "migrate"
  | "load_settings"
  | "verify_pairing"
  | "recover_orphan_children"
  | "cleanup_creating_workspaces"
  | "integrity_check"
  | "finalize_unfinished_jobs"
  | "restore_pending_approvals"
  | "drain_inbox_unacked"
  | "prepare_outbox_pending"
  | "connect_gateway"
  | "verify_application_id"
  | "register_slash_commands"
  | "ready_handshake"
  | "match_cwd_to_project"
  | "schedule_thread_catchup";

// docs/14-recovery-spec.md §6 — MUST use `satisfies RecoveryStage[]` so a stale
// name becomes a compile-time failure. Do NOT widen this with `as`.
export const nonFatalStages = [
  "recover_orphan_children",
  "integrity_check",
  "restore_pending_approvals",
  "prepare_outbox_pending",
  "schedule_thread_catchup",
] as const satisfies readonly RecoveryStage[];

export type NonFatalStage = (typeof nonFatalStages)[number];

export function isNonFatalStage(stage: RecoveryStage): boolean {
  return (nonFatalStages as readonly RecoveryStage[]).includes(stage);
}

export interface PendingDm {
  readonly kind: "info" | "warn" | "error";
  readonly templateId: string;
  readonly args: Record<string, string | number>;
}

export interface PendingCatchup {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly lastSeenSnowflake: string;
}

export interface RecoveryWarning {
  readonly stage: RecoveryStage;
  readonly code: string;
  readonly message: string;
  readonly context?: Record<string, unknown>;
}

/**
 * docs/14-recovery-spec.md §2 RecoveryContext.
 *
 * `discordClient` and friends are typed `unknown` here because the real
 * Discord client lives in `@pi-via-discord/discord` (M12) and we keep this
 * package from depending on it. Stages 12–17 receive a `DiscordRecoveryPort`
 * instead of the raw client; recoverAndStart() injects the port.
 */
export interface RecoveryContext {
  readonly startTs: number;
  readonly services: RecoveryServices;
  readonly pendingOwnerDms: PendingDm[];
  readonly pendingThreadCatchup: PendingCatchup[];
}

export interface RecoveryServices {
  readonly config: Config;
  readonly platform: PlatformAdapter;
  readonly logger: Logger;
  readonly metrics: MetricsRegistry;
  readonly redactor: CompiledPatternSet;
  db?: Database;
  settings?: SettingsRepo;
  pairingReady?: boolean;
  /** Optional port that stages 12–17 dispatch through. Production wiring
   *  is M12's job; M11 tests inject a fake. */
  discord?: DiscordRecoveryPort;
}

export interface DiscordRecoveryPort {
  /** Stage 12. */
  start(): Promise<void>;
  readonly applicationId: string | null;
  /**
   * Stage 14. The implementation handles the global-vs-guild + hash check.
   * Recovery passes the workspace's allowed-guild list so the wrapper can
   * register per-guild (instant propagation) instead of globally (up-to-
   * 1h Discord-side cache). When empty/undefined, falls back to whatever
   * the wrapper was configured with at construction.
   */
  registerSlashCommandsIfChanged(opts?: {
    guildIds?: readonly string[];
  }): Promise<{
    registered: boolean;
    changed: boolean;
    commandCount: number;
  }>;
  /** Stage 15 — pending owner DMs flushed all at once. */
  sendOwnerDms(dms: readonly PendingDm[]): Promise<void>;
  /** Stage 16 — owner DM that must NOT use the pendingOwnerDms queue. */
  sendOwnerDmNow(dm: PendingDm): Promise<void>;
}

export interface RecoveryResult {
  readonly reachedStage: RecoveryStage;
  readonly stageDurations: Partial<Record<RecoveryStage, number>>;
  readonly warnings: readonly RecoveryWarning[];
  readonly ready: boolean;
}
