import { readFileSync } from "node:fs";
import path from "node:path";
import { createNoopLogger } from "@pi-via-discord/observability";
import { describe, expect, it } from "vitest";
import {
  PiRpcProtocolError,
  RpcReader,
} from "../../src/job-runtime/index.js";

interface FrameFixture {
  readonly id: string;
  readonly input?: string;
  readonly chunks?: readonly string[];
  readonly inputGenerator?: { byteLength: number };
  readonly expected: {
    readonly event?: string;
    readonly error?: "FrameParseError" | "FrameTooLarge";
    readonly fatalScope?: "runtime_session" | "frame_only";
    readonly jobTerminalStatus?: "failed" | "timed_out";
    readonly stopChild?: boolean;
    readonly botProcessContinues?: boolean;
  } & Record<string, unknown>;
}

function loadFixtures(): FrameFixture[] {
  const p = path.resolve(
    process.cwd(),
    "test/fixtures/spec-owned/pi-runtime-frames.jsonl",
  );
  return readFileSync(p, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as FrameFixture);
}

describe("RpcReader — spec-owned pi-runtime-frames fixtures (DCR-002)", () => {
  const fixtures = loadFixtures();

  it("loads at least 6 fixture rows", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(6);
  });

  for (const fix of fixtures) {
    it(`${fix.id}`, () => {
      const reader = new RpcReader({ logger: createNoopLogger() });
      const frames: Record<string, unknown>[] = [];
      const errors: Error[] = [];
      reader.on("frame", (f: Record<string, unknown>) => frames.push(f));
      reader.on("error", (err: Error) => errors.push(err));

      const isErrorCase = fix.expected.error !== undefined;
      if (isErrorCase) {
        // DCR-002: every error fixture must declare runtime_session fatal
        // scope, jobTerminalStatus=failed, stopChild=true, and
        // botProcessContinues=true.
        expect(fix.expected.fatalScope).toBe("runtime_session");
        expect(fix.expected.jobTerminalStatus).toBe("failed");
        expect(fix.expected.stopChild).toBe(true);
        expect(fix.expected.botProcessContinues).toBe(true);
      }

      if (fix.expected.error === "FrameTooLarge") {
        const size = fix.inputGenerator?.byteLength ?? 0;
        const huge = Buffer.alloc(size, 0x78);
        reader.feed(huge);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toBeInstanceOf(PiRpcProtocolError);
        expect(reader.isFailed()).toBe(true);
        return;
      }

      const pieces: string[] =
        fix.chunks !== undefined
          ? [...fix.chunks]
          : fix.input !== undefined
            ? [fix.input]
            : [];
      for (const piece of pieces) {
        reader.feed(Buffer.from(piece, "utf8"));
      }

      if (fix.expected.error === "FrameParseError") {
        expect(errors).toHaveLength(1);
        expect(errors[0]).toBeInstanceOf(PiRpcProtocolError);
        expect(frames).toHaveLength(0);
        expect(reader.isFailed()).toBe(true);
        return;
      }

      expect(frames).toHaveLength(1);
      const frame = frames[0] as Record<string, unknown>;
      if (typeof fix.expected.event === "string") {
        expect(frame.type).toBe(fix.expected.event);
      }
      for (const [key, value] of Object.entries(fix.expected)) {
        if (key === "event") continue;
        if (
          key === "error" ||
          key === "fatalScope" ||
          key === "jobTerminalStatus" ||
          key === "stopChild" ||
          key === "botProcessContinues"
        ) {
          continue;
        }
        expect(frame[key], `${fix.id}.${key}`).toBe(value);
      }
    });
  }
});

describe("RpcReader — chunk boundary and U+2028 safety", () => {
  it("merges fragmented chunks into a single frame", () => {
    const reader = new RpcReader({ logger: createNoopLogger() });
    const frames: Record<string, unknown>[] = [];
    reader.on("frame", (f: Record<string, unknown>) => frames.push(f));
    const json = `{"type":"event","value":42}\n`;
    for (const ch of json) {
      reader.feed(Buffer.from(ch, "utf8"));
    }
    expect(frames).toHaveLength(1);
    expect(frames[0]?.value).toBe(42);
  });

  it("does NOT treat U+2028 as a frame boundary", () => {
    const reader = new RpcReader({ logger: createNoopLogger() });
    const frames: Record<string, unknown>[] = [];
    const errors: Error[] = [];
    reader.on("frame", (f: Record<string, unknown>) => frames.push(f));
    reader.on("error", (e: Error) => errors.push(e));
    const json = `{"type":"text","content":"a b"}\n`;
    reader.feed(Buffer.from(json, "utf8"));
    expect(errors).toHaveLength(0);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.content).toBe("a b");
  });

  it("does NOT treat U+2029 as a frame boundary", () => {
    const reader = new RpcReader({ logger: createNoopLogger() });
    const frames: Record<string, unknown>[] = [];
    reader.on("frame", (f: Record<string, unknown>) => frames.push(f));
    const json = `{"type":"text","content":"a b"}\n`;
    reader.feed(Buffer.from(json, "utf8"));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.content).toBe("a b");
  });

  it("tolerates CRLF line endings", () => {
    const reader = new RpcReader({ logger: createNoopLogger() });
    const frames: Record<string, unknown>[] = [];
    reader.on("frame", (f: Record<string, unknown>) => frames.push(f));
    reader.feed(Buffer.from(`{"type":"event"}\r\n`, "utf8"));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.type).toBe("event");
  });

  it("ignores empty lines", () => {
    const reader = new RpcReader({ logger: createNoopLogger() });
    const frames: Record<string, unknown>[] = [];
    reader.on("frame", (f: Record<string, unknown>) => frames.push(f));
    reader.feed(Buffer.from(`\n\n{"type":"event"}\n\n`, "utf8"));
    expect(frames).toHaveLength(1);
  });

  it("DCR-002: malformed JSON is fatal — no further frames processed", () => {
    const reader = new RpcReader({ logger: createNoopLogger() });
    const frames: Record<string, unknown>[] = [];
    const errors: Error[] = [];
    reader.on("frame", (f: Record<string, unknown>) => frames.push(f));
    reader.on("error", (e: Error) => errors.push(e));
    // After the bad line the reader must NOT emit any subsequent frame.
    reader.feed(
      Buffer.from(`bad-json\n{"type":"ok","seq":1}\n`, "utf8"),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(PiRpcProtocolError);
    expect(frames).toHaveLength(0);
    expect(reader.isFailed()).toBe(true);

    // Subsequent feed() calls are no-ops.
    reader.feed(Buffer.from(`{"type":"ok","seq":2}\n`, "utf8"));
    expect(frames).toHaveLength(0);
  });

  it("end() warns on trailing partial frame but does not throw", () => {
    const reader = new RpcReader({ logger: createNoopLogger() });
    reader.feed(Buffer.from(`{"partial":true`, "utf8"));
    expect(() => reader.end()).not.toThrow();
  });
});
