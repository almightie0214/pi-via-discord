// docs/09-reply-render-spec.md §4.1 – §4.13.

import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Config } from "@pi-via-discord/config";
import type { Logger, MetricsRegistry } from "@pi-via-discord/observability";
import { type CompiledPatternSet, redactString } from "@pi-via-discord/redaction";
import type { CodexUsageProbe, CodexUsageSnapshot } from "../job-runtime/codex-usage-probe.js";
import { buildAllowedMentions } from "./mentions.js";
import type { OutboxService, SentInfo } from "./outbox.js";
import { renderToolTrace } from "./tool-trace.js";
import type {
  AttributionInfo,
  JobFinalStatus,
  JobLane,
  OutgoingAttachment,
  ReplyState,
  TextSection,
  UsageTotals,
} from "./types.js";

export interface ReplyUiFireAndForgetRequest {
  readonly type: "extension_ui_request";
  readonly id: string;
  readonly method: string;
  readonly [key: string]: unknown;
}

export interface ReplyRenderer {
  begin(opts: {
    jobId: string;
    workspaceId: string;
    threadId: string;
    requestedBy: string;
    requestedByMention: string;
    triggerMessageId: string | null;
    lane: JobLane;
  }): void;
  appendTextDelta(jobId: string, delta: string): void;
  appendToolStart(
    jobId: string,
    entry: {
      toolCallId: string;
      toolName: string;
      argsSummary: string;
    },
  ): void;
  appendToolFinish(
    jobId: string,
    entry: {
      toolCallId: string;
      toolName: string;
      durationMs: number;
      ok: boolean;
      resultPreview: string;
    },
  ): void;
  appendToolBlocked(
    jobId: string,
    entry: { toolCallId: string; toolName: string; reason: string },
  ): void;
  appendThinking(jobId: string, delta: string): void;
  appendAutoRetry(
    jobId: string,
    info: {
      reason: string;
      attempt: number;
      ended?: boolean;
      ok?: boolean;
    },
  ): void;
  /**
   * Signal that an approval interaction has been resolved by the user.
   * The next `appendTextDelta` call will start a fresh continuation
   * message rather than editing the current in-progress one — so pi's
   * post-approval output flows BELOW the approval prompt in chat,
   * eliminating the "scroll up to see what pi said" friction.
   * No-op if no state exists for the job.
   */
  /**
   * Attach a file to this job's final reply. The bytes must already
   * live at `attachment.path` (caller is responsible for writing them
   * — typically under `<paths.home>/outbound-attachments/<jobId>/`).
   * The renderer hands the path to the outbox sender at finalize time
   * and registers a one-shot cleanup that unlinks the per-job
   * directory once Discord accepts the upload. No-op if no state
   * exists for the job or > 10 attachments already queued (Discord cap).
   */
  appendAttachment(jobId: string, attachment: OutgoingAttachment): void;
  /**
   * Accumulate LLM token + cost usage reported by pi on an assistant
   * `message_end`. Pi's `msg.usage` shape is
   *   { input, output, cacheRead, cacheWrite, totalTokens, cost: {...} }
   * and we fold each turn's numbers into the job's running totals.
   * Rendered as one footer line at finalize time. No-op if no state
   * exists for the job.
   */
  noteUsage(
    jobId: string,
    info: {
      provider: string;
      model: string;
      usage: unknown;
    },
  ): void;
  noteApprovalDecided(jobId: string): void;
  handleUiFireAndForget(jobId: string, request: ReplyUiFireAndForgetRequest): void;
  finalize(jobId: string, opts: { status: JobFinalStatus; exitCode: number | null }): Promise<void>;
  renderReadSnapshot(opts: {
    workspaceId: string;
    threadId: string;
    requestedBy: string;
    contentText: string;
    activeMutateJobId: string | null;
  }): { payload: Record<string, unknown> };
  notifySent(outboxRowId: string, sentInfo: SentInfo): void;
  notifyEditFailed(jobId: string, lastError: string): void;
  getState(jobId: string): ReplyState | null;
  /** Test helper — force an immediate flush bypassing the coalesce window. */
  flushNow(jobId: string): Promise<void>;
}

