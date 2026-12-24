import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { secretsInPatch, plural, say } from "@agent-brain/shared";
import { onInterrupt } from "./resources.js";

/**
 * Upper bound for buffered git output. Node's execFileSync/execFile default `maxBuffer` is 1 MiB
 * (https://nodejs.org/api/child_process.html#child_processexecfilesyncfile-args-options); a larger
 * output kills the child with ENOBUFS. Diffs of real repos (lockfiles, binary patches) exceed that,
 * so git calls get 1 GiB. A failure still throws (it is never swallowed into an empty string).
 */
export const GIT_MAX_BUFFER = 1024 * 1024 * 1024;

export class GitCommandError extends Error {
  constructor(
    public readonly args: string[],
    public readonly exitCode: number | null,
    public readonly stderr: string,
    public readonly stdout: string
  ) {
    const detail = (stderr || stdout).trim();
    super(say(
      `git ${args.join(" ")} başarısız oldu (exit=${exitCode ?? "?"})${detail ? `:\n${detail}` : ""}`,
      `git ${args.join(" ")} failed (exit=${exitCode ?? "?"})${detail ? `:\n${detail}` : ""}`
    ));
    this.name = "GitCommandError";
  }
}

export interface GitRunOptions {
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  /** Kills git after this long. Commands that talk to the remote have a limit of their own. */
  timeoutMs?: number;
}

/** A push also runs the repository's pre-push hook, which may test. */
const NETWORK_TIMEOUT_MS: Record<string, number> = { fetch: 5 * 60_000, "ls-remote": 60_000, pull: 5 * 60_000, push: 20 * 60_000 };

/** A dead connection or a password prompt nobody sees must not hold the landing queue for ever. */
function limits(args: string[], options: GitRunOptions): { timeoutMs: number | undefined; env: NodeJS.ProcessEnv } {
  const network = NETWORK_TIMEOUT_MS[args[0] ?? ""];
  const env = options.env ?? process.env;
  return { timeoutMs: options.timeoutMs ?? network, env: network ? { GIT_TERMINAL_PROMPT: "0", ...env } : env };
}

function timeoutError(args: string[], timeoutMs: number): GitCommandError {
  return new GitCommandError(args, null, say(
    `${Math.round(timeoutMs / 1000)} sn içinde bitmedi, durduruldu (bağlantı kopuk ya da git parola bekliyor olabilir)`,
    `not finished after ${Math.round(timeoutMs / 1000)} s, stopped (the connection may be down, or git may be waiting for a password)`
  ), "");
}

function toGitError(args: string[], err: unknown): Error {
  const e = err as { status?: number | null; stderr?: Buffer | string; stdout?: Buffer | string; code?: string; message?: string };
  if (e && e.code === "ENOBUFS") {
    return new Error(say(
      `git ${args.join(" ")} çıktısı ${GIT_MAX_BUFFER} byte sınırını aştı.`,
      `the output of git ${args.join(" ")} is over the limit of ${GIT_MAX_BUFFER} bytes.`
    ));
  }
  if (e && (e.stderr !== undefined || e.status !== undefined)) {
    return new GitCommandError(args, e.status ?? null, String(e.stderr ?? ""), String(e.stdout ?? ""));
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * For everything this command starts. Started by a hook it has no console, and Windows then opens a new
 * terminal window for each child. In a terminal nothing is hidden: git may have to ask for a password there.
 */
export const noWindow = { windowsHide: ![process.stdin, process.stdout, process.stderr].some((s) => s.isTTY) };

/**
 * Runs git and returns stdout as raw bytes: never trimmed, never re-encoded.
 * Use this for anything that is data (diffs, patches, file lists with -z).
 */
export function runGitRaw(args: string[], cwd: string = process.cwd(), options: GitRunOptions = {}): Buffer {
  const { timeoutMs, env } = limits(args, options);
  try {
    return execFileSync("git", args, {
      ...noWindow,
      cwd,
      env,
      timeout: timeoutMs,
      input: options.input,
      maxBuffer: GIT_MAX_BUFFER,
      stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"]
    });
  } catch (err) {
    if (timeoutMs && (err as { code?: string }).code === "ETIMEDOUT") throw timeoutError(args, timeoutMs);
    throw toGitError(args, err);
  }
}

/**
 * Runs git and returns trimmed UTF-8 stdout. ONLY for single-value outputs (sha, branch name, toplevel);
 * patches/diffs must use runGitRaw (trimming the last newline corrupts a patch).
 */
export function runGit(args: string[], cwd: string = process.cwd(), options: GitRunOptions = {}): string {
  return runGitRaw(args, cwd, options).toString("utf8").trim();
}

export function tryRunGit(args: string[], cwd: string = process.cwd(), options: GitRunOptions = {}): string | null {
  try {
    return runGit(args, cwd, options);
  } catch {
    return null;
  }
}

/**
 * Async git (does not block the event loop, so landing-token renew timers keep running
 * during long fetch/rebase/push and pre-push hooks). Output is streamed into memory with the same cap.
 */
export function runGitAsync(
  args: string[],
  cwd: string = process.cwd(),
  options: GitRunOptions = {}
): Promise<string> {
  const { timeoutMs, env } = limits(args, options);
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const child = execFile(
      "git",
      args,
      // A group of its own (POSIX), so that the limit also ends git's transport helper and hooks.
      { ...noWindow, cwd, env, maxBuffer: GIT_MAX_BUFFER, encoding: "utf8", ...(timeoutMs ? { detached: process.platform !== "win32" } : {}) } as { encoding: "utf8" },
      (err, stdout, stderr) => {
        clearTimeout(timer);
        if (timedOut) return;
        if (err) {
          const code = (err as { code?: unknown }).code;
          reject(
            code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
              ? new Error(say(
                `git ${args.join(" ")} çıktısı ${GIT_MAX_BUFFER} byte sınırını aştı.`,
                `the output of git ${args.join(" ")} is over the limit of ${GIT_MAX_BUFFER} bytes.`
              ))
              : new GitCommandError(args, typeof code === "number" ? code : null, String(stderr ?? ""), String(stdout ?? ""))
          );
          return;
        }
        resolve(String(stdout));
      }
    );
    if (timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killTree(child.pid);
        // Not left to the callback: something that survived could keep the output open.
        reject(timeoutError(args, timeoutMs));
      }, timeoutMs);
    }
  });
}

/** Splits NUL-separated git output (`-z`) into paths. Paths are returned verbatim (UTF-8, no quoting). */
export function splitNul(buf: Buffer | string): string[] {
  return String(buf)
    .split("\0")
    .filter((p) => p.length > 0);
}

/** Directory with local Trunkmates state (caches, credentials). Never committed, never put in a patch. */
export const LOCAL_STATE_DIR = ".agent-brain-local";

export function isLocalStatePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return norm === LOCAL_STATE_DIR || norm.startsWith(`${LOCAL_STATE_DIR}/`);
}

