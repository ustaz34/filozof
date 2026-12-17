import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const CLI_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => (out += String(c)));
    child.stderr.on("data", (c) => (out += String(c)));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out }));
  });
}

describe("handoff sağlamlığı (#24)", () => {
  it("devir commit'ten ÖNCE kaydedilir, kanca reddi açıkça raporlanır, yok sayılan/yerel dosyalar commit'lenmez", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ab-handoff-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-handoff-home-"));
    const handoffs: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        if (req.method === "POST" && req.url?.endsWith("/handoff")) {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          handoffs.push(parsed);
          res.end(JSON.stringify({ task: { task_id: parsed.task_id }, patch_ref: null }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: "Not found" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    try {
      git(repo, "init", "-q", "-b", "main");
      git(repo, "config", "user.email", "t@example.com");
      git(repo, "config", "user.name", "T");
      fs.writeFileSync(path.join(repo, ".gitignore"), "scratch/\n");
      fs.writeFileSync(
        path.join(repo, ".agent-brain.json"),
        JSON.stringify({ projectId: "demo", workerUrl: url, lanes: [{ id: "app", paths: ["**"], testCommand: "true" }] })
      );
      fs.writeFileSync(path.join(repo, "app.ts"), "export const a = 1;\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "base");

      fs.writeFileSync(path.join(repo, "app.ts"), "export const a = 2;\n");
      fs.writeFileSync(path.join(repo, "yeni-öğe.ts"), "export const b = 1;\n");
      fs.mkdirSync(path.join(repo, "scratch"));
      fs.writeFileSync(path.join(repo, "scratch", "notlar.txt"), "çöp\n");
      fs.mkdirSync(path.join(repo, ".agent-brain-local"));
      fs.writeFileSync(path.join(repo, ".agent-brain-local", "credentials.json"), '{"BRAIN_API_KEY":"abk_secret"}');

      const hook = path.join(repo, ".git", "hooks", "pre-commit");
      fs.writeFileSync(hook, "#!/bin/sh\necho 'KANCA REDDETTI: lint hatasi' >&2\nexit 1\n");
      fs.chmodSync(hook, 0o755);

      const env = { ...process.env, HOME: home, USERPROFILE: home, BRAIN_API_KEY: "abk_test" };
      const first = await runCli(["handoff", "t1", "--no-push", "--url", url], repo, env);
      assert.equal(first.status, 1, first.out);
      assert.equal(handoffs.length, 1, "devir sunucuya kaydedilmedi");
      const patch = String(handoffs[0]!.patch_text);
      assert.ok(patch.includes("yeni-öğe.ts"));
      assert.ok(!patch.includes("abk_secret"));
      assert.ok(!patch.includes("notlar.txt"));
      assert.ok(first.out.includes("Devir sunucuya kaydedildi"), first.out);
      assert.ok(first.out.includes("KANCA REDDETTI"), first.out);
      assert.ok(first.out.includes(".agent-brain-local/credentials.json"), "atlanan dosya listelenmedi");

      fs.rmSync(hook);
      const second = await runCli(["handoff", "t1", "--no-push", "--url", url], repo, env);
      assert.equal(second.status, 0, second.out);
      assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "wip/t1");
      const committed = git(repo, "-c", "core.quotePath=false", "show", "--name-only", "--format=", "HEAD").split("\n").sort();
      assert.deepEqual(committed, ["app.ts", "yeni-öğe.ts"]);
      assert.ok(second.out.includes("+ yeni-öğe.ts"), second.out);
      // ignored + local files stay untracked in the working tree
      assert.ok(fs.existsSync(path.join(repo, "scratch", "notlar.txt")));
      assert.equal(git(repo, "ls-files", ".agent-brain-local"), "");
    } finally {
      server.closeAllConnections();
      server.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
