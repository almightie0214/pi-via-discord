-- docs/02-storage-spec.md §3.2.
-- schema_migrations row insertion is the migration runner's responsibility, not this file.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE settings_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  source TEXT NOT NULL,
  actor TEXT,
  key TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT
);
CREATE INDEX idx_settings_audit_ts ON settings_audit(ts);
CREATE INDEX idx_settings_audit_key ON settings_audit(key);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'text',
  repo_path TEXT NOT NULL,
  origin_url TEXT,
  canonical_remote TEXT NOT NULL DEFAULT 'origin',
  main_branch TEXT NOT NULL DEFAULT 'main',
  runtime_mode TEXT NOT NULL DEFAULT 'windows-native',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(guild_id, channel_id),
  CHECK (type IN ('text', 'forum')),
  CHECK (status IN ('active', 'unbound', 'deleted')),
  CHECK (runtime_mode IN ('windows-native', 'wsl', 'posix'))
);
CREATE INDEX idx_projects_origin ON projects(origin_url) WHERE origin_url IS NOT NULL;
CREATE INDEX idx_projects_repo_path ON projects(repo_path);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  thread_name TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'creating',
  quarantine_reason TEXT,
  origin TEXT NOT NULL,
  ignored_message_count INTEGER NOT NULL DEFAULT 0,
  pi_session_id TEXT,
  baseline_commit TEXT,
  last_integrity_check_at TEXT,
  last_job_finished_at TEXT,
  external_changes INTEGER NOT NULL DEFAULT 0,
  external_changes_detected_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, thread_id),
  CHECK (status IN ('creating','active','failed_create','closed','quarantined','orphaned','ignored')),
  CHECK (origin IN ('task_start','adopt','re_adopt')),
  CHECK (external_changes IN (0,1)),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE NO ACTION
);
CREATE INDEX idx_workspaces_status ON workspaces(status);
CREATE INDEX idx_workspaces_thread ON workspaces(thread_id);
CREATE INDEX idx_workspaces_external_changes
  ON workspaces(project_id, external_changes)
  WHERE external_changes = 1;

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  discord_message_id TEXT,
  requested_by TEXT NOT NULL,
  command TEXT NOT NULL,
  prompt_summary TEXT,
  status TEXT NOT NULL,
  child_pid INTEGER,
  child_start_time TEXT,
  process_handle_json TEXT,
  cleanup_uncertain INTEGER NOT NULL DEFAULT 0,
  baseline_commit TEXT,
  started_at TEXT,
  finished_at TEXT,
  exit_code INTEGER,
  termination_reason TEXT,
  log_path TEXT NOT NULL,
  CHECK (status IN ('queued','running','waiting_approval','success','failed','cancelled','timed_out')),
  CHECK (cleanup_uncertain IN (0,1)),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE NO ACTION
);
CREATE INDEX idx_jobs_workspace_status ON jobs(workspace_id, status);
CREATE INDEX idx_jobs_running ON jobs(workspace_id) WHERE status IN ('queued','running','waiting_approval');

CREATE TABLE job_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE NO ACTION
);
CREATE INDEX idx_job_events_job_ts ON job_events(job_id, ts);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  workspace_id TEXT NOT NULL,
  action TEXT NOT NULL,
  risk TEXT NOT NULL,
  details TEXT,
  action_fingerprint TEXT NOT NULL,
  normalized_args_json TEXT NOT NULL,
  target_ref TEXT,
  nonce TEXT NOT NULL,
  discord_message_id TEXT,
  status TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  timeout_at TEXT NOT NULL,
  CHECK (status IN ('pending','approved','denied','expired','superseded')),
  CHECK (risk IN ('low','medium','high','critical')),
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE NO ACTION,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE NO ACTION
);
CREATE INDEX idx_approvals_pending ON approvals(status) WHERE status = 'pending';
CREATE UNIQUE INDEX idx_approvals_nonce ON approvals(nonce);
CREATE INDEX idx_approvals_fingerprint ON approvals(workspace_id, action_fingerprint);

CREATE TABLE approval_grants (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  action TEXT NOT NULL,
  scope TEXT NOT NULL,
  action_fingerprint TEXT,
  target_ref TEXT,
  granted_by TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_reason TEXT,
  CHECK (scope IN ('action_only','exact_args','target_ref')),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE NO ACTION
);
CREATE INDEX idx_approval_grants_active
  ON approval_grants(workspace_id, action)
  WHERE revoked_at IS NULL;
CREATE INDEX idx_approval_grants_fingerprint
  ON approval_grants(workspace_id, action_fingerprint)
  WHERE revoked_at IS NULL AND action_fingerprint IS NOT NULL;

CREATE TABLE inbox (
  discord_message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  workspace_id TEXT,
  author_id TEXT NOT NULL,
  content TEXT NOT NULL,
  lane TEXT NOT NULL,
  received_at TEXT NOT NULL,
  acked_at TEXT,
  batch_id TEXT,
  CHECK (lane IN ('control','read','mutate','ambiguous','ignored')),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE SET NULL
);
CREATE INDEX idx_inbox_unacked ON inbox(thread_id) WHERE acked_at IS NULL;
CREATE INDEX idx_inbox_thread_msg ON inbox(thread_id, discord_message_id);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref_id TEXT,
  discord_message_id TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  CHECK (kind IN ('approval','continuation','final','adopt_confirm','reminder','system_notice')),
  CHECK (status IN ('pending','sent','failed','cancelled'))
);
CREATE INDEX idx_outbox_pending ON outbox(status, created_at) WHERE status = 'pending';
CREATE INDEX idx_outbox_discord_message ON outbox(thread_id, discord_message_id)
  WHERE discord_message_id IS NOT NULL;

CREATE TABLE message_cursors (
  thread_id TEXT PRIMARY KEY,
  last_seen_snowflake TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  source TEXT NOT NULL,
  CHECK (source IN ('gateway','catchup','manual'))
);
CREATE INDEX idx_message_cursors_last_seen ON message_cursors(last_seen_at);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  job_id TEXT,
  type TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE NO ACTION,
  FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE SET NULL
);
CREATE INDEX idx_artifacts_workspace ON artifacts(workspace_id);
