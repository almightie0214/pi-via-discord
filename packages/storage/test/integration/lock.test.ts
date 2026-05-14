import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SingleWriterViolation, openDatabase } from "../../src/index.js";

describe("openDatabase — acceptance gate A5: single-writer lock", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-lock-test-"));
    dbPath = path.join(dir, "lock.sqlite");
  });

  afterEach(async () => {
    await sleep(50);
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it("rejects concurrent open with SingleWriterViolation", async () => {
    const first = await openDatabase({ path: dbPath });
    try {
      await expect(openDatabase({ path: dbPath })).rejects.toBeInstanceOf(SingleWriterViolation);
    } finally {
      first.close();
    }
  });

  it("permits re-open after close", async () => {
    const first = await openDatabase({ path: dbPath });
    first.close();
    // small gap for proper-lockfile release to flush
    await sleep(50);
    const second = await openDatabase({ path: dbPath });
    expect(second.path).toBe(first.path);
    second.close();
  });
});
