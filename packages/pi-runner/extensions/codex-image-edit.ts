// Image-to-image edit tool for pi, backed by gpt-image-2 via the
// Codex Responses API. Complements pi-codex-image-gen (which only
// generates fresh images from text) by adding an `input_image`
// alongside the text prompt so the model has the original to
// reference for "edit only this part / keep the rest" requests.
//
// Auth: reuses pi's existing openai-codex OAuth subscription. We
// pull the bearer via `ctx.modelRegistry.getApiKeyForProvider`,
// decode the JWT to extract `chatgpt_account_id`, and call
// `https://chatgpt.com/backend-api/codex/responses` with the
// `image_generation` native tool — same headers / endpoint pattern
// pi-codex-image-gen uses.
//
// Output: streams SSE, finds the `response.output_item.done` event
// of type `image_generation_call`, decodes `item.result` (base64),
// writes to disk under `saveDir` (default: same dir as the source
// image), and returns the absolute output path so the model can
// reference it in its reply.
//
// Typed loosely (any) because pi loads this file at runtime; no
// shared types with our project's TypeScript build.

// biome-ignore lint/suspicious/noExplicitAny: pi ExtensionAPI surface is external
type ExtensionAPI = any;
// biome-ignore lint/suspicious/noExplicitAny: pi ExtensionContext surface is external
type ExtensionContext = any;

const PROVIDER = "openai-codex";
const DEFAULT_MODEL = "gpt-5.5";
const ENDPOINT = "https://chatgpt.com/backend-api/codex/responses";
const JWT_AUTH_CLAIM = "https://api.openai.com/auth";

function decodeJwtAccountId(token: string): string | null {
  const parts = token.split(".");
  if (parts.length < 2 || parts[1] === undefined) return null;
  try {
    const json = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const auth = json[JWT_AUTH_CLAIM];
    if (auth !== null && typeof auth === "object") {
      const id = (auth as Record<string, unknown>).chatgpt_account_id;
      if (typeof id === "string" && id.length > 0) return id;
    }
  } catch {
    /* malformed JWT */
  }
  return null;
}

function detectMimeType(filePath: string): string {
  const path = require("node:path") as typeof import("node:path");
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/png";
}

interface CallOptions {
  readonly bearer: string;
  readonly accountId: string;
  readonly model: string;
  readonly prompt: string;
  readonly imageBase64: string;
  readonly imageMime: string;
  readonly outputFormat: "png" | "jpeg" | "webp";
  readonly signal: AbortSignal | undefined;
}

/**
 * POST to the Codex Responses endpoint and consume the SSE stream
 * until we see the image_generation_call's final output. Returns
 * the base64-encoded result.
 */
async function callCodexEdit(opts: CallOptions): Promise<string> {
  const body = {
    model: opts.model,
    store: false,
    stream: true,
    instructions:
      "You are editing or transforming an attached bitmap image. " +
      "Honor the user's edit instructions exactly and preserve every unrelated part of the original. " +
      "Output a single image via the image_generation tool.",
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: opts.prompt },
          {
            type: "input_image",
            image_url: `data:${opts.imageMime};base64,${opts.imageBase64}`,
          },
        ],
      },
    ],
    tools: [{ type: "image_generation", output_format: opts.outputFormat }],
    tool_choice: "auto",
    parallel_tool_calls: false,
    text: { verbosity: "low" },
  };

  const init: RequestInit = {
    method: "POST",
    headers: {
      Authorization: `Bearer ${opts.bearer}`,
      "chatgpt-account-id": opts.accountId,
      "content-type": "application/json",
      accept: "text/event-stream",
      originator: "pi",
      "OpenAI-Beta": "responses=experimental",
    },
    body: JSON.stringify(body),
  };
  if (opts.signal !== undefined) {
    (init as { signal?: AbortSignal }).signal = opts.signal;
  }

  const res = await fetch(ENDPOINT, init);
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`codex responses HTTP ${res.status}: ${errText.slice(0, 500)}`);
  }
  const reader = res.body?.getReader();
  if (reader === undefined || reader === null) {
    throw new Error("codex responses: no streaming body");
  }
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sepIdx = buffer.indexOf("\n\n");
    while (sepIdx >= 0) {
      const evt = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx + 2);
      for (const line of evt.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const data = line.slice(6);
        if (data === "[DONE]") continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (obj.type !== "response.output_item.done") continue;
        const item = obj.item as Record<string, unknown> | undefined;
        if (item === undefined || item.type !== "image_generation_call") continue;
        const result = item.result;
        if (typeof result === "string" && result.length > 0) {
          try {
            await reader.cancel();
          } catch {
            /* best-effort drain */
          }
          return result;
        }
      }
      sepIdx = buffer.indexOf("\n\n");
    }
  }
  throw new Error("codex responses: stream ended with no image_generation_call output");
}

