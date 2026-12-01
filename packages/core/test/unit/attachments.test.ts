import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Config } from "@pi-via-discord/config";
import { createNoopLogger } from "@pi-via-discord/observability";
import { compilePatterns } from "@pi-via-discord/redaction";
import { describe, expect, it } from "vitest";
import {
  type IncomingAttachment,
  createAttachmentProcessor,
} from "../../src/message-pipeline/index.js";

const EMPTY_PATTERNS = compilePatterns([]);

function configWith(over: Partial<Config["message"]["attachments"]> = {}): Config {
  return {
    message: {
      debounceMs: 1500,
      maxBatchMessages: 20,
      maxBatchChars: 8000,
      reactionaryShortIgnore: {
        enabled: false,
        maxLength: 6,
        patterns: [],
      },
      attachments: {
        enabled: true,
        maxBytesPerMessage: 10_000_000,
        filenameMaxLen: 100,
        image: { include: true, maxBytes: 5_000_000 },
        text: { include: true, maxBytes: 200_000 },
        code: { include: true, maxBytes: 200_000 },
        vectorText: { include: false },
        archive: { include: false },
        binary: { include: false },
        ...over,
      },
    },
  } as unknown as Config;
}

function att(over: Partial<IncomingAttachment>): IncomingAttachment {
  return {
    id: over.id ?? "a1",
    filename: over.filename ?? "file.txt",
    contentType: over.contentType ?? "text/plain",
    size: over.size ?? 100,
    url: over.url ?? "https://example.com/file.txt",
    proxyUrl: over.proxyUrl ?? "https://example.com/file.txt",
  };
}

function fakeFetch(body: string): typeof fetch {
  return async () =>
    new Response(body, {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
}

describe("AttachmentProcessor", () => {
  it("rejects an over-sized attachment", async () => {
    const p = createAttachmentProcessor({
      config: configWith(),
      redaction: EMPTY_PATTERNS,
      logger: createNoopLogger(),
    });
    const r = await p.process({
      attachments: [att({ size: 20_000_000 })],
      workspaceId: "ws",
      messageId: "m",
    });
    expect(r[0]?.decision).toBe("rejected");
    expect(r[0]?.reason).toBe("too_large");
  });

  it("classifies images and emits an inline marker", async () => {
    const uploadsRoot = await mkdtemp(path.join(tmpdir(), "pi-attachments-"));
    try {
      const p = createAttachmentProcessor({
        config: configWith(),
        redaction: EMPTY_PATTERNS,
        logger: createNoopLogger(),
        uploadsRoot,
        fetchImpl: fakeFetch("image-bytes"),
      });
      const r = await p.process({
        channelId: "channel-1",
        attachments: [
          att({
            filename: "shot.png",
            contentType: "image/png",
            size: 100_000,
          }),
        ],
        workspaceId: "ws",
        messageId: "m",
      });
      expect(r[0]?.decision).toBe("accepted_inline");
      expect(r[0]?.category).toBe("image");
      expect(r[0]?.inlineContent).toBe("[image attached: shot.png]");
      const expectedPath = path.join(uploadsRoot, "channel-1", "shot.png");
      expect(r[0]?.filePath).toBe(expectedPath);
      expect(await readFile(expectedPath, "utf8")).toBe("image-bytes");
    } finally {
      await rm(uploadsRoot, { recursive: true, force: true });
    }
  });

  it("rejects SVGs by default", async () => {
    const p = createAttachmentProcessor({
      config: configWith(),
      redaction: EMPTY_PATTERNS,
      logger: createNoopLogger(),
    });
    const r = await p.process({
      attachments: [
        att({
          filename: "icon.svg",
          contentType: "image/svg+xml",
          size: 5_000,
        }),
      ],
      workspaceId: "ws",
      messageId: "m",
    });
    expect(r[0]?.decision).toBe("rejected");
    expect(r[0]?.reason).toBe("svg_blocked");
  });

  it("rejects archives by default", async () => {
    const p = createAttachmentProcessor({
      config: configWith(),
      redaction: EMPTY_PATTERNS,
      logger: createNoopLogger(),
    });
    const r = await p.process({
      attachments: [
        att({
          filename: "stuff.zip",
          contentType: "application/zip",
          size: 100_000,
        }),
      ],
      workspaceId: "ws",
      messageId: "m",
    });
    expect(r[0]?.decision).toBe("rejected");
    expect(r[0]?.reason).toBe("archive_not_allowed");
  });

  it("downloads and inlines small text files", async () => {
    const p = createAttachmentProcessor({
      config: configWith(),
      redaction: EMPTY_PATTERNS,
      logger: createNoopLogger(),
      fetchImpl: fakeFetch("hello world"),
    });
    const r = await p.process({
      attachments: [
        att({
          filename: "note.txt",
          contentType: "text/plain",
          size: 100,
        }),
      ],
      workspaceId: "ws",
      messageId: "m",
    });
    expect(r[0]?.decision).toBe("accepted_inline");
    expect(r[0]?.inlineContent).toContain("hello world");
  });

  it("emits truncated_summary for large text files", async () => {
    const big = "a".repeat(20_000);
    const p = createAttachmentProcessor({
      config: configWith({
        text: { include: true, maxBytes: 5_000 },
      }),
      redaction: EMPTY_PATTERNS,
      logger: createNoopLogger(),
      fetchImpl: fakeFetch(big),
    });
    const r = await p.process({
      attachments: [
        att({
          filename: "log.txt",
          contentType: "text/plain",
          size: 20_000,
        }),
      ],
      workspaceId: "ws",
      messageId: "m",
    });
    expect(r[0]?.decision).toBe("truncated_summary");
    expect(r[0]?.inlineContent).toContain("[truncated");
  });

  it("returns empty when attachments are disabled", async () => {
    const p = createAttachmentProcessor({
      config: configWith({ enabled: false }),
      redaction: EMPTY_PATTERNS,
      logger: createNoopLogger(),
    });
    const r = await p.process({
      attachments: [att({})],
      workspaceId: "ws",
      messageId: "m",
    });
    expect(r).toEqual([]);
  });
});
