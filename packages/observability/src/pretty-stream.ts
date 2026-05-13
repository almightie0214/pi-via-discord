// Pretty terminal output for pino JSON. We pipe ONLY stdout through this —
// the file destination stays JSON so external tools (jq, tail, log
// shippers) still get structured records.
//
// Format:
//   [HH:MM:SS.mmm] LEVEL  msg              k=v  k=v  k=v
// LEVEL is colored (ANSI). Fields are inlined; longer-than-cutoff values
// or nested objects get a compact JSON.stringify so we never print a
// runaway "JSON file" view.

import { Writable } from "node:stream";

// Stable field order at the top — these are surfaced before the
// alphabetical tail to make scanning easier. Fields not in this list
// fall through in declaration order.
const FIELD_ORDER: readonly string[] = [
  "stage",
  "duration",
  "jobId",
  "workspaceId",
  "projectId",
  "threadId",
  "userId",
  "guildId",
  "uiReqId",
  "tool",
  "action",
  "decision",
  "decidedBy",
  "reason",
  "name",
  "path",
  "target",
  "err",
  "error",
];

// Fields we never want to clutter the line. These are pino bookkeeping
// or shape-flags that mean nothing to a reading operator.
const SUPPRESS_FIELDS: ReadonlySet<string> = new Set([
  "level",
  "time",
  "msg",
  "v",
  "pid",
  "hostname",
]);

const LEVEL_COLOR: Record<string, string> = {
  trace: "\x1b[90m", // gray
  debug: "\x1b[90m", // gray
  info: "\x1b[36m", // cyan
  warn: "\x1b[33m", // yellow
  error: "\x1b[31m", // red
  fatal: "\x1b[35m", // magenta
};
const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";

const MAX_VALUE_LEN = 120;

export interface CreatePrettyStreamOptions {
  /** Color output. Defaults to true when stdout is a TTY. */
  readonly color?: boolean;
}

export function createPrettyStdoutStream(opts: CreatePrettyStreamOptions = {}): Writable {
  const useColor =
    opts.color ?? (typeof process !== "undefined" && Boolean(process.stdout.isTTY));

  function paint(code: string, s: string): string {
    return useColor ? `${code}${s}${RESET}` : s;
  }

  function formatTime(ts: number | undefined): string {
    const t = typeof ts === "number" && Number.isFinite(ts) ? new Date(ts) : new Date();
    const hh = String(t.getHours()).padStart(2, "0");
    const mm = String(t.getMinutes()).padStart(2, "0");
    const ss = String(t.getSeconds()).padStart(2, "0");
    const ms = String(t.getMilliseconds()).padStart(3, "0");
    return `${hh}:${mm}:${ss}.${ms}`;
  }

  function formatLevel(level: string): string {
    const upper = level.toUpperCase().padEnd(5);
    const color = LEVEL_COLOR[level.toLowerCase()] ?? "";
    return paint(color + BOLD, upper);
  }

  function formatValue(v: unknown): string {
    if (v === null) return "null";
    if (typeof v === "string") {
      if (v.length > MAX_VALUE_LEN) return JSON.stringify(`${v.slice(0, MAX_VALUE_LEN)}…`);
      // Quote only when needed (has whitespace or special chars)
      if (/[\s"'`,;]/.test(v)) return JSON.stringify(v);
      return v;
    }
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    if (v instanceof Error) return `${v.name}:${v.message}`;
    try {
      const s = JSON.stringify(v);
      if (s.length > MAX_VALUE_LEN) return `${s.slice(0, MAX_VALUE_LEN - 1)}…`;
      return s;
    } catch {
      return String(v);
    }
  }

  function formatRecord(obj: Record<string, unknown>): string {
    const level = typeof obj.level === "string" ? obj.level : "info";
    const time =
      typeof obj.time === "number" ? obj.time : typeof obj.ts === "number" ? obj.ts : Date.now();
    const msg = typeof obj.msg === "string" ? obj.msg : "";

    // Gather extra fields in stable order.
    const fields: Array<[string, unknown]> = [];
    const seen = new Set<string>();
    for (const key of FIELD_ORDER) {
      if (SUPPRESS_FIELDS.has(key)) continue;
      if (key in obj) {
        fields.push([key, obj[key]]);
        seen.add(key);
      }
    }
    for (const key of Object.keys(obj)) {
      if (SUPPRESS_FIELDS.has(key)) continue;
      if (seen.has(key)) continue;
      fields.push([key, obj[key]]);
    }

    const fieldStr = fields
      .map(([k, v]) => `${paint(DIM, `${k}=`)}${formatValue(v)}`)
      .join(" ");

    const head = `${paint(DIM, `[${formatTime(time)}]`)} ${formatLevel(level)}  ${msg}`;
    return fieldStr.length > 0 ? `${head}  ${fieldStr}\n` : `${head}\n`;
  }

  return new Writable({
    write(chunk: Buffer | string, _enc, cb) {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      // pino multistream sends lines as full JSON records; we may also get
      // partial buffers if upstream pipes weirdly. Split on LF and parse
      // each line; tolerate non-JSON (pass through).
      const out: string[] = [];
      for (const line of text.split(/\r?\n/)) {
        if (line.length === 0) continue;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          out.push(formatRecord(obj));
        } catch {
          out.push(`${line}\n`);
        }
      }
      if (out.length > 0) process.stdout.write(out.join(""));
      cb();
    },
  });
}
