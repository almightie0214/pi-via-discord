import { existsSync } from "node:fs";
import type { Config } from "@pi-via-discord/config";
import { type CommitAuthorBuilder, createCommitAuthorBuilder } from "@pi-via-discord/git";
import type { BuildEnvOptions, PlatformAdapter } from "@pi-via-discord/platform";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", () => ({ existsSync: vi.fn() }));
beforeEach(() => vi.mocked(existsSync).mockReturnValue(false));
import { CHILD_ENV_BLOCK_PATTERNS, createChildEnvBuilder } from "../../src/job-runtime/index.js";

function fakePlatform(id: PlatformAdapter["id"] = "linux"): PlatformAdapter {
  // Only the platform id and env builder are exercised; the rest fails loudly
  // if the env-builder regresses to depend on a method it shouldn't need.
  return {
    id,
    buildChildEnv(opts: BuildEnvOptions) {
      return { ...opts.baseEnv, ...opts.inject };
    },
  } as unknown as PlatformAdapter;
}

function fakeConfig(
  over: Partial<{
    providerEnvAllow: string[];
    childEnvExtraAllow: string[];
    protectedBranches: string[];
  }> = {},
): Config {
  return {
    pi: {
      providerEnvAllow: over.providerEnvAllow ?? [],
    },
    runtime: {
      childEnvExtraAllow: over.childEnvExtraAllow ?? [],
    },
    git: {
      protectedBranches: over.protectedBranches ?? ["main"],
    },
  } as unknown as Config;
}

function fakeCommitAuthor(): CommitAuthorBuilder {
  return createCommitAuthorBuilder({
    mode: "user",
    botIdentity: { name: "bot", email: "bot@x" },
    discordUserMapping: {},
    trailer: { enabled: false },
  });
}

const buildArgs = {
  workspaceId: "ws-1",
  jobId: "job-1",
  requestedBy: "u-1",
  projectRepoPath: "/repo",
  worktreePath: "/worktree",
};

const PI_CHILD_HOME = "/tmp/pi-child-home";

describe("ChildEnvBuilder — BLOCK pattern coverage", () => {
  for (const re of CHILD_ENV_BLOCK_PATTERNS) {
    // Each pattern gets a fixture key designed to match it.
    const sample = sampleFor(re);
    it(`strips ${sample} (pattern ${re})`, () => {
      const builder = createChildEnvBuilder({
        platform: fakePlatform(),
        config: fakeConfig(),
        commitAuthor: fakeCommitAuthor(),
        piChildHome: PI_CHILD_HOME,
        sourceEnv: {
          PATH: "/bin",
          [sample]: "leaked-secret",
        },
      });
      const env = builder.build(buildArgs);
      expect(env[sample]).toBeUndefined();
    });
  }
});

