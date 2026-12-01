// M12 P2 — Real discord.js Client adapter.
//
// Wraps a `discord.js Client` instance into the three ports our packages
// depend on:
//   - DiscordEventSource (for @pi-via-discord/core's MessageDispatcher)
//   - DiscordRecoveryPort (for @pi-via-discord/core's recoverAndStart)
//   - OutboxSenderPort (for the M12 P3 OutboxSender worker)
//
// Test strategy: this module accepts a `Client` instance from the caller.
// Production code constructs a real `Client` with the required intents;
// tests pass a fake whose surface matches the small slice of discord.js
// we touch (`channels.fetch`, `users.fetch`, `application.commands.set`,
// `login`, `destroy`, `on`/`off` for the five gateway events we care about).

import type { DiscordRecoveryPort, PendingDm } from "@pi-via-discord/core";
import type { Logger } from "@pi-via-discord/observability";
import type { User } from "discord.js";
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  DiscordAPIError,
  Events,
  GatewayIntentBits,
  Partials,
} from "discord.js";
import type { DiscordEventSource } from "./dispatchers.js";
import type { RawDiscordMessage } from "./types.js";

/**
 * Minimal structural type for a channel we can send to and edit messages in.
 * Avoids depending on discord.js's `TextBasedChannel` which includes
 * non-sendable partials.
 */
interface SendableChannelLike {
  send(opts: {
    content: string;
    allowedMentions?: unknown;
    components?: unknown[];
    files?: unknown[];
  }): Promise<{ id: string }>;
  messages: {
    fetch(id: string): Promise<{
      edit(opts: {
        content: string;
        allowedMentions?: unknown;
        components?: unknown[];
        files?: unknown[];
      }): Promise<unknown>;
    }>;
  };
}

// ─────────────────────────────────────────────────────────────────────────
// OutboxSenderPort — used by M12 P3 worker. Living here so the discord
// adapter can implement it without a circular dep on @pi-via-discord/core.
// ─────────────────────────────────────────────────────────────────────────

export type SendFailureReason =
  | "thread_archived"
  | "thread_locked"
  | "thread_not_found"
  | "permission_denied"
  | "rate_limited"
  | "unknown";

export type EditFailureReason =
  | "thread_archived"
  | "thread_locked"
  | "message_not_found"
  | "permission_denied"
  | "rate_limited"
  | "unknown";

export interface OutboxButton {
  readonly customId: string;
  readonly label: string;
  readonly style: "primary" | "secondary" | "danger" | "success";
}

/**
 * A file the sender uploads to Discord with the message. The bytes
 * live on disk; the sender streams them via discord.js's
 * `AttachmentBuilder(path, { name })`. Discord caps at 10 files /
 * 25 MB total — caller must enforce.
 */
export interface OutboxFile {
  readonly name: string;
  readonly path: string;
}

export interface SendThreadMessageRequest {
  readonly threadId: string;
  readonly content: string;
  /** Discord allowed-mentions payload. Default = fail-closed (no mentions). */
  readonly allowedMentions?: {
    readonly parse?: readonly ("users" | "roles" | "everyone")[];
    readonly users?: readonly string[];
    readonly roles?: readonly string[];
    readonly repliedUser?: boolean;
  };
  /** Buttons to render as a single Discord ActionRow. Optional. */
  readonly buttons?: readonly OutboxButton[];
  /** Files to attach to the message. See OutboxFile. */
  readonly files?: readonly OutboxFile[];
}

export interface EditThreadMessageRequest {
  readonly threadId: string;
  readonly messageId: string;
  readonly content: string;
  readonly allowedMentions?: SendThreadMessageRequest["allowedMentions"];
  /** Files to attach when editing. discord.js appends to existing attachments. */
  readonly files?: readonly OutboxFile[];
}

export type SendResult =
  | { readonly ok: true; readonly messageId: string }
  | { readonly ok: false; readonly reason: SendFailureReason };

export type EditResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: EditFailureReason };

export interface OutboxSenderPort {
  sendThreadMessage(req: SendThreadMessageRequest): Promise<SendResult>;
  editMessage(req: EditThreadMessageRequest): Promise<EditResult>;
}

// ─────────────────────────────────────────────────────────────────────────
// Discord client wrapper
// ─────────────────────────────────────────────────────────────────────────