/**
 * Ensures `.agent-brain-local/` is listed in the repo's .gitignore (creates the file if missing).
 * Idempotent: recognises `.agent-brain-local`, `/.agent-brain-local/` etc. Keeps the file's EOL style.
 */
export function ensureLocalStateGitignored(root: string): { path: string; changed: boolean } {
  const gitignorePath = path.join(root, ".gitignore");
  const existing = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, "utf8") : "";
  const already = existing
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^\//, "").replace(/\/\**$/, "").replace(/\/$/, ""))
    .some((l) => l === LOCAL_STATE_DIR);
  if (already) return { path: gitignorePath, changed: false };
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const prefix = existing.length === 0 ? "" : existing.endsWith("\n") ? eol : eol + eol;
  const block = say(
    `# Trunkmates yerel durumu (önbellek, kimlik bilgileri) — commit'lenmez${eol}${LOCAL_STATE_DIR}/${eol}`,
    `# local state of Trunkmates (cache, credentials) — never committed${eol}${LOCAL_STATE_DIR}/${eol}`
  );
  fs.writeFileSync(gitignorePath, existing + prefix + block, "utf8");
  return { path: gitignorePath, changed: true };
}

/** True when git ignores files inside `.agent-brain-local/` (git check-ignore exits 0 when ignored). */
export function isLocalStateGitignored(root: string): boolean {
  try {
    runGitRaw(["check-ignore", "-q", "--", `${LOCAL_STATE_DIR}/credentials.json`], root);
    return true;
  } catch {
    return false;
  }
}

/**
 * Paths with uncommitted changes (`git status --porcelain=v1 -z`), excluding `.agent-brain-local/`,
 * so local Trunkmates caches never make the tree "dirty" for land.
 */
export function getDirtyPaths(cwd: string = process.cwd()): string[] {
  const entries = splitNul(runGitRaw(["status", "--porcelain=v1", "-z", "--untracked-files=all"], cwd));
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const status = entry.slice(0, 2);
    paths.push(entry.slice(3));
    // rename/copy entries are followed by the original path as a separate NUL field
    if (status.includes("R") || status.includes("C")) i++;
  }
  return paths.filter((p) => !isLocalStatePath(p));
}

export function getRepoRoot(cwd: string = process.cwd()): string {
  return runGit(["rev-parse", "--show-toplevel"], cwd);
}

export function getCurrentBranch(cwd: string = process.cwd()): string {
  return tryRunGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd) ?? "HEAD";
}

export function getHeadSha(cwd: string = process.cwd()): string {
  return runGit(["rev-parse", "HEAD"], cwd);
}

const lines = (text: string | null): string[] => (text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const remotes = (cwd: string): string[] => lines(tryRunGit(["remote"], cwd));

export function hasOriginRemote(cwd: string = process.cwd()): boolean {
  return remotes(cwd).includes("origin");
}

/** The main branch is looked for on `origin`; under another name every branch looks like it changed nothing. */
export function remoteProblem(cwd: string = process.cwd()): string | null {
  const names = remotes(cwd);
  if (names.length === 0 || names.includes("origin")) return null;
  return say(
    `Bu depoda 'origin' adlı uzak depo yok, yalnız ${names.map((n) => `'${n}'`).join(", ")} var; Trunkmates ana dalı origin'de arar. İnişlerin gideceği uzak depoyu yeniden adlandırın: git remote rename ${names.length === 1 ? names[0] : "<ad>"} origin`,
    `This repository has no remote named 'origin', only ${names.map((n) => `'${n}'`).join(", ")}; Trunkmates looks for the main branch on origin. Rename the remote that landings should go to: git remote rename ${names.length === 1 ? names[0] : "<ad>"} origin`
  );
}

/** The branch work lands on: what origin says, else the one of main/master that exists, else this one. */
export function detectDefaultBranch(cwd: string = process.cwd()): string {
  const head = tryRunGit(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], cwd);
  if (head?.startsWith("origin/")) return head.slice("origin/".length);
  const prefixes = hasOriginRemote(cwd) ? ["refs/remotes/origin/", "refs/heads/"] : ["refs/heads/"];
  for (const prefix of prefixes) {
    for (const name of ["main", "master", "trunk", "develop"]) {
      if (tryRunGit(["rev-parse", "--verify", "--quiet", prefix + name], cwd)) return name;
    }
  }
  return tryRunGit(["symbolic-ref", "--short", "-q", "HEAD"], cwd) || "main";
}

/** What is wrong with the configured branch, or null. Without it every comparison would find no change. */
export function defaultBranchProblem(defaultBranch: string, cwd: string = process.cwd()): string | null {
  if (!tryRunGit(["rev-parse", "--verify", "--quiet", "HEAD"], cwd)) return null; // nothing committed yet
  const ref = hasOriginRemote(cwd) ? `origin/${defaultBranch}` : defaultBranch;
  const found = () => tryRunGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
  if (found()) return null;
  if (hasOriginRemote(cwd)) {
    tryRunGit(["fetch", "--end-of-options", "origin", defaultBranch], cwd);
    if (found()) return null;
  }
  const real = detectDefaultBranch(cwd);
  return say(
    `'${ref}' dalı yok (.agent-brain.json → defaultBranch).${real !== defaultBranch ? ` Bu deponun ana dalı '${real}' görünüyor: trunkmates init --branch ${real}` : " Dalı önce origin'e gönderin ya da defaultBranch'i düzeltin."}`,
    `There is no branch '${ref}' (.agent-brain.json → defaultBranch).${real !== defaultBranch ? ` The main branch of this repository seems to be '${real}': trunkmates init --branch ${real}` : " Push the branch to origin first, or fix defaultBranch."}`
  );
}

export function getOriginMainSha(
  defaultBranch: string,
  cwd: string = process.cwd(),
  fetchFirst = true
): string | null {
  if (!hasOriginRemote(cwd)) {
    return null;
  }
  if (fetchFirst) {
    tryRunGit(["fetch", "--end-of-options", "origin", defaultBranch], cwd);
  }
  return tryRunGit(["rev-parse", `origin/${defaultBranch}`], cwd);
}

export function getBaseMainSha(defaultBranch: string, cwd: string = process.cwd()): string {
  if (hasOriginRemote(cwd)) {
    const mergeBase = tryRunGit(["merge-base", `origin/${defaultBranch}`, "HEAD"], cwd);
    if (mergeBase) return mergeBase;
    const originRef = tryRunGit(["rev-parse", `origin/${defaultBranch}`], cwd);
    if (originRef) return originRef;
  }
  const localBase = tryRunGit(["merge-base", defaultBranch, "HEAD"], cwd);
  if (localBase) return localBase;
  return getHeadSha(cwd);
}

