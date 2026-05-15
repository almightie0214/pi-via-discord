import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Config } from "@pi-via-discord/config";
import type { Logger } from "@pi-via-discord/observability";
import { type CompiledPatternSet, redactString } from "@pi-via-discord/redaction";
import { AttachmentDownloadFailed } from "./errors.js";
import type { AttachmentCategory, AttachmentDecision, IncomingAttachment } from "./types.js";

export interface AttachmentProcessor {
  process(opts: {
    attachments: readonly IncomingAttachment[];
    workspaceId: string;
    jobId?: string;
    messageId: string;
    /** Discord channel id used to scope on-disk image uploads. For
     * thread messages this should be the PARENT channel id so every
     * sub-thread under the same channel shares an uploads pool. When
     * omitted the disk save is skipped (vision input still flows). */
    channelId?: string;
  }): Promise<AttachmentDecision[]>;
}

export interface CreateAttachmentProcessorOptions {
  readonly config: Config;
  readonly redaction: CompiledPatternSet;
  readonly logger: Logger;
  /** Optional override for tests. */
  readonly fetchImpl?: typeof fetch;
  /** Absolute path under which per-channel image upload directories
   * are created: `<uploadsRoot>/<channelId>/<filename>`. When omitted
   * (or a non-string for any reason) the processor logs once and
   * silently skips disk writes — vision input via base64 still works. */
  readonly uploadsRoot?: string;
}

const CODE_EXT_RE =
  /^\.(?:js|ts|tsx|jsx|py|rs|go|java|c|cpp|h|hpp|kt|swift|rb|php|sh|sql|md|json|yaml|yml|toml|html|css)$/;
const TEXT_EXT_RE = /^\.(?:txt|log|csv)$/;
const ARCHIVE_EXTS = new Set([".zip", ".tar", ".gz", ".tgz", ".bz2", ".7z", ".rar"]);
const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

