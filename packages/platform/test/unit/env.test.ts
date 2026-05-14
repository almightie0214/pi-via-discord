import { describe, expect, it } from "vitest";
import { createAdapter } from "../../src/index.js";

describe("buildChildEnv — secret-key BLOCK invariant", () => {
  it("strips DISCORD_TOKEN even if explicitly injected", () => {
    const adapter = createAdapter("linux");
    const env = adapter.buildChildEnv({
      baseEnv: { DISCORD_TOKEN: "secret", HOME: "/home/foo" } as NodeJS.ProcessEnv,
      inject: { DISCORD_TOKEN: "injected-secret" },
      preservePath: false,
      injectLocale: false,
    });
    expect(env.DISCORD_TOKEN).toBeUndefined();
    expect(env.HOME).toBe("/home/foo");
  });

  it("strips keys matching *_TOKEN, *_PASSWORD, *_SECRET, *_API_KEY", () => {
    const adapter = createAdapter("linux");
    const env = adapter.buildChildEnv({
      baseEnv: {} as NodeJS.ProcessEnv,
      inject: {
        GITHUB_TOKEN: "x",
        DB_PASSWORD: "y",
        OPENAI_API_KEY: "z",
        SOMETHING_SECRET: "w",
      },
      preservePath: false,
      injectLocale: false,
    });
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.DB_PASSWORD).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.SOMETHING_SECRET).toBeUndefined();
  });

  it("does NOT strip DISCORD_-prefixed non-secret keys (spec 13 §4.8 regex is exact `DISCORD_` or `*TOKEN*` etc.)", () => {
    // The defense-in-depth regex matches exactly `DISCORD_` (8 chars) or
    // `*TOKEN/PASSWORD/SECRET/API_KEY*`. Application IDs and bot IDs are
    // covered by the canonical §07 ALLOW/BLOCK enumeration, not by this
    // last-resort filter. The filter must not break legitimate keys.
    const adapter = createAdapter("linux");
    const env = adapter.buildChildEnv({
      baseEnv: {} as NodeJS.ProcessEnv,
      inject: { DISCORD_APPLICATION_ID: "123456789012345678" },
      preservePath: false,
      injectLocale: false,
    });
    expect(env.DISCORD_APPLICATION_ID).toBe("123456789012345678");
  });

  it("preserves PI_VIA_DISCORD_-prefixed keys (parent-injected runtime hints)", () => {
    const adapter = createAdapter("linux");
    const env = adapter.buildChildEnv({
      baseEnv: {} as NodeJS.ProcessEnv,
      inject: { PI_VIA_DISCORD_HOME: "/home/foo/.pi-via-discord" },
      preservePath: false,
      injectLocale: false,
    });
    expect(env.PI_VIA_DISCORD_HOME).toBe("/home/foo/.pi-via-discord");
  });
});

describe("buildChildEnv — POSIX essentials", () => {
  it("copies HOME / USER / LOGNAME / SHELL / TMPDIR / TZ when present", () => {
    const adapter = createAdapter("linux");
    const env = adapter.buildChildEnv({
      baseEnv: {
        HOME: "/home/foo",
        USER: "foo",
        SHELL: "/bin/bash",
        EXTRA: "ignored",
      } as NodeJS.ProcessEnv,
      inject: {},
      preservePath: false,
      injectLocale: false,
    });
    expect(env.HOME).toBe("/home/foo");
    expect(env.USER).toBe("foo");
    expect(env.SHELL).toBe("/bin/bash");
    expect(env.EXTRA).toBeUndefined();
  });

  it("injects C.UTF-8 locale on POSIX when injectLocale=true", () => {
    const adapter = createAdapter("linux");
    const env = adapter.buildChildEnv({
      baseEnv: {} as NodeJS.ProcessEnv,
      inject: {},
      preservePath: false,
      injectLocale: true,
    });
    expect(env.LANG).toBe("C.UTF-8");
    expect(env.LC_ALL).toBe("C.UTF-8");
  });
});

describe("buildChildEnv — Windows essentials", () => {
  it("copies SYSTEMROOT / TEMP / USERPROFILE etc.", () => {
    const adapter = createAdapter("win32");
    const env = adapter.buildChildEnv({
      baseEnv: {
        SYSTEMROOT: "C:\\Windows",
        TEMP: "C:\\Users\\foo\\AppData\\Local\\Temp",
        USERPROFILE: "C:\\Users\\foo",
        EXTRA: "ignored",
      } as NodeJS.ProcessEnv,
      inject: {},
      preservePath: false,
      injectLocale: false,
    });
    expect(env.SYSTEMROOT).toBe("C:\\Windows");
    expect(env.TEMP).toBe("C:\\Users\\foo\\AppData\\Local\\Temp");
    expect(env.USERPROFILE).toBe("C:\\Users\\foo");
    expect(env.EXTRA).toBeUndefined();
  });

  it("preserves PATH with original casing on Windows", () => {
    const adapter = createAdapter("win32");
    const env = adapter.buildChildEnv({
      baseEnv: { Path: "C:\\Windows;C:\\Program Files" } as NodeJS.ProcessEnv,
      inject: {},
      preservePath: true,
      injectLocale: false,
    });
    expect(env.Path).toBe("C:\\Windows;C:\\Program Files");
  });
});