export function getChangedFilesAgainstBase(
  defaultBranch: string,
  cwd: string = process.cwd()
): string[] {
  cwd = getRepoRoot(cwd); // ls-files paths are cwd-relative; keep everything root-relative
  const files = new Set<string>();
  const ref = hasOriginRemote(cwd) ? `origin/${defaultBranch}` : defaultBranch;
  const add = (buf: Buffer) => {
    for (const p of splitNul(buf)) if (!isLocalStatePath(p)) files.add(p);
  };

  // -z: paths verbatim (Turkish names are not octal-quoted)
  if (tryRunGit(["rev-parse", "--verify", "--quiet", ref], cwd)) {
    add(runGitRaw(["diff", "--name-only", "-z", `${ref}...HEAD`], cwd));
  }
  if (tryRunGit(["rev-parse", "--verify", "--quiet", "HEAD"], cwd)) {
    add(runGitRaw(["diff", "--name-only", "-z", "HEAD"], cwd));
  }
  add(runGitRaw(["ls-files", "-z", "--others", "--exclude-standard"], cwd));

  return Array.from(files).sort();
}

/** Lockfiles are regenerated by the package manager; they are listed as skipped, never dropped silently. */
export const PATCH_SKIPPED_BASENAMES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "Cargo.lock",
  "poetry.lock"
] as const;

/** Single files above this size are listed as skipped (the server keeps the patch in one request). */
export const DEFAULT_PATCH_MAX_FILE_BYTES = 8 * 1024 * 1024;

export interface SkippedPatchFile {
  path: string;
  reason: string;
}

export interface CapturedPatch {
  /** `git diff --binary` text; applies with `git apply` on a clean checkout of the base commit. */
  patch: string;
  /** Repo-relative paths contained in the patch. */
  files: string[];
  /** Paths that changed but were deliberately left out, with the reason. */
  skipped: SkippedPatchFile[];
}

