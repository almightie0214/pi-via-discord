import { createNoopLogger } from "@pi-via-discord/observability";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWatchdog } from "../../src/job-runtime/index.js";

describe("Watchdog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires onIdleTimeout when no activity arrives within idleMs", async () => {
    const watchdog = createWatchdog({
      logger: createNoopLogger(),
      tickIntervalMs: 50,
    });
    let idle = 0;
    let hard = 0;
    watchdog.arm({
      jobId: "j-1",
      idleMs: 200,
      hardMs: 10_000,
      onIdleTimeout: () => {
        idle += 1;
      },
      onHardTimeout: () => {
        hard += 1;
      },
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(idle).toBe(1);
    expect(hard).toBe(0);
    expect(watchdog.stats().armed).toBe(0);
  });

  it("notifyActivity resets the idle timer", async () => {
    const watchdog = createWatchdog({
      logger: createNoopLogger(),
      tickIntervalMs: 50,
    });
    let idle = 0;
    watchdog.arm({
      jobId: "j-1",
      idleMs: 300,
      hardMs: 10_000,
      onIdleTimeout: () => {
        idle += 1;
      },
      onHardTimeout: () => {},
    });
    await vi.advanceTimersByTimeAsync(200);
    watchdog.notifyActivity("j-1");
    await vi.advanceTimersByTimeAsync(200);
    expect(idle).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(idle).toBe(1);
  });

  it("fires onHardTimeout when total time exceeds hardMs even with activity", async () => {
    const watchdog = createWatchdog({
      logger: createNoopLogger(),
      tickIntervalMs: 50,
    });
    let hard = 0;
    watchdog.arm({
      jobId: "j-1",
      idleMs: 10_000,
      hardMs: 500,
      onIdleTimeout: () => {},
      onHardTimeout: () => {
        hard += 1;
      },
    });
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(100);
      watchdog.notifyActivity("j-1");
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(hard).toBe(1);
  });

  it("disarm cancels pending timers", async () => {
    const watchdog = createWatchdog({
      logger: createNoopLogger(),
      tickIntervalMs: 50,
    });
    let fired = 0;
    watchdog.arm({
      jobId: "j-1",
      idleMs: 200,
      hardMs: 1_000,
      onIdleTimeout: () => {
        fired += 1;
      },
      onHardTimeout: () => {
        fired += 1;
      },
    });
    watchdog.disarm("j-1");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fired).toBe(0);
    expect(watchdog.stats().armed).toBe(0);
  });

  it("arming the same jobId twice replaces the previous timer", async () => {
    const watchdog = createWatchdog({
      logger: createNoopLogger(),
      tickIntervalMs: 50,
    });
    let firstFired = 0;
    let secondFired = 0;
    watchdog.arm({
      jobId: "j-1",
      idleMs: 200,
      hardMs: 1_000,
      onIdleTimeout: () => {
        firstFired += 1;
      },
      onHardTimeout: () => {},
    });
    await vi.advanceTimersByTimeAsync(50);
    watchdog.arm({
      jobId: "j-1",
      idleMs: 500,
      hardMs: 1_000,
      onIdleTimeout: () => {
        secondFired += 1;
      },
      onHardTimeout: () => {},
    });
    await vi.advanceTimersByTimeAsync(700);
    expect(firstFired).toBe(0);
    expect(secondFired).toBe(1);
  });

  it("stats reports idleResets", async () => {
    const watchdog = createWatchdog({
      logger: createNoopLogger(),
      tickIntervalMs: 50,
    });
    watchdog.arm({
      jobId: "j-1",
      idleMs: 1_000,
      hardMs: 5_000,
      onIdleTimeout: () => {},
      onHardTimeout: () => {},
    });
    watchdog.notifyActivity("j-1");
    watchdog.notifyActivity("j-1");
    watchdog.notifyActivity("j-1");
    expect(watchdog.stats().idleResets).toBe(3);
  });
});
