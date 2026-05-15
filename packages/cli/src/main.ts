import process from "node:process";
import { type Config, ConfigError, loadConfigFromEnv } from "@pi-via-discord/config";
import {
  type CollaboratorRole,
  type OwnerCliCommand,
  type OwnerCliResult,
  readAndConsumeSelfUpdateMarker,
  runOwnerCli,
} from "@pi-via-discord/core";
import {
  SPEC_SLASH_COMMANDS,
  createDiscordClient,
  createInteractionDispatcher,
  createMessageDispatcher,
  createOutboxSender,
  createThreadDispatcher,
} from "@pi-via-discord/discord";
import {
  BaseError,
  INVARIANT_EXIT_CODE,
  InvariantViolation,
  PermanentError,
  UserDataError,
} from "@pi-via-discord/types";
import { type BootContext, bootstrap, mirrorPiAuthIntoChildHome } from "./bootstrap.js";

export async function main(argv: readonly string[]): Promise<number> {
  const command = argv[0];
  const rest = argv.slice(1);
  switch (command) {
    case "start":
      return startCommand();
    case "set-owner":
    case "reset-pair":
    case "hard-reset":
    case "allow-guild":
    case "revoke-guild":
    case "list-guilds":
    case "add-collaborator":
    case "remove-collaborator":
    case "list-collaborators":
    case "status":
      return ownerCliCommand(command, rest);
    case "--version":
    case "-v":
      printVersion();
      return 0;
    case "--help":
    case "-h":
      printUsage();
      return 0;
    case undefined:
      printUsage();
      return 64;
    default:
      process.stderr.write(`Unknown command: ${command}\n\n`);
      printUsage();
      return 64;
  }
}

