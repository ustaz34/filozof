import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { isAgentBrainHook, mergeClaudeSettings } from "./claude-config.js";
import { AGENT_BRAIN_HOOK_SCRIPT, HOOK_SCRIPT_REL_PATH, agentBrainHooksConfig } from "./hook-script.js";

interface Captured {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

async function withServer(
  reply: (req: Captured) => unknown,
  fn: (url: string, captured: Captured[]) => Promise<void>
): Promise<void> {
  const captured: Captured[] = [];
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += String(c)));
    req.on("end", () => {
      const c = { url: req.url ?? "", headers: req.headers, body: JSON.parse(data || "{}") as Record<string, unknown> };
      captured.push(c);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(reply(c)));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    await fn(`http://127.0.0.1:${port}`, captured);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function setupRepo(workerUrl: string): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ab-hookscript-"));
  execFileSync("git", ["init", "-q", "-b", "feature/kargo"], { cwd: repo });
  fs.writeFileSync(path.join(repo, ".agent-brain.json"), JSON.stringify({ projectId: "demo", workerUrl }));
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
  fs.mkdirSync(path.join(repo, ".claude", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(repo, HOOK_SCRIPT_REL_PATH), AGENT_BRAIN_HOOK_SCRIPT);
  return repo;
}

function runHook(
  repo: string,
  event: string,
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv = {}
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repo, HOOK_SCRIPT_REL_PATH), event], {
      cwd: repo,
      env: { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: repo, BRAIN_API_KEY: "abk_test", ...env },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += String(c)));
    child.stderr.on("data", (c) => (stderr += String(c)));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

describe("agent-brain hook script (command hooks)", () => {
  it("SessionStart sends machine name, branch, repo root and prints only hookSpecificOutput (#2 #37)", async () => {
    await withServer(
      () => ({
        ok: true,
        radar: { big: "x".repeat(100) },
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: 'session_id="s1"' }
      }),
      async (url, captured) => {
        const repo = setupRepo(url);
        const r = await runHook(repo, "session-start", { session_id: "s1", cwd: repo, hook_event_name: "SessionStart" });
        assert.equal(r.status, 0);
        assert.equal(captured.length, 1);
        assert.equal(captured[0]!.url, "/hooks/demo/session-start");
        assert.equal(captured[0]!.headers.authorization, "Bearer abk_test");
        assert.equal(captured[0]!.body.machine_label, os.hostname());
        assert.equal(captured[0]!.body.branch, "feature/kargo");
        assert.equal(captured[0]!.body.environment, "local");
        assert.equal(fs.realpathSync(String(captured[0]!.body.repo_root)), fs.realpathSync(repo));
        assert.deepEqual(JSON.parse(r.stdout), {
          hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: 'session_id="s1"' }
        });
      }
    );
  });

  it("fails open with a visible warning when the brain is unreachable (#38)", async () => {
    let deadUrl = "";
    await withServer(() => ({}), async (url) => {
      deadUrl = url;
    }); // server closed: the port refuses connections now
    const repo = setupRepo(deadUrl);
    const r = await runHook(repo, "pre-edit", { session_id: "s1", cwd: repo, tool_name: "Edit", tool_input: { file_path: "src/a.ts" } });
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout) as { systemMessage: string; hookSpecificOutput: Record<string, string> };
    assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.match(out.hookSpecificOutput.additionalContext!, /ulaşılamadı/);
    assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
    assert.match(out.systemMessage, /ulaşılamadı/);

    const noKey = await runHook(repo, "post-tool", { session_id: "s1" }, { BRAIN_API_KEY: "" });
    assert.match(JSON.parse(noKey.stdout).hookSpecificOutput.additionalContext, /BRAIN_API_KEY/);
    // Stop must not get additionalContext (it would continue the turn): warning goes to stderr
    const stop = await runHook(repo, "stop", { session_id: "s1" });
    assert.equal(stop.stdout, "");
    assert.match(stop.stderr, /ulaşılamadı/);
  });

  it("reports the files a Bash command changed, including a reverted file (#36)", async () => {
    await withServer(
      () => ({ ok: true }),
      async (url, captured) => {
        const repo = setupRepo(url);
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "src", "dirty-before.ts"), "untouched by the command\n");
        fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 2;\n");
        const input = { session_id: "s1", cwd: path.join(repo, "src"), tool_name: "Bash", tool_use_id: "toolu_1" };
        const pre = await runHook(repo, "pre-bash", { ...input, tool_input: { command: "sed -i …" } });
        assert.equal(pre.stdout, "");
        assert.equal(captured.length, 0); // the pre-Bash snapshot is local only
        // the "command": revert a.ts (git checkout) and create b.ts
        execFileSync("git", ["checkout", "--", "src/a.ts"], { cwd: repo });
        fs.writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 1;\n");
        await runHook(repo, "post-tool", { ...input, tool_input: { command: "x" }, tool_response: { stdout: "ok" } });
        assert.equal(captured.length, 1);
        const rel = (captured[0]!.body.changed_files as string[]).map((f) =>
          path.relative(fs.realpathSync(repo), f).split(path.sep).join("/")
        );
        assert.deepEqual(rel.sort(), ["src/a.ts", "src/b.ts"]);
      }
    );
  });

  it("strips file contents from tool_input and caps tool_response before sending", async () => {
    await withServer(
      () => ({ ok: true }),
      async (url, captured) => {
        const repo = setupRepo(url);
        await runHook(repo, "post-tool", {
          session_id: "s1",
          cwd: repo,
          tool_name: "Write",
          tool_input: { file_path: path.join(repo, "src", "a.ts"), content: "SECRET-CONTENT" },
          tool_response: "y".repeat(200_000)
        });
        const body = captured[0]!.body as { tool_input: Record<string, unknown>; tool_response: string };
        assert.equal(body.tool_input.content, undefined);
        assert.ok(body.tool_response.length <= 65536);
      }
    );
  });
});

