import { type WriteStream, createWriteStream, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { Writable, type WritableOptions } from "node:stream";
import {
  type RedactionPattern,
  builtinPatterns,
  compilePatterns,
  createStreamRedactor,
} from "@pi-via-discord/redaction";
import pino from "pino";
import type { LogLevel, Logger } from "./logger.js";

const DEFAULT_SIZE_CAP_MB = 50;
const TRUNCATION_MARKER = "... truncated ...\n";

const DEFAULT_PLACEHOLDER = (p: RedactionPattern): string => `[REDACTED:${p.id}]`;

export interface CreateJobLoggerOptions {
  readonly parent: Logger;
  readonly jobId: string;
  readonly workspaceId: string;
  readonly logDir: string;
  readonly sizeCapMb?: number;
}

export interface JobLogger extends Logger {
  readonly jobId: string;
  readonly filePath: string;
  close(): Promise<void>;
}

/**
 * Size-capped per-job log writer. When `sizeCapMb` is exceeded the file is
 * truncated and restarted with a `... truncated ...` marker line. The
 * confirmed policy in docs/15-observability-spec.md §4.2 is to drop the trailing
 * tail rather than maintain a ring buffer of bytes.
 */
class RingBufferFileStream extends Writable {
  readonly #filePath: string;
  readonly #sizeCap: number;
  #current: WriteStream | null = null;
  #currentSize = 0;

  constructor(filePath: string, sizeCap: number, opts?: WritableOptions) {
    super(opts);
    this.#filePath = filePath;
    this.#sizeCap = sizeCap;
    this.#openAppend();
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    cb: (err?: Error | null) => void,
  ): void {
    const bytes = typeof chunk === "string" ? Buffer.byteLength(chunk, encoding) : chunk.length;

    if (this.#currentSize > 0 && this.#currentSize + bytes > this.#sizeCap) {
      this.#truncateAndRestart();
    }

    const writer = this.#current;
    if (writer === null) {
      cb(new Error("ring buffer stream: writer is closed"));
      return;
    }
    writer.write(chunk, encoding, (err) => {
      if (err) {
        cb(err);
        return;
      }
      this.#currentSize += bytes;
      cb();
    });
  }

  override _final(cb: (err?: Error | null) => void): void {
    if (this.#current === null) {
      cb();
      return;
    }
    this.#current.end(() => cb());
  }

  #openAppend(): void {
    let initialSize = 0;
    if (existsSync(this.#filePath)) {
      try {
        initialSize = statSync(this.#filePath).size;
      } catch {
        initialSize = 0;
      }
    }
    this.#currentSize = initialSize;
    this.#current = createWriteStream(this.#filePath, {
      flags: "a",
      encoding: "utf8",
    });
  }

  #truncateAndRestart(): void {
    if (this.#current !== null) {
      this.#current.end();
      this.#current = null;
    }
    this.#current = createWriteStream(this.#filePath, {
      flags: "w",
      encoding: "utf8",
    });
    this.#current.write(TRUNCATION_MARKER);
    this.#currentSize = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
  }
}

export function createJobLogger(opts: CreateJobLoggerOptions): JobLogger {
  const jobDir = path.join(opts.logDir, opts.workspaceId);
  mkdirSync(jobDir, { recursive: true });
  const filePath = path.join(jobDir, `${opts.jobId}.log`);

  const sizeCap = (opts.sizeCapMb ?? DEFAULT_SIZE_CAP_MB) * 1024 * 1024;
  const fileStream = new RingBufferFileStream(filePath, sizeCap);

  const redactor = createStreamRedactor({
    patterns: compilePatterns(builtinPatterns),
    onCritical: "redact",
    placeholder: DEFAULT_PLACEHOLDER,
  });
  redactor.pipe(fileStream);

  const pinoInstance = pino(
    {
      level: opts.parent.level,
      base: { v: 1, jobId: opts.jobId, workspaceId: opts.workspaceId },
      formatters: {
        level: (label) => ({ level: label }),
      },
    },
    redactor as unknown as pino.DestinationStream,
  );

  const callLeveled = (
    method: (obj: object, msg?: string) => void,
    methodMsg: (msg: string) => void,
  ): ((a: object | string, b?: string) => void) => {
    return (a, b) => {
      if (typeof a === "string") methodMsg.call(pinoInstance, a);
      else method.call(pinoInstance, a, b);
    };
  };

  const base: Logger = {
    get level(): LogLevel {
      return pinoInstance.level as LogLevel;
    },
    child: (bindings) => {
      const childPino = pinoInstance.child(bindings);
      // Child loggers share the destination so we just rebuild the same wrap.
      return wrapChild(childPino);
    },
    trace: callLeveled(pinoInstance.trace, pinoInstance.trace) as Logger["trace"],
    debug: callLeveled(pinoInstance.debug, pinoInstance.debug) as Logger["debug"],
    info: callLeveled(pinoInstance.info, pinoInstance.info) as Logger["info"],
    warn: callLeveled(pinoInstance.warn, pinoInstance.warn) as Logger["warn"],
    error: callLeveled(pinoInstance.error, pinoInstance.error) as Logger["error"],
    fatal: callLeveled(pinoInstance.fatal, pinoInstance.fatal) as Logger["fatal"],
    flush: () =>
      new Promise((resolve) => {
        pinoInstance.flush(() => resolve());
      }),
  };

  return {
    ...base,
    jobId: opts.jobId,
    filePath,
    close: async () => {
      await base.flush();
      await new Promise<void>((resolve) => {
        redactor.end(() => resolve());
      });
      await new Promise<void>((resolve) => {
        fileStream.end(() => resolve());
      });
    },
  };
}

function wrapChild(p: pino.Logger): Logger {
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
    child: (bindings) => wrapChild(p.child(bindings)),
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
