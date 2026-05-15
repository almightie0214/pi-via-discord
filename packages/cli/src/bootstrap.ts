// M12 P1 — CLI bootstrap.
//
// Wires every package into a runnable bot skeleton, runs recovery, and hands
// the caller a BootContext + shutdown hook. The Discord client itself is NOT
// wired here — M12 P2 plugs the real discord.js Client into the `discord`
// option; P1 accepts an optional `DiscordRecoveryPort` so test fixtures can
// drive recovery without a real gateway.
//
// DV-002 closure: this module is where `JobDispatcher` finally receives the
// real `ApprovalService` instance instead of `NoopApprovalService`. The
// wiring lives at one place (here) because constructing the ApprovalService
// needs the union of `(pairing, riskClassifier, protectedBranch,
// resolveGuildForWorkspace)` — exactly the seam M9's patch_note described.
//
// Ordering: recovery owns open_db + migrate stages, so recovery runs first
// and we re-use `recovery.ctx.services.db` for the rest of the service
// composition. Double-opening the SQLite file in the same process is fatal
// (the storage layer holds an exclusive lock).

import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { type Config, ConfigError, loadConfigFromEnv } from "@pi-via-discord/config";
import {
  type ApprovalService,
  type ControlBus,
  type DiscordRecoveryPort,
  type JobDispatcher,
  type MessagePipeline,
  type OutboxService,
  type PairingService,
  type ProjectService,
  type RecoverAndStartResult,
  type ReplyRenderer,
  type WorkspaceService,
  builtinRiskRules,
  createApprovalService,
  createAttachmentProcessor,
  createControlBus,
  createDebounceWindow,
  createCodexUsageProbe,
  createJobDispatcher,
  createLaneRouter,
  createMessagePipeline,
  createNLClassifier,
  createOutboxService,
  createPairingService,
  createProjectService,
  createReplyRenderer,
  createRiskClassifier,
  createWorkspaceService,
  recoverAndStart,
} from "@pi-via-discord/core";
import {
  type CommitAuthorBuilder,
  type GitService,
  type HookManager,
  type WorktreeService,
  createCommitAuthorBuilder,
  createGitService,
  createHookManager,
  createProtectedBranchChecker,
  createWorktreeService,
} from "@pi-via-discord/git";
import {
  type Logger,
  type MetricsRegistry,
  createMetricsRegistry,
  createRootLogger,
} from "@pi-via-discord/observability";
import {
  CODEX_IMAGE_EDIT_EXTENSION_PATH,
  POLICY_EXTENSION_PATH,
} from "@pi-via-discord/pi-runner";
import {
  type PlatformAdapter,
  type PlatformId,
  type ResolvedPiBinary,
  createAdapter,
} from "@pi-via-discord/platform";
import { compilePatterns } from "@pi-via-discord/redaction";
import {
  type Database,
  type SafePathRepo,
  createProjectRepo,
  createSafePathRepo,
  createWorkspaceRepo,
} from "@pi-via-discord/storage";

export interface BootServices {
  readonly logger: Logger;
  readonly metrics: MetricsRegistry;
  readonly platform: PlatformAdapter;
  readonly db: Database;
  readonly git: GitService;
  readonly worktree: WorktreeService;
  readonly hook: HookManager;
  readonly commitAuthor: CommitAuthorBuilder;
  readonly pairing: PairingService;
  readonly workspace: WorkspaceService;
  readonly project: ProjectService;
  readonly approval: ApprovalService;
  readonly reply: ReplyRenderer;
  readonly outbox: OutboxService;
  readonly jobDispatcher: JobDispatcher;
  readonly messagePipeline: MessagePipeline;
  readonly controlBus: ControlBus;
  readonly piBinary: ResolvedPiBinary | null;
  readonly safePath: SafePathRepo;
  /** Resolved filesystem locations, exposed for slash commands like /pwd. */
  readonly paths: BootPaths;
}

export interface BootContext {
  readonly config: Config;
  readonly services: BootServices;
  readonly recovery: RecoverAndStartResult;
  readonly piChildHome: string;
  readonly policyExtensionPath: string;
  shutdown(reason?: string): Promise<void>;
}

export interface BootstrapOptions {
  /** Already-validated config; if absent, `loadConfigFromEnv()` is called. */
  readonly config?: Config;
  /**
   * Real Discord port; M12 P2 wires this. When absent, recovery stages 12–16
   * degrade gracefully (gateway "skipped" warning + queued DMs never flush).
   */
  readonly discord?: DiscordRecoveryPort;
  /**
   * Pre-resolved pi binary. When absent, `platform.resolvePiBinary` is called.
   * Tests pass an explicit stub (or `null`) to avoid PATH resolution.
   */
  readonly piBinary?: ResolvedPiBinary | null;
  /** Override the policy extension path. Tests use `/fake/policy.ts`. */
  readonly policyExtensionPath?: string;
}

async function ensureEmptyDir(dir: string): Promise<void> {
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
}

/**
 * Pi stores OAuth tokens, package list, and skill bundles under
 * `~/.pi/agent/`. We override HOME for pi children to a parent-managed
 * dir so we control isolation precisely — but that override hides the
 * operator's auth and configured tools. This helper copies what pi
 * needs at boot into the child HOME.
 *
 * Mirrored:
 *   - Auth/preference files (auth.json, settings.json, …)
 *   - `skills/` (small; lets pi auto-discover pi-installed skills
 *     like graphify from the child's HOME view)
 *   - `prompt-templates/` (operator-defined slash commands)
 *
 * Skipped (heavy / per-session / irrelevant):
 *   - bin/, git/, memory/ (large caches; pi rebuilds memory itself)
 *   - sessions/, tmp/ (per-session, we use our own pi-sessions root)
 *   - extensions/ (pi-installed npm packages live in npm's global root,
 *     resolved by pi via settings.json#packages — no mirror needed)
 *   - themes/, context-files/ (visual/contextual; we drop --no-* for
 *     these too if mirroring becomes desirable later)
 *   - packages/, pi/, picord/ (internal/per-install state)
 *
 * Side-effects: best-effort. Missing files/dirs silently skipped.
 */
