// M12 P3 — OutboxSender worker (DV-004 close).
//
// docs/10-discord-spec.md §4.3 and `09-reply-render-spec.md` §3.6.
//
// Polling loop that drains pending outbox rows produced by the M10 reply
// renderer and the M9 approval flow, calls the Discord REST API via the
// `OutboxSenderPort`, and feeds the outcome back into `OutboxService` via
// `markSent` / `markFailed`. The reply renderer (M10) attaches a one-shot
// `sentCallback` per row so `markSent` propagates the `discord_message_id`
// back into the in-memory `ReplyState.primaryMessageId` for follow-up
// edits.
//
// Concurrency: serial. Pi-discord workspaces are independent but a single
// thread's row ordering matters (continuation rows must land after the
// primary edit). M12 P7 may add per-thread concurrency once the sandbox
// confirms the safety of out-of-order edits.

import type { Config } from "@pi-via-discord/config";
import type { OutboxRow, OutboxService } from "@pi-via-discord/core";
import type { Logger, MetricsRegistry } from "@pi-via-discord/observability";
import type { OutboxButton, OutboxFile, OutboxSenderPort } from "./discord-client.js";

export interface OutboxSenderOptions {
  readonly outbox: OutboxService;
  readonly sender: OutboxSenderPort;
  readonly config: Config;
  readonly logger: Logger;
  readonly metrics: MetricsRegistry;
}

export interface OutboxSender {
  /** Start the poll loop. Idempotent (a second call is a no-op). */
  start(): void;
  /** Stop the loop; resolves once the current batch finishes. */
  stop(): Promise<void>;
  /** Drive a single drain pass synchronously — used by tests and recovery. */
  drainOnce(): Promise<{ processed: number; succeeded: number; failed: number }>;
}

interface ParsedPayload {
  readonly refKind: string | null;
  readonly targetMessageId: string | null;
  readonly text: string;
  readonly allowedMentions:
    | {
        parse?: readonly ("users" | "roles" | "everyone")[];
        users?: readonly string[];
        roles?: readonly string[];
        repliedUser?: boolean;
      }
    | undefined;
  readonly buttons: readonly OutboxButton[] | undefined;
  readonly files: readonly OutboxFile[] | undefined;
}

/**
 * Render a workspace / recovery / control templateId payload to user text.
 *
 * Spec §09 doesn't pin a template registry text-for-text — this is the
 * minimum-viable rendering that covers the templates the codebase enqueues.
 * Unknown templateIds fall through to a stringified args dump so nothing
 * is silently lost.
 */
function renderTemplate(templateId: string, args: Record<string, unknown>): string {
  const a = (k: string): string => String(args[k] ?? "");
  switch (templateId) {
    case "task.welcome":
      return [
        "🚀 **Task started**",
        `Branch: \`${a("branch")}\``,
        `Base: \`${a("base")}\``,
        `Worktree: \`${a("worktree")}\``,
        "",
        "Talk to pi in this thread — every message becomes a prompt the agent runs.",
      ].join("\n");
    case "task.failed_create":
      return `❌ **Task creation failed** — \`${a("reason")}\``;
    case "task.already_bound":
      return `⚠️ This thread is already bound to workspace \`${a("workspaceId")}\`.`;
    case "task.closed":
      return `✅ **Task closed** — \`${a("branch")}\``;
    case "task.reset":
      return `🔄 **Task reset** — new baseline \`${a("newBaselineCommit")}\``;
    case "approval.request": {
      const targetLine = a("targetRef") !== "" ? `\nTarget: \`${a("targetRef")}\`` : "";
      // detail is the actual command/file path. Render in a fenced block so
      // shell snippets stay legible and don't trigger Discord markdown.
      const detail = a("detail");
      const detailBlock = detail !== "" ? `\n\`\`\`\n${detail}\n\`\`\`` : "";
      const timeoutMs = Date.parse(a("timeoutAt"));
      const timeoutLine = Number.isNaN(timeoutMs)
        ? `times out ${a("timeoutAt")}`
        : `times out <t:${Math.floor(timeoutMs / 1000)}:t>`;
      return [
        `🛑 **Approval required** — \`${a("action")}\` (risk: ${a("risk")})${detailBlock}`,
        `Reason: ${a("reason")}${targetLine}`,
        `Requested by: <@${a("requestedBy")}> · ${timeoutLine}`,
      ].join("\n");
    }
    case "approval.external_change":
      return [
        "⚠️ **External changes detected**",
        `The worktree was modified outside this bot's control.`,
        `Reason: ${a("reason")}`,
        "Proceed to keep going on top of the new state, or abort to cancel the job.",
      ].join("\n");
    default: {
      const argsStr = Object.entries(args)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ");
      return `_${templateId}_${argsStr ? ` — ${argsStr}` : ""}`;
    }
  }
}

function parseButtons(raw: unknown): readonly OutboxButton[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: OutboxButton[] = [];
  for (const b of raw) {
    if (b === null || typeof b !== "object") continue;
    const r = b as Record<string, unknown>;
    if (typeof r.customId !== "string" || typeof r.label !== "string") continue;
    const style = r.style;
    if (style !== "primary" && style !== "secondary" && style !== "danger" && style !== "success") {
      continue;
    }
    out.push({ customId: r.customId, label: r.label, style });
  }
  return out.length > 0 ? out : undefined;
}

function parseFiles(raw: unknown): readonly OutboxFile[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: OutboxFile[] = [];
  for (const f of raw) {
    if (f === null || typeof f !== "object") continue;
    const r = f as Record<string, unknown>;
    if (typeof r.name !== "string" || typeof r.path !== "string") continue;
    out.push({ name: r.name, path: r.path });
  }
  return out.length > 0 ? out : undefined;
}

