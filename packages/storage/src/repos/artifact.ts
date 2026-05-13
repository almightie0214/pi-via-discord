import { ulid } from "ulid";
import type { Database } from "../db.js";

interface ArtifactRowDb {
  id: string;
  workspace_id: string;
  job_id: string | null;
  type: string;
  path: string;
  title: string | null;
  created_at: string;
}

export interface ArtifactRow {
  id: string;
  workspaceId: string;
  jobId: string | null;
  type: string;
  path: string;
  title: string | null;
  createdAt: string;
}

export interface ArtifactInsert {
  id?: string;
  workspaceId: string;
  jobId?: string | null;
  type: string;
  path: string;
  title?: string | null;
}

export interface ArtifactRepo {
  insert(input: ArtifactInsert): ArtifactRow;
  listByWorkspace(workspaceId: string): ArtifactRow[];
  listByJob(jobId: string): ArtifactRow[];
  getById(id: string): ArtifactRow | null;
}

function rowFromDb(r: ArtifactRowDb): ArtifactRow {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    jobId: r.job_id,
    type: r.type,
    path: r.path,
    title: r.title,
    createdAt: r.created_at,
  };
}

export function createArtifactRepo(db: Database): ArtifactRepo {
  const stmtInsert = db.prepare<
    [string, string, string | null, string, string, string | null, string]
  >(
    "INSERT INTO artifacts (id, workspace_id, job_id, type, path, title, created_at) VALUES (?,?,?,?,?,?,?)",
  );
  const stmtGetById = db.prepare<[string], ArtifactRowDb>("SELECT * FROM artifacts WHERE id = ?");
  const stmtListByWorkspace = db.prepare<[string], ArtifactRowDb>(
    "SELECT * FROM artifacts WHERE workspace_id = ? ORDER BY id",
  );
  const stmtListByJob = db.prepare<[string], ArtifactRowDb>(
    "SELECT * FROM artifacts WHERE job_id = ? ORDER BY id",
  );

  return {
    insert(input) {
      const id = input.id ?? ulid();
      const now = new Date().toISOString();
      stmtInsert.run(
        id,
        input.workspaceId,
        input.jobId ?? null,
        input.type,
        input.path,
        input.title ?? null,
        now,
      );
      const row = stmtGetById.get(id);
      if (row === undefined) {
        throw new Error(`artifact insert: row not found after insert for ${id}`);
      }
      return rowFromDb(row);
    },
    listByWorkspace(workspaceId) {
      return stmtListByWorkspace.all(workspaceId).map(rowFromDb);
    },
    listByJob(jobId) {
      return stmtListByJob.all(jobId).map(rowFromDb);
    },
    getById(id) {
      const r = stmtGetById.get(id);
      return r === undefined ? null : rowFromDb(r);
    },
  };
}
