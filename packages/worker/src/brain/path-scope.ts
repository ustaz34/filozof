import { normalizeRepoPath, plural, say } from "@agent-brain/shared";
import { z } from "zod";

/** Longer patterns and paths do not come from a repository. */
const MAX_PATTERN = 300;
const MAX_PATH = 1024;
const MAX_ALTERNATIVES = 16;
/** With these limits one comparison takes at most some ten thousand steps, an ordinary one a few hundred. */
const MAX_WILDCARDS = 8;

/** Steps a request may take over patterns, and of those the patterns of ONE record: none uses up the turn of another. */
export interface ScopeBudget {
  left: number;
  request?: ScopeBudget;
}
export const requestBudget = (): ScopeBudget => ({ left: 20_000_000 });
export const scopeBudget = (request?: ScopeBudget): ScopeBudget => ({ left: 1_000_000, request });
/** The record was not fully compared: the caller takes the careful side, it is not "no match". */
export const spent = (b: ScopeBudget): boolean => b.left <= 0 || (b.request !== undefined && b.request.left <= 0);
const spend = (b: ScopeBudget, steps: number): void => {
  b.left -= steps;
  if (b.request) b.request.left -= steps;
};

/** Written out once: a landing compares the same pattern with every changed file. */
const written = new Map<string, string[] | null>();
function alternatives(glob: string): string[] | null {
  let out = written.get(glob);
  if (out === undefined) {
    const all = (glob.match(/\*\*\/|\*\*|[*?]/g) ?? []).length > MAX_WILDCARDS ? null : expandBraces(glob);
    out = all && [...new Set(all)];
    if (written.size >= 500) written.clear();
    written.set(glob, out);
  }
  return out;
}

/** A pattern the way it is compared; null when it has no wildcard. */
function globOf(scope: string): string | null {
  const raw = normalizeRepoPath(scope).replace(/^\/+/, "");
  if (!/[*?]/.test(raw)) return null;
  const below = raw.endsWith("/") && !/\*\*\/+$/.test(raw);
  return raw.replace(/\/+$/, "") + (below ? "/**" : "");
}

/** Why a pattern cannot be saved; null when it can. */
export function unusableScope(scope: string): string | null {
  if (scope.length > MAX_PATTERN) return say(
    `Dosya kalıbı çok uzun (en çok ${MAX_PATTERN} karakter).`,
    `The file pattern is too long (at most ${plural(MAX_PATTERN, "character")}).`
  );
  const glob = globOf(scope);
  return glob !== null && alternatives(glob) === null
    ? say(
      `Dosya kalıbı çok karmaşık: '${scope.slice(0, 80)}' (en çok ${MAX_WILDCARDS} joker, ${MAX_ALTERNATIVES} seçenek).`,
      `The file pattern is too complex: '${scope.slice(0, 80)}' (at most ${MAX_WILDCARDS} wildcards, ${MAX_ALTERNATIVES} alternatives).`
    )
    : null;
}

/** `{a,b}` written out, nested too; null when there are too many. Unbalanced braces are literal. */
function expandBraces(pattern: string): string[] | null {
  const done: string[] = [];
  const todo = [pattern];
  while (todo.length > 0) {
    if (done.length + todo.length > MAX_ALTERNATIVES) return null;
    const p = todo.pop()!;
    let depth = 0;
    let open = -1;
    let close = -1;
    let cuts: number[] = [];
    for (let i = 0; i < p.length && close < 0; i++) {
      if (p[i] === "{") {
        if (depth++ === 0) [open, cuts] = [i, []];
      } else if (p[i] === "}" && depth > 0) {
        if (--depth === 0) close = i;
      } else if (p[i] === "," && depth === 1) cuts.push(i);
    }
    if (close < 0) {
      done.push(p);
      continue;
    }
    const ends = [open, ...cuts, close];
    for (let i = 0; i + 1 < ends.length; i++) todo.push(p.slice(0, open) + p.slice(ends[i]! + 1, ends[i + 1]) + p.slice(close + 1));
  }
  return done;
}

