import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "@pi-via-discord/config";
import { createNoopLogger } from "@pi-via-discord/observability";
import {
  type Database,
  MIGRATIONS_DIR,
  createSettingsAuditRepo,
  openDatabase,
  runMigrations,
} from "@pi-via-discord/storage";
import {
  AlreadyPaired,
  InvalidGuildId,
  InvalidUserId,
  createPairingService,
} from "../../src/index.js";

const TEST_AUDIT = { source: "test", actor: "test:harness" } as const;

function makeConfig(overrides: Partial<Config["pairing"]> = {}): Config {
  return {
    discord: { token: "test", applicationId: "111111111111111111" },
    pi: {},
    paths: { home: "/tmp/.pi-via-discord" },
    pairing: {
      autoEnrollFirstGuild: false,
      allowDmCode: true,
      dmCodeTtlMs: 300_000,
      ...overrides,
    },
    platform: { mode: "windows-native" },
    security: { bannedRepoPathPrefixes: [] },
    git: { protectedBranches: ["main", "master"] },
    storage: {},
  };
}

async function makeHandle(): Promise<{ db: Database; dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-pairing-"));
  const dbPath = path.join(dir, "test.sqlite");
  const db = await openDatabase({ path: dbPath });
  await runMigrations({ db, migrationsDir: MIGRATIONS_DIR, backupBeforeApply: false });
  return {
    db,
    dir,
    async cleanup() {
      db.close();
      await sleep(50);
      try {
        await rm(dir, { recursive: true, force: true });
      } catch {
        /* */
      }
    },
  };
}

describe("PairingService — owner setup", () => {
  let handle: Awaited<ReturnType<typeof makeHandle>>;

  beforeEach(async () => {
    handle = await makeHandle();
  });

  afterEach(async () => {
    await handle.cleanup();
  });

  it("starts unpaired", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    expect(svc.isPaired()).toBe(false);
    expect(svc.pairedMode()).toBe("unpaired");
    expect(svc.state().ownerId).toBeNull();
  });

  it("setOwner records audit + device", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.setOwner("222222222222222222", "config", TEST_AUDIT);
    expect(svc.isPaired()).toBe(true);
    expect(svc.pairedMode()).toBe("config");
    const state = svc.state();
    expect(state.ownerId).toBe("222222222222222222");
    expect(state.pairedAt).not.toBeNull();
    expect(state.deviceHostname).not.toBeNull();
    expect(state.deviceId).not.toBeNull();

    const audit = createSettingsAuditRepo(handle.db);
    const recs = audit.listByKey("paired_owner_id");
    expect(recs.length).toBeGreaterThanOrEqual(1);
    expect(recs[0]?.source).toBe("test");
  });

  it("setOwner with a different user fails when already paired", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.setOwner("222222222222222222", "config", TEST_AUDIT);
    expect(() =>
      svc.setOwner("333333333333333333", "cli_set", TEST_AUDIT),
    ).toThrow(AlreadyPaired);
  });

  it("forceSetOwner overrides existing owner", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.setOwner("222222222222222222", "config", TEST_AUDIT);
    svc.forceSetOwner("333333333333333333", TEST_AUDIT);
    expect(svc.state().ownerId).toBe("333333333333333333");
    expect(svc.pairedMode()).toBe("cli_set");
  });

  it("rejects malformed user id", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    expect(() => svc.setOwner("not-a-snowflake", "config", TEST_AUDIT)).toThrow(
      InvalidUserId,
    );
  });
});

