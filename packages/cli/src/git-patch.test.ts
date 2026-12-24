import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { applyPatchText, captureHandoffPatch, secretsToShare, runGit, runGitAsync, runGitRaw } from "./git.js";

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
      fs.writeFileSync(path.join(work, "araç.sh"), "#!/bin/sh\n");
      git(work, "add", "-A");
      git(work, "commit", "-qm", "base");
      const baseSha = git(work, "rev-parse", "HEAD");

      // Working-tree changes (only a mode change is staged, most are untracked)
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
      // A filesystem without an executable bit (NTFS) can only record it in git's index
      fs.chmodSync(path.join(work, "araç.sh"), 0o755);
      git(work, "update-index", "--chmod=+x", "araç.sh");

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
      // -c at clone time: a later `config` would leave a checkout made under the machine's core.autocrlf
      git(os.tmpdir(), "clone", "-q", "-c", "core.autocrlf=false", work, clone);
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
      assert.match(git(clone, "ls-files", "-s", "--", "araç.sh"), /^100755 /);
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(path.join(clone, "çalıştır.sh")).mode & 0o111, 0o111);
      }
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
      fs.rmSync(clone, { recursive: true, force: true });
    }
  });

  it("yalnız zaman damgası değişmiş dosyaya yama uygulanır; dizinle aynı anda yapılan aynı boyutlu değişiklik yamaya girer", () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "ab-stat-src-"));
    try {
      initRepo(work);
      const file = path.join(work, "a.txt");
      const at = new Date("2026-01-01T00:00:00Z");
      fs.writeFileSync(file, "aaaa\n");
      fs.utimesSync(file, at, at);
      git(work, "add", "-A");
      git(work, "commit", "-qm", "base");
      const sha = git(work, "rev-parse", "HEAD");
      // same size, same time as the entry in the index, which is as old as the file itself
      fs.writeFileSync(file, "bbbb\n");
      fs.utimesSync(file, at, at);
      fs.utimesSync(path.join(work, ".git", "index"), at, at);
      const { patch } = captureHandoffPatch(sha, work);
      assert.match(patch, /^\+bbbb$/m);

      git(work, "checkout", "-q", "-f", "HEAD", "--", ".");
      fs.writeFileSync(file, "aaaa\n");
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(file, later, later);
      applyPatchText(patch, work);
      assert.equal(fs.readFileSync(file, "utf8").trim(), "bbbb");
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });

  it("core.autocrlf ayarı farklı iki makine arasında yama uygulanır, satır sonu hedefin ayarını izler", () => {
    for (const [from, to] of [["true", "true"], ["true", "false"], ["false", "true"], ["false", "false"]]) {
      const work = fs.mkdtempSync(path.join(os.tmpdir(), "ab-eol-src-"));
      const clone = fs.mkdtempSync(path.join(os.tmpdir(), "ab-eol-dst-"));
      const text = (autocrlf: string, ...lines: string[]) => lines.map((l) => l + (autocrlf === "true" ? "\r\n" : "\n")).join("");
      try {
        initRepo(work);
        git(work, "config", "core.autocrlf", from!);
        fs.writeFileSync(path.join(work, "a.txt"), text(from!, "1", "2"));
        git(work, "add", "-A");
        git(work, "commit", "-qm", "base");
        fs.writeFileSync(path.join(work, "a.txt"), text(from!, "1", "2 değişti"));
        fs.writeFileSync(path.join(work, "b.txt"), text(from!, "yeni"));
        const { patch } = captureHandoffPatch(git(work, "rev-parse", "HEAD"), work);

        git(os.tmpdir(), "clone", "-q", "-c", `core.autocrlf=${to}`, work, clone);
        applyPatchText(patch, clone);
        assert.equal(fs.readFileSync(path.join(clone, "a.txt"), "utf8"), text(to!, "1", "2 değişti"), `${from} -> ${to}`);
        assert.equal(fs.readFileSync(path.join(clone, "b.txt"), "utf8"), text(to!, "yeni"), `${from} -> ${to}`);
      } finally {
        fs.rmSync(work, { recursive: true, force: true });
        fs.rmSync(clone, { recursive: true, force: true });
      }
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

describe("git that never ends", () => {
  it("is stopped, so a dead connection cannot hold the landing queue", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-hang-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      const env = { ...process.env, GIT_ALLOW_PROTOCOL: "ext" };
      const started = Date.now();
      await assert.rejects(runGitAsync(["fetch", "ext::sleep 30"], dir, { env, timeoutMs: 700 }), /içinde bitmedi/);
      assert.throws(() => runGit(["fetch", "ext::sleep 30"], dir, { env, timeoutMs: 700 }), /içinde bitmedi/);
      assert.ok(Date.now() - started < 20_000);
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows: the synchronous variant ends git alone; its helper keeps the folder for a few seconds.
      }
    }
  });
});

