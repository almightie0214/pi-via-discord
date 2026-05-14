// docs/07-job-runtime-spec.md §4.3 (revised post-M12-P9).
//
// Workspace-bound pi pool. Pi 0.74.0 is designed as a long-lived RPC
// daemon: spawn once, serve many `prompt()` calls, accumulate session
// memory across turns. The previous job-runtime spawned a fresh pi child
// per Discord message and killed it on `agent_end`, which threw away
// every benefit pi's design provides (session continuity, project memory,
// cached model state, warm subprocess pools inside pi).
//
// This pool keeps ONE pi child alive per workspace for the duration of
// the thread. Jobs in the same workspace are processed serially by that
// child — the dispatcher's existing per-workspace queue already enforces
// the "one mutate job in flight" invariant, so we never multiplex two
// prompts onto a single pi at once.
//
// Lifecycle:
//   - First job in workspace        → spawn pi, attach event listeners
//   - Subsequent jobs               → reuse same pi, just re-bind active job
//   - Job finishes (agent_end)      → idle timer armed, pi stays alive
//   - Idle > idleKillMs             → graceful closeStdin → pi exits
//   - Workspace closed              → evict() → graceful then force
//   - Bot shutdown                  → shutdownAll()
//   - Pi crash                      → 'exit' fires, pool entry removed,
//                                     active job (if any) notified via
//                                     onChildExit; next job respawns
//
// Event routing: the pool wires the RPC client's listeners ONCE per pi
// child. Events are routed to whichever job is currently `activeJob` for
// that workspace. Between jobs (when activeJob === null) most events
// shouldn't arrive — pi only emits during an active prompt — but stray
// frames are logged + dropped.

import type { Logger } from "@pi-via-discord/observability";
import type { PlatformAdapter } from "@pi-via-discord/platform";
import { type PiRpcClient, createPiRpcClient } from "./rpc-client.js";
import type {
  ChildExitInfo,
  PiSpawnOptions,
  RpcEvent,
  RpcExtensionUiRequest,
} from "./types.js";

const DEFAULT_IDLE_KILL_MS = 4 * 60 * 60 * 1000; // 4 hours
const EVICT_GRACE_MS = 5_000;
const SHUTDOWN_GRACE_MS = 8_000;

/**
 * Handlers a job registers with the pool when it becomes the active job
 * on a workspace's pi process. Routed by the pool's single event
 * listener — handlers are the per-job glue (watchdog notify, reply
 * renderer, approval forwarding, etc.).
 */
export interface ActiveJobHandlers {
  readonly jobId: string;
  onEvent(event: RpcEvent): void;
  onUiRequest(req: RpcExtensionUiRequest): void;
  onStderr(chunk: string): void;
  onRpcError(err: Error): void;
  /** Pi child died unexpectedly. Job should finalize as failed. */
  onChildExit(info: ChildExitInfo): void;
}

export interface WorkspaceSpawnContext {
  readonly workspaceId: string;
  readonly spawnOptions: PiSpawnOptions;
  readonly readyTimeoutMs?: number;
}

export interface WorkspacePiPoolOptions {
  readonly platform: PlatformAdapter;
  readonly logger: Logger;
  /**
   * Idle period before an unused workspace pi is killed. Default 4h.
   * Set to 0 to disable idle-kill entirely (rely on explicit workspace
   * eviction + bot shutdown). Pi persists session JSONL to disk, so an
   * idle kill is not memory loss — the next message respawns with
   * `--session <id>` and resumes.
   */
  readonly idleKillMs?: number;
  /** Test seam — override the pi client factory. */
  readonly createRpcClient?: typeof createPiRpcClient;
}

export interface WorkspaceProcessSnapshot {
  readonly workspaceId: string;
  readonly client: PiRpcClient;
  readonly sessionId: string | null;
  readonly hasActiveJob: boolean;
  readonly idleSince: number | null;
}

