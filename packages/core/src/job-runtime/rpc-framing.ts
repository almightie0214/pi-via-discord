// docs/07-job-runtime-spec.md §4.2 + DCR-002.
//
// LF-delimited JSONL framer. Spec invariants:
//   - LF only (0x0a). CRLF tolerated by stripping trailing CR.
//   - U+2028 / U+2029 inside JSON do NOT split frames (this is why Node's
//     `readline` is forbidden — it treats those as line terminators).
//   - maxFrameBytes default 16 MiB (16 * 1024 * 1024).
//   - JSON.parse failure on a single line is FATAL to the pi runtime session
//     (DCR-002): emit `error` with PiRpcProtocolError, discard buffer, stop
//     processing. The PiRpcClient / JobDispatcher then escalates to child
//     stop + job=failed.

import { EventEmitter } from "node:events";
import type { Logger } from "@pi-via-discord/observability";
import { PiRpcProtocolError } from "./errors.js";

const LF = 0x0a;
const CR = 0x0d;
const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

export interface RpcReaderOptions {
  readonly maxFrameBytes?: number;
  readonly logger: Logger;
}

export class RpcReader extends EventEmitter {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxFrameBytes: number;
  private readonly logger: Logger;
  private failed = false;

  constructor(opts: RpcReaderOptions) {
    super();
    this.maxFrameBytes = opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.logger = opts.logger;
  }

  feed(chunk: Buffer): void {
    if (chunk.length === 0 || this.failed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);

    for (;;) {
      const lfIndex = this.buffer.indexOf(LF);
      if (lfIndex === -1) {
        if (this.buffer.length > this.maxFrameBytes) {
          this.fail(
            new PiRpcProtocolError(
              `frame exceeds maxFrameBytes (${this.maxFrameBytes}) without LF`,
            ),
          );
          return;
        }
        return;
      }

      const lineBytes = this.buffer.subarray(0, lfIndex);
      this.buffer = this.buffer.subarray(lfIndex + 1);

      // Strip trailing CR (CRLF → LF-only). pi is spec'd LF-only but be safe.
      const cleanBytes =
        lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === CR
          ? lineBytes.subarray(0, lineBytes.length - 1)
          : lineBytes;

      if (cleanBytes.length === 0) continue;

      const line = cleanBytes.toString("utf8");

      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch (err) {
        this.logger.warn({ linePreview: line.slice(0, 200) }, "rpc parse failed (fatal — DCR-002)");
        this.fail(new PiRpcProtocolError(`malformed JSON frame: ${err}`));
        return;
      }

      this.emit("frame", frame);
    }
  }

  end(): void {
    if (this.buffer.length > 0) {
      this.logger.warn({ tailBytes: this.buffer.length }, "rpc stream ended with partial frame");
      this.buffer = Buffer.alloc(0);
    }
  }

  /** Once failed the reader is dead — no further frames are emitted. */
  isFailed(): boolean {
    return this.failed;
  }

  private fail(err: PiRpcProtocolError): void {
    this.failed = true;
    this.buffer = Buffer.alloc(0);
    this.emit("error", err);
  }
}

export interface RpcWriterOptions {
  readonly stream: NodeJS.WritableStream;
  readonly logger: Logger;
}

export class RpcWriter {
  private readonly stream: NodeJS.WritableStream;
  private readonly logger: Logger;
  private closed = false;

  constructor(opts: RpcWriterOptions) {
    this.stream = opts.stream;
    this.logger = opts.logger;
    // Watch the underlying pipe — when pi exits, Node destroys subprocess.stdin
    // and any subsequent write throws ERR_STREAM_DESTROYED. We mark ourselves
    // closed proactively so send() throws synchronously (the caller's catch
    // then rejects the pending RPC promise immediately, instead of letting
    // the 5s call timeout fire).
    const markClosed = (): void => {
      this.closed = true;
    };
    this.stream.once("close", markClosed);
    this.stream.once("finish", markClosed);
    this.stream.once("error", markClosed);
  }

  send(frame: object): void {
    if (this.closed) {
      throw new PiRpcProtocolError("rpc send after writer close");
    }
    const line = `${JSON.stringify(frame)}\n`;
    try {
      this.stream.write(line);
    } catch (err) {
      this.closed = true;
      throw err instanceof Error ? err : new PiRpcProtocolError(`stream.write failed: ${err}`);
    }
  }

  end(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.stream.end();
    } catch (err) {
      this.logger.warn({ err }, "rpc writer end failed");
    }
  }

  isClosed(): boolean {
    return this.closed;
  }
}
