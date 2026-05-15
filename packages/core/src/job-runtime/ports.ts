// docs/07-job-runtime-spec.md §5 — external dependency ports.
// Approval (§08) and reply (§09) impls land in later milestones; this file
// declares the minimum surface the job runtime calls.

import type { RpcEvent, RpcExtensionUiRequest, RpcExtensionUiResponse } from "./types.js";

export interface ApprovalServicePort {
  handleExtensionUiRequest(opts: {
    jobId: string;
    workspaceId: string;
    request: RpcExtensionUiRequest;
    requestedBy: string;
  }): Promise<RpcExtensionUiResponse>;
  /** docs/11 §4.4 external_changes — user confirms whether to proceed. */
  confirmExternalChanges(opts: {
    workspaceId: string;
    jobId: string;
    details: Record<string, unknown>;
  }): Promise<boolean>;
}

export interface ReplyRendererPort {
  /**
   * Initialize a ReplyState for `jobId`. MUST be called before any
   * appendTextDelta / appendTool* / finalize call — without it the renderer
   * has no state to attach deltas to and silently drops them (docs/09 §4.1).
   */
  begin(opts: {
    jobId: string;
    workspaceId: string;
    threadId: string;
    requestedBy: string;
    requestedByMention: string;
    triggerMessageId: string | null;
    lane: "mutate" | "read";
  }): void;
  appendTextDelta(jobId: string, delta: string): void;
  appendToolStart(
    jobId: string,
    info: {
      toolCallId: string;
      toolName: string;
      argsSummary: string;
    },
  ): void;
  appendToolFinish(
    jobId: string,
    info: {
      toolCallId: string;
      toolName: string;
      durationMs: number;
      ok: boolean;
      resultPreview: string;
    },
  ): void;
  appendThinking(jobId: string, delta: string): void;
  /** Attach a file to the reply (e.g. an image produced by a pi tool).
   * Path must point to a readable file on disk; the renderer hands it
   * to the outbox sender at finalize time. No-op if the renderer
   * doesn't support attachments. */
  appendAttachment?(
    jobId: string,
    attachment: { name: string; path: string; contentType?: string },
  ): void;
  /** docs/09 §4.x — accumulate LLM usage from a `message_end` assistant
   * turn so the renderer can display a per-response token/cost footer. */
  noteUsage?(
    jobId: string,
    info: {
      provider: string;
      model: string;
      usage: unknown;
    },
  ): void;
  finalize(
    jobId: string,
    info: { status: string; exitCode: number | null },
  ): void | Promise<void>;
  /** docs/07 §4.5 — agent_start / agent_end / auto_retry_* pass-through. */
  forwardEvent?(jobId: string, event: RpcEvent): void;
}

export class NoopApprovalService implements ApprovalServicePort {
  async handleExtensionUiRequest(opts: {
    jobId: string;
    workspaceId: string;
    request: RpcExtensionUiRequest;
    requestedBy: string;
  }): Promise<RpcExtensionUiResponse> {
    // Safe default: deny.
    return {
      type: "extension_ui_response",
      id: opts.request.id,
      value: false,
      error: { message: "approval service not configured (M9)" },
    };
  }
  async confirmExternalChanges(): Promise<boolean> {
    return false;
  }
}

export class NoopReplyRenderer implements ReplyRendererPort {
  begin(): void {}
  appendTextDelta(): void {}
  appendToolStart(): void {}
  appendToolFinish(): void {}
  appendThinking(): void {}
  finalize(): void {}
  forwardEvent(): void {}
}
