// docs/11-git-worktree-spec.md §4.1.

// biome-ignore lint/suspicious/noControlCharactersInRegex: spec-defined ASCII boundary
const NON_ASCII_RE = /[^\x00-\x7f]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: spec-defined git-ref forbidden chars
const GIT_FORBIDDEN_RE = /[\x00-\x1f\x7f~^:?*[\\]/g;
const WHITESPACE_RE = /\s+/g;
const REPEAT_DASH_RE = /-+/g;
const EDGE_TRIM_RE = /^[-.]+|[-.]+$/g;
const TRAILING_DASH_RE = /-+$/;

export function normalizeBranchSlug(input: string): string {
  let s = input.toLowerCase().normalize("NFKD");
  s = s.replace(NON_ASCII_RE, "-");
  s = s.replace(GIT_FORBIDDEN_RE, "-");
  s = s.replace(WHITESPACE_RE, "-");
  s = s.replace(REPEAT_DASH_RE, "-");
  s = s.replace(EDGE_TRIM_RE, "");
  if (s === "") s = "task";
  if (s.length > 50) s = s.slice(0, 50).replace(TRAILING_DASH_RE, "");
  return s;
}

export function makeBranchName(threadId: string, slug: string): string {
  return `discord/${threadId}-${normalizeBranchSlug(slug)}`;
}
