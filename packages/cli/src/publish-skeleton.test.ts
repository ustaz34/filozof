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

describe("publish-skeleton (#25)", () => {
  it("yalnız adı verilen dosyaları origin/main üzerine ayrı commit olarak, iniş jetonuyla iter", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ab-skel-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-skel-home-"));
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        const sub = (req.url ?? "").replace(/^\/api\/[^/]+\//, "");
        const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
        calls.push({ path: sub, body: parsed });
        const ok = (b: unknown) => res.end(JSON.stringify(b));
        if (sub === "landing/acquire")
          return ok({ queue_id: "q9", status: "token_granted", lane_id: "core", effective_lock_key: "__GLOBAL_SERIAL__", token_expires_at: Date.now() + 60_000, reverify_required: false, latest_main_sha: null });
        if (sub === "landing/renew") return ok({ ok: true, expires_at: Date.now() + 60_000 });
        if (sub === "landing/complete") return ok({ entry: { id: "q9", status: "landed" }, promoted_next: null });
        if (sub === "contracts") return ok({ contracts: [{ contract_id: "c-odeme" }] });
        if (sub === "contracts/skeleton")
          return ok({ ok: true, contract: { contract_id: parsed.contract_id }, notified_tasks: [] });
        res.statusCode = 404;
        ok({ ok: false, error: `Unknown API route: ${sub}` });
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    try {
      const origin = path.join(root, "origin.git");
      const work = path.join(root, "work");
      git(root, "init", "-q", "--bare", "-b", "main", origin);
      git(root, "clone", "-q", origin, work);
      git(work, "config", "user.email", "t@example.com");
      git(work, "config", "user.name", "T");
      git(work, "checkout", "-q", "-b", "main");
      fs.writeFileSync(
        path.join(work, ".agent-brain.json"),
        JSON.stringify({ projectId: "demo", workerUrl: url, lanes: [{ id: "core", paths: ["**"], testCommand: "true", mode: "serial" }] })
      );
      fs.writeFileSync(path.join(work, "README.md"), "base\n");
      git(work, "add", "-A");
      git(work, "commit", "-qm", "base");
      git(work, "push", "-q", "-u", "origin", "main");

      // feature branch with an unrelated, unfinished commit that must NOT reach main
      git(work, "checkout", "-q", "-b", "wip/feature");
      fs.writeFileSync(path.join(work, "yarim.ts"), "export const yarim = true;\n");
      git(work, "add", "-A");
      git(work, "commit", "-qm", "unfinished work");
      fs.mkdirSync(path.join(work, "shared", "tipler"), { recursive: true });
      fs.writeFileSync(path.join(work, "shared", "tipler", "sözleşme.ts"), "export interface Odeme { id: string }\n");
      fs.writeFileSync(path.join(work, "baska.ts"), "uncommitted other file\n");
      const branchHeadBefore = git(work, "rev-parse", "HEAD");

      const env = { ...process.env, HOME: home, USERPROFILE: home, BRAIN_API_KEY: "abk_test", AGENT_BRAIN_URL: url };
      // run from a subdirectory with a path relative to it
      const before = git(origin, "rev-parse", "main");
      const wrong = await runCli(["publish-skeleton", "c-odem", "tipler/sözleşme.ts", "--skip-typecheck", "--url", url], path.join(work, "shared"), env);
      assert.equal(wrong.status, 1);
      assert.match(wrong.out, /'c-odem' adında yayınlanmış bir sözleşme yok/);
      assert.equal(git(origin, "rev-parse", "main"), before);
      const res = await runCli(
        ["publish-skeleton", "--skip-typecheck", "c-odeme", "tipler/sözleşme.ts", "--url", url],
        path.join(work, "shared"),
        env
      );
      assert.equal(res.status, 0, res.out);

      const mainLog = git(origin, "log", "--format=%s", "main").split("\n");
      assert.deepEqual(mainLog, ["chore(skeleton): publish contract c-odeme types", "base"]);
      const files = git(origin, "-c", "core.quotePath=false", "show", "--name-only", "--format=", "main").split("\n");
      assert.deepEqual(files, ["shared/tipler/sözleşme.ts"]);
      assert.equal(git(origin, "show", "main:shared/tipler/sözleşme.ts"), "export interface Odeme { id: string }");

      // user's branch / working tree untouched, temp worktree removed
      assert.equal(git(work, "rev-parse", "HEAD"), branchHeadBefore);
      assert.equal(git(work, "rev-parse", "--abbrev-ref", "HEAD"), "wip/feature");
      assert.ok(fs.existsSync(path.join(work, "baska.ts")));
      assert.equal(git(work, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);

      const order = calls.map((c) => c.path);
      assert.ok(order.indexOf("landing/acquire") < order.indexOf("landing/complete"));
      assert.equal(calls.find((c) => c.path === "landing/complete")?.body.status, "landed");
      assert.equal(calls.find((c) => c.path === "contracts/skeleton")?.body.skeleton_sha, git(origin, "rev-parse", "main"));
      assert.deepEqual(calls.find((c) => c.path === "landing/acquire")?.body.changed_files, ["shared/tipler/sözleşme.ts"]);
    } finally {
      server.closeAllConnections();
      server.close();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
