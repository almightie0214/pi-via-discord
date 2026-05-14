import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import type { z } from "zod";
import { ConfigError } from "./errors.js";
import { type Config, ConfigSchema } from "./schema.js";

export function defaultHome(): string {
  return join(homedir(), ".pi-via-discord");
}

export interface LoadOptions {
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Override the `.env` lookup list. Default lookup order (first match wins):
   *   1. `${cwd}/.env`
   *   2. `${PI_VIA_DISCORD_HOME or default home}/.env`
   * The file's keys are merged into the env view, but process.env values
   * always WIN — env-provided values cannot be silently overridden by a
   * .env file you forgot to delete.
   */
  readonly envFiles?: readonly string[];
}

/**
 * Parse a `.env`-style file. Tolerant: skips blank lines, `#` comments,
 * trims whitespace, strips matching surrounding quotes (single or double).
 * Does NOT do shell-style variable expansion — values are literal.
 */
function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key.length > 0) out[key] = value;
  }
  return out;
}

function readDotEnvSafe(path: string): Record<string, string> | null {
  try {
    return parseDotEnv(readFileSync(path, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export function loadConfigFromEnv(options: LoadOptions = {}): Config {
  const processEnv = options.env ?? process.env;
  // 1) Build the merged env view: process.env wins over .env files.
  const home = processEnv.PI_VIA_DISCORD_HOME ?? defaultHome();
  const lookup =
    options.envFiles ?? [join(process.cwd(), ".env"), join(home, ".env")];
  const merged: NodeJS.ProcessEnv = {};
  for (const file of lookup) {
    const found = readDotEnvSafe(file);
    if (found === null) continue;
    for (const [k, v] of Object.entries(found)) {
      if (merged[k] === undefined) merged[k] = v;
    }
  }
  // Process env overrides .env content.
  for (const [k, v] of Object.entries(processEnv)) {
    if (v !== undefined) merged[k] = v;
  }
  const env = merged;

  function csvList(name: string): string[] | undefined {
    const raw = env[name];
    if (raw === undefined || raw === "") return undefined;
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  const providerEnvAllow = csvList("PI_VIA_DISCORD_PROVIDER_ENV_ALLOW");
  const childEnvExtraAllow = csvList("PI_VIA_DISCORD_CHILD_ENV_EXTRA_ALLOW");
  const userExtensions = csvList("PI_VIA_DISCORD_USER_EXTENSIONS");
  const userSkills = csvList("PI_VIA_DISCORD_USER_SKILLS");

  const raw = {
    discord: {
      token: env.DISCORD_TOKEN,
      applicationId: env.DISCORD_APPLICATION_ID,
      ownerUserId: env.PI_VIA_DISCORD_OWNER_USER_ID,
    },
    pi: {
      command: env.PI_COMMAND,
      ...(providerEnvAllow !== undefined ? { providerEnvAllow } : {}),
      ...(userExtensions !== undefined ? { userExtensions } : {}),
      ...(userSkills !== undefined ? { userSkills } : {}),
    },
    paths: {
      home: env.PI_VIA_DISCORD_HOME ?? defaultHome(),
    },
    pairing: {
      // Stage 4 verify_pairing auto-pairs against this; loader feeds the
      // same env var as discord.ownerUserId for legacy callers.
      ownerUserId: env.PI_VIA_DISCORD_OWNER_USER_ID,
    },
    runtime: {
      ...(childEnvExtraAllow !== undefined ? { childEnvExtraAllow } : {}),
    },
  };
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(formatZodError(result.error), { cause: result.error });
  }
  // Defaults that depend on other fields (cross-field) — Zod doesn't model
  // them cleanly, so we fill them after parse. dbPath in particular MUST
  // be absolute and tied to paths.home; otherwise relative-path fallbacks
  // in callers (recovery openDbStage, bootstrap, runOwnerCli) resolve
  // against process.cwd() and end up at different files. See M12 P-post.
  const cfg = result.data;
  if (cfg.storage.dbPath === undefined) {
    cfg.storage.dbPath = join(cfg.paths.home, "pi-via-discord.sqlite");
  }
  return cfg;
}

const ENV_HINT: Readonly<Record<string, string>> = {
  "discord.token": "set DISCORD_TOKEN to the Discord bot token (keep secret; never log)",
  "discord.applicationId":
    "set DISCORD_APPLICATION_ID to the bot application snowflake (17-20 digits)",
  "discord.ownerUserId":
    "optional: set PI_VIA_DISCORD_OWNER_USER_ID to a Discord user snowflake to skip /pair-owner",
  "pi.command": "optional: set PI_COMMAND to an absolute path to the pi binary if not on PATH",
  "paths.home":
    "optional: set PI_VIA_DISCORD_HOME to the runtime data directory (default ~/.pi-via-discord)",
};

function formatZodError(error: z.ZodError): string {
  const lines: string[] = ["Configuration validation failed:"];
  for (const issue of error.issues) {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    const hint = ENV_HINT[path];
    lines.push(`  - ${path}: ${issue.message}${hint ? ` -- ${hint}` : ""}`);
  }
  return lines.join("\n");
}
