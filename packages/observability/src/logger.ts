import process from "node:process";
import {
  type RedactionPattern,
  builtinPatterns,
  compilePatterns,
  createStreamRedactor,
} from "@pi-via-discord/redaction";
import pino, { type Logger as PinoLogger } from "pino";
import { createPrettyStdoutStream } from "./pretty-stream.js";
import { createRollingFileStream } from "./rolling-file-stream.js";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface LoggerOptions {
  /** Root log file path; rotation files live alongside as `.1`, `.2`, … */
  readonly filePath: string;
  /** Rotation threshold in bytes. Default 16 MiB. */
  readonly rotationSize?: number;
  /** Total kept file count (current + backups). Default 5. */
  readonly rotationFiles?: number;
  /** Root log level. `PI_VIA_DISCORD_LOG_LEVEL` env wins if set. */
  readonly level?: LogLevel;
  /** Apply stream redactor before persistent write. Default true. */
  readonly redact?: boolean;
  /** Default bindings included in every record (component, version, etc.). */
  readonly base?: Record<string, unknown>;
}

export interface Logger {
  readonly level: LogLevel;
  child(bindings: Record<string, unknown>): Logger;
  trace(obj: object, msg?: string): void;
  trace(msg: string): void;
  debug(obj: object, msg?: string): void;
  debug(msg: string): void;
  info(obj: object, msg?: string): void;
  info(msg: string): void;
  warn(obj: object, msg?: string): void;
  warn(msg: string): void;
  error(obj: object, msg?: string): void;
  error(msg: string): void;
  fatal(obj: object, msg?: string): void;
  fatal(msg: string): void;
  flush(): Promise<void>;
}

// docs/15-observability-spec.md §4.5 — key-based redaction in addition to
// stream content redaction. Both layers run.
const PINO_REDACT_PATHS: readonly string[] = [
  "token",
  "DISCORD_TOKEN",
  "*.token",
  "*.password",
  "*.apiKey",
  "headers.authorization",
  "headers.cookie",
];

const DEFAULT_PLACEHOLDER = (p: RedactionPattern): string => `[REDACTED:${p.id}]`;

export function createRootLogger(opts: LoggerOptions): Logger {
  const envLevel = process.env.PI_VIA_DISCORD_LOG_LEVEL;
  const level: LogLevel =
    envLevel !== undefined && isLogLevel(envLevel) ? envLevel : (opts.level ?? "info");

  const fileStream = createRollingFileStream({
    filePath: opts.filePath,
    maxBytes: opts.rotationSize ?? 16 * 1024 * 1024,
    maxFiles: opts.rotationFiles ?? 5,
    mkdir: true,
  });

  let fileDestination: NodeJS.WritableStream = fileStream;
  if (opts.redact !== false) {
    const redactor = createStreamRedactor({
      patterns: compilePatterns(builtinPatterns),
      onCritical: "redact",
      placeholder: DEFAULT_PLACEHOLDER,
    });
    redactor.pipe(fileStream);
    fileDestination = redactor;
  }

  // Tee to stdout so an interactive operator sees logs immediately without
  // tailing the file. Set PI_VIA_DISCORD_LOG_QUIET=1 (or =true) to suppress.
  // The file always gets the same stream (durable record + rotation).
  //
  // stdout goes through a pretty-printer (one-line per record, colored
  // level, compact `k=v` fields) so the operator's terminal stays
  // scannable. PI_VIA_DISCORD_LOG_RAW=1 reverts to raw JSON on stdout for
  // operators piping into jq or log shippers.
  const quiet =
    process.env.PI_VIA_DISCORD_LOG_QUIET === "1" ||
    process.env.PI_VIA_DISCORD_LOG_QUIET?.toLowerCase() === "true";
  const rawStdout =
    process.env.PI_VIA_DISCORD_LOG_RAW === "1" ||
    process.env.PI_VIA_DISCORD_LOG_RAW?.toLowerCase() === "true";

  const stdoutStream = rawStdout ? process.stdout : createPrettyStdoutStream();

  const streams = quiet
    ? [{ level, stream: fileDestination }]
    : [
        { level, stream: fileDestination },
        { level, stream: stdoutStream },
      ];

  const pinoInstance = pino(
    {
      level,
      base: { v: 1, ...(opts.base ?? {}) },
      redact: {
        paths: [...PINO_REDACT_PATHS],
        censor: "[REDACTED:key]",
      },
      formatters: {
        level: (label) => ({ level: label }),
      },
    },
    pino.multistream(streams),
  );

  return wrapPino(pinoInstance);
}

function wrapPino(p: PinoLogger): Logger {
  const callLeveled = (
    method: (obj: object, msg?: string) => void,
    methodMsg: (msg: string) => void,
  ): ((a: object | string, b?: string) => void) => {
    return (a, b) => {
      if (typeof a === "string") methodMsg.call(p, a);
      else method.call(p, a, b);
    };
  };

  return {
    get level(): LogLevel {
      return p.level as LogLevel;
    },
    child: (bindings) => wrapPino(p.child(bindings)),
    trace: callLeveled(p.trace, p.trace) as Logger["trace"],
    debug: callLeveled(p.debug, p.debug) as Logger["debug"],
    info: callLeveled(p.info, p.info) as Logger["info"],
    warn: callLeveled(p.warn, p.warn) as Logger["warn"],
    error: callLeveled(p.error, p.error) as Logger["error"],
    fatal: callLeveled(p.fatal, p.fatal) as Logger["fatal"],
    flush: () =>
      new Promise((resolve) => {
        p.flush(() => resolve());
      }),
  };
}

function isLogLevel(value: string): value is LogLevel {
  return (
    value === "trace" ||
    value === "debug" ||
    value === "info" ||
    value === "warn" ||
    value === "error" ||
    value === "fatal"
  );
}

/**
 * Backwards-compatible no-op logger that satisfies the full Logger surface
 * (callers from M2 may still reach for the original minimal version).
 */
export function createNoopLogger(): Logger {
  return noopLogger;
}

const noopLogger: Logger = {
  level: "info",
  child: () => noopLogger,
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  flush: () => Promise.resolve(),
};
