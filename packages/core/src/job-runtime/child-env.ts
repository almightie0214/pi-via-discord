// docs/07-job-runtime-spec.md §4.14.
//
// Canonical BLOCK / ALLOW enumeration. The two lists below are not examples —
// the spec delegates list authority here. Changes require a §9 design-change
// and an ADR.

import * as fs from "node:fs";
import type { Config } from "@pi-via-discord/config";
import type { CommitAuthorBuilder } from "@pi-via-discord/git";
import type { PlatformAdapter } from "@pi-via-discord/platform";

export const CHILD_ENV_BLOCK_PATTERNS: readonly RegExp[] = [
  /^DISCORD_/i,
  /^PI_VIA_DISCORD_/i,
  /_API_KEY$/i,
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
  /^GOOGLE_/i,
  /^AWS_/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^NPM_TOKEN$/i,
  /^SLACK_/i,
  /^TWILIO_/i,
  /TOKEN/i,
  /PASSWORD/i,
  /SECRET/i,
];

export const CHILD_ENV_ALLOW_BUT_OVERRIDE: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
]);

function isBlocked(key: string): boolean {
  return CHILD_ENV_BLOCK_PATTERNS.some((p) => p.test(key));
}

export interface ChildEnvBuilder {
  build(opts: {
    workspaceId: string;
    jobId: string;
    requestedBy: string;
    projectRepoPath: string;
    worktreePath: string;
  }): NodeJS.ProcessEnv;
}

export interface CreateChildEnvBuilderOptions {
  readonly platform: PlatformAdapter;
  readonly config: Config;
  readonly commitAuthor: CommitAuthorBuilder;
  /**
   * DCR-004: HOME directory override for pi child processes. Should be a
   * parent-managed empty directory (e.g. `<config.paths.home>/pi-child-home/`)
   * recreated/emptied at parent startup. Prevents pi's `~/.pi/agent/extensions/`
   * auto-discovery from leaking the operator's real home into the child even
   * with `--no-extensions` set on the command line.
   */
  readonly piChildHome: string;
  /**
   * Absolute path of the per-channel upload root. Surfaced to pi as
   * `PI_VIA_DISCORD_UPLOADS_ROOT` so the model can resolve image
   * paths via `$PI_VIA_DISCORD_UPLOADS_ROOT/<channelId>/<filename>`
   * — see <uploadsRoot>/README.md for the layout. When omitted no
   * env var is injected.
   */
  readonly uploadsRoot?: string;
  /** Override for tests. Defaults to `process.env`. */
  readonly sourceEnv?: NodeJS.ProcessEnv;
}

