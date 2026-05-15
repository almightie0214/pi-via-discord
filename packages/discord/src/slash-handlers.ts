// docs/10-discord-spec.md §4.6 — slash command handlers.
//
// Each handler is a thin wrapper around an existing service call + a Discord
// reply formatter. Handler key is `command` for top-level commands and
// `command.subcommand` for grouped commands.

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ApprovalService,
  JobDispatcher,
  PairingService,
  ProjectService,
  WorkspacePiPool,
  WorkspaceService,
} from "@pi-via-discord/core";
import { writeSelfUpdateMarker } from "@pi-via-discord/core";
import type { GitService } from "@pi-via-discord/git";
import type { Logger } from "@pi-via-discord/observability";
import type { SafePathRepo } from "@pi-via-discord/storage";
import type { AutocompleteInteraction, ChatInputCommandInteraction } from "discord.js";
import { AttachmentBuilder } from "discord.js";

/**
 * Resolved filesystem locations the bot uses. Slash commands like
 * `/pwd` show these so the operator can see exactly where their data
 * lives without shell access.
 */
export interface BotPathInfo {
  readonly home: string;
  readonly dbPath: string;
  readonly worktreeRoot: string;
  readonly jobLogsRoot: string;
  readonly piChildHome: string;
  readonly sharedRoot: string;
  readonly hermesMemoryDir: string;
  readonly sharedWikiRoot: string;
  readonly sharedGraphifyOutDir: string;
  readonly workspacesRoot: string;
}

export interface SlashCommandServices {
  readonly pairing: PairingService;
  readonly project: ProjectService;
  readonly workspace: WorkspaceService;
  readonly jobDispatcher: JobDispatcher;
  readonly approval: ApprovalService;
  readonly git: GitService;
  readonly logger: Logger;
  /**
   * Per-project safe-path allowlist repo. Powers `/safe-path add|list|
   * remove` and is read by ApprovalService at request time to auto-
   * approve fs ops inside operator-declared zones.
   */
  readonly safePath: SafePathRepo;
  readonly paths: BotPathInfo;
  /**
   * Owner-only maintenance hooks for `/admin pi-update` and
   * `/admin self-update`. Wired from bootstrap so the handler can
   * inspect the workspace pool, refresh the pi auth/skill mirror
   * after `pi update`, and request a graceful bot shutdown that the
   * external supervisor (PM2 / NSSM / systemd) brings back.
   */
  readonly admin: {
    /** Live pi-child pool — `listAll()`, `markRecycleAfterCurrent()`, `evict()`. */
    readonly piPool: WorkspacePiPool;
    /** Recopy `~/.pi/agent/{auth,settings,skills,prompt-templates}` into the child HOME. Called after `pi update` so new spawns see the freshly-installed versions. */
    refreshPiMirror(): Promise<{ copiedItems: string[]; warnings: string[] }>;
    /** Absolute path to the bot's git checkout — used as cwd for `git pull` / `npm run build`. */
    readonly repoDir: string;
    /** Trigger the bot's normal graceful-shutdown path so the supervisor restarts it. Returns once shutdown is initiated. */
    requestShutdown(reason: string): Promise<void>;
  };
}

export interface SlashCommandContext {
  readonly interaction: ChatInputCommandInteraction;
  readonly services: SlashCommandServices;
}

export type SlashCommandHandler = (ctx: SlashCommandContext) => Promise<void>;

/** Format a Discord reply as plain text inside a triple-tick block for stability. */
function asCodeBlock(text: string, lang = ""): string {
  const clipped = text.length > 1900 ? `${text.slice(0, 1900)}\n…(truncated)` : text;
  return `\`\`\`${lang}\n${clipped}\n\`\`\``;
}

function shortError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ─── handlers ─────────────────────────────────────────────────────────────

const helpCommand: SlashCommandHandler = async ({ interaction }) => {
  await interaction.editReply(
    [
      "**pi-via-discord** — Discord bot driving the pi coding agent.",
      "",
      "**Lifecycle:** `/pair` (DM) → `/project bind` → `/task start` → talk in the thread → `/task close`.",
      "**Runtime:** `/info`, `/git status`, `/git diff`, `/logs`, `/pi cancel`.",
      "**Admin:** `/guild allow|list`, `/collaborator add|remove|list`, `/approval grant|revoke|list-grants`.",
      "",
      "Risky tool calls (push, force-push, rm -rf) ask for an in-Discord button approval before pi runs them.",
      "See https://pi.dev for pi itself. See `TROUBLESHOOTING.md` for operator issues.",
    ].join("\n"),
  );
};

const infoCommand: SlashCommandHandler = async ({ interaction, services }) => {
  const state = services.pairing.state();
  const lines = [
    "**pi-via-discord**",
    `owner: ${state.ownerId ?? "(unpaired)"}`,
    `paired mode: ${state.pairedMode ?? "(unpaired)"}`,
    `application id: ${services.pairing.getApplicationId() ?? "(none)"}`,
    `guilds allowed: ${services.pairing.listGuilds().length}`,
    `collaborators: ${services.pairing.listCollaborators().length}`,
  ];
  await interaction.editReply(lines.join("\n"));
};

const pairCommand: SlashCommandHandler = async ({ interaction, services }) => {
  if (interaction.guildId !== null) {
    await interaction.editReply("Use this command in DMs only.");
    return;
  }
  const code = interaction.options.getString("code", true);
  const result = services.pairing.tryClaimWithCode(
    code,
    { userId: interaction.user.id, guildId: null },
    { source: "discord_command", actor: interaction.user.id },
  );
  if (result.ok) {
    await interaction.editReply(`Paired as owner (${result.ownerId}).`);
  } else {
    await interaction.editReply(`Failed: ${result.reason}.`);
  }
};

// ── /project ──

function inferChannelType(interaction: ChatInputCommandInteraction): "text" | "forum" {
  // Discord channel type 15 = GuildForum.
  return (interaction.channel as { type?: number } | null)?.type === 15 ? "forum" : "text";
}

function inferChannelName(interaction: ChatInputCommandInteraction): string {
  return (interaction.channel as { name?: string } | null)?.name ?? interaction.channelId;
}

const projectBind: SlashCommandHandler = async ({ interaction, services }) => {
  if (interaction.guildId === null) {
    await interaction.editReply("`/project bind` must run inside a guild channel.");
    return;
  }
  const repoRaw = interaction.options.getString("repo") ?? process.cwd();
  const name = interaction.options.getString("name") ?? undefined;
  const remote = interaction.options.getString("remote") ?? undefined;
  const moveProjectId = interaction.options.getString("move-project-id") ?? undefined;
  const skipValidation = interaction.options.getBoolean("skip-validation") ?? false;
  const createIfMissing = interaction.options.getBoolean("create") ?? false;

  // Resolve `repo:` to an absolute path. If the operator passes a bare
  // name (no slashes, no drive letter, no leading dot) AND `create:true`,
  // treat it as a project NAME and place the new repo under the bot's
  // `workspaces/` root — keeps auto-created projects tidy in one place.
  // Anything that looks path-like (./foo, ../bar, /abs/path, C:\...) is
  // used as-is so users with existing repo layouts aren't surprised.
  const looksLikeBareName =
    repoRaw.length > 0 &&
    !repoRaw.includes("/") &&
    !repoRaw.includes("\\") &&
    !repoRaw.includes(":") &&
    !repoRaw.startsWith(".");
  const repo =
    createIfMissing && looksLikeBareName
      ? path.join(services.paths.workspacesRoot, repoRaw)
      : repoRaw;
  try {
    const r = await services.project.bind(
      {
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        channelName: inferChannelName(interaction),
        channelType: inferChannelType(interaction),
        repoPath: repo,
        ...(name !== undefined ? { name } : {}),
        ...(remote !== undefined ? { canonicalRemote: remote } : {}),
        ...(moveProjectId !== undefined ? { moveExistingProjectId: moveProjectId } : {}),
        ...(skipValidation ? { skipRepoValidation: true } : {}),
        ...(createIfMissing ? { createIfMissing: true } : {}),
      },
      { source: "discord_command", actor: interaction.user.id },
    );
    if (r.ok) {
      // When the operator opted into `create:true`, they're delegating
      // the whole project dir to the bot from scratch. Auto-register
      // the repo root as a safe path so subsequent bash/ctx_execute
      // operations don't trigger an approval storm on what is, by
      // definition, bot-managed territory. For existing-repo binds we
      // do NOT auto-register — operator may have pre-existing files
      // they don't want bot to touch without explicit approval.
      let autoSafeAdded = false;
      if (createIfMissing) {
        try {
          const addResult = services.safePath.add({
            projectId: r.project.id,
            path: r.project.repoPath,
            addedBy: `system:auto_bind:${interaction.user.id}`,
          });
          autoSafeAdded = addResult.created;
        } catch (err) {
          services.logger.warn(
            { err: err instanceof Error ? err.message : String(err), projectId: r.project.id },
            "auto safe-path add after create:true bind failed",
          );
        }
      }
      const safeNote = autoSafeAdded
        ? `\nAuto-registered repo as safe path (\`${r.project.repoPath}\`) — bash/ctx ops inside won't ask per-call. Use \`/safe-path list\` to review.`
        : "";
      await interaction.editReply(
        `Bound. Project: **${r.project.name}** (id: ${r.project.id})${safeNote}`,
      );
    } else {
      await interaction.editReply(`Bind failed: ${r.reason}.`);
    }
  } catch (err) {
    await interaction.editReply(`Bind error: ${shortError(err)}`);
  }
};

