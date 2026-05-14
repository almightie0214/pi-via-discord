import { readFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "@pi-via-discord/config";
import { describe, expect, it } from "vitest";
import {
  builtinNLPatterns,
  createNLClassifier,
} from "../../src/message-pipeline/index.js";

interface NLIntentFixture {
  readonly id: string;
  readonly lang: "ko" | "en" | "mixed";
  readonly text: string;
  readonly expected: {
    readonly lane: "control" | "read" | "mutate" | "ambiguous" | "ignored";
    readonly affirmative: boolean;
    readonly destructive: boolean;
    readonly reason:
      | "affirmative"
      | "negation"
      | "question"
      | "hypothetical"
      | "empty"
      | "unauthorized"
      | "low_confidence";
    readonly command?: string;
  };
}

function loadFixtures(): NLIntentFixture[] {
  const fixturePath = path.resolve(
    process.cwd(),
    "test/fixtures/spec-owned/nl-intent.jsonl",
  );
  const raw = readFileSync(fixturePath, "utf8");
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((line) => JSON.parse(line) as NLIntentFixture);
}

function makeConfig(): Config {
  return {
    discord: {
      token: "t",
      applicationId: "111111111111111111",
      messageContentMode: "required",
    },
    pi: {},
    paths: { home: "/tmp" },
    pairing: {
      autoEnrollFirstGuild: false,
      allowDmCode: true,
      dmCodeTtlMs: 300_000,
    },
    platform: { mode: "windows-native" },
    security: { bannedRepoPathPrefixes: [] },
    git: {
      protectedBranches: ["main"],
      protectedBranchPolicy: "block_with_override",
      commitAuthor: "user",
      botIdentity: { name: "b", email: "b@x" },
      discordUserMapping: {},
      commitTrailer: { enabled: false },
      autoInitSubmodules: false,
    },
    storage: {},
    workspace: { maxActive: 0 },
    project: {
      threadAutoArchiveMinutes: 1440,
      autoAdoptThread: false,
      forumTagMapping: { enabled: false, tagToBaseBranch: {} },
    },
    policy: {
      gitHooks: {
        hooksToInstall: ["pre-push"],
        installMode: "auto",
        failOpenOnError: false,
      },
    },
    message: {
      debounceMs: 1500,
      maxBatchMessages: 20,
      maxBatchChars: 8000,
      reactionaryShortIgnore: {
        enabled: true,
        maxLength: 6,
        patterns: ["ok"],
      },
      attachments: {
        enabled: true,
        maxBytesPerMessage: 10_000_000,
        filenameMaxLen: 100,
        image: { include: true, maxBytes: 5_000_000 },
        text: { include: true, maxBytes: 200_000 },
        code: { include: true, maxBytes: 200_000 },
        vectorText: { include: false },
        archive: { include: false },
        binary: { include: false },
      },
    },
    nl: {
      destructiveConfidenceMin: 0.85,
      ambiguousFallback: "explain_only",
    },
  };
}

describe("NLClassifier — spec-owned fixtures", () => {
  const config = makeConfig();
  const classifier = createNLClassifier({
    patterns: builtinNLPatterns,
    config,
  });
  const fixtures = loadFixtures();

  it("loads at least 20 fixture rows", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(20);
  });

  for (const fix of fixtures) {
    it(`${fix.id}: ${fix.text}`, () => {
      const out = classifier.classify(fix.text);
      expect(out.lane, `lane for ${fix.id}`).toBe(fix.expected.lane);
      expect(out.affirmative, `affirmative for ${fix.id}`).toBe(
        fix.expected.affirmative,
      );
      expect(out.containsDestructiveVerb, `destructive for ${fix.id}`).toBe(
        fix.expected.destructive,
      );
      expect(out.reason, `reason for ${fix.id}`).toBe(fix.expected.reason);
      if (fix.expected.command !== undefined) {
        expect(
          out.commandAlias?.command,
          `commandAlias for ${fix.id}`,
        ).toBe(fix.expected.command);
      }
    });
  }
});

describe("NLClassifier — direct behavior", () => {
  const config = makeConfig();
  const classifier = createNLClassifier({ config });

  it("defaults to mutate lane for unmatched text", () => {
    const r = classifier.classify("some general instruction text");
    expect(r.lane).toBe("mutate");
    expect(r.matched).toBeNull();
    expect(r.affirmative).toBe(true);
  });

  it("preserves alias when lane is ignored due to negation", () => {
    const r = classifier.classify("push하지 마");
    expect(r.lane).toBe("ignored");
    expect(r.commandAlias?.command).toBe("git.push");
  });

  it("preserves alias when lane is ambiguous due to question", () => {
    const r = classifier.classify("can you push this?");
    expect(r.lane).toBe("ambiguous");
    expect(r.commandAlias?.command).toBe("git.push");
    expect(r.fallback).toBe("explain_only");
  });
});
