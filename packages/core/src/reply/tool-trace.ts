// docs/09-reply-render-spec.md §4.4.

import type { ToolTraceEntry } from "./types.js";

const ARG_SUMMARY_MAX = 100;
const RESULT_SUMMARY_MAX = 100;

export function renderToolArgsSummary(toolName: string, input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") {
    return clip(input, ARG_SUMMARY_MAX);
  }
  if (typeof input === "object") {
    const rec = input as Record<string, unknown>;
    if (toolName === "bash" && typeof rec.command === "string") {
      return clip(rec.command, ARG_SUMMARY_MAX);
    }
    if (typeof rec.path === "string") return clip(rec.path, ARG_SUMMARY_MAX);
    if (typeof rec.file === "string") return clip(rec.file, ARG_SUMMARY_MAX);
    try {
      return clip(JSON.stringify(rec), ARG_SUMMARY_MAX);
    } catch {
      return "";
    }
  }
  return clip(String(input), ARG_SUMMARY_MAX);
}

export function renderToolResultSummary(output: unknown): string {
  if (output === undefined || output === null) return "";
  if (typeof output === "string") return clip(output, RESULT_SUMMARY_MAX);
  try {
    return clip(JSON.stringify(output), RESULT_SUMMARY_MAX);
  } catch {
    return clip(String(output), RESULT_SUMMARY_MAX);
  }
}

function toolStatusGlyph(t: ToolTraceEntry): string {
  switch (t.status) {
    case "started":
      return "⏳";
    case "finished_ok":
      return "✓";
    case "finished_fail":
      return "✗";
    case "blocked":
      return "🛑";
  }
}

export function renderToolTrace(trace: readonly ToolTraceEntry[]): string {
  if (trace.length === 0) return "";
  const lines: string[] = ["**Tools used:**"];
  for (const t of trace) {
    const duration = t.durationMs !== null ? ` (${Math.round(t.durationMs)}ms)` : "";
    let line = `${toolStatusGlyph(t)} \`${t.toolName}\`${duration}`;
    if (t.argsSummary) line += ` — ${t.argsSummary}`;
    if (t.status === "blocked" && t.blockReason !== null) {
      line += `\n  └ blocked: ${t.blockReason}`;
    }
    if (t.status === "finished_fail" && t.resultPreview !== null) {
      line += `\n  └ ${clip(t.resultPreview, 100)}`;
    }
    lines.push(line);
  }
  return lines.join("\n");
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
