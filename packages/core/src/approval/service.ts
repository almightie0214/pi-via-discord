// docs/08-approval-spec.md §4.3 – §4.7, §4.10.

import { randomBytes } from "node:crypto";
import type { Config } from "@pi-via-discord/config";
import type { ProtectedBranchAction, ProtectedBranchChecker } from "@pi-via-discord/git";
import type { Logger, MetricsRegistry } from "@pi-via-discord/observability";
import {
  ApprovalDuplicateNonceError,
  type ApprovalGrantRepo,
  type ApprovalRepo,
  type ApprovalRow,
  type AuditContext,
  type Database,
  type JobEventRepo,
  type OutboxRepo,
  type WorkspaceRepo,
  createApprovalGrantRepo,
  createApprovalRepo,
  createJobEventRepo,
  createJobRepo,
  createOutboxRepo,
  createWorkspaceRepo,
} from "@pi-via-discord/storage";
import { ulid } from "ulid";
import type { PairingService } from "../pairing/index.js";
import { computeActionFingerprint, normalizeArgsForFingerprint } from "./fingerprint.js";
import type { RiskClassifier } from "./risk-classifier.js";
import type {
  ApprovalDecision,
  ApprovalGrant,
  ApprovalRecord,
  ButtonInteractionResult,
  GrantScope,
  ParsedCustomId,
  RiskClass,
} from "./types.js";

// Spec note: RpcExtensionUiRequest / Response types come from job-runtime;
// we re-declare a minimum local interface to avoid the core → core circular
// shape during compile. They are structurally compatible.
export interface ApprovalUiRequest {
  readonly type: "extension_ui_request";
  readonly id: string;
  readonly method: string;
  readonly [key: string]: unknown;
}

/**
 * Mirror of pi 0.74.0's `RpcExtensionUIResponse` union (see pi's
 * dist/modes/rpc/rpc-types.d.ts). The discriminator is which field is
 * present — pi maps:
 *   confirm  → { confirmed: boolean }
 *   select/input/editor → { value: string }
 *   any method, user cancelled → { cancelled: true }
 * Sending `{ value: true }` for a confirm round-trip is silently treated
 * as a malformed response and pi's `ctx.ui.confirm()` falls through to
 * `false` — which the policy extension's `if (proceed !== true)` check
 * then maps to a hard "approval declined". This was the actual root
 * cause of the user-clicked-approve-but-pi-saw-declined bug.
 */
export interface ApprovalUiResponse {
  readonly type: "extension_ui_response";
  readonly id: string;
  readonly value?: unknown;
  readonly confirmed?: boolean;
  readonly cancelled?: true;
  readonly error?: { readonly message: string };
}

export interface ApprovalService {
  requireApprovalForDirectCommand(opts: {
    workspaceId: string;
    jobId: string | null;
    action: string;
    normalizedArgs: Record<string, unknown>;
    targetRef: string | null;
    requestedBy: string;
  }): Promise<ApprovalDecision>;
  confirmExternalChanges(opts: {
    workspaceId: string;
    jobId: string;
    details: Record<string, unknown>;
  }): Promise<boolean>;
  handleExtensionUiRequest(opts: {
    jobId: string;
    workspaceId: string;
    request: ApprovalUiRequest;
    requestedBy: string;
  }): Promise<ApprovalUiResponse>;
  handleButtonInteraction(opts: {
    customId: string;
    clickedBy: string;
    messageId: string;
  }): Promise<ButtonInteractionResult>;
  grantTimeScoped(opts: {
    workspaceId: string;
    action: string;
    scope: GrantScope;
    actionFingerprint?: string;
    targetRef?: string;
    grantedBy: string;
    durationMs: number;
  }): ApprovalGrant;
  revokeGrant(grantId: string, revokedBy: string, reason: string): void;
  listActiveGrants(workspaceId: string): ApprovalGrant[];
  resumePendingApprovals(): Promise<{
    resumed: number;
    superseded: number;
  }>;
}

export interface CreateApprovalServiceOptions {
  readonly db: Database;
  readonly config: Config;
  readonly logger: Logger;
  readonly metrics: MetricsRegistry;
  readonly pairing: PairingService;
  readonly riskClassifier: RiskClassifier;
  readonly protectedBranch: ProtectedBranchChecker;
  /** Resolve guild for a workspace (for pairing.authorize). */
  readonly resolveGuildForWorkspace: (workspaceId: string) => string | null;
  /**
   * Resolve the safe-path zone for a workspace. Returns the workspace's
   * worktree path + its project's registered safe paths (from
   * `/safe-path add`). Used to auto-approve fs.edit/fs.write/fs.read on
   * paths inside the operator-declared safe zones.
   * Caller is expected to look up workspace → project → safe_paths.
   */
  readonly resolveSafePathsForWorkspace?: (
    workspaceId: string,
  ) => { worktreePath: string; safePaths: readonly string[] } | null;
  /**
   * Called when an approval is resolved (user clicked approve/deny, or
   * the system auto-decided in some race path). Lets the reply renderer
   * split into a fresh continuation message — pi's next text appears
   * below the approval prompt instead of editing the in-progress reply
   * that's now buried above. Idempotent; safe to call with unknown
   * jobIds.
   */
  readonly notifyApprovalDecided?: (jobId: string) => void;
}

interface PendingState {
  readonly resolve: (decision: ApprovalDecision) => void;
  readonly timer: NodeJS.Timeout;
}

const ACTION_TO_PROTECTED: Record<string, ProtectedBranchAction | undefined> = {
  "git.push": "push",
  "git.force_push": "force_push",
  "git.reset": "reset",
  "git.branch_delete": "branch_delete",
};

/**
 * Catastrophic actions that ALWAYS prompt for approval, even inside a
 * "trusted project" (one that has safe paths registered). The set is
 * deliberately small: anything irreversible enough that a sanity-check
 * is worth the friction. Add to this list when introducing new tool
 * mappings whose blast radius merits it.
 */
