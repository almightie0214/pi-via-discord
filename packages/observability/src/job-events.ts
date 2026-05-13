// docs/15-observability-spec.md §2.
// JOB_EVENT_KINDS is the canonical enum used by `job_events.kind`. Removing or
// renaming an entry requires a design-change request (spec §9).

export const JOB_EVENT_KINDS = [
  "queued",
  "started",
  "tool_started",
  "tool_finished",
  "tool_blocked",
  "stdout_chunk_summary",
  "approval_requested",
  "approval_decided",
  "approval_fingerprint_mismatch",
  "approval_expired",
  "cancel_requested",
  "killed",
  "finished",
  "auto_retry_start",
  "auto_retry_end",
  "parser_failed",
  "redaction_applied",
  "redaction_blocked",
  "nl_command_classified",
  "external_changes_detected",
  "rpc_ready",
  "rpc_disconnected",
] as const;

export type JobEventKind = (typeof JOB_EVENT_KINDS)[number];

export type JobEventPayload =
  | { kind: "queued"; queuedAt: string }
  | {
      kind: "started";
      pid: number;
      startTime: string;
      childCmd: string;
      sessionId: string | null;
    }
  | {
      kind: "tool_started";
      toolCallId: string;
      toolName: string;
      argsSummary: string;
    }
  | {
      kind: "tool_finished";
      toolCallId: string;
      toolName: string;
      durationMs: number;
      ok: boolean;
    }
  | {
      kind: "tool_blocked";
      toolCallId: string;
      toolName: string;
      reason: string;
    }
  | { kind: "stdout_chunk_summary"; bytes: number; lines: number }
  | {
      kind: "approval_requested";
      approvalId: string;
      risk: string;
      action: string;
    }
  | {
      kind: "approval_decided";
      approvalId: string;
      decision: "approved" | "denied";
      decidedBy: string;
      durationMs: number;
    }
  | {
      kind: "approval_fingerprint_mismatch";
      approvalId: string;
      expected: string;
      actual: string;
    }
  | { kind: "approval_expired"; approvalId: string }
  | { kind: "cancel_requested"; requestedBy: string; reason: string }
  | { kind: "killed"; signal: string; reason: string }
  | {
      kind: "finished";
      exitCode: number | null;
      durationMs: number;
      status: string;
    }
  | { kind: "auto_retry_start"; reason: string; attempt: number }
  | { kind: "auto_retry_end"; ok: boolean; attempt: number }
  | { kind: "parser_failed"; where: string; detail: string }
  | { kind: "redaction_applied"; patternId: string; count: number }
  | { kind: "redaction_blocked"; patternId: string; line: number }
  | {
      kind: "nl_command_classified";
      messageHash: string;
      classified: string;
      confidence: number;
    }
  | {
      kind: "external_changes_detected";
      files: number;
      commitsAhead: number;
    }
  | { kind: "rpc_ready"; ts: string }
  | { kind: "rpc_disconnected"; reason: string };

export function serializeJobEventPayload(payload: JobEventPayload): string {
  return JSON.stringify(payload);
}