export interface CreateReplyRendererOptions {
  readonly config: Config;
  readonly logger: Logger;
  readonly metrics: MetricsRegistry;
  readonly redaction: CompiledPatternSet;
  readonly outbox: OutboxService;
  /**
   * Optional probe for Codex/ChatGPT subscription usage. When supplied
   * and the job's last assistant turn used an `openai-codex` provider,
   * `formatFinalText` appends a "5h X% / W Y%" line under the
   * per-turn token/cost line — same data patlux/pi-chatgpt-limit shows
   * in the pi CLI footer.
   */
  readonly codexUsageProbe?: CodexUsageProbe;
}

export function createReplyRenderer(opts: CreateReplyRendererOptions): ReplyRenderer {
  const { config, logger, metrics, redaction, outbox, codexUsageProbe } = opts;
  const coalesce = config.reply.coalesce;

  const states = new Map<string, ReplyState>();
  const coalesceTimers = new Map<string, NodeJS.Timeout>();

  function nativeTimestamp(
    epochMs: number,
    style: "R" | "f" | "F" | "D" | "t" | "T" = "t",
  ): string {
    return `<t:${Math.floor(epochMs / 1000)}:${style}>`;
  }

  function applyRedaction(text: string): string {
    try {
      return redactString(text, redaction);
    } catch (err) {
      logger.warn({ err }, "redaction threw; substituting placeholder");
      return "[OUTPUT BLOCKED]";
    }
  }

  /**
   * Text for the CURRENT visible target message — i.e. only the
   * trailing (still-active) section. Previously-finalized sections
   * already have their own Discord messages and must NOT be re-rendered
   * into the current target.
   *
   * Why this matters: `splitToContinuation` keeps an audit trail of
   * past sections in `state.textSections` (each marked `finalized`).
   * If we returned the concatenation of ALL sections, then after a
   * split the accumulated text would still be >= continuationThreshold
   * (the pre-split section alone is at or above it), and the very
   * next delta would re-fire `splitToContinuation`, producing an
   * infinite loop of identical continuation messages until the job
   * ends. Observed in production: a single ~3.5 KiB pi response
   * produced 5 duplicate continuation messages before the renderer
   * caught up to the actual delta tail.
   *
   * The trailing section is always the active one — `splitToContinuation`
   * appends a fresh empty section after finalizing the previous ones.
   */
  function currentSectionText(state: ReplyState): string {
    const active = state.textSections[state.textSections.length - 1];
    return active?.text ?? "";
  }

  function hasFinalizedTextSection(state: ReplyState): boolean {
    return state.textSections.some((section) => section.finalized);
  }

  function shouldRenderToolTrace(state: ReplyState): boolean {
    return state.toolTrace.length > 0 && !hasFinalizedTextSection(state);
  }

  function formatInProgressText(state: ReplyState, accumulated: string): string {
    const parts: string[] = [];
    parts.push(
      `▶ ${state.attribution.requestedByMention} · ${nativeTimestamp(state.startedAt, "t")}`,
    );
    if (shouldRenderToolTrace(state)) {
      parts.push("");
      parts.push(renderToolTrace(state.toolTrace));
    }
    const trimmed = accumulated.trim();
    if (trimmed.length > 0) {
      parts.push("");
      parts.push(trimmed);
    }
    if (state.notifications.length > 0) {
      parts.push("");
      parts.push(state.notifications.map((n) => `ⓘ ${n.text}`).join("\n"));
    }
    parts.push("");
    parts.push(`_in progress · ${nativeTimestamp(Date.now(), "t")}_`);
    return applyRedaction(parts.join("\n"));
  }

  function formatTokenCount(n: number): string {
    if (n < 1000) return String(n);
    if (n < 100_000) return `${(n / 1000).toFixed(1)}k`;
    return `${Math.round(n / 1000)}k`;
  }

  function formatCostUsd(n: number): string {
    if (n === 0) return "$0";
    if (n < 0.0001) return "<$0.0001";
    if (n < 1) return `$${n.toFixed(4)}`;
    return `$${n.toFixed(2)}`;
  }

  function isCodexProvider(provider: string): boolean {
    return /^openai-codex(?:-\d+)?$/.test(provider);
  }

  function formatResetShort(resetAtSec: number | null): string {
    if (resetAtSec === null) return "?";
    const minutes = Math.max(0, Math.round((resetAtSec * 1000 - Date.now()) / 60_000));
    const days = Math.floor(minutes / (60 * 24));
    const hours = Math.floor((minutes % (60 * 24)) / 60);
    if (days > 0) return `~${days}d`;
    if (hours > 0) return `~${hours}h`;
    return `~${minutes}m`;
  }

  function remainingPercent(usedPercent: number): number {
    return Math.round(Math.max(0, Math.min(100, 100 - usedPercent)));
  }

  function renderCodexSubLine(snapshot: CodexUsageSnapshot): string | null {
    const parts: string[] = [];
    if (snapshot.fiveHour !== null) {
      parts.push(
        `5h ${remainingPercent(snapshot.fiveHour.usedPercent)}% left (${formatResetShort(snapshot.fiveHour.resetAt)})`,
      );
    }
    if (snapshot.weekly !== null) {
      parts.push(
        `W ${remainingPercent(snapshot.weekly.usedPercent)}% left (${formatResetShort(snapshot.weekly.resetAt)})`,
      );
    }
    if (parts.length === 0) return null;
    const plan = snapshot.planType !== null ? ` · ${snapshot.planType}` : "";
    return `🪙 Codex sub${plan} · ${parts.join(" / ")}`;
  }

  function renderUsageLine(u: UsageTotals): string {
    const parts: string[] = [];
    parts.push(`in ${formatTokenCount(u.inputTokens)}`);
    parts.push(`out ${formatTokenCount(u.outputTokens)}`);
    if (u.cacheReadTokens > 0) {
      parts.push(`cache-r ${formatTokenCount(u.cacheReadTokens)}`);
    }
    if (u.cacheWriteTokens > 0) {
      parts.push(`cache-w ${formatTokenCount(u.cacheWriteTokens)}`);
    }
    const tokenSegment = parts.join(" / ");
    const provider = u.provider !== "" ? u.provider : "?";
    const model = u.model !== "" ? u.model : "?";
    const turns = u.turnCount > 1 ? ` · ${u.turnCount} turns` : "";
    return `📊 \`${provider}·${model}\` · ${tokenSegment} · ${formatCostUsd(u.costUsd)}${turns}`;
  }

  function buildFinalSummary(
    _state: ReplyState,
    status: JobFinalStatus,
    exitCode: number | null,
  ): string {
    const ts = nativeTimestamp(Date.now(), "t");
    switch (status) {
      case "success":
        return `✅ Done · ${ts}`;
      case "failed":
        return `❌ Failed (exit ${exitCode ?? "?"}) · ${ts}`;
      case "cancelled":
        return `🚫 Cancelled · ${ts}`;
      case "timed_out":
        return `⏱ Timed out · ${ts}`;
    }
  }

  function formatFinalText(
    state: ReplyState,
    summary: string,
  ): { primary: string; overflow: string | null } {
    const parts: string[] = [];
    parts.push(
      `▶ ${state.attribution.requestedByMention} · ${nativeTimestamp(state.startedAt, "t")}`,
    );
    if (shouldRenderToolTrace(state)) {
      parts.push("");
      parts.push(renderToolTrace(state.toolTrace));
    }
    const trimmed = currentSectionText(state).trim();
    if (trimmed.length > 0) {
      parts.push("");
      parts.push(trimmed);
    }
    if (state.notifications.length > 0) {
      parts.push("");
      parts.push(state.notifications.map((n) => `ⓘ ${n.text}`).join("\n"));
    }
    if (state.accumulatedUsage !== null) {
      parts.push("");
      parts.push(renderUsageLine(state.accumulatedUsage));
      if (
        codexUsageProbe !== undefined &&
        isCodexProvider(state.accumulatedUsage.provider)
      ) {
        const snapshot = codexUsageProbe.getCached();
        if (snapshot !== null) {
          const subLine = renderCodexSubLine(snapshot);
          if (subLine !== null) parts.push(subLine);
        }
      }
    }
    parts.push("");
    parts.push(`_${summary}_`);

    const joined = parts.join("\n");
    if (joined.length <= 2000) {
      return { primary: applyRedaction(joined), overflow: null };
    }
    const splitAt = findSplitPoint(joined, 1900);
    const overflow = joined.slice(splitAt);
    const primaryText = `${joined.slice(0, splitAt)}\n\n_↓ continued_`;
    return {
      primary: applyRedaction(primaryText),
      overflow: applyRedaction(overflow),
    };
  }

  function findSplitPoint(text: string, hardLimit: number): number {
    if (text.length <= hardLimit) return text.length;
    const para = text.lastIndexOf("\n\n", hardLimit);
    if (para > hardLimit * 0.5) return para;
    const lf = text.lastIndexOf("\n", hardLimit);
    if (lf > hardLimit * 0.5) return lf;
    const space = text.lastIndexOf(" ", hardLimit);
    if (space > hardLimit * 0.5) return space;
    return hardLimit;
  }

  function stripInProgressFooter(text: string): string {
    return text.replace(/_in progress.*$/m, "").trim();
  }

  function continuationTextLimit(state: ReplyState): number {
    const fixedTextLength = formatInProgressText(state, "").length;
    return Math.max(200, coalesce.continuationThreshold - fixedTextLength - 20);
  }

  function attachSentCallback(
    state: ReplyState,
    outboxRowId: string,
    role: "primary_initial" | "edit" | "continuation",
  ): void {
    outbox.registerSentCallback(outboxRowId, (info: SentInfo) => {
      if (role === "primary_initial") {
        state.primaryMessageId = info.discordMessageId;
        state.signalPrimaryReady();
      } else if (role === "continuation") {
        state.continuationMessageIds.push(info.discordMessageId);
        // continuation becomes the new in-progress target for subsequent
        // edit coalescing (spec §4.3 trailing note).
        state.primaryMessageId = info.discordMessageId;
        // Either-or: if the primary_initial callback hadn't fired yet
        // (e.g. it failed and we'd already split to a continuation),
        // a continuation also unblocks `finalize`'s edit path.
        state.signalPrimaryReady();
      }
      // edit role: no state mutation needed.
    });
  }

  function scheduleCoalesceFlush(jobId: string): void {
    const existing = coalesceTimers.get(jobId);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(
      () =>
        flushCoalesce(jobId).catch((err) => logger.error({ err, jobId }, "coalesce flush failed")),
      coalesce.maxBufferMs,
    );
    coalesceTimers.set(jobId, timer);

    const state = states.get(jobId);
    if (state === undefined || state.primaryMessageId === null) return;

    const now = Date.now();
    if (state.lastEditAt === null || now - state.lastEditAt >= coalesce.minIntervalMs) {
      void flushCoalesce(jobId).catch((err) =>
        logger.error({ err, jobId }, "coalesce immediate flush failed"),
      );
    }
  }

  async function flushCoalesce(jobId: string): Promise<void> {
    const state = states.get(jobId);
    if (state === undefined || state.status === "finalized") return;
    if (state.primaryMessageId === null) return;

    const fullText = formatInProgressText(state, currentSectionText(state));

    if (fullText.length >= coalesce.continuationThreshold) {
      const accumulated = currentSectionText(state);
      if (accumulated.trim().length > 0 && accumulated.length > continuationTextLimit(state)) {
        splitToContinuation(state);
        return;
      }
      logger.warn(
        { jobId, renderedLength: fullText.length },
        "in-progress render exceeded threshold without splittable assistant text; editing compact view",
      );
    }

    const allowedMentions = buildAllowedMentions({
      allowedUsers: [state.attribution.requestedBy],
    });
    const row = outbox.enqueue({
      threadId: state.threadId,
      kind: "continuation",
      refId: state.jobId,
      payload: {
        refKind: "edit_in_progress",
        targetMessageId: state.primaryMessageId,
        jobId: state.jobId,
        text: fullText,
        attribution: state.attribution,
        allowedMentions,
      },
    });
    attachSentCallback(state, row.id, "edit");
    state.lastEditAt = Date.now();
    metrics.counter("reply.edit_enqueued_total", { lane: state.lane }).inc();
  }

  function splitToContinuation(state: ReplyState): void {
    const accumulated = currentSectionText(state);
    const splitAt = findSplitPoint(accumulated, continuationTextLimit(state));
    const primaryText = accumulated.slice(0, splitAt);
    const continuationText = accumulated.slice(splitAt).trim();

    const finalizedPrimary = `${stripInProgressFooter(
      formatInProgressText(state, primaryText),
    )}\n\n_↓ continued_`;
    const allowedMentions = buildAllowedMentions({
      allowedUsers: [state.attribution.requestedBy],
    });

    if (state.primaryMessageId !== null) {
      const editRow = outbox.enqueue({
        threadId: state.threadId,
        kind: "continuation",
        refId: state.jobId,
        payload: {
          refKind: "edit_finalize_primary",
          targetMessageId: state.primaryMessageId,
          jobId: state.jobId,
          text: applyRedaction(finalizedPrimary),
          attribution: state.attribution,
          allowedMentions,
        },
      });
      attachSentCallback(state, editRow.id, "edit");
    }

    if (continuationText.length === 0) {
      logger.warn(
        { jobId: state.jobId },
        "continuation split produced no text; staying on current message",
      );
      state.lastEditAt = Date.now();
      return;
    }

    const continuationRow = outbox.enqueue({
      threadId: state.threadId,
      kind: "continuation",
      refId: state.jobId,
      payload: {
        refKind: "send_continuation",
        jobId: state.jobId,
        text: applyRedaction(continuationText),
        attribution: state.attribution,
        allowedMentions,
      },
    });
    attachSentCallback(state, continuationRow.id, "continuation");

    for (const section of state.textSections) {
      section.finalized = true;
    }
    state.textSections.push({
      index: state.textSections.length,
      text: continuationText,
      finalized: false,
    });
    // Avoid editing the old primary while the continuation send is still
    // pending. The sent callback above installs the new message id as the
    // edit target; until then, coalesced flushes should skip rather than
    // overwrite the previous bubble with continuation-tail text.
    state.primaryMessageId = null;
    state.lastEditAt = Date.now();
    metrics.counter("reply.continuation_total", {}).inc();
  }

  function beginInternal(state: ReplyState): void {
    const allowedMentions = buildAllowedMentions({
      allowedUsers: [state.attribution.requestedBy],
    });
    const row = outbox.enqueue({
      threadId: state.threadId,
      kind: "system_notice",
      refId: state.jobId,
      payload: {
        refKind: "in_progress_initial",
        jobId: state.jobId,
        workspaceId: state.workspaceId,
        text: formatInProgressText(state, ""),
        attribution: state.attribution,
        allowedMentions,
      },
    });
    attachSentCallback(state, row.id, "primary_initial");
  }

  return {
    begin(begOpts) {
      const attribution: AttributionInfo = {
        requestedBy: begOpts.requestedBy,
        requestedByMention: begOpts.requestedByMention,
        triggerMessageId: begOpts.triggerMessageId,
        triggerMessageLink: null,
      };
      const initialSection: TextSection = {
        index: 0,
        text: "",
        finalized: false,
      };
      // The `primaryReady` promise resolves the first time we learn the
      // Discord message id for the in-progress placeholder (or — if a
      // continuation pre-empted it — the first continuation). `finalize`
      // awaits it briefly so a fast-path turn (`appendTextDelta` →
      // `agent_end` → `finalize` all firing before the initial send's
      // HTTP ACK comes back) can still edit the existing bubble instead
      // of dropping a new `send_final_new` message next to it.
      let signalPrimaryReady: () => void = () => {};
      const primaryReady = new Promise<void>((resolve) => {
        signalPrimaryReady = resolve;
      });
      const state: ReplyState = {
        jobId: begOpts.jobId,
        workspaceId: begOpts.workspaceId,
        threadId: begOpts.threadId,
        status: "in_progress",
        primaryMessageId: null,
        continuationMessageIds: [],
        textSections: [initialSection],
        toolTrace: [],
        notifications: [],
        attribution,
        lane: begOpts.lane,
        startedAt: Date.now(),
        lastEditAt: null,
        lastEditSentBuffer: 0,
        forceContinueOnNextDelta: false,
        accumulatedUsage: null,
        outgoingAttachments: [],
        primaryReady,
        signalPrimaryReady,
      };
      states.set(begOpts.jobId, state);
      beginInternal(state);
    },

    appendAttachment(jobId, attachment) {
      const state = states.get(jobId);
      if (state === undefined || state.status === "finalized") return;
      // Discord caps at 10 files per message. Above that we silently
      // drop — the renderer doesn't have a good failure channel here
      // and the alternative (queueing into a follow-up message) is
      // tomorrow's problem.
      if (state.outgoingAttachments.length >= 10) {
        logger.warn(
          { jobId, name: attachment.name, queued: state.outgoingAttachments.length },
          "appendAttachment: dropping — Discord 10-file cap reached",
        );
        return;
      }
      state.outgoingAttachments.push(attachment);
    },

    noteUsage(jobId, info) {
      const state = states.get(jobId);
      if (state === undefined || state.status === "finalized") return;
      if (info.usage === null || typeof info.usage !== "object") return;
      const u = info.usage as Record<string, unknown>;
      const inputT = typeof u.input === "number" ? u.input : 0;
      const outputT = typeof u.output === "number" ? u.output : 0;
      const cacheRT = typeof u.cacheRead === "number" ? u.cacheRead : 0;
      const cacheWT = typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
      const cost = (u.cost ?? {}) as Record<string, unknown>;
      const turnCostUsd =
        (typeof cost.input === "number" ? cost.input : 0) +
        (typeof cost.output === "number" ? cost.output : 0) +
        (typeof cost.cacheRead === "number" ? cost.cacheRead : 0) +
        (typeof cost.cacheWrite === "number" ? cost.cacheWrite : 0);
      // Pi sometimes emits all-zero usage on error/empty turns. Skip
      // those so the footer doesn't bloat the message with no signal.
      if (inputT + outputT + cacheRT + cacheWT === 0 && turnCostUsd === 0) return;
      const prev = state.accumulatedUsage;
      state.accumulatedUsage = {
        inputTokens: (prev?.inputTokens ?? 0) + inputT,
        outputTokens: (prev?.outputTokens ?? 0) + outputT,
        cacheReadTokens: (prev?.cacheReadTokens ?? 0) + cacheRT,
        cacheWriteTokens: (prev?.cacheWriteTokens ?? 0) + cacheWT,
        costUsd: (prev?.costUsd ?? 0) + turnCostUsd,
        turnCount: (prev?.turnCount ?? 0) + 1,
        provider: info.provider,
        model: info.model,
      };
    },

    appendTextDelta(jobId, delta) {
      const state = states.get(jobId);
      if (state === undefined || state.status === "finalized") return;
      // After an approval round-trip, pi's next output should appear as
      // a fresh continuation BELOW the approval message — otherwise the
      // user has to scroll up to see what pi said (the in-progress edit
      // happens to a message that's now buried above the approval UI).
      // splitToContinuation finalizes the prior section and starts a new
      // primary target for subsequent edits.
      if (state.forceContinueOnNextDelta && state.primaryMessageId !== null) {
        state.forceContinueOnNextDelta = false;
        splitToContinuation(state);
      }
      const last = state.textSections[state.textSections.length - 1];
      if (last === undefined || last.finalized) {
        state.textSections.push({
          index: state.textSections.length,
          text: delta,
          finalized: false,
        });
      } else {
        last.text += delta;
      }
      scheduleCoalesceFlush(jobId);
    },

    appendToolStart(jobId, entry) {
      const state = states.get(jobId);
      if (state === undefined || state.status === "finalized") return;
      const existing = state.toolTrace.find((t) => t.toolCallId === entry.toolCallId);
      if (existing !== undefined) {
        existing.argsSummary = entry.argsSummary || existing.argsSummary;
        existing.status = "started";
        existing.finishedAt = null;
        existing.durationMs = null;
        existing.resultPreview = null;
        existing.blockReason = null;
      } else {
        state.toolTrace.push({
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          argsSummary: entry.argsSummary,
          status: "started",
          startedAt: Date.now(),
          finishedAt: null,
          durationMs: null,
          resultPreview: null,
          blockReason: null,
        });
      }
      scheduleCoalesceFlush(jobId);
    },

    appendToolFinish(jobId, entry) {
      const state = states.get(jobId);
      if (state === undefined || state.status === "finalized") return;
      const existing = state.toolTrace.find((t) => t.toolCallId === entry.toolCallId);
      if (existing === undefined) {
        state.toolTrace.push({
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          argsSummary: "",
          status: entry.ok ? "finished_ok" : "finished_fail",
          startedAt: Date.now() - entry.durationMs,
          finishedAt: Date.now(),
          durationMs: entry.durationMs,
          resultPreview: entry.resultPreview,
          blockReason: null,
        });
      } else {
        existing.status = entry.ok ? "finished_ok" : "finished_fail";
        existing.finishedAt = Date.now();
        existing.durationMs =
          entry.durationMs > 0 ? entry.durationMs : existing.finishedAt - existing.startedAt;
        existing.resultPreview = entry.resultPreview;
      }
      scheduleCoalesceFlush(jobId);
    },

    appendToolBlocked(jobId, entry) {
      const state = states.get(jobId);
      if (state === undefined || state.status === "finalized") return;
      const existing = state.toolTrace.find((t) => t.toolCallId === entry.toolCallId);
      if (existing === undefined) {
        state.toolTrace.push({
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          argsSummary: "",
          status: "blocked",
          startedAt: Date.now(),
          finishedAt: Date.now(),
          durationMs: 0,
          resultPreview: null,
          blockReason: entry.reason,
        });
      } else {
        existing.status = "blocked";
        existing.finishedAt = Date.now();
        existing.blockReason = entry.reason;
      }
      scheduleCoalesceFlush(jobId);
    },

    appendThinking(jobId, _delta) {
      const state = states.get(jobId);
      if (state === undefined || !config.reply.showThinking) return;
      // Thinking is stored as a notification line, off by default. Spec
      // §4.2 keeps thinking text in a separate appendThinking that the UI
      // surface decides to render or hide.
      state.notifications.push({
        text: "(thinking)",
        ts: Date.now(),
      });
    },

    appendAutoRetry(jobId, info) {
      const state = states.get(jobId);
      if (state === undefined || state.status === "finalized") return;
      const label = info.ended
        ? `Auto-retry ended (attempt ${info.attempt}, ok=${info.ok ?? true})`
        : `Auto-retry started (attempt ${info.attempt}, reason=${info.reason})`;
      state.notifications.push({ text: label, ts: Date.now() });
      scheduleCoalesceFlush(jobId);
    },

    noteApprovalDecided(jobId) {
      const state = states.get(jobId);
      if (state === undefined || state.status === "finalized") return;
      // Only set the flag when we actually have a primary message to
      // split from. Before the first delta lands there's no message to
      // edit yet, so a split would be a no-op anyway.
      if (state.primaryMessageId === null) return;
      state.forceContinueOnNextDelta = true;
      logger.debug({ jobId }, "approval decided — next text delta will start a fresh continuation");
    },

    handleUiFireAndForget(jobId, request) {
      const state = states.get(jobId);
      if (state === undefined || state.status === "finalized") return;
      const rec = request as Record<string, unknown>;
      let line = "";
      switch (request.method) {
        case "notify":
          line = typeof rec.message === "string" ? rec.message : "(notify)";
          break;
        case "setStatus":
          line = typeof rec.status === "string" ? `status: ${rec.status}` : "(setStatus)";
          break;
        case "setWidget":
          line = typeof rec.name === "string" ? `widget: ${rec.name}` : "(setWidget)";
          break;
        case "setTitle":
          line = typeof rec.title === "string" ? `title: ${rec.title}` : "(setTitle)";
          break;
        default:
          line = `(${request.method})`;
      }
      state.notifications.push({ text: line, ts: Date.now() });
      scheduleCoalesceFlush(jobId);
    },

    async finalize(jobId, finOpts) {
      const state = states.get(jobId);
      if (state === undefined) return;
      const timer = coalesceTimers.get(jobId);
      if (timer !== undefined) clearTimeout(timer);
      coalesceTimers.delete(jobId);

      state.status = "finalized";

      // Race-fix: if the very first send (`in_progress_initial`) hasn't
      // ACKed yet, give it a brief window. Short conversations can run
      // `appendTextDelta` → `agent_end` → `finalize` in <100 ms — well
      // before the outbox's Discord round-trip completes — and reading
      // `primaryMessageId` synchronously here would find `null` and
      // fall through to `send_final_new`, producing a second bubble
      // next to the orphaned in-progress placeholder. 3 s is enough
      // for healthy Discord latency; longer would block shutdown.
      if (
        state.primaryMessageId === null &&
        state.continuationMessageIds.length === 0
      ) {
        await Promise.race([
          state.primaryReady,
          new Promise<void>((resolve) => setTimeout(resolve, 3000)),
        ]);
      }

      const summary = buildFinalSummary(state, finOpts.status, finOpts.exitCode);
      const { primary, overflow } = formatFinalText(state, summary);

      const targetMessageId =
        state.continuationMessageIds.length > 0
          ? state.continuationMessageIds[state.continuationMessageIds.length - 1]
          : state.primaryMessageId;

      const allowedMentions = buildAllowedMentions({
        allowedUsers: [state.attribution.requestedBy],
      });

      const attachmentsPayload =
        state.outgoingAttachments.length > 0
          ? state.outgoingAttachments.map((a) => ({
              name: a.name,
              path: a.path,
              ...(a.contentType !== undefined ? { contentType: a.contentType } : {}),
            }))
          : undefined;
      let primaryRowId: string;
      if (targetMessageId === undefined || targetMessageId === null) {
        // Primary was never sent — emit a fresh final message.
        const enqueued = outbox.enqueue({
          threadId: state.threadId,
          kind: "final",
          refId: state.jobId,
          payload: {
            refKind: "send_final_new",
            text: primary,
            attribution: state.attribution,
            allowedMentions,
            ...(attachmentsPayload !== undefined ? { attachments: attachmentsPayload } : {}),
          },
        });
        primaryRowId = enqueued.id;
      } else {
        const enqueued = outbox.enqueue({
          threadId: state.threadId,
          kind: "final",
          refId: state.jobId,
          payload: {
            refKind: "edit_final",
            targetMessageId,
            text: primary,
            attribution: state.attribution,
            allowedMentions,
            ...(attachmentsPayload !== undefined ? { attachments: attachmentsPayload } : {}),
          },
        });
        primaryRowId = enqueued.id;
      }

      // Cleanup hook: once Discord confirms the upload, unlink each
      // attachment file and try to rmdir the per-job parent. Best-effort
      // — terminal failures (max retries hit) leave the files in place
      // for manual / janitor cleanup, which is acceptable since the dir
      // is namespaced by jobId and won't collide.
      if (state.outgoingAttachments.length > 0) {
        const attachments = [...state.outgoingAttachments];
        outbox.registerSentCallback(primaryRowId, () => {
          void (async () => {
            const dirs = new Set<string>();
            for (const att of attachments) {
              try {
                await fsp.unlink(att.path);
              } catch (err) {
                logger.debug(
                  { path: att.path, err: err instanceof Error ? err.message : String(err) },
                  "attachment unlink failed",
                );
              }
              dirs.add(path.dirname(att.path));
            }
            for (const dir of dirs) {
              // rmdir fails with ENOTEMPTY if anything else lives in the
              // dir (e.g. a concurrent job wrote to a sibling) — that's
              // fine, we'll just leave it.
              try {
                await fsp.rmdir(dir);
              } catch {
                /* non-empty or already gone */
              }
            }
          })();
        });
      }

      if (overflow !== null) {
        outbox.enqueue({
          threadId: state.threadId,
          kind: "continuation",
          refId: state.jobId,
          payload: {
            refKind: "send_continuation",
            jobId: state.jobId,
            text: overflow,
            attribution: state.attribution,
            allowedMentions,
          },
        });
      }

      metrics.counter("reply.finalized_total", { status: finOpts.status }).inc();
    },

    renderReadSnapshot(snapOpts) {
      const allowedMentions = buildAllowedMentions({
        allowedUsers: [snapOpts.requestedBy],
      });
      return {
        payload: {
          refKind: "read_snapshot",
          workspaceId: snapOpts.workspaceId,
          text: applyRedaction(snapOpts.contentText),
          warning:
            snapOpts.activeMutateJobId !== null
              ? `⚠ Active mutate job ${snapOpts.activeMutateJobId} — result is a snapshot.`
              : null,
          allowedMentions,
        },
      };
    },

    notifySent(_outboxRowId, _sentInfo) {
      // The OutboxService has its own callback registry that fires from
      // markSent. This method is here so the dispatcher can also surface
      // the event if it wires sends through a different path.
    },

    notifyEditFailed(jobId, lastError) {
      const state = states.get(jobId);
      if (state === undefined) return;
      logger.warn({ jobId, lastError }, "edit failed; falling back to new continuation");
      const allowedMentions = buildAllowedMentions({
        allowedUsers: [state.attribution.requestedBy],
      });
      const fullText = formatInProgressText(state, currentSectionText(state));
      const row = outbox.enqueue({
        threadId: state.threadId,
        kind: "continuation",
        refId: state.jobId,
        payload: {
          refKind: "send_continuation_after_edit_failure",
          jobId,
          text: fullText,
          attribution: state.attribution,
          allowedMentions,
        },
      });
      attachSentCallback(state, row.id, "continuation");
      metrics.counter("reply.edit_fallback_total", {}).inc();
    },

    getState(jobId) {
      return states.get(jobId) ?? null;
    },

    async flushNow(jobId) {
      const timer = coalesceTimers.get(jobId);
      if (timer !== undefined) {
        clearTimeout(timer);
        coalesceTimers.delete(jobId);
      }
      await flushCoalesce(jobId);
    },
  };
}
