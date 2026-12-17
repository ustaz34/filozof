import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { listRepoFiles, scanProjectCodeGraph } from "./indexer.js";

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(root: string, rel: string, content: string | Buffer): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com"
    }
  });
}

function initRepo(dir: string): void {
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "core.autocrlf", "false"]);
}

describe("indexer — #5 dosya listesi git'ten gelir", () => {
  it("honours .gitignore, skips nested worktrees, deleted files and the local cache", () => {
    const dir = makeTmpDir("ab-idx-git-");
    try {
      initRepo(dir);
      write(dir, ".gitignore", "dist-admin\n*.local\n");
      write(dir, "src/a.ts", "export const a = 1;\n");
      write(dir, "src/gone.ts", "export const g = 1;\n");
      write(dir, "src/örnek dosya.ts", "export const o = 1;\n");
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-qm", "init"]);
      // ignored build output, untracked new file, deleted tracked file, local cache, nested worktree
      write(dir, "dist-admin/bundle.js", "console.log(1);\n");
      write(dir, "src/new.ts", "export const n = 1;\n");
      fs.rmSync(path.join(dir, "src/gone.ts"));
      write(dir, ".agent-brain-local/x.ts", "export const cache = 1;\n");
      git(dir, ["worktree", "add", "-q", ".claude/worktrees/wt1"]);

      const listed = listRepoFiles(dir);
      assert.equal(listed.source, "git");
      assert.deepEqual(listed.files, [".gitignore", "src/a.ts", "src/new.ts", "src/örnek dosya.ts"]);

      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      const fileNodes = scan.nodes.filter((n) => n.node_type === "file").map((n) => n.path_or_name);
      assert.deepEqual(fileNodes.sort(), ["src/a.ts", "src/new.ts", "src/örnek dosya.ts"]);
      assert.equal(scan.file_source, "git");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the directory walker outside a git repository", () => {
    const dir = makeTmpDir("ab-idx-walk-");
    try {
      write(dir, "src/a.ts", "export const a = 1;\n");
      write(dir, "node_modules/x/index.js", "module.exports = 1;\n");
      write(dir, ".agent-brain-local/c.ts", "export const c = 1;\n");
      const listed = listRepoFiles(dir);
      assert.equal(listed.source, "walk");
      assert.deepEqual(listed.files, ["src/a.ts"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
