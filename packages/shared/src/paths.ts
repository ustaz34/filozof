/**
 * Repo-relative path conversion for paths that Claude Code (hooks, MCP tool
 * arguments) and the CLI may send.
 *
 * Claude Code reports `tool_input.file_path` as an absolute path of the machine
 * it runs on: `C:\Users\x\repo\src\a.ts` on Windows, `/home/user/repo/src/a.ts`
 * on Linux/cloud sessions, `/mnt/c/Users/x/repo/src/a.ts` under WSL. Everything
 * AgentBrain stores (code graph, claims, dead ends, memory `related_files`) is
 * keyed by the repo-relative POSIX path (`src/a.ts`). `toRepoRelativePath`
 * bridges the two and never returns a path that escapes the repository.
 */

export interface RepoPathOptions {
  /**
   * Absolute repository root on the machine that produced `inputPath`
   * (for hooks: the hook input `cwd` resolved to the git top level, or a configured root).
   */
  repoRoot?: string | null;
  /** Additional candidate roots (other machines / worktrees). Tried after `repoRoot`. */
  repoRoots?: ReadonlyArray<string | null | undefined>;
  /**
   * Directory name of the repository (e.g. "hadiaiai-hadiii"). Used only when no root
   * matched: everything up to and including the first path segment with this name is stripped.
   */
  repoDirName?: string | null;
  /**
   * Absolute directory a relative `inputPath` is relative to (e.g. the hook `cwd` when it is a
   * sub-directory of the repo). Without it, relative inputs are taken as already repo-relative.
   * When neither `repoRoot` nor `repoRoots` is given, `cwd` is also used as the repo root.
   */
  cwd?: string | null;
  /**
   * Compare POSIX paths case-insensitively too (macOS default volumes). Windows-style paths
   * (drive letters, UNC, WSL `/mnt/<drive>`) are always compared case-insensitively.
   */
  caseInsensitive?: boolean;
  /**
   * Strip a nested worktree prefix such as `.claude/worktrees/<name>/` from the result, so a
   * file edited in a Claude Code worktree under the repo maps to the same repo path.
   * Default: [".claude/worktrees"]. Pass [] to disable.
   */
  nestedWorktreeDirs?: ReadonlyArray<string>;
}

type Flavor = "win" | "posix";

interface AbsoluteForm {
  flavor: Flavor;
  /** "c:" for drives, "//server/share" for UNC (lower-cased for comparison), "" for POSIX. */
  prefix: string;
  segments: string[];
}

interface ParsedPath {
  kind: "absolute" | "relative" | "invalid";
  /** Absolute forms: the primary form plus WSL/MSYS drive aliases. */
  forms: AbsoluteForm[];
  /** Relative segments (kind === "relative"); `escapes` is true when `..` climbs above the start. */
  segments: string[];
  escapes: boolean;
}

const DEFAULT_NESTED_WORKTREE_DIRS = [".claude/worktrees"];

function splitSegments(rest: string): string[] {
  return rest.split("/").filter((s) => s !== "" && s !== ".");
}