export async function mirrorPiAuthIntoChildHome(
  realHome: string,
  childHome: string,
): Promise<{ copiedItems: string[]; warnings: string[] }> {
  const fs = await import("node:fs");
  const realPiAgent = path.join(realHome, ".pi", "agent");
  const childPiAgent = path.join(childHome, ".pi", "agent");
  const copied: string[] = [];
  const warnings: string[] = [];
  if (!fs.existsSync(realPiAgent)) {
    return { copiedItems: copied, warnings: ["operator has no ~/.pi/agent — pi may need /login"] };
  }
  await fsp.mkdir(childPiAgent, { recursive: true });

  const AUTH_FILES: readonly string[] = [
    "auth.json",
    "multi-auth.json",
    "settings.json",
    "locks.json",
    "telegram.json",
  ];
  // Auto-discovery dirs we DO mirror. These are typically small (markdown
  // files, manifests). Big caches (bin/, git/, memory/) stay skipped — the
  // per-boot recursive copy of those was the dominant startup-time cost.
  const AUTO_DISCOVERY_DIRS: readonly string[] = ["skills", "prompt-templates"];

  for (const name of AUTH_FILES) {
    const src = path.join(realPiAgent, name);
    if (!fs.existsSync(src)) continue;
    try {
      await fsp.cp(src, path.join(childPiAgent, name));
      copied.push(name);
    } catch (err) {
      warnings.push(`copy ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const name of AUTO_DISCOVERY_DIRS) {
    const src = path.join(realPiAgent, name);
    if (!fs.existsSync(src)) continue;
    try {
      await fsp.cp(src, path.join(childPiAgent, name), { recursive: true, force: true });
      copied.push(`${name}/`);
    } catch (err) {
      warnings.push(`copy ${name}/: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { copiedItems: copied, warnings };
}

interface BootPaths {
  readonly dbPath: string;
  readonly worktreeRoot: string;
  readonly quarantineRoot: string;
  readonly piChildHome: string;
  readonly piSessionsRoot: string;
  readonly jobLogsRoot: string;
  /**
   * Cross-workspace persistent dirs for memory/knowledge tools. Pi child
   * processes that use HOME-relative defaults (e.g., pi-hermes-memory's
   * `~/.pi/agent/memory/`) would otherwise write under pi-child-home,
   * which is wiped on every boot. We point each tool at a stable
   * absolute subpath under `shared/` instead — survives restart, shared
   * across all workspace pi children.
   *
   * For tools whose vault location is cwd-relative (pi-llm-wiki uses
   * `<cwd>/wiki/`, graphify uses `<cwd>/graphify-out/`), we link those
   * names from each worktree to the shared dirs via junctions (on
   * Windows; symlinks elsewhere). See `ensureSharedLinks` and the
   * dispatcher's prepareSpawnEnv hook.
   */
  readonly sharedRoot: string;
  readonly hermesMemoryDir: string;
  readonly sharedWikiRoot: string;
  readonly sharedGraphifyOutDir: string;
  /**
   * Default location for repos the bot itself creates via
   * `/project bind create:true repo:<name>` (bare name, no path). When
   * the operator wants a brand-new project entirely managed by the bot,
   * we put it under here instead of polluting wherever the bot happens
   * to be launched from.
   */
  readonly workspacesRoot: string;
}

function resolvePaths(config: Config): BootPaths {
  const home = config.paths.home;
  const sharedRoot = path.join(home, "shared");
  return {
    dbPath: config.storage.dbPath ?? path.join(home, "pi-via-discord.sqlite"),
    worktreeRoot: config.storage.worktreeRoot ?? path.join(home, "worktrees"),
    quarantineRoot: config.storage.quarantineRoot ?? path.join(home, "quarantine"),
    piChildHome: path.join(home, "pi-child-home"),
    piSessionsRoot: path.join(home, "pi-sessions"),
    jobLogsRoot: path.join(home, "logs"),
    sharedRoot,
    hermesMemoryDir: path.join(sharedRoot, "hermes-memory"),
    sharedWikiRoot: path.join(sharedRoot, "wiki"),
    sharedGraphifyOutDir: path.join(sharedRoot, "graphify-out"),
    workspacesRoot: path.join(home, "workspaces"),
  };
}

function configModeToPlatformId(mode: Config["platform"]["mode"]): PlatformId {
  if (mode === "wsl") return "wsl";
  if (mode === "windows-native") return "win32";
  // "posix" — pick darwin or linux from process.platform.
  return process.platform === "darwin" ? "darwin" : "linux";
}

/**
 * Create per-worktree junctions/symlinks that redirect cwd-relative
 * tool storage (pi-llm-wiki vault, graphify output) to bot-managed
 * shared dirs. Effect: every workspace's pi sees the SAME wiki/graph
 * **for the same project** — threads within a project share knowledge
 * but different projects stay isolated.
 *
 * Layout (per-project subdirs created on demand):
 *   <shared>/wiki/<projectId>/.llm-wiki/            zosmaai vault root
 *   <shared>/graphify-out/<projectId>/
 *
 * @zosmaai/pi-llm-wiki packs the entire vault inside a single
 * `.llm-wiki/` directory (config.json, templates/, wiki/, raw/, meta/
 * all live underneath). The pi child auto-detects the vault from cwd
 * — it walks up from cwd looking for `.llm-wiki/`. We mount that
 * single dir via a junction so pi sees it as worktree-relative, while
 * the actual content lives in the bot-managed per-project store.
 *
 * Per-worktree links (constant names, pi tools resolve from cwd):
 *   <worktree>/.llm-wiki     → <shared>/wiki/<projectId>/.llm-wiki
 *   <worktree>/graphify-out  → <shared>/graphify-out/<projectId>
 *
 * Note: prior to zosmaai we mirrored Kausik-A pi-llm-wiki's 4-dir
 * layout (.wiki, wiki, raw, meta) — those junctions are no longer
 * created. Existing dead junctions in older worktrees stay orphan;
 * they're harmless and get cleaned when the workspace is closed +
 * removed.
 *
 * Behavior when a link target already exists in the worktree:
 *   - already a symlink/junction → leave as-is (assume correct)
 *   - empty real directory       → remove + create junction
 *   - non-empty real directory   → log warn + skip (manual migration)
 *   - regular file               → log warn + skip
 *
 * Windows uses "junction" symlinks for directories (no admin rights
 * needed). POSIX uses regular dir symlinks.
 */
/**
 * Auto-bootstrap a minimal zosmaai/pi-llm-wiki vault at the SHARED
 * location `<sharedWikiRoot>/<projectId>/.llm-wiki/` if one doesn't
 * already exist. Writes directly to shared (not through the worktree
 * junction) so the vault state is unambiguous regardless of whether
 * the per-worktree junction has been established yet. Mirrors the
 * wiki_bootstrap tool's output — config.json + dir structure +
 * WIKI_SCHEMA.md + empty registry.
 *
 * Idempotent: returns early if config.json is already present.
 */
async function ensureWikiBootstrapped(
  sharedWikiRoot: string,
  projectId: string,
  logger: Logger,
): Promise<void> {
  const vault = path.join(sharedWikiRoot, projectId, ".llm-wiki");
  const configPath = path.join(vault, "config.json");
  try {
    await fsp.access(configPath);
    return; // already bootstrapped
  } catch {
    /* not bootstrapped — proceed */
  }
  const dirs = [
    path.join(vault, "raw", "sources"),
    path.join(vault, "raw", "assets"),
    path.join(vault, "wiki", "sources"),
    path.join(vault, "wiki", "entities"),
    path.join(vault, "wiki", "concepts"),
    path.join(vault, "wiki", "syntheses"),
    path.join(vault, "wiki", "analyses"),
    path.join(vault, "wiki", "conventions"),
    path.join(vault, "meta"),
    path.join(vault, "outputs"),
    path.join(vault, ".discoveries"),
    path.join(vault, "templates", "pages"),
  ];
  try {
    for (const d of dirs) {
      await fsp.mkdir(d, { recursive: true });
    }
    const today = new Date().toISOString().slice(0, 10);
    const config = {
      name: projectId,
      mode: "personal",
      topic: projectId,
      created: today,
      version: "1.0",
    };
    await fsp.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await fsp.writeFile(
      path.join(vault, "WIKI_SCHEMA.md"),
      "# LLM Wiki Schema\n\nAuto-bootstrapped by pi-via-discord on project creation.\nUse wiki_* tools to add sources and pages.\n",
      "utf8",
    );
    await fsp.writeFile(
      path.join(vault, "meta", "registry.json"),
      `${JSON.stringify({ version: "1.0", last_updated: today, pages: {} }, null, 2)}\n`,
      "utf8",
    );
    await fsp.writeFile(path.join(vault, "meta", "backlinks.json"), "{}\n", "utf8");
    logger.info({ vault, projectId }, "wiki: auto-bootstrapped vault");
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), vault },
      "wiki: auto-bootstrap failed (non-fatal)",
    );
  }
}