export interface WorkspacePiPool {
  /** Return existing process or spawn a new one. */
  acquire(ctx: WorkspaceSpawnContext): Promise<PiRpcClient>;
  /** Get the existing process snapshot (no spawn). */
  get(workspaceId: string): WorkspaceProcessSnapshot | undefined;
  /** Snapshot of every live workspace pi in the pool. */
  listAll(): readonly WorkspaceProcessSnapshot[];
  /** Register the active job's handlers. Clears idle timer. */
  setActiveJob(workspaceId: string, handlers: ActiveJobHandlers): void;
  /** Done with the current job. Pi stays alive; idle timer arms. */
  clearActiveJob(workspaceId: string): void;
  /**
   * Mark a workspace's pi to be evicted as soon as its current job
   * finishes. Used by `/admin pi-update` so active conversations are
   * not interrupted but still pick up the new pi version on their
   * next message. Idempotent. No-op if the workspace is not in the
   * pool. If the workspace has NO active job, the flag still arms;
   * the pi child is evicted at next `clearActiveJob` (which won't be
   * called) — so callers should branch on `hasActiveJob` and call
   * `evict()` directly for idle workspaces.
   */
  markRecycleAfterCurrent(workspaceId: string): void;
  /** Stop a specific workspace's pi (graceful → force). */
  evict(workspaceId: string, reason: string): Promise<void>;
  /** Stop all processes (graceful → force in parallel). */
  shutdownAll(opts?: { timeoutMs?: number }): Promise<{ evicted: number }>;
}

interface InternalProcess {
  readonly workspaceId: string;
  readonly client: PiRpcClient;
  sessionId: string | null;
  activeJob: ActiveJobHandlers | null;
  idleTimer: NodeJS.Timeout | null;
  idleSince: number | null;
  exited: boolean;
  /** See `markRecycleAfterCurrent`. Consumed by `clearActiveJob`. */
  recycleAfterCurrent: boolean;
}

