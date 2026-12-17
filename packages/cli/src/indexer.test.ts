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

describe("indexer — #14 CRLF/BOM ve sürüm özetin parçası", () => {
  it("produces the same content_hash for LF, CRLF and BOM+CRLF checkouts", () => {
    const hashes: string[] = [];
    for (const variant of ["lf", "crlf", "bom"]) {
      const dir = makeTmpDir(`ab-idx-eol-${variant}-`);
      try {
        const lf = 'import { b } from "./b";\nexport const a = b + 1;\n';
        const text = variant === "lf" ? lf : lf.replace(/\n/g, "\r\n");
        write(dir, "src/a.ts", variant === "bom" ? `\uFEFF${text}` : text);
        write(dir, "src/b.ts", "export const b = 1;\n");
        const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
        const node = scan.nodes.find((n) => n.node_id === "file:src/a.ts");
        assert.ok(node?.content_hash);
        hashes.push(node.content_hash);
        assert.ok(
          scan.edges.some((e) => e.from_node === "file:src/a.ts" && e.to_node === "file:src/b.ts")
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    assert.equal(new Set(hashes).size, 1);
  });

  it("streams CRLF split across read chunks correctly", () => {
    const dir = makeTmpDir("ab-idx-eol-chunk-");
    try {
      // 1 MiB read buffer: put a CRLF exactly on the chunk boundary
      const pad = "x".repeat(1024 * 1024 - 1);
      write(dir, "a.sql", `${pad}\r\nCREATE TABLE t1 (id int);\r\n`);
      write(dir, "b.sql", `${pad}\nCREATE TABLE t1 (id int);\n`);
      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      const a = scan.nodes.find((n) => n.node_id === "file:a.sql");
      const b = scan.nodes.find((n) => n.node_id === "file:b.sql");
      assert.ok(a?.content_hash);
      assert.equal(a.content_hash, b?.content_hash);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("indexer — #7 büyük dosyalar sessizce atlanmaz", () => {
  it("keeps nodes for files over 512 KB and analyses a bounded head of huge files", async () => {
    const { ANALYZE_HEAD_BYTES } = await import("./indexer.js");
    const dir = makeTmpDir("ab-idx-big-");
    try {
      write(dir, "src/dep.ts", "export const d = 1;\n");
      // ~1 MB generated types file: imports at the top must still be seen
      write(
        dir,
        "src/types/supabase.ts",
        `import { d } from "../dep";\nexport type Json = string;\n${"// filler line\n".repeat(70000)}`
      );
      // larger than the analysis head: DDL in the head is indexed, the tail is not
      write(
        dir,
        "supabase/migrations/1_big.sql",
        `CREATE TABLE head_table (id int);\n${"-- x\n".repeat(Math.ceil(ANALYZE_HEAD_BYTES / 5) + 10)}CREATE TABLE tail_table (id int);\n`
      );
      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      assert.ok(scan.nodes.some((n) => n.node_id === "file:src/types/supabase.ts"));
      assert.ok(
        scan.edges.some(
          (e) => e.from_node === "file:src/types/supabase.ts" && e.to_node === "file:src/dep.ts"
        )
      );
      const big = scan.nodes.find((n) => n.node_id === "file:supabase/migrations/1_big.sql");
      assert.ok(big);
      assert.match(big.summary ?? "", /büyük dosya/);
      assert.ok(scan.edges.some((e) => e.to_node === "table:head_table"));
      assert.ok(!scan.edges.some((e) => e.to_node === "table:tail_table"));
      assert.deepEqual(scan.large_files.sort(), ["src/types/supabase.ts", "supabase/migrations/1_big.sql"]);
      assert.deepEqual(scan.truncated_files, ["supabase/migrations/1_big.sql"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("indexer — #14 eski önbellekten yükseltme", () => {
  it("re-sends every file exactly once after the indexer version changes", async () => {
    const crypto = await import("node:crypto");
    const dir = makeTmpDir("ab-idx-ver-");
    try {
      const content = "export const a = 1;\n";
      write(dir, "src/a.ts", content);
      // cache written by the old indexer: plain sha256 of the raw text
      const legacy = { "src/a.ts": crypto.createHash("sha256").update(content).digest("hex").slice(0, 16) };
      const first = scanProjectCodeGraph({ cwd: dir, config: null, previousCache: legacy });
      assert.equal(first.changed_files, 1);
      const second = scanProjectCodeGraph({ cwd: dir, config: null, previousCache: first.next_cache });
      assert.equal(second.changed_files, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
