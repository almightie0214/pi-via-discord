// docs/04-project-binding-spec.md §3.3.
//
// HTTPS and SSH variants of the same repo are deliberately kept separate so
// the user can declare which protocol the project tracks. Host casing and a
// few common cosmetics are normalized.

export function normalizeOriginUrl(raw: string): string {
  let s = raw.trim();
  s = s.replace(/\.git$/i, "");
  s = s.replace(/\/+$/, "");

  // SSH alias: git@host:user/repo → ssh://git@host/user/repo
  const sshMatch = /^([^@:]+@)([^:/]+):(.+)$/.exec(s);
  if (sshMatch !== null) {
    s = `ssh://${sshMatch[1] ?? ""}${sshMatch[2] ?? ""}/${sshMatch[3] ?? ""}`;
  }

  // Lowercase host for protocol://host/path forms.
  const protoMatch = /^([a-z]+:\/\/)([^/]+)(\/.*)$/i.exec(s);
  if (protoMatch !== null) {
    s = `${(protoMatch[1] ?? "").toLowerCase()}${(protoMatch[2] ?? "").toLowerCase()}${protoMatch[3] ?? ""}`;
  }

  return s;
}
