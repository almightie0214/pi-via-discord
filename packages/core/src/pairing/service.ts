import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { hostname } from "node:os";
import type { Config } from "@pi-via-discord/config";
import type { Logger, MetricsRegistry } from "@pi-via-discord/observability";
import {
  type AuditContext,
  type Database,
  createSettingsRepo,
} from "@pi-via-discord/storage";
import { ulid } from "ulid";
import {
  AlreadyPaired,
  InvalidApplicationId,
  InvalidGuildId,
  InvalidUserId,
} from "./errors.js";
import type {
  AuthorizationResult,
  ClaimResult,
  Collaborator,
  CollaboratorRole,
  PairingMode,
  PairingSetMode,
  PairingState,
} from "./types.js";

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const SNOWFLAKE_RE = /^\d{17,20}$/;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_PER_SENDER = 5;

const KEY_OWNER = "paired_owner_id";
const KEY_APP = "paired_application_id";
const KEY_AT = "paired_at";
const KEY_MODE = "paired_mode";
const KEY_DEVICE_ID = "paired_device_id";
const KEY_DEVICE_HOSTNAME = "paired_device_hostname";
const KEY_GUILDS = "allowed_guild_ids";
const KEY_COLLABS = "collaborators";
const KEY_CODE_HASH = "pairing_dm_code_hash";
const KEY_CODE_EXPIRES = "pairing_dm_code_expires_at";

interface DmCodeRecord {
  code: string;
  codeHash: string;
  expiresAt: number;
  startedAt: number;
}

export interface PairingService {
  state(): PairingState;
  isPaired(): boolean;
  pairedMode(): PairingMode;

  setOwner(userId: string, mode: PairingSetMode, context: AuditContext): void;
  forceSetOwner(userId: string, context: AuditContext): void;

  startDmCodePairing(opts?: { ttlMs?: number }): { code: string; expiresAt: string };
  tryClaimWithCode(
    code: string,
    sender: { userId: string; guildId: string | null },
    context: AuditContext,
  ): ClaimResult;
  getActiveCodeInfo(): { codeFingerprint: string; expiresAt: string } | null;

  tryAutoPairOnFirstGuild(
    guildId: string,
    ownerUserId: string,
    context: AuditContext,
  ): { paired: boolean };

  authorize(userId: string, guildId: string | null): AuthorizationResult;

  allowGuild(guildId: string, context: AuditContext): void;
  revokeGuild(guildId: string, context: AuditContext): void;
  listGuilds(): string[];
  isGuildAllowed(guildId: string): boolean;

  addCollaborator(
    userId: string,
    role: CollaboratorRole,
    note: string | null,
    context: AuditContext,
  ): void;
  removeCollaborator(userId: string, context: AuditContext): void;
  updateCollaboratorRole(
    userId: string,
    role: CollaboratorRole,
    context: AuditContext,
  ): void;
  listCollaborators(): Collaborator[];
  isCollaborator(userId: string): { yes: boolean; role: CollaboratorRole | null };

  getApplicationId(): string | null;
  setApplicationId(appId: string, context: AuditContext): void;

  resetPairing(context: AuditContext): void;
  hardReset(context: AuditContext): void;
}

export interface CreatePairingServiceOptions {
  readonly db: Database;
  readonly config: Config;
  readonly logger: Logger;
  readonly metrics?: MetricsRegistry;
}