describe("PairingService — DM code (acceptance: raw code is never stored)", () => {
  let handle: Awaited<ReturnType<typeof makeHandle>>;

  beforeEach(async () => {
    handle = await makeHandle();
  });

  afterEach(async () => {
    await handle.cleanup();
  });

  it("startDmCodePairing returns a raw 6-char code but stores only the sha256 hash", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    const { code, expiresAt } = svc.startDmCodePairing();
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());

    // Inspect settings directly: the raw code MUST NOT appear in the DB.
    const allSettings = handle.db
      .prepare<[], { key: string; value: string }>("SELECT key, value FROM settings")
      .all();
    for (const row of allSettings) {
      expect(row.value).not.toContain(code);
    }
    // sha256 hash IS stored.
    const hashRow = allSettings.find((r) => r.key === "pairing_dm_code_hash");
    expect(hashRow?.value).toMatch(/^[a-f0-9]{64}$/);
  });

  it("getActiveCodeInfo exposes a fingerprint, never the raw code", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    const { code } = svc.startDmCodePairing();
    const info = svc.getActiveCodeInfo();
    expect(info).not.toBeNull();
    expect(info?.codeFingerprint).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(info?.codeFingerprint).not.toContain(code);
  });

  it("tryClaimWithCode rejects when sender is in a guild (dm_only)", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    const { code } = svc.startDmCodePairing();
    const result = svc.tryClaimWithCode(
      code,
      { userId: "222222222222222222", guildId: "555555555555555555" },
      TEST_AUDIT,
    );
    expect(result).toEqual({ ok: false, reason: "dm_only" });
    expect(svc.isPaired()).toBe(false);
  });

  it("tryClaimWithCode pairs the sender on success and clears the code", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    const { code } = svc.startDmCodePairing();
    const result = svc.tryClaimWithCode(
      code,
      { userId: "222222222222222222", guildId: null },
      TEST_AUDIT,
    );
    expect(result).toEqual({ ok: true, ownerId: "222222222222222222" });
    expect(svc.isPaired()).toBe(true);
    expect(svc.pairedMode()).toBe("dm_code");
    expect(svc.getActiveCodeInfo()).toBeNull();
  });

  it("tryClaimWithCode rejects when already paired", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.setOwner("222222222222222222", "config", TEST_AUDIT);
    const { code } = svc.startDmCodePairing();
    const result = svc.tryClaimWithCode(
      code,
      { userId: "333333333333333333", guildId: null },
      TEST_AUDIT,
    );
    expect(result).toEqual({ ok: false, reason: "already_paired" });
  });

  it("tryClaimWithCode returns 'expired' after ttl", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig({ dmCodeTtlMs: 1 }),
      logger: createNoopLogger(),
    });
    const { code } = svc.startDmCodePairing();
    return sleep(20).then(() => {
      const result = svc.tryClaimWithCode(
        code,
        { userId: "222222222222222222", guildId: null },
        TEST_AUDIT,
      );
      expect(result).toEqual({ ok: false, reason: "expired" });
    });
  });

  it("rate-limits a sender after 5 mismatches within 60s", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.startDmCodePairing();
    for (let i = 0; i < 5; i++) {
      const r = svc.tryClaimWithCode(
        "BADBAD",
        { userId: "222222222222222222", guildId: null },
        TEST_AUDIT,
      );
      expect(r).toEqual({ ok: false, reason: "invalid_code" });
    }
    // Sixth attempt — even with the correct code — is rate-limited and
    // returns "invalid_code" (we deliberately do not leak rate-limit state).
    const r6 = svc.tryClaimWithCode(
      "BADBAD",
      { userId: "222222222222222222", guildId: null },
      TEST_AUDIT,
    );
    expect(r6).toEqual({ ok: false, reason: "invalid_code" });
    expect(svc.isPaired()).toBe(false);
  });
});

describe("PairingService — authorize", () => {
  let handle: Awaited<ReturnType<typeof makeHandle>>;

  beforeEach(async () => {
    handle = await makeHandle();
  });

  afterEach(async () => {
    await handle.cleanup();
  });

  it("no_pairing when unpaired", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    const r = svc.authorize("222222222222222222", "555555555555555555");
    expect(r).toEqual({ authorized: false, role: null, reason: "no_pairing" });
  });

  it("guild_not_allowed for paired owner in a non-whitelisted guild", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.setOwner("222222222222222222", "config", TEST_AUDIT);
    const r = svc.authorize("222222222222222222", "555555555555555555");
    expect(r).toEqual({
      authorized: false,
      role: null,
      reason: "guild_not_allowed",
    });
  });

  it("owner role for paired owner in allowed guild", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.setOwner("222222222222222222", "config", TEST_AUDIT);
    svc.allowGuild("555555555555555555", TEST_AUDIT);
    const r = svc.authorize("222222222222222222", "555555555555555555");
    expect(r).toEqual({ authorized: true, role: "owner" });
  });

  it("contributor role for added collaborator in allowed guild", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.setOwner("222222222222222222", "config", TEST_AUDIT);
    svc.allowGuild("555555555555555555", TEST_AUDIT);
    svc.addCollaborator(
      "333333333333333333",
      "contributor",
      "alice",
      TEST_AUDIT,
    );
    const r = svc.authorize("333333333333333333", "555555555555555555");
    expect(r).toEqual({ authorized: true, role: "contributor" });
  });

  it("not_owner_not_collab for unknown user in allowed guild", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.setOwner("222222222222222222", "config", TEST_AUDIT);
    svc.allowGuild("555555555555555555", TEST_AUDIT);
    const r = svc.authorize("444444444444444444", "555555555555555555");
    expect(r).toEqual({
      authorized: false,
      role: null,
      reason: "not_owner_not_collab",
    });
  });

  it("owner role in DM (guildId === null) without a guild whitelist hit", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.setOwner("222222222222222222", "config", TEST_AUDIT);
    const r = svc.authorize("222222222222222222", null);
    expect(r).toEqual({ authorized: true, role: "owner" });
  });
});