function sanitizeFilename(filename: string, maxLen: number): string {
  let s = filename;
  s = s.replace(/[/\\]/g, "_");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control chars
  s = s.replace(/[\x00-\x1f\x7f]/g, "");
  s = s.replace(/[`*_[\]]/g, "_");
  s = s.normalize("NFC");
  if (s.length > maxLen) {
    const ext = path.extname(s);
    const base = s.slice(0, maxLen - ext.length);
    s = base + ext;
  }
  if (WINDOWS_RESERVED_RE.test(s)) s = `_${s}`;
  if (s === "") s = "_";
  return s;
}

function categorize(att: IncomingAttachment): AttachmentCategory {
  const ext = path.extname(att.filename).toLowerCase();
  const ct = (att.contentType ?? "").toLowerCase();
  if (ext === ".svg" || ct.includes("svg")) return "vectorText";
  if (ct.startsWith("image/")) return "image";
  if (ARCHIVE_EXTS.has(ext)) return "archive";
  if (ct.includes("zip") || ct.includes("tar") || ct.includes("compressed")) {
    return "archive";
  }
  if (ct.startsWith("text/")) {
    return CODE_EXT_RE.test(ext) ? "code" : "text";
  }
  if (CODE_EXT_RE.test(ext)) return "code";
  if (TEXT_EXT_RE.test(ext)) return "text";
  return "binary";
}

/**
 * Download up to `maxBytes` of binary content from a URL. Returns
 * { bytes, contentType } — the contentType is the response header
 * (used as a tie-breaker when the attachment's declared mime is
 * vague). Stops reading once the cap is hit; returns the partial.
 */
async function downloadBinary(
  url: string,
  maxBytes: number,
  fetchImpl: typeof fetch,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw new AttachmentDownloadFailed(`attachment download failed: ${response.status}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = await response.arrayBuffer();
    const clipped = buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf;
    return { bytes: new Uint8Array(clipped), contentType };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    chunks.push(value);
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  return { bytes: merged, contentType };
}

async function downloadText(
  url: string,
  maxBytes: number,
  fetchImpl: typeof fetch,
): Promise<string> {
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw new AttachmentDownloadFailed(`attachment download failed: ${response.status}`);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = await response.arrayBuffer();
    return new TextDecoder("utf-8", { fatal: false }).decode(
      buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf,
    );
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    chunks.push(value);
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

function headTail(content: string, limit: number): string {
  if (content.length <= limit) return content;
  const halfLimit = Math.max(50, Math.floor(limit / 2) - 100);
  const head = content.slice(0, halfLimit);
  const tail = content.slice(content.length - halfLimit);
  return `${head}\n\n... [truncated ${content.length - 2 * halfLimit} bytes] ...\n\n${tail}`;
}

export function createAttachmentProcessor(
  opts: CreateAttachmentProcessorOptions,
): AttachmentProcessor {
  const cfg = opts.config.message.attachments;
  const fetchImpl = opts.fetchImpl ?? fetch;
  // Defensive: validate uploadsRoot at construction time so we fail
  // loud once at boot if it's missing/garbage, rather than silently
  // every per-message at runtime. The previous round of this feature
  // crashed bootstrap with "path argument must be string" when the
  // root was undefined — guard early.
  const uploadsRoot =
    typeof opts.uploadsRoot === "string" && opts.uploadsRoot.length > 0
      ? opts.uploadsRoot
      : null;
  if (uploadsRoot === null && opts.uploadsRoot !== undefined) {
    opts.logger.warn(
      { uploadsRoot: opts.uploadsRoot, type: typeof opts.uploadsRoot },
      "attachments: uploadsRoot is not a usable string — disk save disabled",
    );
  }
  if (!cfg.enabled) {
    return { process: async () => [] };
  }

  return {
    async process({ attachments, channelId }) {
      const out: AttachmentDecision[] = [];
      for (const att of attachments) {
        const safeFilename = sanitizeFilename(att.filename, cfg.filenameMaxLen);

        if (att.size > cfg.maxBytesPerMessage) {
          out.push({
            attachmentId: att.id,
            filename: safeFilename,
            decision: "rejected",
            reason: "too_large",
            size: att.size,
            category: "unknown",
          });
          continue;
        }

        const category = categorize(att);

        if (category === "archive" && !cfg.archive.include) {
          out.push({
            attachmentId: att.id,
            filename: safeFilename,
            decision: "rejected",
            reason: "archive_not_allowed",
            size: att.size,
            category,
          });
          continue;
        }
        if (category === "binary" && !cfg.binary.include) {
          out.push({
            attachmentId: att.id,
            filename: safeFilename,
            decision: "rejected",
            reason: "binary_not_allowed",
            size: att.size,
            category,
          });
          continue;
        }
        if (category === "vectorText" && !cfg.vectorText.include) {
          out.push({
            attachmentId: att.id,
            filename: safeFilename,
            decision: "rejected",
            reason: "svg_blocked",
            size: att.size,
            category,
          });
          continue;
        }

        if (category === "image") {
          if (!cfg.image.include) {
            out.push({
              attachmentId: att.id,
              filename: safeFilename,
              decision: "rejected",
              reason: "image_not_allowed",
              size: att.size,
              category,
            });
            continue;
          }
          if (att.size > cfg.image.maxBytes) {
            out.push({
              attachmentId: att.id,
              filename: safeFilename,
              decision: "rejected",
              reason: "image_too_large",
              size: att.size,
              category,
            });
            continue;
          }
          // Disk-only flow: vision pass-through was removed (the
          // model can't produce a modified image from base64 input
          // anyway). Files live at <uploadsRoot>/<channelId>/<name>
          // and the model reads them via its own `read` / bash /
          // image-editing tools. Save failure becomes a hard reject
          // surfaced to the operator — no point dispatching to pi
          // when the prompt would reference a file that isn't there.
          if (uploadsRoot === null) {
            out.push({
              attachmentId: att.id,
              filename: safeFilename,
              decision: "rejected",
              reason: "uploads_root_unavailable",
              size: att.size,
              category,
            });
            continue;
          }
          if (typeof channelId !== "string" || channelId.length === 0) {
            out.push({
              attachmentId: att.id,
              filename: safeFilename,
              decision: "rejected",
              reason: "no_channel_id",
              size: att.size,
              category,
            });
            continue;
          }
          try {
            const { bytes } = await downloadBinary(att.url, cfg.image.maxBytes, fetchImpl);
            const uploadDir = path.join(uploadsRoot, channelId);
            await fsp.mkdir(uploadDir, { recursive: true });
            const absPath = path.join(uploadDir, safeFilename);
            await fsp.writeFile(absPath, bytes);
            opts.logger.debug(
              { absPath, size: bytes.length },
              "attachments: image saved to disk",
            );
            out.push({
              attachmentId: att.id,
              filename: safeFilename,
              decision: "accepted_inline",
              size: att.size,
              category,
              inlineContent: `[image attached: ${safeFilename}]`,
              filePath: absPath,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            opts.logger.warn(
              { err: msg, attachmentId: att.id, channelId, safeFilename },
              "attachments: image save failed",
            );
            out.push({
              attachmentId: att.id,
              filename: safeFilename,
              decision: "rejected",
              reason: `save_failed: ${msg}`,
              size: att.size,
              category,
            });
          }
          continue;
        }

        if (category === "text" || category === "code") {
          const include = category === "text" ? cfg.text.include : cfg.code.include;
          if (!include) {
            out.push({
              attachmentId: att.id,
              filename: safeFilename,
              decision: "rejected",
              reason: `${category}_not_allowed`,
              size: att.size,
              category,
            });
            continue;
          }
          const limit = category === "text" ? cfg.text.maxBytes : cfg.code.maxBytes;
          try {
            if (att.size > limit) {
              const content = await downloadText(att.url, limit * 2, fetchImpl);
              const summary = headTail(content, limit);
              const redacted = redactString(summary, opts.redaction);
              out.push({
                attachmentId: att.id,
                filename: safeFilename,
                decision: "truncated_summary",
                size: att.size,
                category,
                inlineContent: `\`\`\`\n${redacted}\n\`\`\``,
              });
              continue;
            }
            const content = await downloadText(att.url, limit, fetchImpl);
            const redacted = redactString(content, opts.redaction);
            out.push({
              attachmentId: att.id,
              filename: safeFilename,
              decision: "accepted_inline",
              size: att.size,
              category,
              inlineContent: `\`\`\`\n${redacted}\n\`\`\``,
            });
          } catch (err) {
            opts.logger.warn({ err, attachmentId: att.id }, "attachment download failed");
            out.push({
              attachmentId: att.id,
              filename: safeFilename,
              decision: "rejected",
              reason: "download_failed",
              size: att.size,
              category,
            });
          }
          continue;
        }

        out.push({
          attachmentId: att.id,
          filename: safeFilename,
          decision: "rejected",
          reason: "unsupported",
          size: att.size,
          category,
        });
      }
      return out;
    },
  };
}
