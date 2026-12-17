import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
    super(`git ${args.join(" ")} başarısız oldu (exit=${exitCode ?? "?"})${detail ? `:\n${detail}` : ""}`);
    this.name = "GitCommandError";
  }
}

export interface GitRunOptions {
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
}

function toGitError(args: string[], err: unknown): Error {
  const e = err as { status?: number | null; stderr?: Buffer | string; stdout?: Buffer | string; code?: string; message?: string };
  if (e && e.code === "ENOBUFS") {
    return new Error(`git ${args.join(" ")} çıktısı ${GIT_MAX_BUFFER} byte sınırını aştı.`);
  }
  if (e && (e.stderr !== undefined || e.status !== undefined)) {
    return new GitCommandError(args, e.status ?? null, String(e.stderr ?? ""), String(e.stdout ?? ""));
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Runs git and returns stdout as raw bytes: never trimmed, never re-encoded.
 * Use this for anything that is data (diffs, patches, file lists with -z).
 */
export function runGitRaw(args: string[], cwd: string = process.cwd(), options: GitRunOptions = {}): Buffer {
  try {
    return execFileSync("git", args, {
      cwd,
      env: options.env ?? process.env,
      input: options.input,
      maxBuffer: GIT_MAX_BUFFER,
      stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"]
    });
  } catch (err) {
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
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, env: options.env ?? process.env, maxBuffer: GIT_MAX_BUFFER, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as { code?: unknown }).code;
          reject(
            code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
              ? new Error(`git ${args.join(" ")} çıktısı ${GIT_MAX_BUFFER} byte sınırını aştı.`)
              : new GitCommandError(args, typeof code === "number" ? code : null, String(stderr ?? ""), String(stdout ?? ""))
          );
          return;
        }
        resolve(String(stdout));
      }
    );
  });
}

/** Splits NUL-separated git output (`-z`) into paths. Paths are returned verbatim (UTF-8, no quoting). */
export function splitNul(buf: Buffer | string): string[] {
  return String(buf)
    .split("\0")
    .filter((p) => p.length > 0);
}

/** Directory with local AgentBrain state (caches, credentials). Never committed, never put in a patch. */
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
  const block = `# AgentBrain yerel durumu (önbellek, kimlik bilgileri) — commit'lenmez${eol}${LOCAL_STATE_DIR}/${eol}`;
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
 * so local AgentBrain caches never make the tree "dirty" for land.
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

