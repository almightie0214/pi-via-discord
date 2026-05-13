import { constants, access } from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import { PiBinaryNotFound } from "./errors.js";
import type { PiResolveOptions, PlatformId, ResolvedPiBinary } from "./types.js";

export interface PiResolverDeps {
  readonly platformId: PlatformId;
  readonly resolvePath: (p: string) => string;
}

export interface PiResolver {
  resolve(opts: PiResolveOptions): Promise<ResolvedPiBinary>;
  resetForTest(): void;
}

export function createPiResolver(deps: PiResolverDeps): PiResolver {
  const cache = new Map<string, ResolvedPiBinary>();

  async function tryPath(p: string): Promise<string | null> {
    try {
      await access(p, constants.X_OK);
      return deps.resolvePath(p);
    } catch {
      return null;
    }
  }

  async function findOnPath(name: string): Promise<string | null> {
    if (deps.platformId === "win32") {
      for (const candidate of [`${name}.cmd`, `${name}.exe`, `${name}.ps1`, name]) {
        try {
          const { stdout } = await execa("where.exe", [candidate]);
          const lines = stdout.split(/\r?\n/).filter((s) => s.length > 0);
          const first = lines[0];
          if (first !== undefined) return deps.resolvePath(first);
        } catch {
          /* not found, try next */
        }
      }
      return null;
    }
    try {
      const { stdout } = await execa("which", [name]);
      const trimmed = stdout.trim();
      if (trimmed === "") return null;
      return deps.resolvePath(trimmed);
    } catch {
      return null;
    }
  }

  async function findInNpmGlobal(): Promise<string | null> {
    try {
      const { stdout } = await execa("npm", ["prefix", "-g"]);
      const prefix = stdout.trim();
      const candidate =
        deps.platformId === "win32" ? path.join(prefix, "pi.cmd") : path.join(prefix, "bin", "pi");
      return await tryPath(candidate);
    } catch {
      return null;
    }
  }

  async function queryPiVersion(piCmd: string): Promise<string> {
    // Windows .cmd / .bat shims need the shell to interpret them; raw spawn
    // from Node yields empty stdout + exit 0 for these files (known
    // child_process gotcha). On POSIX shell=false is the right default.
    const { stdout, stderr } = await execa(piCmd, ["--version"], {
      timeout: 10_000,
      shell: deps.platformId === "win32",
    });
    // Some versions of pi print to stderr; check both streams.
    const text = `${stdout}\n${stderr}`;
    const match = text.match(/(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/);
    if (match === null || match[1] === undefined) {
      throw new PiBinaryNotFound(
        `pi --version output not parseable: stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`,
      );
    }
    return match[1];
  }

  /**
   * On Windows, `.cmd`/`.bat` shims (typical for npm-global installs of pi)
   * cannot be spawned directly by Node's child_process or by our Go
   * supervisor — they need cmd.exe to interpret. Wrap the resolved path so
   * the actual child invocation becomes `cmd.exe /d /s /c <piPath> ...`.
   * The `cmd` + `args` pair is what the supervisor / spawn layer receives.
   */
  function wrapShimForWindows(piPath: string): { command: string; args: readonly string[] } {
    if (deps.platformId !== "win32") {
      return { command: piPath, args: [] };
    }
    const lower = piPath.toLowerCase();
    if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
      // /d: skip AutoRun. /s: preserve quotes around the command string.
      // /c: run the command and exit.
      return { command: "cmd.exe", args: ["/d", "/s", "/c", piPath] };
    }
    return { command: piPath, args: [] };
  }

  return {
    async resolve(opts: PiResolveOptions): Promise<ResolvedPiBinary> {
      const cached = cache.get(opts.cacheKey);
      if (cached !== undefined) return cached;

      if (opts.configured !== undefined) {
        const resolved = await tryPath(opts.configured);
        if (resolved !== null) {
          const version = await queryPiVersion(resolved);
          const wrapped = wrapShimForWindows(resolved);
          const out: ResolvedPiBinary = {
            command: wrapped.command,
            args: wrapped.args,
            version,
            source: "configured",
          };
          cache.set(opts.cacheKey, out);
          return out;
        }
        throw new PiBinaryNotFound(
          `Configured pi path not found or not executable: ${opts.configured}`,
        );
      }

      const onPath = await findOnPath("pi");
      if (onPath !== null) {
        const version = await queryPiVersion(onPath);
        const wrapped = wrapShimForWindows(onPath);
        const out: ResolvedPiBinary = {
          command: wrapped.command,
          args: wrapped.args,
          version,
          source: "path",
        };
        cache.set(opts.cacheKey, out);
        return out;
      }

      const npmGlobal = await findInNpmGlobal();
      if (npmGlobal !== null) {
        const version = await queryPiVersion(npmGlobal);
        const wrapped = wrapShimForWindows(npmGlobal);
        const out: ResolvedPiBinary = {
          command: wrapped.command,
          args: wrapped.args,
          version,
          source: "npm-global",
        };
        cache.set(opts.cacheKey, out);
        return out;
      }

      if (opts.allowNpx === true) {
        const npx = await findOnPath("npx");
        if (npx !== null) {
          const out: ResolvedPiBinary = {
            command: npx,
            args: ["-y", "@earendil-works/pi-coding-agent"],
            version: "unknown",
            source: "npx-fallback",
          };
          cache.set(opts.cacheKey, out);
          return out;
        }
      }

      throw new PiBinaryNotFound("pi binary not found in PATH or npm global");
    },
    resetForTest() {
      cache.clear();
    },
  };
}