export interface DiscordClientOptions {
  readonly token: string;
  readonly applicationId: string;
  readonly logger: Logger;
  /**
   * The paired owner's Discord snowflake. Recovery stages 4 / 13 / 15 / 16
   * DM this user. When absent, owner DMs are queued but never delivered
   * (the recovery port logs a warning).
   */
  readonly ownerUserId?: string | null;
  /**
   * Test seam: a fully constructed `Client` to wrap. Production callers
   * omit this and get a Client with the default intent set.
   */
  readonly client?: Client;
  /**
   * Per-guild slash command registration. When null, commands register
   * globally (slower propagation; up to 1 hour). Tests can pass an empty
   * string array to skip command registration entirely.
   */
  readonly guildIds?: readonly string[];
  /**
   * Slash command definitions; opaque to this module — passed straight to
   * `client.application.commands.set(...)`. M12 P2 leaves this empty by
   * default; M12 P7 sandbox test wires the real /pair, /bind, /info, /pi.*
   * commands.
   */
  readonly slashCommands?: readonly Record<string, unknown>[];
}

export interface DiscordClientWrapper {
  readonly client: Client;
  readonly eventSource: DiscordEventSource;
  readonly recoveryPort: DiscordRecoveryPort;
  readonly senderPort: OutboxSenderPort;
  /** Connect to gateway and resolve when the `ready` event fires. */
  login(): Promise<void>;
  /** Disconnect cleanly. Safe to call multiple times. */
  destroy(): Promise<void>;
}

function defaultClient(): Client {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildMessageReactions,
    ],
    partials: [Partials.Channel, Partials.Message],
  });
}

function isDiscordApiError(err: unknown, code: number | string): boolean {
  if (!(err instanceof DiscordAPIError)) return false;
  return String(err.code) === String(code);
}

function classifySendErr(err: unknown): SendFailureReason {
  if (isDiscordApiError(err, 10003)) return "thread_not_found"; // Unknown Channel
  if (isDiscordApiError(err, 10008)) return "thread_not_found"; // Unknown Message  -> sender path: not_found channel
  if (isDiscordApiError(err, 50001)) return "permission_denied"; // Missing Access
  if (isDiscordApiError(err, 50013)) return "permission_denied"; // Missing Permissions
  if (isDiscordApiError(err, 50083)) return "thread_archived"; // Thread Archived
  if (isDiscordApiError(err, 160005)) return "thread_locked"; // Thread Locked
  if (isDiscordApiError(err, 429)) return "rate_limited";
  return "unknown";
}

function classifyEditErr(err: unknown): EditFailureReason {
  if (isDiscordApiError(err, 10008)) return "message_not_found"; // Unknown Message
  if (isDiscordApiError(err, 50001)) return "permission_denied";
  if (isDiscordApiError(err, 50013)) return "permission_denied";
  if (isDiscordApiError(err, 50083)) return "thread_archived";
  if (isDiscordApiError(err, 160005)) return "thread_locked";
  if (isDiscordApiError(err, 429)) return "rate_limited";
  return "unknown";
}