describe("ChildEnvBuilder — explicit env handling", () => {
  it("does not leak DISCORD_TOKEN", () => {
    const builder = createChildEnvBuilder({
      platform: fakePlatform(),
      config: fakeConfig(),
      commitAuthor: fakeCommitAuthor(),
      piChildHome: PI_CHILD_HOME,
      sourceEnv: {
        PATH: "/bin",
        DISCORD_TOKEN: "leaked",
      },
    });
    const env = builder.build(buildArgs);
    expect(env.DISCORD_TOKEN).toBeUndefined();
  });

  it("does not leak any *_API_KEY by default", () => {
    const builder = createChildEnvBuilder({
      platform: fakePlatform(),
      config: fakeConfig(),
      commitAuthor: fakeCommitAuthor(),
      piChildHome: PI_CHILD_HOME,
      sourceEnv: {
        PATH: "/bin",
        OPENAI_API_KEY: "sk-leaked",
        ANTHROPIC_API_KEY: "ant-leaked",
        GOOGLE_API_KEY: "g-leaked",
      },
    });
    const env = builder.build(buildArgs);
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GOOGLE_API_KEY).toBeUndefined();
  });

  it("does NOT smuggle external PI_VIA_DISCORD_* through the parent env", () => {
    const builder = createChildEnvBuilder({
      platform: fakePlatform(),
      config: fakeConfig(),
      commitAuthor: fakeCommitAuthor(),
      piChildHome: PI_CHILD_HOME,
      sourceEnv: {
        PATH: "/bin",
        PI_VIA_DISCORD_FOO: "smuggled",
      },
    });
    const env = builder.build(buildArgs);
    expect(env.PI_VIA_DISCORD_FOO).toBeUndefined();
  });

  it("injects PI_VIA_DISCORD_* identity fields", () => {
    const builder = createChildEnvBuilder({
      platform: fakePlatform(),
      config: fakeConfig(),
      commitAuthor: fakeCommitAuthor(),
      piChildHome: PI_CHILD_HOME,
      sourceEnv: { PATH: "/bin" },
    });
    const env = builder.build(buildArgs);
    expect(env.PI_VIA_DISCORD_WORKSPACE_ID).toBe("ws-1");
    expect(env.PI_VIA_DISCORD_JOB_ID).toBe("job-1");
    expect(env.PI_VIA_DISCORD_WORKTREE).toBe("/worktree");
    expect(env.PI_VIA_DISCORD_PROJECT_REPO).toBe("/repo");
    expect(env.PI_VIA_DISCORD_REQUESTED_BY).toBe("u-1");
    expect(env.PI_VIA_DISCORD_PROTECTED_BRANCHES).toBe(JSON.stringify(["main"]));
  });

  it("provider env stays blocked unless allowlisted AND added to childEnvExtraAllow", () => {
    const builderBlocked = createChildEnvBuilder({
      platform: fakePlatform(),
      config: fakeConfig({ providerEnvAllow: ["OPENAI_API_KEY"] }),
      commitAuthor: fakeCommitAuthor(),
      piChildHome: PI_CHILD_HOME,
      sourceEnv: {
        PATH: "/bin",
        OPENAI_API_KEY: "sk-x",
      },
    });
    const env1 = builderBlocked.build(buildArgs);
    expect(env1.OPENAI_API_KEY).toBeUndefined();

    const builderAllowed = createChildEnvBuilder({
      platform: fakePlatform(),
      config: fakeConfig({
        providerEnvAllow: ["OPENAI_API_KEY"],
        childEnvExtraAllow: ["OPENAI_API_KEY"],
      }),
      commitAuthor: fakeCommitAuthor(),
      piChildHome: PI_CHILD_HOME,
      sourceEnv: {
        PATH: "/bin",
        OPENAI_API_KEY: "sk-x",
      },
    });
    const env2 = builderAllowed.build(buildArgs);
    expect(env2.OPENAI_API_KEY).toBe("sk-x");
  });

  it.each([true, false])("Windows PATH augmentation when Git is installed: %s", (installed) => {
    vi.mocked(existsSync).mockImplementation(
      (candidate) => installed && candidate === "C:\\Program Files\\Git\\bin",
    );
    const builder = createChildEnvBuilder({
      platform: fakePlatform("win32"),
      config: fakeConfig(),
      commitAuthor: fakeCommitAuthor(),
      piChildHome: PI_CHILD_HOME,
      sourceEnv: { Path: "original-path" },
    });
    const env = builder.build(buildArgs);
    expect(env.Path).toBe(
      installed ? "C:\\Program Files\\Git\\bin;original-path" : "original-path",
    );
    expect(env.PATH).toBeUndefined();
  });

  it("preserves PATH and TZ but overrides HOME (DCR-004)", () => {
    const builder = createChildEnvBuilder({
      platform: fakePlatform(),
      config: fakeConfig(),
      commitAuthor: fakeCommitAuthor(),
      piChildHome: PI_CHILD_HOME,
      sourceEnv: {
        PATH: "/bin:/usr/bin",
        HOME: "/home/u",
        TZ: "UTC",
      },
    });
    const env = builder.build(buildArgs);
    expect(env.PATH).toBe("/bin:/usr/bin");
    expect(env.TZ).toBe("UTC");
    // HOME is overridden to piChildHome to defeat pi's ~/.pi/agent/extensions
    // auto-discovery even if --no-extensions is bypassed.
    expect(env.HOME).toBe(PI_CHILD_HOME);
  });
});

function sampleFor(re: RegExp): string {
  // Construct a key that will be matched by the given regex.
  const src = re.source;
  // Patterns starting with ^ have an exact prefix.
  if (src.startsWith("^") && src.endsWith("_")) {
    return `${src.slice(1, -1)}_X`;
  }
  if (src.startsWith("^") && src.endsWith("$")) {
    return src.slice(1, -1);
  }
  if (src.startsWith("^")) {
    return `${src.slice(1)}_X`;
  }
  if (src.endsWith("$")) {
    return `X_${src.slice(0, -1)}`;
  }
  return `X_${src}_X`;
}