export function createChildEnvBuilder(opts: CreateChildEnvBuilderOptions): ChildEnvBuilder {
  const sourceEnv = opts.sourceEnv ?? process.env;

  return {
    build({ workspaceId, jobId, requestedBy, projectRepoPath, worktreePath }) {
      const baseEnv: NodeJS.ProcessEnv = {};

      // 1) Copy ALLOW_BUT_OVERRIDE keys from the source env (case-insensitive
      //    on Windows; we accept whichever casing exists).
      for (const allowedKey of CHILD_ENV_ALLOW_BUT_OVERRIDE) {
        const actualKey = Object.keys(sourceEnv).find(
          (k) => k.toUpperCase() === allowedKey.toUpperCase(),
        );
        if (actualKey !== undefined && typeof sourceEnv[actualKey] === "string") {
          baseEnv[actualKey] = sourceEnv[actualKey];
        }
      }

      // 1.5) Windows-specific PATH augmentation. Pi has a built-in `bash`
      //   tool that shells out to `bash` on PATH — and on Windows that
      //   binary lives at `C:\Program Files\Git\bin\bash.exe` (Git for
      //   Windows). When the operator launches `pi-via-discord start` from
      //   a shell whose PATH doesn't include Git's bin/, pi child sees
      //   no bash and silently downgrades its capabilities (LLM reports
      //   "bash unavailable"). We probe the common install locations
      //   and prepend them so pi-via-discord works regardless of which
      //   terminal the operator used.
      if (process.platform === "win32") {
        const candidatePaths: readonly string[] = [
          "C:\\Program Files\\Git\\bin",
          "C:\\Program Files\\Git\\usr\\bin",
          "C:\\Program Files (x86)\\Git\\bin",
        ];
        const found = candidatePaths.filter((p) => fs.existsSync(p));
        if (found.length > 0) {
          const pathKey = Object.keys(baseEnv).find((k) => k.toUpperCase() === "PATH");
          const existing = pathKey !== undefined ? baseEnv[pathKey] ?? "" : "";
          const merged = [...found, existing].filter((s) => s.length > 0).join(";");
          baseEnv[pathKey ?? "PATH"] = merged;
        }
      }

      // 2) Defensive BLOCK pass — strip anything that slipped through.
      for (const key of Object.keys(baseEnv)) {
        if (isBlocked(key)) {
          delete baseEnv[key];
        }
      }

      // 3) Provider env (default empty; allowlist comes from config).
      for (const key of opts.config.pi.providerEnvAllow ?? []) {
        const isExtraAllowed = opts.config.runtime.childEnvExtraAllow.includes(key);
        if (isBlocked(key) && !isExtraAllowed) continue;
        const value = sourceEnv[key];
        if (typeof value === "string") {
          baseEnv[key] = value;
        }
      }

      // 4) Injected env: GIT_AUTHOR_* + PI_VIA_DISCORD_* identity.
      const inject: Record<string, string> = {};
      const authorEnv = opts.commitAuthor.build({ requestedBy, workspaceId });
      for (const [k, v] of Object.entries(authorEnv)) {
        if (typeof v === "string") inject[k] = v;
      }

      inject.PI_VIA_DISCORD_WORKSPACE_ID = workspaceId;
      inject.PI_VIA_DISCORD_JOB_ID = jobId;
      inject.PI_VIA_DISCORD_WORKTREE = worktreePath;
      inject.PI_VIA_DISCORD_PROJECT_REPO = projectRepoPath;
      inject.PI_VIA_DISCORD_REQUESTED_BY = requestedBy;
      inject.PI_VIA_DISCORD_PROTECTED_BRANCHES = JSON.stringify(opts.config.git.protectedBranches);

      // @zosmaai/pi-llm-wiki: vault directory hint for the MCP server
      // mode. The extension auto-detects from cwd by walking up looking
      // for `.llm-wiki/`, and we mount that via junction inside the
      // worktree (see bootstrap.ts:ensureSharedLinks), so cwd-detection
      // is the primary path. Setting WIKI_ROOT here is belt-and-suspenders
      // — it gives the MCP server (if invoked) an explicit anchor that
      // doesn't depend on the junction being intact.
      inject.WIKI_ROOT = worktreePath;

      // Uploaded image dispatch — model resolves paths via
      // $PI_VIA_DISCORD_UPLOADS_ROOT/<channelId>/<filename>. Channel
      // id discovery is the model's job for now (ls the root, or
      // the operator can mention it); the README at the root
      // documents the convention so the model has a single source
      // of truth instead of per-prompt path noise.
      if (typeof opts.uploadsRoot === "string" && opts.uploadsRoot.length > 0) {
        inject.PI_VIA_DISCORD_UPLOADS_ROOT = opts.uploadsRoot;
      } else {
        // Diagnostic: if the env var isn't reaching the pi child, this
        // log line tells us whether the option arrived at this layer.
        // Surfaces as a warn on every child spawn for the duration of
        // diagnosis — remove once stable.
        const proc = (globalThis as { process: { stderr: { write(s: string): void } } }).process;
        proc.stderr.write(
          `[child-env] WARN PI_VIA_DISCORD_UPLOADS_ROOT not injected — opts.uploadsRoot=${JSON.stringify(opts.uploadsRoot)} type=${typeof opts.uploadsRoot}\n`,
        );
      }

      // DCR-004: HOME override — final layer protecting against pi's
      // ~/.pi/agent/extensions/ auto-discovery even if --no-extensions is bypassed.
      inject.HOME = opts.piChildHome;
      if (process.platform === "win32") {
        inject.USERPROFILE = opts.piChildHome;
        const m = /^([A-Za-z]:)(.*)$/.exec(opts.piChildHome);
        if (m !== null && m[1] !== undefined && m[2] !== undefined) {
          inject.HOMEDRIVE = m[1];
          inject.HOMEPATH = m[2];
        }
      }

      // 5) Hand off to PlatformAdapter for OS-level finalization.
      return opts.platform.buildChildEnv({
        baseEnv,
        inject,
        preservePath: true,
        injectLocale: true,
      });
    },
  };
}
