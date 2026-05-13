import { describe, expect, it } from "vitest";
import { createProtectedBranchChecker } from "../../src/index.js";

describe("createProtectedBranchChecker", () => {
  it("matches branch globs", () => {
    const c = createProtectedBranchChecker({
      protectedBranches: ["main", "release/*"],
      policy: "block",
    });
    expect(c.isProtected("main")).toBe(true);
    expect(c.isProtected("release/1.0")).toBe(true);
    expect(c.isProtected("feature/x")).toBe(false);
  });

  it("blocks destructive ops on protected branches with policy=block", () => {
    const c = createProtectedBranchChecker({
      protectedBranches: ["main"],
      policy: "block",
    });
    expect(c.decide({ action: "push", targetBranch: "main" })).toEqual({
      allowed: false,
      reason: "blocked_unconditional",
    });
  });

  it("requires approval with policy=block_with_override", () => {
    const c = createProtectedBranchChecker({
      protectedBranches: ["main"],
      policy: "block_with_override",
    });
    expect(c.decide({ action: "force_push", targetBranch: "main" })).toEqual({
      allowed: "approval_required",
      reason: "block_with_override",
    });
  });

  it("allows ops on non-protected branches", () => {
    const c = createProtectedBranchChecker({
      protectedBranches: ["main"],
      policy: "block",
    });
    expect(c.decide({ action: "push", targetBranch: "feature/x" })).toEqual({
      allowed: true,
    });
  });

  it("allows non-destructive actions even on protected branches", () => {
    const c = createProtectedBranchChecker({
      protectedBranches: ["main"],
      policy: "block",
    });
    expect(
      c.decide({
        action: "branch_delete" as never,
        targetBranch: "feature/x",
      }),
    ).toEqual({ allowed: true });
  });

  it("matchedGlobs returns all matching patterns", () => {
    const c = createProtectedBranchChecker({
      protectedBranches: ["main", "release/*", "release/1.*"],
      policy: "block",
    });
    expect(c.matchedGlobs("release/1.5")).toEqual(["release/*", "release/1.*"]);
  });
});