const projectUnbind: SlashCommandHandler = async ({ interaction, services }) => {
  if (interaction.guildId === null) {
    await interaction.editReply("`/project unbind` must run inside a guild channel.");
    return;
  }
  const r = await services.project.unbind(interaction.channelId, interaction.guildId, {
    source: "discord_command",
    actor: interaction.user.id,
  });
  await interaction.editReply(r.ok ? "Unbound." : `Unbind failed: ${r.reason}.`);
};

const projectMove: SlashCommandHandler = async ({ interaction, services }) => {
  if (interaction.guildId === null) {
    await interaction.editReply("`/project move` must run inside a guild channel.");
    return;
  }
  const toChannel = interaction.options.getChannel("to-channel", true);
  const force = interaction.options.getBoolean("force") ?? false;
  const toChannelType = (toChannel as { type?: number }).type === 15 ? "forum" : "text";
  const toChannelName = (toChannel as { name?: string }).name ?? toChannel.id;
  const r = await services.project.move(
    {
      fromChannelId: interaction.channelId,
      toChannelId: toChannel.id,
      toChannelName,
      toChannelType,
      guildId: interaction.guildId,
      force,
    },
    { source: "discord_command", actor: interaction.user.id },
  );
  await interaction.editReply(r.ok ? "Moved." : `Move failed: ${r.reason}.`);
};

const projectList: SlashCommandHandler = async ({ interaction, services }) => {
  const projects = services.project.list({
    ...(interaction.guildId !== null ? { guildId: interaction.guildId } : {}),
  });
  if (projects.length === 0) {
    await interaction.editReply("No projects bound.");
    return;
  }
  const lines = projects.map((p) => `• \`${p.name}\` (${p.id}) — ${p.repoPath}`);
  await interaction.editReply(lines.join("\n"));
};

const projectStatus: SlashCommandHandler = async ({ interaction, services }) => {
  if (interaction.guildId === null) {
    await interaction.editReply("`/project status` must run inside a guild channel.");
    return;
  }
  const r = await services.project.status(interaction.channelId, interaction.guildId);
  if (r === null) {
    await interaction.editReply("This channel is not bound.");
    return;
  }
  await interaction.editReply(asCodeBlock(JSON.stringify(r, null, 2), "json"));
};

// ── /task ──

const taskStart: SlashCommandHandler = async ({ interaction, services }) => {
  if (interaction.guildId === null) {
    await interaction.editReply("`/task start` must run inside a guild channel.");
    return;
  }
  const slug = interaction.options.getString("slug") ?? undefined;
  const base = interaction.options.getString("base") ?? undefined;
  const isPrivate = interaction.options.getBoolean("private") ?? false;

  // Discord thread creation callback. WorkspaceService calls back into this
  // to produce the thread; we route through interaction.channel.threads.create.
  const createThread = async (opts: {
    parentChannelId: string;
    name: string;
    type: "PUBLIC" | "PRIVATE";
    autoArchiveMinutes: number;
  }): Promise<{ threadId: string; threadName: string }> => {
    const channel = interaction.channel as {
      threads?: {
        create: (opts: {
          name: string;
          autoArchiveDuration: number;
          type?: number;
        }) => Promise<{ id: string; name: string }>;
      };
    } | null;
    if (channel?.threads === undefined) {
      throw new Error("channel does not support threads");
    }
    // Discord type 11 = PublicThread, 12 = PrivateThread.
    const r = await channel.threads.create({
      name: opts.name,
      autoArchiveDuration: opts.autoArchiveMinutes,
      type: opts.type === "PRIVATE" ? 12 : 11,
    });
    return { threadId: r.id, threadName: r.name };
  };

  const r = await services.workspace.startTask(
    {
      guildId: interaction.guildId,
      parentChannelId: interaction.channelId,
      requestedBy: interaction.user.id,
      ...(slug !== undefined ? { slug } : {}),
      ...(base !== undefined ? { baseBranch: base } : {}),
      privateThread: isPrivate,
      createThread,
    },
    { source: "discord_command", actor: interaction.user.id },
  );
  if (r.ok) {
    await interaction.editReply(
      `Task started. Thread: <#${r.threadId}>  Branch: \`${r.branchName}\``,
    );
  } else {
    await interaction.editReply(`Task start failed: ${r.reason}.`);
  }
};

const taskClose: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = services.workspace.getByThread(interaction.channelId);
  if (ws === null) {
    await interaction.editReply("This thread is not a managed workspace.");
    return;
  }
  const force = interaction.options.getBoolean("force") ?? false;
  const removeWorktree = interaction.options.getBoolean("remove-worktree") ?? false;
  const removeBranch = interaction.options.getBoolean("remove-branch") ?? false;
  const r = await services.workspace.closeTask(
    {
      workspaceId: ws.id,
      requestedBy: interaction.user.id,
      force,
      removeWorktree,
      removeBranch,
    },
    { source: "discord_command", actor: interaction.user.id },
  );
  await interaction.editReply(r.ok ? "Closed." : `Close failed: ${r.reason}.`);
};

const taskReset: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = services.workspace.getByThread(interaction.channelId);
  if (ws === null) {
    await interaction.editReply("This thread is not a managed workspace.");
    return;
  }
  const allowFromActive = interaction.options.getBoolean("allow-active") ?? false;
  const r = await services.workspace.resetTask(
    { workspaceId: ws.id, requestedBy: interaction.user.id, allowFromActive },
    { source: "discord_command", actor: interaction.user.id },
  );
  await interaction.editReply(r.ok ? "Reset." : `Reset failed: ${r.reason}.`);
};

const taskList: SlashCommandHandler = async ({ interaction, services }) => {
  if (interaction.guildId === null) {
    await interaction.editReply("`/task list` must run inside a guild channel.");
    return;
  }
  const entries = services.workspace.listTasks({ guildId: interaction.guildId });
  if (entries.length === 0) {
    await interaction.editReply("No workspaces.");
    return;
  }
  const lines = entries.map(
    (e) => `• ${e.status} \`${e.branchName}\` — <#${e.threadId}> (${e.workspace.id})`,
  );
  await interaction.editReply(lines.join("\n"));
};

// ── /git ──

function workspaceFromThreadOrReply(
  interaction: ChatInputCommandInteraction,
  services: SlashCommandServices,
): { worktreePath: string; baselineCommit: string | null } | null {
  const ws = services.workspace.getByThread(interaction.channelId);
  if (ws === null) {
    interaction.editReply("This thread is not a managed workspace.").catch(() => {});
    return null;
  }
  return { worktreePath: ws.worktreePath, baselineCommit: ws.baselineCommit };
}

const gitDiff: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = workspaceFromThreadOrReply(interaction, services);
  if (ws === null) return;
  const stat = interaction.options.getBoolean("stat") ?? false;
  const from = interaction.options.getString("from") ?? ws.baselineCommit ?? "HEAD~1";
  try {
    if (stat) {
      const files = await services.git.diffStats({ cwd: ws.worktreePath, from });
      const lines =
        files.length === 0 ? "(no changes)" : files.map((f) => `${f.status}\t${f.path}`).join("\n");
      await interaction.editReply(asCodeBlock(lines, "diff"));
    } else {
      const out = await services.git.diffShort({ cwd: ws.worktreePath, ref: from });
      await interaction.editReply(asCodeBlock(out || "(no changes)", "diff"));
    }
  } catch (err) {
    await interaction.editReply(`git diff failed: ${shortError(err)}`);
  }
};

const gitStatus: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = workspaceFromThreadOrReply(interaction, services);
  if (ws === null) return;
  try {
    const r = await services.git.status({ cwd: ws.worktreePath });
    await interaction.editReply(asCodeBlock(JSON.stringify(r, null, 2), "json"));
  } catch (err) {
    await interaction.editReply(`git status failed: ${shortError(err)}`);
  }
};

