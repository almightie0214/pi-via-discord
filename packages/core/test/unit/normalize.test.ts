import { describe, expect, it } from "vitest";
import { normalizeOriginUrl } from "../../src/index.js";

describe("normalizeOriginUrl", () => {
  it("strips trailing .git", () => {
    expect(normalizeOriginUrl("https://github.com/user/repo.git")).toBe(
      "https://github.com/user/repo",
    );
  });

  it("strips trailing slashes", () => {
    expect(normalizeOriginUrl("https://github.com/user/repo/")).toBe(
      "https://github.com/user/repo",
    );
  });

  it("converts SSH alias to ssh:// form", () => {
    expect(normalizeOriginUrl("git@github.com:user/repo.git")).toBe(
      "ssh://git@github.com/user/repo",
    );
  });

  it("lowercases the host of protocol URLs", () => {
    expect(normalizeOriginUrl("https://GitHub.COM/user/Repo")).toBe(
      "https://github.com/user/Repo",
    );
  });

  it("leaves explicit ssh:// URLs canonicalized", () => {
    expect(normalizeOriginUrl("ssh://git@github.com/user/repo.git")).toBe(
      "ssh://git@github.com/user/repo",
    );
  });

  it("idempotent on already-normalized URL", () => {
    const url = "https://github.com/user/repo";
    expect(normalizeOriginUrl(url)).toBe(url);
  });

  it("preserves path case while lowercasing host", () => {
    expect(normalizeOriginUrl("https://GitHub.COM/UserName/RepoName")).toBe(
      "https://github.com/UserName/RepoName",
    );
  });
});
