import { Transform, type TransformCallback } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  type MultilineState,
  type ProcessContext,
  type RedactionEvent,
  partitionPatterns,
  processLine,
} from "./core.js";
import { CriticalRedactionBlocked } from "./errors.js";
import type { CompiledPatternSet, PatternCategory, RedactionPattern } from "./patterns.js";

export interface StreamRedactorOptions {
  readonly patterns: CompiledPatternSet;
  /** Maximum unscanned tail size before a force-flush. Default 16 KiB. */
  readonly maxLookaheadBytes?: number;
  /** Default placeholder builder if not provided per-call. */
  readonly placeholder?: (p: RedactionPattern) => string;
  /**
   * What to do when a critical-category pattern matches.
   * - "block" (default): emit an error so the consumer halts output.
   * - "redact": replace with placeholder and continue (logger behavior).
   */
  readonly onCritical?: "block" | "redact";
  /** Optional per-match observer (sync; used for metrics/audit). */
  readonly onEvent?: (event: RedactionEvent) => void;
}

export interface RedactionStats {
  totalIn: number;
  totalOut: number;
  matchCount: number;
  byCategory: Record<PatternCategory, number>;
  blockedCount: number;
}

export interface StreamRedactor extends Transform {
  stats(): RedactionStats;
}

const DEFAULT_PLACEHOLDER = (p: RedactionPattern): string => `[REDACTED:${p.id}]`;
const DEFAULT_LOOKAHEAD = 16 * 1024;

export function createStreamRedactor(opts: StreamRedactorOptions): StreamRedactor {
  const parts = partitionPatterns(opts.patterns);
  const stats: RedactionStats = {
    totalIn: 0,
    totalOut: 0,
    matchCount: 0,
    byCategory: { safe: 0, high: 0, critical: 0 },
    blockedCount: 0,
  };

  const ctx: ProcessContext = {
    ...parts,
    placeholder: opts.placeholder ?? DEFAULT_PLACEHOLDER,
    onCritical: opts.onCritical ?? "block",
    recordEvent: (event) => {
      stats.matchCount += 1;
      stats.byCategory[event.category] += 1;
      opts.onEvent?.(event);
    },
  };

  const maxLookahead = opts.maxLookaheadBytes ?? DEFAULT_LOOKAHEAD;
  const decoder = new StringDecoder("utf8");
  let buf = "";
  let state: MultilineState = { kind: "idle" };

  function processBlock(block: string): string {
    const lines = block.split("\n");
    const outLines: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const isLast = i === lines.length - 1;
      const line = lines[i] ?? "";
      if (isLast && line === "") {
        outLines.push("");
        continue;
      }
      const result = processLine(line, state, ctx);
      state = result.newState;
      if (result.output === null) continue;
      outLines.push(result.output);
    }
    return outLines.join("\n");
  }

  class RedactorStream extends Transform {
    override _transform(chunk: Buffer | string, _enc: BufferEncoding, cb: TransformCallback): void {
      try {
        const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
        stats.totalIn += Buffer.byteLength(text, "utf8");
        buf += text;
        const lastLf = buf.lastIndexOf("\n");
        if (lastLf === -1) {
          if (buf.length > maxLookahead) {
            const out = processBlock(buf);
            buf = "";
            stats.totalOut += Buffer.byteLength(out, "utf8");
            cb(null, out);
            return;
          }
          cb();
          return;
        }
        const ready = buf.slice(0, lastLf + 1);
        buf = buf.slice(lastLf + 1);
        const out = processBlock(ready);
        stats.totalOut += Buffer.byteLength(out, "utf8");
        cb(null, out);
      } catch (err) {
        if (err instanceof CriticalRedactionBlocked) {
          stats.blockedCount += 1;
          cb(err);
          return;
        }
        cb(err as Error);
      }
    }

    override _flush(cb: TransformCallback): void {
      try {
        const tail = decoder.end();
        const remaining = buf + tail;
        buf = "";
        if (remaining.length === 0 && state.kind === "idle") {
          cb();
          return;
        }
        const padded = remaining.endsWith("\n") ? remaining : `${remaining}\n`;
        let out = processBlock(padded);
        if (state.kind === "in-multiline") {
          out += `${ctx.placeholder(state.pattern)} (unclosed)\n`;
          state = { kind: "idle" };
        }
        stats.totalOut += Buffer.byteLength(out, "utf8");
        cb(null, out);
      } catch (err) {
        if (err instanceof CriticalRedactionBlocked) {
          stats.blockedCount += 1;
          cb(err);
          return;
        }
        cb(err as Error);
      }
    }
  }

  const stream = new RedactorStream() as StreamRedactor;
  stream.stats = (): RedactionStats => ({
    ...stats,
    byCategory: { ...stats.byCategory },
  });
  return stream;
}