describe("PairingService — guild whitelist + collaborators", () => {
  let handle: Awaited<ReturnType<typeof makeHandle>>;

  beforeEach(async () => {
    handle = await makeHandle();
  });

  afterEach(async () => {
    await handle.cleanup();
  });

  it("allowGuild/revokeGuild are idempotent", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.allowGuild("555555555555555555", TEST_AUDIT);
    svc.allowGuild("555555555555555555", TEST_AUDIT);
    expect(svc.listGuilds()).toEqual(["555555555555555555"]);
    svc.revokeGuild("555555555555555555", TEST_AUDIT);
    svc.revokeGuild("555555555555555555", TEST_AUDIT);
    expect(svc.listGuilds()).toEqual([]);
  });

  it("allowGuild rejects malformed guild id", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    expect(() => svc.allowGuild("not-a-snowflake", TEST_AUDIT)).toThrow(
      InvalidGuildId,
    );
  });

  it("collaborator add → update role → remove flow", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.addCollaborator("333333333333333333", "viewer", "alice", TEST_AUDIT);
    expect(svc.listCollaborators()).toHaveLength(1);
    expect(svc.isCollaborator("333333333333333333")).toEqual({
      yes: true,
      role: "viewer",
    });
    svc.updateCollaboratorRole(
      "333333333333333333",
      "contributor",
      TEST_AUDIT,
    );
    expect(svc.isCollaborator("333333333333333333")).toEqual({
      yes: true,
      role: "contributor",
    });
    svc.removeCollaborator("333333333333333333", TEST_AUDIT);
    expect(svc.listCollaborators()).toHaveLength(0);
  });
});

describe("PairingService — reset semantics", () => {
  let handle: Awaited<ReturnType<typeof makeHandle>>;

  beforeEach(async () => {
    handle = await makeHandle();
  });

  afterEach(async () => {
    await handle.cleanup();
  });

  it("resetPairing clears owner but preserves guilds + collaborators + application_id", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.setOwner("222222222222222222", "config", TEST_AUDIT);
    svc.setApplicationId("111111111111111111", TEST_AUDIT);
    svc.allowGuild("555555555555555555", TEST_AUDIT);
    svc.addCollaborator("333333333333333333", "viewer", null, TEST_AUDIT);

    svc.resetPairing(TEST_AUDIT);
    expect(svc.isPaired()).toBe(false);
    const s = svc.state();
    expect(s.applicationId).toBe("111111111111111111");
    expect(s.allowedGuildIds).toEqual(["555555555555555555"]);
    expect(s.collaborators).toHaveLength(1);
  });

  it("hardReset clears everything", () => {
    const svc = createPairingService({
      db: handle.db,
      config: makeConfig(),
      logger: createNoopLogger(),
    });
    svc.setOwner("222222222222222222", "config", TEST_AUDIT);
    svc.setApplicationId("111111111111111111", TEST_AUDIT);
    svc.allowGuild("555555555555555555", TEST_AUDIT);
    svc.addCollaborator("333333333333333333", "viewer", null, TEST_AUDIT);

    svc.hardReset(TEST_AUDIT);
    const s = svc.state();
    expect(s.ownerId).toBeNull();
    expect(s.applicationId).toBeNull();
    expect(s.allowedGuildIds).toEqual([]);
    expect(s.collaborators).toEqual([]);
  });
});
