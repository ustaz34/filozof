import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function runGit(args: string[], cwd: string = process.cwd()): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

export function tryRunGit(args: string[], cwd: string = process.cwd()): string | null {
  try {
    return runGit(args, cwd);
  } catch {
    return null;
  }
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
  const files = new Set<string>();
  const ref = hasOriginRemote(cwd) ? `origin/${defaultBranch}` : defaultBranch;

  const committed = tryRunGit(["diff", "--name-only", `${ref}...HEAD`], cwd);
  if (committed) {
    for (const line of committed.split(/\r?\n/)) {
      if (line.trim()) files.add(line.trim());
    }
  }

  const workingTree = tryRunGit(["diff", "--name-only", "HEAD"], cwd);
  if (workingTree) {
    for (const line of workingTree.split(/\r?\n/)) {
      if (line.trim()) files.add(line.trim());
    }
  }

  const untracked = tryRunGit(["ls-files", "--others", "--exclude-standard"], cwd);
  if (untracked) {
    for (const line of untracked.split(/\r?\n/)) {
      if (line.trim()) files.add(line.trim());
    }
  }

  return Array.from(files).sort();
}

export const PATCH_EXCLUDED_PATHSPECS = [
  ":!pnpm-lock.yaml",
  ":!package-lock.json",
  ":!yarn.lock",
  ":!bun.lockb",
  ":!bun.lock",
  ":!Cargo.lock",
  ":!poetry.lock",
  ":!*.png",
  ":!*.jpg",
  ":!*.jpeg",
  ":!*.gif",
  ":!*.webp",
  ":!*.ico",
  ":!*.pdf",
  ":!*.zip",
  ":!*.tar.gz",
  ":!*.woff",
  ":!*.woff2",
  ":!*.ttf",
  ":!*.mp4"
] as const;

const MAX_UNTRACKED_PATCH_FILE_BYTES = 256 * 1024;

function buildUntrackedFilePatch(relPath: string, fullPath: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_UNTRACKED_PATCH_FILE_BYTES) {
    return null;
  }

  const buf = fs.readFileSync(fullPath);
  // Skip binary files containing NUL bytes
  const sampleLen = Math.min(buf.byteLength, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return null;
  }

  const normPath = relPath.replace(/\\/g, "/");
  const text = buf.toString("utf8").replace(/\r\n/g, "\n");
  const header = [
    `diff --git a/${normPath} b/${normPath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${normPath}`
  ];

  if (text.length === 0) {
    return header.join("\n") + "\n";
  }

  const hasTrailingNewline = text.endsWith("\n");
  const lines = hasTrailingNewline ? text.slice(0, -1).split("\n") : text.split("\n");
  const hunkHeader = `@@ -0,0 +1,${lines.length} @@`;
  const bodyLines = lines.map((l) => `+${l}`);
  if (!hasTrailingNewline) {
    bodyLines.push("\\ No newline at end of file");
  }
  return [...header, hunkHeader, ...bodyLines].join("\n") + "\n";
}

export function captureWorkingDiffPatch(
  baseSha: string,
  cwd: string = process.cwd()
): string {
  // 1. Tracked changes (git diff omits binary payloads by default; pathspecs exclude lockfiles/binaries)
  const trackedDiff =
    tryRunGit(["diff", baseSha, "--", ".", ...PATCH_EXCLUDED_PATHSPECS], cwd) ?? "";

  // 2. Newly created untracked text files (without mutating the Git index)
  const untrackedOut =
    tryRunGit(
      ["ls-files", "--others", "--exclude-standard", "--", ".", ...PATCH_EXCLUDED_PATHSPECS],
      cwd
    ) ?? "";

  const parts: string[] = [];
  if (trackedDiff.length > 0) {
    parts.push(trackedDiff.endsWith("\n") ? trackedDiff : `${trackedDiff}\n`);
  }

  if (untrackedOut.length > 0) {
    for (const rel of untrackedOut.split(/\r?\n/)) {
      const trimmed = rel.trim();
      if (!trimmed) continue;
      const patchChunk = buildUntrackedFilePatch(trimmed, path.join(cwd, trimmed));
      if (patchChunk) {
        parts.push(patchChunk);
      }
    }
  }

  return parts.join("");
}

export function applyPatchText(patchText: string, cwd: string = process.cwd()): void {
  const tmpFile = path.join(os.tmpdir(), `agent-brain-${Date.now()}.patch`);
  const normalized = patchText.endsWith("\n") ? patchText : `${patchText}\n`;
  fs.writeFileSync(tmpFile, normalized, "utf8");
  try {
    runGit(["apply", "--3way", "--ignore-space-change", tmpFile], cwd);
  } finally {
    fs.rmSync(tmpFile, { force: true });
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

export function commitAndPushWipBranch(
  taskId: string,
  cwd: string = process.cwd(),
  pushToOrigin = true
): { branchName: string; pushed: boolean; committed: boolean } {
  const safeId = taskId.replace(/[^a-zA-Z0-9._-]/g, "-");
  const branchName = `wip/${safeId}`;
  const current = getCurrentBranch(cwd);

  if (current !== branchName) {
    const exists = tryRunGit(["rev-parse", "--verify", branchName], cwd);
    if (exists) {
      runGit(["checkout", branchName], cwd);
    } else {
      runGit(["checkout", "-b", branchName], cwd);
    }
  }

  const status = runGit(["status", "--porcelain"], cwd);
  let committed = false;
  if (status.length > 0) {
    runGit(["add", "-A"], cwd);
    runGit(["commit", "-m", `wip(${taskId}): handoff snapshot`], cwd);
    committed = true;
  }

  let pushed = false;
  if (pushToOrigin && hasOriginRemote(cwd)) {
    runGit(["push", "-u", "origin", branchName, "--force-with-lease"], cwd);
    pushed = true;
  }

  return { branchName, pushed, committed };
}

export function fetchRebaseAndPushMain(
  defaultBranch: string,
  cwd: string = process.cwd()
): { landedSha: string } {
  if (!hasOriginRemote(cwd)) {
    throw new Error("Git 'origin' uzak deposu tanımlı değil; main dalına push yapılamadı.");
  }

  const dirty = runGit(["status", "--porcelain"], cwd);
  if (dirty.length > 0) {
    throw new Error(
      "Çalışma dizininde commit edilmemiş değişiklikler var. İniş öncesi tüm değişiklikleri commit edin."
    );
  }

  runGit(["fetch", "origin", defaultBranch], cwd);
  runGit(["rebase", `origin/${defaultBranch}`], cwd);
  runGit(["push", "origin", `HEAD:${defaultBranch}`], cwd);
  const landedSha = getHeadSha(cwd);
  return { landedSha };
}

export function runShellCommand(command: string, cwd: string = process.cwd()): {
  ok: boolean;
  exitCode: number;
  output: string;
} {
  const result = spawnSync(command, {
    cwd,
    shell: true,
    encoding: "utf8",
    stdio: "pipe"
  });

  const combined = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return {
    ok: result.status === 0,
    exitCode: result.status ?? 1,
    output: combined
  };
}