/**
 * Write a discoverable convention page into the project's SHARED
 * wiki vault so pi's `wiki_recall` (auto-fires before each agent
 * turn) can surface upload-location info in the system prompt when
 * the model asks about images. Writes directly to shared (not
 * through the worktree junction) for the same reason
 * ensureWikiBootstrapped does. Also registers the page in
 * `meta/registry.json` so wiki_recall finds it.
 */
async function ensureUploadsConventionWikiPage(
  sharedWikiRoot: string,
  projectId: string,
  uploadsRoot: string | undefined,
  logger: Logger,
): Promise<void> {
  if (uploadsRoot === undefined) return;
  const vault = path.join(sharedWikiRoot, projectId, ".llm-wiki");
  const configPath = path.join(vault, "config.json");
  try {
    await fsp.access(configPath);
  } catch {
    return; // wiki not bootstrapped (auto-bootstrap should have run first)
  }
  const pageDir = path.join(vault, "wiki", "conventions");
  const pagePath = path.join(pageDir, "discord-uploads.md");
  const content =
    "---\n" +
    "title: Discord image uploads\n" +
    "tags: [discord, uploads, convention, pi-via-discord]\n" +
    "---\n" +
    "\n" +
    "# Discord image uploads\n" +
    "\n" +
    "When a Discord user uploads an image to a thread, pi-via-discord saves it to disk so pi tools (`read`, `bash`, image-editing extensions) can read and modify the bytes.\n" +
    "\n" +
    "## Where files live\n" +
    "\n" +
    "Path pattern: `$PI_VIA_DISCORD_UPLOADS_ROOT/<discord-channel-id>/<filename>`\n" +
    "\n" +
    `On this installation: \`${uploadsRoot}\\<channel-id>\\<filename>\`\n` +
    "\n" +
    "- `$PI_VIA_DISCORD_UPLOADS_ROOT` is injected as an env var into every pi child.\n" +
    "- `<discord-channel-id>` is the PARENT channel of the current thread — all sub-threads of one channel share the same uploads pool.\n" +
    "- `<filename>` is the original uploaded name (sanitized).\n" +
    "\n" +
    "## Finding the right file\n" +
    "\n" +
    "User prompts mention attachments as `[image attached: foo.jpg]`. The bytes are at:\n" +
    "\n" +
    "```bash\n" +
    '$PI_VIA_DISCORD_UPLOADS_ROOT/<channelId>/foo.jpg\n' +
    "```\n" +
    "\n" +
    "List available channel directories:\n" +
    "\n" +
    "```bash\n" +
    'ls "$PI_VIA_DISCORD_UPLOADS_ROOT/"\n' +
    "```\n" +
    "\n" +
    "If you don't know which channel the current thread belongs to, the most-recently-modified directory under the root is usually it.\n" +
    "\n" +
    "## Auto-generated\n" +
    "\n" +
    "This page is regenerated by pi-via-discord on every workspace spawn. Edits will be overwritten.\n";
  const today = new Date().toISOString().slice(0, 10);
  try {
    await fsp.mkdir(pageDir, { recursive: true });
    await fsp.writeFile(pagePath, content, "utf8");
    // Merge a registry entry so wiki_recall finds the page. Key is
    // the wiki-relative path WITHOUT .md (matches buildRegistry's
    // findWikiPages output). Read existing registry first to
    // preserve other pages.
    const registryPath = path.join(vault, "meta", "registry.json");
    type RegistryShape = {
      version?: string;
      last_updated?: string;
      pages: Record<string, unknown>;
    };
    let registry: RegistryShape = {
      version: "1.0",
      last_updated: today,
      pages: {},
    };
    try {
      const buf = await fsp.readFile(registryPath, "utf8");
      const parsed = JSON.parse(buf) as RegistryShape;
      if (parsed !== null && typeof parsed === "object" && typeof parsed.pages === "object") {
        registry = parsed;
        if (registry.pages === null || typeof registry.pages !== "object") registry.pages = {};
      }
    } catch {
      /* missing or invalid — use default empty registry */
    }
    registry.pages["conventions/discord-uploads"] = {
      type: "page",
      title: "Discord image uploads",
      created: today,
      updated: today,
      tags: "discord uploads convention pi-via-discord image attachment file",
    };
    registry.last_updated = today;
    await fsp.writeFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
    logger.debug({ pagePath }, "wiki: wrote discord-uploads convention page + registry entry");
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), pagePath },
      "wiki: discord-uploads page write failed (non-fatal)",
    );
  }
}

