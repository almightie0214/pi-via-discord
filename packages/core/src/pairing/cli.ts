import { hostname, userInfo } from "node:os";
import path from "node:path";
import type { Config } from "@pi-via-discord/config";
import { type Logger, createNoopLogger } from "@pi-via-discord/observability";
import {
  type AuditContext,
  MIGRATIONS_DIR,
  SingleWriterViolation,
  openDatabase,
  runMigrations,
} from "@pi-via-discord/storage";
import { createPairingService } from "./service.js";
import type { CollaboratorRole, PairingState } from "./types.js";

export type OwnerCliCommand =
  | { kind: "set-owner"; userId: string; force?: boolean }
  | { kind: "reset-pair"; confirm: boolean }
  | { kind: "hard-reset"; confirm: boolean }
  | { kind: "allow-guild"; guildId: string }
  | { kind: "revoke-guild"; guildId: string }
  | { kind: "list-guilds" }
  | {
      kind: "add-collaborator";
      userId: string;
      role: CollaboratorRole;
      note?: string;
    }
  | { kind: "remove-collaborator"; userId: string }
  | { kind: "list-collaborators" }
  | { kind: "status" };

export interface OwnerCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  json?: unknown;
}

export interface RunOwnerCliOptions {
  cmd: OwnerCliCommand;
  config: Config;
  logger?: Logger;
  json?: boolean;
}

function ok(msg: string): OwnerCliResult {
  return { exitCode: 0, stdout: `${msg}\n`, stderr: "" };
}

function err(msg: string): OwnerCliResult {
  return { exitCode: 1, stdout: "", stderr: `${msg}\n` };
}

function formatStatus(s: PairingState): string {
  const lines: string[] = [
    `Owner:             ${s.ownerId ?? "(unpaired)"}`,
    `Application:       ${s.applicationId ?? "(unknown)"}`,
    `Paired at:         ${s.pairedAt ?? "-"}`,
    `Paired mode:       ${s.pairedMode ?? "-"}`,
    `Device:            ${s.deviceHostname ?? "-"} (id=${s.deviceId ?? "-"})`,
    `Allowed guilds:    ${s.allowedGuildIds.length}`,
  ];
  for (const g of s.allowedGuildIds) lines.push(`  - ${g}`);
  lines.push(`Collaborators:     ${s.collaborators.length}`);
  for (const c of s.collaborators) {
    lines.push(`  - ${c.userId} ${c.role} (${c.note ?? ""})`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Owner-only admin CLI entrypoint. Runs in a separate process from the
 * parent (single-writer-lock prevents simultaneous use).
 * docs/03-pairing-spec.md §4.6.
 */
export async function runOwnerCli(
  opts: RunOwnerCliOptions,
): Promise<OwnerCliResult> {
  const dbPath =
    opts.config.storage.dbPath ??
    path.join(opts.config.paths.home, "pi-via-discord.sqlite");

  let db;
  try {
    db = await openDatabase({ path: dbPath, busyTimeoutMs: 2000 });
  } catch (e) {
    if (e instanceof SingleWriterViolation) {
      return {
        exitCode: 2,
        stdout: "",
        stderr: "pi-via-discord is running. Stop it first (Ctrl+C or pi-via-discord stop).\n",
      };
    }
    const msg = e instanceof Error ? e.message : String(e);
    return { exitCode: 1, stdout: "", stderr: `db open failed: ${msg}\n` };
  }

  try {
    await runMigrations({
      db,
      migrationsDir: MIGRATIONS_DIR,
      backupBeforeApply: false,
    });

    const logger = opts.logger ?? createNoopLogger();
    const pairing = createPairingService({ db, config: opts.config, logger });

    const ctx: AuditContext = {
      source: "cli",
      actor: `cli:${hostname()}:${userInfo().username}`,
    };

    switch (opts.cmd.kind) {
      case "set-owner":
        if (opts.cmd.force === true) {
          pairing.forceSetOwner(opts.cmd.userId, ctx);
        } else {
          pairing.setOwner(opts.cmd.userId, "cli_set", ctx);
        }
        return ok(`owner set to ${opts.cmd.userId}`);
      case "reset-pair":
        if (!opts.cmd.confirm) return err("specify --confirm to reset pairing");
        pairing.resetPairing(ctx);
        return ok(
          "pairing reset. owner_id cleared. allowed guilds and collaborators preserved.",
        );
      case "hard-reset":
        if (!opts.cmd.confirm) return err("specify --confirm to hard-reset");
        pairing.hardReset(ctx);
        return ok(
          "hard reset. owner_id, guilds, collaborators all cleared. projects/workspaces preserved.",
        );
      case "allow-guild":
        pairing.allowGuild(opts.cmd.guildId, ctx);
        return ok(`guild ${opts.cmd.guildId} allowed`);
      case "revoke-guild":
        pairing.revokeGuild(opts.cmd.guildId, ctx);
        return ok(`guild ${opts.cmd.guildId} revoked`);
      case "list-guilds": {
        const list = pairing.listGuilds();
        return ok(list.length > 0 ? list.join("\n") : "(no guilds allowed)");
      }
      case "add-collaborator":
        pairing.addCollaborator(
          opts.cmd.userId,
          opts.cmd.role,
          opts.cmd.note ?? null,
          ctx,
        );
        return ok(`collaborator ${opts.cmd.userId} (${opts.cmd.role}) added`);
      case "remove-collaborator":
        pairing.removeCollaborator(opts.cmd.userId, ctx);
        return ok(`collaborator ${opts.cmd.userId} removed`);
      case "list-collaborators": {
        const list = pairing.listCollaborators();
        if (list.length === 0) return ok("(no collaborators)");
        const lines = list.map(
          (c) => `${c.userId}\t${c.role}\t${c.addedAt}\t${c.note ?? ""}`,
        );
        return ok(lines.join("\n"));
      }
      case "status": {
        const s = pairing.state();
        if (opts.json === true) {
          return {
            exitCode: 0,
            stdout: JSON.stringify(s, null, 2),
            stderr: "",
            json: s,
          };
        }
        return { exitCode: 0, stdout: formatStatus(s), stderr: "" };
      }
    }
  } finally {
    db.close();
  }
}