export function createWorkspacePiPool(opts: WorkspacePiPoolOptions): WorkspacePiPool {
  const { logger, platform } = opts;
  const idleKillMs = opts.idleKillMs ?? DEFAULT_IDLE_KILL_MS;
  const factory = opts.createRpcClient ?? createPiRpcClient;
  const processes = new Map<string, InternalProcess>();

  function clearIdleTimer(proc: InternalProcess): void {
    if (proc.idleTimer !== null) {
      clearTimeout(proc.idleTimer);
      proc.idleTimer = null;
    }
    proc.idleSince = null;
  }

  function armIdleTimer(proc: InternalProcess): void {
    clearIdleTimer(proc);
    proc.idleSince = Date.now();
    // 0 = disabled. Operators who want pi to stay alive forever (small
    // workspace count, plenty of RAM) can opt out via config.
    if (idleKillMs <= 0) return;
    proc.idleTimer = setTimeout(() => {
      logger.info(
        { workspaceId: proc.workspaceId, idleKillMs },
        "workspace pi idle — closeStdin for graceful exit (session JSONL stays on disk; next message resumes)",
      );
      try {
        proc.client.closeStdin();
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), workspaceId: proc.workspaceId },
          "idle closeStdin failed",
        );
      }
      // The 'exit' listener below removes the entry from `processes`.
    }, idleKillMs);
    // Don't keep the bot process alive purely for an idle timer.
    proc.idleTimer.unref?.();
  }

  function snapshotOf(proc: InternalProcess): WorkspaceProcessSnapshot {
    return {
      workspaceId: proc.workspaceId,
      client: proc.client,
      sessionId: proc.sessionId,
      hasActiveJob: proc.activeJob !== null,
      idleSince: proc.idleSince,
    };
  }

  /**
   * Graceful → force shutdown of a single pi child. Extracted from the
   * `evict()` interface method so `clearActiveJob` can also call it
   * when the `recycleAfterCurrent` flag is set without going through
   * the workspaceId → lookup hop again.
   */
  async function evictInternal(proc: InternalProcess, reason: string): Promise<void> {
    logger.info({ workspaceId: proc.workspaceId, reason }, "pool: evicting workspace pi");
    clearIdleTimer(proc);
    try {
      proc.client.closeStdin();
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), workspaceId: proc.workspaceId },
        "evict closeStdin failed",
      );
    }
    const deadline = Date.now() + EVICT_GRACE_MS;
    while (Date.now() < deadline) {
      if (proc.exited) return;
      await sleep(100);
    }
    try {
      await platform.killProcessTree(proc.client.processHandle, "force");
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err), workspaceId: proc.workspaceId },
        "evict force-kill failed",
      );
    }
    // Synthesize exit if the natural propagation didn't fire (Windows
    // win-supervisor race) — same trick we use in the dispatcher.
    if (!proc.exited) {
      try {
        proc.client.forceSyntheticExit({
          code: 0,
          signal: null,
          durationMs: 0,
          killedByUs: true,
          reason: "cancelled",
        });
      } catch (err) {
        logger.warn(
          {
            err: err instanceof Error ? err.message : String(err),
            workspaceId: proc.workspaceId,
          },
          "forceSyntheticExit after evict failed",
        );
      }
    }
  }

  function wireEvents(proc: InternalProcess): void {
    proc.client.on("event", (event: RpcEvent) => {
      // Capture session id from session_start for potential respawn use.
      if (event.type === "session_start" || event.type === "session_switch") {
        const eventRec = event as Record<string, unknown>;
        if (typeof eventRec.sessionId === "string") {
          proc.sessionId = eventRec.sessionId;
        }
      }
      const job = proc.activeJob;
      if (job === null) {
        // Pi shouldn't be talking when no prompt is in flight, but it can
        // emit cleanup-style events (turn_end, agent_end aftermath). Log
        // at debug so we don't drown the operator.
        logger.debug(
          { workspaceId: proc.workspaceId, eventType: event.type },
          "rpc event without active job",
        );
        return;
      }
      try {
        job.onEvent(event);
      } catch (err) {
        logger.error(
          {
            err: err instanceof Error ? err.message : String(err),
            jobId: job.jobId,
            eventType: event.type,
          },
          "onEvent handler threw",
        );
      }
    });

    proc.client.on("ui_request", (req: RpcExtensionUiRequest) => {
      const job = proc.activeJob;
      if (job === null) {
        // Pi asking for confirmation/input but no job is in flight: we
        // can't get an answer from anyone, so cancel immediately.
        logger.warn(
          { workspaceId: proc.workspaceId, uiReqId: req.id, method: req.method },
          "ui_request without active job — cancelling",
        );
        try {
          proc.client.sendUiResponse({
            type: "extension_ui_response",
            id: req.id,
            cancelled: true,
            error: { message: "no active job to handle ui_request" },
          });
        } catch (err) {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            "auto-cancel ui_request send failed",
          );
        }
        return;
      }
      try {
        job.onUiRequest(req);
      } catch (err) {
        logger.error(
          {
            err: err instanceof Error ? err.message : String(err),
            jobId: job.jobId,
            uiReqId: req.id,
          },
          "onUiRequest handler threw",
        );
      }
    });

    proc.client.on("stderr", (chunk: string) => {
      const job = proc.activeJob;
      if (job === null) {
        // Suppress stderr that arrives between jobs (pi loops/restarts may
        // chatter). We don't want noise per-line for an idle pi.
        return;
      }
      try {
        job.onStderr(chunk);
      } catch (err) {
        logger.error(
          { err: err instanceof Error ? err.message : String(err), jobId: job.jobId },
          "onStderr handler threw",
        );
      }
    });

    proc.client.on("rpc_error", (err: Error) => {
      logger.error(
        { err: err.message, workspaceId: proc.workspaceId },
        "workspace pi rpc_error (fatal)",
      );
      const job = proc.activeJob;
      if (job !== null) {
        try {
          job.onRpcError(err);
        } catch (handlerErr) {
          logger.error(
            { err: handlerErr instanceof Error ? handlerErr.message : String(handlerErr) },
            "onRpcError handler threw",
          );
        }
      }
      // The pi child will exit shortly after rpc_error; the 'exit' handler
      // below handles cleanup.
    });

    proc.client.on("exit", (info: ChildExitInfo) => {
      proc.exited = true;
      clearIdleTimer(proc);
      processes.delete(proc.workspaceId);
      const job = proc.activeJob;
      proc.activeJob = null;
      if (job !== null) {
        try {
          job.onChildExit(info);
        } catch (err) {
          logger.error(
            { err: err instanceof Error ? err.message : String(err), jobId: job.jobId },
            "onChildExit handler threw",
          );
        }
      }
      try {
        proc.client.dispose();
      } catch {
        /* ignore */
      }
      logger.info(
        {
          workspaceId: proc.workspaceId,
          exitCode: info.code,
          reason: info.reason,
          killedByUs: info.killedByUs,
        },
        "workspace pi exited",
      );
    });
  }

  return {
    async acquire(ctx) {
      const existing = processes.get(ctx.workspaceId);
      if (existing !== undefined && !existing.exited) {
        // Reuse path: cancel any idle timer since we're about to use it.
        clearIdleTimer(existing);
        return existing.client;
      }
      logger.info({ workspaceId: ctx.workspaceId }, "pool: spawning workspace pi");
      const client = await factory({
        platform,
        logger,
        // Pi only sees the workspace id for its own logging. We pass a
        // workspace-scoped synthetic "job id" since the rpc client uses it
        // only to tag its internal log lines.
        jobId: `ws-${ctx.workspaceId}`,
        workspaceId: ctx.workspaceId,
        spawnOptions: ctx.spawnOptions,
        ...(ctx.readyTimeoutMs !== undefined ? { readyTimeoutMs: ctx.readyTimeoutMs } : {}),
      });
      const proc: InternalProcess = {
        workspaceId: ctx.workspaceId,
        client,
        sessionId: null,
        activeJob: null,
        idleTimer: null,
        idleSince: null,
        exited: false,
        recycleAfterCurrent: false,
      };
      processes.set(ctx.workspaceId, proc);
      wireEvents(proc);
      return client;
    },

    get(workspaceId) {
      const proc = processes.get(workspaceId);
      if (proc === undefined) return undefined;
      return snapshotOf(proc);
    },

    listAll() {
      return [...processes.values()].map(snapshotOf);
    },

    markRecycleAfterCurrent(workspaceId) {
      const proc = processes.get(workspaceId);
      if (proc === undefined) return;
      proc.recycleAfterCurrent = true;
      logger.info(
        { workspaceId, hasActiveJob: proc.activeJob !== null },
        "pool: marked workspace pi for recycle after current job",
      );
    },

    setActiveJob(workspaceId, handlers) {
      const proc = processes.get(workspaceId);
      if (proc === undefined) {
        logger.warn({ workspaceId, jobId: handlers.jobId }, "setActiveJob: workspace not in pool");
        return;
      }
      if (proc.activeJob !== null) {
        logger.warn(
          {
            workspaceId,
            existingJobId: proc.activeJob.jobId,
            newJobId: handlers.jobId,
          },
          "setActiveJob: replacing existing active job (dispatcher queue invariant violated?)",
        );
      }
      clearIdleTimer(proc);
      proc.activeJob = handlers;
    },

    clearActiveJob(workspaceId) {
      const proc = processes.get(workspaceId);
      if (proc === undefined) return;
      proc.activeJob = null;
      // If `/admin pi-update` (or similar) flagged this pi for recycle,
      // evict NOW instead of arming the idle timer. The next message
      // for this workspace will respawn pi from scratch — picking up
      // the freshly-installed pi binary / extensions / skills — and
      // resume the session via JSONL so the conversation continues.
      if (proc.recycleAfterCurrent) {
        logger.info(
          { workspaceId },
          "pool: recycling workspace pi after current job (flag was set)",
        );
        // Fire-and-forget — we don't want to block the dispatcher's
        // post-job teardown path on graceful kill timing.
        void evictInternal(proc, "recycle_after_current");
        return;
      }
      armIdleTimer(proc);
    },

    async evict(workspaceId, reason) {
      const proc = processes.get(workspaceId);
      if (proc === undefined) return;
      await evictInternal(proc, reason);
    },

    async shutdownAll(shutdownOpts) {
      const timeoutMs = shutdownOpts?.timeoutMs ?? SHUTDOWN_GRACE_MS;
      const all = Array.from(processes.values());
      if (all.length === 0) return { evicted: 0 };
      logger.info({ count: all.length, timeoutMs }, "pool: shutdownAll begin");
      for (const proc of all) {
        clearIdleTimer(proc);
        try {
          proc.client.closeStdin();
        } catch {
          /* ignore */
        }
      }
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (processes.size === 0) return { evicted: all.length };
        await sleep(100);
      }
      // Force kill stragglers.
      for (const proc of processes.values()) {
        try {
          await platform.killProcessTree(proc.client.processHandle, "force");
        } catch (err) {
          logger.error(
            {
              err: err instanceof Error ? err.message : String(err),
              workspaceId: proc.workspaceId,
            },
            "shutdownAll force-kill failed",
          );
        }
        if (!proc.exited) {
          try {
            proc.client.forceSyntheticExit({
              code: 0,
              signal: null,
              durationMs: 0,
              killedByUs: true,
              reason: "cancelled",
            });
          } catch {
            /* ignore */
          }
        }
      }
      return { evicted: all.length };
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}
