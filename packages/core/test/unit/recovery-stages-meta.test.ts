import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type RecoveryStage, isNonFatalStage, nonFatalStages } from "../../src/recovery/index.js";

interface RecoveryStageFixture {
  readonly id: string;
  readonly stage: number;
  readonly stageName: RecoveryStage;
  readonly givenDb: string;
  readonly givenFs?: string;
  readonly crashAfterStep?: string;
  readonly expectedDb: string;
  readonly expectedOutbox?: string;
  readonly expectedIdempotent: true;
}

const VALID_STAGES: ReadonlySet<RecoveryStage> = new Set([
  "open_db",
  "migrate",
  "load_settings",
  "verify_pairing",
  "recover_orphan_children",
  "cleanup_creating_workspaces",
  "integrity_check",
  "finalize_unfinished_jobs",
  "restore_pending_approvals",
  "drain_inbox_unacked",
  "prepare_outbox_pending",
  "connect_gateway",
  "verify_application_id",
  "register_slash_commands",
  "ready_handshake",
  "match_cwd_to_project",
  "schedule_thread_catchup",
]);

function loadFixtures(): RecoveryStageFixture[] {
  const p = path.resolve(process.cwd(), "test/fixtures/spec-owned/recovery-stages.jsonl");
  return readFileSync(p, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as RecoveryStageFixture);
}

describe("recovery-stages.jsonl — schema + coverage", () => {
  const fixtures = loadFixtures();

  it("contains at least one row per stage 1..17", () => {
    const stageNumbers = new Set(fixtures.map((f) => f.stage));
    for (let i = 1; i <= 17; i++) {
      expect(stageNumbers.has(i), `stage ${i} missing`).toBe(true);
    }
  });

  it("declares the crash-point fixtures the spec requires (5, 10, 11)", () => {
    const crashStages = fixtures
      .filter((f) => f.crashAfterStep !== undefined)
      .map((f) => f.stage)
      .sort((a, b) => a - b);
    expect(crashStages).toEqual([5, 10, 11]);
  });

  it("every fixture.stageName is a valid RecoveryStage", () => {
    for (const fix of fixtures) {
      expect(
        VALID_STAGES.has(fix.stageName),
        `${fix.id} has invalid stageName ${fix.stageName}`,
      ).toBe(true);
    }
  });

  it("every fixture sets expectedIdempotent=true", () => {
    for (const fix of fixtures) {
      expect(fix.expectedIdempotent, `${fix.id} missing expectedIdempotent`).toBe(true);
    }
  });
});

describe("nonFatalStages — satisfies RecoveryStage[]", () => {
  it("declares exactly the 5 non-fatal stages from spec §6", () => {
    expect([...nonFatalStages].sort()).toEqual(
      [
        "integrity_check",
        "prepare_outbox_pending",
        "recover_orphan_children",
        "restore_pending_approvals",
        "schedule_thread_catchup",
      ].sort(),
    );
  });

  it("isNonFatalStage returns true for all entries", () => {
    for (const s of nonFatalStages) {
      expect(isNonFatalStage(s)).toBe(true);
    }
  });

  it("isNonFatalStage returns false for fatal stages", () => {
    expect(isNonFatalStage("open_db")).toBe(false);
    expect(isNonFatalStage("migrate")).toBe(false);
    expect(isNonFatalStage("verify_pairing")).toBe(false);
    expect(isNonFatalStage("connect_gateway")).toBe(false);
  });
});