describe("devirle verilecek anahtarlar", () => {
  it("UTF-16 dosyada, yamaya girmeyen dosyada ve itilmemiş eski commit'te de bulunur; değişmemiş satırda ve itilmiş commit'te aranmaz", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-sir-"));
    const key = (c: string) => "ghp_" + c.repeat(36);
    const put = (rel: string, data: string | Buffer) => fs.writeFileSync(path.join(dir, rel), data);
    try {
      git(dir, "init", "-q", "-b", "main");
      for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"]]) git(dir, "config", k!, v!);
      put("eski.txt", Buffer.from("\ufeffeski=" + key("e") + "\n", "utf16le"));
      git(dir, "add", ".");
      git(dir, "commit", "-qm", "taban");
      const base = git(dir, "rev-parse", "HEAD");
      git(dir, "remote", "add", "origin", dir);
      git(dir, "update-ref", "refs/remotes/origin/main", base);
      put("gecici.ts", key("g"));
      put("resim.bin", binaryBytes(6000, 3));
      git(dir, "add", ".");
      git(dir, "commit", "-qm", "yanlışlıkla");
      git(dir, "rm", "-q", "gecici.ts");
      git(dir, "commit", "-qm", "geri");
      put("eski.txt", Buffer.from("\ufeffeski=" + key("e") + "\nyeni satır\n", "utf16le"));
      put("ps.txt", Buffer.from("\ufefft=" + key("p") + "\n", "utf16le"));
      put("package-lock.json", JSON.stringify({ t: key("l") }));
      const files = () => secretsToShare(captureHandoffPatch(base, dir), base, dir, "wip/x").found.map((s) => s.file).sort();
      assert.deepEqual(files(), ["gecici.ts", "package-lock.json", "ps.txt"]);
      assert.deepEqual(secretsToShare(captureHandoffPatch(base, dir), base, dir).found.map((s) => s.file).sort(), ["package-lock.json", "ps.txt"]);
      git(dir, "update-ref", "refs/remotes/origin/x", "HEAD");
      assert.deepEqual(files(), ["package-lock.json", "ps.txt"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("itilecek geçmişin tamamına bakar: taban origin'de olmasa da, var olan WIP dalında, birleştirmede, mesajda, başka uzak depoda olsa da", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-sir2-"));
    const key = (c: string) => "ghp_" + c.repeat(36);
    const put = (rel: string, data: string | Buffer) => fs.writeFileSync(path.join(dir, rel), data);
    const commit = (msg: string) => {
      git(dir, "add", ".");
      git(dir, "commit", "-qm", msg);
    };
    try {
      initRepo(dir);
      git(dir, "remote", "add", "origin", dir);
      put("a.txt", "bir\n");
      commit("ilk");
      git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
      put("yerel.txt", key("y"));
      commit("yalnız yerel ana dalda");
      git(dir, "update-ref", "refs/remotes/yedek/main", "HEAD");
      git(dir, "checkout", "-qb", "wip/t");
      put("wip.txt", key("w"));
      commit("eski devir");
      git(dir, "checkout", "-q", "main");
      git(dir, "checkout", "-qb", "yan");
      put("a.txt", "yan\n");
      commit("yan");
      git(dir, "checkout", "-q", "main");
      put("a.txt", "ana\n");
      commit("ana token=" + key("m"));
      assert.throws(() => git(dir, "merge", "yan"));
      put("a.txt", "çözüm " + key("b") + "\n");
      put("birlesen.txt", Buffer.from("\ufefft=" + key("u") + "\n", "utf16le"));
      for (const [k, v] of [["color.ui", "always"], ["diff.noprefix", "true"], ["log.showRoot", "false"]]) git(dir, "config", k!, v!);
      commit("birleştir");
      put("a.txt", "temiz\n");
      commit("temizle");
      put("anahtar.db", Buffer.concat([binaryBytes(3000, 5), Buffer.from("\0" + key("d") + "\0")]));
      const base = git(dir, "rev-parse", "HEAD");
      assert.deepEqual(
        secretsToShare(captureHandoffPatch(base, dir), base, dir, "wip/t").found.map((s) => s.file).sort(),
        ["(commit mesajı)", "a.txt", "anahtar.db", "birlesen.txt", "wip.txt", "yerel.txt"]
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
