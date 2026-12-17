import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ensureLocalStateGitignored,
  getChangedFilesAgainstBase,
  getDirtyPaths,
  isLocalStateGitignored
} from "./git.js";

const CLI_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function tmpRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-gi-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "T");
  return dir;
}

describe(".agent-brain-local/ gitignore (#9)", () => {
  it(".gitignore yoksa oluşturur, varsa sonuna ekler, ikinci çağrıda değiştirmez, CRLF'i korur", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-gi-unit-"));
    try {
      const first = ensureLocalStateGitignored(dir);
      assert.equal(first.changed, true);
      const once = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
      assert.ok(once.includes(".agent-brain-local/\n"));
      assert.equal(ensureLocalStateGitignored(dir).changed, false);
      assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), once);

      fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules\r\ndist");
      ensureLocalStateGitignored(dir);
      const crlf = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
      assert.ok(crlf.startsWith("node_modules\r\ndist\r\n\r\n"));
      assert.ok(crlf.endsWith(".agent-brain-local/\r\n"));
      assert.ok(!/[^\r]\n/.test(crlf));

      for (const variant of ["/.agent-brain-local/", ".agent-brain-local", ".agent-brain-local/**"]) {
        fs.writeFileSync(path.join(dir, ".gitignore"), `${variant}\n`);
        assert.equal(ensureLocalStateGitignored(dir).changed, false, variant);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("land kirlilik kontrolü ve değişen dosya listesi .agent-brain-local/'ı saymaz (gitignore olmasa bile)", () => {
    const dir = tmpRepo();
    try {
      fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "base");
      fs.mkdirSync(path.join(dir, ".agent-brain-local"));
      fs.writeFileSync(path.join(dir, ".agent-brain-local", "index-cache.json"), "{}");
      assert.equal(isLocalStateGitignored(dir), false);
      assert.deepEqual(getDirtyPaths(dir), []);
      assert.deepEqual(getChangedFilesAgainstBase("main", dir), []);
      fs.writeFileSync(path.join(dir, "öğe.ts"), "x\n");
      assert.deepEqual(getDirtyPaths(dir), ["öğe.ts"]);
      assert.deepEqual(getChangedFilesAgainstBase("main", dir), ["öğe.ts"]);
      ensureLocalStateGitignored(dir);
      assert.equal(isLocalStateGitignored(dir), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("agent-brain init .gitignore'a .agent-brain-local/ ekler", () => {
    const dir = tmpRepo();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-gi-home-"));
    try {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "gi-demo" }));
      fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      delete (env as Record<string, string | undefined>).BRAIN_API_KEY;
      delete (env as Record<string, string | undefined>).AGENT_BRAIN_URL;
      const res = spawnSync(process.execPath, [CLI_BIN, "init", "--yes", "--skip-migrate", "--url", "https://brain.test"], {
        cwd: dir,
        env,
        encoding: "utf8"
      });
      assert.equal(res.status, 0, res.stderr + res.stdout);
      assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8").includes("node_modules/\n"), true);
      assert.equal(isLocalStateGitignored(dir), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