const gitLog: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = workspaceFromThreadOrReply(interaction, services);
  if (ws === null) return;
  const limit = interaction.options.getInteger("limit") ?? 10;
  try {
    const r = await services.git.log({ cwd: ws.worktreePath, limit });
    await interaction.editReply(asCodeBlock(r || "(no commits)"));
  } catch (err) {
    await interaction.editReply(`git log failed: ${shortError(err)}`);
  }
};

const gitNotYet: SlashCommandHandler = async ({ interaction }) => {
  // /git commit, /git push, /git force-push: approval-gated. The path
  // routes through requireApprovalForDirectCommand + then a parent-side
  // git command runner. Parent-side direct-git-commands are not in the
  // v1.0 surface — task threads use pi for these. We log the intent and
  // surface a friendly "use pi instead" hint.
  await interaction.editReply(
    "Direct git commit/push from slash commands is not yet wired in v1.0 — ask pi inside the task thread to run `git commit` / `git push` and it'll go through the same approval flow.",
  );
};

// ── /approval ──

const approvalHistory: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = services.workspace.getByThread(interaction.channelId);
  if (ws === null) {
    await interaction.editReply("This thread is not a managed workspace.");
    return;
  }
  // The approval service exposes `resumePendingApprovals` + `listActiveGrants`,
  // not a generic history reader. For history we render the active-grants
  // list + a `(history queries are read directly from SQL)` hint.
  const grants = services.approval.listActiveGrants(ws.id);
  if (grants.length === 0) {
    await interaction.editReply("No active grants in this workspace.");
    return;
  }
  const lines = grants.map(
    (g) => `• \`${g.action}\` scope=${g.scope} target=${g.targetRef ?? "-"} expires=${g.expiresAt}`,
  );
  await interaction.editReply(lines.join("\n"));
};

const approvalGrant: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = services.workspace.getByThread(interaction.channelId);
  if (ws === null) {
    await interaction.editReply("This thread is not a managed workspace.");
    return;
  }
  const action = interaction.options.getString("action", true);
  const scope = interaction.options.getString("scope", true) as
    | "action_only"
    | "exact_args"
    | "target_ref";
  const durationMin = interaction.options.getInteger("duration-min", true);
  const target = interaction.options.getString("target") ?? undefined;
  const grant = services.approval.grantTimeScoped({
    workspaceId: ws.id,
    action,
    scope,
    ...(target !== undefined ? { targetRef: target } : {}),
    grantedBy: interaction.user.id,
    durationMs: durationMin * 60_000,
  });
  await interaction.editReply(
    `Granted. id=${grant.id} action=${grant.action} scope=${grant.scope} expires=${grant.expiresAt}`,
  );
};

const approvalRevoke: SlashCommandHandler = async ({ interaction, services }) => {
  const id = interaction.options.getString("id", true);
  try {
    services.approval.revokeGrant(id, interaction.user.id, "discord_command");
    await interaction.editReply("Revoked.");
  } catch (err) {
    await interaction.editReply(`Revoke failed: ${shortError(err)}`);
  }
};

const approvalListGrants: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = services.workspace.getByThread(interaction.channelId);
  if (ws === null) {
    await interaction.editReply("This thread is not a managed workspace.");
    return;
  }
  const grants = services.approval.listActiveGrants(ws.id);
  if (grants.length === 0) {
    await interaction.editReply("No active grants.");
    return;
  }
  const lines = grants.map(
    (g) =>
      `• id=\`${g.id}\` action=${g.action} scope=${g.scope} target=${g.targetRef ?? "-"} expires=${g.expiresAt}`,
  );
  await interaction.editReply(lines.join("\n"));
};

// ── /guild ──

const guildAllow: SlashCommandHandler = async ({ interaction, services }) => {
  if (interaction.guildId === null) {
    await interaction.editReply("`/guild allow` must run inside a guild.");
    return;
  }
  services.pairing.allowGuild(interaction.guildId, {
    source: "discord_command",
    actor: interaction.user.id,
  });
  await interaction.editReply(`Allowed guild ${interaction.guildId}.`);
};

const guildRevoke: SlashCommandHandler = async ({ interaction, services }) => {
  if (interaction.guildId === null) {
    await interaction.editReply("`/guild revoke` must run inside a guild.");
    return;
  }
  services.pairing.revokeGuild(interaction.guildId, {
    source: "discord_command",
    actor: interaction.user.id,
  });
  await interaction.editReply(`Revoked guild ${interaction.guildId}.`);
};

const guildList: SlashCommandHandler = async ({ interaction, services }) => {
  const guilds = services.pairing.listGuilds();
  if (guilds.length === 0) {
    await interaction.editReply("(no guilds allow-listed)");
    return;
  }
  await interaction.editReply(guilds.map((g) => `• ${g}`).join("\n"));
};

// ── /collaborator ──

const collaboratorAdd: SlashCommandHandler = async ({ interaction, services }) => {
  const user = interaction.options.getUser("user", true);
  const role = interaction.options.getString("role", true) as "viewer" | "contributor";
  const note = interaction.options.getString("note");
  services.pairing.addCollaborator(user.id, role, note ?? null, {
    source: "discord_command",
    actor: interaction.user.id,
  });
  await interaction.editReply(`Added ${user.username} as ${role}.`);
};

const collaboratorRemove: SlashCommandHandler = async ({ interaction, services }) => {
  const user = interaction.options.getUser("user", true);
  services.pairing.removeCollaborator(user.id, {
    source: "discord_command",
    actor: interaction.user.id,
  });
  await interaction.editReply(`Removed ${user.username}.`);
};

const collaboratorList: SlashCommandHandler = async ({ interaction, services }) => {
  const collabs = services.pairing.listCollaborators();
  if (collabs.length === 0) {
    await interaction.editReply("(no collaborators)");
    return;
  }
  const lines = collabs.map((c) => `• <@${c.userId}> — ${c.role}${c.note ? ` — ${c.note}` : ""}`);
  await interaction.editReply(lines.join("\n"));
};

// ── /pi ──

const piCancel: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = services.workspace.getByThread(interaction.channelId);
  if (ws === null) {
    await interaction.editReply("This thread is not a managed workspace.");
    return;
  }
  const active = services.jobDispatcher.getActiveJob(ws.id);
  if (active === null) {
    await interaction.editReply("No active job to cancel in this workspace.");
    return;
  }
  const r = await services.jobDispatcher.cancel({
    workspaceId: ws.id,
    jobId: active.jobId,
    reason: "discord_command:/pi cancel",
    requestedBy: interaction.user.id,
  });
  await interaction.editReply(
    r.cancelled ? "Cancellation requested." : `Cancel did not take effect: ${r.reason}.`,
  );
};

const piMode: SlashCommandHandler = async ({ interaction }) => {
  // Mode-switch wiring lands when pi RPC `set_steering_mode` is wired
  // (M8 control-bus.ts:76 leaves a TODO marker). For v1.0 we accept the
  // command but return a not-yet-implemented hint.
  const kind = interaction.options.getString("kind", true);
  await interaction.editReply(
    `Mode switch (\`${kind}\`) is not yet wired in v1.0; the choice is recognized but the pi-runtime mode change RPC ships with a follow-up.`,
  );
};

// ─── /pi <generic-RPC> handlers ──────────────────────────────────────────
//
// All of these dispatch a single pi RPC through JobDispatcher.callPiRpc.
// Common pre-flight: confirm the channel is a workspace thread and pi
// is alive (callPiRpc throws if not).

async function requireWorkspace(
  interaction: ChatInputCommandInteraction,
  services: SlashCommandServices,
): Promise<{ id: string; worktreePath: string } | null> {
  const ws = services.workspace.getByThread(interaction.channelId);
  if (ws === null) {
    await interaction.editReply("This thread is not a managed workspace. Use `/task start` first.");
    return null;
  }
  return { id: ws.id, worktreePath: ws.worktreePath };
}

type PiModelInfo = {
  readonly provider?: unknown;
  readonly id?: unknown;
  readonly modelId?: unknown;
  readonly name?: unknown;
  readonly label?: unknown;
};

type NormalizedPiModel = {
  readonly provider: string;
  readonly id: string;
  readonly name?: string;
};

function normalizePiModel(model: PiModelInfo): NormalizedPiModel | null {
  const provider = typeof model.provider === "string" ? model.provider : "";
  const id =
    typeof model.id === "string"
      ? model.id
      : typeof model.modelId === "string"
        ? model.modelId
        : "";
  if (provider.length === 0 || id.length === 0) return null;
  const displayName =
    typeof model.name === "string"
      ? model.name
      : typeof model.label === "string"
        ? model.label
        : undefined;
  return displayName ? { provider, id, name: displayName } : { provider, id };
}

function fullModelId(model: NormalizedPiModel): string {
  return `${model.provider}/${model.id}`;
}

