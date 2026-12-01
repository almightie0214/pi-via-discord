import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const script = fileURLToPath(new URL("../../../../scripts/dump-settings.mjs", import.meta.url));

describe("dump-settings CLI", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "pi-dump-settings-"));
    for (const name of ["explicit.sqlite", "pi-via-discord.sqlite"]) {
      const db = new Database(path.join(home, name));
      try {
        db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        db.prepare("INSERT INTO settings VALUES (?, ?)").run("source", name);
      } finally {
        db.close();
      }
    }
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it.each([true, false])("resolves the database with an explicit argument: %s", (explicit) => {
    const name = explicit ? "explicit.sqlite" : "pi-via-discord.sqlite";
    const args = explicit ? [script, path.join(home, name)] : [script];
    const output = execFileSync(process.execPath, args, {
      env: { ...process.env, PI_VIA_DISCORD_HOME: home },
      encoding: "utf8",
    });
    expect(output).toBe(`Reading: ${path.join(home, name)}\n\n  source = ${name}\n\n(1 rows)\n`);
  });
});
