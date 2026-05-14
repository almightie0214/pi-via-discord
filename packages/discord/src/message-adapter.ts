import type {
  IncomingAttachment,
  IncomingMessage,
  MessageChannelType,
  MessageSource,
} from "@pi-via-discord/core";
import type { RawDiscordAttachment, RawDiscordMessage } from "./types.js";

const DISCORD_CHANNEL_TYPE: Record<number, MessageChannelType> = {
  0: "TEXT",
  1: "DM",
  10: "THREAD_PUBLIC",
  11: "THREAD_PUBLIC",
  12: "THREAD_PRIVATE",
  15: "FORUM_POST",
};

function mapChannelType(
  raw: number | string | null | undefined,
  fallback: MessageChannelType,
): MessageChannelType {
  if (typeof raw === "number") {
    return DISCORD_CHANNEL_TYPE[raw] ?? fallback;
  }
  if (typeof raw === "string") {
    const numericKey = Number(raw);
    if (Number.isInteger(numericKey) && DISCORD_CHANNEL_TYPE[numericKey] !== undefined) {
      return DISCORD_CHANNEL_TYPE[numericKey] as MessageChannelType;
    }
    const upper = raw.toUpperCase();
    if (
      upper === "TEXT" ||
      upper === "DM" ||
      upper === "THREAD_PUBLIC" ||
      upper === "THREAD_PRIVATE" ||
      upper === "FORUM_POST"
    ) {
      return upper as MessageChannelType;
    }
  }
  return fallback;
}

function adaptAttachments(raw: RawDiscordMessage["attachments"]): IncomingAttachment[] {
  if (raw === undefined || raw === null) return [];
  const list = raw instanceof Map ? [...raw.values()] : (raw as RawDiscordAttachment[]);
  return list.map(adaptAttachment);
}

function adaptAttachment(a: RawDiscordAttachment): IncomingAttachment {
  return {
    id: a.id,
    filename: a.filename ?? a.name ?? "attachment",
    contentType: a.contentType ?? a.content_type ?? null,
    size: typeof a.size === "number" ? a.size : 0,
    url: a.url ?? "",
    proxyUrl: a.proxyURL ?? a.proxy_url ?? a.url ?? "",
  };
}

export interface MessageAdapterOptions {
  readonly applicationId: string;
  readonly defaultChannelType?: MessageChannelType;
  readonly source?: MessageSource;
}

export function adaptDiscordMessage(
  raw: RawDiscordMessage,
  opts: MessageAdapterOptions,
): IncomingMessage {
  const channelId = raw.channelId ?? raw.channel_id ?? "";
  const channelType = mapChannelType(
    raw.channelType ?? raw.channel?.type,
    opts.defaultChannelType ?? "TEXT",
  );
  const parentChannelId =
    raw.parentChannelId ?? raw.channel?.parentId ?? raw.channel?.parent_id ?? null;
  const guildId = raw.guildId ?? raw.guild_id ?? null;
  const authorId = raw.author?.id ?? "";
  const isBot = raw.author?.bot === true;
  const webhookId = raw.webhookId ?? raw.webhook_id ?? null;
  const isWebhook = webhookId !== null && webhookId !== undefined && webhookId !== "";
  const content = raw.content ?? "";
  let mentionsBot = false;
  if (raw.mentions !== undefined && raw.mentions !== null) {
    if (typeof raw.mentions.has === "function") {
      mentionsBot = raw.mentions.has(opts.applicationId);
    } else if (Array.isArray(raw.mentions.users)) {
      mentionsBot = raw.mentions.users.some((u) => u.id === opts.applicationId);
    }
  }
  const out: IncomingMessage = {
    messageId: raw.id,
    channelId,
    channelType,
    parentChannelId,
    guildId,
    authorId,
    isBot,
    isWebhook,
    content,
    attachments: adaptAttachments(raw.attachments),
    mentionsBot,
    ...(opts.source ? { source: opts.source } : {}),
    ...(Array.isArray(raw.appliedTags) && raw.appliedTags.length > 0
      ? { forumTags: [...raw.appliedTags] }
      : {}),
    ...(raw.threadName ? { threadName: raw.threadName } : {}),
    ...(raw.channel?.name && !raw.threadName ? { threadName: raw.channel.name } : {}),
  };
  return out;
}