function splitModelReference(ref: string): { provider: string; modelId: string } | null {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return null;
  return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

function stripThinkingSuffix(pattern: string): string {
  const idx = pattern.lastIndexOf(":");
  if (idx === -1) return pattern;
  const suffix = pattern.slice(idx + 1);
  return ["off", "minimal", "low", "medium", "high", "xhigh"].includes(suffix)
    ? pattern.slice(0, idx)
    : pattern;
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[|\\{}()[\]^$+.]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function modelMatchesPattern(model: NormalizedPiModel, rawPattern: string): boolean {
  const pattern = stripThinkingSuffix(rawPattern.trim());
  if (pattern.length === 0) return false;
  const full = fullModelId(model);
  const lower = pattern.toLowerCase();
  if (pattern.includes("*") || pattern.includes("?")) {
    const re = wildcardToRegExp(pattern);
    return re.test(full) || re.test(model.id);
  }
  if (full.toLowerCase() === lower || model.id.toLowerCase() === lower) return true;
  return (
    model.id.toLowerCase().includes(lower) ||
    (model.name !== undefined && model.name.toLowerCase().includes(lower))
  );
}

function filterEnabledModels(
  models: readonly NormalizedPiModel[],
  enabledPatterns: readonly string[] | undefined,
): NormalizedPiModel[] {
  if (enabledPatterns === undefined || enabledPatterns.length === 0) return [...models];
  const seen = new Set<string>();
  const enabled: NormalizedPiModel[] = [];
  for (const pattern of enabledPatterns) {
    for (const model of models) {
      const full = fullModelId(model);
      if (!seen.has(full) && modelMatchesPattern(model, pattern)) {
        seen.add(full);
        enabled.push(model);
      }
    }
  }
  return enabled;
}

async function settingsFilePaths(services: SlashCommandServices): Promise<string[]> {
  const paths = [
    path.join(os.homedir(), ".pi", "agent", "settings.json"),
    path.join(services.paths.piChildHome, ".pi", "agent", "settings.json"),
  ];
  return [...new Set(paths)];
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function readEnabledModelPatterns(
  services: SlashCommandServices,
): Promise<string[] | undefined> {
  for (const filePath of await settingsFilePaths(services)) {
    const settings = await readJsonFile(filePath);
    const enabledModels = settings?.enabledModels;
    if (Array.isArray(enabledModels)) {
      return enabledModels.filter((item): item is string => typeof item === "string");
    }
  }
  return undefined;
}

async function writeEnabledModelPatterns(
  services: SlashCommandServices,
  patterns: readonly string[] | undefined,
): Promise<void> {
  for (const filePath of await settingsFilePaths(services)) {
    const settings = (await readJsonFile(filePath)) ?? {};
    if (patterns === undefined) {
      delete settings.enabledModels;
    } else {
      settings.enabledModels = [...patterns];
    }
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(`${filePath}.tmp`, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    await fsp.rename(`${filePath}.tmp`, filePath);
  }
}

async function getPiModels(
  services: SlashCommandServices,
  workspaceId: string,
): Promise<NormalizedPiModel[]> {
  const r = (await services.jobDispatcher.callPiRpc({
    workspaceId,
    type: "get_available_models",
  })) as { models?: PiModelInfo[] } | null;
  return (r?.models ?? []).map(normalizePiModel).filter((m): m is NormalizedPiModel => m !== null);
}

function formatModelLines(
  models: readonly NormalizedPiModel[],
  enabledPatterns?: readonly string[],
): string[] {
  const enabled = new Set(filterEnabledModels(models, enabledPatterns).map(fullModelId));
  return models.map((m) => {
    const status = enabled.has(fullModelId(m)) ? "✓" : "✗";
    return `${status} ${fullModelId(m)}${m.name ? ` — ${m.name}` : ""}`;
  });
}

function truncateLines(header: string, lines: readonly string[]): string {
  const out = [header];
  for (const line of lines) {
    const next = [...out, line].join("\n");
    if (next.length > 1900) {
      out.push(`…(${lines.length - out.length + 1} more)`);
      break;
    }
    out.push(line);
  }
  return out.join("\n");
}

const piModel: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = await requireWorkspace(interaction, services);
  if (ws === null) return;
  const selected = interaction.options.getString("model", true);
  const ref = splitModelReference(selected);
  if (ref === null) {
    await interaction.editReply("Select a model from the autocomplete list (`provider/model-id`).");
    return;
  }
  try {
    const models = await getPiModels(services, ws.id);
    const enabled = filterEnabledModels(models, await readEnabledModelPatterns(services));
    if (!enabled.some((m) => fullModelId(m) === selected)) {
      await interaction.editReply(
        `Model is not enabled for this workspace: \`${selected}\`. Use \`/pi scoped-models action:enable\` first.`,
      );
      return;
    }
    await services.jobDispatcher.callPiRpc({
      workspaceId: ws.id,
      type: "set_model",
      params: ref,
    });
    await interaction.editReply(`Model set: \`${selected}\`.`);
  } catch (err) {
    await interaction.editReply(`set_model failed: ${shortError(err)}`);
  }
};

const piModels: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = await requireWorkspace(interaction, services);
  if (ws === null) return;
  try {
    const models = await getPiModels(services, ws.id);
    if (models.length === 0) {
      await interaction.editReply("Pi reported no available models. Check pi auth.");
      return;
    }
    const enabled = filterEnabledModels(models, await readEnabledModelPatterns(services));
    await interaction.editReply(
      truncateLines(
        `**Enabled models** (${enabled.length}/${models.length})`,
        enabled.map((m) => `• \`${fullModelId(m)}\`${m.name ? ` — ${m.name}` : ""}`),
      ),
    );
  } catch (err) {
    await interaction.editReply(`get_available_models failed: ${shortError(err)}`);
  }
};

const piScopedModels: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = await requireWorkspace(interaction, services);
  if (ws === null) return;
  const action = interaction.options.getString("action") ?? "list";
  try {
    const models = await getPiModels(services, ws.id);
    if (models.length === 0) {
      await interaction.editReply("Pi reported no available models. Check pi auth.");
      return;
    }
    const current = await readEnabledModelPatterns(services);
    const selected = interaction.options.getString("model");

    if (action === "enable" || action === "disable") {
      if (selected === null) {
        await interaction.editReply("`model` is required for enable/disable.");
        return;
      }
      if (!models.some((m) => fullModelId(m) === selected)) {
        await interaction.editReply(`Unknown model: \`${selected}\`.`);
        return;
      }
      const allIds = models.map(fullModelId);
      const currentIds = new Set(filterEnabledModels(models, current).map(fullModelId));
      if (action === "enable") currentIds.add(selected);
      else currentIds.delete(selected);
      const next = currentIds.size === allIds.length ? undefined : allIds.filter((id) => currentIds.has(id));
      await writeEnabledModelPatterns(services, next);
      const snap = services.admin.piPool.get(ws.id);
      if (snap !== undefined && !snap.hasActiveJob) {
        await services.admin.piPool.evict(ws.id, "scoped models changed");
      } else if (snap !== undefined) {
        services.admin.piPool.markRecycleAfterCurrent(ws.id);
      }
      const verb = action === "enable" ? "Enabled" : "Disabled";
      await interaction.editReply(
        `${verb}: \`${selected}\`. The workspace pi process will reload scoped models on next spawn.`,
      );
      return;
    }

    await interaction.editReply(
      truncateLines(`**Scoped models** (${models.length} total)`, formatModelLines(models, current)),
    );
  } catch (err) {
    await interaction.editReply(`scoped-models failed: ${shortError(err)}`);
  }
};

const piThinking: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = await requireWorkspace(interaction, services);
  if (ws === null) return;
  const level = interaction.options.getString("level", true);
  try {
    await services.jobDispatcher.callPiRpc({
      workspaceId: ws.id,
      type: "set_thinking_level",
      params: { level },
    });
    await interaction.editReply(`Thinking level set to \`${level}\`.`);
  } catch (err) {
    await interaction.editReply(`set_thinking_level failed: ${shortError(err)}`);
  }
};

const piStats: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = await requireWorkspace(interaction, services);
  if (ws === null) return;
  try {
    const r = (await services.jobDispatcher.callPiRpc({
      workspaceId: ws.id,
      type: "get_session_stats",
    })) as Record<string, unknown> | null;
    await interaction.editReply(asCodeBlock(JSON.stringify(r ?? {}, null, 2), "json"));
  } catch (err) {
    await interaction.editReply(`get_session_stats failed: ${shortError(err)}`);
  }
};

