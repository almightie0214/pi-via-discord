// docs/09-reply-render-spec.md §4.4.

import type { ToolTraceEntry } from "./types.js";

const ARG_SUMMARY_MAX = 80;
const RESULT_SUMMARY_MAX = 100;
const MAX_RENDERED_TOOLS = 8;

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
  const hidden = Math.max(0, trace.length - MAX_RENDERED_TOOLS);
  const visible = trace.slice(hidden);
  const title =
    hidden > 0 ? `**Tools:** ${trace.length} total, latest ${visible.length}` : "**Tools:**";
  const lines: string[] = hidden > 0 ? [title, `… ${hidden} earlier tool(s) hidden`] : [title];
  for (const t of visible) {
    const duration = t.durationMs !== null ? ` (${Math.round(t.durationMs)}ms)` : "";
    let line = `${toolStatusGlyph(t)} \`${t.toolName}\`${duration}`;
    const args = prettifyArgSummary(t.argsSummary);
    if (args) line += ` — ${args}`;
    if (t.status === "blocked" && t.blockReason !== null) {
      line += `\n  └ blocked: ${clip(t.blockReason, RESULT_SUMMARY_MAX)}`;
    }
    if (t.status === "finished_fail" && t.resultPreview !== null) {
      line += `\n  └ ${clip(t.resultPreview, RESULT_SUMMARY_MAX)}`;
    }
    lines.push(clip(line, 180));
  }
  return lines.join("\n");
}

function prettifyArgSummary(summary: string): string {
  const trimmed = summary.trim();
  if (!trimmed) return "";
  if (!trimmed.startsWith("{") && !trimmed.startsWith("["))
    return clip(oneLine(trimmed), ARG_SUMMARY_MAX);
  try {
    return summarizeRecord(JSON.parse(trimmed));
  } catch {
    return clip(oneLine(trimmed), ARG_SUMMARY_MAX);
  }
}

function summarizeRecord(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value !== "object") return clip(oneLine(String(value)), ARG_SUMMARY_MAX);
  if (Array.isArray(value)) return `${value.length} item(s)`;
  const rec = value as Record<string, unknown>;
  if (typeof rec.skill === "string") return rec.skill;
  if (typeof rec.path === "string") return clipPath(rec.path);
  if (typeof rec.file_path === "string") return clipPath(rec.file_path);
  if (typeof rec.url === "string") return clip(rec.url, ARG_SUMMARY_MAX);
  if (typeof rec.query === "string") return `query: ${clip(oneLine(rec.query), 64)}`;
  if (typeof rec.topic === "string") return clip(oneLine(rec.topic), ARG_SUMMARY_MAX);
  if (typeof rec.language === "string" && typeof rec.code === "string") {
    return `${rec.language}: ${clip(oneLine(rec.code), 60)}`;
  }
  if (Array.isArray(rec.todos)) return `todos: ${rec.todos.length}`;
  if (Array.isArray(rec.commands)) return summarizeCommandLabels(rec.commands);
  const pairs = Object.entries(rec)
    .slice(0, 3)
    .map(([key, val]) => `${key}: ${summarizeValue(val)}`);
  return clip(pairs.join(", "), ARG_SUMMARY_MAX);
}

function summarizeCommandLabels(commands: unknown[]): string {
  const labels = commands
    .map((cmd) => (cmd && typeof cmd === "object" ? (cmd as Record<string, unknown>).label : null))
    .filter((label): label is string => typeof label === "string");
  if (labels.length === 0) return `commands: ${commands.length}`;
  return `commands: ${clip(labels.slice(0, 2).join(", "), 58)}${labels.length > 2 ? "…" : ""}`;
}

function summarizeValue(value: unknown): string {
  if (typeof value === "string") return clip(oneLine(value), 32);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `${value.length} item(s)`;
  if (value && typeof value === "object") return "…";
  return "";
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function clipPath(s: string): string {
  const normalized = s.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  return clip(parts.length > 2 ? parts.slice(-2).join("/") : normalized, ARG_SUMMARY_MAX);
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