export function createPairingService(
  opts: CreatePairingServiceOptions,
): PairingService {
  const { db, config, logger, metrics } = opts;
  const settings = createSettingsRepo(db);
  let activeCode: DmCodeRecord | null = null;
  const mismatchTracker = new Map<string, { count: number; firstAt: number }>();

  function parseGuildList(): string[] {
    const raw = settings.get(KEY_GUILDS);
    if (raw === null) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((x): x is string => typeof x === "string");
    } catch {
      return [];
    }
  }

  function parseCollaborators(): Collaborator[] {
    const raw = settings.get(KEY_COLLABS);
    if (raw === null) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isCollaboratorShape);
    } catch {
      return [];
    }
  }

  function isCollaboratorShape(c: unknown): c is Collaborator {
    if (typeof c !== "object" || c === null) return false;
    const r = c as Record<string, unknown>;
    return (
      typeof r.userId === "string" &&
      (r.role === "viewer" || r.role === "contributor") &&
      typeof r.addedAt === "string" &&
      typeof r.addedBy === "string" &&
      (r.note === null || typeof r.note === "string")
    );
  }

  function setOwnerInternal(userId: string, mode: PairingSetMode): void {
    if (!SNOWFLAKE_RE.test(userId)) {
      throw new InvalidUserId(`invalid owner user id: ${userId}`);
    }
    settings.set(KEY_OWNER, userId);
    settings.set(KEY_AT, new Date().toISOString());
    settings.set(KEY_MODE, mode);
    if (settings.get(KEY_DEVICE_HOSTNAME) === null) {
      settings.set(KEY_DEVICE_HOSTNAME, hostname());
    }
    if (settings.get(KEY_DEVICE_ID) === null) {
      settings.set(KEY_DEVICE_ID, ulid());
    }
  }

  function allowGuildInternal(guildId: string): void {
    if (!SNOWFLAKE_RE.test(guildId)) {
      throw new InvalidGuildId(`invalid guild id: ${guildId}`);
    }
    const current = parseGuildList();
    if (current.includes(guildId)) return;
    current.push(guildId);
    settings.set(KEY_GUILDS, JSON.stringify(current));
  }

  function clearActiveCode(context: AuditContext = { source: "system", actor: null }): void {
    activeCode = null;
    db.withAuditContext(context, () => {
      settings.delete(KEY_CODE_HASH);
      settings.delete(KEY_CODE_EXPIRES);
    });
  }

  function checkRateLimit(senderId: string): boolean {
    const now = Date.now();
    const r = mismatchTracker.get(senderId);
    if (r === undefined) return true;
    if (now - r.firstAt > RATE_WINDOW_MS) {
      mismatchTracker.delete(senderId);
      return true;
    }
    return r.count < RATE_LIMIT_PER_SENDER;
  }

  function trackMismatch(senderId: string): void {
    const now = Date.now();
    const r = mismatchTracker.get(senderId);
    if (r === undefined || now - r.firstAt > RATE_WINDOW_MS) {
      mismatchTracker.set(senderId, { count: 1, firstAt: now });
    } else {
      r.count += 1;
    }
  }

  function constantTimeEqual(a: string, b: string): boolean {
    const ab = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    if (ab.length !== bb.length) return false;
    return timingSafeEqual(ab, bb);
  }

  function generateCode(): string {
    let code = "";
    for (let i = 0; i < 6; i++) {
      code += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)];
    }
    return code;
  }

  function sha256Hex(input: string): string {
    return createHash("sha256").update(input, "utf8").digest("hex");
  }

  function incMetric(name: string): void {
    metrics?.counter(name).inc();
  }

  function isPaired(): boolean {
    return settings.get(KEY_OWNER) !== null;
  }

  function pairedMode(): PairingMode {
    const m = settings.get(KEY_MODE);
    if (m === null) return "unpaired";
    if (
      m === "config" ||
      m === "dm_code" ||
      m === "auto_first_guild" ||
      m === "cli_set"
    ) {
      return m;
    }
    return "unpaired";
  }

  function state(): PairingState {
    return {
      ownerId: settings.get(KEY_OWNER),
      applicationId: settings.get(KEY_APP),
      pairedAt: settings.get(KEY_AT),
      pairedMode: isPaired() ? pairedMode() : null,
      deviceHostname: settings.get(KEY_DEVICE_HOSTNAME),
      deviceId: settings.get(KEY_DEVICE_ID),
      allowedGuildIds: parseGuildList(),
      collaborators: parseCollaborators(),
    };
  }

  function setOwner(userId: string, mode: PairingSetMode, context: AuditContext): void {
    if (isPaired() && settings.get(KEY_OWNER) !== userId) {
      throw new AlreadyPaired(
        `pairing already established (owner=${settings.get(KEY_OWNER)}); use forceSetOwner to override`,
      );
    }
    db.transaction(() => {
      db.withAuditContext(context, () => {
        setOwnerInternal(userId, mode);
      });
    })();
    logger.info({ ownerId: userId, mode }, "owner set");
  }

  function forceSetOwner(userId: string, context: AuditContext): void {
    db.transaction(() => {
      db.withAuditContext(context, () => {
        setOwnerInternal(userId, "cli_set");
      });
    })();
    logger.warn({ ownerId: userId }, "owner force-set");
  }

  function startDmCodePairing(o?: { ttlMs?: number }): { code: string; expiresAt: string } {
    const ttlMs = o?.ttlMs ?? config.pairing.dmCodeTtlMs;
    activeCode = null;

    const code = generateCode();
    const codeHash = sha256Hex(code);
    const expiresAt = Date.now() + ttlMs;
    activeCode = { code, codeHash, expiresAt, startedAt: Date.now() };

    db.withAuditContext({ source: "startup", actor: null }, () => {
      settings.set(KEY_CODE_HASH, codeHash);
      settings.set(KEY_CODE_EXPIRES, new Date(expiresAt).toISOString());
    });
    logger.info(
      { expiresAt: new Date(expiresAt).toISOString() },
      "pairing dm code generated",
    );
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  function tryClaimWithCode(
    code: string,
    sender: { userId: string; guildId: string | null },
    context: AuditContext,
  ): ClaimResult {
    if (sender.guildId !== null) {
      return { ok: false, reason: "dm_only" };
    }
    if (isPaired()) {
      return { ok: false, reason: "already_paired" };
    }
    const storedHash = settings.get(KEY_CODE_HASH);
    const expiresAtStr = settings.get(KEY_CODE_EXPIRES);
    if (storedHash === null || expiresAtStr === null) {
      return { ok: false, reason: "invalid_code" };
    }
    if (Date.now() > new Date(expiresAtStr).getTime()) {
      clearActiveCode();
      return { ok: false, reason: "expired" };
    }
    if (!checkRateLimit(sender.userId)) {
      incMetric("pairing.dm_code_rate_limited_total");
      return { ok: false, reason: "invalid_code" };
    }
    const inputHash = sha256Hex(code.trim().toUpperCase());
    if (!constantTimeEqual(inputHash, storedHash)) {
      trackMismatch(sender.userId);
      incMetric("pairing.dm_code_mismatch_total");
      return { ok: false, reason: "invalid_code" };
    }

    db.transaction(() => {
      db.withAuditContext(context, () => {
        setOwnerInternal(sender.userId, "dm_code");
        settings.delete(KEY_CODE_HASH);
        settings.delete(KEY_CODE_EXPIRES);
      });
    })();
    activeCode = null;
    logger.info({ ownerId: sender.userId }, "owner paired via dm code");
    incMetric("pairing.dm_code_success_total");
    return { ok: true, ownerId: sender.userId };
  }

  function getActiveCodeInfo(): { codeFingerprint: string; expiresAt: string } | null {
    const hash = settings.get(KEY_CODE_HASH);
    const expires = settings.get(KEY_CODE_EXPIRES);
    if (hash === null || expires === null) return null;
    return { codeFingerprint: `sha256:${hash.slice(0, 16)}`, expiresAt: expires };
  }

  function tryAutoPairOnFirstGuild(
    guildId: string,
    ownerUserId: string,
    context: AuditContext,
  ): { paired: boolean } {
    if (isPaired()) return { paired: false };
    if (!config.pairing.autoEnrollFirstGuild) return { paired: false };
    if (!SNOWFLAKE_RE.test(guildId)) {
      throw new InvalidGuildId(`invalid guild id: ${guildId}`);
    }
    if (!SNOWFLAKE_RE.test(ownerUserId)) {
      throw new InvalidUserId(`invalid owner user id: ${ownerUserId}`);
    }
    db.transaction(() => {
      db.withAuditContext(context, () => {
        setOwnerInternal(ownerUserId, "auto_first_guild");
        allowGuildInternal(guildId);
      });
    })();
    logger.info({ ownerUserId, guildId }, "owner auto-paired on first guild");
    return { paired: true };
  }

  function authorize(userId: string, guildId: string | null): AuthorizationResult {
    if (!isPaired()) {
      return { authorized: false, role: null, reason: "no_pairing" };
    }
    if (guildId !== null && !isGuildAllowed(guildId)) {
      logger.warn(
        {
          requestedGuildId: guildId,
          allowedGuilds: parseGuildList(),
          rawSetting: settings.get(KEY_GUILDS),
        },
        "guild_not_allowed (debug: shows what the bot actually sees)",
      );
      return { authorized: false, role: null, reason: "guild_not_allowed" };
    }
    if (userId === settings.get(KEY_OWNER)) {
      return { authorized: true, role: "owner" };
    }
    const c = isCollaborator(userId);
    if (c.yes && c.role !== null) {
      return { authorized: true, role: c.role };
    }
    return { authorized: false, role: null, reason: "not_owner_not_collab" };
  }

  function allowGuild(guildId: string, context: AuditContext): void {
    db.withAuditContext(context, () => {
      allowGuildInternal(guildId);
    });
    logger.info({ guildId, by: context.actor }, "guild allowed");
  }

  function revokeGuild(guildId: string, context: AuditContext): void {
    db.withAuditContext(context, () => {
      const current = parseGuildList();
      const next = current.filter((g) => g !== guildId);
      if (next.length === current.length) return;
      settings.set(KEY_GUILDS, JSON.stringify(next));
    });
    logger.info({ guildId, by: context.actor }, "guild revoked");
  }

  function listGuilds(): string[] {
    return parseGuildList();
  }

  function isGuildAllowed(guildId: string): boolean {
    return parseGuildList().includes(guildId);
  }

  function addCollaborator(
    userId: string,
    role: CollaboratorRole,
    note: string | null,
    context: AuditContext,
  ): void {
    if (!SNOWFLAKE_RE.test(userId)) {
      throw new InvalidUserId(`invalid user id: ${userId}`);
    }
    db.withAuditContext(context, () => {
      const list = parseCollaborators();
      const existing = list.findIndex((c) => c.userId === userId);
      const entry: Collaborator = {
        userId,
        role,
        addedAt: new Date().toISOString(),
        addedBy: context.actor ?? "system",
        note,
      };
      if (existing >= 0) list[existing] = entry;
      else list.push(entry);
      settings.set(KEY_COLLABS, JSON.stringify(list));
    });
    logger.info({ userId, role }, "collaborator added");
  }

  function removeCollaborator(userId: string, context: AuditContext): void {
    db.withAuditContext(context, () => {
      const list = parseCollaborators();
      const next = list.filter((c) => c.userId !== userId);
      if (next.length === list.length) return;
      settings.set(KEY_COLLABS, JSON.stringify(next));
    });
    logger.info({ userId }, "collaborator removed");
  }

  function updateCollaboratorRole(
    userId: string,
    role: CollaboratorRole,
    context: AuditContext,
  ): void {
    db.withAuditContext(context, () => {
      const list = parseCollaborators();
      const idx = list.findIndex((c) => c.userId === userId);
      if (idx < 0) return;
      const existing = list[idx];
      if (existing === undefined) return;
      list[idx] = { ...existing, role };
      settings.set(KEY_COLLABS, JSON.stringify(list));
    });
  }

  function listCollaborators(): Collaborator[] {
    return parseCollaborators();
  }

  function isCollaborator(userId: string): {
    yes: boolean;
    role: CollaboratorRole | null;
  } {
    const c = parseCollaborators().find((x) => x.userId === userId);
    if (c === undefined) return { yes: false, role: null };
    return { yes: true, role: c.role };
  }

  function getApplicationId(): string | null {
    return settings.get(KEY_APP);
  }

  function setApplicationId(appId: string, context: AuditContext): void {
    if (!SNOWFLAKE_RE.test(appId)) {
      throw new InvalidApplicationId(`invalid application id: ${appId}`);
    }
    db.withAuditContext(context, () => {
      settings.set(KEY_APP, appId);
    });
  }

  function resetPairing(context: AuditContext): void {
    db.transaction(() => {
      db.withAuditContext(context, () => {
        settings.delete(KEY_OWNER);
        settings.delete(KEY_AT);
        settings.delete(KEY_MODE);
        settings.delete(KEY_CODE_HASH);
        settings.delete(KEY_CODE_EXPIRES);
      });
    })();
    activeCode = null;
    logger.warn({ by: context.actor }, "pairing reset");
  }

  function hardReset(context: AuditContext): void {
    db.transaction(() => {
      db.withAuditContext(context, () => {
        settings.delete(KEY_OWNER);
        settings.delete(KEY_AT);
        settings.delete(KEY_MODE);
        settings.delete(KEY_APP);
        settings.delete(KEY_DEVICE_ID);
        settings.delete(KEY_DEVICE_HOSTNAME);
        settings.delete(KEY_GUILDS);
        settings.delete(KEY_COLLABS);
        settings.delete(KEY_CODE_HASH);
        settings.delete(KEY_CODE_EXPIRES);
      });
    })();
    activeCode = null;
    logger.warn({ by: context.actor }, "pairing hard-reset");
  }

  return {
    state,
    isPaired,
    pairedMode,
    setOwner,
    forceSetOwner,
    startDmCodePairing,
    tryClaimWithCode,
    getActiveCodeInfo,
    tryAutoPairOnFirstGuild,
    authorize,
    allowGuild,
    revokeGuild,
    listGuilds,
    isGuildAllowed,
    addCollaborator,
    removeCollaborator,
    updateCollaboratorRole,
    listCollaborators,
    isCollaborator,
    getApplicationId,
    setApplicationId,
    resetPairing,
    hardReset,
  };
}
