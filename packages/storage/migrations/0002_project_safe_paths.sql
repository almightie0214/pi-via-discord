-- M12-P9 safe-path zones: per-project allowlist of filesystem paths that
-- pi tools (fs.edit / fs.write / fs.read) can touch without per-call
-- approval. Operator opts in via the `/safe-path add <path>` slash command
-- when starting work on a project — turns the bot into a viable dev
-- partner without flooding chat with approval prompts.
--
-- Path is stored as the operator wrote it. Resolution semantics:
--   - Absolute path → matched literally against the request's resolved path
--   - Relative path → resolved against the workspace's worktreePath at match time
-- Both worktree-relative ("src/") and absolute ("C:/Users/Yekaterina/repo/src/")
-- forms are supported. Scope is per-project, so all worktrees / threads of
-- the same project inherit the same allowlist.

CREATE TABLE project_safe_paths (
  id           TEXT    PRIMARY KEY,
  project_id   TEXT    NOT NULL,
  path         TEXT    NOT NULL,
  added_by     TEXT    NOT NULL,
  added_at     TEXT    NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  UNIQUE (project_id, path)
);

CREATE INDEX idx_project_safe_paths_project ON project_safe_paths(project_id);
