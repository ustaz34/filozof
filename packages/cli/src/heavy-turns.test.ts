import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { AGENT_BRAIN_HOOK_SCRIPT } from "./hook-script.js";

let root = "";
let script = "";
let heavy = "";
let anyStep: (command: string, kind: unknown) => boolean;
let isHeavy: unknown;
before(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-heavy-")));
  script = path.join(root, "hook.mjs");
  heavy = path.join(root, ".agent-brain", "heavy");
  fs.writeFileSync(script, AGENT_BRAIN_HOOK_SCRIPT);
  const file = path.join(root, "hook-functions.mjs");
  fs.writeFileSync(file, AGENT_BRAIN_HOOK_SCRIPT.replace(/main\(\)\.catch[^]*$/, "export { anyStep, isHeavy };"));
  ({ anyStep, isHeavy } = (await import(pathToFileURL(file).href)) as { anyStep: typeof anyStep; isHeavy: unknown });
});
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

/** One hook call, as Claude Code makes it; no brain is set up here: turns do not need one. */
async function hook(event: string, id: string, extra: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) {
  const began = Date.now();
  const p = spawn(process.execPath, [script, event], {
    cwd: root,
    env: { ...process.env, BRAIN_API_KEY: "", AGENT_BRAIN_HEAVY_SLOTS: "1", AGENT_BRAIN_HEAVY_WAIT_MS: "20000", HOME: root, USERPROFILE: root, CLAUDE_PROJECT_DIR: root, ...env },
    stdio: ["pipe", "pipe", "inherit"]
  });
  p.stdin.end(JSON.stringify({ session_id: "s-" + id, cwd: root, tool_name: "Bash", tool_use_id: id, tool_input: { command: "npm test" }, ...extra }));
  let out = "";
  p.stdout.on("data", (d) => (out += String(d)));
  await new Promise((r) => p.on("close", r));
  return { ms: Date.now() - began, out };
}
const held = () => (fs.existsSync(heavy) ? fs.readdirSync(heavy) : []);

describe("which commands are heavy", () => {
  it("test runs, type checks and builds", () => {
    for (const c of [
      "npm test", "npm run check:olay", "npm run -w packages/web build", "pnpm --filter web test", "yarn build", "bun test",
      "npx vitest run src", "corepack pnpm exec vitest run", "npx tsc -b", "cd web && CI=1 npx tsc --noEmit 2>&1 | tail -5",
      "timeout 300 npx jest", "node --import tsx --test src", "deno test -A supabase", "deno check a.ts", "cargo clippy", "go test ./...",
      "pytest -q", "./node_modules/.bin/vitest run", "trunkmates land --task t", "agent-brain land --task t", "bash -lc 'npm run build'", "./gradlew test", "vite build",
      "npx vitest run a.test.ts b.test.ts c.test.ts"
    ]) assert.equal(anyStep(c, isHeavy), true, c);
  });
  it("not the rest", () => {
    for (const c of [
      "ls", "git commit -m 'npm test geçti'", "echo npm test", "grep -rn vitest src", "npm install vitest", "npm i", "npm run dev", "npm view build",
      "npx vitest run src/a.test.ts", "npx tsc --version", "node build.js", "trunkmates status", "vite", "cat <<'EOF'\nnpm test\nEOF", "go run ."
    ]) assert.equal(anyStep(c, isHeavy), false, c);
  });
});

describe("taking turns", () => {
  beforeEach(() => fs.rmSync(heavy, { recursive: true, force: true }));

  it("one too many waits until a turn is given back, and is told so", async () => {
    assert.equal((await hook("pre-bash", "a")).out, "");
    let done = false;
    const second = hook("pre-bash", "b").then((r) => ((done = true), r));
    await new Promise((r) => setTimeout(r, 6000));
    assert.equal(done, false, "sıra dolu");
    await hook("post-tool", "a");
    const { out } = await second;
    assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /sn sıra bekledi/);
    assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, undefined, "izin kararı verilmez");
    assert.equal(held().length, 1);
  });

  it("light commands and a computer with room never wait", async () => {
    await hook("pre-bash", "a");
    assert.ok((await hook("pre-bash", "b", { tool_input: { command: "ls" } })).ms < 5000);
    assert.equal(held().length, 1);
    assert.ok((await hook("pre-bash", "c", {}, { AGENT_BRAIN_HEAVY_SLOTS: "2" })).ms < 5000);
    assert.ok((await hook("pre-bash", "d", {}, { AGENT_BRAIN_HEAVY_SLOTS: "0" })).ms < 5000);
    assert.equal(held().length, 2, "kapalıyken sıra alınmaz");
  });

  it("holds the turn for as long as the command may run", async () => {
    await hook("pre-bash", "a", { tool_input: { command: "npm test", timeout: 300000 } });
    const { until } = JSON.parse(fs.readFileSync(path.join(heavy, held()[0]!), "utf8")) as { until: number };
    assert.ok(Math.abs(until - Date.now() - 305000) < 5000, String(until - Date.now()));
  });

  it("never waits longer than the limit", async () => {
    await hook("pre-bash", "a");
    const { ms } = await hook("pre-bash", "b", {}, { AGENT_BRAIN_HEAVY_WAIT_MS: "2000" });
    assert.ok(ms >= 2000 && ms < 8000, String(ms));
  });

  it("a turn nobody gives back runs out, also one that was never written to the end", async () => {
    fs.mkdirSync(heavy, { recursive: true });
    fs.writeFileSync(path.join(heavy, "000000000000001-dead.json"), JSON.stringify({ until: Date.now() - 1000, owner: "x" }));
    fs.writeFileSync(path.join(heavy, "000000000000002-half.json"), "");
    const old = new Date(Date.now() - 5 * 60 * 1000);
    fs.utimesSync(path.join(heavy, "000000000000002-half.json"), old, old);
    assert.ok((await hook("pre-bash", "a")).ms < 5000);
    assert.equal(held().includes("000000000000002-half.json"), false);
  });

  it("one that is being written right now still counts", async () => {
    fs.mkdirSync(heavy, { recursive: true });
    fs.writeFileSync(path.join(heavy, "000000000000001-now.json"), "");
    assert.ok((await hook("pre-bash", "a")).ms >= 5000);
  });

  it("the end of a turn gives back its own, but not what runs on in the background", async () => {
    const env = { AGENT_BRAIN_HEAVY_SLOTS: "9" };
    await hook("pre-bash", "a", {}, env);
    await hook("pre-bash", "b", {}, env);
    await hook("pre-bash", "bg", { session_id: "s-a", tool_input: { command: "npm test", run_in_background: true } }, env);
    await hook("post-tool", "bg", { session_id: "s-a", tool_input: { command: "npm test", run_in_background: true } }, env);
    assert.equal(held().length, 3);
    await hook("session-end", "x", { session_id: "s-a", tool_name: undefined }, env);
    assert.equal(held().length, 2);
    await hook("stop", "x", { session_id: "s-b", tool_name: undefined }, env);
    assert.equal(held().length, 1);
  });
});