export default function piCodexImageEdit(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "codex_edit_image",
    label: "Edit Image (Codex)",
    description:
      "Edit / transform an EXISTING image with gpt-image-2 via the Codex Responses API. " +
      "Takes an absolute file path to the source image plus a prompt describing the edit; " +
      "saves the result to disk and returns the absolute output path. " +
      "Use this for image-to-image work: retouching, color correction, removing artifacts, " +
      "background changes, style transfer, partial edits. " +
      "Use codex_generate_image instead when no source image is needed.",
    promptSnippet: "Edit an existing image with gpt-image-2 (image-to-image)",
    promptGuidelines: [
      "Use codex_edit_image when the user uploads or references an existing image file and wants modifications.",
      "Pass the absolute path of the source file via `imagePath` — do NOT base64-encode it in the prompt.",
      "Describe the edit precisely. Mention what should CHANGE and what should STAY THE SAME.",
      "If the user just wants a fresh image with no source reference, use codex_generate_image instead.",
    ],
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "What to change in the image. Be specific about edit + preservation.",
        },
        imagePath: {
          type: "string",
          description:
            "Absolute path to the source image file (PNG / JPEG / WebP / GIF). Relative paths are resolved against the current working directory.",
        },
        outputFormat: {
          type: "string",
          enum: ["png", "jpeg", "webp"],
          description: "Output image format. Defaults to png.",
        },
        saveDir: {
          type: "string",
          description:
            "Directory to write the output image to. Defaults to the directory containing imagePath.",
        },
        model: {
          type: "string",
          description: `Codex routing model that invokes image_generation. Defaults to ${DEFAULT_MODEL}.`,
        },
      },
      required: ["prompt", "imagePath"],
    },
    async execute(
      _toolCallId: string,
      params: {
        prompt: string;
        imagePath: string;
        outputFormat?: "png" | "jpeg" | "webp";
        saveDir?: string;
        model?: string;
      },
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: ExtensionContext,
    ) {
      const fsp = require("node:fs/promises") as typeof import("node:fs/promises");
      const nodePath = require("node:path") as typeof import("node:path");

      const outputFormat = params.outputFormat ?? "png";
      const model = params.model ?? DEFAULT_MODEL;

      const proc = (
        globalThis as { process: { cwd(): string } }
      ).process;
      const absImagePath = nodePath.isAbsolute(params.imagePath)
        ? params.imagePath
        : nodePath.resolve(proc.cwd(), params.imagePath);

      let bytes: Buffer;
      try {
        bytes = await fsp.readFile(absImagePath);
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `read failed for ${absImagePath}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            },
          ],
          isError: true,
        };
      }
      const imageBase64 = bytes.toString("base64");
      const imageMime = detectMimeType(absImagePath);

      let bearer: string;
      try {
        const got = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER);
        if (typeof got !== "string" || got.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "no openai-codex OAuth token — run /login and pick ChatGPT Plus/Pro (Codex).",
              },
            ],
            isError: true,
          };
        }
        bearer = got;
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `auth lookup failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
      const accountId = decodeJwtAccountId(bearer);
      if (accountId === null) {
        return {
          content: [
            { type: "text", text: "could not extract chatgpt_account_id from OAuth JWT" },
          ],
          isError: true,
        };
      }

      let resultBase64: string;
      try {
        resultBase64 = await callCodexEdit({
          bearer,
          accountId,
          model,
          prompt: params.prompt,
          imageBase64,
          imageMime,
          outputFormat,
          signal,
        });
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `image edit failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }

      const outDir =
        params.saveDir !== undefined && params.saveDir.length > 0
          ? params.saveDir
          : nodePath.dirname(absImagePath);
      try {
        await fsp.mkdir(outDir, { recursive: true });
      } catch {
        /* best-effort */
      }
      const baseName = nodePath.basename(absImagePath, nodePath.extname(absImagePath));
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const outName = `${baseName}.edited-${stamp}.${outputFormat}`;
      const outPath = nodePath.join(outDir, outName);
      try {
        await fsp.writeFile(outPath, Buffer.from(resultBase64, "base64"));
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `output write failed at ${outPath}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            },
          ],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `✅ Edited image saved to ${outPath} (${outputFormat}, ${bytes.length} bytes input)`,
          },
        ],
        details: { savedPath: outPath, outputFormat, sourcePath: absImagePath },
      };
    },
  });
}
