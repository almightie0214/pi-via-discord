import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createJobLogger, createNoopLogger } from "../../src/index.js";

describe("createJobLogger", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-joblog-"));
  });

  afterEach(async () => {
    await sleep(80);
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it("writes per-job records into <logDir>/<workspaceId>/<jobId>.log", async () => {
    const parent = createNoopLogger();
    const log = createJobLogger({
      parent,
      jobId: "01ARZJOB",
      workspaceId: "01ARZWS",
      logDir: dir,
    });
    log.info("step 1");
    log.warn({ tool: "bash" }, "tool started");
    await log.close();
    await sleep(50);

    const expectedPath = path.join(dir, "01ARZWS", "01ARZJOB.log");
    expect(log.filePath).toBe(expectedPath);
    const text = await readFile(expectedPath, "utf8");
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(2);
    for (const line of lines) {
      const record = JSON.parse(line) as Record<string, unknown>;
      expect(record.jobId).toBe("01ARZJOB");
      expect(record.workspaceId).toBe("01ARZWS");
      expect(record.v).toBe(1);
    }
  });

  it("acceptance gate: per-job size cap truncates the file deterministically", async () => {
    const parent = createNoopLogger();
    const log = createJobLogger({
      parent,
      jobId: "cap-test",
      workspaceId: "ws_cap",
      logDir: dir,
      sizeCapMb: 0.001, // ~1 KiB cap to trip the path quickly
    });
    for (let i = 0; i < 80; i++) {
      log.info({ idx: i }, "lorem ipsum dolor sit amet consectetur adipiscing elit");
    }
    await log.close();
    await sleep(80);

    const stats = await stat(log.filePath);
    // file should be roughly bounded by cap (with marker and one in-flight chunk).
    expect(stats.size).toBeLessThan(8 * 1024);
    const text = await readFile(log.filePath, "utf8");
    expect(text).toContain("... truncated ...");
  });

  it("redacts secrets in job log output", async () => {
    const parent = createNoopLogger();
    const log = createJobLogger({
      parent,
      jobId: "redact-test",
      workspaceId: "ws_redact",
      logDir: dir,
    });
    log.info("pat=ghp_1234567890ABCDEFghijklmnOPQRSTuvwxyz");
    await log.close();
    await sleep(50);

    const text = await readFile(log.filePath, "utf8");
    expect(text).not.toContain("ghp_1234567890ABCDEFghijklmnOPQRSTuvwxyz");
    expect(text).toContain("[REDACTED:builtin:github-pat]");
  });
});