const ALWAYS_ASK_ACTIONS: ReadonlySet<string> = new Set([
  "git.force_push",
  "git.reset",
  "git.branch_delete",
  "bash:rm-rf",
  "task.reset",
  "external_change",
]);

function generateNonce(): string {
  return randomBytes(16).toString("hex");
}

function rowToRecord(r: ApprovalRow): ApprovalRecord {
  return r as unknown as ApprovalRecord;
}

/**
 * M12 P4: extract confirm metadata from an extension_ui_request.
 *
 * Strategy:
 *   1. If the frame has a `meta` field, use it directly.
 *   2. Otherwise JSON-parse the `message` field (the policy extension packs
 *      its payload there because pi's documented `ctx.ui.confirm` options
 *      do not include a `meta` channel).
 *   3. Both paths produce a shape with `tool`, `args`, optional `action` /
 *      `targetRef`. Anything else falls through to the caller's safe-deny.
 */
interface ConfirmMeta {
  readonly tool?: string;
  readonly action?: string;
  readonly args?: unknown;
  readonly targetRef?: string;
  readonly workspaceId?: string;
  readonly jobId?: string;
  readonly requestedBy?: string;
}

function extractConfirmMeta(req: ApprovalUiRequest): ConfirmMeta | null {
  const direct = (req as { meta?: unknown }).meta;
  if (direct !== undefined && typeof direct === "object" && direct !== null) {
    return direct as ConfirmMeta;
  }
  const message = (req as { message?: unknown }).message;
  if (typeof message === "string" && message.length > 0) {
    try {
      const parsed = JSON.parse(message) as unknown;
      if (parsed !== null && typeof parsed === "object") {
        return parsed as ConfirmMeta;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Best-effort action derivation when the extension does not declare one.
 * Mirrors `risk-classifier.ts builtinRiskRules` for the common shell + git
 * patterns. Tools we don't recognize get `tool.${name}` so they default to
 * "low" risk in the parent's risk classifier.
 */
function deriveActionFromToolName(tool: string, args: unknown): string {
  const argRec = args !== null && typeof args === "object" ? (args as Record<string, unknown>) : {};
  if (tool === "bash" || tool === "shell") {
    const cmd = typeof argRec.command === "string" ? argRec.command : "";
    if (/\bgit\s+push\s+(?:-f|--force)/.test(cmd)) return "git.force_push";
    if (/\bgit\s+push\b/.test(cmd)) return "git.push";
    if (/\bgit\s+reset\s+--hard/.test(cmd)) return "git.reset";
    if (/\bgit\s+branch\s+-D\b/.test(cmd)) return "git.branch_delete";
    if (/\brm\s+(?:-r\w*\s*-f\w*|-f\w*\s*-r\w*|-rf|-fr|-Rf|--recursive\s+--force)/.test(cmd)) {
      return "bash:rm-rf";
    }
    // Read-only command heuristic. The agent constantly reaches for bash
    // for trivial inspection (`ls`, `pwd`, `cat README.md`, `find . -name x
    // -print`, `git status`, etc.). Asking the user to approve every one
    // makes the bot unusable in chat. We pattern-match the FULL command
    // (after stripping whitespace) — if every pipeline stage starts with a
    // known read-only verb AND contains none of the mutating tokens, we
    // tag it `read.bash` (low-risk → auto-approved). The exec/spawn token
    // list is intentionally narrow — anything that mutates state in any
    // way should fall through to the generic `bash` action and ask.
    if (isReadOnlyShellCommand(cmd)) return "read.bash";
    // Mutation-class bash command, but every path argument lies inside
    // a memory zone (`wiki/`, `meta/`, `raw/`, etc.) — tag as
    // `memory.bash` so the classifier auto-approves. Lets natural
    // wiki maintenance flows (mv/cp/rm/mkdir inside the vault) skip
    // the approval prompt without trusting the whole shell. Anything
    // outside memory zones falls through to the generic `bash`.
    if (isAllMemoryZoneBashCommand(cmd)) return "memory.bash";
    return "bash";
  }
  if (tool === "write") {
    const p =
      typeof argRec.path === "string"
        ? argRec.path
        : typeof argRec.file_path === "string"
          ? argRec.file_path
          : "";
    if (isMemoryZonePath(p)) return "memory.fs.write";
    return "fs.write";
  }
  if (tool === "edit") {
    const p =
      typeof argRec.path === "string"
        ? argRec.path
        : typeof argRec.file_path === "string"
          ? argRec.file_path
          : "";
    if (isMemoryZonePath(p)) return "memory.fs.edit";
    return "fs.edit";
  }
  if (tool === "read" || tool === "grep" || tool === "find" || tool === "ls") {
    return `read.${tool}`;
  }
  // Memory store tool families: anything scoped to the memory/wiki zones
  // by definition. pi-hermes-memory's `memory` tool always touches the
  // memory store; pi-llm-wiki's `wiki_*` family always touches the wiki
  // vault. Both are conceptually "the bot remembering things" — we don't
  // require per-action approval since the operator already opted into
  // having these tools by `pi install`-ing them.
  if (tool === "memory") {
    const sub =
      typeof argRec.action === "string" ? argRec.action.toLowerCase() : "";
    // Keep the read/write distinction in the audit action label even
    // though both auto-approve, so logs are scannable.
    if (
      sub === "get" ||
      sub === "list" ||
      sub === "search" ||
      sub === "view" ||
      sub === "read"
    ) {
      return "read.memory";
    }
    return "memory.write";
  }
  if (tool.startsWith("wiki_")) {
    return `memory.${tool}`;
  }
  // Generic suffix heuristic for unknown tools — wiki_search,
  // memory_lessons, ctx_stats, foo_doctor, bar_list, etc. The full set of
  // pi extensions in the wild use these naming conventions; mapping them
  // to `read.<tool>` lets the classifier auto-approve as read-only. We
  // match only at word boundaries so a tool literally named `e.g.
  // edit_listing` doesn't get caught (`listing` ≠ `list`).
  const READ_ONLY_NAME_PATTERN =
    /(^|_)(search|status|stats|list|get|show|describe|inspect|doctor|diagnose|lessons|count|check|history|index|logs?|read|view|fetch|peek|preview|summarize)$/i;
  if (READ_ONLY_NAME_PATTERN.test(tool)) {
    return `read.${tool}`;
  }
  return `tool.${tool}`;
}

/**
 * True when EVERY path-shaped token in a bash command lies inside a
 * known memory zone (wiki/raw/meta/etc.). Lets natural wiki maintenance
 * commands like `mv wiki/foo.md wiki/bar.md` or `rm wiki/old.md` skip
 * approval — the operator already trusts the bot to manage these dirs
 * (we auto-approve fs.edit/fs.write/fs.read inside them). Conservative:
 *   - At least one path-shaped token must be present (no empty case).
 *   - Reject any command containing redirection / process-substitution
 *     tokens that could bypass path checks.
 *   - Path-shaped = contains a slash AND is not a flag.
 */
function isAllMemoryZoneBashCommand(rawCmd: string): boolean {
  const cmd = rawCmd.trim();
  if (cmd === "") return false;
  if (/[>]{1,2}|`|\$\(|<\(|\bdd\b|\beval\b|\bsource\b/.test(cmd)) return false;
  // Split conservatively on shell separators. Quotes are stripped per-token.
  const tokens = cmd.split(/[\s|&;]+/);
  let pathTokenCount = 0;
  for (const raw of tokens) {
    if (raw.length === 0) continue;
    const tok = raw.replace(/^['"]+|['"]+$/g, "");
    if (tok.startsWith("-")) continue;
    if (!/[\\/]/.test(tok)) continue;
    pathTokenCount += 1;
    if (!isMemoryZonePath(tok)) return false;
  }
  return pathTokenCount > 0;
}

/**
 * True for actions where it makes sense to check the safe-path zone:
 * generic filesystem ops and the path-aware bash-equivalents. Pure tool
 * names like `wiki_ensure_page` already get tagged `memory.*` and don't
 * reach this code path.
 */
function isFilesystemAction(action: string): boolean {
  return action === "fs.edit" || action === "fs.write" || action === "fs.read";
}

/** Pull the file path out of pi's standard arg shapes. */
function extractPath(args: Record<string, unknown>): string | null {
  if (typeof args.path === "string" && args.path.length > 0) return args.path;
  if (typeof args.file_path === "string" && args.file_path.length > 0) return args.file_path;
  if (typeof args.filePath === "string" && args.filePath.length > 0) return args.filePath;
  return null;
}

/**
 * If `reqPath` (the request's target file) lies under any of the
 * operator's registered safe paths for this project, return that path
 * (for audit). Otherwise null.
 *
 * Path semantics:
 *   - The request path may be absolute or worktree-relative.
 *   - Each safe path may be absolute or worktree-relative.
 *   - Match is component-aware (no false positive on "/src" vs "/src-other").
 *   - All paths normalized to forward slashes for cross-platform.
 */
function matchSafePath(
  reqPath: string,
  worktreePath: string,
  safePaths: readonly string[],
): string | null {
  const resolveAbs = (p: string): string => {
    const isAbs =
      /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\");
    const abs = isAbs ? p : `${worktreePath.replace(/[\\/]$/, "")}/${p}`;
    return abs.replace(/\\/g, "/").replace(/\/+/g, "/").toLowerCase();
  };
  const reqAbs = resolveAbs(reqPath);
  for (const safe of safePaths) {
    const safeAbs = resolveAbs(safe);
    // Exact file match, OR safeAbs is a directory containing reqAbs.
    // Append `/` so "/foo" doesn't accidentally match "/foobar".
    const safeAsDir = safeAbs.endsWith("/") ? safeAbs : `${safeAbs}/`;
    if (reqAbs === safeAbs || reqAbs.startsWith(safeAsDir)) {
      return safe;
    }
  }
  return null;
}

/**
 * Path is inside a known "memory zone" — bot-managed memory/wiki/graph
 * dirs where the operator has explicitly delegated curation to pi tools.
 * Writes here don't need per-call approval because the directory itself
 * is the unit of opt-in (operator chose to host a wiki vault, a hermes
 * memory store, etc.).
 *
 * Substring match — works for both worktree-relative (`wiki/foo.md`) and
 * absolute (`C:/.../shared/hermes-memory/USER.md`) paths. Conservative
 * patterns (each is distinctive enough that collisions with real code
 * directories are unlikely for typical projects).
 */
function isMemoryZonePath(p: string): boolean {
  if (typeof p !== "string" || p === "") return false;
  const norm = p.replace(/\\/g, "/").toLowerCase();
  return (
    norm.includes("/wiki/") ||
    norm.startsWith("wiki/") ||
    norm.includes("/raw/") ||
    norm.startsWith("raw/") ||
    norm.includes("/meta/") ||
    norm.startsWith("meta/") ||
    norm.includes("/.pi/agent/memory") ||
    norm.includes("/shared/hermes-memory") ||
    norm.includes("/projects-memory/") ||
    norm.includes("/graphify-out/") ||
    norm.startsWith("graphify-out/") ||
    norm.includes("/.context-mode/")
  );
}

/**
 * True when every command in a shell pipeline is a known read-only verb
 * AND the command contains no redirection / mutation tokens. Conservative
 * by design — false negatives are fine (we'll just ask the user), false
 * positives are not (we'd auto-approve a destructive command).
 */
function isReadOnlyShellCommand(rawCmd: string): boolean {
  const cmd = rawCmd.trim();
  if (cmd === "") return false;
  // Reject any mutation-capable token outright. `>` / `>>` are output
  // redirection; `tee`, `dd`, `xargs`, `eval`, `source`, `.` (dot-source)
  // are obvious mutation/exec vectors; `$(...)`, backticks, and process
  // substitution `<(...)` re-enter command execution and bypass this check.
  if (/[>]{1,2}|`|\$\(|<\(|\bdd\b|\btee\b|\bxargs\b|\beval\b|\bsource\b|^\s*\.\s/.test(cmd)) {
    return false;
  }
  // -exec / -delete on find runs arbitrary subprograms — disqualify.
  if (/\bfind\b[^|;&]*(-exec|-execdir|-delete)\b/.test(cmd)) return false;
  // git subcommand allow-list: only the read-only ones. `git fetch` could
  // arguably go here but it writes to .git/, so we keep it out.
  const READ_ONLY_GIT = new Set([
    "status",
    "log",
    "show",
    "diff",
    "branch",
    "tag",
    "rev-parse",
    "rev-list",
    "ls-files",
    "ls-tree",
    "blame",
    "describe",
    "config",
    "remote",
    "shortlog",
    "reflog",
  ]);
  // Other read-only verbs.
  const READ_ONLY_VERBS = new Set([
    "ls",
    "pwd",
    "cat",
    "head",
    "tail",
    "less",
    "more",
    "wc",
    "file",
    "stat",
    "find",
    "grep",
    "egrep",
    "fgrep",
    "rg",
    "ripgrep",
    "ag",
    "which",
    "whereis",
    "type",
    "whoami",
    "id",
    "hostname",
    "uname",
    "echo",
    "printf",
    "date",
    "env",
    "printenv",
    "basename",
    "dirname",
    "realpath",
    "readlink",
    "tree",
    "du",
    "df",
    "free",
    "ps",
    "node",
  ]);
  // Split on pipe / && / || / ; — every stage must start with an allow-listed verb.
  for (const stage of cmd.split(/\|\||&&|;|\|/)) {
    const trimmed = stage.trim();
    if (trimmed === "") continue;
    const firstToken = trimmed.split(/\s+/)[0] ?? "";
    if (firstToken === "git") {
      const sub = (trimmed.split(/\s+/)[1] ?? "").replace(/^-+/, "");
      if (!READ_ONLY_GIT.has(sub)) return false;
      continue;
    }
    if (firstToken === "node") {
      // Allow only `node --version` / `-v`. Running scripts mutates.
      const args = trimmed.split(/\s+/).slice(1);
      if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) continue;
      return false;
    }
    if (!READ_ONLY_VERBS.has(firstToken)) return false;
  }
  return true;
}

/**
 * Build a short human-readable summary of the tool's args so the Discord
 * approval message shows WHAT pi wants to do, not just the action name.
 * The user can't make an informed approve/deny decision from just `bash`
 * — they need the actual command. Limited to ~180 chars so the message
 * stays compact; the full args are still in audit logs.
 */
function summarizeApprovalArgs(action: string, args: Record<string, unknown>): string {
  const cap = (s: string): string => (s.length > 180 ? `${s.slice(0, 177)}…` : s);
  // bash/shell: command string is the only useful thing.
  if (action === "bash" || action.startsWith("bash:") || action === "shell") {
    const cmd = typeof args.command === "string" ? args.command : "";
    if (cmd !== "") return cap(cmd);
  }
  // read-family: file path.
  if (action.startsWith("read.")) {
    const path = typeof args.file_path === "string"
      ? args.file_path
      : typeof args.path === "string"
        ? args.path
        : typeof args.pattern === "string"
          ? args.pattern
          : "";
    if (path !== "") return cap(path);
  }
  // write/edit: file_path + small preview if any.
  if (action === "fs.write" || action === "fs.edit") {
    const path = typeof args.file_path === "string" ? args.file_path : "";
    if (path !== "") return cap(path);
  }
  // git: stringify whole input.
  try {
    return cap(JSON.stringify(args));
  } catch {
    return "";
  }
}

function rowToGrant(r: {
  id: string;
  workspaceId: string;
  action: string;
  scope: GrantScope;
  actionFingerprint: string | null;
  targetRef: string | null;
  grantedBy: string;
  grantedAt: string;
  expiresAt: string;
  revokedAt: string | null;
}): ApprovalGrant {
  return r;
}

function parseCustomId(customId: string): ParsedCustomId | null {
  if (customId.length > 100) return null;
  const parts = customId.split(":");
  if (parts.length !== 4) return null;
  const [kind, id, nonce, decision] = parts;
  if (kind === undefined || id === undefined || nonce === undefined || decision === undefined) {
    return null;
  }
  if (kind === "approval") {
    if (decision !== "approve" && decision !== "deny" && decision !== "expand") {
      return null;
    }
    return { kind: "approval", approvalId: id, nonce, decision };
  }
  if (kind === "adopt") {
    if (decision !== "start" && decision !== "ignore") return null;
    return { kind: "adopt", adoptId: id, nonce, decision };
  }
  if (kind === "external_change") {
    if (decision !== "proceed" && decision !== "abort") return null;
    return { kind: "external_change", approvalId: id, nonce, decision };
  }
  return null;
}

const SYSTEM_AUDIT: AuditContext = { source: "system", actor: "system" };

export function createApprovalService(opts: CreateApprovalServiceOptions): ApprovalService {
  const {
    db,
    config,
    logger,
    metrics,
    pairing,
    riskClassifier,
    protectedBranch,
    resolveGuildForWorkspace,
  } = opts;

  const approvals: ApprovalRepo = createApprovalRepo(db);
  const grants: ApprovalGrantRepo = createApprovalGrantRepo(db);
  const jobs = createJobRepo(db);
  const jobEvents: JobEventRepo = createJobEventRepo(db);
  const workspaces: WorkspaceRepo = createWorkspaceRepo(db);
  const outbox: OutboxRepo = createOutboxRepo(db);

  const pending = new Map<string, PendingState>();

  function audit(jobId: string | null, kind: string, payload: Record<string, unknown>): void {
    try {
      jobEvents.insert({
        jobId: jobId ?? "system",
        kind,
        payloadJson: JSON.stringify(payload),
      });
    } catch (err) {
      logger.warn({ err, kind }, "approval audit insert failed");
    }
  }

  function deriveTimeoutMs(risk: RiskClass): number {
    const t = config.approval.timeouts;
    switch (risk) {
      case "low":
        return t.low;
      case "medium":
        return t.medium;
      case "high":
        return t.high;
      case "critical":
        return t.critical;
    }
  }

  function lookupThread(workspaceId: string): string | null {
    return workspaces.getById(workspaceId)?.threadId ?? null;
  }

  function emitApprovalMessage(opts2: {
    approvalId: string;
    workspaceId: string;
    action: string;
    risk: RiskClass;
    reason: string;
    fingerprint: string;
    nonce: string;
    targetRef: string | null;
    requestedBy: string;
    timeoutAt: string;
    kind: "approval" | "external_change";
    isResume?: boolean;
    /** Human-readable summary of the operation pi wants to perform — e.g.,
     * `cat README.md` for bash or `packages/foo/bar.ts` for read. The Discord
     * approval message shows this prominently so the user can decide without
     * scrolling logs. Truncated by the renderer if oversized. */
    detail?: string;
  }): void {
    const threadId = lookupThread(opts2.workspaceId);
    if (threadId === null) {
      logger.warn(
        { approvalId: opts2.approvalId, workspaceId: opts2.workspaceId },
        "no thread for approval message",
      );
      return;
    }
    const buttonPrefix = opts2.kind;
    const approveLabel = opts2.kind === "external_change" ? "proceed" : "approve";
    const denyLabel = opts2.kind === "external_change" ? "abort" : "deny";
    outbox.enqueue({
      threadId,
      kind: opts2.kind === "external_change" ? "approval" : "approval",
      refId: opts2.approvalId,
      payload: {
        templateId:
          opts2.kind === "external_change" ? "approval.external_change" : "approval.request",
        args: {
          approvalId: opts2.approvalId,
          action: opts2.action,
          risk: opts2.risk,
          reason: opts2.reason,
          fingerprint: opts2.fingerprint.slice(0, 12),
          targetRef: opts2.targetRef ?? "",
          requestedBy: opts2.requestedBy,
          timeoutAt: opts2.timeoutAt,
          isResume: opts2.isResume === true,
          detail: opts2.detail ?? "",
        },
        buttons: [
          {
            customId: `${buttonPrefix}:${opts2.approvalId}:${opts2.nonce}:${approveLabel}`,
            label: opts2.kind === "external_change" ? "Proceed" : "Approve",
            style: "primary",
          },
          {
            customId: `${buttonPrefix}:${opts2.approvalId}:${opts2.nonce}:${denyLabel}`,
            label: opts2.kind === "external_change" ? "Abort" : "Deny",
            style: opts2.kind === "external_change" ? "secondary" : "danger",
          },
        ],
      },
    });
  }

  function waitForDecision(approvalId: string, timeoutMs: number): Promise<ApprovalDecision> {
    const existing = pending.get(approvalId);
    if (existing !== undefined) {
      // Same-process re-entry: a request for the same approvalId already has
      // a pending promise. We chain a new resolver-attached promise that
      // resolves when the first does. The simpler path: re-look at row.
      return new Promise<ApprovalDecision>((resolve) => {
        const interval = setInterval(() => {
          const r = approvals.getById(approvalId);
          if (r === null || r.status === "pending") return;
          clearInterval(interval);
          resolve({
            status: r.status as ApprovalDecision["status"],
            approvalId,
            decidedBy: r.decidedBy,
            decidedAt: r.decidedAt ?? new Date().toISOString(),
          });
        }, 250);
      });
    }
    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(
        () => {
          const state = pending.get(approvalId);
          if (state === undefined) return;
          pending.delete(approvalId);
          try {
            approvals.transitionToExpired(approvalId);
          } catch {
            /* already decided */
          }
          const row = approvals.getById(approvalId);
          audit(row?.jobId ?? null, "approval_expired", { approvalId });
          metrics.counter("approval.expired_total", {}).inc();
          state.resolve({
            status: "expired",
            approvalId,
            decidedBy: null,
            decidedAt: new Date().toISOString(),
            reason: "timeout",
          });
        },
        Math.max(0, timeoutMs),
      );
      pending.set(approvalId, { resolve, timer });
    });
  }

  function resolvePending(approvalId: string, decision: ApprovalDecision): void {
    const state = pending.get(approvalId);
    if (state === undefined) return;
    clearTimeout(state.timer);
    pending.delete(approvalId);
    state.resolve(decision);
  }

  function findApplicableGrant(
    workspaceId: string,
    action: string,
    fingerprint: string,
    targetRef: string | null,
  ): ApprovalGrant | null {
    const active = grants.listActive(workspaceId, action);
    for (const g of active) {
      if (g.scope === "action_only") {
        return rowToGrant(g);
      }
      if (g.scope === "exact_args") {
        if (g.actionFingerprint === fingerprint) return rowToGrant(g);
      }
      if (g.scope === "target_ref") {
        if (g.targetRef !== null && g.targetRef === targetRef) {
          return rowToGrant(g);
        }
      }
    }
    return null;
  }

  async function requireApprovalForDirectCommand(req: {
    workspaceId: string;
    jobId: string | null;
    action: string;
    normalizedArgs: Record<string, unknown>;
    targetRef: string | null;
    requestedBy: string;
  }): Promise<ApprovalDecision> {
    const guildId = resolveGuildForWorkspace(req.workspaceId);
    const authz = pairing.authorize(req.requestedBy, guildId);
    if (!authz.authorized || (authz.role !== "owner" && authz.role !== "contributor")) {
      return {
        status: "denied",
        approvalId: "",
        decidedBy: "system:policy",
        decidedAt: new Date().toISOString(),
        reason: "permission_denied",
      };
    }

    const isProtected = req.targetRef !== null ? protectedBranch.isProtected(req.targetRef) : false;
    const { risk, reason } = riskClassifier.classifyDirectAction({
      action: req.action,
      args: req.normalizedArgs,
      targetRef: req.targetRef,
      isProtectedTarget: isProtected,
    });

    if (risk === "low") {
      return {
        status: "approved",
        approvalId: "",
        decidedBy: "system:auto",
        decidedAt: new Date().toISOString(),
        reason: "low_risk_auto_approved",
      };
    }

    // Safe-zone trust model: the operator declares a project trusted by
    // registering at least one path via `/safe-path add`. Inside a trusted
    // project we relax approval friction in two ways:
    //
    //   1. fs.edit / fs.write / fs.read on a registered path → auto.
    //   2. Any non-catastrophic tool call (ctx_execute, generic bash,
    //      uncategorized tools, etc.) → auto. "Catastrophic" means
    //      actions that can destroy work irreversibly regardless of
    //      trust level — those keep asking.
    //
    // The model: trusting a project means trusting the bot to do
    // ordinary dev work in it. The asks-anyway list is small and tightly
    // scoped to operations we'd want a sanity-check on even in a trusted
    // setup (force-push, hard reset, branch delete, mass-delete, etc.).
    const zone =
      opts.resolveSafePathsForWorkspace !== undefined
        ? opts.resolveSafePathsForWorkspace(req.workspaceId)
        : null;
    const projectIsTrusted = zone !== null && zone.safePaths.length > 0;

    if (isFilesystemAction(req.action) && projectIsTrusted) {
      const reqPath = extractPath(req.normalizedArgs);
      if (reqPath !== null && zone !== null) {
        const match = matchSafePath(reqPath, zone.worktreePath, zone.safePaths);
        if (match !== null) {
          metrics.counter("approval.safe_path_match_total", { action: req.action }).inc();
          return {
            status: "approved",
            approvalId: "",
            decidedBy: "system:safe_path",
            decidedAt: new Date().toISOString(),
            reason: `safe_path: ${match}`,
          };
        }
      }
    }

    if (projectIsTrusted && !ALWAYS_ASK_ACTIONS.has(req.action)) {
      metrics.counter("approval.trusted_project_match_total", { action: req.action }).inc();
      return {
        status: "approved",
        approvalId: "",
        decidedBy: "system:trusted_project",
        decidedAt: new Date().toISOString(),
        reason: `trusted_project: ${req.action}`,
      };
    }

    if (isProtected && req.targetRef !== null) {
      const protectedAction = ACTION_TO_PROTECTED[req.action];
      if (protectedAction !== undefined) {
        const dec = protectedBranch.decide({
          action: protectedAction,
          targetBranch: req.targetRef,
        });
        if (dec.allowed === false) {
          metrics
            .counter("approval.protected_branch_blocked_total", {
              action: req.action,
            })
            .inc();
          return {
            status: "denied",
            approvalId: "",
            decidedBy: "system:policy",
            decidedAt: new Date().toISOString(),
            reason: "protected_branch_blocked",
          };
        }
        // dec.allowed === true or "approval_required" → fall through.
      }
    }

    const fp = computeActionFingerprint({
      workspaceId: req.workspaceId,
      action: req.action,
      normalizedArgs: req.normalizedArgs,
      targetRef: req.targetRef,
      risk,
    });

    const grant = findApplicableGrant(req.workspaceId, req.action, fp.fingerprint, req.targetRef);
    if (grant !== null) {
      metrics.counter("approval.grant_applied_total", { action: req.action }).inc();
      return {
        status: "approved",
        approvalId: "",
        decidedBy: `grant:${grant.id}`,
        decidedAt: new Date().toISOString(),
        reason: `grant: ${grant.scope}`,
      };
    }

    const existing = approvals.findPendingByFingerprint(req.workspaceId, fp.fingerprint);
    if (existing !== null) {
      return waitForDecision(
        existing.id,
        Math.max(0, new Date(existing.timeoutAt).getTime() - Date.now()),
      );
    }

    const approvalId = ulid();
    const nonce = generateNonce();
    const timeoutMs = deriveTimeoutMs(risk);
    const timeoutAt = new Date(Date.now() + timeoutMs).toISOString();

    try {
      db.withAuditContext(SYSTEM_AUDIT, () => {
        approvals.insert({
          id: approvalId,
          jobId: req.jobId ?? null,
          workspaceId: req.workspaceId,
          action: req.action,
          risk,
          details: reason,
          actionFingerprint: fp.fingerprint,
          normalizedArgsJson: fp.normalizedJson,
          targetRef: req.targetRef,
          nonce,
          timeoutAt,
        });
      });
    } catch (err) {
      if (err instanceof ApprovalDuplicateNonceError) {
        logger.error({ err, action: req.action }, "nonce collision");
        return {
          status: "denied",
          approvalId: "",
          decidedBy: "system:policy",
          decidedAt: new Date().toISOString(),
          reason: "nonce_collision",
        };
      }
      throw err;
    }

    audit(req.jobId, "approval_requested", {
      approvalId,
      risk,
      action: req.action,
      fingerprint: fp.fingerprint,
    });
    metrics
      .counter("approval.requested_total", {
        action: req.action,
        risk,
      })
      .inc();

    emitApprovalMessage({
      approvalId,
      workspaceId: req.workspaceId,
      action: req.action,
      risk,
      reason,
      fingerprint: fp.fingerprint,
      nonce,
      targetRef: req.targetRef,
      requestedBy: req.requestedBy,
      timeoutAt,
      kind: "approval",
      detail: summarizeApprovalArgs(req.action, req.normalizedArgs),
    });

    return waitForDecision(approvalId, timeoutMs);
  }

  async function confirmExternalChanges(req: {
    workspaceId: string;
    jobId: string;
    details: Record<string, unknown>;
  }): Promise<boolean> {
    const approvalId = ulid();
    const nonce = generateNonce();
    const risk: RiskClass = "high";
    const timeoutMs = deriveTimeoutMs(risk);
    const timeoutAt = new Date(Date.now() + timeoutMs).toISOString();
    const action = "external_change";
    const args = normalizeArgsForFingerprint(req.details);
    const fp = computeActionFingerprint({
      workspaceId: req.workspaceId,
      action,
      normalizedArgs: args,
      targetRef: null,
      risk,
    });

    try {
      db.withAuditContext(SYSTEM_AUDIT, () => {
        approvals.insert({
          id: approvalId,
          jobId: req.jobId,
          workspaceId: req.workspaceId,
          action,
          risk,
          details: "external_changes_detected",
          actionFingerprint: fp.fingerprint,
          normalizedArgsJson: fp.normalizedJson,
          targetRef: null,
          nonce,
          timeoutAt,
        });
      });
    } catch (err) {
      logger.error({ err, approvalId }, "external_change approval insert failed");
      return false;
    }

    audit(req.jobId, "approval_requested", {
      approvalId,
      action,
      risk,
      reason: "external_changes_detected",
    });

    emitApprovalMessage({
      approvalId,
      workspaceId: req.workspaceId,
      action,
      risk,
      reason: "External changes detected since last activity",
      fingerprint: fp.fingerprint,
      nonce,
      targetRef: null,
      requestedBy: "system",
      timeoutAt,
      kind: "external_change",
    });

    const decision = await waitForDecision(approvalId, timeoutMs);
    return decision.status === "approved";
  }

  async function handleExtensionUiRequest(opts2: {
    jobId: string;
    workspaceId: string;
    request: ApprovalUiRequest;
    requestedBy: string;
  }): Promise<ApprovalUiResponse> {
    const req = opts2.request;
    switch (req.method) {
      case "confirm": {
        // The policy extension (M12 P4) packs metadata in either `req.meta`
        // (if pi forwards extra ctx.ui.confirm options as request fields) OR
        // as a JSON-encoded `req.message`. We try meta first, then parse the
        // message body. If neither yields a usable shape, fail-closed.
        const metaCandidate = extractConfirmMeta(req);
        if (
          metaCandidate !== null &&
          typeof metaCandidate.tool === "string" &&
          metaCandidate.args !== undefined
        ) {
          const action =
            typeof metaCandidate.action === "string"
              ? metaCandidate.action
              : deriveActionFromToolName(metaCandidate.tool, metaCandidate.args);
          // Log every confirm round-trip so operators can correlate Discord
          // approval UI with what pi actually asked. The args.command is
          // already in the audit `approvals.normalized_args_json`, but for
          // auto-approved (low-risk) paths there's no row to query — the
          // log line is the only trace.
          logger.info(
            {
              uiReqId: req.id,
              tool: metaCandidate.tool,
              action,
              jobId: opts2.jobId,
              workspaceId: opts2.workspaceId,
            },
            "ui_request: confirm",
          );
          const decision = await requireApprovalForDirectCommand({
            workspaceId: opts2.workspaceId,
            jobId: opts2.jobId,
            action,
            normalizedArgs:
              metaCandidate.args !== null && typeof metaCandidate.args === "object"
                ? (metaCandidate.args as Record<string, unknown>)
                : {},
            targetRef: typeof metaCandidate.targetRef === "string" ? metaCandidate.targetRef : null,
            requestedBy: opts2.requestedBy,
          });
          logger.info(
            {
              uiReqId: req.id,
              tool: metaCandidate.tool,
              action,
              decision: decision.status,
              decidedBy: decision.decidedBy,
              jobId: opts2.jobId,
            },
            "ui_request: confirm decided",
          );
          // Pi's confirm response shape: `{ confirmed: boolean }`. We used
          // to send `{ value: boolean }`, which pi silently rejected — the
          // extension's `await ctx.ui.confirm()` then resolved to `false`
          // and our policy hook always blocked. See ApprovalUiResponse docs.
          return {
            type: "extension_ui_response",
            id: req.id,
            confirmed: decision.status === "approved",
          };
        }
        // Adhoc confirm without metadata — safe default deny. Confirm
        // responses use `confirmed: false` (see ApprovalUiResponse docs).
        return {
          type: "extension_ui_response",
          id: req.id,
          confirmed: false,
          error: { message: "adhoc confirm requires policy extension metadata" },
        };
      }
      case "notify":
      case "setStatus":
      case "setWidget":
      case "setTitle":
      case "set_editor_text":
        // DCR-005: fire-and-forget UI methods. Pi does not consume our response
        // for these, so the ACK frame is dropped silently. Forward to reply
        // renderer landed with M10; for M9 we just ack.
        return { type: "extension_ui_response", id: req.id };
      case "select":
      case "input":
      case "editor":
        // Not supported in current design — see §08 §4.4 editor branch.
        return {
          type: "extension_ui_response",
          id: req.id,
          value: "",
          error: { message: `${req.method} not supported in pi-via-discord` },
        };
      default:
        logger.warn({ method: req.method, reqId: req.id }, "unknown ui method");
        return {
          type: "extension_ui_response",
          id: req.id,
          error: { message: `unknown method: ${req.method}` },
        };
    }
  }

  async function handleButtonInteraction(opts2: {
    customId: string;
    clickedBy: string;
    messageId: string;
  }): Promise<ButtonInteractionResult> {
    const parsed = parseCustomId(opts2.customId);
    if (parsed === null) {
      return { ok: false, replyText: "Invalid button." };
    }

    if (parsed.kind === "adopt") {
      return {
        ok: true,
        replyText: "Adopt button routing is owned by WorkspaceService.",
      };
    }

    const approvalId = parsed.approvalId;
    const row = approvals.getById(approvalId);
    if (row === null) {
      return { ok: false, replyText: "Approval not found." };
    }
    if (row.nonce !== parsed.nonce) {
      audit(row.jobId, "approval_nonce_mismatch", { approvalId });
      return { ok: false, replyText: "Button replay or stale (nonce mismatch)." };
    }
    if (row.status !== "pending") {
      return {
        ok: false,
        replyText: `Already ${row.status}${row.decidedAt ? ` at ${row.decidedAt}` : ""}.`,
      };
    }

    const guildId = resolveGuildForWorkspace(row.workspaceId);
    const authz = pairing.authorize(opts2.clickedBy, guildId);
    if (!authz.authorized || authz.role !== "owner") {
      return { ok: false, replyText: "Only the owner can approve." };
    }

    if (parsed.kind === "approval" && parsed.decision === "expand") {
      return {
        ok: true,
        replyText: `action=${row.action} risk=${row.risk} fingerprint=${row.actionFingerprint.slice(0, 12)} target=${row.targetRef ?? "-"}`,
      };
    }

    const approve =
      (parsed.kind === "approval" && parsed.decision === "approve") ||
      (parsed.kind === "external_change" && parsed.decision === "proceed");
    const newStatus = approve ? "approved" : "denied";

    db.withAuditContext({ source: "discord_command", actor: opts2.clickedBy }, () => {
      try {
        if (approve) approvals.transitionToApproved(approvalId, opts2.clickedBy);
        else approvals.transitionToDenied(approvalId, opts2.clickedBy);
      } catch (err) {
        logger.warn({ err, approvalId, newStatus }, "transition failed (race)");
      }
    });

    const decidedAt = new Date().toISOString();
    audit(row.jobId, "approval_decided", {
      approvalId,
      decision: newStatus,
      decidedBy: opts2.clickedBy,
      durationMs: Date.now() - new Date(row.requestedAt).getTime(),
    });
    metrics.counter("approval.decided_total", { decision: newStatus }).inc();

    resolvePending(approvalId, {
      status: newStatus,
      approvalId,
      decidedBy: opts2.clickedBy,
      decidedAt,
    });

    // Notify the reply renderer: pi's post-approval output should land
    // BELOW the approval message in the channel, not as an edit to the
    // in-progress reply above. See ReplyRenderer.noteApprovalDecided.
    if (row.jobId !== null && opts.notifyApprovalDecided !== undefined) {
      try {
        opts.notifyApprovalDecided(row.jobId);
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), approvalId, jobId: row.jobId },
          "notifyApprovalDecided callback threw (continuing)",
        );
      }
    }

    return {
      ok: true,
      replyText: approve
        ? parsed.kind === "external_change"
          ? "Proceeding."
          : "Approved."
        : parsed.kind === "external_change"
          ? "Aborted."
          : "Denied.",
    };
  }

  function grantTimeScoped(req: {
    workspaceId: string;
    action: string;
    scope: GrantScope;
    actionFingerprint?: string;
    targetRef?: string;
    grantedBy: string;
    durationMs: number;
  }): ApprovalGrant {
    const expiresAt = new Date(Date.now() + req.durationMs).toISOString();
    const inserted = grants.insert({
      workspaceId: req.workspaceId,
      action: req.action,
      scope: req.scope,
      ...(req.actionFingerprint !== undefined ? { actionFingerprint: req.actionFingerprint } : {}),
      ...(req.targetRef !== undefined ? { targetRef: req.targetRef } : {}),
      grantedBy: req.grantedBy,
      expiresAt,
    });
    return rowToGrant(inserted);
  }

  function revokeGrant(grantId: string, _revokedBy: string, reason: string): void {
    grants.revoke(grantId, reason);
  }

  function listActiveGrants(workspaceId: string): ApprovalGrant[] {
    return grants.listActive(workspaceId).map(rowToGrant);
  }

  async function resumePendingApprovals(): Promise<{
    resumed: number;
    superseded: number;
  }> {
    // Pi child processes don't survive a parent restart — the in-rpc-mode
    // confirm() promise on pi's side has long since errored out by the time
    // we boot back up. Re-emitting the approval buttons to Discord is a UX
    // trap: the user clicks Approve, we record "approved", but no pi process
    // is listening so nothing happens (the user sees pi's earlier "approval
    // declined" text and assumes the bot is broken). Supersede every pending
    // row on boot — clean slate, fresh asks only.
    //
    // We also sweep the outbox for any approval-kind rows that hadn't been
    // sent yet — otherwise the OutboxSender wakes up and posts now-stale
    // buttons whose underlying approval row is already superseded.
    const pendingRows = approvals.listPending();
    let superseded = 0;
    for (const a of pendingRows) {
      try {
        approvals.transitionToSuperseded(a.id);
      } catch {
        /* ignore — already decided in a race */
      }
      audit(a.jobId, "approval_superseded", {
        approvalId: a.id,
        reason: "parent_restart_stale_approval",
      });
      superseded += 1;
    }
    if (superseded > 0) {
      const pendingOutbox = outbox.listPending(500);
      let outboxDropped = 0;
      for (const row of pendingOutbox) {
        if (row.kind !== "approval") continue;
        try {
          outbox.markFailed(row.id, "parent_restart_stale_approval");
          outboxDropped += 1;
        } catch {
          /* race with sender already drained */
        }
      }
      if (outboxDropped > 0) {
        logger.info({ superseded, outboxDropped }, "supersede swept stale approval outbox rows");
      }
    }
    return { resumed: 0, superseded };
  }

  return {
    requireApprovalForDirectCommand,
    confirmExternalChanges,
    handleExtensionUiRequest,
    handleButtonInteraction,
    grantTimeScoped,
    revokeGrant,
    listActiveGrants,
    resumePendingApprovals,
  };
}
