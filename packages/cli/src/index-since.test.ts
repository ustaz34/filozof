import { stubBrain } from "./test-env.js";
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
  state: { code_map_sha: string | null; files?: string[] },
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
      if (sub === "graph/files" && state.files) return res.end(JSON.stringify({ files: state.files }));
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
      env: { ...process.env, BRAIN_API_KEY: "abk_test", ...stubBrain(cwd), HOME: cwd, USERPROFILE: cwd }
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

  it("a clone behind the map fetches and sends nothing; what another clone wrote over is sent again", async () => {
    const state = { code_map_sha: null as string | null };
    await withBrain(state, async (url, calls) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "ab-behind-"));
      const git = (cwd: string, ...args: string[]) => execFileSync("git", [...GIT, ...args], { cwd, stdio: "pipe" });
      const origin = path.join(root, "o.git");
      const first = makeRepo(url);
      try {
        git(root, "init", "-q", "--bare", "-b", "main", origin);
        git(first, "remote", "add", "origin", origin);
        git(first, "push", "-q", "origin", "main");
        const late = path.join(root, "late");
        git(root, "clone", "-q", origin, late);
        await runCli(late, ["index", "--since-brain"]); // its cache now holds the first version of b
        const one = head(first);

        fs.writeFileSync(path.join(first, "src", "b.ts"), "export const b = 2;\n");
        git(first, "commit", "-qam", "two");
        git(first, "push", "-q", "origin", "main");
        const two = head(first);
        state.code_map_sha = two;
        calls.length = 0;
        const behind = await runCli(late, ["index", "--since-brain"]);
        assert.match(behind.out, /bu klondan yeni/);
        assert.deepEqual(fileNodes(calls), []);
        assert.equal(state.code_map_sha, two);

        // b goes back to its first text: this clone's cache has it, the brain does not
        git(first, "checkout", "-q", one, "--", "src/b.ts");
        git(first, "commit", "-qam", "three");
        git(first, "push", "-q", "origin", "main");
        git(late, "pull", "-q", "--ff-only");
        const back = await runCli(late, ["index", "--since-brain"]);
        assert.deepEqual(fileNodes(calls), ["src/b.ts"], back.out);
      } finally {
        fs.rmSync(first, { recursive: true, force: true });
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it("what is not committed neither holds the map back nor gets into it", async () => {
    const state = { code_map_sha: null as string | null };
    await withBrain(state, async (url, calls) => {
      const repo = makeRepo(url);
      const src = (f: string) => path.join(repo, "src", f);
      const sent = () => calls.filter((c) => c.sub === "graph/sync").map((c) => JSON.stringify(c.body)).join("\n");
      try {
        fs.writeFileSync(src("ışık.ts"), "export const committedName = 1;\n");
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", [...GIT, "commit", "-qm", "two"], { cwd: repo });
        fs.writeFileSync(src("ışık.ts"), "export const draftName = 1;\n");
        fs.rmSync(src("c.ts"));
        fs.writeFileSync(src("staged.ts"), "export const stagedName = 1;\n");
        execFileSync("git", ["add", "src/staged.ts"], { cwd: repo });

        const first = await runCli(repo, ["index", "--since-brain"]);
        assert.equal(first.code, 0, first.out);
        assert.equal(state.code_map_sha, head(repo), first.out);
        assert.deepEqual(fileNodes(calls), [".agent-brain.json", "src/a.ts", "src/b.ts", "src/c.ts", "src/ışık.ts"]);
        assert.match(sent(), /committedName/);
        assert.doesNotMatch(sent(), /draftName|stagedName/);

        // a commit the brain has not seen, with the same files still open
        fs.writeFileSync(src("a.ts"), "export const a = 2;\n");
        execFileSync("git", [...GIT, "commit", "-qm", "three", "--", "src/a.ts"], { cwd: repo });
        fs.writeFileSync(src("a.ts"), "export const draftName = 2;\n");
        calls.length = 0;
        const second = await runCli(repo, ["index", "--since-brain"]);
        assert.equal(state.code_map_sha, head(repo), second.out);
        assert.deepEqual(fileNodes(calls), ["src/a.ts"]);
        assert.doesNotMatch(sent(), /draftName/);
        assert.deepEqual(calls.filter((c) => c.sub === "graph/sync").flatMap((c) => c.body.deleted_paths as string[]), []);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });
  });

  it("a feature branch never becomes the recorded commit", async () => {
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
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });
  });
});

describe("index --full removes what the repo no longer has", () => {
  const deleted = (calls: Call[]) => calls.filter((c) => c.sub === "graph/sync").flatMap((c) => (c.body.deleted_paths as string[]) ?? []);

  it("deletes files only the brain knows, on the default branch tip only", async () => {
    await withBrain({ code_map_sha: null, files: ["src/a.ts", "src/gone.ts"] }, async (url, calls) => {
      const repo = makeRepo(url);
      const res = await runCli(repo, ["index", "--full"]);
      assert.equal(res.code, 0, res.out);
      assert.deepEqual(deleted(calls), ["src/gone.ts"]);

      calls.length = 0;
      execFileSync("git", ["checkout", "-qb", "feature"], { cwd: repo });
      fs.writeFileSync(path.join(repo, "src", "d.ts"), "export const d = 1;\n");
      execFileSync("git", ["add", "."], { cwd: repo });
      execFileSync("git", [...GIT, "commit", "-qm", "two"], { cwd: repo });
      await runCli(repo, ["index", "--full"]);
      assert.deepEqual(deleted(calls), []);
    });
  });
});