const piCompact: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = await requireWorkspace(interaction, services);
  if (ws === null) return;
  const instructions = interaction.options.getString("instructions") ?? undefined;
  try {
    await services.jobDispatcher.callPiRpc({
      workspaceId: ws.id,
      type: "compact",
      params: instructions !== undefined ? { customInstructions: instructions } : {},
      // Compaction calls into an LLM internally — give it room.
      timeoutMs: 120_000,
    });
    await interaction.editReply("Compaction requested. Pi will compress its session context.");
  } catch (err) {
    await interaction.editReply(`compact failed: ${shortError(err)}`);
  }
};

const piRename: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = await requireWorkspace(interaction, services);
  if (ws === null) return;
  const name = interaction.options.getString("name", true).trim();
  if (name === "") {
    await interaction.editReply("Name cannot be empty.");
    return;
  }
  try {
    await services.jobDispatcher.callPiRpc({
      workspaceId: ws.id,
      type: "set_session_name",
      params: { name },
    });
    await interaction.editReply(`Session renamed to \`${name}\`.`);
  } catch (err) {
    await interaction.editReply(`set_session_name failed: ${shortError(err)}`);
  }
};

const piNew: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = await requireWorkspace(interaction, services);
  if (ws === null) return;
  try {
    await services.jobDispatcher.callPiRpc({
      workspaceId: ws.id,
      type: "new_session",
      params: {},
    });
    await interaction.editReply(
      "Fresh session started. Previous session memory is no longer in pi's context (the JSONL file on disk is preserved).",
    );
  } catch (err) {
    await interaction.editReply(`new_session failed: ${shortError(err)}`);
  }
};

const piBranch: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = await requireWorkspace(interaction, services);
  if (ws === null) return;
  try {
    // `from:<session-id>` lets the operator fork from ANY session listed
    // by /pi tree, not just the live one. When omitted we fall back to
    // the workspace's current `piSessionId` (captured at first spawn —
    // see dispatcher's get_state call) so the common "fork the current
    // session" path stays a one-tap command.
    const explicitParent = interaction.options.getString("from") ?? undefined;
    const wsRow = services.workspace.getByThread(interaction.channelId);
    const parent = explicitParent ?? wsRow?.piSessionId ?? undefined;
    await services.jobDispatcher.callPiRpc({
      workspaceId: ws.id,
      type: "new_session",
      params: parent !== undefined ? { parentSession: parent } : {},
    });
    await interaction.editReply(
      parent !== undefined
        ? `Branched session created (parent: \`${parent}\`${explicitParent !== undefined ? " — explicit" : ""}).`
        : "Branched session created (no parent recorded — equivalent to /pi new).",
    );
  } catch (err) {
    await interaction.editReply(`new_session (branch) failed: ${shortError(err)}`);
  }
};

const piClone: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = await requireWorkspace(interaction, services);
  if (ws === null) return;
  try {
    await services.jobDispatcher.callPiRpc({
      workspaceId: ws.id,
      type: "clone",
      params: {},
    });
    await interaction.editReply("Session cloned. Pi is now working on a duplicate.");
  } catch (err) {
    await interaction.editReply(`clone failed: ${shortError(err)}`);
  }
};

/**
 * Read just enough of a pi session JSONL to extract:
 *   - the session id (from the leading `{type:"session", id}` record)
 *   - the first user-message text (so the operator can recognize the
 *     session by what they asked it to do)
 *
 * Pi sessions can grow to megabytes; we cap the read at 64 KiB which
 * comfortably covers the metadata header + first prompt even with
 * verbose tool calls in between.
 */
async function previewPiSession(
  filePath: string,
): Promise<{ id: string | null; firstUserText: string | null; mtime: Date }> {
  const fs = await import("node:fs");
  const fsp = await import("node:fs/promises");
  const stat = await fsp.stat(filePath);

  // Read up to 64 KiB; that's plenty for first prompt.
  const cap = 64 * 1024;
  const len = Math.min(stat.size, cap);
  const handle = await fsp.open(filePath, "r");
  let chunk: Buffer;
  try {
    chunk = Buffer.alloc(len);
    if (len > 0) await handle.read(chunk, 0, len, 0);
  } finally {
    await handle.close();
  }
  // If we truncated in the middle of a line, drop the partial tail so
  // JSON.parse doesn't choke. Trailing newline-or-nothing is fine.
  const text = chunk.toString("utf8");
  const lines = text.split(/\r?\n/);
  if (stat.size > cap && lines.length > 0) lines.pop();

  let id: string | null = null;
  let firstUserText: string | null = null;
  for (const line of lines) {
    if (line.length === 0) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof rec !== "object" || rec === null) continue;
    const r = rec as Record<string, unknown>;
    if (id === null && r.type === "session" && typeof r.id === "string") {
      id = r.id;
    }
    if (firstUserText === null && r.type === "message") {
      const msg = r.message as Record<string, unknown> | undefined;
      if (msg?.role === "user" && Array.isArray(msg.content)) {
        for (const part of msg.content as Array<Record<string, unknown>>) {
          if (part?.type === "text" && typeof part.text === "string") {
            firstUserText = part.text;
            break;
          }
        }
      }
    }
    if (id !== null && firstUserText !== null) break;
  }
  // Strip the bot-added `[Discord workspace: ...]` header so the
  // preview shows the operator's *actual* prompt, not metadata.
  if (firstUserText !== null) {
    firstUserText = firstUserText.replace(/^\[Discord workspace:[^\]]*\]\s*/u, "").trim();
  }
  void fs; // (keep esm import shape uniform with the rest of the file)
  return { id, firstUserText, mtime: stat.mtime };
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
}

function formatLocalShort(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

const piTree: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = await requireWorkspace(interaction, services);
  if (ws === null) return;
  // We read the workspace's session directory directly (bot owns it,
  // pi just writes JSONL there). Each .jsonl is one session; we show
  // session id + first user prompt + last-activity time so the
  // operator can recognize what each branch is about.
  const fs = await import("node:fs/promises");
  const sessionDir = path.join(services.paths.home, "pi-sessions", ws.id);
  try {
    const entries = await fs.readdir(sessionDir, { withFileTypes: true });
    const files = entries.filter((e) => e.isFile() && e.name.endsWith(".jsonl"));
    if (files.length === 0) {
      await interaction.editReply("No sessions yet for this workspace.");
      return;
    }
    // Sort by filename (which begins with ISO timestamp) — oldest first.
    files.sort((a, b) => a.name.localeCompare(b.name));

    // Read previews in parallel — small files, small count.
    const previews = await Promise.all(
      files.map(async (f) => {
        const full = path.join(sessionDir, f.name);
        try {
          const p = await previewPiSession(full);
          return { name: f.name, ...p };
        } catch (err) {
          return {
            name: f.name,
            id: null as string | null,
            firstUserText: null as string | null,
            mtime: new Date(0),
            error: shortError(err),
          };
        }
      }),
    );

    const wsRow = services.workspace.getByThread(interaction.channelId);
    const currentId = wsRow?.piSessionId ?? null;

    const blocks: string[] = ["**Sessions** (this workspace)"];
    for (const p of previews) {
      const idStr = p.id ?? "(unknown-id)";
      const marker = idStr === currentId ? " ← current" : "";
      const when = formatLocalShort(p.mtime);
      const preview =
        p.firstUserText !== null && p.firstUserText.length > 0
          ? truncate(p.firstUserText.replace(/\s+/g, " "), 140)
          : "_(no user message recorded)_";
      blocks.push(`• \`${idStr}\`  — ${when}${marker}\n  ${preview}`);
    }
    blocks.push("");
    blocks.push("Fork from a listed session with: `/pi branch from:<id>`");

    // Discord caps replies at 2000 chars. Truncate from the *end* so
    // newest (most likely interesting) sessions stay visible.
    let body = blocks.join("\n");
    if (body.length > 1900) {
      body = `${body.slice(0, 1880)}\n…(truncated)`;
    }
    await interaction.editReply(body);
  } catch (err) {
    await interaction.editReply(`tree read failed: ${shortError(err)}`);
  }
};

// ── /logs ──

const logsCommand: SlashCommandHandler = async ({ interaction, services }) => {
  const ws = services.workspace.getByThread(interaction.channelId);
  if (ws === null) {
    await interaction.editReply("This command must run inside a managed workspace thread.");
    return;
  }
  const requested = interaction.options.getInteger("lines") ?? 30;
  const lines = Math.min(Math.max(requested, 1), 200);
  // We tail the per-job log of the most recent job for this workspace.
  const active = services.jobDispatcher.getActiveJob(ws.id);
  if (active === null) {
    await interaction.editReply("No active job — no recent job log to tail.");
    return;
  }
  const logPath = path.resolve(
    process.env.PI_VIA_DISCORD_HOME ?? "~/.pi-via-discord",
    "logs",
    ws.id,
    `${active.jobId}.log`,
  );
  try {
    const fs = await import("node:fs/promises");
    const buf = await fs.readFile(logPath, "utf8");
    const tail = buf.split(/\r?\n/).slice(-lines).join("\n");
    await interaction.editReply(asCodeBlock(tail || "(empty)"));
  } catch (err) {
    await interaction.editReply(`Could not read job log: ${shortError(err)}`);
  }
};

