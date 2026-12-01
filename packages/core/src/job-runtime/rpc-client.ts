// docs/07-job-runtime-spec.md §4.3 and §4.4.

import { EventEmitter } from "node:events";
import type { Logger } from "@pi-via-discord/observability";
import type {
  ExitInfo,
  ManagedChild,
  PlatformAdapter,
  ProcessHandle,
} from "@pi-via-discord/platform";
import { ulid } from "ulid";
import {
  PiChildCrashed,
  PiChildSpawnFailed,
  PiRpcProtocolError,
  PiRpcReadyTimeout,
} from "./errors.js";
import { RpcReader, RpcWriter } from "./rpc-framing.js";
import type {
  ChildExitInfo,
  ChildExitReason,
  PiSpawnOptions,
  RpcEvent,
  RpcExtensionUiRequest,
  RpcExtensionUiResponse,
} from "./types.js";

const DEFAULT_READY_TIMEOUT_MS = 30_000;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export interface PiRpcClient {
  readonly processHandle: ProcessHandle;
  readonly pid: number;
  readonly startTime: bigint;
  readonly sessionId: string | null;
  readonly readyPromise: Promise<void>;

  on(event: "event", handler: (e: RpcEvent) => void): this;
  on(event: "ui_request", handler: (r: RpcExtensionUiRequest) => void): this;
  on(event: "stderr", handler: (chunk: string) => void): this;
  on(event: "exit", handler: (info: ChildExitInfo) => void): this;
  on(event: "rpc_error", handler: (err: Error) => void): this;
  // biome-ignore lint/suspicious/noExplicitAny: structural match for EventEmitter.off
  off(event: string, handler: (...args: any[]) => void): this;

  call<R = unknown>(
    command: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<R>;

  sendUiResponse(response: RpcExtensionUiResponse): void;

  closeStdin(): void;

  isWriterClosed(): boolean;

  /**
   * Emit a synthetic 'exit' event. Use this when the underlying child has
   * been killed but the platform's `managed.exit` promise hasn't propagated
   * within a reasonable window — observed on Windows when the win-supervisor
   * IPC pipe tears down before the `child_exit` frame is forwarded. Idempotent
   * with the natural exit path (`disposed` guards re-entry).
   */
  forceSyntheticExit(info: ChildExitInfo): void;

  dispose(): void;
}

export interface CreatePiRpcClientOptions {
  readonly platform: PlatformAdapter;
  readonly logger: Logger;
  readonly jobId: string;
  readonly workspaceId: string;
  readonly spawnOptions: PiSpawnOptions;
  readonly readyTimeoutMs?: number;
}

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout | null;
}

function buildArgs(spawnOpts: PiSpawnOptions): string[] {
  // Auto-discovery policy (revised post-DCR-004 in M12-P9):
  //   - Extensions: ALLOW. Pi resolves `settings.json#packages` via
  //     `npm root -g` (system npm root, NOT HOME-bound), and we mirror
  //     settings.json in the auth mirror — so npm-installed pi extensions
  //     auto-load. Operator trusts their own `pi install` curation.
  //   - Skills: ALLOW. We mirror `~/.pi/agent/skills/` into the child's
  //     HOME so pi discovers them from its (override) HOME view.
  //   - Themes / prompt-templates / context-files: BLOCK. Pi's prompt and
  //     theme system isn't exercised in our chat surface; blocking keeps
  //     the child startup surface minimal. Mirror later if a use case
  //     emerges.
  // HOME override (still active via ChildEnvBuilder) keeps per-child
  // isolation: pi-child-home is recreated empty each boot, then we
  // selectively copy what's needed.
  const args: string[] = [
    "--mode",
    "rpc",
    "--offline",
    "--no-themes",
    "--no-context-files",
    "--extension",
    spawnOpts.policyExtensionPath,
  ];
  if (spawnOpts.sessionId) {
    args.push("--session", spawnOpts.sessionId);
  }
  args.push("--session-dir", spawnOpts.sessionDir);
  if (spawnOpts.tools.length > 0) {
    args.push("--tools", spawnOpts.tools.join(","));
  }
  for (const ext of spawnOpts.extraExtensions ?? []) {
    args.push("--extension", ext);
  }
  // CLI `--skill <path>` bypasses `--no-skills` (verified pi 0.74.0
  // resource-loader.js): explicit CLI paths are always loaded even when
  // auto-discovery is blocked. This is the safe channel for skills the
  // operator opted in via config.pi.userSkills.
  for (const skill of spawnOpts.extraSkills ?? []) {
    args.push("--skill", skill);
  }
  if (spawnOpts.thinking) {
    args.push("--thinking", spawnOpts.thinking);
  }
  if (spawnOpts.provider) {
    args.push("--provider", spawnOpts.provider);
  }
  if (spawnOpts.model) {
    args.push("--model", spawnOpts.model);
  }
  return args;
}