export function createDiscordClient(opts: DiscordClientOptions): DiscordClientWrapper {
  const client = opts.client ?? defaultClient();
  const logger = opts.logger;

  // ─── DiscordEventSource ───────────────────────────────────────────
  // The MessageDispatcher uses `.on()` with handlers expecting a single
  // RawDiscordMessage argument (or a {messageId, channelId} for delete).
  // discord.js Client's typed events are compatible; we cast at the seam.
  const eventSource: DiscordEventSource = {
    on(event, handler): void {
      const proxy = (raw: unknown): void => {
        if (event === "messageDelete") {
          // discord.js gives us a `Message` for full deletes; pull the
          // (messageId, channelId) pair that core actually needs.
          const m = raw as { id: string; channelId?: string; channel?: { id: string } };
          const channelId = m.channelId ?? m.channel?.id ?? "";
          (handler as (info: { messageId: string; channelId: string }) => void)({
            messageId: m.id,
            channelId,
          });
          return;
        }
        if (event === "threadDelete") {
          // discord.js fires this with a ThreadChannel. We just need the
          // (threadId, guildId) for our workspace lookup + cleanup.
          const t = raw as { id: string; guildId?: string | null };
          (handler as (info: { threadId: string; guildId: string | null }) => void)({
            threadId: t.id,
            guildId: t.guildId ?? null,
          });
          return;
        }
        (handler as (raw: RawDiscordMessage) => void)(raw as RawDiscordMessage);
      };
      const ev =
        event === "messageCreate"
          ? Events.MessageCreate
          : event === "messageUpdate"
            ? Events.MessageUpdate
            : event === "messageDelete"
              ? Events.MessageDelete
              : Events.ThreadDelete;
      client.on(ev, proxy as never);
    },
    off(_event, _handler): void {
      // We don't track the proxy mapping in M12 P2; MessageDispatcher only
      // stops on full process shutdown which goes through `client.destroy()`.
    },
  };

  // ─── DiscordRecoveryPort ──────────────────────────────────────────
  const recoveryPort: DiscordRecoveryPort = {
    async start(): Promise<void> {
      await client.login(opts.token);
      // Wait for ready event if not already.
      if (!client.isReady()) {
        await new Promise<void>((resolve) => {
          client.once(Events.ClientReady, () => resolve());
        });
      }
    },
    get applicationId(): string | null {
      return client.application?.id ?? opts.applicationId;
    },
    async registerSlashCommandsIfChanged(runOpts?: { guildIds?: readonly string[] }): Promise<{
      registered: boolean;
      changed: boolean;
      commandCount: number;
    }> {
      const definitions = opts.slashCommands ?? [];
      if (definitions.length === 0) {
        return { registered: false, changed: false, commandCount: 0 };
      }
      if (client.application === null) {
        logger.warn({}, "registerSlashCommandsIfChanged: application not ready");
        return { registered: false, changed: false, commandCount: definitions.length };
      }
      // Caller (recovery stage) passes the live allowed-guild list from
      // settings; falls back to whatever the wrapper was constructed with.
      const guildIds =
        runOpts?.guildIds !== undefined && runOpts.guildIds.length > 0
          ? runOpts.guildIds
          : opts.guildIds;
      try {
        if (guildIds !== undefined && guildIds.length > 0) {
          // Per-guild registration: instant propagation (Discord caches
          // guild commands locally). For dev iteration this is what we
          // want. We ALSO clear globals here so any leftover globally-
          // registered commands from a previous boot don't shadow the
          // per-guild ones — otherwise users see two copies / stale
          // names while Discord's global cache (up to 1 hour) catches up.
          try {
            // biome-ignore lint/suspicious/noExplicitAny: discord.js generic surface
            await (client.application.commands as any).set([]);
            logger.info({}, "cleared global slash commands (per-guild mode)");
          } catch (clearErr) {
            logger.warn(
              { err: clearErr instanceof Error ? clearErr.message : String(clearErr) },
              "global slash command clear failed (non-fatal)",
            );
          }
          for (const gId of guildIds) {
            // biome-ignore lint/suspicious/noExplicitAny: discord.js generic surface
            await (client.application.commands as any).set(definitions, gId);
            logger.info(
              { guildId: gId, count: definitions.length },
              "registered slash commands for guild",
            );
          }
        } else {
          // Global registration: slow propagation (up to 1 hour client-
          // side cache). Used when no guild allowlist is configured at
          // boot — rare for our bot but kept for completeness.
          // biome-ignore lint/suspicious/noExplicitAny: discord.js generic surface
          await (client.application.commands as any).set(definitions);
          logger.info(
            { count: definitions.length },
            "registered slash commands globally (may take up to 1h to propagate)",
          );
        }
        return { registered: true, changed: true, commandCount: definitions.length };
      } catch (err) {
        logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          "slash command registration failed",
        );
        return { registered: false, changed: false, commandCount: definitions.length };
      }
    },
    async sendOwnerDms(dms): Promise<void> {
      if (dms.length === 0) return;
      const ownerId = opts.ownerUserId;
      if (!ownerId) {
        logger.warn({ count: dms.length }, "sendOwnerDms skipped: no owner paired");
        return;
      }
      let user: User;
      try {
        user = await client.users.fetch(ownerId);
      } catch (err) {
        logger.error(
          { err: err instanceof Error ? err.message : String(err), ownerId },
          "owner DM fetch failed",
        );
        return;
      }
      for (const dm of dms) {
        try {
          await user.send(renderDm(dm));
        } catch (err) {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err), templateId: dm.templateId },
            "owner DM send failed",
          );
        }
      }
    },
    async sendOwnerDmNow(dm): Promise<void> {
      const ownerId = opts.ownerUserId;
      if (!ownerId) {
        logger.warn({ templateId: dm.templateId }, "sendOwnerDmNow skipped: no owner paired");
        return;
      }
      try {
        const user = await client.users.fetch(ownerId);
        await user.send(renderDm(dm));
      } catch (err) {
        logger.error(
          { err: err instanceof Error ? err.message : String(err), templateId: dm.templateId },
          "sendOwnerDmNow failed",
        );
      }
    },
  };

  // ─── OutboxSenderPort ─────────────────────────────────────────────
  const senderPort: OutboxSenderPort = {
    async sendThreadMessage(req): Promise<SendResult> {
      try {
        const channel = await client.channels.fetch(req.threadId);
        if (channel === null || !isSendableChannel(channel)) {
          return { ok: false, reason: "thread_not_found" };
        }
        const components = buildComponents(req.buttons);
        const files = buildFiles(req.files);
        const message = await channel.send({
          content: req.content,
          allowedMentions: req.allowedMentions ?? { parse: [] },
          ...(components !== undefined ? { components } : {}),
          ...(files !== undefined ? { files } : {}),
        });
        return { ok: true, messageId: message.id };
      } catch (err) {
        const reason = classifySendErr(err);
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), threadId: req.threadId, reason },
          "sendThreadMessage failed",
        );
        return { ok: false, reason };
      }
    },
    async editMessage(req): Promise<EditResult> {
      try {
        const channel = await client.channels.fetch(req.threadId);
        if (channel === null || !isSendableChannel(channel)) {
          return { ok: false, reason: "thread_archived" };
        }
        const message = await channel.messages.fetch(req.messageId);
        const files = buildFiles(req.files);
        await message.edit({
          content: req.content,
          allowedMentions: req.allowedMentions ?? { parse: [] },
          ...(files !== undefined ? { files } : {}),
        });
        return { ok: true };
      } catch (err) {
        const reason = classifyEditErr(err);
        logger.warn(
          {
            err: err instanceof Error ? err.message : String(err),
            threadId: req.threadId,
            messageId: req.messageId,
            reason,
          },
          "editMessage failed",
        );
        return { ok: false, reason };
      }
    },
  };

  let destroyed = false;
  async function login(): Promise<void> {
    await recoveryPort.start();
  }
  async function destroy(): Promise<void> {
    if (destroyed) return;
    destroyed = true;
    try {
      await client.destroy();
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "client.destroy threw",
      );
    }
  }

  return { client, eventSource, recoveryPort, senderPort, login, destroy };
}

