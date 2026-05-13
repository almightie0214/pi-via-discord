import { describe, expect, it } from "vitest";
import {
  computeActionFingerprint,
  normalizeArgsForFingerprint,
} from "../../src/approval/index.js";

describe("normalizeArgsForFingerprint", () => {
  it("sorts object keys", () => {
    const out = normalizeArgsForFingerprint({ b: 1, a: 2 });
    expect(Object.keys(out)).toEqual(["a", "b"]);
  });

  it("trims and collapses whitespace inside string values", () => {
    const out = normalizeArgsForFingerprint({
      command: "  ls    -la   /tmp  ",
    });
    expect(out.command).toBe("ls -la /tmp");
  });

  it("recursively normalizes nested objects", () => {
    const out = normalizeArgsForFingerprint({
      nested: { b: " x ", a: 1 },
    });
    expect(out).toEqual({ nested: { a: 1, b: "x" } });
  });

  it("treats undefined and null identically", () => {
    expect(normalizeArgsForFingerprint({ x: null })).toEqual({ x: null });
    expect(
      normalizeArgsForFingerprint({ x: undefined as unknown as null }),
    ).toEqual({ x: null });
  });
});

describe("computeActionFingerprint", () => {
  it("is deterministic for the same input", () => {
    const a = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "git.push",
      normalizedArgs: { branch: "main", remote: "origin" },
      targetRef: "main",
      risk: "high",
    });
    const b = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "git.push",
      normalizedArgs: { branch: "main", remote: "origin" },
      targetRef: "main",
      risk: "high",
    });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is stable across key ordering changes", () => {
    const a = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "git.push",
      normalizedArgs: { remote: "origin", branch: "main" },
      targetRef: "main",
      risk: "high",
    });
    const b = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "git.push",
      normalizedArgs: { branch: "main", remote: "origin" },
      targetRef: "main",
      risk: "high",
    });
    expect(a.fingerprint).toBe(b.fingerprint);
  });

  it("is stable across whitespace variations inside string args", () => {
    const a = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "bash",
      normalizedArgs: { command: "git push origin main" },
      targetRef: null,
      risk: "medium",
    });
    const b = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "bash",
      normalizedArgs: { command: "  git   push  origin   main  " },
      targetRef: null,
      risk: "medium",
    });
    expect(a.fingerprint).toBe(b.fingerprint);
  });

  it("differs when risk changes", () => {
    const a = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "git.push",
      normalizedArgs: { branch: "main" },
      targetRef: "main",
      risk: "high",
    });
    const b = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "git.push",
      normalizedArgs: { branch: "main" },
      targetRef: "main",
      risk: "critical",
    });
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it("differs when targetRef changes", () => {
    const a = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "git.push",
      normalizedArgs: {},
      targetRef: "main",
      risk: "high",
    });
    const b = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "git.push",
      normalizedArgs: {},
      targetRef: "feature/x",
      risk: "high",
    });
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it("differs when args change semantically", () => {
    const a = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "bash",
      normalizedArgs: { command: "rm -rf /tmp/a" },
      targetRef: null,
      risk: "critical",
    });
    const b = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "bash",
      normalizedArgs: { command: "rm -rf /tmp/b" },
      targetRef: null,
      risk: "critical",
    });
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it("normalizedJson captures the canonical shape", () => {
    const a = computeActionFingerprint({
      workspaceId: "ws-1",
      action: "git.push",
      normalizedArgs: { branch: "main" },
      targetRef: "main",
      risk: "high",
    });
    const parsed = JSON.parse(a.normalizedJson) as Record<string, unknown>;
    expect(parsed.workspaceId).toBe("ws-1");
    expect(parsed.action).toBe("git.push");
    expect(parsed.risk).toBe("high");
  });
});
