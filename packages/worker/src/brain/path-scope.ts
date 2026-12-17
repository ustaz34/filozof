import { matchGlob, normalizeRepoPath } from "@agent-brain/shared";

/**
 * True when `file` is covered by `scope`: the same file, a file under the directory `scope`
 * (with or without a trailing slash: "src/auth" and "src/auth/" both cover "src/auth/x.ts"),
 * or a glob match ("src/**\/*.sql"). Used for memory related_files (#39) and dead-end scopes (#41).
 */
export function pathInScope(scope: string, file: string): boolean {
  const rawScope = normalizeRepoPath(scope);
  const f = normalizeRepoPath(file);
  if (!rawScope || !f) return false;
  if (rawScope.includes("*") || rawScope.includes("?")) return matchGlob(rawScope, f);
  const dir = rawScope.replace(/\/+$/, "");
  return f === dir || f.startsWith(`${dir}/`);
}

/** True when the two scopes overlap in either direction (a dead end on "src/db" vs an edit of "src/db/x.ts", or the reverse). */
export function scopesOverlap(a: string, b: string): boolean {
  return pathInScope(a, b) || pathInScope(b, a);
}