function isValidUtf8(buf: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

/** A path with the list separator in it has to be quoted (git-scm.com/docs/git, GIT_ALTERNATE_OBJECT_DIRECTORIES). */
const quoteAlternate = (p: string): string => (p.includes(path.delimiter) || p.startsWith('"') ? `"${p.replace(/["\\]/g, "\\$&")}"` : p);

/** C-style quoted gitattributes pattern (git accepts quoted patterns with octal escapes). */
function quoteAttrPattern(relPath: string): string {
  let out = '"';
  for (const byte of Buffer.from(relPath, "utf8")) {
    const ch = String.fromCharCode(byte);
    if (byte < 0x20 || byte >= 0x7f) out += `\\${byte.toString(8).padStart(3, "0")}`;
    else if (ch === '"' || ch === "\\") out += `\\${ch}`;
    else if (ch === "*" || ch === "?" || ch === "[") out += `\\${ch}`;
    else out += ch;
  }
  return `${out}"`;
}

/**
 * Captures every change between `baseSha` and the working tree as a binary-safe git patch.
 *
 * - Uses a throw-away copy of the index (GIT_INDEX_FILE) and `git add -A` on it, so untracked
 *   non-ignored files, deletions, binaries, CRLF content and the executable bit are all carried
 *   exactly as git would commit them; the real index is never touched.
 * - `git diff --cached --binary --no-renames` with `core.quotePath=false`, file lists via `-z`, so
 *   non-ASCII (Turkish) paths work.
 * - Text files that are not valid UTF-8 are emitted as binary hunks (attribute `-diff`), so the
 *   patch survives the JSON round trip.
 * - Lockfiles, `.agent-brain-local/` and files over `maxFileBytes` are reported in `skipped`.
 * - Any git failure throws (no silent empty patch).
 */
export function captureHandoffPatch(
  baseSha: string,
  cwd: string = process.cwd(),
  options: { maxFileBytes?: number; leaveOut?: ReadonlyMap<string, string> } = {}
): CapturedPatch {
  const root = getRepoRoot(cwd);
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_PATCH_MAX_FILE_BYTES;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-brain-patch-"));
  const tmpIndex = path.join(tmpDir, "index");
  const realIndex = runGit(["rev-parse", "--path-format=absolute", "--git-path", "index"], root);
  // What `git add` stores for the throw-away index is thrown away with it, instead of piling up in the repository.
  const objects = path.join(tmpDir, "objects");
  fs.mkdirSync(objects);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_INDEX_FILE: tmpIndex,
    GIT_LITERAL_PATHSPECS: "1",
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: [
      quoteAlternate(runGit(["rev-parse", "--path-format=absolute", "--git-path", "objects"], root)),
      process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES
    ]
      .filter(Boolean)
      .join(path.delimiter)
  };
  const cfg = ["-c", "core.quotePath=false"];
  try {
    if (fs.existsSync(realIndex)) {
      // Copy keeps the stat cache, so `git add -A` only re-hashes files that actually changed.
      fs.copyFileSync(realIndex, tmpIndex);
      // git re-reads a file as old as its index, because it may have changed within the same tick. A copy
      // with a newer time would hide such a change.
      const { atime, mtime } = fs.statSync(realIndex);
      fs.utimesSync(tmpIndex, atime, mtime);
    } else {
      runGitRaw(["read-tree", "HEAD"], root, { env });
    }
    runGitRaw(["add", "-A", "--", "."], root, { env });

    const changed = splitNul(
      runGitRaw([...cfg, "diff", "--cached", "--no-renames", "--name-only", "-z", baseSha], root, { env })
    );

    const skipped: SkippedPatchFile[] = [];
    const nonUtf8Text: string[] = [];
    for (const rel of changed) {
      const base = rel.split("/").pop() ?? rel;
      const why = options.leaveOut?.get(rel);
      if (why) {
        skipped.push({ path: rel, reason: why });
        continue;
      }
      if (isLocalStatePath(rel)) {
        skipped.push({ path: rel, reason: say(
          "yerel Trunkmates durumu (.agent-brain-local/), asla taşınmaz",
          "local state of Trunkmates (.agent-brain-local/), never carried over"
        ) });
        continue;
      }
      if ((PATCH_SKIPPED_BASENAMES as readonly string[]).includes(base)) {
        skipped.push({ path: rel, reason: say(
          "kilit dosyası (paket yöneticisi yeniden üretir; WIP dalında durur)",
          "lock file (the package manager makes it again; it stays on the WIP branch)"
        ) });
        continue;
      }
      const abs = path.join(root, rel);
      let stat: fs.Stats | null = null;
      try {
        stat = fs.lstatSync(abs);
      } catch {
        stat = null; // deleted in working tree: deletion hunk is small, keep it
      }
      if (stat && stat.isFile() && stat.size > maxFileBytes) {
        skipped.push({ path: rel, reason: say(`dosya çok büyük (${stat.size} byte > ${maxFileBytes})`, `the file is too large (${stat.size} bytes > ${maxFileBytes})`) });
        continue;
      }
      if (stat && stat.isFile()) {
        const buf = fs.readFileSync(abs);
        if (!buf.includes(0) && !isValidUtf8(buf)) nonUtf8Text.push(rel);
      }
    }

    if (skipped.length > 0) {
      // Put skipped paths back to their base state in the temporary index so the diff omits them.
      runGitRaw(["reset", "-q", baseSha, "--pathspec-from-file=-", "--pathspec-file-nul"], root, {
        env,
        input: skipped.map((s) => s.path).join("\0") + "\0"
      });
    }

    const diffArgs = [...cfg];
    if (nonUtf8Text.length > 0) {
      const attrFile = path.join(tmpDir, "attributes");
      fs.writeFileSync(attrFile, nonUtf8Text.map((p) => `${quoteAttrPattern(p)} -diff`).join("\n") + "\n");
      diffArgs.push("-c", `core.attributesFile=${attrFile}`);
    }
    diffArgs.push("diff", "--cached", "--binary", "--no-renames", "--full-index", ...PLAIN_DIFF, baseSha);
    const patchBuf = runGitRaw(diffArgs, root, { env });
    if (!isValidUtf8(patchBuf)) {
      throw new Error(
        say(
          `Yama geçerli UTF-8 değil; şu dosyalar ikili olarak işaretlenemedi: ${nonUtf8Text.join(", ") || "(bilinmiyor)"}`,
          `The patch is not valid UTF-8; these files could not be marked as binary: ${nonUtf8Text.join(", ") || "(unknown)"}`
        )
      );
    }
    const skippedSet = new Set(skipped.map((s) => s.path));
    return {
      patch: patchBuf.toString("utf8"),
      files: changed.filter((p) => !skippedSet.has(p)),
      skipped
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Text of a file whatever its encoding (UTF-16 as Windows tools write it, a legacy code page), or null for a binary. */
function anyText(buf: Buffer): string | null {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.toString("utf16le");
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(0, buf.length & ~1)).swap16().toString("utf16le");
  const zeros = [0, 0];
  const head = buf.subarray(0, 4096);
  for (let i = 0; i < head.length; i++) if (head[i] === 0) zeros[i % 2]!++;
  if (zeros[0] === 0 && zeros[1] === 0) return isValidUtf8(buf) ? buf.toString("utf8") : buf.toString("latin1");
  const half = head.length / 2;
  if (zeros[1]! > half * 0.6 && zeros[0] === 0) return buf.toString("utf16le");
  if (zeros[0]! > half * 0.6 && zeros[1] === 0) return Buffer.from(buf.subarray(0, buf.length & ~1)).swap16().toString("utf16le");
  return null;
}

/** A binary (a database, a keystore) can hold a readable key as well. */
function readable(buf: Buffer): string {
  return anyText(buf) ?? buf.toString("latin1").replace(/\0/g, "");
}

/** The user's git config (colour, prefixes, external diff tools) must not change what a diff looks like. */
const PLAIN_DIFF = ["--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];

/** Files larger than this are named instead of read. */
const SECRET_SCAN_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Credentials in anything a handoff gives away: the patch, the files the patch leaves out but the WIP
 * commit holds, and every commit origin does not have yet (a key added and removed again is still in the
 * history that gets pushed). `unread`: files too large to look into.
 */
export function secretsToShare(
  captured: CapturedPatch,
  baseSha: string,
  cwd: string = process.cwd(),
  /** The branch that will be pushed; null when nothing is. */
  pushedBranch: string | null = null,
  /** Nobody was asked whether this may leave: see secretsInPatch. */
  unasked = false
): { found: Array<{ file: string; label: string; personal?: true }>; unread: string[] } {
  const root = getRepoRoot(cwd);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_LITERAL_PATHSPECS: "1" };
  const patches = [captured.patch];
  const unread: string[] = [];
  if (pushedBranch && hasOriginRemote(root)) {
    // Exactly what the push gives away: what origin has not. Not "what is past the base": the base may be
    // a local commit. An existing WIP branch is what gets pushed, wherever HEAD is.
    const tips = [pushedBranch, "HEAD"].map((r) => (r === "HEAD" ? r : `refs/heads/${r}`)).filter((r) => tryRunGit(["rev-parse", "--verify", "--quiet", `${r}^{commit}`], root));
    const range = tips.length > 0 ? [...tips, "--not", "--remotes=origin"] : null;
    // Never judged as binary: one binary file must not hide the rest. Without the NULs UTF-16 reads as text too.
    const text = (args: string[]) => (range ? runGitRaw(["-c", "core.quotePath=false", "-c", "log.showRoot=true", "-c", "log.showSignature=false", "log", ...args, ...range], root, { env }).toString("utf8").replace(/\0/g, "") : "");
    const commits = text(["-p", "--no-merges", "--no-renames", "--text", ...PLAIN_DIFF, "--format="]);
    if (commits.trim() && !/^diff --git /m.test(commits)) throw new Error(say(
      "git log çıktısı okunamadı; itilecek geçmişte anahtar aranamadı.",
      "The output of git log could not be read; the history to be pushed was not searched for keys."
    ));
    patches.push(commits);
    // A merge: only the files that differ from every parent, and in them the lines no parent had.
    for (const line of text(["--merges", "-c", "--raw", "--no-abbrev", "--no-renames", "--no-color", "--format="]).split("\n")) {
      const m = /^(:{2,})([^\t]*)\t(.*)$/.exec(line);
      if (!m) continue;
      const parents = m[1]!.length;
      const shas = m[2]!.split(" ").slice(parents + 1, parents * 2 + 2);
      const blob = (sha: string) => (/^0+$/.test(sha) ? "" : readable(runGitRaw(["cat-file", "blob", sha], root)));
      const had = new Set(shas.slice(0, parents).flatMap((s) => blob(s).split(/\r?\n/)));
      const added = blob(shas[parents]!).split(/\r?\n/).filter((l) => !had.has(l));
      patches.push(`diff --git a/x b/${m[3]}\n${added.map((l) => `+${l}`).join("\n")}`);
    }
    patches.push(say(
      `diff --git a/x b/(commit mesajı)\n${text(["--no-color", "--format=%B"]).split("\n").map((l) => `+${l}`).join("\n")}`,
      `diff --git a/x b/(commit message)\n${text(["--no-color", "--format=%B"]).split("\n").map((l) => `+${l}`).join("\n")}`
    ));
  }
  const inPatch = new Set(captured.files);
  // `*.pem binary` in .gitattributes: a text file the patch holds encoded, whatever its bytes look like.
  const allText = !/^GIT binary patch$/m.test(captured.patch);
  for (const rel of [...captured.files, ...captured.skipped.map((s) => s.path)]) {
    if (isLocalStatePath(rel)) continue;
    const abs = path.join(root, rel);
    let size = 0;
    try {
      const stat = fs.lstatSync(abs);
      if (!stat.isFile()) continue;
      size = stat.size;
    } catch {
      continue; // deleted
    }
    if (size > SECRET_SCAN_MAX_BYTES) {
      unread.push(rel);
      continue;
    }
    const buf = fs.readFileSync(abs);
    // Plain text of the patch has been looked at line by line; here is what it holds encoded, or not at all.
    if (allText && inPatch.has(rel) && !buf.includes(0) && isValidUtf8(buf)) continue;
    const old = tryRunGit(["rev-parse", "--verify", "--quiet", `${baseSha}:${rel}`], root);
    const before = new Set(old ? readable(runGitRaw(["cat-file", "blob", old], root)).split(/\r?\n/) : []);
    const text = readable(buf);
    const added = text.split(/\r?\n/).filter((l) => !before.has(l));
    patches.push(`diff --git a/${rel} b/${rel}\n${added.map((l) => `+${l}`).join("\n")}`);
  }
  const found = new Map<string, { file: string; label: string; personal?: true }>();
  for (const p of patches) for (const s of secretsInPatch(p, unasked)) found.set(`${s.file}|${s.label}`, s);
  return { found: [...found.values()], unread };
}

/** Backwards-compatible wrapper: patch text only. Prefer captureHandoffPatch (it reports skipped files). */
export function captureWorkingDiffPatch(baseSha: string, cwd: string = process.cwd()): string {
  return captureHandoffPatch(baseSha, cwd).patch;
}

/**
 * Applies a patch produced by captureHandoffPatch. Written byte-for-byte (no newline
 * normalisation); `--3way` falls back to a merge when the base differs.
 */
export function applyPatchText(patchText: string, cwd: string = process.cwd()): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-brain-apply-"));
  const tmpFile = path.join(tmpDir, "handoff.patch");
  fs.writeFileSync(tmpFile, Buffer.from(patchText, "utf8"));
  try {
    // A file that was only touched (same content, new time) reads as "does not match index" otherwise.
    tryRunGit(["update-index", "-q", "--unmerged", "--refresh"], cwd);
    runGitRaw(["apply", "--3way", "--whitespace=nowarn", tmpFile], cwd);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function createTaskWorktree(
  taskId: string,
  baseBranch: string,
  cwd: string = process.cwd()
): { worktreePath: string; branchName: string } {
  const repoRoot = getRepoRoot(cwd);
  if (tryRunGit(["rev-parse", "--verify", "-q", "HEAD"], repoRoot) === null) {
    throw new Error(say(
      "Bu depoda henüz commit yok; worktree bir commit'ten açılır. Önce ilk commit'i atın: git add -A && git commit -m \"ilk commit\"",
      "This repository has no commit yet; a work tree is opened from a commit. Make the first one: git add -A && git commit -m \"first commit\""
    ));
  }
  const branchName = wipBranchName(taskId);
  // Build tools read "%" in a path as an escape: the folder gets plain letters, and a hash where that loses something.
  const plain = taskId.replace(/[^a-zA-Z0-9._-]/g, "-");
  const safeId = plain === taskId ? taskId : `${plain}-${createHash("sha1").update(taskId).digest("hex").slice(0, 6)}`;
  const worktreesDir = path.join(path.dirname(repoRoot), `${path.basename(repoRoot)}-worktrees`);
  const worktreePath = path.join(worktreesDir, safeId);

  fs.mkdirSync(worktreesDir, { recursive: true });

  const existingBranch = tryRunGit(["rev-parse", "--verify", branchName], repoRoot);
  if (existingBranch) {
    runGit(["worktree", "add", worktreePath, branchName], repoRoot);
  } else {
    const startPoint = hasOriginRemote(repoRoot)
      ? (tryRunGit(["rev-parse", "--verify", `origin/${baseBranch}`], repoRoot)
          ? `origin/${baseBranch}`
          : baseBranch)
      : baseBranch;
    runGit(["worktree", "add", "-b", branchName, worktreePath, startPoint], repoRoot);
  }

  return { worktreePath, branchName };
}

export class WipCommitError extends Error {
  constructor(public readonly hookOutput: string, public readonly files: string[]) {
    super(
      say(
        `WIP commit'i oluşturulamadı (büyük ihtimalle pre-commit kancası reddetti):\n${hookOutput.trim() || "(çıktı yok)"}`,
        `The WIP commit could not be made (most likely the pre-commit hook refused it):\n${hookOutput.trim() || "(no output)"}`
      )
    );
    this.name = "WipCommitError";
  }
}

/**
 * Stages ONLY tracked changes (`git add -u`) plus untracked files that are NOT ignored
 * (`git ls-files --others --exclude-standard`), never `.agent-brain-local/`. No blind `git add -A`,
 * so ignored scratch files and local credentials are never swept into a commit.
 * Returns the staged path list.
 */
export function stageWorkingChanges(startDir: string = process.cwd()): string[] {
  const cwd = getRepoRoot(startDir); // every path below is repo-root relative
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_LITERAL_PATHSPECS: "1" };
  runGitRaw(["add", "-u"], cwd, { env }); // no pathspec = whole tree (git >= 2.0)
  const untracked = splitNul(runGitRaw(["ls-files", "-z", "--others", "--exclude-standard"], cwd)).filter(
    (p) => !isLocalStatePath(p)
  );
  if (untracked.length > 0) {
    runGitRaw(["add", "--pathspec-from-file=-", "--pathspec-file-nul"], cwd, {
      env,
      input: untracked.join("\0") + "\0"
    });
  }
  const staged = splitNul(runGitRaw(["diff", "--cached", "--name-only", "-z"], cwd));
  const local = staged.filter(isLocalStatePath);
  if (local.length > 0) {
    runGitRaw(["reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], cwd, {
      env,
      input: local.join("\0") + "\0"
    });
  }
  return staged.filter((p) => !isLocalStatePath(p));
}

/** `wip/<task>`, written so that every machine can read the task back out of it (taskOfWipBranch). */
export function wipBranchName(taskId: string): string {
  const hex = (s: string) => [...Buffer.from(s, "utf8")].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join("");
  // What git does not take in a name: a dot at either end, two in a row, ".lock" at the end.
  return `wip/${taskId.replace(/[^a-zA-Z0-9._-]/gu, hex).replace(/^\.|\.(?=\.|$|lock$)/g, hex)}`;
}

export function taskOfWipBranch(branch: string): string | undefined {
  const name = /^wip\/(.+)$/.exec(branch.trim())?.[1];
  try {
    return name && decodeURIComponent(name);
  } catch {
    return name; // a branch somebody named by hand
  }
}

export function commitAndPushWipBranch(
  taskId: string,
  cwd: string = process.cwd(),
  pushToOrigin = true
): { branchName: string; pushed: boolean; committed: boolean; files: string[] } {
  const branchName = wipBranchName(taskId);
  const current = getCurrentBranch(cwd);

  if (current !== branchName) {
    const exists = tryRunGit(["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`], cwd);
    if (exists) {
      runGit(["checkout", branchName], cwd);
    } else {
      runGit(["checkout", "-b", branchName], cwd);
    }
  }

  const files = stageWorkingChanges(cwd);
  let committed = false;
  if (files.length > 0) {
    try {
      runGitRaw(["commit", "-m", `wip(${taskId}): handoff snapshot`], cwd);
    } catch (err) {
      const detail = err instanceof GitCommandError ? `${err.stderr}\n${err.stdout}` : String(err);
      throw new WipCommitError(detail, files);
    }
    committed = true;
  }

  let pushed = false;
  if (pushToOrigin && hasOriginRemote(cwd)) {
    runGit(["push", "-u", "origin", branchName, "--force-with-lease"], cwd);
    pushed = true;
  }

  return { branchName, pushed, committed, files };
}

export class RebaseConflictError extends Error {
  constructor(public readonly upstream: string, public readonly conflictedFiles: string[], detail: string) {
    super(
      say(
        `'${upstream}' üzerine rebase çakıştı; rebase geri alındı (git rebase --abort), dal eski hâlinde. ` +
        `Çakışan dosyalar: ${conflictedFiles.join(", ") || "(git bildirmedi)"}\n${detail.trim()}`,
        `The rebase on '${upstream}' hit a conflict and was undone (git rebase --abort); the branch is as it was. Conflicting files: ${conflictedFiles.join(", ") || "(git did not say)"}\n${detail.trim()}`
      )
    );
    this.name = "RebaseConflictError";
  }
}

/** Why uncommitted changes stop a landing, and what to do about them. */
export function uncommittedMessage(dirty: string[], cwd: string = process.cwd()): string {
  const root = getRepoRoot(cwd);
  // A submodule behind the commit this branch records was left there: to commit it takes back what somebody updated.
  const behind = dirty.filter((p) => {
    const sub = path.join(root, p);
    if (!fs.existsSync(path.join(sub, ".git"))) return false;
    const recorded = /^160000 commit (\S+)/.exec(tryRunGit(["ls-tree", "HEAD", "--", p], root) ?? "")?.[1];
    const head = tryRunGit(["rev-parse", "HEAD"], sub);
    if (!recorded || !head || head === recorded) return false;
    return tryRunGit(["cat-file", "-e", `${recorded}^{commit}`], sub) === null || tryRunGit(["merge-base", "--is-ancestor", head, recorded], sub) !== null;
  });
  if (behind.length > 0) {
    return say(
      `Alt modül bu dalda kayıtlı commit'in gerisinde: ${behind.join(", ")}. Commit etmeyin, başkasının güncellemesini geri alırsınız. Önce: git submodule update --init ${behind.join(" ")}`,
      `A submodule is behind the commit this branch records: ${behind.join(", ")}. Do not commit it, that would undo somebody else's update. First: git submodule update --init ${behind.join(" ")}`
    );
  }
  return say(
    `Çalışma dizininde commit edilmemiş değişiklikler var (${dirty.slice(0, 10).join(", ")}${dirty.length > 10 ? ", …" : ""}). İniş öncesi tüm değişiklikleri commit edin.`,
    `The work tree has uncommitted changes (${dirty.slice(0, 10).join(", ")}${dirty.length > 10 ? ", …" : ""}). Commit everything before you land.`
  );
}

export function rebaseInProgress(cwd: string = process.cwd()): boolean {
  return ["rebase-merge", "rebase-apply"].some((p) => {
    const gitPath = tryRunGit(["rev-parse", "--path-format=absolute", "--git-path", p], cwd);
    return gitPath ? fs.existsSync(gitPath) : false;
  });
}

/** Stops when somebody is in the middle of a rebase here: to abort it would throw away what they resolved. */
export function refuseHalfRebase(cwd: string = process.cwd()): void {
  if (!rebaseInProgress(cwd)) return;
  throw new Error(say(
    "Bu kopyada yarım kalmış bir rebase var; ona dokunulmadı. Bitirin (git rebase --continue) ya da bırakın (git rebase --abort), sonra yeniden çalıştırın.",
    "There is an unfinished rebase in this work tree; it was left alone. Finish it (git rebase --continue) or drop it (git rebase --abort), then run this again."
  ));
}

/**
 * Stops when this branch carries commits that were on origin's main branch and were taken off it (a force
 * push): a rebase would put them back. What main holds in another form does not count.
 */
export function refuseRemoved(defaultBranch: string, cwd: string = process.cwd()): void {
  const ref = `refs/remotes/origin/${defaultBranch}`;
  const mine = lines(tryRunGit(["rev-list", "HEAD", `^${ref}`], cwd));
  const seen = [...new Set(lines(tryRunGit(["reflog", "show", "--format=%H", ref], cwd)))];
  if (mine.length === 0 || seen.length === 0) return;
  let removed: Set<string>;
  try {
    removed = new Set(lines(runGitRaw(["rev-list", "--ignore-missing", "--stdin"], cwd, { input: `${[...seen, `^${ref}`].join("\n")}\n` }).toString("utf8")));
  } catch {
    return; // this copy no longer has those commits
  }
  if (!mine.some((c) => removed.has(c))) return;
  const missing = new Set(lines(tryRunGit(["rev-list", "--cherry-pick", "--right-only", "--no-merges", `${ref}...HEAD`], cwd)));
  const back = mine.filter((c) => removed.has(c) && missing.has(c));
  if (back.length === 0) return;
  const shown = lines(tryRunGit(["log", "--no-walk=unsorted", "--format=%h %s", ...back.slice(0, 10)], cwd));
  const last = mine.find((c) => removed.has(c))!;
  throw new Error(
    say(
      `Bu dal, ${defaultBranch}'den çıkarılmış ${back.length} commit taşıyor; inerse geri gelirler:\n${shown.map((s) => `  - ${s}`).join("\n")}${back.length > 10 ? "\n  …" : ""}\n` +
      `Onlarsız sürdürmek için: git rebase --onto origin/${defaultBranch} ${last.slice(0, 12)}\nBilerek geri geliyorlarsa: trunkmates land --override-reason "<neden>"`,
      `This branch carries ${plural(back.length, "commit")} taken out of ${defaultBranch}; landing would bring that work back:\n${shown.map((s) => `  - ${s}`).join("\n")}${back.length > 10 ? "\n  …" : ""}\nTo go on without it: git rebase --onto origin/${defaultBranch} ${last.slice(0, 12)}\nIf it comes back on purpose: trunkmates land --override-reason "<why>"`
    )
  );
}

/**
 * `git rebase <upstream>`; whatever goes wrong, the branch is put back as it was. Throws RebaseConflictError
 * for a conflict, and what git said for everything else (a signature, a lock, a hook).
 */
export async function rebaseOrAbort(upstream: string, cwd: string = process.cwd()): Promise<void> {
  refuseHalfRebase(cwd);
  try {
    await runGitAsync(["rebase", upstream], cwd);
  } catch (err) {
    let conflicted: string[] = [];
    try {
      conflicted = splitNul(runGitRaw(["diff", "--name-only", "--diff-filter=U", "-z"], cwd));
    } catch {
      conflicted = [];
    }
    const detail = (err instanceof GitCommandError ? `${err.stderr}\n${err.stdout}` : String(err)).trim();
    if (rebaseInProgress(cwd) && tryRunGit(["rebase", "--abort"], cwd) === null) {
      throw new Error(say(
        `'${upstream}' üzerine rebase yarım kaldı ve geri alınamadı; elle: git rebase --abort. Git:\n${detail}`,
        `The rebase on '${upstream}' stopped halfway and could not be undone; do it yourself: git rebase --abort. Git:\n${detail}`
      ));
    }
    if (conflicted.length > 0) throw new RebaseConflictError(upstream, conflicted, detail);
    throw new Error(say(
      `'${upstream}' üzerine rebase yapılamadı; dal eski hâlinde. Git:\n${detail}`,
      `The rebase on '${upstream}' failed; the branch is as it was. Git:\n${detail}`
    ));
  }
  // Rebase moves the commit recorded for a submodule, not its folder, which then looks like a change of this branch.
  if (fs.existsSync(path.join(getRepoRoot(cwd), ".gitmodules"))) await runGitAsync(["submodule", "update", "--recursive"], getRepoRoot(cwd));
}

export interface LandingGitHooks {
  /** Commits that were taken off main may come back: somebody said why. */
  allowRemoved?: boolean;
  /** The commit that was tested and classified. Another one is not landed, however long the queue took. */
  expectedHead?: string;
  /** Called after fetch+rebase, immediately before `git push`, with the main commit it sits on and the commit to push; throw to cancel the push. */
  beforePush?: (ontoSha: string, landingSha: string) => Promise<void>;
}

/**
 * Fetch, rebase onto origin/<default> (aborting cleanly on conflict) and push HEAD to the default
 * branch. Uses async git so landing-token renew timers keep running during slow hooks/network.
 */
export async function fetchRebaseAndPushMain(
  defaultBranch: string,
  cwd: string = process.cwd(),
  hooks: LandingGitHooks = {}
): Promise<{ landedSha: string }> {
  if (!hasOriginRemote(cwd)) {
    throw new Error(say("Git 'origin' uzak deposu tanımlı değil; main dalına push yapılamadı.", "No git remote 'origin' is set; nothing was pushed to the main branch."));
  }

  const dirty = getDirtyPaths(cwd);
  if (dirty.length > 0) throw new Error(uncommittedMessage(dirty, cwd));

  if (hooks.expectedHead && getHeadSha(cwd) !== hooks.expectedHead) {
    throw new Error(say(
      `Sıra beklenirken dal değişti (sınanan ${hooks.expectedHead.slice(0, 8)}, şimdi ${getHeadSha(cwd).slice(0, 8)}); push yapılmadı. Yeniden 'trunkmates land' çalıştırın.`,
      `The branch changed while waiting in the queue (tested ${hooks.expectedHead.slice(0, 8)}, now ${getHeadSha(cwd).slice(0, 8)}); nothing was pushed. Run 'trunkmates land' again.`
    ));
  }
  await runGitAsync(["fetch", "origin", defaultBranch], cwd);
  if (!hooks.allowRemoved) refuseRemoved(defaultBranch, cwd);
  // Resolved once: another fetch in this clone may move origin/<default> while the hook runs.
  const ontoSha = runGit(["rev-parse", "--verify", `origin/${defaultBranch}^{commit}`], cwd);
  await rebaseOrAbort(ontoSha, cwd);
  const landedSha = getHeadSha(cwd);
  if (hooks.beforePush) await hooks.beforePush(ontoSha, landedSha);
  // The hook may take minutes (it can run the tests): only the commit it looked at may go out.
  const headNow = getHeadSha(cwd);
  if (headNow !== landedSha) {
    throw new Error(say(
      `Doğrulama sürerken dal değişti (${landedSha.slice(0, 8)} → ${headNow.slice(0, 8)}); push yapılmadı. Yeniden 'trunkmates land' çalıştırın.`,
      `The branch changed during verification (${landedSha.slice(0, 8)} → ${headNow.slice(0, 8)}); nothing was pushed. Run 'trunkmates land' again.`
    ));
  }
  try {
    await runGitAsync(["push", "origin", `${landedSha}:refs/heads/${defaultBranch}`], cwd);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    if (!/protected branch|GH006|GH013|repository rule|not allowed to push|pull request/i.test(why)) throw err;
    throw new Error(say(
      `${why}\n'${defaultBranch}' dalı doğrudan push'a kapalı. 'trunkmates land' pull request açmaz: dal korumasında bu hesaba izin verin ya da bu depoda işi pull request ile indirin.`,
      `${why}\nThe branch '${defaultBranch}' does not accept direct pushes. 'trunkmates land' does not open pull requests: allow this account in the branch protection, or land the work in this repository with a pull request.`
    ));
  }
  return { landedSha };
}

export interface IsolatedCommit {
  worktreePath: string;
  /** null when the files are already identical on the upstream ref (nothing to commit). */
  commitSha: string | null;
  upstreamSha: string;
  push(hooks?: LandingGitHooks): Promise<{ landedSha: string }>;
  cleanup(): void;
}

/**
 * Builds a commit containing ONLY `files` (repo-relative, copied byte-for-byte with their exec bit
 * from the current working tree) on top of `upstreamRef`, inside a temporary detached worktree.
 * The user's branch, index and working tree are never touched, so nothing else can be pushed.
 */
export function buildIsolatedCommit(
  root: string,
  upstreamRef: string,
  files: string[],
  message: string
): IsolatedCommit {
  const upstreamSha = runGit(["rev-parse", "--verify", `${upstreamRef}^{commit}`], root);
  const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-brain-skeleton-"));
  fs.rmSync(worktreePath, { recursive: true, force: true });
  runGitRaw(["worktree", "add", "--detach", worktreePath, upstreamSha], root);
  const cleanup = () => {
    try {
      runGitRaw(["worktree", "remove", "--force", worktreePath], root);
    } catch {
      fs.rmSync(worktreePath, { recursive: true, force: true });
      tryRunGit(["worktree", "prune"], root);
    }
  };
  try {
    for (const rel of files) {
      const src = path.join(root, rel);
      const dst = path.join(worktreePath, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, fs.statSync(src).mode & 0o777);
    }
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_LITERAL_PATHSPECS: "1" };
    runGitRaw(["add", "--pathspec-from-file=-", "--pathspec-file-nul"], worktreePath, {
      env,
      input: files.join("\0") + "\0"
    });
    const staged = splitNul(runGitRaw(["diff", "--cached", "--name-only", "-z"], worktreePath));
    let commitSha: string | null = null;
    if (staged.length > 0) {
      runGitRaw(["commit", "-m", message], worktreePath);
      commitSha = getHeadSha(worktreePath);
    }
    return {
      worktreePath,
      commitSha,
      upstreamSha,
      async push(hooks: LandingGitHooks = {}) {
        if (!commitSha) return { landedSha: upstreamSha };
        const branch = upstreamRef.replace(/^origin\//, "");
        if (hooks.beforePush) await hooks.beforePush(upstreamSha, commitSha);
        await runGitAsync(["push", "origin", `${commitSha}:refs/heads/${branch}`], worktreePath);
        return { landedSha: commitSha };
      },
      cleanup
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** How much of a command's output is kept in memory for error reports (the rest is only streamed). */
export const SHELL_OUTPUT_TAIL_BYTES = 64 * 1024;

export interface ShellCommandResult {
  ok: boolean;
  exitCode: number;
  signal: NodeJS.Signals | null;
  /** Last SHELL_OUTPUT_TAIL_BYTES of interleaved stdout+stderr. */
  output: string;
  /** True when earlier output was dropped from `output` (it was still streamed). */
  truncated: boolean;
  /** True when the command was killed because it ran longer than `timeoutMs`. */
  timedOut: boolean;
}

/** After the command itself exits, how long to wait for a leftover child that still holds its output. */
export const SHELL_DRAIN_MS = 5000;

/**
 * Kills a command and what it started. POSIX: its process group (the command must have been spawned
 * detached). Windows: `taskkill /T`, which can only follow the tree while the root is alive.
 */
function killTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    /* nothing of the group is left */
  }
}

/**
 * Runs a shell command (lane test, typecheck, deploy). Output is streamed to this terminal as it
 * arrives (echo, default on) and only a bounded tail is kept, so there is no maxBuffer kill:
 * spawnSync's 1 MiB default killed passing test runs
 * (https://nodejs.org/api/child_process.html#child_processspawnsynccommand-args-options).
 * The exit code is the process's own; a signal death or a timeout counts as failure.
 *
 * Test workers that outlive their runner kept gigabytes and starved the next run, so the command's
 * process group is killed when it ends, and a leftover that still holds the output pipe can delay
 * the result by at most SHELL_DRAIN_MS.
 */
export function runShellCommand(
  command: string,
  cwd: string = process.cwd(),
  options: {
    echo?: boolean;
    tailBytes?: number;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    /** Every output chunk, also what no longer fits in the kept tail. */
    onOutput?: (chunk: Buffer) => void;
  } = {}
): Promise<ShellCommandResult> {
  // The wrapper's name differs by system, and the configuration is shared: './gradlew' is no command in cmd.exe.
  command = command.replace(/(^|&&\s*)(?:\.\/)?(mvnw|gradlew)(?=\s|$)/g, (_, before: string, tool: string) => `${before}${process.platform === "win32" ? `.\\${tool}` : `./${tool}`}`);
  const echo = options.echo ?? true;
  const tailBytes = options.tailBytes ?? SHELL_OUTPUT_TAIL_BYTES;
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let kept = 0;
    let truncated = false;
    const keep = (chunk: Buffer) => {
      chunks.push(chunk);
      kept += chunk.length;
      while (kept > tailBytes && chunks.length > 0) {
        const first = chunks[0]!;
        const excess = kept - tailBytes;
        if (first.length <= excess) {
          chunks.shift();
          kept -= first.length;
        } else {
          chunks[0] = first.subarray(excess);
          kept -= excess;
        }
        truncated = true;
      }
    };
    const child = spawn(command, {
      ...noWindow,
      cwd,
      shell: true,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      // Own process group, so the whole tree can be killed. Ctrl+C no longer reaches it by itself:
      // onInterrupt below does that.
      detached: process.platform !== "win32"
    });
    const pid = child.pid;
    const unregister = onInterrupt(() => {
      if (pid) killTree(pid);
    });
    const receive = (out: NodeJS.WriteStream) => (chunk: Buffer) => {
      if (echo) out.write(chunk);
      options.onOutput?.(chunk);
      keep(chunk);
    };
    child.stdout.on("data", receive(process.stdout));
    child.stderr.on("data", receive(process.stderr));
    let spawnError: Error | null = null;
    let timedOut = false;
    let settled = false;
    let drain: NodeJS.Timeout | undefined;
    const limit = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          if (pid) killTree(pid);
        }, options.timeoutMs)
      : undefined;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      clearTimeout(drain);
      unregister();
      child.stdout.destroy();
      child.stderr.destroy();
      if (spawnError) keep(Buffer.from(`\n${spawnError.message}\n`));
      if (timedOut) keep(Buffer.from(say(
        `\n[trunkmates] süre sınırı aşıldı (${options.timeoutMs} ms), komut durduruldu\n`,
        `\n[trunkmates] over the time limit (${options.timeoutMs} ms), the command was stopped\n`
      )));
      const exitCode = timedOut ? 124 : (code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1));
      resolve({
        ok: code === 0 && !spawnError && !timedOut,
        exitCode,
        signal: signal ?? null,
        output: Buffer.concat(chunks).toString("utf8"),
        truncated,
        timedOut
      });
    };
    child.on("error", (err) => {
      spawnError = err;
      if (!pid) finish(null, null);
    });
    child.on("exit", (code, signal) => {
      if (pid && process.platform !== "win32") killTree(pid);
      drain = setTimeout(() => finish(code, signal), SHELL_DRAIN_MS);
    });
    child.on("close", finish);
  });
}

