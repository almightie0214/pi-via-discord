import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createMetricsRegistry, createNoopLogger } from "@pi-via-discord/observability";
import type { ResolvedPiBinary } from "@pi-via-discord/platform";
import {
  type AuditContext,
  type Database,
  MIGRATIONS_DIR,
  createApprovalRepo,
  createProjectRepo,
  createSettingsRepo,
  createWorkspaceRepo,
  openDatabase,
  runMigrations,
} from "@pi-via-discord/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeActionFingerprint, createFingerprintVerifier } from "../../src/approval/index.js";
import { probeExtensionIsolation, recordProbeResult } from "../../src/job-runtime/index.js";

const TEST_AUDIT: AuditContext = { source: "test", actor: "test:dv" };
const OWNER = "999999999999999999";
const WS_ID = "01HWSDVAAAAAAAAAAAAAAAAAAA";

interface Harness {
  dir: string;
  db: Database;
  cleanup: () => Promise<void>;
}

async function setupHarness(): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-dv-"));
  const dbPath = path.join(dir, "test.sqlite");
  const db = await openDatabase({ path: dbPath });
  await runMigrations({
    db,
    migrationsDir: MIGRATIONS_DIR,
    backupBeforeApply: false,
  });
  return {
    dir,
    db,
    async cleanup() {
      db.close();
      await sleep(50);
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

describe("DV-001 — extension isolation probe", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setupHarness();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  const piBinary: ResolvedPiBinary = {
    command: "pi",
    args: [],
    version: "0.99.0",
    source: "path",
  };
  const policyChecksum = "abc123";

  it("returns 'unverified' with a note when no cache exists (M11 default)", async () => {
    const settings = createSettingsRepo(h.db);
    const r = await probeExtensionIsolation({
      platform: {} as never,
      piBinary,
      policyExtensionPath: "/fake/policy.ext",
      policyExtensionChecksum: policyChecksum,
      logger: createNoopLogger(),
      settings,
    });
    expect(r.strategy).toBe("unverified");
    expect(r.notes).toContain("DV-001");
  });

  it("returns cached strategy when piVersion + checksum match", async () => {
    const settings = createSettingsRepo(h.db);
    h.db.withAuditContext(TEST_AUDIT, () => {
      recordProbeResult(settings, {
        strategy: "verified",
        probedAt: "2026-05-12T00:00:00.000Z",
        piVersion: piBinary.version,
        policyExtensionChecksum: policyChecksum,
      });
    });
    const r = await probeExtensionIsolation({
      platform: {} as never,
      piBinary,
      policyExtensionPath: "/fake/policy.ext",
      policyExtensionChecksum: policyChecksum,
      logger: createNoopLogger(),
      settings,
    });
    expect(r.strategy).toBe("verified");
    expect(r.probedAt).toBe("2026-05-12T00:00:00.000Z");
  });

  it("re-probes (returns 'unverified') when pi version changes", async () => {
    const settings = createSettingsRepo(h.db);
    h.db.withAuditContext(TEST_AUDIT, () => {
      recordProbeResult(settings, {
        strategy: "verified",
        probedAt: "2026-05-12T00:00:00.000Z",
        piVersion: "0.98.0",
        policyExtensionChecksum: policyChecksum,
      });
    });
    const r = await probeExtensionIsolation({
      platform: {} as never,
      piBinary,
      policyExtensionPath: "/fake/policy.ext",
      policyExtensionChecksum: policyChecksum,
      logger: createNoopLogger(),
      settings,
    });
    expect(r.strategy).toBe("unverified");
  });

  it("re-probes when policy extension checksum changes", async () => {
    const settings = createSettingsRepo(h.db);
    h.db.withAuditContext(TEST_AUDIT, () => {
      recordProbeResult(settings, {
        strategy: "verified",
        probedAt: "2026-05-12T00:00:00.000Z",
        piVersion: piBinary.version,
        policyExtensionChecksum: "old-checksum",
      });
    });
    const r = await probeExtensionIsolation({
      platform: {} as never,
      piBinary,
      policyExtensionPath: "/fake/policy.ext",
      policyExtensionChecksum: policyChecksum,
      logger: createNoopLogger(),
      settings,
    });
    expect(r.strategy).toBe("unverified");
  });

  it("M12 P5: verified when fake spawn reports canary NOT loaded", async () => {
    const settings = createSettingsRepo(h.db);
    const piChildHome = path.join(h.dir, "pi-child-home");
    await import("node:fs/promises").then((m) => m.mkdir(piChildHome, { recursive: true }));
    let canarySeeded = false;
    const r = await probeExtensionIsolation({
      platform: {} as never,
      piBinary,
      policyExtensionPath: "/fake/policy.ext",
      policyExtensionChecksum: policyChecksum,
      logger: createNoopLogger(),
      settings,
      piChildHome,
      spawnProbe: async (probeOpts) => {
        // Verify the probe seeded the canary file at the right location.
        const fs = await import("node:fs/promises");
        const canaryParent = path.dirname(probeOpts.markerPath);
        const ext = path.join(canaryParent, ".pi", "agent", "extensions", "probe-canary.ts");
        canarySeeded = await fs
          .access(ext)
          .then(() => true)
          .catch(() => false);
        // Simulate isolation working: marker NOT written.
        return { canaryLoaded: false };
      },
    });
    expect(r.strategy).toBe("verified");
    expect(canarySeeded).toBe(true);
  });

  it("M12 P5: fail_closed when fake spawn reports canary loaded", async () => {
    const settings = createSettingsRepo(h.db);
    const piChildHome = path.join(h.dir, "pi-child-home-2");
    await import("node:fs/promises").then((m) => m.mkdir(piChildHome, { recursive: true }));
    const r = await probeExtensionIsolation({
      platform: {} as never,
      piBinary,
      policyExtensionPath: "/fake/policy.ext",
      policyExtensionChecksum: policyChecksum,
      logger: createNoopLogger(),
      settings,
      piChildHome,
      spawnProbe: async () => ({ canaryLoaded: true }),
    });
    expect(r.strategy).toBe("fail_closed");
    expect(r.notes).toContain("auto-discovery");
  });

  it("M12 P5: unverified when piChildHome not provided (probe cannot run)", async () => {
    const settings = createSettingsRepo(h.db);
    const r = await probeExtensionIsolation({
      platform: {} as never,
      piBinary,
      policyExtensionPath: "/fake/policy.ext",
      policyExtensionChecksum: policyChecksum,
      logger: createNoopLogger(),
      settings,
      // no piChildHome
    });
    expect(r.strategy).toBe("unverified");
    expect(r.notes).toContain("piChildHome");
  });
});

describe("DV-003 — TOCTOU fingerprint verifier", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setupHarness();
    // Seed a project + workspace so the FK from approvals.workspace_id holds.
    const projects = createProjectRepo(h.db);
    projects.insert({
      id: "01HPROJECTDV003AAAAAAAAAAA",
      guildId: "555555555555555555",
      channelId: "777777777777777777",
      name: "dv003-project",
      type: "text",
      repoPath: "C:\\dv003",
      originUrl: null,
      canonicalRemote: "origin",
      mainBranch: "main",
      runtimeMode: "windows-native",
    });
    const workspaces = createWorkspaceRepo(h.db);
    workspaces.insertCreating({
      id: WS_ID,
      projectId: "01HPROJECTDV003AAAAAAAAAAA",
      threadId: "888888888888888888",
      threadName: "t",
      branchName: "discord/888-x",
      worktreePath: "",
      baseBranch: "main",
      origin: "task_start",
      createdBy: OWNER,
    });
    h.db.withAuditContext(TEST_AUDIT, () => workspaces.transitionToActive(WS_ID));
  });
  afterEach(async () => {
    await h.cleanup();
  });

  async function seedApprovedRow(
    args: Record<string, unknown>,
    targetRef: string | null,
    risk: "low" | "medium" | "high" | "critical" = "high",
  ): Promise<{ approvalId: string }> {
    const fp = computeActionFingerprint({
      workspaceId: WS_ID,
      action: "git.push",
      normalizedArgs: args,
      targetRef,
      risk,
    });
    const approvals = createApprovalRepo(h.db);
    const row = approvals.insert({
      id: "01HAPPROVALDV003000000000",
      workspaceId: WS_ID,
      action: "git.push",
      risk,
      actionFingerprint: fp.fingerprint,
      normalizedArgsJson: fp.normalizedJson,
      ...(targetRef !== null ? { targetRef } : {}),
      nonce: "noncedv0030000000000000000000000",
      timeoutAt: new Date(Date.now() + 60_000).toISOString(),
    });
    h.db.withAuditContext(TEST_AUDIT, () => approvals.transitionToApproved(row.id, OWNER));
    return { approvalId: row.id };
  }

  it("returns ok=true when args match the approved fingerprint", async () => {
    const { approvalId } = await seedApprovedRow({ branch: "feature/x" }, "feature/x");
    const verifier = createFingerprintVerifier({
      db: h.db,
      logger: createNoopLogger(),
      metrics: createMetricsRegistry(),
    });
    const r = verifier.verify({
      approvalId,
      currentArgs: { branch: "feature/x" },
      currentTargetRef: "feature/x",
      currentRisk: "high",
    });
    expect(r.ok).toBe(true);
  });

  it("supersedes the row and returns mismatch when args change", async () => {
    const { approvalId } = await seedApprovedRow({ branch: "feature/x" }, "feature/x");
    const verifier = createFingerprintVerifier({
      db: h.db,
      logger: createNoopLogger(),
      metrics: createMetricsRegistry(),
    });
    const r = verifier.verify({
      approvalId,
      currentArgs: { branch: "main" }, // changed
      currentTargetRef: "main",
      currentRisk: "high",
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("fingerprint_mismatch");
    const approvals = createApprovalRepo(h.db);
    expect(approvals.getById(approvalId)?.status).toBe("superseded");
  });

  it("rejects when approval is missing", () => {
    const verifier = createFingerprintVerifier({
      db: h.db,
      logger: createNoopLogger(),
      metrics: createMetricsRegistry(),
    });
    const r = verifier.verify({
      approvalId: "missing",
      currentArgs: {},
      currentTargetRef: null,
      currentRisk: "high",
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("approval_missing");
  });

  it("rejects when approval is still pending (must be approved first)", async () => {
    const fp = computeActionFingerprint({
      workspaceId: WS_ID,
      action: "git.push",
      normalizedArgs: {},
      targetRef: null,
      risk: "high",
    });
    const approvals = createApprovalRepo(h.db);
    const row = approvals.insert({
      id: "01HAPPENDINGDV003000000000",
      workspaceId: WS_ID,
      action: "git.push",
      risk: "high",
      actionFingerprint: fp.fingerprint,
      normalizedArgsJson: fp.normalizedJson,
      nonce: "noncedv0033333333333333333333333",
      timeoutAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const verifier = createFingerprintVerifier({
      db: h.db,
      logger: createNoopLogger(),
      metrics: createMetricsRegistry(),
    });
    const r = verifier.verify({
      approvalId: row.id,
      currentArgs: {},
      currentTargetRef: null,
      currentRisk: "high",
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("not_approved");
  });
});
