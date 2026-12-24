import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const CLI_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");
const temp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-wake-")));

/** A server that writes down who asked for what, and says yes. */
async function server(t: TestContext) {
  const got: Array<{ url: string; key: string | undefined; body: string }> = [];
  const s = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += String(c)));
    req.on("end", () => {
      got.push({ url: req.url ?? "", key: req.headers.authorization, body });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ target_id: "w1", kind: "webhook" }));
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => {
    s.closeAllConnections();
    s.close();
  });
  return { got, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
}

function wakeRegister(brain: string, env: NodeJS.ProcessEnv, config: { text?: string }, ...args: string[]): Promise<{ status: number | null; out: string }> {
  const home = temp();
  fs.mkdirSync(path.join(home, ".agent-brain"));
  fs.writeFileSync(path.join(home, ".agent-brain", "config.json"), JSON.stringify({ defaultWorkerUrl: brain, updatedAt: "2026-01-01" }));
  const repo = temp();
  const lanes = [{ id: "app", mode: "parallel", paths: ["src/**"], testCommand: "npm test" }];
  fs.writeFileSync(path.join(repo, ".agent-brain.json"), config.text ?? JSON.stringify({ projectId: "p", workerUrl: brain, lanes }));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, "wake-register", ...args], {
      cwd: repo,
      env: { ...process.env, HOME: home, USERPROFILE: home, BRAIN_API_KEY: "the-key", AGENT_BRAIN_URL: "", CLAUDE_CODE_SESSION_ID: "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let out = "";
    child.stdout.on("data", (c) => (out += String(c)));
    child.stderr.on("data", (c) => (out += String(c)));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out }));
  });
}

// `--url` is the brain's address for every other command.
it("wake-register tells the brain about the webhook and the webhook nothing, least of all the key", async (t) => {
  const brain = await server(t);
  const hook = await server(t);
  const { status, out } = await wakeRegister(brain.url, {}, {}, "--kind", "webhook", "--url", `${hook.url}/wake`, "--task", "t1");
  assert.deepEqual(hook.got, [], "nothing goes to the webhook");
  assert.equal(status, 0, out);
  assert.equal(brain.got.length, 1);
  assert.equal(brain.got[0]!.key, "Bearer the-key");
  assert.match(brain.got[0]!.url, /\/api\/p\/wake\/targets$/);
  const sent = JSON.parse(brain.got[0]!.body) as Record<string, unknown>;
  assert.equal(sent.endpoint_url, `${hook.url}/wake`);
  assert.equal(sent.task_id, "t1");
});

it("wake-register still talks to the brain AGENT_BRAIN_URL names", async (t) => {
  const own = await server(t);
  const other = await server(t);
  const { status, out } = await wakeRegister(own.url, { AGENT_BRAIN_URL: other.url }, {}, "--kind", "daemon_ws");
  assert.equal(status, 0, out);
  assert.equal(own.got.length, 0);
  assert.equal(other.got.length, 1);
});

for (const [what, text, says] of [
  ["a value that is not allowed", '{ "projectId": "p", "lanes": [] }', /\.agent-brain\.json.*lanes/],
  ["a comma too many", '{ "projectId": "p", }', /\.agent-brain\.json.*JSON/]
] as const) {
  it(`a .agent-brain.json with ${what} is named, with the place`, async (t) => {
    const brain = await server(t);
    const { status, out } = await wakeRegister(brain.url, {}, { text }, "--kind", "daemon_ws");
    assert.equal(status, 1);
    assert.match(out, says);
    assert.doesNotMatch(out, /"code"|\n\s*\{/, "no dump of the validator");
    assert.equal(brain.got.length, 0);
  });
}
