import {
  type WriteStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { Writable, type WritableOptions } from "node:stream";

export interface RollingFileStreamOptions {
  readonly filePath: string;
  /** Rotation threshold in bytes. */
  readonly maxBytes: number;
  /** Total file count to keep (current + rotated). Minimum 1. */
  readonly maxFiles: number;
  /** Create parent directories if missing. Default true. */
  readonly mkdir?: boolean;
}

/**
 * Size-based deterministic rotating file writer.
 *
 * Layout: `main.log`, `main.log.1`, …, `main.log.{maxFiles-1}`.
 * On rotation, oldest backup is deleted, intermediates are shifted up by one,
 * and the current file becomes `.1`. Best-effort on Windows rename collisions
 * (retry then fall through to stderr); see docs/15-observability-spec.md §4.2
 * and ADR-017.
 */
export class RollingFileStream extends Writable {
  readonly #filePath: string;
  readonly #maxBytes: number;
  readonly #maxFiles: number;
  #current: WriteStream | null = null;
  #currentSize = 0;

  constructor(opts: RollingFileStreamOptions, streamOpts?: WritableOptions) {
    super(streamOpts);
    this.#filePath = opts.filePath;
    this.#maxBytes = opts.maxBytes;
    this.#maxFiles = Math.max(1, opts.maxFiles);
    if (opts.mkdir !== false) {
      mkdirSync(path.dirname(this.#filePath), { recursive: true });
    }
    this.#openCurrent();
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    cb: (err?: Error | null) => void,
  ): void {
    const bytes = typeof chunk === "string" ? Buffer.byteLength(chunk, encoding) : chunk.length;

    if (this.#currentSize > 0 && this.#currentSize + bytes > this.#maxBytes && this.#maxFiles > 1) {
      try {
        this.#rotate();
      } catch (err) {
        process.stderr.write(
          `[observability] log rotation failed: ${
            err instanceof Error ? err.message : String(err)
          }\n`,
        );
      }
    }

    const writer = this.#current;
    if (writer === null) {
      cb(new Error("rolling file stream: current writer is closed"));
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

  #openCurrent(): void {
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

  #rotate(): void {
    const writer = this.#current;
    if (writer !== null) {
      // Best-effort sync close; pino writes line-at-a-time so any in-flight
      // chunk has already been flushed to the OS.
      writer.end();
      this.#current = null;
    }

    const lastIndex = this.#maxFiles - 1;
    const oldest = `${this.#filePath}.${lastIndex}`;
    if (existsSync(oldest)) {
      try {
        unlinkSync(oldest);
      } catch {
        /* best effort */
      }
    }
    for (let i = lastIndex - 1; i >= 1; i--) {
      const from = `${this.#filePath}.${i}`;
      const to = `${this.#filePath}.${i + 1}`;
      if (existsSync(from)) {
        if (!safeRenameSync(from, to)) {
          process.stderr.write(`[observability] failed to rotate ${from} → ${to}\n`);
        }
      }
    }
    if (existsSync(this.#filePath)) {
      if (!safeRenameSync(this.#filePath, `${this.#filePath}.1`)) {
        process.stderr.write(`[observability] failed to rotate ${this.#filePath} → .1\n`);
      }
    }
    this.#openCurrent();
  }
}

function safeRenameSync(from: string, to: string): boolean {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      renameSync(from, to);
      return true;
    } catch {
      if (attempt === 2) return false;
      const deadline = Date.now() + 50 * (attempt + 1);
      while (Date.now() < deadline) {
        // brief sync spin so virus scanners / file handle reclaim has a window
      }
    }
  }
  return false;
}

export function createRollingFileStream(opts: RollingFileStreamOptions): RollingFileStream {
  return new RollingFileStream(opts);
}
