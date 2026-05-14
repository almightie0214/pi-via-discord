// docs/08-approval-spec.md §4.8 — pi-via-discord policy extension.
//
// This file is loaded by pi (NOT by our typechecker) via:
//   pi --mode rpc --no-extensions --extension <path-to-this-file> ...
//
// It runs INSIDE the pi child process. Each tool call by the LLM passes
// through the `tool_call` hook below. The hook:
//   1. Reads workspace context from PI_VIA_DISCORD_* env vars our parent injects.
//   2. Builds a metadata object describing the tool call.
//   3. Calls `ctx.ui.confirm(title, JSON.stringify(meta))`, which pi forwards
//      to the parent as `extension_ui_request` (method=confirm) over RPC.
//   4. The parent's `ApprovalService.handleExtensionUiRequest` (M9 + M11 DV-003
//      fingerprint re-check) decides; the response comes back as a boolean.
//   5. On `false` we return `{ block: true, reason }` so pi refuses the tool.
//
// The meta payload is encoded in the message body as JSON. This is robust
// regardless of whether pi forwards extra options on `ctx.ui.confirm`; the
// parent always has access to the message string per pi's RPC spec.
//
// DV-003 (TOCTOU re-check): the meta payload always reflects the CURRENT
// `event.input` (which pi makes mutable). If a previously approved row's
// fingerprint differs from the current args' fingerprint, the parent's
// `createFingerprintVerifier` (@pi-via-discord/core M11) supersedes the stale
// row and denies the request — the trigger lives in this file because the
// extension is the only path that runs immediately before the tool executes.
//
// Typing: this file is type-checked by pi at load time, not by our project.
// We use `any` / `unknown` here to avoid depending on `@earendil-works/pi-coding-agent`
// at our package level. See the `tsconfig.build.json` exclude in the
// `pi-runner` package.

// biome-ignore lint/suspicious/noExplicitAny: pi ExtensionAPI surface is external
type ExtensionAPI = any;
// biome-ignore lint/suspicious/noExplicitAny: pi ExtensionContext surface is external
type ExtensionContext = any;
// biome-ignore lint/suspicious/noExplicitAny: pi ToolCallEvent surface is external
type ToolCallEvent = any;

interface PiDiscordMeta {
  readonly tool: string;
  readonly toolCallId: string;
  readonly args: unknown;
  readonly workspaceId: string;
  readonly jobId: string;
  readonly requestedBy: string;
  readonly protectedBranches: readonly string[];
}

function readEnv(name: string): string {
  // biome-ignore lint/style/noNonNullAssertion: env presence is the parent's contract
  return (globalThis as { process: { env: Record<string, string | undefined> } }).process.env[
    name
  ]!;
}

function readProtectedBranches(): readonly string[] {
  const raw = (
    globalThis as { process: { env: Record<string, string | undefined> } }
  ).process.env.PI_VIA_DISCORD_PROTECTED_BRANCHES;
  if (raw === undefined || raw === "") return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    if (Array.isArray(arr)) {
      return arr.filter((x): x is string => typeof x === "string");
    }
    return [];
  } catch {
    return [];
  }
}

let toolsDumped = false;

export default function piDiscordPolicy(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (_event: unknown, _ctx: ExtensionContext): undefined => {
    if (toolsDumped) return undefined;
    toolsDumped = true;
    try {
      const tools = pi.getAllTools?.();
      if (!Array.isArray(tools)) return undefined;
      const proc = (
        globalThis as {
          process: { stderr: { write(s: string): void }; env: Record<string, string | undefined> };
        }
      ).process;
      const counts = new Map<string, number>();
      const lines: string[] = [];
      for (const t of tools) {
        const tt = t as { name?: unknown; description?: unknown };
        const name = typeof tt.name === "string" ? tt.name : "?";
        counts.set(name, (counts.get(name) ?? 0) + 1);
        const desc = typeof tt.description === "string" ? tt.description.slice(0, 60) : "";
        lines.push(`${name}\t${desc}`);
      }
      const dupes = [...counts.entries()].filter(([, n]) => n > 1);
      proc.stderr.write(
        `[pi-via-discord policy] tools=${tools.length} unique=${counts.size} dupes=${dupes.length}\n`,
      );
      if (dupes.length > 0) {
        proc.stderr.write(`[pi-via-discord policy] DUPLICATES: ${JSON.stringify(dupes)}\n`);
      }
      // Full dump to a file the operator can `cat` — stderr preview is
      // clipped to 500 chars by the parent's logger.
      const home =
        proc.env.HOME ?? proc.env.USERPROFILE ?? proc.env.TEMP ?? proc.env.TMP ?? ".";
      const fs = require("node:fs") as typeof import("node:fs");
      const path = require("node:path") as typeof import("node:path");
      const outPath = path.join(home, "pi-via-discord-tools.txt");
      const banner = `# pi-via-discord tool dump @ ${new Date().toISOString()}\n`;
      const body =
        `# tools=${tools.length} unique=${counts.size} dupes=${dupes.length}\n` +
        `# duplicates: ${JSON.stringify(dupes)}\n\n` +
        lines.sort().join("\n") +
        "\n";
      fs.writeFileSync(outPath, banner + body, "utf8");
      proc.stderr.write(`[pi-via-discord policy] full dump: ${outPath}\n`);
    } catch (err) {
      const proc = (globalThis as { process: { stderr: { write(s: string): void } } }).process;
      proc.stderr.write(
        `[pi-via-discord policy] dump failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
    return undefined;
  });

  pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext): Promise<
    | { block: true; reason: string }
    | undefined
  > => {
    const workspaceId = readEnv("PI_VIA_DISCORD_WORKSPACE_ID");
    const jobId = readEnv("PI_VIA_DISCORD_JOB_ID");
    const requestedBy = readEnv("PI_VIA_DISCORD_REQUESTED_BY");

    const meta: PiDiscordMeta = {
      tool: event.toolName,
      toolCallId: event.toolCallId,
      args: event.input,
      workspaceId,
      jobId,
      requestedBy,
      protectedBranches: readProtectedBranches(),
    };

    // Confirm round-trip. The parent's ApprovalService:
    //   - auto-approves low-risk tools without prompting the user
    //   - asks the user for medium/high/critical (button-based)
    //   - DV-003: re-computes fingerprint against any existing approved row
    //     and supersedes/denies on mismatch (TOCTOU)
    let proceed: boolean;
    try {
      proceed = await ctx.ui.confirm(`pi-via-discord: ${meta.tool}`, JSON.stringify(meta));
    } catch (err) {
      // RPC dropped, parent disconnected — fail-closed.
      return {
        block: true,
        reason: `pi-via-discord parent unreachable: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }

    if (proceed !== true) {
      return { block: true, reason: "pi-via-discord: approval declined" };
    }
    return undefined;
  });

  pi.on("session_start", (_event: unknown, ctx: ExtensionContext): void => {
    // Tell the parent we're loaded. The status line is fire-and-forget per
    // DCR-005; the parent's reply renderer will surface it appropriately.
    try {
      ctx.ui.setStatus?.("pi-via-discord", "policy extension loaded");
    } catch {
      // ctx.ui.setStatus is optional; ignore if pi changed the API surface.
    }

    // Tool list diagnostic lives in `before_agent_start` (above) — by then a
    // job is active so the workspace pool forwards stderr to pm2 logs.
    // Dumping here would fire before activeJob is set and get suppressed.
  });
}