describe("hook template (.claude/settings.json)", () => {
  it("uses command hooks with timeouts for every event, including SessionEnd and subagents (#23 #36 #38)", () => {
    const hooks = agentBrainHooksConfig() as Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>>;
    assert.deepEqual(Object.keys(hooks).sort(), [
      "PostToolUse",
      "PreToolUse",
      "SessionEnd",
      "SessionStart",
      "Stop",
      "SubagentStart",
      "SubagentStop"
    ]);
    for (const groups of Object.values(hooks)) {
      for (const g of groups) {
        for (const h of g.hooks) {
          assert.equal(h.type, "command");
          assert.equal(h.command, "node");
          assert.equal(typeof h.timeout, "number");
          assert.equal((h.args as string[])[0], "${CLAUDE_PROJECT_DIR}/.claude/hooks/agent-brain-hook.mjs");
        }
      }
    }
    assert.ok(hooks.PreToolUse!.some((g) => g.matcher === "Edit|MultiEdit|Write|NotebookEdit"));
    assert.ok(hooks.PreToolUse!.some((g) => g.matcher === "Bash"));
    assert.match(hooks.PostToolUse![0]!.matcher!, /NotebookEdit/);
    assert.ok((hooks.SessionEnd![0]!.hooks[0]!.timeout as number) > 1.5);
  });

  it("re-running init replaces old HTTP hooks and earlier command hooks, keeps user hooks", () => {
    const oldHttp = {
      type: "http",
      url: "https://brain.test/hooks/demo/session-start",
      headers: { Authorization: "Bearer ${BRAIN_API_KEY}" },
      allowedEnvVars: ["BRAIN_API_KEY"]
    };
    const userHook = { type: "command", command: "echo hi" };
    const existing = {
      hooks: {
        SessionStart: [{ hooks: [oldHttp, userHook] }],
        Stop: [{ hooks: [{ type: "http", url: "https://brain.test/hooks/demo/stop", allowedEnvVars: ["BRAIN_API_KEY"] }] }]
      }
    };
    const once = mergeClaudeSettings(existing, { hooks: agentBrainHooksConfig() });
    const twice = mergeClaudeSettings(once, { hooks: agentBrainHooksConfig() });
    assert.deepEqual(twice, once);
    const ss = (twice.hooks as Record<string, Array<{ hooks: unknown[] }>>).SessionStart!;
    const all = ss.flatMap((g) => g.hooks);
    assert.ok(all.some((h) => JSON.stringify(h) === JSON.stringify(userHook)));
    assert.equal(all.filter((h) => isAgentBrainHook(h)).length, 1);
    assert.equal(all.some((h) => (h as { type: string }).type === "http"), false);
  });
});