async function ensureSharedLinks(
  worktreePath: string,
  projectId: string,
  shared: { wikiRoot: string; graphifyOutDir: string; uploadsRoot?: string },
  logger: Logger,
): Promise<void> {
  const fs = await import("node:fs");
  const projectWikiRoot = path.join(shared.wikiRoot, projectId);
  const projectGraphifyDir = path.join(shared.graphifyOutDir, projectId);
  // Ensure the zosmaai vault dir + graphify out dir exist (lazy create
  // — first job in each project materializes them). zosmaai's
  // `wiki_bootstrap` tool populates `.llm-wiki/` with config.json,
  // templates/, etc. on first invocation, so we leave it empty here.
  await fsp.mkdir(path.join(projectWikiRoot, ".llm-wiki"), { recursive: true });
  await fsp.mkdir(projectGraphifyDir, { recursive: true });
  const links: Array<{ name: string; target: string }> = [
    { name: ".llm-wiki", target: path.join(projectWikiRoot, ".llm-wiki") },
    { name: "graphify-out", target: projectGraphifyDir },
  ];
  const symType = process.platform === "win32" ? "junction" : "dir";
  for (const { name, target } of links) {
    const linkPath = path.join(worktreePath, name);
    let stat: import("node:fs").Stats | null = null;
    try {
      stat = await fsp.lstat(linkPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), name, worktreePath },
          "shared-link lstat failed; skipping",
        );
        continue;
      }
    }
    if (stat !== null) {
      if (stat.isSymbolicLink()) continue; // already linked
      if (stat.isFile()) {
        logger.warn(
          { name, worktreePath },
          "shared-link skip: regular file with this name already in worktree",
        );
        continue;
      }
      if (stat.isDirectory()) {
        // Treat empty dir as removable; non-empty dir means real content
        // is there (likely a previously-per-worktree wiki). Skip with a
        // warning so the operator can migrate manually.
        try {
          const entries = await fsp.readdir(linkPath);
          if (entries.length > 0) {
            logger.warn(
              { name, worktreePath, sample: entries.slice(0, 5) },
              "shared-link skip: non-empty real directory exists (manual migration to shared/ may be desired)",
            );
            continue;
          }
          await fsp.rmdir(linkPath);
        } catch (err) {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err), name },
            "shared-link cleanup of empty dir failed",
          );
          continue;
        }
      }
    }
    try {
      await fsp.symlink(target, linkPath, symType);
      logger.info({ name, worktreePath, target }, "shared-link created");
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), name, target, worktreePath },
        "shared-link create failed",
      );
    }
  }
  // First-time-only: auto-bootstrap the SHARED wiki vault if it
  // isn't already, so wiki_recall has a working registry from the
  // moment a project comes online. We write to the shared location
  // (NOT through the per-worktree .llm-wiki junction) so the vault
  // state is unambiguous regardless of junction setup order.
  await ensureWikiBootstrapped(shared.wikiRoot, projectId, logger);
  // Drop / refresh the discord-uploads convention page in the
  // project's wiki vault so wiki_recall surfaces it on prompts that
  // mention uploads.
  await ensureUploadsConventionWikiPage(
    shared.wikiRoot,
    projectId,
    shared.uploadsRoot,
    logger,
  );
}

