import { ulid } from "ulid";
import type { Database } from "../db.js";
import { ProjectNotFoundError } from "../errors.js";

interface ProjectRowDb {
  id: string;
  guild_id: string;
  channel_id: string;
  name: string;
  type: string;
  repo_path: string;
  origin_url: string | null;
  canonical_remote: string;
  main_branch: string;
  runtime_mode: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface ProjectRow {
  id: string;
  guildId: string;
  channelId: string;
  name: string;
  type: "text" | "forum";
  repoPath: string;
  originUrl: string | null;
  canonicalRemote: string;
  mainBranch: string;
  runtimeMode: "windows-native" | "wsl" | "posix";
  status: "active" | "unbound" | "deleted";
  createdAt: string;
  updatedAt: string;
}

export interface ProjectInsert {
  id?: string;
  guildId: string;
  channelId: string;
  name: string;
  type?: "text" | "forum";
  repoPath: string;
  originUrl?: string | null;
  canonicalRemote?: string;
  mainBranch?: string;
  runtimeMode?: ProjectRow["runtimeMode"];
}

export type ProjectStatus = "active" | "unbound" | "deleted";

export interface ProjectListOptions {
  readonly guildId?: string;
  readonly statuses?: readonly ProjectStatus[];
}

export interface ProjectReactivatePatch {
  readonly name: string;
  readonly type: "text" | "forum";
  readonly repoPath: string;
  readonly originUrl: string | null;
  readonly canonicalRemote: string;
  readonly mainBranch: string;
  readonly runtimeMode: ProjectRow["runtimeMode"];
}

export interface ProjectChannelPatch {
  readonly guildId: string;
  readonly channelId: string;
  readonly type: "text" | "forum";
  readonly name?: string;
}

export interface ProjectRepo {
  insert(row: ProjectInsert): ProjectRow;
  getById(id: string): ProjectRow | null;
  getByChannel(guildId: string, channelId: string): ProjectRow | null;
  findByOriginUrl(originUrl: string): ProjectRow[];
  findByRepoPath(repoPath: string): ProjectRow | null;
  listActive(guildId?: string): ProjectRow[];
  /** docs/04-project-binding-spec.md §2.1. */
  list(opts?: ProjectListOptions): ProjectRow[];
  updateRepoPath(id: string, newPath: string): void;
  /** Move a project's channel surface (used by `/project move` and origin-conflict moves). */
  updateChannelAndType(id: string, patch: ProjectChannelPatch): void;
  /** Re-activate an `unbound` row in place (docs/04 §3.1). */
  reactivate(id: string, patch: ProjectReactivatePatch): void;
  markUnbound(id: string): void;
  markDeleted(id: string): void;
}

function rowFromDb(r: ProjectRowDb): ProjectRow {
  return {
    id: r.id,
    guildId: r.guild_id,
    channelId: r.channel_id,
    name: r.name,
    type: r.type as ProjectRow["type"],
    repoPath: r.repo_path,
    originUrl: r.origin_url,
    canonicalRemote: r.canonical_remote,
    mainBranch: r.main_branch,
    runtimeMode: r.runtime_mode as ProjectRow["runtimeMode"],
    status: r.status as ProjectRow["status"],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function createProjectRepo(db: Database): ProjectRepo {
  const stmtInsert = db.prepare<
    [
      string,
      string,
      string,
      string,
      string,
      string,
      string | null,
      string,
      string,
      string,
      string,
      string,
      string,
    ]
  >(
    `INSERT INTO projects (id, guild_id, channel_id, name, type, repo_path, origin_url,
        canonical_remote, main_branch, runtime_mode, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const stmtGetById = db.prepare<[string], ProjectRowDb>("SELECT * FROM projects WHERE id = ?");
  const stmtGetByChannel = db.prepare<[string, string], ProjectRowDb>(
    "SELECT * FROM projects WHERE guild_id = ? AND channel_id = ?",
  );
  const stmtFindByOriginUrl = db.prepare<[string], ProjectRowDb>(
    "SELECT * FROM projects WHERE origin_url = ?",
  );
  const stmtFindByRepoPath = db.prepare<[string], ProjectRowDb>(
    "SELECT * FROM projects WHERE repo_path = ?",
  );
  const stmtListActive = db.prepare<[], ProjectRowDb>(
    "SELECT * FROM projects WHERE status = 'active'",
  );
  const stmtListActiveByGuild = db.prepare<[string], ProjectRowDb>(
    "SELECT * FROM projects WHERE status = 'active' AND guild_id = ?",
  );
  const stmtUpdateRepoPath = db.prepare<[string, string, string]>(
    "UPDATE projects SET repo_path = ?, updated_at = ? WHERE id = ?",
  );
  const stmtMarkUnbound = db.prepare<[string, string]>(
    "UPDATE projects SET status = 'unbound', updated_at = ? WHERE id = ?",
  );
  const stmtMarkDeleted = db.prepare<[string, string]>(
    "UPDATE projects SET status = 'deleted', updated_at = ? WHERE id = ?",
  );
  const stmtReactivate = db.prepare<
    [string, string, string, string | null, string, string, string, string, string]
  >(
    `UPDATE projects
       SET status = 'active',
           name = ?,
           type = ?,
           repo_path = ?,
           origin_url = ?,
           canonical_remote = ?,
           main_branch = ?,
           runtime_mode = ?,
           updated_at = ?
     WHERE id = ?`,
  );
  const stmtUpdateChannel = db.prepare<[string, string, string, string, string, string]>(
    `UPDATE projects
       SET guild_id = ?,
           channel_id = ?,
           type = ?,
           name = ?,
           updated_at = ?
     WHERE id = ?`,
  );

  return {
    insert(input) {
      const id = input.id ?? ulid();
      const now = new Date().toISOString();
      stmtInsert.run(
        id,
        input.guildId,
        input.channelId,
        input.name,
        input.type ?? "text",
        input.repoPath,
        input.originUrl ?? null,
        input.canonicalRemote ?? "origin",
        input.mainBranch ?? "main",
        input.runtimeMode ?? "windows-native",
        "active",
        now,
        now,
      );
      const row = stmtGetById.get(id);
      if (row === undefined) {
        throw new ProjectNotFoundError(`project ${id} inserted but row not found`);
      }
      return rowFromDb(row);
    },
    getById(id) {
      const r = stmtGetById.get(id);
      return r === undefined ? null : rowFromDb(r);
    },
    getByChannel(guildId, channelId) {
      const r = stmtGetByChannel.get(guildId, channelId);
      return r === undefined ? null : rowFromDb(r);
    },
    findByOriginUrl(url) {
      return stmtFindByOriginUrl.all(url).map(rowFromDb);
    },
    findByRepoPath(p) {
      const r = stmtFindByRepoPath.get(p);
      return r === undefined ? null : rowFromDb(r);
    },
    listActive(guildId) {
      const rows =
        guildId === undefined ? stmtListActive.all() : stmtListActiveByGuild.all(guildId);
      return rows.map(rowFromDb);
    },
    list(opts) {
      const statuses = opts?.statuses ?? ["active"];
      if (statuses.length === 0) return [];
      const placeholders = statuses.map(() => "?").join(",");
      const params: string[] = [...statuses];
      let sql = `SELECT * FROM projects WHERE status IN (${placeholders})`;
      if (opts?.guildId !== undefined) {
        sql += " AND guild_id = ?";
        params.push(opts.guildId);
      }
      sql += " ORDER BY created_at";
      const rows = db
        .prepare<string[], ProjectRowDb>(sql)
        .all(...params);
      return rows.map(rowFromDb);
    },
    updateRepoPath(id, newPath) {
      const r = stmtUpdateRepoPath.run(newPath, new Date().toISOString(), id);
      if (r.changes === 0) {
        throw new ProjectNotFoundError(`project ${id} not found`);
      }
    },
    markUnbound(id) {
      const r = stmtMarkUnbound.run(new Date().toISOString(), id);
      if (r.changes === 0) {
        throw new ProjectNotFoundError(`project ${id} not found`);
      }
    },
    markDeleted(id) {
      const r = stmtMarkDeleted.run(new Date().toISOString(), id);
      if (r.changes === 0) {
        throw new ProjectNotFoundError(`project ${id} not found`);
      }
    },
    reactivate(id, patch) {
      const now = new Date().toISOString();
      const r = stmtReactivate.run(
        patch.name,
        patch.type,
        patch.repoPath,
        patch.originUrl,
        patch.canonicalRemote,
        patch.mainBranch,
        patch.runtimeMode,
        now,
        id,
      );
      if (r.changes === 0) {
        throw new ProjectNotFoundError(`project ${id} not found`);
      }
    },
    updateChannelAndType(id, patch) {
      const existing = stmtGetById.get(id);
      if (existing === undefined) {
        throw new ProjectNotFoundError(`project ${id} not found`);
      }
      const name = patch.name ?? existing.name;
      const now = new Date().toISOString();
      stmtUpdateChannel.run(
        patch.guildId,
        patch.channelId,
        patch.type,
        name,
        now,
        id,
      );
    },
  };
}
