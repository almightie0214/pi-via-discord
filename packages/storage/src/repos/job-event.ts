import type { Database } from "../db.js";

interface JobEventRowDb {
  id: number;
  job_id: string;
  ts: string;
  kind: string;
  payload_json: string;
}

export interface JobEventRow {
  id: number;
  jobId: string;
  ts: string;
  kind: string;
  payloadJson: string;
}

export interface JobEventInsert {
  jobId: string;
  kind: string;
  payloadJson: string;
  ts?: string;
}

export interface JobEventRepo {
  insert(input: JobEventInsert): JobEventRow;
  listByJob(jobId: string): JobEventRow[];
  countByJob(jobId: string): number;
}

function rowFromDb(r: JobEventRowDb): JobEventRow {
  return {
    id: r.id,
    jobId: r.job_id,
    ts: r.ts,
    kind: r.kind,
    payloadJson: r.payload_json,
  };
}

export function createJobEventRepo(db: Database): JobEventRepo {
  const stmtInsert = db.prepare<[string, string, string, string]>(
    "INSERT INTO job_events (job_id, ts, kind, payload_json) VALUES (?,?,?,?)",
  );
  const stmtGetById = db.prepare<[number | bigint], JobEventRowDb>(
    "SELECT * FROM job_events WHERE id = ?",
  );
  const stmtListByJob = db.prepare<[string], JobEventRowDb>(
    "SELECT * FROM job_events WHERE job_id = ? ORDER BY id",
  );
  const stmtCountByJob = db.prepare<[string], { c: number }>(
    "SELECT COUNT(*) AS c FROM job_events WHERE job_id = ?",
  );

  return {
    insert(input) {
      const ts = input.ts ?? new Date().toISOString();
      const result = stmtInsert.run(input.jobId, ts, input.kind, input.payloadJson);
      const row = stmtGetById.get(result.lastInsertRowid);
      if (row === undefined) {
        return {
          id: Number(result.lastInsertRowid),
          jobId: input.jobId,
          ts,
          kind: input.kind,
          payloadJson: input.payloadJson,
        };
      }
      return rowFromDb(row);
    },
    listByJob(jobId) {
      return stmtListByJob.all(jobId).map(rowFromDb);
    },
    countByJob(jobId) {
      return stmtCountByJob.get(jobId)?.c ?? 0;
    },
  };
}