/**
 * Run `npm root -g` synchronously to get the system npm global root.
 * Pi 0.74.0's `pi install npm:<pkg>` puts packages under this directory
 * (verified in pi-coding-agent core/package-manager.js#getGlobalNpmRoot).
 * Returns null when npm isn't on PATH — caller falls back to disabling
 * userExtensions (logged warning), bot still starts.
 */
async function detectNpmGlobalRoot(): Promise<string | null> {
  const { spawnSync } = await import("node:child_process");
  // Use shell:true on Windows since `npm` is a .cmd shim there. Harmless
  // on POSIX (still finds the binary on PATH).
  const r = spawnSync("npm", ["root", "-g"], {
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (r.status !== 0 || r.stdout.trim() === "") return null;
  return r.stdout.trim();
}

/**
 * Resolve a pi-installed extension name (e.g., "pi-hermes-memory") to its
 * entry file under `<npmGlobalRoot>/<name>/`. Mirrors pi's own resolver
 * (loader.js#resolveExtensionEntries):
 *   1. package.json with "pi.extensions": [...]  → first matching path
 *   2. index.ts
 *   3. index.js
 * Returns null when the named extension isn't installed or has no entry.
 *
 * We deliberately do NOT scan the directory generally — only this explicit
 * name-to-path resolution. DCR-004 auto-discovery block stays intact;
 * each extension is opted in by name in `config.pi.userExtensions`.
 */
async function resolveUserExtensionEntry(
  npmGlobalRoot: string,
  name: string,
): Promise<{ name: string; path: string } | { name: string; error: string }> {
  const fs = await import("node:fs");
  const dir = path.join(npmGlobalRoot, name);
  if (!fs.existsSync(dir)) {
    return {
      name,
      error: `not installed at ${dir} — run \`pi install npm:${name}\` first`,
    };
  }
  const pkgJson = path.join(dir, "package.json");
  if (fs.existsSync(pkgJson)) {
    try {
      const raw = await fsp.readFile(pkgJson, "utf8");
      const manifest = JSON.parse(raw) as { pi?: { extensions?: unknown } };
      const declared = manifest.pi?.extensions;
      if (Array.isArray(declared)) {
        for (const rel of declared) {
          if (typeof rel !== "string") continue;
          const abs = path.resolve(dir, rel);
          if (fs.existsSync(abs)) return { name, path: abs };
        }
      }
    } catch (err) {
      return {
        name,
        error: `package.json parse failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const indexTs = path.join(dir, "index.ts");
  if (fs.existsSync(indexTs)) return { name, path: indexTs };
  const indexJs = path.join(dir, "index.js");
  if (fs.existsSync(indexJs)) return { name, path: indexJs };
  return { name, error: "no entry: missing package.json#pi.extensions, index.ts, and index.js" };
}

/**
 * Resolve a pi-installed skill name (e.g., "graphify") to its skill
 * directory under `~/.pi/agent/skills/<name>/`. Pi accepts either a
 * directory or a SKILL.md file path via `--skill` (CLI help confirms).
 * We prefer the directory so pi's own resolver picks the canonical
 * entry. Tools like `graphify install --platform pi` install themselves
 * here.
 */
async function resolveUserSkillEntry(
  realHome: string,
  name: string,
): Promise<{ name: string; path: string } | { name: string; error: string }> {
  const fs = await import("node:fs");
  const dir = path.join(realHome, ".pi", "agent", "skills", name);
  if (!fs.existsSync(dir)) {
    return {
      name,
      error: `not installed at ${dir} — run the skill's installer first (e.g., \`graphify install --platform pi\`)`,
    };
  }
  // SKILL.md is the convention. If present, prefer it explicitly; the
  // directory works too but is more permissive.
  const skillMd = path.join(dir, "SKILL.md");
  if (fs.existsSync(skillMd)) return { name, path: skillMd };
  return { name, path: dir };
}

export async function bootstrap(opts: BootstrapOptions = {}): Promise<BootContext> {
  const config = opts.config ?? loadConfigFromEnv();
  const paths = resolvePaths(config);
  const t0 = Date.now();
  const stage = (label: string): void => {
    process.stdout.write(`  [+${String(Date.now() - t0).padStart(5)}ms] ${label}\n`);
  };

  await fsp.mkdir(config.paths.home, { recursive: true });
  await fsp.mkdir(paths.worktreeRoot, { recursive: true });
  await fsp.mkdir(paths.quarantineRoot, { recursive: true });
  await fsp.mkdir(paths.piSessionsRoot, { recursive: true });
  await fsp.mkdir(paths.jobLogsRoot, { recursive: true });
  await fsp.mkdir(paths.sharedRoot, { recursive: true });
  await fsp.mkdir(paths.hermesMemoryDir, { recursive: true });
  await fsp.mkdir(paths.workspacesRoot, { recursive: true });
  // Wiki & graphify roots — the actual per-project subdirs get created
  // lazily by `ensureSharedLinks` when the first job for that project
  // runs.
  await fsp.mkdir(paths.sharedWikiRoot, { recursive: true });
  await fsp.mkdir(paths.sharedGraphifyOutDir, { recursive: true });
  // piChildHome must be recreated empty every boot (DCR-004).
  await ensureEmptyDir(paths.piChildHome);
  stage("paths ensured");

  const logger = createRootLogger({
    filePath: path.join(paths.jobLogsRoot, "pi-via-discord.log"),
    level: "info",
  });

  // Mirror operator's pi auth/config into the child's HOME so pi child can
  // find its OAuth tokens / API keys. Auto-discovery dirs (extensions,
  // skills, etc.) are excluded to preserve DCR-004 isolation.
  try {
    const { homedir } = await import("node:os");
    const mirrorResult = await mirrorPiAuthIntoChildHome(homedir(), paths.piChildHome);
    logger.info(
      {
        piChildHome: paths.piChildHome,
        copied: mirrorResult.copiedItems,
        warnings: mirrorResult.warnings,
      },
      "mirrored pi auth/config into pi-child-home",
    );
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "pi auth mirror failed — pi child may need /login",
    );
  }
  stage("pi auth mirrored");

  // Write tool-specific config files into the child's HOME so memory/wiki
  // tools that default to `~/.pi/agent/...` (and would land inside the
  // wiped pi-child-home) instead point at our persistent shared dirs.
  // We always write fresh — pi-child-home is recreated empty each boot.
  try {
    const hermesConfigDir = path.join(paths.piChildHome, ".pi", "agent");
    await fsp.mkdir(hermesConfigDir, { recursive: true });
    const hermesConfigPath = path.join(hermesConfigDir, "hermes-memory-config.json");
    // Read user's real-home config (if any) and override memoryDir to our
    // shared dir. Preserves anything else the operator tuned (memoryMode,
    // policyStyle, char limits, etc.).
    const { homedir } = await import("node:os");
    const userConfigPath = path.join(homedir(), ".pi", "agent", "hermes-memory-config.json");
    let merged: Record<string, unknown> = {};
    const fs = await import("node:fs");
    if (fs.existsSync(userConfigPath)) {
      try {
        merged = JSON.parse(await fsp.readFile(userConfigPath, "utf8"));
      } catch {
        merged = {};
      }
    }
    merged.memoryDir = paths.hermesMemoryDir;
    await fsp.writeFile(hermesConfigPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
    logger.info(
      { path: hermesConfigPath, memoryDir: paths.hermesMemoryDir },
      "wrote pi-hermes-memory config (memoryDir → shared/hermes-memory)",
    );
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "hermes-memory-config write failed — pi-hermes-memory will use default (wiped each boot)",
    );
  }
  stage("tool configs written");

  const metrics = createMetricsRegistry();
  const platform = createAdapter(configModeToPlatformId(config.platform.mode));
  const redaction = compilePatterns([]);

  // pi binary resolution is best-effort here; recovery + bootstrap should not
  // fail when pi is missing. The JobDispatcher refuses to dispatch until a
  // real binary is wired, but no jobs run in P1 anyway.
  let piBinary: ResolvedPiBinary | null = opts.piBinary ?? null;
  if (piBinary === null && opts.piBinary === undefined) {
    try {
      piBinary = await platform.resolvePiBinary({
        ...(config.pi.command !== undefined ? { configured: config.pi.command } : {}),
        allowNpx: config.pi.allowNpxFallback,
        cacheKey: "pi-via-discord-bootstrap",
      });
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "pi binary not resolved at bootstrap; jobs will refuse to dispatch until wired",
      );
      piBinary = null;
    }
  }
  stage(
    piBinary !== null
      ? `pi binary resolved (${piBinary.command} v${piBinary.version ?? "?"})`
      : "pi binary not found (jobs will refuse to dispatch)",
  );

  // Resolve named user extensions/skills installed via `pi install` and
  // skill installers like `graphify install --platform pi`. Absolute entry
  // paths get merged into pi.extraExtensions / pi.extraSkills so the
  // dispatcher passes each via `--extension <path>` / `--skill <path>` to
  // every pi child. Failures are warned (item stays disabled) — we don't
  // abort startup over a missing one.
  const { homedir } = await import("node:os");
  const realHome = homedir();
  const resolvedUserExtensions: string[] = [];
  if (config.pi.userExtensions.length > 0) {
    const npmGlobalRoot = await detectNpmGlobalRoot();
    if (npmGlobalRoot === null) {
      logger.warn(
        {},
        "npm not on PATH — userExtensions cannot be resolved. Install npm and restart, or use absolute paths in pi.extraExtensions.",
      );
    } else {
      logger.info({ npmGlobalRoot }, "npm global root detected");
      for (const name of config.pi.userExtensions) {
        const result = await resolveUserExtensionEntry(npmGlobalRoot, name);
        if ("path" in result) {
          resolvedUserExtensions.push(result.path);
          logger.info({ name: result.name, path: result.path }, "user extension resolved");
        } else {
          logger.warn({ name: result.name, error: result.error }, "user extension skipped");
        }
      }
    }
    stage(
      `user extensions: ${resolvedUserExtensions.length}/${config.pi.userExtensions.length} loaded`,
    );
  }
  if (resolvedUserExtensions.length > 0) {
    (config.pi as { extraExtensions: string[] }).extraExtensions = [
      ...config.pi.extraExtensions,
      ...resolvedUserExtensions,
    ];
  }

  // Always load the bundled codex_edit_image extension so the
  // image-to-image tool is available to every pi child without the
  // operator needing to `pi install` anything. Path resolved once at
  // boot from the pi-runner package.
  (config.pi as { extraExtensions: string[] }).extraExtensions = [
    ...config.pi.extraExtensions,
    CODEX_IMAGE_EDIT_EXTENSION_PATH,
  ];
  logger.info(
    { path: CODEX_IMAGE_EDIT_EXTENSION_PATH },
    "loaded bundled codex_edit_image extension",
  );

  const resolvedUserSkills: string[] = [];
  if (config.pi.userSkills.length > 0) {
    for (const name of config.pi.userSkills) {
      const result = await resolveUserSkillEntry(realHome, name);
      if ("path" in result) {
        resolvedUserSkills.push(result.path);
        logger.info({ name: result.name, path: result.path }, "user skill resolved");
      } else {
        logger.warn({ name: result.name, error: result.error }, "user skill skipped");
      }
    }
    stage(`user skills: ${resolvedUserSkills.length}/${config.pi.userSkills.length} loaded`);
  }
  if (resolvedUserSkills.length > 0) {
    (config.pi as { extraSkills: string[] }).extraSkills = [
      ...config.pi.extraSkills,
      ...resolvedUserSkills,
    ];
  }

  // git + worktree are needed BOTH by recovery (stage 7 integrity check) and
  // by service composition, so we build them before recovery.
  const git = createGitService({ platform });
  const worktree = createWorktreeService({
    platform,
    git,
    logger,
    config: { autoInitSubmodules: config.git.autoInitSubmodules },
  });

  stage("recovery starting (db open + migrations + Discord gateway connect)");
  // Recovery owns open_db + migrate. After it returns, recovery.ctx.services.db
  // is the live, migrated Database we use for the rest of composition.
  const recovery = await recoverAndStart({
    config,
    logger,
    platform,
    worktreeService: worktree,
    ...(opts.discord !== undefined ? { discord: opts.discord } : {}),
  });
  stage(`recovery done (ready=${recovery.result.ready})`);

  const rawDb = recovery.ctx.services.db;
  if (rawDb === undefined) {
    throw new Error("bootstrap invariant: recovery completed without opening the database");
  }
  const db: Database = rawDb;

  // DEBUG: dump every settings row the bot can see right after recovery.
  // Helps diagnose multi-process DB visibility issues.
  try {
    // biome-ignore lint/suspicious/noExplicitAny: ad-hoc debug
    const rows: Array<{ key: string; value: string }> = db.raw
      .prepare("SELECT key, value FROM settings ORDER BY key")
      .all() as any;
    logger.warn(
      { dbPath: db.path, rowCount: rows.length, rows },
      "DEBUG: bot's view of settings table at startup",
    );
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "DEBUG: settings dump failed",
    );
  }

  const hook = createHookManager({ git, logger });
  const commitAuthor = createCommitAuthorBuilder({
    mode: config.git.commitAuthor,
    botIdentity: config.git.botIdentity,
    discordUserMapping: config.git.discordUserMapping,
    trailer: config.git.commitTrailer,
  });
  const protectedBranch = createProtectedBranchChecker({
    protectedBranches: config.git.protectedBranches,
    policy: config.git.protectedBranchPolicy,
  });

  const pairing = createPairingService({ db, config, logger, metrics });
  const project = createProjectService({ db, config, platform, git, logger });
  const workspace = createWorkspaceService({
    db,
    config,
    git,
    worktree,
    hook,
    logger,
    hookBinPath: () => path.join(config.paths.home, "managed-hooks"),
  });

  const riskClassifier = createRiskClassifier({ rules: builtinRiskRules, logger });

  // resolveGuildForWorkspace traverses workspace → project → guild_id.
  const workspacesRepo = createWorkspaceRepo(db);
  const projectsRepo = createProjectRepo(db);
  const safePath: SafePathRepo = createSafePathRepo(db);
  function resolveGuildForWorkspace(workspaceId: string): string | null {
    const ws = workspacesRepo.getById(workspaceId);
    if (ws === null) return null;
    const proj = projectsRepo.getById(ws.projectId);
    return proj?.guildId ?? null;
  }
  // Safe-path lookup for ApprovalService: workspace → project →
  // registered safe paths + the workspace's worktree path (for resolving
  // relative entries like "./src").
  function resolveSafePathsForWorkspace(
    workspaceId: string,
  ): { worktreePath: string; safePaths: readonly string[] } | null {
    const ws = workspacesRepo.getById(workspaceId);
    if (ws === null) return null;
    const rows = safePath.listByProject(ws.projectId);
    return {
      worktreePath: ws.worktreePath,
      safePaths: rows.map((r) => r.path),
    };
  }

  // DV-002 closure: real ApprovalService is wired into JobDispatcher below.
  // ApprovalService is created BEFORE ReplyRenderer (the latter depends on
  // outbox); we use a mutable reference to break the cycle so approval
  // decisions can call back into the renderer.
  let replyRef: ReplyRenderer | null = null;
  const approval = createApprovalService({
    db,
    config,
    logger,
    metrics,
    pairing,
    riskClassifier,
    protectedBranch,
    resolveGuildForWorkspace,
    resolveSafePathsForWorkspace,
    notifyApprovalDecided: (jobId) => {
      replyRef?.noteApprovalDecided(jobId);
    },
  });

  const outbox = createOutboxService({ db, config, logger });
  // Background probe for codex/ChatGPT subscription usage. Polls every
  // 60 s so the reply renderer can append "5h X% / W Y%" under each
  // codex turn without adding latency to the reply path.
  const codexUsageProbe = createCodexUsageProbe({ logger });
  codexUsageProbe.start(60_000);
  const reply = createReplyRenderer({
    config,
    logger,
    metrics,
    redaction,
    outbox,
    codexUsageProbe,
  });
  replyRef = reply;

  const policyExtensionPath = opts.policyExtensionPath ?? POLICY_EXTENSION_PATH;

  // Per-channel image uploads land here. `BootPaths` doesn't surface
  // the home dir directly (it only stores the derived sub-paths), so
  // read from config.paths.home which Zod guarantees is a non-empty
  // string after validation.
  let uploadsRoot: string | undefined;
  const homeDir = config.paths.home;
  if (typeof homeDir === "string" && homeDir.length > 0) {
    try {
      uploadsRoot = path.join(homeDir, ".discord-uploaded");
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), home: homeDir },
        "bootstrap: failed to build uploadsRoot",
      );
    }
  } else {
    logger.warn(
      { home: homeDir, type: typeof homeDir },
      "bootstrap: config.paths.home is not a usable string — uploadsRoot disabled",
    );
  }
  logger.info({ uploadsRoot }, "bootstrap: uploadsRoot resolved");

  const jobDispatcher = createJobDispatcher({
    db,
    config,
    platform,
    git,
    worktree,
    commitAuthor,
    logger,
    metrics,
    approval, // ← DV-002 close: real ApprovalService, not NoopApprovalService
    reply,
    policyExtensionPath,
    piChildHome: paths.piChildHome,
    ...(uploadsRoot !== undefined ? { uploadsRoot } : {}),
    piIdleKillMs: config.runtime.piIdleKillMs,
    sessionDirFor: (wsId) => path.join(paths.piSessionsRoot, wsId),
    logPathFor: (wsId, jobId) => path.join(paths.jobLogsRoot, wsId, `${jobId}.log`),
    prepareSpawnEnv: async ({ projectId, worktreePath }) => {
      await ensureSharedLinks(
        worktreePath,
        projectId,
        {
          wikiRoot: paths.sharedWikiRoot,
          graphifyOutDir: paths.sharedGraphifyOutDir,
          ...(uploadsRoot !== undefined ? { uploadsRoot } : {}),
        },
        logger,
      );
    },
  });

  // NL classifier ships with NO patterns by default. The previous bundled
  // patterns (취소→/pi cancel, 초기화→/git reset, 상태→/git status, 삭제,
  // 왜, …) were too aggressive — Korean verbs like "초기화", "삭제", "왜"
  // are too broad and matched legitimate conversational messages, blocking
  // them from reaching pi with an ambiguity-explanation system notice.
  // Until per-operator pattern registration ships (planned `/nl add` slash
  // command + nl_patterns SQLite table), the safe default is "every
  // message goes straight to pi", which is what an empty pattern list
  // produces. `builtinNLPatterns` stays exported as a fixture/reference
  // (test suite uses it) but is no longer loaded in production.
  const nlClassifier = createNLClassifier({ patterns: [], config });
  const laneRouter = createLaneRouter({ config, logger });
  const debounce = createDebounceWindow({ config, logger });
  // Drop a README explaining the channel-keyed layout once. Pi reads
  // <uploadsRoot>/README.md if the model is asked to browse uploads
  // and discovers the convention without us spamming the per-prompt
  // text with absolute paths.
  if (uploadsRoot !== undefined) {
    try {
      await fsp.mkdir(uploadsRoot, { recursive: true });
      const readmePath = path.join(uploadsRoot, "README.md");
      let alreadyExists = false;
      try {
        await fsp.access(readmePath);
        alreadyExists = true;
      } catch {
        /* not present, write a fresh one */
      }
      if (!alreadyExists) {
        await fsp.writeFile(
          readmePath,
          [
            "# Discord-uploaded files",
            "",
            "This directory holds image attachments forwarded from Discord by pi-via-discord.",
            "",
            "## Layout",
            "",
            "```",
            "<this dir>/",
            "  <discord-channel-id-1>/",
            "    IMG_1809.JPG",
            "    photo.png",
            "  <discord-channel-id-2>/",
            "    ...",
            "```",
            "",
            "Each subdirectory is named after the parent Discord channel id (NOT the thread id) —",
            "all threads under one channel share the same uploads pool.",
            "",
            "## How pi finds files",
            "",
            "- Environment variable `PI_VIA_DISCORD_UPLOADS_ROOT` points at this directory.",
            "- Each user prompt that includes an upload appears as `[image attached: <name>]`",
            "  in the text — the actual bytes live at `$PI_VIA_DISCORD_UPLOADS_ROOT/<channelId>/<name>`.",
            "- The channelId for the current thread is in `$PI_VIA_DISCORD_CHANNEL_ID`",
            "  (parent channel id when running inside a thread).",
            "",
            "Auto-generated by pi-via-discord; safe to edit, regenerated only when missing.",
            "",
          ].join("\n"),
          "utf8",
        );
        logger.info({ readmePath }, "bootstrap: wrote uploads README");
      }
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), uploadsRoot },
        "bootstrap: README write failed (non-fatal)",
      );
    }
  }
  const attachments = createAttachmentProcessor({
    config,
    redaction,
    logger,
    ...(uploadsRoot !== undefined ? { uploadsRoot } : {}),
  });
  const controlBus = createControlBus({ db, jobDispatcher, logger });

  const messagePipeline = createMessagePipeline({
    db,
    config,
    logger,
    metrics,
    pairing,
    workspace,
    project,
    nlClassifier,
    laneRouter,
    debounce,
    attachments,
    // The job-runtime JobDispatcher is structurally compatible with the
    // smaller `MessagePipelineJobDispatcher` port the pipeline declares.
    jobDispatcher: jobDispatcher as unknown as Parameters<
      typeof createMessagePipeline
    >[0]["jobDispatcher"],
    controlBus: controlBus as unknown as Parameters<typeof createMessagePipeline>[0]["controlBus"],
  });

  const services: BootServices = {
    logger,
    metrics,
    platform,
    db,
    git,
    worktree,
    hook,
    commitAuthor,
    pairing,
    workspace,
    project,
    approval,
    reply,
    outbox,
    jobDispatcher,
    messagePipeline,
    controlBus,
    piBinary,
    safePath,
    paths,
  };

  let shuttingDown = false;
  async function shutdown(reason?: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ reason }, "shutdown begin");
    try {
      // 10s is enough: per-job cancel does closeStdin + force-kill + 5s
      // wait; the outer loop then polls for `active` to drain. 30s was a
      // worst-case fudge that bites operators every Ctrl+C in practice.
      await jobDispatcher.shutdown({ timeoutMs: 10_000 });
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "dispatcher shutdown failed",
      );
    }
    try {
      codexUsageProbe.stop();
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "codex usage probe stop failed",
      );
    }
    try {
      db.close();
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "db close failed");
    }
    logger.info({}, "shutdown done");
  }

  return {
    config,
    services,
    recovery,
    piChildHome: paths.piChildHome,
    policyExtensionPath,
    shutdown,
  };
}

export { ConfigError };
