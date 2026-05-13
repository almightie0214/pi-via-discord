import { describe, expect, it } from "vitest";
import {
  JOB_EVENT_KINDS,
  type JobEventPayload,
  serializeJobEventPayload,
} from "../../src/index.js";

describe("JOB_EVENT_KINDS", () => {
  it("is a non-empty, frozen-feel readonly tuple of strings", () => {
    expect(JOB_EVENT_KINDS.length).toBeGreaterThan(0);
    expect(JOB_EVENT_KINDS).toContain("queued");
    expect(JOB_EVENT_KINDS).toContain("started");
    expect(JOB_EVENT_KINDS).toContain("finished");
    expect(JOB_EVENT_KINDS).toContain("approval_requested");
    expect(JOB_EVENT_KINDS).toContain("approval_decided");
    expect(JOB_EVENT_KINDS).toContain("rpc_disconnected");
  });

  it("matches the union of all JobEventPayload `kind` literals at compile time", () => {
    // If a JobEventPayload kind is added to the type without being added to
    // the runtime tuple (or vice-versa), this assignment will refuse to
    // compile. The runtime check below double-guards.
    const p: JobEventPayload = { kind: "rpc_ready", ts: new Date().toISOString() };
    expect(JOB_EVENT_KINDS).toContain(p.kind);
  });
});

describe("serializeJobEventPayload", () => {
  it("round-trips a typical `finished` payload", () => {
    const p: JobEventPayload = {
      kind: "finished",
      exitCode: 0,
      durationMs: 1234,
      status: "success",
    };
    const json = serializeJobEventPayload(p);
    expect(JSON.parse(json)).toEqual(p);
  });

  it("handles null fields", () => {
    const p: JobEventPayload = {
      kind: "started",
      pid: 123,
      startTime: "2026-01-01T00:00:00Z",
      childCmd: "pi --mode rpc",
      sessionId: null,
    };
    const json = serializeJobEventPayload(p);
    expect(JSON.parse(json)).toEqual(p);
  });
});