function deriveExitReason(info: ExitInfo, hadReady: boolean): ChildExitReason {
  if (!hadReady) return "crashed";
  if (info.killedByUs) return "cancelled";
  if (info.code === 0) return "completed";
  return "crashed";
}

class PiRpcClientImpl extends EventEmitter implements PiRpcClient {
  readonly processHandle: ProcessHandle;
  readonly pid: number;
  readonly startTime: bigint;
  readonly readyPromise: Promise<void>;
  sessionId: string | null = null;

  private readyResolve: (() => void) | null = null;
  private readyReject: ((err: Error) => void) | null = null;
  private hadReady = false;
  private readonly pending = new Map<string, PendingCall>();
  private readonly logger: Logger;
  private readonly managed: ManagedChild;
  private readonly reader: RpcReader;
  private readonly writer: RpcWriter;
  private disposed = false;

  constructor(opts: {
    managed: ManagedChild;
    reader: RpcReader;
    writer: RpcWriter;
    logger: Logger;
  }) {
    super();
    this.managed = opts.managed;
    this.reader = opts.reader;
    this.writer = opts.writer;
    this.logger = opts.logger;
    this.processHandle = opts.managed.processHandle;
    this.pid = opts.managed.pid;
    this.startTime = opts.managed.startTime;

    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    this.reader.on("frame", (frame: unknown) => this.handleFrame(frame));
    // DCR-002: RpcReader only emits "error" (fatal). parse_error is gone.
    this.reader.on("error", (err: Error) => this.emit("rpc_error", err));

    this.managed.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.emit("stderr", text);
    });

    void this.managed.exit
      .then((info) => {
        const exitInfo: ChildExitInfo = {
          code: info.code,
          signal: info.signal,
          durationMs: info.durationMs,
          killedByUs: info.killedByUs,
          reason: deriveExitReason(info, this.hadReady),
        };
        if (this.readyReject) {
          this.readyReject(
            new PiChildCrashed(`exit before ready: code=${info.code} signal=${info.signal}`),
          );
          this.readyReject = null;
          this.readyResolve = null;
        }
        for (const [, call] of this.pending) {
          if (call.timer) clearTimeout(call.timer);
          call.reject(new PiChildCrashed("child exited before response"));
        }
        this.pending.clear();
        this.emit("exit", exitInfo);
      })
      .catch((err) => this.logger.error({ err }, "managed.exit failed"));
  }

  private handleFrame(frame: unknown): void {
    if (frame === null || typeof frame !== "object") {
      this.emit("rpc_error", new PiRpcProtocolError("frame is not an object"));
      return;
    }
    const f = frame as Record<string, unknown>;

    // Empirical observation (verified 2026-05-13 against pi 0.74.0):
    // pi does NOT emit `{"type":"ready"}` — the spec's assumption was wrong.
    // The first frame pi sends is whatever the agent loop produces first
    // (in our setup, our policy extension's session_start `setStatus` →
    // extension_ui_request). Treating the FIRST received frame as the
    // ready signal is operationally correct: by the time pi emits anything,
    // it has finished startup and is processing RPC.
    if (!this.hadReady) {
      this.hadReady = true;
      if (this.readyResolve) {
        this.readyResolve();
        this.readyResolve = null;
        this.readyReject = null;
      }
      // Fall through — the frame still needs normal handling below.
    }

    if (f.type === "ready") {
      if (typeof f.sessionId === "string") {
        this.sessionId = f.sessionId;
      }
      return;
    }

    if (f.type === "response" && typeof f.id === "string") {
      const id = f.id;
      const pending = this.pending.get(id);
      if (!pending) {
        this.logger.warn({ id, command: f.command }, "rpc response without pending call");
        return;
      }
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      if (f.success === true) {
        pending.resolve(f.data);
      } else {
        // Surface the entire error object — pi's error frame shape isn't
        // pinned in our spec, so dump the JSON so the operator can see it.
        const errPayload = JSON.stringify(f.error ?? f);
        this.logger.warn(
          { rpcResponseFrame: f },
          "pi rejected rpc call (full frame in log fields)",
        );
        pending.reject(new PiRpcProtocolError(`rpc error: ${errPayload}`));
      }
      return;
    }

    if (f.type === "extension_ui_request") {
      this.emit("ui_request", f as unknown as RpcExtensionUiRequest);
      return;
    }

    if (f.type === "extension_ui_response") {
      this.logger.warn({ frame: f }, "unexpected ui_response from child");
      return;
    }

    if (typeof f.type === "string") {
      this.emit("event", f as unknown as RpcEvent);
      return;
    }

    this.logger.warn({ frame: f }, "unknown frame shape");
  }

  async call<R = unknown>(
    command: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<R> {
    if (this.disposed) {
      throw new PiRpcProtocolError("rpc client disposed");
    }
    const id = ulid();
    // Pi RPC frame shape (per packages/coding-agent/docs/rpc.md):
    //   { type: <command>, id: <optional id>, ...<command-specific fields> }
    // Our spec originally wrote `{id, command, params: {...}}` which pi
    // can't parse — pi keyed on `type` and spread the params inline.
    // Verified 2026-05-13 against pi 0.74.0.
    const request: Record<string, unknown> = {
      type: command,
      id,
      ...(params ?? {}),
    };
    return new Promise<R>((resolve, reject) => {
      const timeoutMs = opts?.timeoutMs;
      const timer =
        timeoutMs !== undefined && timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(
                new PiRpcProtocolError(`rpc call '${command}' timed out after ${timeoutMs}ms`),
              );
            }, timeoutMs)
          : null;
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      try {
        this.writer.send(request);
      } catch (err) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(err instanceof Error ? err : new PiRpcProtocolError(`send failed: ${String(err)}`));
      }
    });
  }

  sendUiResponse(response: RpcExtensionUiResponse): void {
    if (this.disposed) {
      this.logger.warn({ response }, "ui response after dispose");
      return;
    }
    this.writer.send(response);
  }

  closeStdin(): void {
    this.writer.end();
  }

  isWriterClosed(): boolean {
    return this.writer.isClosed();
  }

  forceSyntheticExit(info: ChildExitInfo): void {
    if (this.disposed) return;
    // Reject any pending RPC calls so call() awaiters unblock immediately.
    for (const [, call] of this.pending) {
      if (call.timer) clearTimeout(call.timer);
      call.reject(new PiRpcProtocolError("client force-exited (synthetic)"));
    }
    this.pending.clear();
    // Emit BEFORE marking disposed so dispatcher's exit listener still sees
    // it. The listener will call dispose() in handleChildExit downstream.
    this.emit("exit", info);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [, call] of this.pending) {
      if (call.timer) clearTimeout(call.timer);
      call.reject(new PiRpcProtocolError("client disposed"));
    }
    this.pending.clear();
    this.removeAllListeners();
  }
}

