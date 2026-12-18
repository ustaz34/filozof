import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const CLI_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");
const GIT = ["-c", "user.email=t@t", "-c", "user.name=t"];

interface Call {
  method: string;
  sub: string;
  body: Record<string, unknown>;
}

async function withBrain(
  state: { code_map_sha: string | null },
  fn: (url: string, calls: Call[]) => Promise<void>
): Promise<void> {
  const calls: Call[] = [];
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += String(c)));
    req.on("end", () => {
      const sub = (req.url ?? "").replace(/^\/api\/[^/]+\//, "").split("?")[0]!;
      const body = JSON.parse(data || "{}") as Record<string, unknown>;
      calls.push({ method: req.method ?? "", sub, body });
      res.setHeader("Content-Type", "application/json");
      if (sub === "radar") return res.end(JSON.stringify({ open_tasks: [], code_map_sha: state.code_map_sha }));
      if (sub === "graph/head") {
        state.code_map_sha = String(body.sha);
        return res.end(JSON.stringify({ ok: true, code_map_sha: body.sha }));
      }
      if (sub === "graph/sync") {
        const nodes = (body.nodes as unknown[]) ?? [];
        return res.end(
          JSON.stringify({ upserted_nodes: nodes.length, skipped_unchanged: 0, upserted_edges: 0, deleted_nodes: 0, stale_memories_marked: 0, vector_indexed: 0 })
        );
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function runCli(cwd: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd,
      env: { ...process.env, BRAIN_API_KEY: "abk_test", HOME: cwd, USERPROFILE: cwd }
    });
    let out = "";
    child.stdout.on("data", (c) => (out += String(c)));
    child.stderr.on("data", (c) => (out += String(c)));
    child.on("close", (code) => resolve({ code, out }));
  });
}

function makeRepo(url: string): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ab-since-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  fs.writeFileSync(
    path.join(repo, ".agent-brain.json"),
    JSON.stringify({ projectId: "demo", workerUrl: url, lanes: [{ id: "core", paths: ["**"], testCommand: "true", mode: "serial" }] })
  );
  fs.writeFileSync(path.join(repo, ".gitignore"), ".agent-brain-local/\n");
  fs.mkdirSync(path.join(repo, "src"));
  for (const n of ["a", "b", "c"]) fs.writeFileSync(path.join(repo, "src", `${n}.ts`), `export const ${n} = 1;\n`);
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", [...GIT, "commit", "-qm", "one"], { cwd: repo });
  return repo;
}

const head = (repo: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
const fileNodes = (calls: Call[]) =>
  calls
    .filter((c) => c.sub === "graph/sync")
    .flatMap((c) => ((c.body.nodes as Array<{ node_type: string; path_or_name: string }>) ?? []).filter((n) => n.node_type === "file"))
    .map((n) => n.path_or_name)
    .sort();

describe("index --since-brain (kod haritası CI olmadan güncel)", () => {
  it("first run indexes all and records the commit; later runs send only what git changed, deletions included", async () => {
    const state = { code_map_sha: null as string | null };
    await withBrain(state, async (url, calls) => {
      const repo = makeRepo(url);
      try {
        const first = await runCli(repo, ["index", "--since-brain"]);
        assert.equal(first.code, 0, first.out);
        assert.deepEqual(fileNodes(calls), [".agent-brain.json", "src/a.ts", "src/b.ts", "src/c.ts"] /* JSON is indexed as data since glossary v4 */);
        assert.equal(state.code_map_sha, head(repo));

        // a new commit on main changes b, deletes c, adds d; the local cache is gone (fresh cloud clone)
        fs.rmSync(path.join(repo, ".agent-brain-local"), { recursive: true, force: true });
        fs.writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 2;\n");
        fs.rmSync(path.join(repo, "src", "c.ts"));
        fs.writeFileSync(path.join(repo, "src", "d.ts"), "export const d = 1;\n");
        fs.writeFileSync(path.join(repo, "README.md"), "# not indexable\n");
        execFileSync("git", ["add", "-A"], { cwd: repo });
        execFileSync("git", [...GIT, "commit", "-qm", "two"], { cwd: repo });
        calls.length = 0;
        const second = await runCli(repo, ["index", "--since-brain"]);
        assert.equal(second.code, 0, second.out);
        assert.match(second.out, /3 dizinlenebilir dosya değişmiş/);
        assert.deepEqual(fileNodes(calls), ["src/b.ts", "src/d.ts"]);
        const deleted = calls.filter((c) => c.sub === "graph/sync").flatMap((c) => (c.body.deleted_paths as string[]) ?? []);
        assert.deepEqual(deleted, ["src/c.ts"]);
        assert.equal(state.code_map_sha, head(repo));

        calls.length = 0;
        const third = await runCli(repo, ["index", "--since-brain"]);
        assert.match(third.out, /güncel/);
        assert.equal(calls.filter((c) => c.sub === "graph/sync").length, 0);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });
  });

  it("a feature branch or a dirty tree never becomes the recorded commit", async () => {
    const state = { code_map_sha: null as string | null };
    await withBrain(state, async (url) => {
      const repo = makeRepo(url);
      try {
        execFileSync("git", ["checkout", "-qb", "feature/x"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 9;\n");
        execFileSync("git", [...GIT, "commit", "-qam", "feature"], { cwd: repo });
        const onBranch = await runCli(repo, ["index", "--since-brain"]);
        assert.equal(onBranch.code, 0, onBranch.out);
        assert.equal(state.code_map_sha, null);

        execFileSync("git", ["checkout", "-q", "main"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 'uncommitted';\n");
        await runCli(repo, ["index", "--since-brain"]);
        assert.equal(state.code_map_sha, null);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });
  });
});
