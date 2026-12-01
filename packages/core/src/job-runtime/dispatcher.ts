// docs/07-job-runtime-spec.md §4.1, §4.5, §4.7, §4.8, §4.11.
//
// Dispatcher = queue + concurrency + spawn + event wiring + cancel escalation.
// Read job (§4.1.1) is intentionally minimal in M8 — the pi-less direct
// GitService path is provided when §09 reply renderer arrives.

import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "@pi-via-discord/config";
import type { CommitAuthorBuilder, GitService, WorktreeService } from "@pi-via-discord/git";
import type { JobLogger, Logger, MetricsRegistry } from "@pi-via-discord/observability";
import type { PlatformAdapter } from "@pi-via-discord/platform";
import type {
  Database,
  JobEventRepo,
  JobRepo,
  JobRow,
  ProjectRepo,
  WorkspaceRepo,
  WorkspaceRow,
} from "@pi-via-discord/storage";
import {
  createJobEventRepo,
  createJobRepo,
  createProjectRepo,
  createWorkspaceRepo,
} from "@pi-via-discord/storage";
import { ulid } from "ulid";
import type {
  DebounceBatch,
  IncomingMessage,
  NLClassification,
} from "../message-pipeline/index.js";
import { type ChildEnvBuilder, createChildEnvBuilder } from "./child-env.js";
import { JobAborted } from "./errors.js";
import {
  type ActiveJobHandlers,
  type WorkspacePiPool,
  createWorkspacePiPool,
} from "./pi-workspace-pool.js";
import type { ApprovalServicePort, ReplyRendererPort } from "./ports.js";
import { NoopApprovalService, NoopReplyRenderer } from "./ports.js";
import { type PiRpcClient, createPiRpcClient } from "./rpc-client.js";
import type {
  ChildExitInfo,
  JobCancelResult,
  JobEnqueueResult,
  JobHandle,
  JobShutdownResult,
  PiSpawnOptions,
  RpcEvent,
  RpcExtensionUiRequest,
  WatchdogTimeoutKind,
} from "./types.js";
import { type Watchdog, createWatchdog } from "./watchdog.js";

export type JobDispatcherRole = "owner" | "contributor" | "viewer";

export interface DispatchMutateJobOptions {
  readonly workspace: WorkspaceRow;
  readonly role: "owner" | "contributor";
  readonly batch: DebounceBatch;
  readonly riskRaised: boolean;
}

export interface DispatchReadJobOptions {
  readonly msg: IncomingMessage;
  readonly workspace: WorkspaceRow;
  readonly role: JobDispatcherRole;
  readonly classification: NLClassification;
  readonly content: string;
}

export interface CancelOptions {
  readonly workspaceId: string;
  readonly jobId?: string;
  readonly reason: string;
  readonly requestedBy: string;
}