export async function createPiRpcClient(opts: CreatePiRpcClientOptions): Promise<PiRpcClient> {
  const { platform, logger, spawnOptions } = opts;
  const args = buildArgs(spawnOptions);
  const command = spawnOptions.piBinary.command;
  const finalArgs = [...spawnOptions.piBinary.args, ...args];

  let managed: ManagedChild;
  try {
    managed = await platform.spawnChild({
      command,
      args: finalArgs,
      cwd: spawnOptions.cwd,
      env: spawnOptions.env,
      stdio: { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      detach: true,
      jobName: `pi-via-discord-${opts.jobId}`,
    });
  } catch (err) {
    throw new PiChildSpawnFailed(
      `spawn failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (managed.stdin === null || managed.stdout === null) {
    await platform.killProcessTree(managed.handle, "force").catch(() => undefined);
    throw new PiChildSpawnFailed("stdio pipes not available");
  }

  const reader = new RpcReader({
    maxFrameBytes: MAX_FRAME_BYTES,
    logger,
  });
  const writer = new RpcWriter({ stream: managed.stdin, logger });

  managed.stdout.on("data", (chunk: Buffer) => reader.feed(chunk));
  managed.stdout.on("end", () => reader.end());

  const client = new PiRpcClientImpl({
    managed,
    reader,
    writer,
    logger,
  });

  const readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  let readyTimer: NodeJS.Timeout | null = null;
  const timeoutPromise = new Promise<void>((_, reject) => {
    readyTimer = setTimeout(
      () => reject(new PiRpcReadyTimeout(`ready not received in ${readyTimeoutMs}ms`)),
      readyTimeoutMs,
    );
  });

  try {
    await Promise.race([client.readyPromise, timeoutPromise]);
  } catch (err) {
    if (readyTimer) clearTimeout(readyTimer);
    await platform.killProcessTree(managed.handle, "force").catch(() => undefined);
    throw err;
  }
  if (readyTimer) clearTimeout(readyTimer);

  return client;
}