/** Files as they are in a commit, all read by one git process. */
export function filesAt(sha: string, files: string[], cwd: string): Map<string, string> {
  const out = new Map<string, string>();
  const asked = files.filter((f) => !f.includes("\n"));
  if (asked.length === 0) return out;
  const buf = runGitRaw(["cat-file", "--batch"], cwd, { input: asked.map((f) => `${sha}:${f}\n`).join("") });
  let at = 0;
  for (const f of asked) {
    const end = buf.indexOf(10, at);
    if (end < 0) break;
    const size = /^[0-9a-f]+ \w+ (\d+)$/.exec(buf.toString("utf8", at, end))?.[1];
    at = end + 1;
    if (size === undefined) continue; // "… missing"
    out.set(f, buf.toString("utf8", at, at + Number(size)));
    at += Number(size) + 1;
  }
  return out;
}

/**
 * Tracked files of `cwd` whose text here is not the committed one: the text HEAD has, or null for a file
 * HEAD does not have.
 */
export function uncommittedFiles(cwd: string): Map<string, string | null> {
  const files = splitNul(runGit(["diff", "--name-only", "--no-renames", "--relative", "-z", "HEAD"], cwd));
  const committed = filesAt("HEAD", files.map((f) => `./${f}`), cwd);
  return new Map(files.map((f) => [f, committed.get(`./${f}`) ?? null]));
}