/**
 * `**`, `*`, `?` with the meaning they have in `matchGlob`, but walked instead of turned into a RegExp:
 * these patterns are written by agents, and a RegExp made of many stars can run for minutes.
 */
function walkGlob(pattern: string, path: string, budget: ScopeBudget): boolean {
  const tokens = pattern.match(/\*\*\/|\*\*|[^]/g) ?? [];
  spend(budget, tokens.length);
  let at = new Set<number>();
  // Entered a "**" + "/" token and has not come to the end of the directories it stands for.
  let skipping = new Set<number>();
  const reach = (set: Set<number>, i: number): void => {
    while (!set.has(i)) {
      set.add(i);
      if (i < tokens.length && (tokens[i] === "*" || tokens[i] === "**" || tokens[i] === "**/")) i++;
      else return;
    }
  };
  reach(at, 0);
  for (let c = 0; c < path.length && at.size + skipping.size > 0; c++) {
    const ch = path[c]!;
    spend(budget, 1 + at.size + skipping.size);
    if (spent(budget)) return false;
    const next = new Set<number>();
    const stillSkipping = new Set(skipping);
    for (const i of at) {
      const t = tokens[i];
      if (t === undefined) continue;
      if (t === "**/") stillSkipping.add(i);
      else if (t === "**") reach(next, i);
      else if (t === "*") ch !== "/" && reach(next, i);
      else if (t === "?" ? ch !== "/" : t === ch) reach(next, i + 1);
    }
    if (ch === "/") for (const i of stillSkipping) reach(next, i + 1);
    at = next;
    skipping = stillSkipping;
  }
  return at.has(tokens.length);
}

/**
 * How `scope` (an entry agents put in related_files / scope_paths) covers `file`; null when it does not.
 * "place": the exact path, a directory above it (with or without a trailing slash) or a glob below a named
 * directory ("src/**\/*.sql"). "kind": a glob for files anywhere ("**\/*.sql"). "all": it names nothing.
 */
export function scopeMatch(scope: string, file: string, budget: ScopeBudget = scopeBudget()): "place" | "kind" | "all" | null {
  const f = normalizeRepoPath(file);
  if (f.length > MAX_PATH) return null;
  // Saved before there were limits: nobody can say what it covers.
  const uncompared = (): null => {
    budget.left = 0;
    return null;
  };
  const rawScope = normalizeRepoPath(scope).replace(/^\/+/, "");
  // "everything but x" is not a place.
  if (!rawScope || !f || rawScope.startsWith("!")) return null;
  const glob = globOf(scope);
  if (glob === null) {
    const dir = rawScope.replace(/\/+$/, "");
    return f === dir || f.startsWith(`${dir}/`) ? "place" : null;
  }
  if (spent(budget)) return null;
  if (scope.length > MAX_PATTERN) return uncompared();
  const written = alternatives(glob);
  if (!written) return uncompared();
  const hits = written.filter((g) => walkGlob(g, f, budget));
  if (hits.length === 0) return null;
  if (hits.some((g) => !/[*?]/.test(g.split("/")[0]!))) return "place";
  return hits.some((g) => /[^*?/.]/.test(g)) ? "kind" : "all";
}

/** An entry of scope_paths, as an agent may send it. */
export const ScopePathSchema = z
  .string()
  .min(1)
  .superRefine((s, ctx) => {
    const message = unusableScope(s);
    if (message) ctx.addIssue({ code: "custom", message });
  });

/** Used for memory related_files (#39) and dead-end scopes (#41). */
export function pathInScope(scope: string, file: string, budget?: ScopeBudget): boolean {
  return scopeMatch(scope, file, budget) !== null;
}

/** True when the two scopes overlap in either direction (a dead end on "src/db" vs an edit of "src/db/x.ts", or the reverse). */
export function scopesOverlap(a: string, b: string, budget?: ScopeBudget): boolean {
  return pathInScope(a, b, budget) || pathInScope(b, a, budget);
}
