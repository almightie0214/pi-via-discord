import type { IncomingMessage } from "@pi-via-discord/core";

export interface GuildInfo {
  readonly id: string;
  readonly name: string;
  readonly ownerUserId: string | null;
  readonly channels: number;
  readonly joinedAt: string;
}

export interface ConnectionStatus {
  readonly state: "connecting" | "ready" | "reconnecting" | "disconnected";
  readonly pingMs: number | null;
  readonly uptimeMs: number;
  readonly lastDisconnectAt: string | null;
  readonly reconnectCount: number;
  readonly resumed: boolean;
}

export interface DisconnectInfo {
  readonly code: number;
  readonly reason: string;
  readonly willReconnect: boolean;
}

export interface RateLimitInfo {
  readonly route: string;
  readonly method: string;
  readonly global: boolean;
  readonly retryAfterMs: number;
}

export interface ThreadDeleteEvent {
  readonly threadId: string;
  readonly parentChannelId: string;
}

export interface RawDiscordAttachment {
  readonly id: string;
  readonly filename?: string | null;
  readonly name?: string | null;
  readonly contentType?: string | null;
  readonly content_type?: string | null;
  readonly size?: number | null;
  readonly url?: string | null;
  readonly proxyURL?: string | null;
  readonly proxy_url?: string | null;
}

export interface RawDiscordMessage {
  readonly id: string;
  readonly channelId?: string | null;
  readonly channel_id?: string | null;
  readonly channelType?: number | string | null;
  readonly channel?: {
    type?: number | string | null;
    parentId?: string | null;
    parent_id?: string | null;
    name?: string | null;
  } | null;
  readonly parentChannelId?: string | null;
  readonly guildId?: string | null;
  readonly guild_id?: string | null;
  readonly author?: {
    id: string;
    bot?: boolean;
    webhookId?: string | null;
    discriminator?: string | null;
  } | null;
  readonly webhookId?: string | null;
  readonly webhook_id?: string | null;
  readonly content?: string | null;
  readonly attachments?: ReadonlyArray<RawDiscordAttachment> | Map<string, RawDiscordAttachment>;
  readonly mentions?: {
    has?: (id: string) => boolean;
    users?: ReadonlyArray<{ id: string }>;
  } | null;
  readonly appliedTags?: ReadonlyArray<string> | null;
  readonly threadName?: string | null;
}

export type AdaptedMessage = IncomingMessage;