function parsePayload(row: OutboxRow): ParsedPayload | null {
  try {
    const obj = JSON.parse(row.payloadJson) as Record<string, unknown>;
    let text: string | null =
      typeof obj.text === "string"
        ? obj.text
        : typeof obj.content === "string"
          ? (obj.content as string)
          : null;
    // Template payloads carry `{templateId, args}` instead of raw text.
    // We render them to a human-readable string here so the sender can
    // ship them via channel.send.
    if (text === null && typeof obj.templateId === "string") {
      const args =
        typeof obj.args === "object" && obj.args !== null
          ? (obj.args as Record<string, unknown>)
          : {};
      text = renderTemplate(obj.templateId, args);
    }
    if (text === null) return null;
    const refKind = typeof obj.refKind === "string" ? (obj.refKind as string) : null;
    const targetMessageId =
      typeof obj.targetMessageId === "string" ? (obj.targetMessageId as string) : null;
    const allowedMentions =
      obj.allowedMentions !== undefined && obj.allowedMentions !== null
        ? (obj.allowedMentions as ParsedPayload["allowedMentions"])
        : undefined;
    const buttons = parseButtons(obj.buttons);
    const files = parseFiles(obj.attachments);
    return { refKind, targetMessageId, text, allowedMentions, buttons, files };
  } catch {
    return null;
  }
}

/**
 * Decide whether this row is an edit-in-place or a fresh send.
 *
 * Spec §09 §3.4: any `refKind` starting with `edit_` AND a present
 * `targetMessageId` triggers an edit. Anything else is a new message.
 * Falling back to a new message when the edit's prerequisites are absent
 * is deliberately permissive — the renderer's continuation logic always
 * sets `targetMessageId` when an edit is intended.
 */
function isEdit(payload: ParsedPayload): boolean {
  if (payload.targetMessageId === null) return false;
  if (payload.refKind === null) return false;
  return payload.refKind.startsWith("edit_");
}

export function createOutboxSender(opts: OutboxSenderOptions): OutboxSender {
  const { outbox, sender, config, logger, metrics } = opts;
  const pollIntervalMs = Math.max(50, config.outbox.pollIntervalMs);
  const batchLimit = 32;

  let running = false;
  let stopping = false;
  let inFlight: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

  async function processOne(row: OutboxRow): Promise<"sent" | "failed"> {
    const payload = parsePayload(row);
    if (payload === null) {
      outbox.markFailed(row.id, "payload_parse_error");
      logger.warn({ rowId: row.id, kind: row.kind }, "outbox row payload parse failed");
      return "failed";
    }

    if (isEdit(payload) && payload.targetMessageId !== null) {
      const r = await sender.editMessage({
        threadId: row.threadId,
        messageId: payload.targetMessageId,
        content: payload.text,
        ...(payload.allowedMentions !== undefined
          ? { allowedMentions: payload.allowedMentions }
          : {}),
        ...(payload.files !== undefined ? { files: payload.files } : {}),
      });
      if (r.ok) {
        outbox.markSent(row.id, { discordMessageId: payload.targetMessageId });
        metrics.counter("outbox.edit_ok_total", { kind: row.kind }).inc();
        return "sent";
      }
      const result = outbox.markFailed(row.id, `edit_failed:${r.reason}`);
      metrics.counter("outbox.edit_fail_total", { kind: row.kind, reason: r.reason }).inc();
      if (result.terminal) {
        logger.warn(
          { rowId: row.id, kind: row.kind, reason: r.reason },
          "edit terminal after maxRetries",
        );
      }
      return "failed";
    }

    const r = await sender.sendThreadMessage({
      threadId: row.threadId,
      content: payload.text,
      ...(payload.allowedMentions !== undefined
        ? { allowedMentions: payload.allowedMentions }
        : {}),
      ...(payload.buttons !== undefined ? { buttons: payload.buttons } : {}),
      ...(payload.files !== undefined ? { files: payload.files } : {}),
    });
    if (r.ok) {
      outbox.markSent(row.id, { discordMessageId: r.messageId });
      metrics.counter("outbox.send_ok_total", { kind: row.kind }).inc();
      return "sent";
    }
    const result = outbox.markFailed(row.id, `send_failed:${r.reason}`);
    metrics.counter("outbox.send_fail_total", { kind: row.kind, reason: r.reason }).inc();
    if (result.terminal) {
      logger.warn(
        { rowId: row.id, kind: row.kind, reason: r.reason },
        "send terminal after maxRetries",
      );
    }
    return "failed";
  }

  async function drainOnce(): Promise<{
    processed: number;
    succeeded: number;
    failed: number;
  }> {
    const pending = outbox.findPending({ limit: batchLimit });
    let succeeded = 0;
    let failed = 0;
    for (const row of pending) {
      if (stopping) break;
      const r = await processOne(row);
      if (r === "sent") succeeded += 1;
      else failed += 1;
    }
    return { processed: pending.length, succeeded, failed };
  }

  function schedule(): void {
    if (!running || stopping) return;
    timer = setTimeout(() => {
      if (!running) return;
      inFlight = drainOnce()
        .then(() => {
          inFlight = null;
          schedule();
        })
        .catch((err) => {
          inFlight = null;
          logger.error(
            { err: err instanceof Error ? err.message : String(err) },
            "outbox drain pass threw",
          );
          schedule();
        });
    }, pollIntervalMs);
  }

  return {
    start(): void {
      if (running) return;
      running = true;
      stopping = false;
      logger.info({ pollIntervalMs }, "outbox sender started");
      schedule();
    },
    async stop(): Promise<void> {
      if (!running) return;
      stopping = true;
      running = false;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlight !== null) {
        await inFlight.catch(() => {});
      }
      logger.info({}, "outbox sender stopped");
    },
    drainOnce,
  };
}