export function hasOriginRemote(cwd: string = process.cwd()): boolean {
  const remotes = tryRunGit(["remote"], cwd) ?? "";
  return remotes.split(/\r?\n/).some((r) => r.trim() === "origin");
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
    tryRunGit(["fetch", "origin", defaultBranch], cwd);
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
  options: { maxFileBytes?: number } = {}
): CapturedPatch {
  const root = getRepoRoot(cwd);
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_PATCH_MAX_FILE_BYTES;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-brain-patch-"));
  const tmpIndex = path.join(tmpDir, "index");
  const realIndex = runGit(["rev-parse", "--path-format=absolute", "--git-path", "index"], root);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex, GIT_LITERAL_PATHSPECS: "1" };
  const cfg = ["-c", "core.quotePath=false"];
  try {
    if (fs.existsSync(realIndex)) {
      // Copy keeps the stat cache, so `git add -A` only re-hashes files that actually changed.
      fs.copyFileSync(realIndex, tmpIndex);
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
      if (isLocalStatePath(rel)) {
        skipped.push({ path: rel, reason: "yerel AgentBrain durumu (.agent-brain-local/), asla taşınmaz" });
        continue;
      }
      if ((PATCH_SKIPPED_BASENAMES as readonly string[]).includes(base)) {
        skipped.push({ path: rel, reason: "kilit dosyası (paket yöneticisi yeniden üretir; WIP dalında durur)" });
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
        skipped.push({ path: rel, reason: `dosya çok büyük (${stat.size} byte > ${maxFileBytes})` });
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
    diffArgs.push("diff", "--cached", "--binary", "--no-renames", "--full-index", baseSha);
    const patchBuf = runGitRaw(diffArgs, root, { env });
    if (!isValidUtf8(patchBuf)) {
      throw new Error(
        `Yama geçerli UTF-8 değil; şu dosyalar ikili olarak işaretlenemedi: ${nonUtf8Text.join(", ") || "(bilinmiyor)"}`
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
  const safeId = taskId.replace(/[^a-zA-Z0-9._-]/g, "-");
  const branchName = `wip/${safeId}`;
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
      `WIP commit'i oluşturulamadı (büyük ihtimalle pre-commit kancası reddetti):\n${hookOutput.trim() || "(çıktı yok)"}`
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

export function wipBranchName(taskId: string): string {
  return `wip/${taskId.replace(/[^a-zA-Z0-9._-]/g, "-")}`;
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
      `'${upstream}' üzerine rebase çakıştı; rebase geri alındı (git rebase --abort), dal eski hâlinde. ` +
        `Çakışan dosyalar: ${conflictedFiles.join(", ") || "(git bildirmedi)"}\n${detail.trim()}`
    );
    this.name = "RebaseConflictError";
  }
}

/**
 * `git rebase <upstream>`; on any failure collects the conflicted files, runs `git rebase --abort`
 * so the repo is never left mid-rebase, and throws RebaseConflictError.
 */
export async function rebaseOrAbort(upstream: string, cwd: string = process.cwd()): Promise<void> {
  try {
    await runGitAsync(["rebase", upstream], cwd);
  } catch (err) {
    let conflicted: string[] = [];
    try {
      conflicted = splitNul(runGitRaw(["diff", "--name-only", "--diff-filter=U", "-z"], cwd));
    } catch {
      conflicted = [];
    }
    const inProgress = ["rebase-merge", "rebase-apply"].some((p) => {
      const gitPath = tryRunGit(["rev-parse", "--path-format=absolute", "--git-path", p], cwd);
      return gitPath ? fs.existsSync(gitPath) : false;
    });
    if (inProgress) {
      runGitRaw(["rebase", "--abort"], cwd);
    }
    const detail = err instanceof GitCommandError ? `${err.stderr}\n${err.stdout}` : String(err);
    throw new RebaseConflictError(upstream, conflicted, detail);
  }
}

export interface LandingGitHooks {
  /** Called after fetch+rebase, immediately before `git push`; throw to cancel the push. */
  beforePush?: () => Promise<void>;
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
    throw new Error("Git 'origin' uzak deposu tanımlı değil; main dalına push yapılamadı.");
  }

  const dirty = getDirtyPaths(cwd);
  if (dirty.length > 0) {
    throw new Error(
      `Çalışma dizininde commit edilmemiş değişiklikler var (${dirty.slice(0, 10).join(", ")}${dirty.length > 10 ? ", …" : ""}). İniş öncesi tüm değişiklikleri commit edin.`
    );
  }

  await runGitAsync(["fetch", "origin", defaultBranch], cwd);
  await rebaseOrAbort(`origin/${defaultBranch}`, cwd);
  if (hooks.beforePush) await hooks.beforePush();
  await runGitAsync(["push", "origin", `HEAD:refs/heads/${defaultBranch}`], cwd);
  const landedSha = getHeadSha(cwd);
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
        if (hooks.beforePush) await hooks.beforePush();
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
}

/**
 * Runs a shell command (lane test, typecheck, deploy). Output is streamed to this terminal as it
 * arrives (echo, default on) and only a bounded tail is kept, so there is no maxBuffer kill:
 * spawnSync's 1 MiB default killed passing test runs
 * (https://nodejs.org/api/child_process.html#child_processspawnsynccommand-args-options).
 * The exit code is the process's own; a signal death counts as failure.
 */
export function runShellCommand(
  command: string,
  cwd: string = process.cwd(),
  options: { echo?: boolean; tailBytes?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<ShellCommandResult> {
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
      cwd,
      shell: true,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (echo) process.stdout.write(chunk);
      keep(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (echo) process.stderr.write(chunk);
      keep(chunk);
    });
    let spawnError: Error | null = null;
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("close", (code, signal) => {
      if (spawnError) keep(Buffer.from(`\n${spawnError.message}\n`));
      const exitCode = code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1);
      resolve({
        ok: code === 0 && !spawnError,
        exitCode,
        signal: signal ?? null,
        output: Buffer.concat(chunks).toString("utf8"),
        truncated
      });
    });
  });
}
