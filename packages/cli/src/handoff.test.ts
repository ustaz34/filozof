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

      const env = { ...process.env, HOME: home, USERPROFILE: home, BRAIN_API_KEY: "abk_test", AGENT_BRAIN_URL: url };
      const first = await runCli(["handoff", "t1", "--no-push", "--url", url], repo, env);
      assert.equal(first.status, 1, first.out);
      assert.equal(handoffs.length, 1, "devir sunucuya kaydedilmedi");
      const patch = String(handoffs[0]!.patch_text);
      assert.ok(patch.includes("yeni-öğe.ts"));
      assert.ok(!patch.includes("abk_secret"));
      assert.ok(!patch.includes("notlar.txt"));
      assert.ok(first.out.includes("Devir sunucuya kaydedildi"), first.out);
      assert.ok(first.out.includes("KANCA REDDETTI"), first.out);
      assert.match(first.out, /artık wip\/t1 dalında[^]*git checkout (main|master)/, "the next job would start on top of this one");
      assert.ok(first.out.includes(".agent-brain-local/credentials.json"), "atlanan dosya listelenmedi");

      fs.rmSync(hook);
      // A key in a changed file: nothing is sent, nothing is committed, and its value is not printed.
      const key = "ghp_" + "a1B2".repeat(9);
      fs.writeFileSync(path.join(repo, "ayar.ts"), `export const t = "${key}";\n`);
      const refused = await runCli(["handoff", "t1", "--no-push", "--url", url], repo, env);
      assert.equal(refused.status, 1, refused.out);
      assert.match(refused.out, /ayar\.ts/);
      assert.ok(!refused.out.includes(key));
      assert.equal(handoffs.length, 1);
      assert.equal(git(repo, "rev-list", "--count", "HEAD"), "1");
      const knowingly = await runCli(["handoff", "t1", "--no-commit", "--allow-secrets", "--url", url], repo, env);
      assert.equal(knowingly.status, 0, knowingly.out);
      assert.equal(handoffs.length, 2);
      fs.rmSync(path.join(repo, "ayar.ts"));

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

describe("terminalden devir ve devralma", () => {
  /** A brain with one task in it; answers what the CLI asks and records what it sends. */
  async function withTask(fn: (repo: string, run: (args: string[], env?: NodeJS.ProcessEnv) => Promise<string>, sent: Array<{ url: string; body: Record<string, unknown> }>) => Promise<void>) {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ab-devir-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-devir-home-"));
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        if (req.method === "GET" && req.url === "/api/demo/tasks/t1") {
          return res.end(
            JSON.stringify({
              task: { task_id: "t1" },
              handoff_snapshot: {
                task_id: "t1",
                original_goal: "asıl hedef",
                current_cursor: { phase: "testing", next_immediate_action: "asıl adım" },
                dead_ends_do_not_repeat: ["denendi"],
                files_touched_and_learned: [{ path: "eski.ts", note: "önemli not" }],
                workspace_ref: { base_main_sha: "x" },
                updated_at: 1
              }
            })
          );
        }
        sent.push({ url: req.url ?? "", body: JSON.parse(data || "{}") as Record<string, unknown> });
        res.end(JSON.stringify({ task: { task_id: "t1" }, patch_ref: "r2:eski" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    git(repo, "init", "-q", "-b", "main");
    fs.writeFileSync(
      path.join(repo, ".agent-brain.json"),
      JSON.stringify({ projectId: "demo", workerUrl: url, lanes: [{ id: "app", paths: ["**"], testCommand: "true" }] })
    );
    git(repo, "add", "-A");
    git(repo, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "base");
    try {
      await fn(
        repo,
        async (args, env = {}) => {
          const base = { ...process.env, HOME: home, USERPROFILE: home, BRAIN_API_KEY: "abk_test", AGENT_BRAIN_URL: url, AGENT_BRAIN_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "" };
          const r = await runCli(args, repo, { ...base, ...env });
          assert.equal(r.status, 0, r.out);
          return r.out;
        },
        sent
      );
    } finally {
      server.closeAllConnections();
      server.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  it("bayraksız handoff önceki hedefi, adımı ve çıkmazları ezmez; eski yamayı söyler, yalnız istenince siler", async () => {
    await withTask(async (_repo, run, sent) => {
      const out = await run(["handoff", "t1", "--no-commit", "--dead-end", "yeni çıkmaz"]);
      const snap = sent[0]!.body.snapshot as Record<string, any>;
      assert.equal(snap.original_goal, "asıl hedef");
      assert.deepEqual(snap.current_cursor, { phase: "testing", next_immediate_action: "asıl adım" });
      assert.deepEqual(snap.dead_ends_do_not_repeat, ["denendi", "yeni çıkmaz"]);
      assert.deepEqual(snap.files_touched_and_learned, [{ path: "eski.ts", note: "önemli not" }]);
      assert.ok(!("patch_text" in sent[0]!.body) && !("session_id" in sent[0]!.body));
      assert.match(out, /ESKİ bir yama duruyor/);
      await run(["handoff", "t1", "--no-commit", "--clear-patch", "--goal", "yeni hedef"]);
      assert.equal(sent[1]!.body.patch_text, "");
      assert.equal((sent[1]!.body.snapshot as Record<string, unknown>).original_goal, "yeni hedef");
    });
  });

  it("resume düz terminalde yalnız okur; Claude oturumunda o oturumu sahip yapar", async () => {
    await withTask(async (_repo, run, sent) => {
      assert.match(await run(["resume", "t1"]), /sahibi değişmedi/);
      assert.equal(sent[0]!.body.peek, true);
      assert.ok(!("new_session_id" in sent[0]!.body));
      await run(["resume", "t1", "--takeover"], { CLAUDE_CODE_SESSION_ID: "claude-1" });
      assert.equal(sent[1]!.body.new_session_id, "claude-1");
      assert.equal(sent[1]!.body.takeover, true);
      assert.ok(!("peek" in sent[1]!.body));
    });
  });
});