async function startCommand(): Promise<number> {
  // Process-level safety net. An unhandled rejection or throw in a
  // background timer / extension callback would normally kill the
  // bot — PM2 restarts, lockfile race, crash loop. Logging + staying
  // alive is strictly better: the slash interface stays usable so
  // the operator can diagnose via /admin bot-log instead of staring
  // at a dead-and-restarting bot.
  process.on("uncaughtException", (err: Error) => {
    process.stderr.write(
      `\n[uncaughtException] ${err.name}: ${err.message}\n${err.stack ?? "(no stack)"}\n`,
    );
  });
  process.on("unhandledRejection", (reason: unknown) => {
    const msg = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
    const stack = reason instanceof Error ? reason.stack ?? "(no stack)" : "(non-error)";
    process.stderr.write(`\n[unhandledRejection] ${msg}\n${stack}\n`);
  });

  let config: Config;
  try {
    config = loadConfigFromEnv();
  } catch (err) {
    return renderError(err);
  }

  process.stdout.write("pi-via-discord start: configuration validated\n");
  process.stdout.write(`  paths.home:            ${config.paths.home}\n`);
  process.stdout.write(`  discord.applicationId: ${config.discord.applicationId}\n`);

  // 1) Construct the real Discord client before bootstrap so recovery
  //    stages 12-16 can connect, register slash commands, send owner DMs.
  //    The wrapper takes a logger at construction time but the real file
  //    logger isn't built until bootstrap. We pass a mutable shim whose
  //    methods forward to the real logger once bootstrap finishes — so
  //    early wrapper logs (slash command registration, gateway connect,
  //    etc.) land in pi-via-discord.log instead of disappearing into stdout.
  let boot: BootContext;
  const loggerShim = createMutableLoggerShim();
  const wrapper = createDiscordClient({
    token: config.discord.token,
    applicationId: config.discord.applicationId,
    ...(config.pairing.ownerUserId !== undefined
      ? { ownerUserId: config.pairing.ownerUserId }
      : config.discord.ownerUserId !== undefined
        ? { ownerUserId: config.discord.ownerUserId }
        : {}),
    // docs/10-discord-spec.md §4.2 — full slash command set.
    slashCommands: SPEC_SLASH_COMMANDS as unknown as Record<string, unknown>[],
    logger: loggerShim.logger as never,
  });

  try {
    boot = await bootstrap({ config, discord: wrapper.recoveryPort });
  } catch (err) {
    await wrapper.destroy().catch(() => {});
    return renderError(err);
  }
  // Wire the wrapper's logger to the real file logger now that bootstrap
  // has built it. From here on, wrapper-emitted messages (gateway events,
  // send retries, etc.) reach pi-via-discord.log instead of stdout-only.
  loggerShim.setTarget(boot.services.logger);

  // 2) Wire MessageDispatcher (Discord gateway → MessagePipeline) and start.
  const messageDispatcher = createMessageDispatcher({
    source: wrapper.eventSource,
    pipeline: boot.services.messagePipeline,
    applicationId: config.discord.applicationId,
    logger: boot.services.logger,
  });
  messageDispatcher.start();

  // 2b) Start the ThreadDispatcher (Discord thread-delete → workspace cleanup).
  const threadDispatcher = createThreadDispatcher({
    source: wrapper.eventSource,
    workspace: boot.services.workspace,
    jobDispatcher: boot.services.jobDispatcher,
    logger: boot.services.logger,
  });
  threadDispatcher.start();

  // 2c) Boot catch-up: while the bot was offline a user may have deleted
  //     threads. The threadDelete event only fires for deletions seen
  //     live. We scan active workspaces and probe each thread; misses
  //     get the same cleanup path as live deletes.
  void (async () => {
    try {
      const { createWorkspaceRepo } = await import("@pi-via-discord/storage");
      const repo = createWorkspaceRepo(boot.services.db);
      const active = repo.listByStatus("active");
      let cleaned = 0;
      for (const ws of active) {
        try {
          const channel = await wrapper.client.channels.fetch(ws.threadId);
          if (channel !== null) continue;
        } catch (err) {
          // Discord API 10003 = Unknown Channel (thread was deleted).
          // Any other error: log and skip — don't risk false cleanup.
          const code = (err as { code?: number | string }).code;
          if (code !== 10003 && code !== "10003") {
            boot.services.logger.warn(
              { err: err instanceof Error ? err.message : String(err), workspaceId: ws.id },
              "thread catch-up: fetch failed, skipping",
            );
            continue;
          }
        }
        boot.services.logger.info(
          { workspaceId: ws.id, threadId: ws.threadId },
          "thread catch-up: thread missing on Discord, running cleanup",
        );
        await threadDispatcher.handleThreadDelete({
          threadId: ws.threadId,
          guildId: null,
        });
        cleaned += 1;
      }
      if (cleaned > 0) {
        boot.services.logger.info({ cleaned }, "thread catch-up: complete");
      }
    } catch (err) {
      boot.services.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "thread catch-up failed",
      );
    }
  })();

  // 3) Start the OutboxSender worker.
  const outboxSender = createOutboxSender({
    outbox: boot.services.outbox,
    sender: wrapper.senderPort,
    config,
    logger: boot.services.logger,
    metrics: boot.services.metrics,
  });
  outboxSender.start();

  // 4) Start the InteractionDispatcher (slash commands + approval buttons).
  const interactionDispatcher = createInteractionDispatcher({
    client: wrapper.client,
    pairing: boot.services.pairing,
    approval: boot.services.approval,
    services: {
      pairing: boot.services.pairing,
      project: boot.services.project,
      workspace: boot.services.workspace,
      jobDispatcher: boot.services.jobDispatcher,
      approval: boot.services.approval,
      git: boot.services.git,
      logger: boot.services.logger,
      safePath: boot.services.safePath,
      paths: {
        home: boot.config.paths.home,
        dbPath: boot.services.paths.dbPath,
        worktreeRoot: boot.services.paths.worktreeRoot,
        jobLogsRoot: boot.services.paths.jobLogsRoot,
        piChildHome: boot.services.paths.piChildHome,
        sharedRoot: boot.services.paths.sharedRoot,
        hermesMemoryDir: boot.services.paths.hermesMemoryDir,
        sharedWikiRoot: boot.services.paths.sharedWikiRoot,
        sharedGraphifyOutDir: boot.services.paths.sharedGraphifyOutDir,
        workspacesRoot: boot.services.paths.workspacesRoot,
      },
      admin: {
        piPool: boot.services.jobDispatcher.piPool,
        // Re-copy ~/.pi/agent into the child HOME after `pi update`
        // mutates the real one. Does NOT empty the child home first —
        // pi children that are still alive have files open there.
        // `mirrorPiAuthIntoChildHome` uses `fsp.cp` with overwrite so
        // updated files replace stale ones; stale-but-removed entries
        // linger but are harmless (pi reads via settings.json#packages,
        // not by directory scan).
        refreshPiMirror: async () => {
          const { homedir } = await import("node:os");
          return mirrorPiAuthIntoChildHome(homedir(), boot.services.paths.piChildHome);
        },
        // PM2's `cwd: __dirname` in ecosystem.config.cjs ensures
        // process.cwd() is the repo root. Same for direct
        // `pi-via-discord start` from the repo. /admin self-update
        // runs `git pull` + `npm run build` here.
        repoDir: process.cwd(),
        // Triggering boot.shutdown() inline would deadlock — the
        // slash-command HTTP response hasn't flushed yet. The handler
        // schedules shutdown via setTimeout AFTER its editReply; we
        // just hand it the function.
        requestShutdown: (reason: string) => boot.shutdown(reason),
      },
    },
    logger: boot.services.logger,
  });
  interactionDispatcher.start();

  // Self-update recovery: if the previous bot dropped a marker before
  // exiting, prewarm the originating thread's pi child and post a
  // "back up" confirmation so `/pi`-family slash commands work
  // without the operator having to send a tap message first.
  void (async () => {
    boot.services.logger.info(
      { home: boot.config.paths.home },
      "self-update recovery: starting",
    );
    try {
      let marker: Awaited<ReturnType<typeof readAndConsumeSelfUpdateMarker>>;
      try {
        marker = await readAndConsumeSelfUpdateMarker(boot.config.paths.home);
      } catch (err) {
        boot.services.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          "self-update recovery: marker read threw",
        );
        return;
      }
      if (marker === null) {
        boot.services.logger.info({}, "self-update recovery: no marker — normal start");
        return;
      }
      boot.services.logger.info(
        {
          threadId: marker.threadId,
          workspaceId: marker.workspaceId,
          requestedBy: marker.requestedBy,
          writtenAt: marker.writtenAt,
        },
        "self-update recovery: marker found — prewarming",
      );
      const startedAt = Date.now();
      let prewarmResult: { ok: true } | { ok: false; error: string } | null = null;
      if (marker.workspaceId !== null) {
        try {
          prewarmResult = await boot.services.jobDispatcher.prewarmWorkspace({
            workspaceId: marker.workspaceId,
            requestedBy: marker.requestedBy,
          });
        } catch (err) {
          prewarmResult = {
            ok: false,
            error: `prewarm threw: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        boot.services.logger.info(
          { workspaceId: marker.workspaceId, prewarmResult },
          "self-update recovery: prewarm done",
        );
      } else {
        boot.services.logger.info(
          {},
          "self-update recovery: marker.workspaceId is null — skipping prewarm",
        );
      }
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      let body: string;
      if (marker.workspaceId === null) {
        body = "♻️ `/admin self-update` 완료. (이 채널은 워크스페이스가 아니라 pi prewarm 은 생략.)";
      } else if (prewarmResult !== null && prewarmResult.ok) {
        body = `♻️ \`/admin self-update\` 완료. pi 다시 떴어 (${elapsedSec}s). 바로 \`/pi …\` 써도 됨.`;
      } else {
        const err = prewarmResult !== null && !prewarmResult.ok ? prewarmResult.error : "unknown";
        body = `♻️ \`/admin self-update\` 완료 — 봇은 돌아왔는데 pi prewarm 실패: \`${err}\`. 메시지 한 번 보내면 다음 spawn 때 다시 시도됨.`;
      }
      try {
        const channel = await wrapper.client.channels.fetch(marker.threadId);
        if (channel !== null && "send" in channel && typeof channel.send === "function") {
          await (channel as { send: (content: string) => Promise<unknown> }).send(body);
          boot.services.logger.info(
            { threadId: marker.threadId, bodyPreview: body.slice(0, 80) },
            "self-update recovery: posted message",
          );
        } else {
          boot.services.logger.warn(
            { threadId: marker.threadId, channelType: channel?.type },
            "self-update recovery: channel not send-capable",
          );
        }
      } catch (err) {
        boot.services.logger.warn(
          {
            err: err instanceof Error ? err.message : String(err),
            threadId: marker.threadId,
          },
          "self-update recovery: thread fetch/send failed",
        );
      }
    } catch (err) {
      boot.services.logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        "self-update recovery: top-level threw",
      );
    }
  })();

  if (!boot.recovery.result.ready) {
    // Generate a one-shot DM-code so the owner can /pair from Discord without
    // restarting the bot. The code lives for config.pairing.dmCodeTtlMs (default 5 min).
    const { code, expiresAt } = boot.services.pairing.startDmCodePairing();
    process.stdout.write(
      [
        "",
        "pi-via-discord ready=false — pairing wait mode.",
        "",
        "  ┌─────────────────────────────────────────────────────────┐",
        `  │  Pair code:  ${code.padEnd(43)}│`,
        `  │  Expires at: ${new Date(expiresAt).toISOString().padEnd(43)}│`,
        "  └─────────────────────────────────────────────────────────┘",
        "",
        "  In Discord, DM this bot:",
        `      /pair code:${code}`,
        "",
        "  Or skip the dance — stop the bot, set PI_VIA_DISCORD_OWNER_USER_ID, restart.",
        "",
      ].join("\n"),
    );
  } else {
    process.stdout.write("pi-via-discord ready=true.\n");
  }

  // Park the process; the only way out is a signal.
  return new Promise<number>((resolve) => {
    let exiting = false;
    async function onSignal(name: "SIGINT" | "SIGTERM"): Promise<void> {
      if (exiting) return;
      exiting = true;
      process.stdout.write(`\npi-via-discord ${name} received — shutting down.\n`);
      try {
        interactionDispatcher.stop();
        await outboxSender.stop();
        messageDispatcher.stop();
        threadDispatcher.stop();
        await boot.shutdown(name);
        await wrapper.destroy();
        resolve(0);
      } catch (err) {
        process.stderr.write(
          `shutdown failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        resolve(1);
      }
    }
    process.once("SIGINT", () => void onSignal("SIGINT"));
    process.once("SIGTERM", () => void onSignal("SIGTERM"));
  });
}

async function ownerCliCommand(kind: string, rest: readonly string[]): Promise<number> {
  let config: Config;
  try {
    config = loadConfigFromEnv();
  } catch (err) {
    return renderError(err);
  }

  const cmd = parseOwnerCli(kind, rest);
  if (cmd === null) {
    process.stderr.write(`invalid arguments for ${kind}\n`);
    printUsage();
    return 64;
  }

  const wantsJson = rest.includes("--json");
  let result: OwnerCliResult;
  try {
    result = await runOwnerCli({ cmd, config, json: wantsJson });
  } catch (err) {
    return renderError(err);
  }
  if (result.stdout !== "") process.stdout.write(result.stdout);
  if (result.stderr !== "") process.stderr.write(result.stderr);
  return result.exitCode;
}

function flagValue(rest: readonly string[], key: string): string | undefined {
  const idx = rest.findIndex((a) => a === `--${key}`);
  if (idx < 0 || idx + 1 >= rest.length) return undefined;
  return rest[idx + 1];
}

function hasFlag(rest: readonly string[], key: string): boolean {
  return rest.includes(`--${key}`);
}

function parseOwnerCli(kind: string, rest: readonly string[]): OwnerCliCommand | null {
  switch (kind) {
    case "set-owner": {
      const userId = flagValue(rest, "user-id");
      if (userId === undefined) return null;
      return { kind: "set-owner", userId, force: hasFlag(rest, "force") };
    }
    case "reset-pair":
      return { kind: "reset-pair", confirm: hasFlag(rest, "confirm") };
    case "hard-reset":
      return { kind: "hard-reset", confirm: hasFlag(rest, "confirm") };
    case "allow-guild": {
      const guildId = flagValue(rest, "guild-id");
      if (guildId === undefined) return null;
      return { kind: "allow-guild", guildId };
    }
    case "revoke-guild": {
      const guildId = flagValue(rest, "guild-id");
      if (guildId === undefined) return null;
      return { kind: "revoke-guild", guildId };
    }
    case "list-guilds":
      return { kind: "list-guilds" };
    case "add-collaborator": {
      const userId = flagValue(rest, "user-id");
      const roleRaw = flagValue(rest, "role");
      const note = flagValue(rest, "note");
      if (userId === undefined || roleRaw === undefined) return null;
      if (roleRaw !== "viewer" && roleRaw !== "contributor") return null;
      const role: CollaboratorRole = roleRaw;
      return note !== undefined
        ? { kind: "add-collaborator", userId, role, note }
        : { kind: "add-collaborator", userId, role };
    }
    case "remove-collaborator": {
      const userId = flagValue(rest, "user-id");
      if (userId === undefined) return null;
      return { kind: "remove-collaborator", userId };
    }
    case "list-collaborators":
      return { kind: "list-collaborators" };
    case "status":
      return { kind: "status" };
    default:
      return null;
  }
}

function renderError(err: unknown): number {
  if (err instanceof InvariantViolation) {
    process.stderr.write(`invariant violation: ${err.message}\n`);
    return INVARIANT_EXIT_CODE;
  }
  if (err instanceof ConfigError) {
    process.stderr.write(`${err.message}\n`);
    return 1;
  }
  if (err instanceof PermanentError) {
    process.stderr.write(`${err.message}\n`);
    return 1;
  }
  if (err instanceof UserDataError) {
    process.stderr.write(`${err.message}\n`);
    return 1;
  }
  if (err instanceof BaseError) {
    process.stderr.write(`${err.message}\n`);
    return 1;
  }
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`unexpected error: ${message}\n`);
  return INVARIANT_EXIT_CODE;
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage: pi-via-discord <command> [options]",
      "",
      "Commands:",
      "  start                                       Connect to Discord, run recovery, drain outbox.",
      "  set-owner --user-id <id> [--force]          Set the paired owner.",
      "  reset-pair --confirm                        Clear pairing; preserve guilds + collaborators.",
      "  hard-reset --confirm                        Clear pairing + guilds + collaborators.",
      "  allow-guild --guild-id <id>                 Add guild to whitelist.",
      "  revoke-guild --guild-id <id>                Remove guild from whitelist.",
      "  list-guilds                                 Print the guild whitelist.",
      "  add-collaborator --user-id <id> --role <viewer|contributor> [--note <text>]",
      "  remove-collaborator --user-id <id>",
      "  list-collaborators",
      "  status [--json]                             Print current pairing state.",
      "  --help, -h                                  Show this help.",
      "  --version, -v                               Show version.",
      "",
      "Environment:",
      "  DISCORD_TOKEN              Discord bot token (required).",
      "  DISCORD_APPLICATION_ID     Application snowflake (required).",
      "  PI_VIA_DISCORD_OWNER_USER_ID   Optional owner snowflake.",
      "  PI_VIA_DISCORD_HOME            Runtime data directory (default ~/.pi-via-discord).",
      "",
    ].join("\n"),
  );
}

function printVersion(): void {
  process.stdout.write("pi-via-discord 0.0.0\n");
}

/**
 * Build a logger object whose methods forward to a swappable target.
 * The discord wrapper is constructed before bootstrap (it needs to
 * exist for recovery to wire into), but our real file logger only
 * comes online inside bootstrap. The shim covers the gap: wrapper
 * logs to stdout during bootstrap, then switches to the file logger.
 * Captures any pre-target calls and replays them on swap so we don't
 * lose the early registration / connect lines.
 */
function createMutableLoggerShim(): {
  logger: { trace: Function; debug: Function; info: Function; warn: Function; error: Function };
  setTarget(real: import("@pi-via-discord/observability").Logger): void;
} {
  type Method = "trace" | "debug" | "info" | "warn" | "error";
  // biome-ignore lint/suspicious/noExplicitAny: pino-shaped log args
  type Args = readonly any[];
  const buffered: Array<{ method: Method; args: Args }> = [];
  let target: import("@pi-via-discord/observability").Logger | null = null;
  const proxy = (method: Method) => {
    return (...args: Args) => {
      if (target !== null) {
        (target[method] as (...a: Args) => void)(...args);
        return;
      }
      buffered.push({ method, args });
      // Also echo to stdout immediately so operators see boot progress
      // before the file logger is available.
      try {
        const head = args[0];
        const msg =
          typeof head === "string" ? head : typeof args[1] === "string" ? args[1] : "";
        if (msg !== "") process.stdout.write(`  [discord ${method}] ${msg}\n`);
      } catch {
        /* ignore */
      }
    };
  };
  return {
    logger: {
      trace: proxy("trace"),
      debug: proxy("debug"),
      info: proxy("info"),
      warn: proxy("warn"),
      error: proxy("error"),
    },
    setTarget(real) {
      target = real;
      // Replay any buffered calls into the real logger.
      for (const b of buffered) {
        (real[b.method] as (...a: Args) => void)(...b.args);
      }
      buffered.length = 0;
    },
  };
}
