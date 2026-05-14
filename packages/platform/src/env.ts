import type { BuildEnvOptions, PlatformId } from "./types.js";

const WIN_ESSENTIAL_KEYS = [
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
] as const;

const POSIX_ESSENTIAL_KEYS = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TZ"] as const;

// docs/13-platform-spec.md §4.8: defense-in-depth strip of secret-looking keys
// that the caller forgot to sanitize. The canonical complete enumeration lives
// in §07 ChildEnvBuilder; this regex is the last line of defence at the
// PlatformAdapter boundary.
const SECRET_KEY_RE = /^(DISCORD_|PI_VIA_DISCORD_SECRET|.*(?:TOKEN|PASSWORD|SECRET|API_KEY).*)$/i;

export function buildChildEnv(opts: BuildEnvOptions, platformId: PlatformId): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};

  if (opts.preservePath) {
    if (platformId === "win32") {
      // Windows env var keys are case-insensitive; preserve the original key
      // casing the parent saw.
      const pathKey = Object.keys(opts.baseEnv).find((k) => k.toUpperCase() === "PATH");
      if (pathKey !== undefined) {
        const value = opts.baseEnv[pathKey];
        if (value !== undefined) out[pathKey] = value;
      }
    } else {
      const value = opts.baseEnv.PATH;
      if (value !== undefined) out.PATH = value;
    }
  }

  if (platformId === "win32") {
    for (const key of WIN_ESSENTIAL_KEYS) {
      const value = opts.baseEnv[key];
      if (value !== undefined) out[key] = value;
    }
  } else {
    for (const key of POSIX_ESSENTIAL_KEYS) {
      const value = opts.baseEnv[key];
      if (value !== undefined) out[key] = value;
    }
  }

  if (opts.injectLocale) {
    if (platformId === "win32") {
      out.LANG = opts.baseEnv.LANG ?? "en_US.UTF-8";
      out.LC_ALL = opts.baseEnv.LC_ALL ?? "en_US.UTF-8";
    } else {
      out.LANG = opts.baseEnv.LANG ?? "C.UTF-8";
      out.LC_ALL = opts.baseEnv.LC_ALL ?? "C.UTF-8";
    }
  }

  for (const [key, value] of Object.entries(opts.inject)) {
    out[key] = value;
  }

  for (const key of Object.keys(out)) {
    if (SECRET_KEY_RE.test(key) && !key.startsWith("PI_VIA_DISCORD_")) {
      delete out[key];
    }
  }

  return out;
}
