import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Logger } from "@pi-via-discord/observability";
import { execa } from "execa";
import type {
  ExistingHookInfo,
  GitService,
  HookDiagnosisReport,
  HookInstallOptions,
  HookManager,
  HookName,
  HookUninstallResult,
  ManagedHookInstallResult,
} from "./types.js";

export interface CreateHookManagerOptions {
  readonly git: GitService;
  readonly logger: Logger;
}

const HOOK_MARKER_REGEX = /^#\s*pi-via-discord-managed-hook v(\d+)/m;
const HOOK_WRAPPER_MARKER = "pi-via-discord-managed-hook v1 (wrapper)";
const GIT_COMMON_DIR_TIMEOUT_MS = 5_000;

interface ManagedHookInfo {
  managed: boolean;
  version: number;
  wrapped: boolean;
}

function isManagedHookContent(content: string): ManagedHookInfo {
  const m = HOOK_MARKER_REGEX.exec(content);
  if (!m) return { managed: false, version: 0, wrapped: false };
  const versionStr = m[1] ?? "0";
  return {
    managed: true,
    version: Number.parseInt(versionStr, 10),
    wrapped: content.includes(HOOK_WRAPPER_MARKER),
  };
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

function renderManagedHook(opts: {
  hookName: HookName;
  hookBin: string;
  workspaceId: string;
}): string {
  return `#!/usr/bin/env sh
# pi-via-discord-managed-hook v1
# Hook: ${opts.hookName}
# Workspace: ${opts.workspaceId}
# Generated: ${new Date().toISOString()}
# Do not edit. Remove via \`pi-via-discord uninstall-hooks\`.

exec "${opts.hookBin}" hook ${opts.hookName} --workspace ${opts.workspaceId} "$@"
`;
}

function renderWrapperHook(opts: {
  hookName: HookName;
  hookBin: string;
  workspaceId: string;
  wrappedPath: string;
}): string {
  return `#!/usr/bin/env sh
# pi-via-discord-managed-hook v1 (wrapper)
# Hook: ${opts.hookName}
# Workspace: ${opts.workspaceId}
# Wrapping user hook at: ${opts.wrappedPath}
# Do not edit. Remove via \`pi-via-discord uninstall-hooks\`.

"${opts.hookBin}" hook ${opts.hookName} --workspace ${opts.workspaceId} "$@" || exit $?

if [ -x "${opts.wrappedPath}" ]; then
  exec "${opts.wrappedPath}" "$@"
fi
`;
}

function renderWrapperFromExisting(opts: {
  currentContent: string;
  hookName: HookName;
  hookBin: string;
  workspaceId: string;
}): string {
  const wrap = /Wrapping user hook at: (.+)/.exec(opts.currentContent);
  const wrappedPath = wrap?.[1]?.trim() ?? "";
  return renderWrapperHook({
    hookName: opts.hookName,
    hookBin: opts.hookBin,
    workspaceId: opts.workspaceId,
    wrappedPath,
  });
}

async function resolveDefaultHooksDir(worktreePath: string): Promise<string> {
  const r = await execa("git", ["-C", worktreePath, "rev-parse", "--git-common-dir"], {
    timeout: GIT_COMMON_DIR_TIMEOUT_MS,
  });
  const common = r.stdout.trim();
  const commonAbs = path.isAbsolute(common) ? common : path.resolve(worktreePath, common);
  return path.join(commonAbs, "hooks");
}

async function isInsideWorktreeOrGitDir(hooksDir: string, worktreePath: string): Promise<boolean> {
  const resolvedHooks = path.resolve(hooksDir);
  const resolvedWt = path.resolve(worktreePath);
  if (resolvedHooks.startsWith(resolvedWt + path.sep)) return true;
  if (resolvedHooks === resolvedWt) return true;
  try {
    const r = await execa("git", ["-C", worktreePath, "rev-parse", "--git-common-dir"], {
      timeout: GIT_COMMON_DIR_TIMEOUT_MS,
    });
    const common = r.stdout.trim();
    const commonAbs = path.isAbsolute(common) ? common : path.resolve(worktreePath, common);
    return (
      resolvedHooks === path.resolve(commonAbs) ||
      resolvedHooks.startsWith(path.resolve(commonAbs) + path.sep)
    );
  } catch {
    return false;
  }
}

async function backupExistingHook(
  hookPath: string,
  backupDir: string | undefined,
): Promise<string> {
  const dir = backupDir ?? path.join(path.dirname(hookPath), ".pi-via-discord-backup");
  await fsp.mkdir(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const dst = path.join(dir, `${path.basename(hookPath)}.${ts}`);
  await fsp.copyFile(hookPath, dst);
  return dst;
}

export function createHookManager(opts: CreateHookManagerOptions): HookManager {
  const { git, logger } = opts;

  async function resolveHooksDir(worktreePath: string): Promise<{
    hooksDir: string;
    custom: boolean;
    inside: boolean;
  }> {
    const customHooksPath = await git.hooksPath({ cwd: worktreePath });
    const hooksDir = customHooksPath
      ? path.resolve(worktreePath, customHooksPath)
      : await resolveDefaultHooksDir(worktreePath);
    const inside = await isInsideWorktreeOrGitDir(hooksDir, worktreePath);
    return { hooksDir, custom: Boolean(customHooksPath), inside };
  }

  return {
    async install(installOpts: HookInstallOptions) {
      if (installOpts.mode === "disabled") {
        return {
          installed: [],
          skipped: installOpts.hooks.map((h) => ({
            hook: h,
            reason: "mode_disabled",
          })),
          warnings: [],
        };
      }

      const { hooksDir, custom, inside } = await resolveHooksDir(installOpts.worktreePath);
      if (!inside && custom) {
        return {
          installed: [],
          skipped: installOpts.hooks.map((h) => ({
            hook: h,
            reason: "custom_hooks_path_outside_worktree",
          })),
          warnings: [
            `core.hooksPath points outside worktree/gitdir: ${hooksDir}. Hooks not installed.`,
          ],
        };
      }

      await fsp.mkdir(hooksDir, { recursive: true });

      const installed: ManagedHookInstallResult["installed"] = [];
      const skipped: ManagedHookInstallResult["skipped"] = [];
      const warnings: string[] = [];

      for (const hookName of installOpts.hooks) {
        const hookPath = path.join(hooksDir, hookName);
        const exists = await pathExists(hookPath);
        if (!exists) {
          const content = renderManagedHook({
            hookName,
            hookBin: installOpts.hookBin,
            workspaceId: installOpts.workspaceId,
          });
          await fsp.writeFile(hookPath, content);
          await fsp.chmod(hookPath, 0o755).catch(() => {});
          installed.push({ hook: hookName, mode: "managed", path: hookPath });
          continue;
        }

        const currentContent = await fsp.readFile(hookPath, "utf8");
        const info = isManagedHookContent(currentContent);

        if (info.managed) {
          const content = info.wrapped
            ? renderWrapperFromExisting({
                currentContent,
                hookName,
                hookBin: installOpts.hookBin,
                workspaceId: installOpts.workspaceId,
              })
            : renderManagedHook({
                hookName,
                hookBin: installOpts.hookBin,
                workspaceId: installOpts.workspaceId,
              });
          await fsp.writeFile(hookPath, content);
          await fsp.chmod(hookPath, 0o755).catch(() => {});
          installed.push({
            hook: hookName,
            mode: info.wrapped ? "wrapper" : "managed",
            path: hookPath,
          });
          continue;
        }

        if (installOpts.mode === "prompt") {
          const preview: ExistingHookInfo = {
            hookName,
            path: hookPath,
            isManaged: false,
            preview: currentContent.slice(0, 500),
          };
          const decision = installOpts.confirmExistingHook
            ? await installOpts.confirmExistingHook(preview)
            : "skip";
          if (decision === "skip") {
            skipped.push({
              hook: hookName,
              reason: "user_skipped_existing_hook",
            });
            continue;
          }
          if (decision === "wrap") {
            const backupTarget = await backupExistingHook(hookPath, installOpts.backupDir);
            const content = renderWrapperHook({
              hookName,
              hookBin: installOpts.hookBin,
              workspaceId: installOpts.workspaceId,
              wrappedPath: backupTarget,
            });
            await fsp.writeFile(hookPath, content);
            await fsp.chmod(hookPath, 0o755).catch(() => {});
            installed.push({
              hook: hookName,
              mode: "wrapper",
              path: hookPath,
            });
            continue;
          }
          const backupTarget = await backupExistingHook(hookPath, installOpts.backupDir);
          const content = renderManagedHook({
            hookName,
            hookBin: installOpts.hookBin,
            workspaceId: installOpts.workspaceId,
          });
          await fsp.writeFile(hookPath, content);
          await fsp.chmod(hookPath, 0o755).catch(() => {});
          installed.push({ hook: hookName, mode: "managed", path: hookPath });
          warnings.push(`Existing ${hookName} hook backed up to ${backupTarget}.`);
          continue;
        }

        if (installOpts.mode === "auto") {
          const backupTarget = await backupExistingHook(hookPath, installOpts.backupDir);
          const content = renderWrapperHook({
            hookName,
            hookBin: installOpts.hookBin,
            workspaceId: installOpts.workspaceId,
            wrappedPath: backupTarget,
          });
          await fsp.writeFile(hookPath, content);
          await fsp.chmod(hookPath, 0o755).catch(() => {});
          installed.push({ hook: hookName, mode: "wrapper", path: hookPath });
          continue;
        }

        if (installOpts.mode === "force") {
          const backupTarget = await backupExistingHook(hookPath, installOpts.backupDir);
          const content = renderManagedHook({
            hookName,
            hookBin: installOpts.hookBin,
            workspaceId: installOpts.workspaceId,
          });
          await fsp.writeFile(hookPath, content);
          await fsp.chmod(hookPath, 0o755).catch(() => {});
          installed.push({ hook: hookName, mode: "managed", path: hookPath });
          warnings.push(`Existing ${hookName} hook backed up to ${backupTarget}.`);
        }
      }

      return { installed, skipped, warnings };
    },

    async uninstall(uninstallOpts): Promise<HookUninstallResult> {
      const removed: HookName[] = [];
      const preserved: HookName[] = [];
      const { hooksDir } = await resolveHooksDir(uninstallOpts.worktreePath);
      for (const hookName of uninstallOpts.hooks) {
        const hookPath = path.join(hooksDir, hookName);
        if (!(await pathExists(hookPath))) {
          preserved.push(hookName);
          continue;
        }
        const content = await fsp.readFile(hookPath, "utf8");
        const info = isManagedHookContent(content);
        if (!info.managed) {
          preserved.push(hookName);
          continue;
        }
        const wrapMatch = /Wrapping user hook at: (.+)/.exec(content);
        const wrappedPath = wrapMatch?.[1]?.trim();
        if (wrappedPath && (await pathExists(wrappedPath))) {
          try {
            await fsp.copyFile(wrappedPath, hookPath);
            await fsp.chmod(hookPath, 0o755).catch(() => {});
            removed.push(hookName);
            continue;
          } catch (err) {
            logger.warn(
              { err, hookName, wrappedPath },
              "uninstall: failed to restore wrapped hook; falling back to remove",
            );
          }
        }
        await fsp.rm(hookPath);
        removed.push(hookName);
      }
      return { removed, preserved };
    },

    async diagnose(diagOpts): Promise<HookDiagnosisReport> {
      const { hooksDir } = await resolveHooksDir(diagOpts.worktreePath);
      const allHooks: HookName[] = ["pre-push", "pre-commit", "post-commit"];
      const hooks: HookDiagnosisReport["hooks"] = [];
      for (const name of allHooks) {
        const hookPath = path.join(hooksDir, name);
        const present = await pathExists(hookPath);
        if (!present) {
          hooks.push({
            name,
            present: false,
            managed: false,
            wrapped: false,
            path: null,
          });
          continue;
        }
        const content = await fsp.readFile(hookPath, "utf8").catch(() => "");
        const info = isManagedHookContent(content);
        hooks.push({
          name,
          present: true,
          managed: info.managed,
          wrapped: info.wrapped,
          path: hookPath,
        });
      }
      return { hooksPath: hooksDir, hooks };
    },
  };
}