// ─────────────────────────────────────────────────────────────────────────
// helpers
// ─────────────────────────────────────────────────────────────────────────

function isSendableChannel(channel: unknown): channel is SendableChannelLike {
  if (channel === null || typeof channel !== "object") return false;
  const c = channel as { send?: unknown; messages?: { fetch?: unknown } };
  return typeof c.send === "function" && typeof c.messages?.fetch === "function";
}

/**
 * Build a single Discord ActionRow from an outbox button spec. Returns
 * undefined when the buttons list is missing or empty — callers should
 * spread the result conditionally so we never send `components: []`.
 * Discord limits a row to 5 buttons; we hard-clamp and log if more arrive.
 */
function buildComponents(buttons: readonly OutboxButton[] | undefined): unknown[] | undefined {
  if (buttons === undefined || buttons.length === 0) return undefined;
  const clamped = buttons.slice(0, 5);
  const row = new ActionRowBuilder<ButtonBuilder>();
  for (const b of clamped) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(b.customId)
        .setLabel(b.label)
        .setStyle(buttonStyleOf(b.style)),
    );
  }
  return [row.toJSON()];
}

/**
 * Wrap each outbox file as a discord.js `AttachmentBuilder` that
 * streams from disk at send time. Returns undefined when the list is
 * missing or empty so callers can spread conditionally and never send
 * `files: []`. Discord caps at 10 files / 25 MB per message; we clamp
 * to 10 and let Discord's REST API reject oversize uploads (a 200 OK
 * with no clamp would silently hide failures).
 */
function buildFiles(files: readonly OutboxFile[] | undefined): unknown[] | undefined {
  if (files === undefined || files.length === 0) return undefined;
  const clamped = files.slice(0, 10);
  return clamped.map((f) => new AttachmentBuilder(f.path, { name: f.name }));
}

function buttonStyleOf(style: OutboxButton["style"]): ButtonStyle {
  switch (style) {
    case "primary":
      return ButtonStyle.Primary;
    case "secondary":
      return ButtonStyle.Secondary;
    case "danger":
      return ButtonStyle.Danger;
    case "success":
      return ButtonStyle.Success;
  }
}

function renderDm(dm: PendingDm): string {
  // Plain templating — P7 sandbox will replace with the spec-defined
  // template registry. For P2 we just stringify the payload so operators
  // see something usable when running against a real Discord bot.
  const argsStr = Object.entries(dm.args)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  const tagPrefix = dm.kind === "error" ? "[!]" : dm.kind === "warn" ? "[*]" : "[i]";
  return `${tagPrefix} ${dm.templateId}${argsStr ? ` — ${argsStr}` : ""}`;
}
