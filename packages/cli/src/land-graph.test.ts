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

describe("land: post-landing code graph sync (#17) and config 403 (#32)", () => {
  it("sends the landed files' graph in chunks with session/task/changed_at, and lands although config PUT is 403", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ab-landgraph-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-landgraph-home-"));
    const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        const sub = (req.url ?? "").replace(/^\/api\/[^/]+\//, "");
        const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
        calls.push({ method: req.method ?? "", path: sub, body: parsed });
        const ok = (b: unknown) => res.end(JSON.stringify(b));
        if (sub === "config" && req.method === "PUT") {
          res.statusCode = 403;
          return ok({ ok: false, code: "admin_required", error: "DASHBOARD_TOKEN gerekir" });
        }
        if (sub === "landing/acquire")
          return ok({ queue_id: "q1", status: "token_granted", lane_id: "core", effective_lock_key: "__GLOBAL_SERIAL__", token_expires_at: Date.now() + 60_000, reverify_required: false, latest_main_sha: null });
        if (sub === "landing/renew") return ok({ ok: true, expires_at: Date.now() + 60_000 });
        if (sub === "landing/complete") return ok({ entry: { id: "q1", status: "landed" }, promoted_next: null });
        if (sub === "graph/sync") {
          const nodes = (parsed.nodes as unknown[]) ?? [];
          const edges = (parsed.edges as unknown[]) ?? [];
          return ok({ upserted_nodes: nodes.length, skipped_unchanged: 0, upserted_edges: edges.length, deleted_nodes: 0, stale_memories_marked: 0, vector_indexed: 0 });
        }
        if (sub === "interface-changes") return ok({ ok: true, notified: ["other"] });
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
        JSON.stringify({ projectId: "demo", workerUrl: url, lanes: [{ id: "core", paths: ["**"], testCommand: "node -e 0", mode: "serial" }] })
      );
      fs.writeFileSync(path.join(work, ".gitignore"), ".agent-brain-local/\n");
      fs.writeFileSync(path.join(work, "README.md"), "base\n");
      fs.mkdirSync(path.join(work, "src"));
      fs.writeFileSync(path.join(work, "src", "lib.ts"), "export const kept = 1;\nexport const gone = 1;\n");
      git(work, "add", "-A");
      git(work, "commit", "-qm", "base");
      git(work, "push", "-q", "-u", "origin", "main");

      git(work, "checkout", "-q", "-b", "wip/t-graph");
      fs.writeFileSync(path.join(work, "src", "lib.ts"), "export const kept = 2;\n");
      fs.writeFileSync(path.join(work, "src", "a.ts"), 'import { b } from "./b";\nexport const a = b;\n');
      fs.writeFileSync(path.join(work, "src", "b.ts"), 'import { c } from "./c";\nexport const b = c;\n');
      fs.writeFileSync(path.join(work, "src", "c.ts"), "export const c = 1;\n");
      git(work, "add", "-A");
      git(work, "commit", "-qm", "feature");

      const env = { ...process.env, HOME: home, USERPROFILE: home, BRAIN_API_KEY: "abk_test", AGENT_BRAIN_URL: url };
      const res = await runCli(["land", "--session", "sess-land", "--chunk-files", "1", "--url", url], work, env);
      assert.equal(res.status, 0, res.out);
      assert.match(res.out, /DASHBOARD_TOKEN/);
      assert.equal(calls.find((c) => c.path === "landing/complete")?.body.status, "landed");

      const syncs = calls.filter((c) => c.path === "graph/sync");
      assert.equal(syncs.length, 4, `expected one request per file, got ${syncs.length}`);
      const fileNodes = syncs.flatMap((c) =>
        ((c.body.nodes as Array<{ node_type: string; path_or_name: string }>) ?? []).filter((n) => n.node_type === "file").map((n) => n.path_or_name)
      );
      assert.deepEqual(fileNodes.sort(), ["src/a.ts", "src/b.ts", "src/c.ts", "src/lib.ts"]);
      // Sessions using what this landing removed are told before the map forgets the old edges.
      const notice = calls.findIndex((c) => c.path === "interface-changes");
      assert.ok(notice >= 0 && notice < calls.indexOf(syncs[0]!));
      assert.equal(calls[notice]!.body.session_id, "sess-land");
      assert.deepEqual(calls[notice]!.body.changes, [{ path: "src/lib.ts", names: [{ name: "gone", kind: "removed", detail: "" }] }]);
      assert.match(res.out, /1 oturuma haber verildi/);
      for (const s of syncs) {
        assert.equal(s.body.session_id, "sess-land");
        assert.equal(s.body.task_id, "t-graph");
        assert.equal(typeof s.body.changed_at, "number");
      }
      assert.match(res.out, /4 parça/);
    } finally {
      server.closeAllConnections();
      server.close();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
