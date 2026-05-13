import { describe, expect, it } from "vitest";
import {
  CriticalRedactionBlocked,
  builtinPatterns,
  compilePatterns,
  redactString,
  redactStringDetailed,
} from "../../src/index.js";

const patterns = compilePatterns(builtinPatterns);

describe("redactString — critical patterns throw by default", () => {
  it("throws CriticalRedactionBlocked on Discord bot token", () => {
    const token = ["MTQ1NjI3NTU0OTcwNDgwMTkx", "GxJ4xL", "fakefakefakefakefakefakefake_X"].join(".");
    expect(() => redactString(`token=${token}`, patterns)).toThrow(CriticalRedactionBlocked);
  });

  it("throws on Anthropic key", () => {
    const key = "sk-ant-api03-fakekey1234567890abcdefghijklmn";
    expect(() => redactString(key, patterns)).toThrow(CriticalRedactionBlocked);
  });

  it("throws on OpenAI key (new format)", () => {
    const key = "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz";
    expect(() => redactString(key, patterns)).toThrow(CriticalRedactionBlocked);
  });

  it("throws on AWS access key id", () => {
    expect(() => redactString("AKIAIOSFODNN7EXAMPLE", patterns)).toThrow(CriticalRedactionBlocked);
  });

  it("throws on GitHub PAT", () => {
    expect(() => redactString("ghp_1234567890ABCDEFghijklmnOPQRSTuvwxyz", patterns)).toThrow(
      CriticalRedactionBlocked,
    );
  });
});

describe("redactStringDetailed — onCritical: 'redact'", () => {
  it("masks Discord token with placeholder and reports a match", () => {
    const token = ["MTQ1NjI3NTU0OTcwNDgwMTkx", "GxJ4xL", "fakefakefakefakefakefakefake_X"].join(".");
    const result = redactStringDetailed(`token=${token}`, patterns, {
      onCritical: "redact",
    });
    expect(result.output).not.toContain(token);
    expect(result.output).toContain("[REDACTED:builtin:discord-bot-token]");
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]?.patternId).toBe("builtin:discord-bot-token");
    expect(result.blocked).toBe(false);
  });

  it("masks JWT (high category)", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const result = redactStringDetailed(`Authorization: Bearer ${jwt}`, patterns);
    expect(result.output).toContain("[REDACTED:builtin:jwt]");
    expect(result.output).not.toContain(jwt);
  });

  it("masks only the password segment of a DB connection string", () => {
    const url = "postgres://user:supersecretpassword@db.example.com:5432/mydb";
    const result = redactStringDetailed(`DATABASE_URL=${url}`, patterns);
    expect(result.output).toContain("user:");
    expect(result.output).not.toContain("supersecretpassword");
    expect(result.output).toContain("db.example.com");
  });

  it("masks an ENV-style entropy secret", () => {
    const result = redactStringDetailed(
      "MY_API_KEY=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
      patterns,
    );
    expect(result.output).not.toContain("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789");
    expect(result.matches.some((m) => m.patternId === "builtin:env-style-secret")).toBe(true);
  });

  it("does not redact a low-entropy 'password' value", () => {
    const result = redactStringDetailed("PASSWORD=aaaaaaaaaaaaaaaaaaaaaa", patterns);
    // Repeating 'a' has near-zero entropy and should not trip env-style
    // entropy detector.
    expect(result.output).toContain("aaaaaaaaaaaaaaaaaaaaaa");
  });

  it("redacts PEM private key block as a single placeholder", () => {
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const result = redactStringDetailed(`secret:\n${pem}\nafter`, patterns, {
      onCritical: "redact",
    });
    expect(result.output).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(result.output).not.toContain("xxxxxxxx");
    expect(result.output).toContain("[REDACTED:builtin:pem-private-key]");
    expect(result.output).toContain("after");
  });

  it("flags unclosed PEM block at EOF with `(unclosed)` suffix", () => {
    const pem = [
      "-----BEGIN PRIVATE KEY-----",
      "Mxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      // missing END marker
    ].join("\n");
    const result = redactStringDetailed(pem, patterns, {
      onCritical: "redact",
    });
    expect(result.output).toContain("(unclosed)");
    expect(result.output).not.toContain("BEGIN PRIVATE KEY");
  });

  it("passes through text with no patterns matched", () => {
    const result = redactStringDetailed("just an ordinary log line\n", patterns);
    expect(result.output).toBe("just an ordinary log line\n");
    expect(result.matches).toHaveLength(0);
  });
});
