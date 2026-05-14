// M12 P4 — policy extension presence + shape test.
//
// We can't unit-test the extension's runtime behavior here (it depends on
// pi's `ExtensionAPI` and process.env injected by the parent). What we CAN
// verify is that the shipped file exists at the path our package exports,
// is syntactically valid TypeScript, and exports a default function.

import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import { POLICY_EXTENSION_PATH } from "../../src/index.js";

describe("pi-runner policy extension", () => {
  it("POLICY_EXTENSION_PATH resolves to an existing file", () => {
    expect(fs.existsSync(POLICY_EXTENSION_PATH)).toBe(true);
  });

  it("file ends with .ts and contains an export default function", () => {
    expect(POLICY_EXTENSION_PATH.endsWith(".ts")).toBe(true);
    const src = fs.readFileSync(POLICY_EXTENSION_PATH, "utf8");
    expect(src).toMatch(/export default function/);
  });

  it("file hooks tool_call and session_start lifecycle events", () => {
    const src = fs.readFileSync(POLICY_EXTENSION_PATH, "utf8");
    expect(src).toMatch(/pi\.on\(\s*["']tool_call["']/);
    expect(src).toMatch(/pi\.on\(\s*["']session_start["']/);
  });

  it("encodes meta as JSON in the confirm message body (P4 design)", () => {
    const src = fs.readFileSync(POLICY_EXTENSION_PATH, "utf8");
    expect(src).toMatch(/JSON\.stringify\(meta\)/);
  });

  it("returns {block: true} on declined approval (fail-closed)", () => {
    const src = fs.readFileSync(POLICY_EXTENSION_PATH, "utf8");
    expect(src).toMatch(/block:\s*true/);
  });

  it("reads PI_VIA_DISCORD_* env vars (parent injects workspace context)", () => {
    const src = fs.readFileSync(POLICY_EXTENSION_PATH, "utf8");
    expect(src).toMatch(/PI_VIA_DISCORD_WORKSPACE_ID/);
    expect(src).toMatch(/PI_VIA_DISCORD_JOB_ID/);
    expect(src).toMatch(/PI_VIA_DISCORD_REQUESTED_BY/);
  });
});