// ─── /safe-path handlers ──────────────────────────────────────────────────

/**
 * Resolve `interaction.channelId` to a project, returning both the
 * project id (for repo writes) and a base path to use when resolving
 * operator-typed relative paths to absolute. Slash command can be
 * invoked from either the project channel itself (basePath = repoPath)
 * OR a workspace thread inside it (basePath = worktreePath).
 */
function resolveProjectFromInteraction(
  interaction: ChatInputCommandInteraction,
  services: SlashCommandServices,
):
  | { projectId: string; basePath: string; baseKind: "worktree" | "repo" }
  | { error: string } {
  const ws = services.workspace.getByThread(interaction.channelId);
  if (ws !== null) {
    return { projectId: ws.projectId, basePath: ws.worktreePath, baseKind: "worktree" };
  }
  if (interaction.guildId !== null) {
    const proj = services.project.getByChannel(interaction.guildId, interaction.channelId);
    if (proj !== null) {
      return { projectId: proj.id, basePath: proj.repoPath, baseKind: "repo" };
    }
  }
  return {
    error:
      "Run this in a project channel or workspace thread. (No project is bound to this channel.)",
  };
}

/**
 * Resolve operator's typed path against a base dir, returning a
 * normalized absolute form for display. Returns null if the path is
 * already absolute (caller prints just the original).
 */
function resolveAbsolutePathForDisplay(raw: string, basePath: string): string | null {
  const isAbs = /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("/") || raw.startsWith("\\");
  if (isAbs) return null;
  // Strip leading "./" so the join doesn't double-up
  const cleaned = raw.replace(/^\.[\\/]+/, "");
  const joined = path.join(basePath, cleaned);
  // Forward slashes for readability + cross-platform consistency
  return joined.replace(/\\/g, "/");
}

/** Format a safe path entry for display: "raw" + resolved if useful. */
function describePath(raw: string, basePath: string): string {
  const abs = resolveAbsolutePathForDisplay(raw, basePath);
  return abs !== null ? `\`${raw}\` → \`${abs}\`` : `\`${raw}\``;
}

const safePathAdd: SlashCommandHandler = async ({ interaction, services }) => {
  const target = resolveProjectFromInteraction(interaction, services);
  if ("error" in target) {
    await interaction.editReply(target.error);
    return;
  }
  const pathArg = interaction.options.getString("path", true).trim();
  if (pathArg === "") {
    await interaction.editReply("Path cannot be empty.");
    return;
  }
  const { row, created } = services.safePath.add({
    projectId: target.projectId,
    path: pathArg,
    addedBy: interaction.user.id,
  });
  const description = describePath(row.path, target.basePath);
  const baseNote =
    target.baseKind === "repo"
      ? "(resolved against project repo path)"
      : "(resolved against this thread's worktree)";
  await interaction.editReply(
    created
      ? `Added safe path: ${description} ${baseNote}\nPi can now edit/write inside it without per-call approval.`
      : `Path already in safe zone: ${description} (added by <@${row.addedBy}>).`,
  );
};

const safePathRemove: SlashCommandHandler = async ({ interaction, services }) => {
  const target = resolveProjectFromInteraction(interaction, services);
  if ("error" in target) {
    await interaction.editReply(target.error);
    return;
  }
  const pathArg = interaction.options.getString("path", true).trim();
  const removed = services.safePath.remove(target.projectId, pathArg);
  await interaction.editReply(
    removed
      ? `Removed safe path: ${describePath(pathArg, target.basePath)}.`
      : `No safe path matched \`${pathArg}\` (exact string match required). Use \`/safe-path list\` to see what's registered.`,
  );
};

const safePathList: SlashCommandHandler = async ({ interaction, services }) => {
  const target = resolveProjectFromInteraction(interaction, services);
  if ("error" in target) {
    await interaction.editReply(target.error);
    return;
  }
  const rows = services.safePath.listByProject(target.projectId);
  if (rows.length === 0) {
    await interaction.editReply(
      "No safe paths registered. Pi will ask approval for every fs.edit/write outside its memory zones.\nAdd one with: `/safe-path add path:./src`",
    );
    return;
  }
  const lines = rows.map(
    (r) => `• ${describePath(r.path, target.basePath)}  — by <@${r.addedBy}> at ${r.addedAt}`,
  );
  await interaction.editReply(["**Safe paths (project-scoped)**", ...lines].join("\n"));
};

// ─── /pwd handler ─────────────────────────────────────────────────────────

const pwdCommand: SlashCommandHandler = async ({ interaction, services }) => {
  const { paths } = services;
  const lines: string[] = ["**Bot**"];
  lines.push(`home: \`${paths.home}\``);
  lines.push(`db: \`${paths.dbPath}\``);
  lines.push(`worktrees: \`${paths.worktreeRoot}\``);
  lines.push(`logs: \`${paths.jobLogsRoot}\``);
  lines.push(`pi-child-home: \`${paths.piChildHome}\``);
  lines.push(`shared (hermes-memory): \`${paths.hermesMemoryDir}\``);
  lines.push(`shared (wiki root): \`${paths.sharedWikiRoot}\``);
  lines.push(`shared (graphify-out root): \`${paths.sharedGraphifyOutDir}\``);
  lines.push(`workspaces (new-project root): \`${paths.workspacesRoot}\``);

  // Channel context: is this a project channel, or a workspace thread?
  let projectId: string | null = null;
  let projectName: string | null = null;
  let repoPath: string | null = null;
  let worktreePath: string | null = null;
  let branchName: string | null = null;
  let workspaceId: string | null = null;
  let workspaceStatus: string | null = null;

  const ws = services.workspace.getByThread(interaction.channelId);
  if (ws !== null) {
    workspaceId = ws.id;
    workspaceStatus = ws.status;
    worktreePath = ws.worktreePath;
    branchName = ws.branchName;
    projectId = ws.projectId;
  } else if (interaction.guildId !== null) {
    const proj = services.project.getByChannel(interaction.guildId, interaction.channelId);
    if (proj !== null) projectId = proj.id;
  }

  if (projectId !== null) {
    // Always re-fetch project for repoPath/name (works for both thread + channel paths)
    const projRow =
      interaction.guildId !== null
        ? services.project.getByChannel(interaction.guildId, interaction.channelId) ?? null
        : null;
    if (projRow !== null) {
      projectName = projRow.name;
      repoPath = projRow.repoPath;
    } else if (ws !== null) {
      // Thread case — channel id is the thread, not the project. Pull
      // project row directly by id from the workspace.
      const found = services.project.getById(projectId);
      if (found !== null) {
        projectName = found.name;
        repoPath = found.repoPath;
      }
    }
    lines.push("");
    lines.push("**This project**");
    lines.push(`name: ${projectName ?? "?"} (id: \`${projectId}\`)`);
    if (repoPath !== null) lines.push(`repo: \`${repoPath}\``);
    lines.push(`shared/wiki/<project>: \`${paths.sharedWikiRoot}/${projectId}\``);
    lines.push(`shared/graphify-out/<project>: \`${paths.sharedGraphifyOutDir}/${projectId}\``);
  }

  if (workspaceId !== null) {
    lines.push("");
    lines.push("**This thread**");
    lines.push(`workspace: \`${workspaceId}\` (status: ${workspaceStatus ?? "?"})`);
    if (branchName !== null) lines.push(`branch: \`${branchName}\``);
    if (worktreePath !== null) lines.push(`worktree: \`${worktreePath}\``);
  }

  if (projectId === null && workspaceId === null) {
    lines.push("");
    lines.push(
      "_(no project bound to this channel; bind one with `/project bind repo:<path>`)_",
    );
  }

  await interaction.editReply(lines.join("\n"));
};

// ─── /admin (owner-only maintenance) ──────────────────────────────────────

/**
 * Spawn a command, collect stdout/stderr, resolve with exit info.
 *
 * We use `shell: true` so npm/git/pi (typically distributed as .cmd
 * shims on Windows) resolve without explicit paths. Importantly, we
 * pass a SINGLE pre-joined command line as the first argument (not
 * `cmd + args[]` separately) — Node 22 emits a DEP0190 deprecation
 * warning whenever `shell: true` is combined with an args array,
 * because a hostile arg could break out of the shell quoting. Our
 * callers are all hardcoded ("pi update", "git pull --ff-only",
 * "npm run build"); no user input ever flows in, so the warning is
 * a false positive — but pre-joining eliminates the noise from the
 * bot's log.
 *
 * Streaming output back to Discord per-chunk isn't worth the
 * complexity for one-shot admin actions — we just post the tail at
 * the end.
 */
