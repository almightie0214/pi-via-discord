import { describe, expect, it } from "vitest";
import { createAdapter } from "../../src/index.js";

describe("path utilities", () => {
  it("normalizeRepoPath uppercases drive letter on Windows", () => {
    const adapter = createAdapter("win32");
    expect(adapter.normalizeRepoPath("c:\\users\\foo")).toBe("C:\\users\\foo");
  });

  it("pathsEqual is case-insensitive on Windows", () => {
    const adapter = createAdapter("win32");
    expect(adapter.pathsEqual("C:\\Users\\Foo", "c:\\users\\foo")).toBe(true);
  });

  it("pathsEqual is case-sensitive on Linux", () => {
    const adapter = createAdapter("linux");
    expect(adapter.pathsEqual("/home/foo", "/home/FOO")).toBe(false);
  });

  it("pathsEqual normalizes NFC and case on darwin", () => {
    const adapter = createAdapter("darwin");
    expect(adapter.pathsEqual("/Users/Foo", "/Users/foo")).toBe(true);
  });

  it("toLongPathIfNeeded prepends \\\\?\\ when path >= 240 chars on Windows", () => {
    const adapter = createAdapter("win32");
    const longPath = `C:\\${"a".repeat(250)}`;
    const result = adapter.toLongPathIfNeeded(longPath);
    expect(result.startsWith("\\\\?\\")).toBe(true);
  });

  it("toLongPathIfNeeded leaves UNC paths alone but uses ?\\UNC form", () => {
    const adapter = createAdapter("win32");
    const uncPath = `\\\\server\\share\\${"a".repeat(250)}`;
    const result = adapter.toLongPathIfNeeded(uncPath);
    expect(result.startsWith("\\\\?\\UNC\\")).toBe(true);
  });

  it("toLongPathIfNeeded is no-op below 240 chars", () => {
    const adapter = createAdapter("win32");
    const shortPath = "C:\\users\\foo";
    expect(adapter.toLongPathIfNeeded(shortPath)).toBe("C:\\users\\foo");
  });

  it("toLongPathIfNeeded is no-op on POSIX", () => {
    const adapter = createAdapter("linux");
    const longPath = `/very/${"a".repeat(250)}`;
    expect(adapter.toLongPathIfNeeded(longPath)).toBe(longPath);
  });

  it("toPosixPath converts backslashes on Windows", () => {
    const adapter = createAdapter("win32");
    expect(adapter.toPosixPath("C:\\users\\foo")).toBe("C:/users/foo");
  });

  it("toPosixPath is identity on POSIX", () => {
    const adapter = createAdapter("linux");
    expect(adapter.toPosixPath("/home/foo")).toBe("/home/foo");
  });
});
