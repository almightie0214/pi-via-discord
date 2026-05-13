import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  CriticalRedactionBlocked,
  builtinPatterns,
  compilePatterns,
  createStreamRedactor,
} from "../../src/index.js";

const patterns = compilePatterns(builtinPatterns);

async function feedAndCollect(
  redactor: ReturnType<typeof createStreamRedactor>,
  chunks: readonly (string | Buffer)[],
): Promise<{ output: string; error: Error | null }> {
  return new Promise((resolve, reject) => {
    let output = "";
    let error: Error | null = null;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve({ output, error });
    };
    redactor.on("data", (chunk: Buffer | string) => {
      output += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    redactor.on("error", (err) => {
      error = err;
      done();
    });
    redactor.on("end", done);
    redactor.on("finish", done);
    const src = Readable.from(chunks);
    src.on("error", reject);
    src.pipe(redactor);
  });
}

function splitToChunks(text: string, size: number): Buffer[] {
  const buf = Buffer.from(text, "utf8");
  const out: Buffer[] = [];
  for (let i = 0; i < buf.length; i += size) {
    out.push(buf.subarray(i, Math.min(i + size, buf.length)));
  }
  return out;
}

describe("createStreamRedactor — chunk boundary safety", () => {
  it("produces identical output regardless of chunk size (Discord token)", async () => {
    const token = ["MTQ1NjI3NTU0OTcwNDgwMTkx", "GxJ4xL", "fakefakefakefakefakefakefake_X"].join(".");
    const input = `Some line one\ntoken=${token}\nlast line\n`;

    const r1 = createStreamRedactor({ patterns, onCritical: "redact" });
    const { output: full } = await feedAndCollect(r1, [input]);

    const r2 = createStreamRedactor({ patterns, onCritical: "redact" });
    const { output: byByte } = await feedAndCollect(r2, splitToChunks(input, 1));

    expect(full).toBe(byByte);
    expect(full).not.toContain(token);
    expect(full).toContain("[REDACTED:builtin:discord-bot-token]");
  });

  it("handles UTF-8 multi-byte boundary safely (Korean + emoji around a token)", async () => {
    const token = "ghp_1234567890ABCDEFghijklmnOPQRSTuvwxyz";
    const input = `안녕 🌟 ${token} 🎉 종료\n`;
    const r = createStreamRedactor({ patterns, onCritical: "redact" });
    // Force 3-byte chunks so multi-byte UTF-8 sequences split across boundary.
    const { output } = await feedAndCollect(r, splitToChunks(input, 3));
    expect(output).not.toContain(token);
    expect(output).toContain("안녕");
    expect(output).toContain("🌟");
    expect(output).toContain("종료");
  });

  it("PEM block split across chunks is treated as a single match", async () => {
    const pem = [
      "before",
      "-----BEGIN PRIVATE KEY-----",
      "AAAABBBBCCCCDDDD",
      "EEEEFFFFGGGGHHHH",
      "-----END PRIVATE KEY-----",
      "after",
      "",
    ].join("\n");
    const r = createStreamRedactor({ patterns, onCritical: "redact" });
    const { output } = await feedAndCollect(r, splitToChunks(pem, 7));
    expect(output).toContain("before");
    expect(output).toContain("after");
    expect(output).not.toContain("BEGIN PRIVATE KEY");
    expect(output).not.toContain("AAAABBBB");
    expect(output).toContain("[REDACTED:builtin:pem-private-key]");
  });
});

describe("createStreamRedactor — onCritical: 'block'", () => {
  it("emits an error and stops on critical pattern", async () => {
    const token = ["MTQ1NjI3NTU0OTcwNDgwMTkx", "GxJ4xL", "fakefakefakefakefakefakefake_X"].join(".");
    const r = createStreamRedactor({ patterns, onCritical: "block" });
    const { error } = await feedAndCollect(r, [`leak: ${token}\n`]);
    expect(error).toBeInstanceOf(CriticalRedactionBlocked);
    expect(r.stats().blockedCount).toBeGreaterThanOrEqual(1);
  });
});

describe("createStreamRedactor — stats", () => {
  it("counts matches and total bytes", async () => {
    const r = createStreamRedactor({ patterns, onCritical: "redact" });
    const input =
      "ghp_1234567890ABCDEFghijklmnOPQRSTuvwxyz\nplain line\nghs_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n";
    const { output } = await feedAndCollect(r, [input]);
    const stats = r.stats();
    expect(stats.matchCount).toBe(2);
    expect(stats.byCategory.critical).toBe(2);
    expect(stats.totalIn).toBeGreaterThan(0);
    expect(stats.totalOut).toBeGreaterThan(0);
    expect(output).not.toContain("ghp_");
    expect(output).not.toContain("ghs_");
  });
});

describe("createStreamRedactor — flush handles unclosed multi-line", () => {
  it("emits placeholder for an unclosed PEM block at end of stream", async () => {
    const input = "-----BEGIN PRIVATE KEY-----\nAAAABBBB\n"; // no END
    const r = createStreamRedactor({ patterns, onCritical: "redact" });
    const { output } = await feedAndCollect(r, [input]);
    expect(output).toContain("(unclosed)");
    expect(output).not.toContain("AAAABBBB");
    // Sanity: ensure no race condition keeps things buffered
    await sleep(10);
  });
});
