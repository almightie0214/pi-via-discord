import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfigFromEnv } from "../../src/index.js";

describe("loadConfigFromEnv", () => {
  it("accepts minimal valid env", () => {
    const config = loadConfigFromEnv({
      env: {
        DISCORD_TOKEN: "secret-token-value",
        DISCORD_APPLICATION_ID: "123456789012345678",
      },
    });
    expect(config.discord.token).toBe("secret-token-value");
    expect(config.discord.applicationId).toBe("123456789012345678");
    expect(config.discord.ownerUserId).toBeUndefined();
    expect(config.pi.command).toBeUndefined();
    expect(config.paths.home).toMatch(/[/\\]\.pi-via-discord$/);
  });

  it("throws ConfigError when DISCORD_TOKEN is missing", () => {
    expect(() =>
      loadConfigFromEnv({
        env: { DISCORD_APPLICATION_ID: "123456789012345678" },
      }),
    ).toThrow(ConfigError);
  });

  it("throws ConfigError when DISCORD_APPLICATION_ID is missing", () => {
    expect(() =>
      loadConfigFromEnv({
        env: { DISCORD_TOKEN: "secret-token-value" },
      }),
    ).toThrow(ConfigError);
  });

  it("error message contains actionable env hints", () => {
    let caught: unknown;
    try {
      loadConfigFromEnv({ env: {} });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const message = (caught as ConfigError).message;
    expect(message).toContain("DISCORD_TOKEN");
    expect(message).toContain("DISCORD_APPLICATION_ID");
  });

  it("rejects malformed application id", () => {
    expect(() =>
      loadConfigFromEnv({
        env: { DISCORD_TOKEN: "x", DISCORD_APPLICATION_ID: "not-a-snowflake" },
      }),
    ).toThrow(ConfigError);
  });

  it("accepts optional owner user id when valid", () => {
    const config = loadConfigFromEnv({
      env: {
        DISCORD_TOKEN: "x",
        DISCORD_APPLICATION_ID: "123456789012345678",
        PI_VIA_DISCORD_OWNER_USER_ID: "987654321098765432",
      },
    });
    expect(config.discord.ownerUserId).toBe("987654321098765432");
  });

  it("accepts PI_VIA_DISCORD_HOME override", () => {
    const config = loadConfigFromEnv({
      env: {
        DISCORD_TOKEN: "x",
        DISCORD_APPLICATION_ID: "123456789012345678",
        PI_VIA_DISCORD_HOME: "/custom/home",
      },
    });
    expect(config.paths.home).toBe("/custom/home");
  });

  it("rejects malformed owner user id", () => {
    expect(() =>
      loadConfigFromEnv({
        env: {
          DISCORD_TOKEN: "x",
          DISCORD_APPLICATION_ID: "123456789012345678",
          PI_VIA_DISCORD_OWNER_USER_ID: "abc",
        },
      }),
    ).toThrow(ConfigError);
  });
});

describe("loadConfigFromEnv — .env file support", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "pi-via-discord-env-"));
  });
  afterEach(() => {
    // tmp cleanup is best-effort.
  });

  it("reads values from a .env file via envFiles override", () => {
    const envFile = path.join(dir, ".env");
    writeFileSync(
      envFile,
      [
        "# pi-via-discord config",
        'DISCORD_TOKEN="from-dotenv-token"',
        "DISCORD_APPLICATION_ID=123456789012345678",
        "",
        "PI_VIA_DISCORD_OWNER_USER_ID=999999999999999999",
      ].join("\n"),
      "utf8",
    );
    const config = loadConfigFromEnv({ env: {}, envFiles: [envFile] });
    expect(config.discord.token).toBe("from-dotenv-token");
    expect(config.discord.applicationId).toBe("123456789012345678");
    expect(config.discord.ownerUserId).toBe("999999999999999999");
    expect(config.pairing.ownerUserId).toBe("999999999999999999");
  });

  it("process.env wins over .env values (no silent override)", () => {
    const envFile = path.join(dir, ".env");
    writeFileSync(
      envFile,
      "DISCORD_TOKEN=from-dotenv\nDISCORD_APPLICATION_ID=111111111111111111",
      "utf8",
    );
    const config = loadConfigFromEnv({
      env: { DISCORD_TOKEN: "from-process-env", DISCORD_APPLICATION_ID: "222222222222222222" },
      envFiles: [envFile],
    });
    expect(config.discord.token).toBe("from-process-env");
    expect(config.discord.applicationId).toBe("222222222222222222");
  });

  it("missing .env files are silently skipped (not an error)", () => {
    const config = loadConfigFromEnv({
      env: { DISCORD_TOKEN: "x", DISCORD_APPLICATION_ID: "111111111111111111" },
      envFiles: [path.join(dir, "does-not-exist.env")],
    });
    expect(config.discord.token).toBe("x");
  });

  it("ignores comments, blank lines, and strips matching quotes", () => {
    const envFile = path.join(dir, ".env");
    writeFileSync(
      envFile,
      [
        "# a comment line",
        "",
        "DISCORD_TOKEN='single-quoted-token'",
        '   DISCORD_APPLICATION_ID = "123456789012345678"   ',
      ].join("\n"),
      "utf8",
    );
    const config = loadConfigFromEnv({ env: {}, envFiles: [envFile] });
    expect(config.discord.token).toBe("single-quoted-token");
    expect(config.discord.applicationId).toBe("123456789012345678");
  });
});
