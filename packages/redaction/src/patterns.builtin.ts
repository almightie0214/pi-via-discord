import type { RedactionPattern } from "./patterns.js";

/**
 * Built-in redaction patterns. The exact set + category for each entry is a
 * security invariant: weakening a `critical` pattern, removing one, or
 * downgrading a category requires a design-change request per
 * docs/12-redaction-spec.md §9.
 */
export const builtinPatterns: readonly RedactionPattern[] = [
  // ── critical: token / API key. Triggers `onCritical` policy on match ──
  {
    id: "builtin:discord-bot-token",
    category: "critical",
    description: "Discord bot token",
    kind: "regex",
    regex: /[MN][A-Za-z\d]{23}\.[\w-]{6}\.[\w-]{27,}/,
  },
  {
    id: "builtin:anthropic-api-key",
    category: "critical",
    description: "Anthropic API key",
    kind: "regex",
    regex: /sk-ant-[a-zA-Z0-9_-]{20,}/,
  },
  {
    id: "builtin:openai-api-key",
    category: "critical",
    description: "OpenAI API key",
    kind: "regex",
    regex: /sk-(?:proj-|svcacct-|admin-|None-)?[A-Za-z0-9_-]{20,}/,
  },
  {
    id: "builtin:google-api-key",
    category: "critical",
    description: "Google API key",
    kind: "regex",
    regex: /AIza[0-9A-Za-z_-]{35}/,
  },
  {
    id: "builtin:aws-access-key-id",
    category: "critical",
    description: "AWS access key ID",
    kind: "regex",
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA|ANPA|ANVA|AROA|APKA|AIDA)[0-9A-Z]{16}\b/,
  },
  {
    id: "builtin:aws-secret-access-key",
    category: "critical",
    description: "AWS secret access key (context-required)",
    kind: "entropy",
    contextRegex: /aws[_-]?secret[_-]?access[_-]?key/i,
    valueRegex: /['"]?([A-Za-z0-9/+=]{40})['"]?/,
    minEntropy: 4.5,
    minLength: 40,
  },
  {
    id: "builtin:github-pat",
    category: "critical",
    description: "GitHub personal access token",
    kind: "regex",
    regex: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59})\b/,
  },
  {
    id: "builtin:github-app-token",
    category: "critical",
    description: "GitHub app installation token",
    kind: "regex",
    regex: /\bghs_[A-Za-z0-9]{36}\b/,
  },
  {
    id: "builtin:slack-bot-token",
    category: "critical",
    description: "Slack bot/user/refresh token",
    kind: "regex",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },

  // ── multi-line: PEM blocks ──
  {
    id: "builtin:pem-private-key",
    category: "critical",
    description: "PEM-encoded private key",
    kind: "multiline",
    startMarker: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
    endMarker: /-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
    maxLines: 200,
  },
  {
    id: "builtin:pem-certificate",
    category: "high",
    description: "PEM certificate (potentially sensitive)",
    kind: "multiline",
    startMarker: /-----BEGIN CERTIFICATE-----/,
    endMarker: /-----END CERTIFICATE-----/,
    maxLines: 200,
  },

  // ── high: token-shaped but harder to be certain ──
  {
    id: "builtin:jwt",
    category: "high",
    description: "JWT (header.payload.signature)",
    kind: "regex",
    regex: /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/,
  },
  {
    id: "builtin:db-connection-string",
    category: "high",
    description: "DB connection string with embedded credentials",
    kind: "regex",
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb|redis|rediss|amqp|amqps):\/\/[^:\s]+:([^@\s]+)@/,
    redactGroup: 1,
  },
  {
    id: "builtin:basic-auth-url",
    category: "high",
    description: "URL with embedded credentials",
    kind: "regex",
    regex: /\bhttps?:\/\/[^:\s/]+:([^@\s]+)@[^\s]+/,
    redactGroup: 1,
  },
  {
    id: "builtin:env-style-secret",
    category: "high",
    description: "ENV-style secret assignment",
    kind: "entropy",
    contextRegex:
      /(?:PASSWORD|TOKEN|SECRET|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY)[\s]*=[\s]*/i,
    valueRegex: /['"]?([A-Za-z0-9/+=_.-]{20,})['"]?/,
    minEntropy: 3.8,
    minLength: 20,
  },
];