/** Resolves `..` inside an absolute path; `..` at the root stays at the root (POSIX semantics). */
function resolveAbsoluteSegments(segments: string[]): string[] {
  const out: string[] = [];
  for (const seg of segments) {
    if (seg === "..") {
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return out;
}

function resolveRelativeSegments(segments: string[]): { segments: string[]; escapes: boolean } {
  const out: string[] = [];
  let escapes = false;
  for (const seg of segments) {
    if (seg === "..") {
      if (out.length === 0) {
        escapes = true;
      } else {
        out.pop();
      }
    } else {
      out.push(seg);
    }
  }
  return { segments: out, escapes };
}

function parsePath(raw: string): ParsedPath {
  const invalid: ParsedPath = { kind: "invalid", forms: [], segments: [], escapes: false };
  if (typeof raw !== "string") return invalid;
  let s = raw.trim();
  if (!s || s.includes("\0")) return invalid;
  s = s.replace(/\\/g, "/");

  // Win32 device / long-path prefixes: \\?\C:\x, \\.\C:\x, \\?\UNC\server\share\x
  if (s.startsWith("//?/") || s.startsWith("//./")) {
    s = s.slice(4);
    if (/^UNC\//i.test(s)) {
      s = "//" + s.slice(4);
    }
  }

  const driveMatch = /^([A-Za-z]):(\/|$)/.exec(s);
  if (driveMatch) {
    const segments = resolveAbsoluteSegments(splitSegments(s.slice(2)));
    return {
      kind: "absolute",
      forms: [{ flavor: "win", prefix: `${driveMatch[1]!.toLowerCase()}:`, segments }],
      segments: [],
      escapes: false
    };
  }
  if (/^[A-Za-z]:/.test(s)) {
    // Drive-relative ("C:foo") depends on a per-drive cwd we cannot know.
    return invalid;
  }

  if (s.startsWith("//") && !s.startsWith("///")) {
    const parts = s.slice(2).split("/");
    const server = parts[0];
    const share = parts[1];
    if (!server || !share) return invalid;
    const segments = resolveAbsoluteSegments(splitSegments(parts.slice(2).join("/")));
    return {
      kind: "absolute",
      forms: [{ flavor: "win", prefix: `//${server.toLowerCase()}/${share.toLowerCase()}`, segments }],
      segments: [],
      escapes: false
    };
  }

  if (s.startsWith("/")) {
    const segments = resolveAbsoluteSegments(splitSegments(s));
    const forms: AbsoluteForm[] = [{ flavor: "posix", prefix: "", segments }];
    // WSL: /mnt/c/Users/x  <->  C:\Users\x
    if (segments[0] === "mnt" && segments[1] && /^[A-Za-z]$/.test(segments[1])) {
      forms.push({ flavor: "win", prefix: `${segments[1].toLowerCase()}:`, segments: segments.slice(2) });
    } else if (segments[0] && /^[A-Za-z]$/.test(segments[0])) {
      // MSYS / Git Bash: /c/Users/x  <->  C:\Users\x (only ever compared with Windows roots)
      forms.push({ flavor: "win", prefix: `${segments[0].toLowerCase()}:`, segments: segments.slice(1) });
    }
    return { kind: "absolute", forms, segments: [], escapes: false };
  }

  if (s.startsWith("~")) {
    // Home-relative: outside any repo we can know about.
    return invalid;
  }

  const rel = resolveRelativeSegments(splitSegments(s));
  return { kind: "relative", forms: [], segments: rel.segments, escapes: rel.escapes };
}

function segEq(a: string, b: string, ci: boolean): boolean {
  return ci ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function stripRoot(input: AbsoluteForm, root: AbsoluteForm, posixCi: boolean): string[] | null {
  if (input.flavor !== root.flavor || input.prefix !== root.prefix) return null;
  const ci = input.flavor === "win" || posixCi;
  if (root.segments.length >= input.segments.length) return null;
  for (let i = 0; i < root.segments.length; i++) {
    if (!segEq(root.segments[i]!, input.segments[i]!, ci)) return null;
  }
  return input.segments.slice(root.segments.length);
}

function stripNestedWorktree(segments: string[], dirs: ReadonlyArray<string>): string[] {
  for (const dir of dirs) {
    const dirSegs = splitSegments(dir.replace(/\\/g, "/"));
    if (dirSegs.length === 0) continue;
    // needs <dir>/<name>/<at least one more segment>
    if (segments.length <= dirSegs.length + 1) continue;
    let ok = true;
    for (let i = 0; i < dirSegs.length; i++) {
      if (!segEq(dirSegs[i]!, segments[i]!, true)) {
        ok = false;
        break;
      }
    }
    if (ok) return segments.slice(dirSegs.length + 1);
  }
  return segments;
}

function finish(segments: string[], opts: RepoPathOptions): string | null {
  const dirs = opts.nestedWorktreeDirs ?? DEFAULT_NESTED_WORKTREE_DIRS;
  const out = stripNestedWorktree(segments, dirs);
  if (out.length === 0) return null;
  if (out.some((seg) => seg === ".." || seg === "." || seg === "")) return null;
  return out.join("/");
}

function absoluteToRepoRelative(parsed: ParsedPath, opts: RepoPathOptions): string | null {
  let roots = [opts.repoRoot, ...(opts.repoRoots ?? [])].filter(
    (r): r is string => typeof r === "string" && r.trim().length > 0
  );
  // With no explicit root, the cwd (e.g. hook `cwd` at the repo top level) is the root.
  if (roots.length === 0 && opts.cwd?.trim()) {
    roots = [opts.cwd];
  }
  const posixCi = Boolean(opts.caseInsensitive);

  for (const rootRaw of roots) {
    const root = parsePath(rootRaw);
    if (root.kind !== "absolute") continue;
    for (const inputForm of parsed.forms) {
      for (const rootForm of root.forms) {
        const rest = stripRoot(inputForm, rootForm, posixCi);
        if (rest) return finish(rest, opts);
      }
    }
  }

  const dirName = opts.repoDirName?.trim();
  if (dirName && !dirName.includes("/") && !dirName.includes("\\")) {
    const primary = parsed.forms[0]!;
    const ci = primary.flavor === "win" || posixCi;
    const idx = primary.segments.findIndex((seg) => segEq(seg, dirName, ci));
    if (idx >= 0 && idx < primary.segments.length - 1) {
      return finish(primary.segments.slice(idx + 1), opts);
    }
  }
  return null;
}

/**
 * Converts any path Claude Code, a hook or the CLI may send into a repo-relative POSIX path.
 *
 * - Windows absolute (`C:\…`, `c:/…`), UNC (`\\server\share\…`), `\\?\` / `\\.\` long paths,
 *   POSIX absolute, WSL `/mnt/<drive>/…` and Git Bash `/c/…` are matched against `repoRoot`
 *   (and `repoRoots`); Windows-style paths compare case-insensitively.
 * - When no root matches, strips everything up to the first segment named `repoDirName`.
 * - Relative inputs (`src/a.ts`, `./src/a.ts`, `src\\a.ts`) are taken as repo-relative, or as
 *   relative to `cwd` when given; `.`/`..` segments are resolved.
 * - Returns `null` when the path cannot be placed inside the repo (no root matched, the path
 *   is the root itself, a relative path climbs out with `..`, `~/…`, drive-relative `C:x`,
 *   empty input). It never returns an absolute path or one containing `..`.
 */
export function toRepoRelativePath(inputPath: string, opts: RepoPathOptions = {}): string | null {
  const parsed = parsePath(inputPath);
  if (parsed.kind === "invalid") return null;

  if (parsed.kind === "relative") {
    const cwd = opts.cwd?.trim();
    if (cwd) {
      const cwdParsed = parsePath(cwd);
      if (cwdParsed.kind === "absolute") {
        const joined = parsePath(`${cwd.replace(/[\\/]+$/, "")}/${inputPath.trim()}`);
        if (joined.kind === "absolute") {
          return absoluteToRepoRelative(joined, opts);
        }
        return null;
      }
    }
    if (parsed.escapes) return null;
    return finish(parsed.segments, opts);
  }

  return absoluteToRepoRelative(parsed, opts);
}

/** True for Windows drive/UNC/device paths and POSIX absolute paths (after trimming). */
export function isAbsolutePathLike(inputPath: string): boolean {
  return parsePath(inputPath).kind === "absolute";
}