async function spawnCapture(
  cmd: string,
  args: readonly string[],
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<{ code: number; stdout: string; stderr: string; err?: string }> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const commandLine = args.length === 0 ? cmd : `${cmd} ${args.join(" ")}`;
    const proc = spawn(commandLine, {
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      shell: true,
    });
    const timer =
      opts.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            try {
              proc.kill("SIGTERM");
            } catch {
              /* ignore */
            }
          }, opts.timeoutMs)
        : null;
    proc.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    proc.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    proc.on("error", (err) => {
      if (timer !== null) clearTimeout(timer);
      resolve({ code: 1, stdout, stderr, err: err.message });
    });
    proc.on("close", (code) => {
      if (timer !== null) clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout,
        stderr,
        ...(timedOut ? { err: "timed out" } : {}),
      });
    });
  });
}

/** Tail of a stream for embedding in a Discord reply (the last ~1500 chars). */
function tailForDiscord(s: string, maxChars = 1500): string {
  const trimmed = s.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `…(${trimmed.length - maxChars} chars elided)…\n${trimmed.slice(-maxChars)}`;
}

async function requireOwner(
  interaction: ChatInputCommandInteraction,
  services: SlashCommandServices,
): Promise<boolean> {
  const authz = services.pairing.authorize(interaction.user.id, interaction.guildId);
  if (authz.role !== "owner") {
    await interaction.editReply("Owner only.");
    return false;
  }
  return true;
}

const adminPiUpdate: SlashCommandHandler = async ({ interaction, services }) => {
  if (!(await requireOwner(interaction, services))) return;
  const force = interaction.options.getBoolean("force") ?? false;

  await interaction.editReply("📥 Running `pi update`…");

  const run = await spawnCapture("pi", ["update"], { timeoutMs: 5 * 60_000 });
  if (run.code !== 0) {
    const detail = tailForDiscord(run.stderr || run.stdout || run.err || "(no output)");
    await interaction.editReply(`❌ \`pi update\` failed (exit ${run.code}):\n\`\`\`\n${detail}\n\`\`\``);
    return;
  }

  // pi update done. Refresh the child-HOME mirror so the next pi
  // spawn sees the new auth.json#packages, skill bundles, etc.
  let mirrorWarnings: string[] = [];
  try {
    const r = await services.admin.refreshPiMirror();
    mirrorWarnings = r.warnings;
  } catch (err) {
    await interaction.editReply(
      `⚠️ pi updated, but mirror refresh failed: ${shortError(err)}\n` +
        "Existing pi children still on old version; restart the bot (\`/admin self-update\`) to recover.",
    );
    return;
  }

  // Recycle pool: idle → evict immediately; active → mark for
  // recycle after current job (unless `force:true`, then evict now
  // and the active job cancels with it).
  const all = services.admin.piPool.listAll();
  let recycledNow = 0;
  let queued = 0;
  for (const snap of all) {
    if (!snap.hasActiveJob || force) {
      try {
        await services.admin.piPool.evict(
          snap.workspaceId,
          force && snap.hasActiveJob ? "pi_update_force" : "pi_update_idle",
        );
        recycledNow++;
      } catch (err) {
        services.logger.warn(
          { err: shortError(err), workspaceId: snap.workspaceId },
          "admin.pi-update: evict failed for idle pi",
        );
      }
    } else {
      services.admin.piPool.markRecycleAfterCurrent(snap.workspaceId);
      queued++;
    }
  }

  const lines: string[] = [
    `✅ \`pi update\` completed (exit 0).`,
    `Pi children: ${recycledNow} recycled immediately, ${queued} queued for recycle after current job.`,
  ];
  if (queued > 0 && !force) {
    lines.push(
      `_Active conversations keep their current pi binary until their next message after the in-flight job finishes._`,
    );
  }
  if (mirrorWarnings.length > 0) {
    lines.push(`⚠️ Mirror refresh warnings: ${mirrorWarnings.slice(0, 3).join("; ")}`);
  }
  await interaction.editReply(lines.join("\n"));
};

const adminSelfUpdate: SlashCommandHandler = async ({ interaction, services }) => {
  if (!(await requireOwner(interaction, services))) return;

  const cwd = services.admin.repoDir;

  await interaction.editReply("📥 `git pull`…");
  const pull = await spawnCapture("git", ["pull", "--ff-only"], {
    cwd,
    timeoutMs: 60_000,
  });
  if (pull.code !== 0) {
    const detail = tailForDiscord(pull.stderr || pull.stdout || pull.err || "(no output)");
    await interaction.editReply(`❌ \`git pull\` failed (exit ${pull.code}):\n\`\`\`\n${detail}\n\`\`\``);
    return;
  }
  if (pull.stdout.includes("Already up to date")) {
    await interaction.editReply("✅ Already up to date — nothing to build, no restart.");
    return;
  }

  await interaction.editReply("🔨 `npm run build`…");
  const build = await spawnCapture("npm", ["run", "build"], {
    cwd,
    timeoutMs: 5 * 60_000,
  });
  if (build.code !== 0) {
    const detail = tailForDiscord(build.stderr || build.stdout || build.err || "(no output)");
    await interaction.editReply(
      `❌ \`npm run build\` failed (exit ${build.code}). Bot NOT restarted (old code still running):\n\`\`\`\n${detail}\n\`\`\``,
    );
    return;
  }

  await interaction.editReply(
    "♻️ Pulled + built successfully. Restarting in ~3 s (supervisor will bring me back; reconnect to Discord takes another ~5 s).",
  );

  // Drop a breadcrumb so the next bot process can prewarm this
  // thread's pi child and post a "back up" confirmation here — see
  // self-update-marker.ts. Best-effort: a write failure shouldn't
  // block the restart itself.
  try {
    const ws = services.workspace.getByThread(interaction.channelId);
    const markerPayload = {
      threadId: interaction.channelId,
      workspaceId: ws?.id ?? null,
      requestedBy: interaction.user.id,
      writtenAt: Date.now(),
    };
    await writeSelfUpdateMarker(services.paths.home, markerPayload);
    services.logger.info(
      { home: services.paths.home, ...markerPayload },
      "admin self-update: marker written",
    );
  } catch (err) {
    services.logger.warn(
      { err: shortError(err), home: services.paths.home },
      "admin self-update: marker write failed (restart will proceed without recovery hint)",
    );
  }

  // Schedule the shutdown after the editReply ack flushes through
  // Discord's HTTP layer. 1.5 s is plenty.
  //
  // `requestShutdown` (→ boot.shutdown) only winds down internal
  // services (job dispatcher, SQLite). It does NOT call process.exit
  // — that's the caller's responsibility. Without an explicit exit,
  // the Node event loop keeps the process alive on a now-closed DB
  // and the outbox drain loop spam-logs "database connection is not
  // open" until something else kills it. We exit unconditionally
  // after the cleanup attempt: even if shutdown threw, the process is
  // in an unsalvageable state and letting the supervisor (PM2 / NSSM)
  // start fresh is strictly better than living on.
  setTimeout(() => {
    void (async () => {
      try {
        await services.admin.requestShutdown("admin_self_update");
      } catch (err) {
        services.logger.warn(
          { err: shortError(err) },
          "admin self-update: requestShutdown threw — exiting anyway",
        );
      }
      process.exit(0);
    })();
  }, 1500);
};

const adminTestAttach: SlashCommandHandler = async ({ interaction, services }) => {
  if (!(await requireOwner(interaction, services))) return;
  const channel = interaction.channel;
  if (
    channel === null ||
    !("send" in channel) ||
    typeof (channel as { send?: unknown }).send !== "function"
  ) {
    await interaction.editReply("❌ this channel is not send-capable");
    return;
  }
  // 1×1 transparent PNG (smallest valid PNG, 67 bytes).
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6300010000050001" +
      "0d0a2db40000000049454e44ae426082",
    "hex",
  );
  try {
    await (channel as { send: (opts: unknown) => Promise<unknown> }).send({
      content: "✅ test attachment (1×1 transparent PNG, 67 bytes)",
      files: [new AttachmentBuilder(png, { name: "test.png" })],
    });
    await interaction.editReply("Sent. Check the message above.");
  } catch (err) {
    services.logger.warn({ err: shortError(err) }, "admin test-attach: send failed");
    await interaction.editReply(`❌ send failed: ${shortError(err)}`);
  }
};

/**
 * Format one pino JSON log line as a human-readable single line:
 *   `[HH:MM:SS.mmm] LEVEL  msg  k=v k=v`
 * Mirrors observability/pretty-stream.ts but without ANSI colors
 * (Discord doesn't render them) and as a pure function. Non-JSON
 * lines pass through unchanged so partial buffers / mixed output
 * still surface.
 */
