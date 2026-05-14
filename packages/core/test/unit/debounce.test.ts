import type { Config } from "@pi-via-discord/config";
import { createNoopLogger } from "@pi-via-discord/observability";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDebounceWindow,
  type DebounceBatch,
} from "../../src/message-pipeline/index.js";

function configWith(opts: {
  debounceMs?: number;
  maxBatchMessages?: number;
  maxBatchChars?: number;
}): Config {
  const cfg = {
    message: {
      debounceMs: opts.debounceMs ?? 100,
      maxBatchMessages: opts.maxBatchMessages ?? 5,
      maxBatchChars: opts.maxBatchChars ?? 1000,
    },
  } as unknown as Config;
  return cfg;
}

describe("DebounceWindow", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flushes after debounceMs idle", async () => {
    const w = createDebounceWindow({
      config: configWith({ debounceMs: 200 }),
      logger: createNoopLogger(),
    });
    const batches: DebounceBatch[] = [];
    w.add({
      threadId: "t-1",
      messageId: "m-1",
      authorId: "u-m-1",
      content: "hello",
      receivedAt: Date.now(),
      onFlush: async (b) => {
        batches.push(b);
      },
    });
    expect(w.stats().activeWindows).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.reason).toBe("timeout");
    expect(batches[0]?.messageIds).toEqual(["m-1"]);
  });

  it("merges multiple messages within window", async () => {
    const w = createDebounceWindow({
      config: configWith({ debounceMs: 200 }),
      logger: createNoopLogger(),
    });
    const batches: DebounceBatch[] = [];
    const onFlush = async (b: DebounceBatch) => {
      batches.push(b);
    };
    w.add({
      threadId: "t-1",
      messageId: "m-1",
      authorId: "u-m-1",
      content: "a",
      receivedAt: Date.now(),
      onFlush,
    });
    await vi.advanceTimersByTimeAsync(50);
    w.add({
      threadId: "t-1",
      messageId: "m-2",
      authorId: "u-m-2",
      content: "b",
      receivedAt: Date.now(),
      onFlush,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.messageIds).toEqual(["m-1", "m-2"]);
    expect(batches[0]?.combinedContent).toBe("a\n\nb");
  });

  it("flushes on size_limit when maxBatchMessages reached", async () => {
    const w = createDebounceWindow({
      config: configWith({ debounceMs: 10_000, maxBatchMessages: 2 }),
      logger: createNoopLogger(),
    });
    const batches: DebounceBatch[] = [];
    const onFlush = async (b: DebounceBatch) => {
      batches.push(b);
    };
    w.add({
      threadId: "t",
      messageId: "1",
      authorId: "u-1",
      content: "x",
      receivedAt: Date.now(),
      onFlush,
    });
    w.add({
      threadId: "t",
      messageId: "2",
      authorId: "u-2",
      content: "y",
      receivedAt: Date.now(),
      onFlush,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.reason).toBe("size_limit");
  });

  it("removeMessage drops a pending entry without flushing", async () => {
    const w = createDebounceWindow({
      config: configWith({ debounceMs: 100 }),
      logger: createNoopLogger(),
    });
    const batches: DebounceBatch[] = [];
    w.add({
      threadId: "t",
      messageId: "m-1",
      authorId: "u-m-1",
      content: "x",
      receivedAt: Date.now(),
      onFlush: async (b) => {
        batches.push(b);
      },
    });
    expect(w.removeMessage("t", "m-1")).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(batches).toHaveLength(0);
    expect(w.stats().activeWindows).toBe(0);
  });

  it("flushNow flushes immediately", async () => {
    const w = createDebounceWindow({
      config: configWith({ debounceMs: 10_000 }),
      logger: createNoopLogger(),
    });
    const batches: DebounceBatch[] = [];
    w.add({
      threadId: "t",
      messageId: "m-1",
      authorId: "u-m-1",
      content: "x",
      receivedAt: Date.now(),
      onFlush: async (b) => {
        batches.push(b);
      },
    });
    await w.flushNow("t", "control_arrived");
    expect(batches).toHaveLength(1);
    expect(batches[0]?.reason).toBe("control_arrived");
  });
});
