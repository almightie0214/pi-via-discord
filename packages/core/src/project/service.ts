import { access } from "node:fs/promises";
import path from "node:path";
import type { Config } from "@pi-via-discord/config";
import type { GitService } from "@pi-via-discord/git";
import type { Logger } from "@pi-via-discord/observability";
import type { PlatformAdapter } from "@pi-via-discord/platform";
import {
  type AuditContext,
  type Database,
  type JobRepo,
  type ProjectRow,
  type WorkspaceRepo,
  createJobRepo,
  createProjectRepo,
  createWorkspaceRepo,
  isSnowflake,
  type ProjectRepo,
} from "@pi-via-discord/storage";
import { normalizeOriginUrl } from "./normalize.js";
import type {
  BindRequest,
  BindResult,
  BindWarning,
  CwdMatchResult,
  MoveRequest,
  MoveResult,
  ProjectStatusReport,
  RepoDetectionResult,
  UnbindResult,
} from "./types.js";

export interface ProjectService {
  bind(req: BindRequest, context: AuditContext): Promise<BindResult>;
  unbind(
    channelId: string,
    guildId: string,
    context: AuditContext,
  ): Promise<UnbindResult>;
  move(opts: MoveRequest, context: AuditContext): Promise<MoveResult>;

  list(opts?: { guildId?: string; includeUnbound?: boolean }): ProjectRow[];
  getByChannel(guildId: string, channelId: string): ProjectRow | null;
  getById(id: string): ProjectRow | null;
  status(
    channelId: string,
    guildId: string,
  ): Promise<ProjectStatusReport | null>;

  matchCwd(cwdAbs: string): Promise<CwdMatchResult>;
  applyMatch(match: CwdMatchResult, context: AuditContext): void;

  detectRepo(p: string): Promise<RepoDetectionResult>;
}

export interface CreateProjectServiceOptions {
  readonly db: Database;
  readonly config: Config;
  readonly platform: PlatformAdapter;
  readonly git: GitService;
  readonly logger: Logger;
}

const EMPTY_DETECTION: RepoDetectionResult = {
  isRepo: false,
  repoRoot: null,
  originUrl: null,
  remotes: [],
  mainBranchCandidate: "main",
  isSubmodule: false,
  isBareRepo: false,
};

