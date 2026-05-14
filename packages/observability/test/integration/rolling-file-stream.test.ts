import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRollingFileStream } from "../../src/index.js";

describe("RollingFileStream", () => {
  let dir: string;
  let filePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-rfs-"));
    filePath = path.join(dir, "main.log");
  });

  afterEach(async () => {
    await sleep(50);
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it("writes content to the current file when below threshold", async () => {
    const stream = createRollingFileStream({
      filePath,
      maxBytes: 1024,
      maxFiles: 3,
    });
    await new Promise<void>((resolve) => {
      stream.write("hello\n");
      stream.end(() => resolve());
    });
    const content = await readFile(filePath, "utf8");
    expect(content).toBe("hello\n");
    const entries = await readdir(dir);
    expect(entries).toEqual(["main.log"]);
  });

  it("rotates when the current file exceeds maxBytes", async () => {
    const stream = createRollingFileStream({
      filePath,
      maxBytes: 32,
      maxFiles: 3,
    });
    await new Promise<void>((resolve) => {
      // Each write is 16 bytes; 4 writes = 64 bytes, forcing a rotation.
      for (let i = 0; i < 4; i++) {
        stream.write("xxxxxxxxxxxxxx\n"); // 15 chars + \n = 16 bytes
      }
      stream.end(() => resolve());
    });
    await sleep(50);
    const entries = (await readdir(dir)).sort();
    expect(entries).toContain("main.log");
    expect(entries).toContain("main.log.1");
  });

  it("keeps at most maxFiles total files (current + rotated)", async () => {
    const stream = createRollingFileStream({
      filePath,
      maxBytes: 16,
      maxFiles: 3, // current + .1 + .2
    });
    await new Promise<void>((resolve) => {
      // Write enough bytes to force >3 rotations.
      for (let i = 0; i < 10; i++) {
        stream.write("yyyyyyyyyyyyyy\n"); // 16 bytes each
      }
      stream.end(() => resolve());
    });
    await sleep(50);
    const entries = (await readdir(dir)).filter((f) => f.startsWith("main.log"));
    // Oldest backups should have been deleted; total at most 3.
    expect(entries.length).toBeLessThanOrEqual(3);
    expect(entries).toContain("main.log");
  });

  it("current file size stays bounded after rotation", async () => {
    const stream = createRollingFileStream({
      filePath,
      maxBytes: 32,
      maxFiles: 3,
    });
    await new Promise<void>((resolve) => {
      for (let i = 0; i < 6; i++) stream.write("zzzzzzzzzzzzzz\n");
      stream.end(() => resolve());
    });
    await sleep(50);
    const stats = await stat(filePath);
    expect(stats.size).toBeLessThanOrEqual(64); // some slack for last-write overshoot
  });
});
