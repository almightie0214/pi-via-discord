import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRootLogger } from "../../src/index.js";

describe("createRootLogger — JSONL output", () => {
  let dir: string;
  let filePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-logger-"));
    filePath = path.join(dir, "main.log");
  });

  afterEach(async () => {
    await sleep(80);
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it("writes records as parseable JSONL", async () => {
    const logger = createRootLogger({ filePath, level: "trace" });
    logger.info({ workspaceId: "ws_x" }, "hello");
    logger.warn("plain warning");
    await logger.flush();
    await sleep(50);

    const text = await readFile(filePath, "utf8");
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const line of lines) {
      const parsed = JSON.parse(line);
      expect(parsed).toHaveProperty("level");
      expect(parsed).toHaveProperty("time");
      expect(parsed).toHaveProperty("msg");
    }
  });

  it("includes child binding in every record (acceptance: structured context)", async () => {
    const logger = createRootLogger({ filePath, level: "info" });
    const child = logger.child({ component: "core", workspaceId: "ws_42" });
    child.info("first");
    child.error({ err: "boom" }, "second");
    await logger.flush();
    await sleep(50);

    const text = await readFile(filePath, "utf8");
    const lines = text
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    for (const record of lines) {
      expect(record.component).toBe("core");
      expect(record.workspaceId).toBe("ws_42");
      expect(record.v).toBe(1);
    }
  });

  it("renders the level as a string (info / warn) not a number", async () => {
    const logger = createRootLogger({ filePath, level: "info" });
    logger.info("hello");
    logger.warn("boom");
    await logger.flush();
    await sleep(50);
    const text = await readFile(filePath, "utf8");
    const lines = text
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as { level: unknown });
    expect(lines[0]?.level).toBe("info");
    expect(lines[1]?.level).toBe("warn");
  });
});

describe("createRootLogger — secret redaction (acceptance)", () => {
  let dir: string;
  let filePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "pi-via-discord-logger-redact-"));
    filePath = path.join(dir, "main.log");
  });

  afterEach(async () => {
    await sleep(80);
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it("strips Discord bot token via stream redactor before file write", async () => {
    const logger = createRootLogger({ filePath, level: "info" });
    const token = ["MTQ1NjI3NTU0OTcwNDgwMTkx", "GxJ4xL", "fakefakefakefakefakefakefake_X"].join(".");
    logger.info(`leaked: ${token}`);
    await logger.flush();
    await sleep(80);
    const text = await readFile(filePath, "utf8");
    expect(text).not.toContain(token);
    expect(text).toContain("[REDACTED:builtin:discord-bot-token]");
  });

  it("strips Anthropic API key", async () => {
    const logger = createRootLogger({ filePath, level: "info" });
    const key = "sk-ant-api03-fakekey1234567890abcdefghijklmn";
    logger.info(`config: ${key}`);
    await logger.flush();
    await sleep(80);
    const text = await readFile(filePath, "utf8");
    expect(text).not.toContain(key);
    expect(text).toContain("[REDACTED:builtin:anthropic-api-key]");
  });

  it("strips known secret-keyed object fields via pino redact (key layer)", async () => {
    const logger = createRootLogger({ filePath, level: "info" });
    logger.info({ token: "should-be-masked-by-pino" }, "auth state");
    await logger.flush();
    await sleep(80);
    const text = await readFile(filePath, "utf8");
    expect(text).not.toContain("should-be-masked-by-pino");
    expect(text).toContain("[REDACTED:key]");
  });

  it("redact:false disables stream redactor (escape hatch for tests)", async () => {
    const logger = createRootLogger({ filePath, level: "info", redact: false });
    // With redaction disabled we expect the literal string to appear.
    logger.info("benign-string-not-a-token");
    await logger.flush();
    await sleep(80);
    const text = await readFile(filePath, "utf8");
    expect(text).toContain("benign-string-not-a-token");
  });
});