export function createProjectService(
  opts: CreateProjectServiceOptions,
): ProjectService {
  const { db, config, platform, git, logger } = opts;
  const projects: ProjectRepo = createProjectRepo(db);
  const workspaces: WorkspaceRepo = createWorkspaceRepo(db);
  const jobs: JobRepo = createJobRepo(db);

  function detectPathTraversalInput(input: string): boolean {
    if (input.includes("\x00")) return true;
    const normalizedSeparators = input.replace(/\\/g, "/");
    if (normalizedSeparators.split("/").includes("..")) return true;
    return false;
  }

  function detectUnsafeNormalizedPath(normalizedPath: string): boolean {
    if (!path.isAbsolute(normalizedPath)) return true;
    if (normalizedPath.includes("\x00")) return true;
    if (normalizedPath.length < 3) return true;
    const normalized = platform.normalizeRepoPath(normalizedPath);
    for (const rawBanned of config.security.bannedRepoPathPrefixes) {
      const banned = platform.normalizeRepoPath(rawBanned);
      if (
        normalized === banned ||
        normalized.startsWith(`${banned}${path.sep}`)
      ) {
        return true;
      }
    }
    return false;
  }

  async function detectRepo(inputPath: string): Promise<RepoDetectionResult> {
    if (detectPathTraversalInput(inputPath)) return EMPTY_DETECTION;
    const normalized = platform.normalizeRepoPath(inputPath);
    if (detectUnsafeNormalizedPath(normalized)) return EMPTY_DETECTION;

    let detected;
    try {
      detected = await git.detectRepository({ cwd: normalized });
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), cwd: normalized },
        "git detectRepository failed",
      );
      return EMPTY_DETECTION;
    }
    if (!detected.isRepo) return EMPTY_DETECTION;

    return {
      isRepo: true,
      repoRoot: platform.normalizeRepoPath(detected.repoRoot),
      originUrl: detected.originUrl !== null ? normalizeOriginUrl(detected.originUrl) : null,
      remotes: detected.remotes.map((r) => ({
        name: r.name,
        url: r.fetchUrl !== "" ? normalizeOriginUrl(r.fetchUrl) : r.fetchUrl,
        fetchUrl: r.fetchUrl,
        pushUrl: r.pushUrl,
      })),
      mainBranchCandidate: detected.mainBranchCandidate ?? "main",
      isSubmodule: detected.isSubmodule,
      isBareRepo: detected.isBareRepo,
    };
  }

  async function bind(req: BindRequest, context: AuditContext): Promise<BindResult> {
    if (req.channelType !== "text" && req.channelType !== "forum") {
      return {
        ok: false,
        reason: "channel_type_mismatch",
        details: { type: req.channelType },
      };
    }
    if (!isSnowflake(req.guildId) || !isSnowflake(req.channelId)) {
      return {
        ok: false,
        reason: "channel_type_mismatch",
        details: { kind: "invalid_id" },
      };
    }
    if (detectPathTraversalInput(req.repoPath)) {
      return {
        ok: false,
        reason: "path_traversal",
        details: { input: req.repoPath },
      };
    }
    const repoPath = platform.normalizeRepoPath(req.repoPath);
    if (detectUnsafeNormalizedPath(repoPath)) {
      return {
        ok: false,
        reason: "path_traversal",
        details: { input: req.repoPath, normalized: repoPath },
      };
    }

    const existing = projects.getByChannel(req.guildId, req.channelId);
    if (existing !== null && existing.status === "active") {
      return {
        ok: false,
        reason: "channel_already_bound",
        details: { existingId: existing.id, name: existing.name },
      };
    }

    let detected = req.skipRepoValidation === true
      ? { ...EMPTY_DETECTION, isRepo: true, repoRoot: repoPath, mainBranchCandidate: "main", remotes: [{ name: "origin", url: "", fetchUrl: "", pushUrl: "" }] }
      : await detectRepo(repoPath);
    if (!detected.isRepo) {
      // Path exists as a real directory but isn't a git repo yet — auto
      // `git init` so the operator doesn't have to leave Discord, cd in,
      // run init, come back, and re-bind. If `createIfMissing` is set
      // we also mkdir -p first (lets operators start a brand-new project
      // entirely from Discord). Without that flag, missing path returns
      // an error so a typo doesn't leak a junk directory.
      const fs = await import("node:fs");
      let pathExists = false;
      try {
        const stat = await fs.promises.stat(repoPath);
        pathExists = stat.isDirectory();
      } catch {
        pathExists = false;
      }
      if (!pathExists) {
        if (req.createIfMissing !== true) {
          return {
            ok: false,
            reason: "not_a_git_repo",
            details: { path: repoPath, reason: "path_not_found", hint: "pass `create: true` to mkdir" },
          };
        }
        try {
          await fs.promises.mkdir(repoPath, { recursive: true });
          logger.info({ path: repoPath, by: context.actor }, "created repo directory on bind (create:true)");
        } catch (err) {
          return {
            ok: false,
            reason: "not_a_git_repo",
            details: {
              path: repoPath,
              reason: "mkdir_failed",
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
      }
      try {
        // `withInitialCommit` seeds an empty commit on the initial
        // branch — without it, downstream `/task start` fails with
        // base_branch_not_found because a fresh `git init` has 0 refs.
        // Idempotent on already-populated repos.
        await git.init({
          cwd: repoPath,
          initialBranch: req.mainBranch ?? "main",
          withInitialCommit: true,
        });
        logger.info(
          { path: repoPath, by: context.actor },
          "auto-initialized git repo on bind (with seed commit)",
        );
        detected = await detectRepo(repoPath);
        if (!detected.isRepo) {
          // Unlikely — init succeeded but detect still sees no repo.
          return {
            ok: false,
            reason: "not_a_git_repo",
            details: { path: repoPath, reason: "init_succeeded_but_detect_failed" },
          };
        }
      } catch (err) {
        return {
          ok: false,
          reason: "not_a_git_repo",
          details: {
            path: repoPath,
            reason: "auto_init_failed",
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    const canonicalRemoteName = req.canonicalRemote ?? "origin";
    let remote = detected.remotes.find((r) => r.name === canonicalRemoteName);
    if (remote === undefined) {
      // Local-only repo path — common right after `git init` or for
      // private scratch projects. We bind anyway with a synthetic empty
      // remote entry; the worktree service already skips fetch when no
      // canonical remote is present (see worktree.ts hasCanonicalRemote
      // probe). If the operator later runs `git remote add origin <url>`
      // and re-binds, the URL gets recorded.
      logger.info(
        { path: repoPath, canonicalRemote: canonicalRemoteName },
        "bind: no canonical remote — proceeding as local-only repo",
      );
      remote = { name: canonicalRemoteName, url: "", fetchUrl: "", pushUrl: "" };
    }

    const normOrigin = remote.url !== "" ? normalizeOriginUrl(remote.url) : null;
    if (normOrigin !== null) {
      const others = projects
        .findByOriginUrl(normOrigin)
        .filter((p) => p.status === "active" && p.id !== existing?.id);
      if (others.length > 0) {
        const requestedMove =
          req.moveExistingProjectId !== undefined
            ? others.find((p) => p.id === req.moveExistingProjectId)
            : undefined;
        if (requestedMove === undefined) {
          return {
            ok: false,
            reason: "origin_already_bound",
            details: {
              conflictingProjects: others.map((p) => ({
                id: p.id,
                channelId: p.channelId,
                name: p.name,
              })),
            },
          };
        }
        // /project bind --move semantics
        db.transaction(() => {
          db.withAuditContext(context, () => {
            projects.updateChannelAndType(requestedMove.id, {
              guildId: req.guildId,
              channelId: req.channelId,
              type: req.channelType,
              name: req.name ?? requestedMove.name,
            });
            projects.updateRepoPath(
              requestedMove.id,
              detected.repoRoot ?? repoPath,
            );
          });
        })();
        const moved = projects.getById(requestedMove.id);
        if (moved === null) {
          return {
            ok: false,
            reason: "channel_already_bound",
            details: { kind: "moved_row_disappeared" },
          };
        }
        return {
          ok: true,
          project: moved,
          warnings: [
            {
              code: "origin_moved",
              message:
                "Existing project binding moved to this channel. Existing Discord threads remain in the old channel.",
            },
          ],
        };
      }
    }

    const mainBranch = req.mainBranch ?? detected.mainBranchCandidate;
    if (mainBranch === "") {
      return { ok: false, reason: "missing_branch", details: {} };
    }

    const name = req.name ?? req.channelName ?? path.basename(repoPath);

    let project: ProjectRow | null = null;
    db.transaction(() => {
      db.withAuditContext(context, () => {
        if (existing !== null && existing.status === "unbound") {
          projects.reactivate(existing.id, {
            name,
            type: req.channelType,
            repoPath: detected.repoRoot ?? repoPath,
            originUrl: normOrigin,
            canonicalRemote: canonicalRemoteName,
            mainBranch,
            runtimeMode: req.runtimeMode ?? config.platform.mode,
          });
          project = projects.getById(existing.id);
        } else if (existing !== null && existing.status === "deleted") {
          // fail-closed: caller must purge via admin CLI first.
          project = null;
        } else {
          project = projects.insert({
            guildId: req.guildId,
            channelId: req.channelId,
            name,
            type: req.channelType,
            repoPath: detected.repoRoot ?? repoPath,
            originUrl: normOrigin,
            canonicalRemote: canonicalRemoteName,
            mainBranch,
            runtimeMode: req.runtimeMode ?? config.platform.mode,
          });
        }
      });
    })();

    const proj = project as ProjectRow | null;
    if (proj === null) {
      return {
        ok: false,
        reason: "channel_already_bound",
        details: { kind: "deleted_row_blocks_rebind" },
      };
    }

    const warnings: BindWarning[] = [];
    if (normOrigin === null) {
      warnings.push({
        code: "no_origin",
        message:
          "Repository has no canonical remote URL. Auto-matching by repo_path only.",
      });
    }
    if (req.mainBranch === undefined) {
      warnings.push({
        code: "main_branch_inferred",
        message: `Detected main branch: ${mainBranch}`,
      });
    }
    if (detected.isSubmodule) {
      warnings.push({
        code: "submodule_used",
        message:
          "Path appears to be inside a submodule. Using submodule root.",
      });
    }
    if (canonicalRemoteName !== "origin") {
      warnings.push({
        code: "non_origin_remote",
        message: `Using non-default remote: ${canonicalRemoteName}`,
      });
    }

    logger.info(
      { projectId: proj.id, channelId: req.channelId },
      "project bound",
    );
    return { ok: true, project: proj, warnings };
  }

  async function unbind(
    channelId: string,
    guildId: string,
    context: AuditContext,
  ): Promise<UnbindResult> {
    const existing = projects.getByChannel(guildId, channelId);
    if (existing === null || existing.status !== "active") {
      return { ok: false, reason: "not_bound" };
    }
    const wsCount = workspaces.countByProjectId(existing.id);
    db.transaction(() => {
      db.withAuditContext(context, () => {
        projects.markUnbound(existing.id);
      });
    })();
    logger.info(
      { projectId: existing.id, preservedWorkspaces: wsCount },
      "project unbound",
    );
    return {
      ok: true,
      removedProject: { ...existing, status: "unbound" },
      preservedWorkspaces: wsCount,
    };
  }

  async function move(
    opts: MoveRequest,
    context: AuditContext,
  ): Promise<MoveResult> {
    const src = projects.getByChannel(opts.guildId, opts.fromChannelId);
    if (src === null || src.status !== "active") {
      return { ok: false, reason: "source_not_bound" };
    }
    if (opts.toChannelType !== "text" && opts.toChannelType !== "forum") {
      return { ok: false, reason: "target_already_bound" };
    }
    const tgt = projects.getByChannel(opts.guildId, opts.toChannelId);
    if (tgt !== null && tgt.status === "active") {
      if (opts.force !== true) {
        return { ok: false, reason: "target_already_bound" };
      }
    }
    db.transaction(() => {
      db.withAuditContext(context, () => {
        if (tgt !== null && tgt.status === "active") {
          projects.markUnbound(tgt.id);
        }
        projects.updateChannelAndType(src.id, {
          guildId: opts.guildId,
          channelId: opts.toChannelId,
          type: opts.toChannelType,
          name: opts.toChannelName,
        });
      });
    })();
    const preservedWs = workspaces.countByProjectId(src.id);
    return {
      ok: true,
      fromChannel: opts.fromChannelId,
      toChannel: opts.toChannelId,
      preservedWorkspaces: preservedWs,
    };
  }

  function list(o?: { guildId?: string; includeUnbound?: boolean }): ProjectRow[] {
    const statuses: ("active" | "unbound")[] =
      o?.includeUnbound === true ? ["active", "unbound"] : ["active"];
    if (o?.guildId !== undefined) {
      return projects.list({ guildId: o.guildId, statuses });
    }
    return projects.list({ statuses });
  }

  async function status(
    channelId: string,
    guildId: string,
  ): Promise<ProjectStatusReport | null> {
    const proj = projects.getByChannel(guildId, channelId);
    if (proj === null) return null;

    const wsCounts = workspaces.countByStatusForProject(proj.id);
    const lastActivity = jobs.lastActivityForProject(proj.id);
    const repoStatus = await checkRepoStatus(proj);
    const remote = await checkRemote(proj);

    return {
      project: proj,
      workspaceCount: {
        active: wsCounts.active ?? 0,
        quarantined: wsCounts.quarantined ?? 0,
        closed: wsCounts.closed ?? 0,
        failed_create: wsCounts.failed_create ?? 0,
      },
      lastActivity,
      repoStatus,
      remote,
    };
  }

  async function checkRepoStatus(
    proj: ProjectRow,
  ): Promise<ProjectStatusReport["repoStatus"]> {
    try {
      await access(proj.repoPath);
    } catch {
      return {
        exists: false,
        isGitRepo: false,
        currentBranch: null,
        aheadBehind: null,
        dirty: null,
        checked: true,
        unavailableReason: null,
      };
    }
    const detected = await detectRepo(proj.repoPath);
    if (!detected.isRepo) {
      return {
        exists: true,
        isGitRepo: false,
        currentBranch: null,
        aheadBehind: null,
        dirty: null,
        checked: true,
        unavailableReason: null,
      };
    }
    try {
      const st = await git.status({ cwd: proj.repoPath });
      return {
        exists: true,
        isGitRepo: true,
        currentBranch: st.currentBranch,
        aheadBehind: st.aheadBehind,
        dirty: st.dirty,
        checked: true,
        unavailableReason: null,
      };
    } catch {
      return {
        exists: true,
        isGitRepo: true,
        currentBranch: null,
        aheadBehind: null,
        dirty: null,
        checked: false,
        unavailableReason: "git_status_failed",
      };
    }
  }

  async function checkRemote(
    proj: ProjectRow,
  ): Promise<ProjectStatusReport["remote"]> {
    const detected = await detectRepo(proj.repoPath);
    const remote = detected.remotes.find((r) => r.name === proj.canonicalRemote);
    return {
      canonical: proj.canonicalRemote,
      url: remote?.url ?? null,
      matchesStored:
        remote !== undefined && proj.originUrl !== null
          ? normalizeOriginUrl(remote.url) === proj.originUrl
          : false,
    };
  }

  async function matchCwd(cwdAbs: string): Promise<CwdMatchResult> {
    const normalized = platform.normalizeRepoPath(cwdAbs);
    const byPath = projects.findByRepoPath(normalized);
    if (byPath !== null && byPath.status === "active") {
      return { kind: "exact_path", project: byPath };
    }
    try {
      const detected = await detectRepo(normalized);
      if (!detected.isRepo) return { kind: "no_match" };
      const remote = detected.remotes.find((r) => r.name === "origin");
      if (remote === undefined || remote.url === "") return { kind: "no_match" };
      const normOrigin = normalizeOriginUrl(remote.url);
      const candidates = projects
        .findByOriginUrl(normOrigin)
        .filter((p) => p.status === "active");
      if (candidates.length === 0) return { kind: "no_match" };
      if (candidates.length === 1) {
        const project = candidates[0];
        if (project === undefined) return { kind: "no_match" };
        return {
          kind: "origin_url",
          project,
          oldPath: project.repoPath,
          newPath: normalized,
        };
      }
      return { kind: "origin_url_conflict", conflict: candidates };
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), cwd: cwdAbs },
        "matchCwd repo detection failed",
      );
      return { kind: "no_match" };
    }
  }

  function applyMatch(match: CwdMatchResult, context: AuditContext): void {
    if (match.kind !== "origin_url") return;
    const { project, oldPath, newPath } = match;
    if (oldPath === newPath) return;
    db.withAuditContext(context, () => {
      projects.updateRepoPath(project.id, newPath);
    });
    logger.info(
      { projectId: project.id, oldPath, newPath },
      "repo_path updated by cwd match",
    );
  }

  return {
    bind,
    unbind,
    move,
    list,
    getByChannel: (g, c) => projects.getByChannel(g, c),
    getById: (id) => projects.getById(id),
    status,
    matchCwd,
    applyMatch,
    detectRepo,
  };
}
