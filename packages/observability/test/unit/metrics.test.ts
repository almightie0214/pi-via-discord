import { describe, expect, it } from "vitest";
import { createMetricsRegistry } from "../../src/index.js";

describe("createMetricsRegistry — counters", () => {
  it("increments by 1 by default", () => {
    const reg = createMetricsRegistry();
    const c = reg.counter("inbox.messages_total", { lane: "control" });
    c.inc();
    c.inc();
    expect(c.value()).toBe(2);
  });

  it("supports custom increments", () => {
    const reg = createMetricsRegistry();
    const c = reg.counter("bytes_total");
    c.inc(100);
    c.inc(50);
    expect(c.value()).toBe(150);
  });

  it("isolates counters by label set", () => {
    const reg = createMetricsRegistry();
    const a = reg.counter("jobs.finished_total", { status: "success" });
    const b = reg.counter("jobs.finished_total", { status: "failed" });
    a.inc();
    a.inc();
    b.inc();
    expect(a.value()).toBe(2);
    expect(b.value()).toBe(1);
  });
});

describe("createMetricsRegistry — gauge", () => {
  it("overwrites the previous value", () => {
    const reg = createMetricsRegistry();
    reg.gauge("workspaces.active", 5);
    reg.gauge("workspaces.active", 7);
    const snap = reg.snapshot();
    const row = snap.gauges["workspaces.active"];
    expect(row?.value).toBe(7);
  });
});

describe("createMetricsRegistry — histogram", () => {
  it("tracks count, sum, min, max accurately", () => {
    const reg = createMetricsRegistry();
    for (const v of [10, 20, 30, 40, 50]) reg.histogram("job.duration_ms", v);
    const snap = reg.snapshot();
    const row = snap.histograms["job.duration_ms"];
    expect(row?.count).toBe(5);
    expect(row?.sum).toBe(150);
    expect(row?.min).toBe(10);
    expect(row?.max).toBe(50);
  });

  it("produces sensible p50 / p95 quantiles for a known distribution", () => {
    const reg = createMetricsRegistry();
    for (let i = 1; i <= 100; i++) reg.histogram("h", i);
    const snap = reg.snapshot();
    const row = snap.histograms.h;
    expect(row?.buckets.p50).toBeGreaterThanOrEqual(40);
    expect(row?.buckets.p50).toBeLessThanOrEqual(60);
    expect(row?.buckets.p95).toBeGreaterThanOrEqual(90);
  });
});

describe("createMetricsRegistry — reset", () => {
  it("clears all metrics", () => {
    const reg = createMetricsRegistry();
    reg.counter("c").inc();
    reg.gauge("g", 1);
    reg.histogram("h", 1);
    reg.reset();
    const snap = reg.snapshot();
    expect(Object.keys(snap.counters)).toHaveLength(0);
    expect(Object.keys(snap.gauges)).toHaveLength(0);
    expect(Object.keys(snap.histograms)).toHaveLength(0);
  });
});
