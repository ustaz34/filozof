import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { AGENT_BRAIN_HOOK_SCRIPT } from "./hook-script.js";

it("a failed command sends the one line that says why, and nothing of what it printed besides", async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-err-")));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((q, r) => {
    let b = "";
    q.on("data", (c) => (b += c));
    q.on("end", () => {
      bodies.push(JSON.parse(b) as Record<string, unknown>);
      r.end(JSON.stringify({ ok: true, hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "[YİNELENEN HATA] x" } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  fs.writeFileSync(path.join(dir, ".agent-brain.json"), JSON.stringify({ projectId: "p", workerUrl: url }));
  fs.writeFileSync(path.join(dir, "hook.mjs"), AGENT_BRAIN_HOOK_SCRIPT);
  const fail = (error: string, extra: object = {}) =>
    new Promise<string>((resolve) => {
      const child = spawn(process.execPath, [path.join(dir, "hook.mjs"), "post-tool-failure"], {
        cwd: dir,
        env: { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_PROJECT_DIR: dir, AGENT_BRAIN_URL: url, BRAIN_API_KEY: "k" },
        stdio: ["pipe", "pipe", "ignore"]
      });
      let out = "";
      child.stdout.on("data", (c) => (out += String(c)));
      child.on("close", () => resolve(out));
      child.stdin.end(JSON.stringify({ session_id: "s", cwd: dir, tool_name: "Bash", tool_input: { command: "gizli komut" }, error, ...extra }));
    });
  const out = await fail("Exit code 1\nmüşteri listesi: a, b\n\u001b[31mfatal: Needed a single revision\u001b[0m\n    at x (y.js:1:2)");
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]!.error_line, "fatal: Needed a single revision");
  assert.equal(bodies[0]!.failed_only, true);
  assert.ok(!/müşteri|gizli komut/.test(JSON.stringify(bodies[0])));
  const printed = JSON.parse(out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.deepEqual(printed.hookSpecificOutput, { hookEventName: "PostToolUseFailure", additionalContext: "[YİNELENEN HATA] x" });
  // Interrupted by the user, a red test, a type error, output without a reason: not an error to learn from.
  await fail("Exit code 1\nerror: boom", { is_interrupt: true });
  for (const e of ["Exit code 1\nAssertionError: x\nTypeError: y", "a.ts(1,2): error TS2304: Cannot find name", "Tests  2 failed | 5 passed\nError: z", "Exit code 1\nbitti"]) await fail(e);
  assert.equal(bodies.length, 1);
  server.close();
});