function prettyLogLine(raw: string): string {
  if (raw.length === 0) return raw;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(raw);
  } catch {
    return raw;
  }
  const t =
    typeof obj.time === "number" && Number.isFinite(obj.time) ? new Date(obj.time) : new Date();
  const hh = String(t.getHours()).padStart(2, "0");
  const mm = String(t.getMinutes()).padStart(2, "0");
  const ss = String(t.getSeconds()).padStart(2, "0");
  const ms = String(t.getMilliseconds()).padStart(3, "0");
  const ts = `[${hh}:${mm}:${ss}.${ms}]`;
  const level = (typeof obj.level === "string" ? obj.level : "info").toUpperCase().padEnd(5);
  const msg = typeof obj.msg === "string" ? obj.msg : "";
  const suppressed = new Set(["level", "time", "msg", "v", "pid", "hostname"]);
  const fieldOrder = [
    "stage",
    "duration",
    "jobId",
    "workspaceId",
    "projectId",
    "threadId",
    "userId",
    "guildId",
    "uiReqId",
    "tool",
    "action",
    "decision",
    "reason",
    "name",
    "path",
    "target",
    "err",
    "error",
  ];
  const seen = new Set<string>();
  const fields: string[] = [];
  const formatValue = (v: unknown): string => {
    if (v === null) return "null";
    if (typeof v === "string") {
      if (v.length > 120) return JSON.stringify(`${v.slice(0, 120)}…`);
      if (/[\s"',]/.test(v)) return JSON.stringify(v);
      return v;
    }
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    try {
      const s = JSON.stringify(v);
      return s.length > 120 ? `${s.slice(0, 119)}…` : s;
    } catch {
      return String(v);
    }
  };
  for (const key of fieldOrder) {
    if (suppressed.has(key) || !(key in obj)) continue;
    fields.push(`${key}=${formatValue(obj[key])}`);
    seen.add(key);
  }
  for (const key of Object.keys(obj)) {
    if (suppressed.has(key) || seen.has(key)) continue;
    fields.push(`${key}=${formatValue(obj[key])}`);
  }
  return fields.length > 0 ? `${ts} ${level} ${msg}  ${fields.join(" ")}` : `${ts} ${level} ${msg}`;
}

const adminBotLog: SlashCommandHandler = async ({ interaction, services }) => {
  if (!(await requireOwner(interaction, services))) return;
  const asFile = interaction.options.getBoolean("file") ?? false;
  const requested = interaction.options.getInteger("lines") ?? 50;
  // File mode bypasses the inline 2000-char cap so we raise the line
  // ceiling. Inline mode keeps the old 200 cap.
  const lines = Math.min(Math.max(requested, 1), asFile ? 5000 : 200);
  const grep = interaction.options.getString("grep") ?? "";
  const logPath = path.join(services.paths.jobLogsRoot, "pi-via-discord.log");
  try {
    const buf = await fsp.readFile(logPath, "utf8");
    let allLines = buf.split(/\r?\n/);
    if (grep !== "") {
      const needle = grep.toLowerCase();
      allLines = allLines.filter((l) => l.toLowerCase().includes(needle));
    }
    const formattedLines = allLines.slice(-lines).map(prettyLogLine);
    const tail = formattedLines.join("\n");
    const body = tail.length === 0 ? "(no matching lines)" : tail;
    if (!asFile) {
      await interaction.editReply(asCodeBlock(body));
      return;
    }
    const channel = interaction.channel;
    if (
      channel === null ||
      !("send" in channel) ||
      typeof (channel as { send?: unknown }).send !== "function"
    ) {
      await interaction.editReply("❌ this channel is not send-capable for file attachments");
      return;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = `bot-log-${stamp}.txt`;
    const header =
      `# pi-via-discord bot log\n` +
      `# file: ${logPath}\n` +
      `# lines: ${allLines.length === 0 ? 0 : tail.split(/\r?\n/).length} of ${grep !== "" ? `matching "${grep}"` : "tail"} (requested ${lines})\n` +
      `# captured: ${new Date().toISOString()}\n\n`;
    const attachmentBuffer = Buffer.from(header + body, "utf8");
    try {
      await (channel as { send: (opts: unknown) => Promise<unknown> }).send({
        content: `📄 bot log (${attachmentBuffer.length.toLocaleString()} bytes)`,
        files: [new AttachmentBuilder(attachmentBuffer, { name: filename })],
      });
      await interaction.editReply(`Sent as \`${filename}\`.`);
    } catch (err) {
      services.logger.warn({ err: shortError(err) }, "admin bot-log: file send failed");
      await interaction.editReply(`❌ file send failed: ${shortError(err)}`);
    }
  } catch (err) {
    await interaction.editReply(`Could not read bot log: ${shortError(err)}`);
  }
};

// ─── autocomplete registry ────────────────────────────────────────────────

export type SlashAutocompleteHandler = (ctx: {
  readonly interaction: AutocompleteInteraction;
  readonly services: SlashCommandServices;
}) => Promise<void>;

function focusedOption(interaction: AutocompleteInteraction): string {
  const focused = interaction.options.getFocused(true);
  return String(focused.value ?? "").toLowerCase();
}

async function modelAutocomplete(
  interaction: AutocompleteInteraction,
  services: SlashCommandServices,
  scope: "enabled" | "all",
): Promise<void> {
  const ws = services.workspace.getByThread(interaction.channelId);
  if (ws === null) {
    await interaction.respond([]);
    return;
  }
  try {
    const models = await getPiModels(services, ws.id);
    const scoped =
      scope === "enabled" ? filterEnabledModels(models, await readEnabledModelPatterns(services)) : models;
    const query = focusedOption(interaction);
    const choices = scoped
      .filter((m) => {
        const haystack = `${fullModelId(m)} ${m.name ?? ""}`.toLowerCase();
        return query.length === 0 || haystack.includes(query);
      })
      .slice(0, 25)
      .map((m) => {
        const value = fullModelId(m);
        const label = `${m.id} [${m.provider}]${m.name ? ` — ${m.name}` : ""}`;
        return { name: label.slice(0, 100), value };
      });
    await interaction.respond(choices);
  } catch {
    await interaction.respond([]);
  }
}

const piModelAutocomplete: SlashAutocompleteHandler = async ({ interaction, services }) => {
  await modelAutocomplete(interaction, services, "enabled");
};

const piScopedModelsAutocomplete: SlashAutocompleteHandler = async ({ interaction, services }) => {
  await modelAutocomplete(interaction, services, "all");
};

export function createAutocompleteRegistry(): Record<string, SlashAutocompleteHandler> {
  return {
    "pi.model": piModelAutocomplete,
    "pi.scoped-models": piScopedModelsAutocomplete,
  };
}

// ─── handler registry ─────────────────────────────────────────────────────

export function createHandlerRegistry(): Record<string, SlashCommandHandler> {
  return {
    help: helpCommand,
    info: infoCommand,
    pair: pairCommand,

    "project.bind": projectBind,
    "project.unbind": projectUnbind,
    "project.move": projectMove,
    "project.list": projectList,
    "project.status": projectStatus,

    "task.start": taskStart,
    "task.close": taskClose,
    "task.reset": taskReset,
    "task.list": taskList,

    "git.diff": gitDiff,
    "git.status": gitStatus,
    "git.log": gitLog,
    "git.commit": gitNotYet,
    "git.push": gitNotYet,
    "git.force-push": gitNotYet,

    "approval.history": approvalHistory,
    "approval.grant": approvalGrant,
    "approval.revoke": approvalRevoke,
    "approval.list-grants": approvalListGrants,

    "guild.allow": guildAllow,
    "guild.revoke": guildRevoke,
    "guild.list": guildList,

    "collaborator.add": collaboratorAdd,
    "collaborator.remove": collaboratorRemove,
    "collaborator.list": collaboratorList,

    "pi.cancel": piCancel,
    "pi.mode": piMode,
    "pi.model": piModel,
    "pi.models": piModels,
    "pi.scoped-models": piScopedModels,
    "pi.thinking": piThinking,
    "pi.stats": piStats,
    "pi.compact": piCompact,
    "pi.rename": piRename,
    "pi.new": piNew,
    "pi.branch": piBranch,
    "pi.clone": piClone,
    "pi.tree": piTree,

    "safe-path.add": safePathAdd,
    "safe-path.remove": safePathRemove,
    "safe-path.list": safePathList,

    "admin.pi-update": adminPiUpdate,
    "admin.self-update": adminSelfUpdate,
    "admin.bot-log": adminBotLog,
    "admin.test-attach": adminTestAttach,

    pwd: pwdCommand,
    logs: logsCommand,
  };
}
