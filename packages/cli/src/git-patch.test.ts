import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { applyPatchText, captureHandoffPatch, runGit, runGitRaw } from "./git.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initRepo(dir: string): void {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "core.autocrlf", "false");
}

/** Deterministic pseudo-random bytes (NULs included) so the file is binary. */
function binaryBytes(size: number, seed: number): Buffer {
  const buf = Buffer.alloc(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    buf[i] = x & 0xff;
  }
  return buf;
}

function snapshotTree(root: string): Map<string, { sha: string; exec: boolean }> {
  const out = new Map<string, { sha: string; exec: boolean }>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      const rel = path.relative(root, abs).split(path.sep).join("/");
      const data = fs.readFileSync(abs);
      const exec = (fs.statSync(abs).mode & 0o111) !== 0;
      out.set(rel, { sha: execFileSync("git", ["hash-object", "--stdin"], { input: data }).toString().trim(), exec });
    }
  };
  walk(root);
  return out;
}

describe("handoff yaması (#11 #12 #15)", () => {
  it("runGitRaw 1 MiB üstü çıktıyı kesmeden döndürür ve son satırı kırpmaz", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-raw-"));
    try {
      initRepo(dir);
      const big = "x".repeat(3 * 1024 * 1024) + "\n";
      fs.writeFileSync(path.join(dir, "big.txt"), big);
      git(dir, "add", "big.txt");
      const out = runGitRaw(["show", ":big.txt"], dir);
      assert.equal(out.length, big.length);
      assert.equal(out.toString("utf8").endsWith("\n"), true);
      // runGit is for single values only and throws loudly on failure
      assert.throws(() => runGit(["rev-parse", "--verify", "yok-boyle-bir-ref"], dir), /başarısız oldu/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ikili, CRLF, çalıştırma izni, Türkçe adlı ve >256KB izlenmeyen dosyalar başka klonda birebir çıkar", () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "ab-patch-src-"));
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), "ab-patch-dst-"));
    try {
      initRepo(work);
      fs.writeFileSync(path.join(work, "tracked.txt"), "satır 1\nsatır 2\n");
      fs.writeFileSync(path.join(work, "silinecek.txt"), "bu dosya silinecek\n");
      fs.writeFileSync(path.join(work, "logo.png"), binaryBytes(4096, 7));
      fs.writeFileSync(path.join(work, ".gitignore"), "ignored.log\n");
      git(work, "add", "-A");
      git(work, "commit", "-qm", "base");
      const baseSha = git(work, "rev-parse", "HEAD");

      // Working-tree changes (none staged, most untracked)
      fs.writeFileSync(path.join(work, "tracked.txt"), "satır 1\nsatır 2 değişti\nson satır boş değil");
      fs.rmSync(path.join(work, "silinecek.txt"));
      fs.writeFileSync(path.join(work, "logo.png"), binaryBytes(4096, 8)); // modified binary
      fs.writeFileSync(path.join(work, "yeni.bin"), binaryBytes(300 * 1024, 9)); // untracked binary > 256KB
      fs.writeFileSync(path.join(work, "windows.txt"), "a\r\nb\r\nc\r\n"); // CRLF
      fs.writeFileSync(path.join(work, "çalıştır.sh"), "#!/bin/sh\necho ö\n");
      fs.chmodSync(path.join(work, "çalıştır.sh"), 0o755);
      fs.mkdirSync(path.join(work, "klasör ğüş"), { recursive: true });
      fs.writeFileSync(path.join(work, "klasör ğüş", "öğe.ts"), "export const ö = 1;\n");
      fs.writeFileSync(path.join(work, "büyük.txt"), "satır\n".repeat(70_000)); // > 256 KB text
      fs.writeFileSync(path.join(work, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])); // not UTF-8
      fs.writeFileSync(path.join(work, "bos-son-satir.txt"), "a\n\n");
      fs.writeFileSync(path.join(work, "ignored.log"), "gizli değil ama yok sayılır\n");
      fs.writeFileSync(path.join(work, "package-lock.json"), "{}\n");
      fs.mkdirSync(path.join(work, ".agent-brain-local"));
      fs.writeFileSync(path.join(work, ".agent-brain-local", "credentials.json"), '{"BRAIN_API_KEY":"abk_x"}');

      const indexBefore = fs.readFileSync(path.join(work, ".git", "index"));
      const captured = captureHandoffPatch(baseSha, work);
      // the real index was not touched
      assert.deepEqual(fs.readFileSync(path.join(work, ".git", "index")), indexBefore);
      assert.ok(captured.patch.endsWith("\n"));
      assert.ok(captured.files.includes("çalıştır.sh"), captured.files.join(","));
      assert.ok(captured.files.includes("klasör ğüş/öğe.ts"));
      assert.ok(!captured.files.includes("ignored.log"));
      assert.deepEqual(
        captured.skipped.map((s) => s.path).sort(),
        [".agent-brain-local/credentials.json", "package-lock.json"]
      );
      assert.ok(!captured.patch.includes("abk_x"));

      // Round trip through JSON (what the server stores) and apply on a clean clone of base
      const transported = JSON.parse(JSON.stringify({ patch_text: captured.patch })) as { patch_text: string };
      git(os.tmpdir(), "clone", "-q", work, clone);
      git(clone, "config", "core.autocrlf", "false");
      git(clone, "checkout", "-q", baseSha);
      applyPatchText(transported.patch_text, clone);

      const expected = snapshotTree(work);
      expected.delete("ignored.log");
      expected.delete("package-lock.json");
      expected.delete(".agent-brain-local/credentials.json");
      const actual = snapshotTree(clone);
      assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort());
      for (const [rel, info] of expected) {
        assert.deepEqual(actual.get(rel), info, `dosya farklı: ${rel}`);
      }
      assert.equal(fs.statSync(path.join(clone, "çalıştır.sh")).mode & 0o111, 0o111);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
      fs.rmSync(clone, { recursive: true, force: true });
    }
  });

  it("geçersiz baz commit'te boş yama döndürmek yerine hata verir", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-patch-err-"));
    try {
      initRepo(dir);
      fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "base");
      assert.throws(() => captureHandoffPatch("0000000000000000000000000000000000000001", dir), /başarısız oldu/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
