// docs/07-job-runtime-spec.md §2.

import type { ResolvedPiBinary } from "@pi-via-discord/platform";

export type JobKind = "mutate" | "read";

export type JobStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "success"
  | "failed"
  | "cancelled"
  | "timed_out";

export interface JobHandle {
  readonly jobId: string;
  readonly workspaceId: string;
  readonly status: "queued" | "running" | "waiting_approval" | "cancelling";
  readonly pid: number | null;
  readonly startedAt: string | null;
  readonly queuedAt: string;
}

export interface RpcRequest {
  readonly id: string;
  readonly command: string;
  readonly params?: Record<string, unknown>;
}

export interface RpcResponse {
  readonly id: string;
  readonly type: "response";
  readonly command: string;
  readonly success: boolean;
  readonly data?: unknown;
  readonly error?: { readonly message: string; readonly code?: string };
}

export interface RpcEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface RpcExtensionUiRequest {
  readonly type: "extension_ui_request";
  readonly id: string;
  readonly method: string;
  readonly [key: string]: unknown;
}

/**
 * Pi 0.74.0 RPC `extension_ui_response` shape (see pi's
 * dist/modes/rpc/rpc-types.d.ts). The active field tells pi WHICH UI
 * method's response shape this is — pi rejects ill-shaped responses
 * silently and the corresponding `ctx.ui.*()` call resolves to its
 * default (typically `false` for confirm or `""` for value-bearing
 * methods). Always use the right field per req.method:
 *   confirm                    → confirmed: boolean
 *   select / input / editor    → value: string
 *   any method, user gave up   → cancelled: true
 */
export interface RpcExtensionUiResponse {
  readonly type: "extension_ui_response";
  readonly id: string;
  readonly value?: unknown;
  readonly confirmed?: boolean;
  readonly cancelled?: true;
  readonly error?: { readonly message: string };
}

export type ChildExitReason =
  | "completed"
  | "cancelled"
  | "watchdog_timeout"
  | "crashed"
  | "rpc_error"
  | "shutdown";

export interface ChildExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly durationMs: number;
  readonly killedByUs: boolean;
  readonly reason: ChildExitReason;
}

export type WatchdogTimeoutKind = "idle" | "hard";

export interface WatchdogStats {
  readonly armed: number;
  readonly idleResets: number;
}

export interface PiSpawnOptions {
  readonly piBinary: ResolvedPiBinary;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionId?: string | null;
  readonly sessionDir: string;
  readonly policyExtensionPath: string;
  readonly tools: readonly string[];
  readonly extraExtensions?: readonly string[];
  /** Absolute paths passed as `--skill` per entry. See pi.userSkills config. */
  readonly extraSkills?: readonly string[];
  readonly thinking?: "low" | "medium" | "high";
  readonly provider?: string;
  readonly model?: string;
}

export interface JobEnqueueResultOk {
  readonly ok: true;
  readonly jobId: string;
  readonly queuePosition: number;
}

export type JobEnqueueFailReason =
  | "workspace_quarantined"
  | "workspace_not_active"
  | "queue_full"
  | "global_cap_reached"
  | "duplicate_request";

export interface JobEnqueueResultFail {
  readonly ok: false;
  readonly reason: JobEnqueueFailReason;
}

export type JobEnqueueResult = JobEnqueueResultOk | JobEnqueueResultFail;

export interface JobCancelResult {
  readonly cancelled: boolean;
  readonly reason: string;
}

export interface JobShutdownResult {
  readonly active: number;
  readonly cancelled: number;
  readonly forced: number;
}
