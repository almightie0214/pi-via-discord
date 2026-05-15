// M12 P4 — pi-runner package: ship the policy extension.
//
// The policy extension is a TypeScript file pi loads via `-e <path>` (DCR-004).
// We resolve its path relative to this module so consumers (the CLI binary)
// can pass it to `JobDispatcher.policyExtensionPath` without knowing the
// install layout.

import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Absolute path to the pi-via-discord policy extension TypeScript file. Pi reads
 * the file from disk at child spawn; nothing in this package is bundled into
 * the extension itself.
 */
export const POLICY_EXTENSION_PATH = path.resolve(
  __dirname,
  "..",
  "extensions",
  "pi-via-discord-policy.ts",
);

/**
 * Absolute path to the codex_edit_image extension. Image-to-image
 * editor backed by gpt-image-2 via the Codex Responses API, reusing
 * pi's openai-codex OAuth subscription. Always loaded into every
 * spawned pi child so the model has the tool available without the
 * operator needing to `pi install` anything.
 */
export const CODEX_IMAGE_EDIT_EXTENSION_PATH = path.resolve(
  __dirname,
  "..",
  "extensions",
  "codex-image-edit.ts",
);
