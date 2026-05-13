// M12-P9 safe-path zones — per-project allowlist for path-scoped
// auto-approval of pi's fs.* operations. See migration 0002.

import { ulid } from "ulid";
import type { Database } from "../db.js";

interface SafePathRowDb {
  id: string;
  project_id: string;
  path: string;
  added_by: string;
  added_at: string;
}

export interface SafePathRow {
  readonly id: string;
  readonly projectId: string;
  /** Path as the operator wrote it (may be relative or absolute). */
  readonly path: string;
  readonly addedBy: string;
  readonly addedAt: string;
}

export interface SafePathInsert {
  readonly projectId: string;
  readonly path: string;
  readonly addedBy: string;
}

export interface SafePathRepo {
  /**
   * Insert a new safe path. Returns the inserted row, or the existing
   * row if `(projectId, path)` already exists (idempotent UX so users
   * can re-run `/safe-path add` without an error).
   */
  add(input: SafePathInsert): { row: SafePathRow; created: boolean };
  /** Remove by exact path string match. Returns whether a row was deleted. */
  remove(projectId: string, path: string): boolean;
  listByProject(projectId: string): SafePathRow[];
}

function fromDb(r: SafePathRowDb): SafePathRow {
  return {
    id: r.id,
    projectId: r.project_id,
    path: r.path,
    addedBy: r.added_by,
    addedAt: r.added_at,
  };
}

export function createSafePathRepo(db: Database): SafePathRepo {
  const stmtFindByPath = db.prepare<[string, string], SafePathRowDb>(
    "SELECT * FROM project_safe_paths WHERE project_id = ? AND path = ?",
  );
  const stmtInsert = db.prepare<[string, string, string, string, string], unknown>(
    `INSERT INTO project_safe_paths (id, project_id, path, added_by, added_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const stmtDelete = db.prepare<[string, string], unknown>(
    "DELETE FROM project_safe_paths WHERE project_id = ? AND path = ?",
  );
  const stmtListByProject = db.prepare<[string], SafePathRowDb>(
    "SELECT * FROM project_safe_paths WHERE project_id = ? ORDER BY added_at ASC",
  );

  return {
    add(input) {
      const existing = stmtFindByPath.get(input.projectId, input.path);
      if (existing !== undefined) {
        return { row: fromDb(existing), created: false };
      }
      const id = ulid();
      const addedAt = new Date().toISOString();
      stmtInsert.run(id, input.projectId, input.path, input.addedBy, addedAt);
      return {
        row: {
          id,
          projectId: input.projectId,
          path: input.path,
          addedBy: input.addedBy,
          addedAt,
        },
        created: true,
      };
    },
    remove(projectId, path) {
      const r = stmtDelete.run(projectId, path);
      return r.changes > 0;
    },
    listByProject(projectId) {
      return stmtListByProject.all(projectId).map(fromDb);
    },
  };
}