export interface JobDispatcher {
  dispatchMutateJob(opts: DispatchMutateJobOptions): Promise<JobEnqueueResult>;
  dispatchReadJob(opts: DispatchReadJobOptions): Promise<JobEnqueueResult>;
  cancel(opts: CancelOptions): Promise<JobCancelResult>;
  getActiveJob(workspaceId: string): JobHandle | null;
  shutdown(opts?: { timeoutMs?: number }): Promise<JobShutdownResult>;
  /**
   * Synchronously dispatch an arbitrary pi RPC call to the workspace's
   * long-lived pi child. Used by slash commands that wrap pi's runtime
   * controls (`/pi model`, `/pi compact`, etc.) — those need to talk to
   * the SAME pi that's processing user messages, not spawn a fresh one.
   * Errors if no pi is currently alive for the workspace (operator must
   * `/task start` first).
   */
  callPiRpc(opts: {
    workspaceId: string;
    type: string;
    params?: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<unknown>;
  /**
   * Eagerly spawn (or reuse) the workspace's pi child without
   * enqueuing a job. Used after `/admin self-update` restarts so the
   * thread that triggered the update has a live pi waiting before its
   * next message — otherwise `/pi`-family slash commands fail until
   * the operator sends a regular message to lazy-spawn pi.
   * Returns `{ ok: true }` on successful spawn (or reuse of an
   * existing child); `{ ok: false, error }` on lookup / spawn failure.
   */
  prewarmWorkspace(opts: {
    workspaceId: string;
    requestedBy: string;
  }): Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * The underlying workspace pi pool. Exposed so owner-only admin
   * slash commands (`/admin pi-update`) can list live pi children,
   * mark some for recycle-after-current-job, and force-evict others.
   * Most callers should NOT touch this — use the higher-level
   * dispatcher methods instead.
   */
  readonly piPool: WorkspacePiPool;
}

export interface CreateJobDispatcherOptions {
  readonly db: Database;
  readonly config: Config;
  readonly platform: PlatformAdapter;
  readonly git: GitService;
  readonly worktree: WorktreeService;
  readonly commitAuthor: CommitAuthorBuilder;
  readonly logger: Logger;
  readonly metrics: MetricsRegistry;
  readonly approval?: ApprovalServicePort;
  readonly reply?: ReplyRendererPort;
  readonly policyExtensionPath: string;
  /**
   * DCR-004: HOME directory override for pi child processes. Should be a
   * parent-managed empty directory recreated/emptied at parent startup.
   */
  readonly piChildHome: string;
  /** Absolute path to the per-channel image uploads root. Passed
   * straight through to ChildEnvBuilder so pi children get
   * `PI_VIA_DISCORD_UPLOADS_ROOT`. Omit to skip the env var. */
  readonly uploadsRoot?: string;
  readonly sessionDirFor: (workspaceId: string) => string;
  readonly logPathFor: (workspaceId: string, jobId: string) => string;
  readonly createJobLogger?: (opts: {
    jobId: string;
    workspaceId: string;
    logPath: string;
  }) => JobLogger;
  /** Test seam: override the actual pi client factory. */
  readonly createRpcClient?: typeof createPiRpcClient;
  /**
   * Idle period before an unused workspace pi process is killed. Default
   * 30 min. Long-lived pi children keep session/project memory warm — this
   * trades RAM for snappier follow-up messages in the same thread.
   */
  readonly piIdleKillMs?: number;
  /**
   * Optional callback invoked right before each pi spawn (idempotent
   * across calls — both first-spawn and reuse). Bootstrap uses this to
   * lay down per-project cross-workspace symlinks (wiki vault,
   * graphify-out) so the worktree-cwd pi sees points at the right
   * shared dirs. Failures are logged but don't block the job.
   */
  readonly prepareSpawnEnv?: (info: {
    workspaceId: string;
    projectId: string;
    worktreePath: string;
  }) => Promise<void>;
}

interface ActiveJob {
  readonly jobId: string;
  readonly workspaceId: string;
  handle: JobHandle;
  rpcClient: PiRpcClient | null;
  readonly idleMs: number;
  readonly hardMs: number;
  readonly abortController: AbortController;
  startedAt: number;
  baselineCommit: string | null;
  terminationIntent:
    | "normal"
    | "cancelled"
    | "watchdog_timeout"
    | "protocol_error"
    | "shutdown"
    | null;
  readonly originalReq: {
    kind: "mutate";
    workspace: WorkspaceRow;
    role: "owner" | "contributor";
    batch: DebounceBatch;
    riskRaised: boolean;
  };
  exitDone: Promise<void>;
  exitResolve: () => void;
}

/**
 * Tagged-union result of "what stopped this job's pi prompt processing".
 * `agent_end` is the normal happy path (prompt complete, pi stays alive);
 * the other two are crash/protocol paths that bring the workspace's pi
 * down with them.
 */
type AgentEndOutcome =
  | { kind: "agent_end" }
  | { kind: "child_exit"; info: ChildExitInfo }
  | { kind: "rpc_error"; err: Error };

function makeBatchDedupeKey(batch: DebounceBatch): string {
  return `${batch.threadId}|${[...batch.messageIds].sort().join(",")}`;
}

function deriveRequestedBy(batch: DebounceBatch): string {
  // authorIds is parallel to messageIds — the first author is the user who
  // triggered the batch. Falling back to messageIds[0] was the historical
  // bug behind the "@알수없는-사용자" mention: Discord rendered <@messageId>
  // as "unknown user" because messageIds aren't user snowflakes.
  return batch.authorIds[0] ?? batch.messageIds[0] ?? "unknown";
}

function composePrompt(opts: {
  workspace: WorkspaceRow;
  riskRaised: boolean;
  batch: DebounceBatch;
}): string {
  if (!opts.riskRaised) return opts.batch.combinedContent;
  return [
    "Parser confidence is low; treat destructive operations with extra caution and confirm before executing.",
    "",
    opts.batch.combinedContent,
  ].join("\n");
}

function summarizeToolArgs(_toolName: string, input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return clipOneLine(input, 80);
  if (typeof input !== "object") return clipOneLine(String(input), 80);

  const rec = input as Record<string, unknown>;
  if (typeof rec.skill === "string") return rec.skill;
  if (typeof rec.path === "string") return clipPath(rec.path);
  if (typeof rec.file_path === "string") return clipPath(rec.file_path);
  if (typeof rec.url === "string") return clipOneLine(rec.url, 80);
  if (typeof rec.query === "string") return `query: ${clipOneLine(rec.query, 64)}`;
  if (typeof rec.topic === "string") return clipOneLine(rec.topic, 80);
  if (typeof rec.language === "string" && typeof rec.code === "string") {
    return `${rec.language}: ${clipOneLine(rec.code, 60)}`;
  }
  if (Array.isArray(rec.todos)) return `todos: ${rec.todos.length}`;
  if (Array.isArray(rec.commands)) return summarizeCommandLabels(rec.commands);

  const pairs = Object.entries(rec)
    .slice(0, 3)
    .map(([key, val]) => `${key}: ${summarizeValue(val)}`);
  return clipOneLine(pairs.join(", "), 80);
}

function summarizeCommandLabels(commands: unknown[]): string {
  const labels = commands
    .map((cmd) => (cmd && typeof cmd === "object" ? (cmd as Record<string, unknown>).label : null))
    .filter((label): label is string => typeof label === "string");
  if (labels.length === 0) return `commands: ${commands.length}`;
  return `commands: ${clipOneLine(labels.slice(0, 2).join(", "), 58)}${labels.length > 2 ? "…" : ""}`;
}

function summarizeValue(value: unknown): string {
  if (typeof value === "string") return clipOneLine(value, 32);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `${value.length} item(s)`;
  if (value && typeof value === "object") return "…";
  return "";
}

function clipPath(s: string): string {
  const normalized = s.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  return clipOneLine(parts.length > 2 ? parts.slice(-2).join("/") : normalized, 80);
}

function clipOneLine(s: string, max: number): string {
  const oneLine = s.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

function summarizeToolResult(ame: Record<string, unknown>): string {
  const out = ame.output ?? ame.result ?? "";
  if (typeof out === "string") return out.slice(0, 200);
  try {
    return JSON.stringify(out).slice(0, 200);
  } catch {
    return String(out).slice(0, 200);
  }
}

/**
 * Format a provider error message (the raw `errorMessage` field pi puts
 * on a failed assistant `message_end`) into a Discord-friendly block.
 *
 * Pi prefixes the JSON with a provider tag (`Codex error: {...}`,
 * `400 {...}`, etc.). Strip that, try to parse the rest as JSON,
 * extract the known fields (`error.type`, `error.message`, quota
 * metadata, rate-limit reset timestamps, request_id, …) and render
 * them as a structured block. Fall through to the raw text if any
 * step doesn't match the expected shape.
 */
function renderModelError(provider: string, model: string, raw: string): string {
  const trimmed = raw.trim();
  // Pull the leading prefix off and locate the JSON body.
  const jsonStart = trimmed.indexOf("{");
  const prefix = jsonStart > 0 ? trimmed.slice(0, jsonStart).trim() : null;
  const jsonPart = jsonStart >= 0 ? trimmed.slice(jsonStart) : null;
  let parsed: Record<string, unknown> | null = null;
  if (jsonPart !== null) {
    try {
      const v = JSON.parse(jsonPart);
      if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        parsed = v as Record<string, unknown>;
      }
    } catch {
      /* fall through to raw-text rendering */
    }
  }

  const head = `⚠️ Model error · ${provider} · ${model}`;
  if (parsed === null) {
    const tail = trimmed.length > 800 ? `${trimmed.slice(0, 800)}\n…(truncated)` : trimmed;
    return `${head}\n\`\`\`\n${tail}\n\`\`\``;
  }

  const lines: string[] = [head];
  const inner =
    parsed.error !== undefined && typeof parsed.error === "object" && parsed.error !== null
      ? (parsed.error as Record<string, unknown>)
      : parsed;

  const errType = typeof inner.type === "string" ? inner.type : null;
  const errMsg = typeof inner.message === "string" ? inner.message : null;
  const statusCode =
    typeof parsed.status_code === "number"
      ? parsed.status_code
      : typeof parsed.statusCode === "number"
        ? parsed.statusCode
        : prefix !== null && /^\d{3}$/.test(prefix)
          ? Number(prefix)
          : null;
  const requestId =
    typeof parsed.request_id === "string"
      ? parsed.request_id
      : typeof parsed.requestId === "string"
        ? parsed.requestId
        : null;

  const headerBits: string[] = [];
  if (statusCode !== null) headerBits.push(`HTTP ${statusCode}`);
  if (errType !== null) headerBits.push(`type=\`${errType}\``);
  if (headerBits.length > 0) lines.push(headerBits.join(" · "));
  if (errMsg !== null) lines.push(`> ${errMsg}`);

  // OpenAI Codex quota-specific fields
  const planType = typeof inner.plan_type === "string" ? inner.plan_type : null;
  const resetsAt =
    typeof inner.resets_at === "number"
      ? inner.resets_at
      : typeof inner.resetsAt === "number"
        ? inner.resetsAt
        : null;
  const resetsIn =
    typeof inner.resets_in_seconds === "number"
      ? inner.resets_in_seconds
      : typeof inner.resetsInSeconds === "number"
        ? inner.resetsInSeconds
        : null;
  const detailBits: string[] = [];
  if (planType !== null) detailBits.push(`plan: \`${planType}\``);
  const resetEpoch =
    resetsAt !== null && resetsAt > 0
      ? resetsAt
      : resetsIn !== null && resetsIn > 0
        ? Math.floor(Date.now() / 1000) + resetsIn
        : null;
  if (resetEpoch !== null) {
    // `:f` = "May 15, 2026 4:42 AM"  ·  `:R` = "in 3 hours"
    // Show both so the operator sees the absolute time AND a humanized
    // delta. Discord renders each timestamp in the viewer's locale.
    detailBits.push(`resets: <t:${resetEpoch}:f> (<t:${resetEpoch}:R>)`);
  }
  if (requestId !== null) detailBits.push(`req: \`${requestId}\``);
  if (detailBits.length > 0) lines.push(detailBits.join(" · "));

  // Headers: extract the genuinely useful Codex usage % lines (skip
  // window-minutes / reset-after-seconds which we cover above).
  const headers = parsed.headers as Record<string, unknown> | undefined;
  if (headers !== undefined && typeof headers === "object") {
    const usageBits: string[] = [];
    const primary = headers["X-Codex-Primary-Used-Percent"];
    const secondary = headers["X-Codex-Secondary-Used-Percent"];
    const activeLimit = headers["X-Codex-Active-Limit"];
    if (typeof primary === "string") usageBits.push(`primary ${primary}%`);
    if (typeof secondary === "string") usageBits.push(`secondary ${secondary}%`);
    if (typeof activeLimit === "string") usageBits.push(`tier \`${activeLimit}\``);
    if (usageBits.length > 0) lines.push(`usage: ${usageBits.join(" · ")}`);
  }

  return lines.join("\n");
}

export function createJobDispatcher(opts: CreateJobDispatcherOptions): JobDispatcher {
  const { db, config, platform, git, worktree: _worktree, commitAuthor, logger, metrics } = opts;
  const jobs: JobRepo = createJobRepo(db);
  const jobEvents: JobEventRepo = createJobEventRepo(db);
  const workspaces: WorkspaceRepo = createWorkspaceRepo(db);
  const projects: ProjectRepo = createProjectRepo(db);
  const approval = opts.approval ?? new NoopApprovalService();
  const reply: ReplyRendererPort = opts.reply ?? new NoopReplyRenderer();
  const watchdog: Watchdog = createWatchdog({ logger });
  const childEnv: ChildEnvBuilder = createChildEnvBuilder({
    platform,
    config,
    commitAuthor,
    piChildHome: opts.piChildHome,
    ...(opts.uploadsRoot !== undefined ? { uploadsRoot: opts.uploadsRoot } : {}),
  });
  const rpcClientFactory = opts.createRpcClient ?? createPiRpcClient;
  const piPool: WorkspacePiPool = createWorkspacePiPool({
    platform,
    logger,
    ...(opts.piIdleKillMs !== undefined ? { idleKillMs: opts.piIdleKillMs } : {}),
    createRpcClient: rpcClientFactory,
  });

  const active = new Map<string, ActiveJob>();
  const queues = new Map<string, ActiveJob[]>();
  const globalReady: ActiveJob[] = [];
  const recentDispatches = new Map<string, number>();
  const jobsWithTextDelta = new Set<string>();
  // Per-job active thinking phase. Pi emits thinking_start →
  // thinking_delta × N → thinking_end; we synthesize a tool-trace
  // entry so the operator sees "⏳ thinking" while it's running and
  // "✓ thinking (Xs)" when it ends. Cleared on child exit so a
  // crashed job doesn't leak a forever-thinking entry on the next
  // workspace reuse.
  const activeThinking = new Map<string, { id: string; startedAt: number }>();
  let globalRunning = 0;
  let shuttingDown = false;

  function appendEvent(jobId: string, kind: string, payload: Record<string, unknown>): void {
    try {
      jobEvents.insert({
        jobId,
        kind,
        payloadJson: JSON.stringify(payload),
      });
    } catch (err) {
      logger.warn({ err, jobId, kind }, "job_events insert failed");
    }
  }

  function pickNext(workspaceId: string): ActiveJob | null {
    const queue = queues.get(workspaceId);
    if (queue !== undefined && queue.length > 0) {
      const next = queue.shift();
      if (next === undefined) {
        queues.delete(workspaceId);
        return null;
      }
      if (queue.length === 0) queues.delete(workspaceId);
      return next;
    }
    const global = globalReady.shift();
    return global ?? null;
  }

  function enqueueWorkspace(job: ActiveJob): number {
    const queue = queues.get(job.workspaceId) ?? [];
    queue.push(job);
    queues.set(job.workspaceId, queue);
    return queue.length;
  }

  function queueLengthForWorkspace(workspaceId: string): number {
    return queues.get(workspaceId)?.length ?? 0;
  }

  async function tryStartOrQueue(job: ActiveJob): Promise<number> {
    if (active.has(job.workspaceId)) {
      return enqueueWorkspace(job);
    }
    if (globalRunning >= config.job.globalConcurrentMutate) {
      globalReady.push(job);
      return queueLengthForWorkspace(job.workspaceId);
    }
    void startActiveJob(job);
    return 0;
  }

  async function startActiveJob(job: ActiveJob): Promise<void> {
    active.set(job.workspaceId, job);
    globalRunning += 1;
    try {
      await runJob(job);
    } catch (err) {
      logger.error({ err, jobId: job.jobId, workspaceId: job.workspaceId }, "runJob exception");
      try {
        jobs.finishFailed(job.jobId, null, err instanceof Error ? err.message : String(err));
      } catch (innerErr) {
        logger.warn({ err: innerErr, jobId: job.jobId }, "finishFailed after exception failed");
      }
    } finally {
      active.delete(job.workspaceId);
      globalRunning = Math.max(0, globalRunning - 1);
      job.exitResolve();
      metrics.counter("job.finished_total", { kind: "mutate" }).inc();
      dispatchNextFromQueue(job.workspaceId);
    }
  }

  function dispatchNextFromQueue(workspaceId: string): void {
    const next = pickNext(workspaceId);
    if (next === null) return;
    void tryStartOrQueue(next).catch((err) => {
      logger.error({ err, jobId: next.jobId }, "dequeue tryStartOrQueue failed");
    });
  }

  async function runJob(job: ActiveJob): Promise<void> {
    logger.info({ jobId: job.jobId, workspaceId: job.workspaceId }, "runJob start");
    const jobRow = jobs.getById(job.jobId);
    if (jobRow === null) {
      throw new JobAborted(`job ${job.jobId} row missing`);
    }
    const workspace = job.originalReq.workspace;
    const project = projects.getById(workspace.projectId);
    if (project === null) {
      logger.error({ jobId: job.jobId, projectId: workspace.projectId }, "runJob: project_missing");
      jobs.finishFailed(job.jobId, null, "project_missing");
      return;
    }

    // 1) baseline (git HEAD at job start) and persist on jobs row.
    let baseline: string;
    try {
      baseline = await git.revParse({
        cwd: workspace.worktreePath,
        ref: "HEAD",
      });
    } catch (err) {
      appendEvent(job.jobId, "rpc_disconnected", {
        reason: "baseline_revparse_failed",
        error: err instanceof Error ? err.message : String(err),
      });
      jobs.finishFailed(
        job.jobId,
        null,
        `baseline_revparse_failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    job.baselineCommit = baseline;
    jobs.updateBaselineCommit(job.jobId, baseline);

    // 2) Resolve pi binary.
    let piBinary: Awaited<ReturnType<PlatformAdapter["resolvePiBinary"]>>;
    try {
      piBinary = await platform.resolvePiBinary({
        ...(config.pi.command ? { configured: config.pi.command } : {}),
        allowNpx: config.pi.allowNpxFallback ?? false,
        cacheKey: "global",
      });
      logger.info(
        { jobId: job.jobId, piCommand: piBinary.command, piVersion: piBinary.version },
        "pi binary resolved for job",
      );
    } catch (err) {
      logger.error(
        { jobId: job.jobId, err: err instanceof Error ? err.message : String(err) },
        "pi_resolve_failed in runJob",
      );
      jobs.finishFailed(
        job.jobId,
        null,
        `pi_resolve_failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    // 3) Build child env.
    const env = childEnv.build({
      workspaceId: workspace.id,
      jobId: job.jobId,
      requestedBy: jobRow.requestedBy,
      projectRepoPath: project.repoPath,
      worktreePath: workspace.worktreePath,
    });

    // 4) Acquire (or reuse) this workspace's long-lived pi child.
    //
    // The pool returns a client that's been spawned exactly once for the
    // workspace's lifetime — first job pays the spawn cost, follow-ups in
    // the same thread snap to the warm pi (with session memory, tool
    // caches, etc. intact). See pi-workspace-pool.ts for lifecycle.
    //
    // Session resume: pi persists every session as a JSONL on disk under
    // `sessionDir` (one file per session id). When we respawn — bot
    // restart, idle kill, or pi crash — passing the stored session id
    // restores the full conversation history from that JSONL, so memory
    // continuity survives across pi process lifetimes. First-ever spawn
    // for a workspace has no stored id; pi creates one and we capture it
    // via the `session_start` event handler.
    const spawnOpts: PiSpawnOptions = {
      piBinary,
      cwd: workspace.worktreePath,
      env,
      sessionId: workspace.piSessionId ?? null,
      sessionDir: opts.sessionDirFor(workspace.id),
      policyExtensionPath: opts.policyExtensionPath,
      tools: config.pi.tools,
      extraExtensions: config.pi.extraExtensions,
      extraSkills: config.pi.extraSkills,
      ...(config.pi.thinking ? { thinking: config.pi.thinking } : {}),
      ...(config.pi.provider ? { provider: config.pi.provider } : {}),
      ...(config.pi.model ? { model: config.pi.model } : {}),
    };
    // Workspace-level filesystem prep — bot may need to lay down
    // shared-resource symlinks before pi cwd's into the worktree.
    if (opts.prepareSpawnEnv !== undefined) {
      try {
        await opts.prepareSpawnEnv({
          workspaceId: workspace.id,
          projectId: workspace.projectId,
          worktreePath: workspace.worktreePath,
        });
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), jobId: job.jobId },
          "prepareSpawnEnv failed (continuing with spawn)",
        );
      }
    }

    let client: PiRpcClient;
    try {
      client = await piPool.acquire({
        workspaceId: workspace.id,
        spawnOptions: spawnOpts,
        readyTimeoutMs: config.pi.readyTimeoutMs,
      });
      logger.info(
        { jobId: job.jobId, workspaceId: workspace.id, pid: client.pid },
        "workspace pi acquired",
      );
      // Persist pi's session id. Pi does NOT emit a session id on the
      // event stream (the `session_start` event only has `reason`); the
      // canonical source is the `get_state` RPC. Capture it once per
      // acquire — on first spawn pi just created a new session and we
      // need to remember its id so the NEXT spawn (after idle kill / bot
      // restart) can pass `--session <id>` and resume from the disk JSONL.
      try {
        const state = (await client.call("get_state", {}, { timeoutMs: 3_000 })) as {
          sessionId?: string;
          sessionFile?: string;
        };
        if (typeof state.sessionId === "string" && state.sessionId !== workspace.piSessionId) {
          workspaces.updatePiSessionId(workspace.id, state.sessionId);
          logger.info(
            {
              workspaceId: workspace.id,
              jobId: job.jobId,
              sessionId: state.sessionId,
              sessionFile: state.sessionFile,
              previous: workspace.piSessionId,
            },
            "captured pi session id (resume key persisted)",
          );
          // Update in-memory workspace too — composePrompt etc. may use it.
          (workspace as { piSessionId?: string | null }).piSessionId = state.sessionId;
        }
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), jobId: job.jobId },
          "get_state failed — session id not captured; resume on next restart will be lost",
        );
      }
    } catch (err) {
      logger.error(
        { jobId: job.jobId, err: err instanceof Error ? err.message : String(err) },
        "spawn_failed",
      );
      appendEvent(job.jobId, "rpc_disconnected", {
        reason: "spawn_failed",
        error: err instanceof Error ? err.message : String(err),
      });
      jobs.finishFailed(
        job.jobId,
        null,
        `spawn_failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    job.rpcClient = client;
    job.startedAt = Date.now();
    jobs.transitionToRunning(job.jobId);
    jobs.updateChildProcess(
      job.jobId,
      client.pid,
      client.startTime.toString(),
      JSON.stringify({
        pid: client.processHandle.pid,
        startTime: client.processHandle.startTime.toString(),
      }),
    );
    job.handle = {
      jobId: job.jobId,
      workspaceId: workspace.id,
      status: "running",
      pid: client.pid,
      startedAt: new Date(job.startedAt).toISOString(),
      queuedAt: job.handle.queuedAt,
    };
    appendEvent(job.jobId, "rpc_ready", { ts: new Date().toISOString() });

    // 4.5) Initialize the reply renderer's per-job state. Without this the
    // renderer's appendTextDelta / appendTool* calls find no ReplyState and
    // silently drop pi's output (docs/09 §4.1).
    try {
      reply.begin({
        jobId: job.jobId,
        workspaceId: workspace.id,
        threadId: workspace.threadId,
        requestedBy: jobRow.requestedBy,
        requestedByMention: `<@${jobRow.requestedBy}>`,
        triggerMessageId: job.originalReq.batch.messageIds[0] ?? null,
        lane: "mutate",
      });
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), jobId: job.jobId },
        "reply.begin failed (text deltas will be dropped)",
      );
    }

    // 5) Register this job as the active recipient on the workspace's pi.
    //    The pool routes pi's events / ui_requests / exits to the handlers
    //    we provide. `agentEndPromise` resolves when the current prompt's
    //    `agent_end` arrives (normal completion) OR when pi exits
    //    unexpectedly mid-prompt.
    let agentEndResolve: (info: AgentEndOutcome) => void = () => {};
    const agentEndPromise = new Promise<AgentEndOutcome>((resolve) => {
      agentEndResolve = resolve;
    });
    const handlers = buildActiveJobHandlers({
      job,
      onAgentEnd: () => agentEndResolve({ kind: "agent_end" }),
      onChildExit: (info) => agentEndResolve({ kind: "child_exit", info }),
      onRpcError: (err) => agentEndResolve({ kind: "rpc_error", err }),
    });
    piPool.setActiveJob(workspace.id, handlers);

    // 6) Arm watchdog (per-job, disarmed on agent_end / exit).
    watchdog.arm({
      jobId: job.jobId,
      idleMs: job.idleMs,
      hardMs: job.hardMs,
      onIdleTimeout: () =>
        handleWatchdogTimeout(job, "idle").catch((err) =>
          logger.error({ err, jobId: job.jobId }, "watchdog idle handler failed"),
        ),
      onHardTimeout: () =>
        handleWatchdogTimeout(job, "hard").catch((err) =>
          logger.error({ err, jobId: job.jobId }, "watchdog hard handler failed"),
        ),
    });

    // 7) Send the prompt. Pi will stream events until `agent_end`.
    const prompt = composePrompt({
      workspace,
      riskRaised: job.originalReq.riskRaised,
      batch: job.originalReq.batch,
    });
    logger.info(
      { jobId: job.jobId, promptLen: prompt.length, promptPreview: prompt.slice(0, 120) },
      "sending prompt to pi",
    );
    try {
      await client.call(
        "prompt",
        { message: prompt, streamingBehavior: "followUp" },
        { timeoutMs: 0 },
      );
      logger.info({ jobId: job.jobId }, "prompt call returned (pi acknowledged)");
    } catch (err) {
      logger.error({ err, jobId: job.jobId }, "prompt call failed");
      watchdog.disarm(job.jobId);
      piPool.clearActiveJob(workspace.id);
      jobs.finishFailed(
        job.jobId,
        null,
        `prompt_failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      // prompt failure on a long-lived pi usually means the pipe is broken
      // — evict so the next job spawns a fresh one rather than retrying on
      // a dead client.
      await piPool.evict(workspace.id, "prompt_send_failed");
      return;
    }

    // 8) Wait for prompt completion.
    const outcome = await agentEndPromise;
    watchdog.disarm(job.jobId);

    if (outcome.kind === "agent_end") {
      // Normal happy path — pi finished the prompt and is ready for more.
      // Release the job slot (idle timer arms inside the pool) and
      // finalize this job's reply. Pi STAYS ALIVE for the next message.
      piPool.clearActiveJob(workspace.id);
      finalizeJobSuccess(job);
    } else if (outcome.kind === "child_exit") {
      // Pi died unexpectedly. The pool already removed itself from its
      // internal map; we just record the failure and release our slot.
      logger.warn(
        {
          jobId: job.jobId,
          exitCode: outcome.info.code,
          reason: outcome.info.reason,
        },
        "pi child exited mid-prompt",
      );
      handleChildExit(job, outcome.info);
    } else {
      // A broken RPC stream cannot be reused. Stop the process tree before
      // releasing this workspace's job slot.
      logger.error({ jobId: job.jobId, err: outcome.err.message }, "pi rpc_error mid-prompt");
      job.terminationIntent = "protocol_error";
      appendEvent(job.jobId, "cancel_requested", {
        requestedBy: "system",
        reason: "rpc_protocol_error",
      });
      if (job.rpcClient !== null) {
        await platform.killProcessTree(job.rpcClient.processHandle, "force");
        job.rpcClient.forceSyntheticExit({
          code: -1,
          signal: null,
          durationMs: Date.now() - job.startedAt,
          killedByUs: true,
          reason: "rpc_error",
        });
      }
      handleChildExit(job, {
        code: -1,
        signal: null,
        durationMs: Date.now() - job.startedAt,
        killedByUs: true,
        reason: "rpc_error",
      });
    }
  }

  /**
   * Build the per-job handler bundle the pool routes events to. This is
   * the long-lived-pi replacement for the old `wireEventHandlers(client,
   * job)` closure pattern — each job gets its own set of handlers, the
   * pool installs/uninstalls them on setActiveJob/clearActiveJob.
   */
  function buildActiveJobHandlers(args: {
    job: ActiveJob;
    onAgentEnd: () => void;
    onChildExit: (info: ChildExitInfo) => void;
    onRpcError: (err: Error) => void;
  }): ActiveJobHandlers {
    const { job, onAgentEnd, onChildExit, onRpcError } = args;
    return {
      jobId: job.jobId,
      onEvent: (event: RpcEvent) => {
        // High-frequency events (message_update fires per text_delta — can
        // be hundreds per response) go to debug. Only the structural
        // lifecycle events below escalate to info via their case branches.
        if (event.type === "message_update") {
          logger.debug({ jobId: job.jobId, eventType: event.type }, "pi event received");
        } else {
          logger.info({ jobId: job.jobId, eventType: event.type }, "pi event received");
        }
        watchdog.notifyActivity(job.jobId);
        const eventRecord = event as Record<string, unknown>;
        switch (event.type) {
          case "agent_start":
            appendEvent(job.jobId, "started", { sessionId: eventRecord.sessionId ?? null });
            if (reply.forwardEvent !== undefined) reply.forwardEvent(job.jobId, event);
            break;
          case "agent_end":
            appendEvent(job.jobId, "finished", { source: "agent_end" });
            if (reply.forwardEvent !== undefined) reply.forwardEvent(job.jobId, event);
            // Long-lived model: agent_end is "this prompt is done", NOT
            // "kill pi". Resolve the runJob await so the dispatcher can
            // release the slot and let the next queued job run.
            onAgentEnd();
            break;
          case "auto_retry_start":
            appendEvent(job.jobId, "auto_retry_start", {
              reason: eventRecord.reason ?? "unknown",
              attempt: eventRecord.attempt ?? 0,
            });
            if (reply.forwardEvent !== undefined) reply.forwardEvent(job.jobId, event);
            break;
          case "auto_retry_end":
            appendEvent(job.jobId, "auto_retry_end", {
              ok: eventRecord.ok ?? true,
              attempt: eventRecord.attempt ?? 0,
            });
            if (reply.forwardEvent !== undefined) reply.forwardEvent(job.jobId, event);
            break;
          case "message_update":
            handleMessageUpdate(job, event);
            break;
          case "tool_execution_start": {
            const toolCallId =
              typeof eventRecord.toolCallId === "string" ? eventRecord.toolCallId : ulid();
            const toolName =
              typeof eventRecord.toolName === "string" ? eventRecord.toolName : "unknown";
            const argsSummary = summarizeToolArgs(toolName, eventRecord.args);
            appendEvent(job.jobId, "tool_started", { toolCallId, toolName, argsSummary });
            reply.appendToolStart(job.jobId, { toolCallId, toolName, argsSummary });
            break;
          }
          case "tool_execution_update": {
            const toolCallId =
              typeof eventRecord.toolCallId === "string" ? eventRecord.toolCallId : ulid();
            const toolName =
              typeof eventRecord.toolName === "string" ? eventRecord.toolName : "unknown";
            const argsSummary = summarizeToolArgs(toolName, eventRecord.args);
            appendEvent(job.jobId, "tool_updated", { toolCallId, toolName });
            // Keep the Discord in-progress bubble alive while long-running
            // tools stream partial output. `appendToolStart` is idempotent
            // for an existing tool id, so this edits the same trace line
            // instead of creating duplicate rows.
            reply.appendToolStart(job.jobId, { toolCallId, toolName, argsSummary });
            break;
          }
          case "tool_execution_end": {
            const toolCallId =
              typeof eventRecord.toolCallId === "string" ? eventRecord.toolCallId : ulid();
            const toolName =
              typeof eventRecord.toolName === "string" ? eventRecord.toolName : "unknown";
            const ok = eventRecord.isError !== true;
            appendEvent(job.jobId, "tool_finished", { toolCallId, toolName, ok });
            reply.appendToolFinish(job.jobId, {
              toolCallId,
              toolName,
              durationMs: 0,
              ok,
              resultPreview: summarizeToolResult({ result: eventRecord.result }),
            });
            break;
          }
          case "session_start":
          case "session_switch":
            // Pi emits these but the payload only contains `reason`,
            // not the session id (verified against pi 0.74.0 source).
            // We capture the id via `get_state` RPC at acquire time
            // instead — see the call right after pool.acquire.
            break;
          // Pi 0.74+ lifecycle bracket events. Pure markers — no
          // content delta carried — but we want to log them at info
          // so they're visible to the operator. The actual assistant
          // text rides on `message_end` (or message_update.text_delta
          // when streaming is enabled in the older modes).
          case "turn_start":
          case "turn_end":
          case "message_start":
            break;
          case "message_end": {
            // Pi 0.74+ delivers the assistant's full message (text +
            // tool calls + tool results) as a single `message_end`
            // event after the model finishes generating. Shape mirrors
            // the session JSONL records:
            //   { type: "message_end",
            //     message: { role: "assistant",
            //                content: [{type:"text", text:"..."}, ...] } }
            // We extract text parts and feed them through
            // `appendTextDelta` so the renderer's normal flow (coalesce
            // → flush → discord edit) picks them up. Tool-call parts
            // arrive separately via `tool_execution_*` top-level events
            // and are intentionally NOT re-extracted here.
            const msg = eventRecord.message as Record<string, unknown> | undefined;
            // Safety net — close any active thinking entry in case the
            // turn ended without text_delta / tool_call closing it.
            endThinkingIfActive(job);
            appendFinalMessageTextIfMissing(job, msg);

            // Per-turn token + cost accounting. Pi attaches a `usage`
            // object on every assistant message_end; we fold it into
            // the job's running totals and the reply renderer prints
            // one summary line at finalize time.
            if (msg !== undefined && typeof msg.role === "string" && msg.role === "assistant") {
              const provider = typeof msg.provider === "string" ? msg.provider : "?";
              const model = typeof msg.model === "string" ? msg.model : "?";
              reply.noteUsage?.(job.jobId, { provider, model, usage: msg.usage });
            }

            // Surface provider-side model errors (quota, auth, validation,
            // content filter, …) directly to Discord. Pi delivers these
            // as `errorMessage` on an otherwise-empty assistant
            // message_end and emits agent_end normally — so without this
            // the operator would just see "✅ Done" with no body and
            // no idea why pi went silent. Show as an inline warning so
            // it's obvious something went wrong even if the renderer
            // treats it as the assistant's "text".
            if (
              msg !== undefined &&
              typeof msg.role === "string" &&
              msg.role === "assistant" &&
              Array.isArray(msg.content) &&
              msg.content.length === 0 &&
              typeof msg.errorMessage === "string" &&
              msg.errorMessage.length > 0
            ) {
              const provider = typeof msg.provider === "string" ? msg.provider : "?";
              const model = typeof msg.model === "string" ? msg.model : "?";
              const rendered = renderModelError(provider, model, msg.errorMessage);
              reply.appendTextDelta(job.jobId, rendered);
            }
            break;
          }
          default:
            logger.warn(
              { eventType: event.type, jobId: job.jobId, payloadKeys: Object.keys(eventRecord) },
              "unhandled rpc event (escalated to warn to surface future pi event renames)",
            );
        }
      },
      onUiRequest: (req: RpcExtensionUiRequest) => {
        watchdog.notifyActivity(job.jobId);
        appendEvent(job.jobId, "extension_ui_request", { id: req.id, method: req.method });
        const jobRow = jobs.getById(job.jobId);
        const requestedBy = jobRow?.requestedBy ?? "unknown";
        const client = job.rpcClient;
        if (client === null) {
          logger.warn({ jobId: job.jobId }, "ui_request but rpcClient is null");
          return;
        }
        void approval
          .handleExtensionUiRequest({
            jobId: job.jobId,
            workspaceId: job.workspaceId,
            request: req,
            requestedBy,
          })
          .then((response) => client.sendUiResponse(response))
          .catch((err) => {
            logger.error({ err, jobId: job.jobId, uiReqId: req.id }, "approval handler failed");
            try {
              client.sendUiResponse({
                type: "extension_ui_response",
                id: req.id,
                cancelled: true,
                error: { message: err instanceof Error ? err.message : String(err) },
              });
            } catch (sendErr) {
              logger.warn(
                { err: sendErr instanceof Error ? sendErr.message : String(sendErr) },
                "auto-cancel ui_request send failed",
              );
            }
          });
      },
      onStderr: (chunk: string) => {
        logger.warn(
          { kind: "child_stderr", jobId: job.jobId, preview: chunk.slice(0, 500) },
          "pi stderr",
        );
      },
      onRpcError: (err: Error) => {
        // DCR-002: any rpc_error is fatal. Mark the job, the pool tears
        // down the child shortly. The runJob await resolves via onRpcError.
        appendEvent(job.jobId, "parser_failed", { where: "rpc_stream", detail: err.message });
        job.terminationIntent = "protocol_error";
        onRpcError(err);
      },
      onChildExit: (info: ChildExitInfo) => {
        // Pi died unexpectedly. runJob's await resolves to "child_exit".
        onChildExit(info);
      },
    };
  }

  /**
   * Finalize a job that completed normally via `agent_end`. Pi stays
   * alive — only THIS job's state is wound down. Mirrors the
   * `success`-status arm of `handleChildExit` but doesn't touch the rpc
   * client (other jobs may reuse it).
   */
  function finalizeJobSuccess(job: ActiveJob): void {
    jobsWithTextDelta.delete(job.jobId);
    const finishedAt = new Date().toISOString();
    try {
      jobs.finishSuccess(job.jobId, 0);
    } catch (err) {
      logger.warn({ err, jobId: job.jobId }, "finishSuccess after agent_end failed");
    }
    workspaces.updateLastJobFinishedAt(job.workspaceId, finishedAt);
    appendEvent(job.jobId, "finished", {
      exitCode: 0,
      durationMs: Date.now() - job.startedAt,
      status: "success",
      reason: "agent_end",
    });
    void reply.finalize(job.jobId, { status: "success", exitCode: 0 });
  }

  function appendFinalMessageTextIfMissing(job: ActiveJob, candidate: unknown): void {
    if (jobsWithTextDelta.has(job.jobId)) return;
    // Per-turn pi 0.74+ emits message_start/end TWICE: once for the user
    // message it just received, once for the assistant reply. Without
    // this role gate we'd echo the user's own prompt back into the bot's
    // visible reply, producing "user said X / bot says X" duplication.
    // Same risk for system/tool messages if pi ever surfaces those.
    if (!isAssistantMessage(candidate)) return;
    const text = extractMessageText(candidate);
    if (text.length === 0) return;
    jobsWithTextDelta.add(job.jobId);
    reply.appendTextDelta(job.jobId, text);
  }

  function isAssistantMessage(candidate: unknown): boolean {
    if (candidate === null || typeof candidate !== "object") return false;
    const rec = candidate as Record<string, unknown>;
    // Most shapes carry role at the top level. Some legacy shapes nest
    // a `message` object — accept either, but explicitly require the
    // value to be the string "assistant". Missing-role is treated as
    // unsafe and skipped: we'd rather show a too-short reply than echo
    // the user's prompt back to themselves.
    if (typeof rec.role === "string") return rec.role === "assistant";
    if (typeof rec.message === "object" && rec.message !== null) {
      const nested = rec.message as Record<string, unknown>;
      if (typeof nested.role === "string") return nested.role === "assistant";
    }
    return false;
  }

  function extractMessageText(candidate: unknown): string {
    if (typeof candidate === "string") return candidate;
    if (candidate === null || typeof candidate !== "object") return "";
    const rec = candidate as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (typeof rec.content === "string") return rec.content;
    if (Array.isArray(rec.content)) {
      return rec.content
        .map((part) => {
          if (typeof part === "string") return part;
          if (part && typeof part === "object") {
            const partRec = part as Record<string, unknown>;
            if (typeof partRec.text === "string") return partRec.text;
            if (typeof partRec.content === "string") return partRec.content;
          }
          return "";
        })
        .filter((part) => part.length > 0)
        .join("\n");
    }
    if (typeof rec.message === "string") return rec.message;
    return "";
  }

  /**
   * Check a tool_result event for an image file path on
   * `details.savedPath` and, if present + readable, forward it as a
   * Discord attachment via the reply renderer's optional
   * `appendAttachment` hook. Used by codex_edit_image (and future
   * image-producing tools) to send results back to Discord without
   * the model having to mention the path in text.
   *
   * Image is detected by extension match (.png / .jpg / .jpeg /
   * .webp / .gif) — anything else falls through silently, since
   * tools may produce other artifacts (logs, JSON, etc.) that
   * shouldn't be auto-attached.
   */
  function maybeAttachToolResultImage(job: ActiveJob, ameRec: Record<string, unknown>): void {
    if (reply.appendAttachment === undefined) return;
    const details = ameRec.details;
    if (details === null || typeof details !== "object") return;
    const savedPath = (details as Record<string, unknown>).savedPath;
    if (typeof savedPath !== "string" || savedPath.length === 0) return;
    const lower = savedPath.toLowerCase();
    const isImage =
      lower.endsWith(".png") ||
      lower.endsWith(".jpg") ||
      lower.endsWith(".jpeg") ||
      lower.endsWith(".webp") ||
      lower.endsWith(".gif");
    if (!isImage) return;
    const fs = require("node:fs") as typeof import("node:fs");
    const nodePath = require("node:path") as typeof import("node:path");
    try {
      const stat = fs.statSync(savedPath);
      if (!stat.isFile()) return;
    } catch {
      // file gone / unreadable — nothing to attach
      return;
    }
    try {
      reply.appendAttachment(job.jobId, {
        name: nodePath.basename(savedPath),
        path: savedPath,
      });
      logger.info({ jobId: job.jobId, savedPath }, "tool_result: auto-attached image to reply");
    } catch (err) {
      logger.warn(
        {
          err: err instanceof Error ? err.message : String(err),
          jobId: job.jobId,
          savedPath,
        },
        "tool_result: appendAttachment threw",
      );
    }
  }

  /**
   * Open a synthetic "thinking" tool-trace entry if one isn't already
   * active for this job. Idempotent — repeated thinking_delta events
   * within the same phase reuse the existing entry.
   */
  function startThinkingIfNew(job: ActiveJob): void {
    if (activeThinking.has(job.jobId)) return;
    const id = `thinking-${job.jobId}-${Date.now()}`;
    activeThinking.set(job.jobId, { id, startedAt: Date.now() });
    reply.appendToolStart(job.jobId, {
      toolCallId: id,
      toolName: "thinking",
      argsSummary: "",
    });
  }

  /**
   * Close the active "thinking" tool-trace entry for this job, if any.
   * Called from `thinking_end` AND from every non-thinking event in
   * handleMessageUpdate — pi doesn't reliably emit thinking_end for
   * some providers (codex/gpt-5.5 streams thinking_delta then jumps
   * straight to text_delta), so we close on any phase transition.
   */
  function endThinkingIfActive(job: ActiveJob): void {
    const active = activeThinking.get(job.jobId);
    if (active === undefined) return;
    activeThinking.delete(job.jobId);
    reply.appendToolFinish(job.jobId, {
      toolCallId: active.id,
      toolName: "thinking",
      durationMs: Date.now() - active.startedAt,
      ok: true,
      resultPreview: "",
    });
  }

  function handleMessageUpdate(job: ActiveJob, event: RpcEvent): void {
    const eventRec = event as Record<string, unknown>;
    const ame = eventRec.assistantMessageEvent;
    if (ame === null || typeof ame !== "object") {
      // Malformed update is genuinely interesting — keep this at info.
      logger.info(
        { jobId: job.jobId, hasAme: ame !== null, ameType: typeof ame },
        "message_update with no assistantMessageEvent — skipping",
      );
      return;
    }
    const ameRec = ame as Record<string, unknown>;
    // Demoted to debug: pi streams text in chunks, so this line fires
    // hundreds of times per response. The switch arms below escalate
    // genuinely interesting ame types (tool_call/result, thinking
    // transitions, unhandled) to higher levels as needed.
    logger.debug(
      {
        jobId: job.jobId,
        ameType: ameRec.type,
        previewKeys: Object.keys(ameRec).slice(0, 10),
      },
      "message_update: assistantMessageEvent",
    );
    switch (ameRec.type) {
      // pi streams text in three phases: text_start (empty marker),
      // text_delta (chunks), text_end (final commit with the joined string
      // under `text`). The renderer is delta-driven so start/end are no-ops
      // here, but we keep them out of the default warn arm.
      case "text_start":
        endThinkingIfActive(job);
        break;
      case "text_end":
        endThinkingIfActive(job);
        appendFinalMessageTextIfMissing(job, ameRec.text ?? ameRec.message);
        break;
      case "text_delta": {
        endThinkingIfActive(job);
        const delta = typeof ameRec.delta === "string" ? ameRec.delta : "";
        if (delta.length > 0) jobsWithTextDelta.add(job.jobId);
        reply.appendTextDelta(job.jobId, delta);
        break;
      }
      // pi's streaming tool-call construction phase (toolcall_start /
      // toolcall_delta / toolcall_end) precedes the spec's `tool_call`
      // execution event. We only react to the execution events below; the
      // construction phase is informational only.
      case "toolcall_start":
      case "toolcall_delta":
      case "toolcall_end":
        endThinkingIfActive(job);
        break;
      case "thinking_start":
        startThinkingIfNew(job);
        break;
      case "thinking_end":
        endThinkingIfActive(job);
        break;
      case "tool_call": {
        endThinkingIfActive(job);
        const toolCallId = typeof ameRec.toolCallId === "string" ? ameRec.toolCallId : ulid();
        const toolName = typeof ameRec.toolName === "string" ? ameRec.toolName : "unknown";
        const argsSummary = summarizeToolArgs(toolName, ameRec.input);
        appendEvent(job.jobId, "tool_started", {
          toolCallId,
          toolName,
          argsSummary,
        });
        reply.appendToolStart(job.jobId, {
          toolCallId,
          toolName,
          argsSummary,
        });
        break;
      }
      case "tool_result": {
        endThinkingIfActive(job);
        const toolCallId = typeof ameRec.toolCallId === "string" ? ameRec.toolCallId : "";
        const toolName = typeof ameRec.toolName === "string" ? ameRec.toolName : "unknown";
        const durationMs = typeof ameRec.durationMs === "number" ? ameRec.durationMs : 0;
        const ok = ameRec.success !== false;
        appendEvent(job.jobId, "tool_finished", {
          toolCallId,
          toolName,
          durationMs,
          ok,
        });
        reply.appendToolFinish(job.jobId, {
          toolCallId,
          toolName,
          durationMs,
          ok,
          resultPreview: summarizeToolResult(ameRec),
        });
        // Auto-attach: when a tool's details.savedPath points at an
        // image file (codex_edit_image, future generators…), forward
        // the file into the renderer's outgoing-attachment slot so
        // the operator sees the actual picture in Discord, not just
        // a path in text. Best-effort: silent if details missing or
        // path doesn't exist.
        if (ok) {
          maybeAttachToolResultImage(job, ameRec);
        }
        break;
      }
      // Codex/gpt-5.5 streams reasoning tokens without firing
      // `thinking_start` first — the first thing pi forwards is just
      // `thinking_delta` after `thinking_delta`. Treat any thinking
      // event as a signal to start the tool-trace entry if we haven't
      // already; the delta payload itself stays gated by
      // config.reply.showThinking via appendThinking.
      case "thinking":
      case "thinking_delta":
        startThinkingIfNew(job);
        reply.appendThinking(job.jobId, typeof ameRec.delta === "string" ? ameRec.delta : "");
        break;
      default:
        logger.warn(
          {
            ameType: ameRec.type,
            jobId: job.jobId,
            previewKeys: Object.keys(ameRec).slice(0, 10),
          },
          "unhandled assistantMessageEvent type (text not forwarded to reply renderer)",
        );
    }
  }

  function handleChildExit(job: ActiveJob, exitInfo: ChildExitInfo): void {
    jobsWithTextDelta.delete(job.jobId);
    activeThinking.delete(job.jobId);
    watchdog.disarm(job.jobId);

    const finalStatus = deriveFinalStatus(job, exitInfo);
    const finishedAt = new Date().toISOString();

    try {
      if (finalStatus === "success" && exitInfo.code !== null) {
        jobs.finishSuccess(job.jobId, exitInfo.code);
      } else if (finalStatus === "cancelled") {
        jobs.finishCancelled(job.jobId, exitInfo.reason);
      } else if (finalStatus === "timed_out") {
        jobs.finishTimedOut(job.jobId);
      } else {
        jobs.finishFailed(job.jobId, exitInfo.code, exitInfo.reason ?? "child_exit");
      }
    } catch (err) {
      logger.warn({ err, jobId: job.jobId, finalStatus }, "jobs finalize failed");
    }

    workspaces.updateLastJobFinishedAt(job.workspaceId, finishedAt);

    appendEvent(job.jobId, "finished", {
      exitCode: exitInfo.code,
      durationMs: exitInfo.durationMs,
      status: finalStatus,
      reason: exitInfo.reason,
    });

    reply.finalize(job.jobId, {
      status: finalStatus,
      exitCode: exitInfo.code,
    });

    if (job.rpcClient !== null) {
      job.rpcClient.dispose();
    }
  }

  function deriveFinalStatus(job: ActiveJob, exitInfo: ChildExitInfo): JobRow["status"] {
    if (job.terminationIntent === "watchdog_timeout" || exitInfo.reason === "watchdog_timeout") {
      return "timed_out";
    }
    // DCR-002: protocol_error → "failed" regardless of how the child actually
    // exited (kill signal exit code can be non-zero or 0 depending on OS).
    if (job.terminationIntent === "protocol_error") {
      return "failed";
    }
    if (job.terminationIntent === "cancelled" || exitInfo.reason === "cancelled") {
      return "cancelled";
    }
    if (exitInfo.code === 0) return "success";
    return "failed";
  }

  async function handleWatchdogTimeout(job: ActiveJob, kind: WatchdogTimeoutKind): Promise<void> {
    logger.warn({ jobId: job.jobId, kind, workspaceId: job.workspaceId }, "watchdog timeout");
    appendEvent(job.jobId, "killed", {
      signal: "SIGKILL",
      reason: `watchdog_${kind}`,
    });
    job.terminationIntent = "watchdog_timeout";
    await cancel({
      workspaceId: job.workspaceId,
      jobId: job.jobId,
      reason: `watchdog_${kind}_timeout`,
      requestedBy: "system",
    });
  }

  async function cancel(reqOpts: CancelOptions): Promise<JobCancelResult> {
    const activeJob = active.get(reqOpts.workspaceId);

    if (activeJob === undefined) {
      const queue = queues.get(reqOpts.workspaceId);
      if (queue !== undefined && reqOpts.jobId !== undefined) {
        const idx = queue.findIndex((q) => q.jobId === reqOpts.jobId);
        if (idx >= 0) {
          const removed = queue.splice(idx, 1)[0];
          if (removed !== undefined) {
            try {
              jobs.finishCancelled(removed.jobId, reqOpts.reason);
            } catch (err) {
              logger.warn({ err, jobId: removed.jobId }, "finishCancelled on queued job failed");
            }
            appendEvent(removed.jobId, "cancel_requested", {
              requestedBy: reqOpts.requestedBy,
              reason: reqOpts.reason,
            });
            return { cancelled: true, reason: "removed_from_queue" };
          }
        }
      }
      return { cancelled: false, reason: "no_active_job" };
    }

    if (reqOpts.jobId !== undefined && activeJob.jobId !== reqOpts.jobId) {
      return { cancelled: false, reason: "different_job_id" };
    }

    appendEvent(activeJob.jobId, "cancel_requested", {
      requestedBy: reqOpts.requestedBy,
      reason: reqOpts.reason,
    });
    activeJob.handle = { ...activeJob.handle, status: "cancelling" };
    if (activeJob.terminationIntent === null) {
      activeJob.terminationIntent = reqOpts.reason.startsWith("watchdog_")
        ? "watchdog_timeout"
        : "cancelled";
    }

    // Long-lived pi cancel semantics:
    //   - User-cancel / watchdog / protocol-error: we want to ABORT the
    //     current prompt cleanly. If pi acknowledges abort, pi can either
    //     send agent_end (the runJob await resolves naturally) or keep
    //     processing until pi exits. We try a short abort RPC and then
    //     evict the workspace's pi entirely — there's no clean way to
    //     "skip just this prompt" in pi's RPC, and continuing to talk to
    //     a half-cancelled session is asking for inconsistency.
    //   - Shutdown: skip abort, just evict (graceful → force inside pool).
    if (activeJob.rpcClient !== null) {
      const skipAbort = activeJob.terminationIntent === "shutdown";
      if (!skipAbort && !activeJob.rpcClient.isWriterClosed()) {
        try {
          await activeJob.rpcClient.call("abort", {}, { timeoutMs: 1_500 });
        } catch (err) {
          logger.warn({ err, jobId: activeJob.jobId }, "rpc abort failed");
        }
      }
    }
    // Evict from the pool — this closes stdin, waits up to 5s, then
    // force-kills. The pool's 'exit' listener calls our onChildExit
    // handler which resolves the runJob await with kind:"child_exit".
    await piPool.evict(reqOpts.workspaceId, `cancel: ${reqOpts.reason}`);
    // After evict the pool guarantees pi is dead. The runJob loop may
    // still be unwinding — wait briefly for `active` to clear, otherwise
    // just unblock so shutdown doesn't loop polling.
    const graceMs = activeJob.terminationIntent === "shutdown" ? 0 : 1_000;
    const graceStart = Date.now();
    while (Date.now() - graceStart < graceMs) {
      if (!active.has(reqOpts.workspaceId)) {
        return { cancelled: true, reason: "graceful" };
      }
      await sleep(100);
    }
    if (!active.has(reqOpts.workspaceId)) {
      return { cancelled: true, reason: "graceful" };
    }
    // Belt-and-suspenders: pool evict succeeded but runJob's promise
    // didn't unblock (would only happen on a logic bug, but we don't
    // want to hang the caller). Detach from active and resolve.
    active.delete(reqOpts.workspaceId);
    try {
      activeJob.exitResolve();
    } catch {
      /* exitResolve is a synchronous resolver — should never throw */
    }
    return { cancelled: true, reason: "forceful" };
  }

  async function dispatchMutateJob(req: DispatchMutateJobOptions): Promise<JobEnqueueResult> {
    logger.info(
      {
        workspaceId: req.workspace.id,
        role: req.role,
        batchSize: req.batch.messageIds.length,
      },
      "dispatchMutateJob entry",
    );
    if (shuttingDown) {
      logger.warn({ workspaceId: req.workspace.id }, "dispatchMutateJob: shutting down");
      return { ok: false, reason: "global_cap_reached" };
    }
    if (req.workspace.status === "quarantined") {
      logger.warn({ workspaceId: req.workspace.id }, "dispatchMutateJob: workspace quarantined");
      return { ok: false, reason: "workspace_quarantined" };
    }
    if (req.workspace.status !== "active") {
      logger.warn(
        { workspaceId: req.workspace.id, status: req.workspace.status },
        "dispatchMutateJob: workspace not active",
      );
      return { ok: false, reason: "workspace_not_active" };
    }

    const dedupeKey = makeBatchDedupeKey(req.batch);
    const now = Date.now();
    const cutoff = now - 10_000;
    for (const [k, ts] of recentDispatches) {
      if (ts < cutoff) recentDispatches.delete(k);
    }
    if (recentDispatches.has(dedupeKey)) {
      return { ok: false, reason: "duplicate_request" };
    }
    recentDispatches.set(dedupeKey, now);

    if (
      globalRunning >= config.job.globalConcurrentMutate &&
      queueLengthForWorkspace(req.workspace.id) >= config.job.maxQueuedPerWorkspace
    ) {
      return { ok: false, reason: "queue_full" };
    }

    const jobId = ulid();
    const queuedAt = new Date().toISOString();
    const requestedBy = deriveRequestedBy(req.batch);
    const logPath = opts.logPathFor(req.workspace.id, jobId);
    try {
      jobs.insert({
        id: jobId,
        workspaceId: req.workspace.id,
        discordMessageId: req.batch.messageIds[0] ?? null,
        requestedBy,
        command: "instruction",
        promptSummary: req.batch.combinedContent.slice(0, 200),
        logPath,
      });
    } catch (err) {
      logger.error({ err, jobId }, "jobs.insert failed");
      return { ok: false, reason: "queue_full" };
    }
    appendEvent(jobId, "queued", { queuedAt });

    const job: ActiveJob = {
      jobId,
      workspaceId: req.workspace.id,
      handle: {
        jobId,
        workspaceId: req.workspace.id,
        status: "queued",
        pid: null,
        startedAt: null,
        queuedAt,
      },
      rpcClient: null,
      idleMs: config.runtime.watchdog.idleMs,
      hardMs: config.runtime.watchdog.hardMs,
      abortController: new AbortController(),
      startedAt: 0,
      baselineCommit: null,
      terminationIntent: null,
      originalReq: {
        kind: "mutate",
        workspace: req.workspace,
        role: req.role,
        batch: req.batch,
        riskRaised: req.riskRaised,
      },
      exitDone: Promise.resolve(),
      exitResolve: () => {},
    };
    job.exitDone = new Promise<void>((resolve) => {
      job.exitResolve = resolve;
    });

    const queuePosition = await tryStartOrQueue(job);
    metrics.counter("job.queued_total", { kind: "mutate" }).inc();
    return { ok: true, jobId, queuePosition };
  }

  async function dispatchReadJob(req: DispatchReadJobOptions): Promise<JobEnqueueResult> {
    if (shuttingDown) {
      return { ok: false, reason: "global_cap_reached" };
    }
    if (req.workspace.status !== "active") {
      return { ok: false, reason: "workspace_not_active" };
    }

    const jobId = ulid();
    const command = `read:${req.classification.commandAlias?.command ?? "unknown"}`;
    const logPath = opts.logPathFor(req.workspace.id, jobId);
    try {
      jobs.insert({
        id: jobId,
        workspaceId: req.workspace.id,
        discordMessageId: req.msg.messageId,
        requestedBy: req.msg.authorId,
        command,
        promptSummary: req.content.slice(0, 200),
        logPath,
      });
    } catch (err) {
      logger.error({ err, jobId }, "read jobs.insert failed");
      return { ok: false, reason: "queue_full" };
    }
    appendEvent(jobId, "queued", { queuedAt: new Date().toISOString() });

    // M8 stub: M9 ships the direct GitService/Storage read paths.
    // For now we mark the job successful so callers can proceed.
    try {
      jobs.transitionToRunning(jobId);
      jobs.finishSuccess(jobId, 0);
    } catch (err) {
      logger.warn({ err, jobId }, "read job finalize failed");
    }
    metrics.counter("job.finished_total", { kind: "read" }).inc();
    return { ok: true, jobId, queuePosition: 0 };
  }

  function getActiveJob(workspaceId: string): JobHandle | null {
    const job = active.get(workspaceId);
    return job === undefined ? null : job.handle;
  }

  async function shutdown(sOpts?: { timeoutMs?: number }): Promise<JobShutdownResult> {
    shuttingDown = true;
    const startActive = active.size;
    let cancelled = 0;
    let forced = 0;
    const timeoutMs = sOpts?.timeoutMs ?? 10_000;
    const deadline = Date.now() + timeoutMs;

    // First: cancel any in-flight jobs. cancel() now delegates pi-process
    // teardown to the pool, so the per-cancel evict drains its workspace's
    // pi. Idle workspaces (pi alive but no active job) get swept by the
    // shutdownAll() call below.
    const cancelPromises: Promise<JobCancelResult>[] = [];
    for (const [workspaceId, job] of active) {
      job.terminationIntent = "shutdown";
      cancelPromises.push(
        cancel({
          workspaceId,
          jobId: job.jobId,
          reason: "shutdown",
          requestedBy: "system",
        }),
      );
    }
    for (const r of await Promise.all(cancelPromises)) {
      if (r.cancelled) {
        if (r.reason === "graceful") cancelled += 1;
        else forced += 1;
      }
    }

    // Now drain idle pi processes (workspaces that had a pi child but no
    // active job at shutdown time — pool keeps them alive for follow-ups).
    const remaining = Math.max(0, deadline - Date.now());
    try {
      await piPool.shutdownAll({ timeoutMs: Math.min(remaining, 8_000) });
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "pool shutdownAll error",
      );
    }

    while (active.size > 0 && Date.now() < deadline) {
      await sleep(100);
    }

    return { active: startActive, cancelled, forced };
  }

  async function prewarmWorkspace(prewarmOpts: {
    workspaceId: string;
    requestedBy: string;
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    const workspace = workspaces.getById(prewarmOpts.workspaceId);
    if (workspace === null) {
      return { ok: false, error: "workspace not found" };
    }
    const project = projects.getById(workspace.projectId);
    if (project === null) {
      return { ok: false, error: "project not found for workspace" };
    }
    const syntheticJobId = `prewarm-${workspace.id}`;

    let piBinary: Awaited<ReturnType<PlatformAdapter["resolvePiBinary"]>>;
    try {
      piBinary = await platform.resolvePiBinary({
        ...(config.pi.command ? { configured: config.pi.command } : {}),
        allowNpx: config.pi.allowNpxFallback ?? false,
        cacheKey: "global",
      });
    } catch (err) {
      return {
        ok: false,
        error: `pi_resolve_failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const env = childEnv.build({
      workspaceId: workspace.id,
      jobId: syntheticJobId,
      requestedBy: prewarmOpts.requestedBy,
      projectRepoPath: project.repoPath,
      worktreePath: workspace.worktreePath,
    });
    const spawnOpts: PiSpawnOptions = {
      piBinary,
      cwd: workspace.worktreePath,
      env,
      sessionId: workspace.piSessionId ?? null,
      sessionDir: opts.sessionDirFor(workspace.id),
      policyExtensionPath: opts.policyExtensionPath,
      tools: config.pi.tools,
      extraExtensions: config.pi.extraExtensions,
      extraSkills: config.pi.extraSkills,
      ...(config.pi.thinking ? { thinking: config.pi.thinking } : {}),
      ...(config.pi.provider ? { provider: config.pi.provider } : {}),
      ...(config.pi.model ? { model: config.pi.model } : {}),
    };
    if (opts.prepareSpawnEnv !== undefined) {
      try {
        await opts.prepareSpawnEnv({
          workspaceId: workspace.id,
          projectId: workspace.projectId,
          worktreePath: workspace.worktreePath,
        });
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), workspaceId: workspace.id },
          "prepareSpawnEnv failed during prewarm (continuing)",
        );
      }
    }

    try {
      const client = await piPool.acquire({
        workspaceId: workspace.id,
        spawnOptions: spawnOpts,
        readyTimeoutMs: config.pi.readyTimeoutMs,
      });
      logger.info(
        { workspaceId: workspace.id, pid: client.pid, syntheticJobId },
        "workspace pi prewarmed",
      );
      // Best-effort session capture — same hygiene as runJob's spawn
      // path so subsequent dispatches use the resumed session id.
      try {
        const state = (await client.call("get_state", {}, { timeoutMs: 3_000 })) as {
          sessionId?: string;
        };
        if (typeof state.sessionId === "string" && state.sessionId !== workspace.piSessionId) {
          workspaces.updatePiSessionId(workspace.id, state.sessionId);
        }
      } catch {
        // get_state is advisory; pi will surface session id on the first
        // real job if this fails now.
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: `pi_acquire_failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async function callPiRpc(rpcOpts: {
    workspaceId: string;
    type: string;
    params?: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<unknown> {
    const snap = piPool.get(rpcOpts.workspaceId);
    if (snap === undefined) {
      throw new Error("no active pi for this workspace — start a task first (e.g., `/task start`)");
    }
    return snap.client.call(rpcOpts.type, rpcOpts.params ?? {}, {
      timeoutMs: rpcOpts.timeoutMs ?? 10_000,
    });
  }

  return {
    dispatchMutateJob,
    dispatchReadJob,
    cancel,
    getActiveJob,
    shutdown,
    callPiRpc,
    prewarmWorkspace,
    piPool,
  };
}
