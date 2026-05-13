import { describe, expect, it } from "vitest";
import { makeBranchName, normalizeBranchSlug } from "../../src/index.js";

describe("normalizeBranchSlug", () => {
  it("lowercases ASCII and collapses whitespace to dashes", () => {
    expect(normalizeBranchSlug("My Feature")).toBe("my-feature");
  });

  it("strips git-forbidden punctuation characters", () => {
    const out = normalizeBranchSlug("foo:bar*baz?qux~quux^corge[grault\\garply");
    expect(out).not.toMatch(/[:*?~^[\\]/);
    expect(out).toContain("foo-bar-baz-qux-quux-corge-grault-garply");
  });

  it("strips control characters", () => {
    expect(normalizeBranchSlug("abcd")).toBe("a-b-c-d");
  });

  it("preserves characters that are git-legal even if exotic", () => {
    expect(normalizeBranchSlug("ok!name")).toBe("ok!name");
    expect(normalizeBranchSlug("under_score")).toBe("under_score");
  });

  it("falls back to 'task' when input drops to empty", () => {
    expect(normalizeBranchSlug("한글 작업")).toBe("task");
    expect(normalizeBranchSlug(" .. ~ ")).toBe("task");
  });

  it("trims trailing dashes after collapsing", () => {
    expect(normalizeBranchSlug("trailing-dashes--")).toBe("trailing-dashes");
  });

  it("truncates to 50 characters", () => {
    const long = "x".repeat(80);
    const out = normalizeBranchSlug(long);
    expect(out.length).toBeLessThanOrEqual(50);
  });

  it("does not end with a dash after truncation", () => {
    const seed = `${"a".repeat(49)}-extra`;
    const out = normalizeBranchSlug(seed);
    expect(out.endsWith("-")).toBe(false);
  });
});

describe("makeBranchName", () => {
  it("composes the discord/<threadId>-<slug> shape", () => {
    expect(makeBranchName("123", "fix-login")).toBe("discord/123-fix-login");
  });

  it("normalizes the slug component", () => {
    expect(makeBranchName("123", "Bad Slug")).toBe("discord/123-bad-slug");
  });

  it("uses 'task' fallback for non-ASCII input", () => {
    expect(makeBranchName("999", "한글")).toBe("discord/999-task");
  });
});
