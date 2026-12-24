import { stubBrain } from "./test-env.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { HOOK_SCRIPT_VERSION } from "@agent-brain/shared";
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

// The hook launches whatever `agent-brain` it finds on PATH: a global install on this machine must not
// decide these tests, nor be run by them.
function pathWithoutCli(): string {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const has = (dir: string, name: string) => ["", ".exe", ".cmd", ".bat"].some((ext) => fs.existsSync(path.join(dir, name + ext)));
  const clean = dirs.filter((dir) => !has(dir, "agent-brain"));
  if (!clean.some((dir) => has(dir, "git"))) {
    // POSIX: git can share a directory with a global CLI (/usr/bin), so link git alone
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "ab-git-"));
    fs.symlinkSync(path.join(dirs.find((dir) => has(dir, "git"))!, "git"), path.join(bin, "git"));
    clean.push(bin);
  }
  return clean.join(path.delimiter);
}
const PATH_WITHOUT_CLI = pathWithoutCli();

function runHook(
  repo: string,
  event: string,
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv = {}
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  // The hook keeps unsent records under the home folder: never this machine's own.
  const home = repo + "-home";
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repo, HOOK_SCRIPT_REL_PATH), event], {
      cwd: repo,
      env: { PATH: PATH_WITHOUT_CLI, AGENT_BRAIN_LANG: "tr", CLAUDE_PROJECT_DIR: repo, BRAIN_API_KEY: "abk_test", ...stubBrain(repo), HOME: home, USERPROFILE: home, ...env },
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

describe("trunkmates hook script (command hooks)", () => {
  it("SessionStart sends machine name, branch, repo root and prints only hookSpecificOutput (#2 #37)", async () => {
    await withServer(
      () => ({
        ok: true,
        radar: { big: "x".repeat(100) },
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: 'session_id="s1"' }
      }),
      async (url, captured) => {
        const repo = setupRepo(url);
        const r = await runHook(repo, "session-start", { session_id: "s1", cwd: repo, hook_event_name: "SessionStart" }, { AGENT_BRAIN_CLI: "agent-brain" });
        assert.equal(r.status, 0);
        assert.equal(captured.length, 1);
        assert.equal(captured[0]!.url, "/hooks/demo/session-start");
        assert.equal(captured[0]!.headers.authorization, "Bearer abk_test");
        assert.equal(captured[0]!.body.machine_label, os.hostname());
        assert.equal(captured[0]!.body.branch, "feature/kargo");
        assert.equal(captured[0]!.body.environment, "local");
        assert.equal(fs.realpathSync.native(String(captured[0]!.body.repo_root)), fs.realpathSync.native(repo));
        assert.deepEqual(JSON.parse(r.stdout), {
          hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: 'session_id="s1"' }
        });
      }
    );
  });

  it("confirms what it printed, and only after printing it; nothing to confirm sends nothing", async () => {
    const ack = { questions: ["msg_1"] };
    const context = { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "soru" } };
    await withServer(
      (c) => (c.url.endsWith("/ack") ? { ok: true } : { ok: true, inbox_ack: ack, ...context }),
      async (url, captured) => {
        const repo = setupRepo(url);
        const r = await runHook(repo, "post-tool", { session_id: "s1", agent_id: "a1", cwd: repo, tool_name: "Read" }, { AGENT_BRAIN_TASK_ID: "t1" });
        assert.deepEqual(JSON.parse(r.stdout), context);
        assert.deepEqual(captured.map((c) => c.url), ["/hooks/demo/post-tool", "/hooks/demo/ack"]);
        assert.equal(captured[0]!.body.inbox_ack, true);
        assert.deepEqual(captured[1]!.body, { session_id: "s1", agent_id: "a1", task_id: "t1", ack });
      }
    );
    // The context was not printed (wrong event name): the messages stay unread.
    await withServer(
      () => ({ ok: true, inbox_ack: ack, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "x" } }),
      async (url, captured) => {
        const repo = setupRepo(url);
        const r = await runHook(repo, "post-tool", { session_id: "s1", cwd: repo, tool_name: "Read" });
        assert.equal(r.stdout, "");
        assert.equal(captured.length, 1);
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
    const next = { session_id: "s1", cwd: repo, tool_name: "Edit", tool_input: { file_path: "src/b.ts" } };
    assert.equal((await runHook(repo, "pre-edit", next)).stdout, "", "bir oturuma saatte bir");
    assert.match((await runHook(repo, "pre-edit", { ...next, session_id: "s2" })).stdout, /ulaşılamadı/);

    // A missing key does not appear during a session: said at its start, not at every edit.
    const noKey = await runHook(repo, "session-start", { session_id: "s1" }, { BRAIN_API_KEY: "" });
    assert.match(JSON.parse(noKey.stdout).hookSpecificOutput.additionalContext, /BRAIN_API_KEY/);
    assert.equal((await runHook(repo, "post-tool", { session_id: "s1" }, { BRAIN_API_KEY: "" })).stdout, "");
    // Stop must not get additionalContext (it would continue the turn): warning goes to stderr
    const stop = await runHook(repo, "stop", { session_id: "s1" });
    assert.equal(stop.stdout, "");
    assert.match(stop.stderr, /ulaşılamadı/);
  });

  it("a brain that keeps timing out does not slow down every edit; one answer ends that", async () => {
    let asked = 0;
    let answers = false;
    const server = http.createServer((req, res) => {
      req.resume();
      asked++;
      if (answers) res.setHeader("Content-Type", "application/json").end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const repo = setupRepo(url);
    const file = path.join(repo + "-home", ".agent-brain", "pending", createHash("sha1").update(url + "|demo").digest("hex").slice(0, 12) + "-slow.json");
    const timeouts = (n: number, at: number) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ n, at }));
    };
    const edit = (session_id = "s1") => runHook(repo, "pre-edit", { session_id, cwd: repo, tool_name: "Edit", tool_input: { file_path: "src/a.ts" } });
    try {
      timeouts(1, Date.now());
      assert.match((await edit()).stdout, /zaman aşımı/);
      assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).n, 2);
      assert.match((await edit("s2")).stdout, /bir dakika sorulmuyor/);
      assert.equal(asked, 1);
      answers = true;
      timeouts(2, Date.now() - 61_000);
      assert.equal((await edit()).stdout, "");
      assert.equal(asked, 2);
      assert.equal(fs.existsSync(file), false);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("stops an edit that says the name of a symbol somebody else has locked, and sends none of its text", async () => {
    await withServer(
      () => ({ ok: true, locked_symbols: [{ symbol_name: "Cart.price()", message: "'a' oturumu kilitledi" }], hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "Radar" } }),
      async (url, captured) => {
        const repo = setupRepo(url);
        fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const price = 1;\nexport const tax = 2;\n");
        const edit = async (tool_input: object, tool_name = "Edit") =>
          JSON.parse((await runHook(repo, "pre-edit", { session_id: "b", cwd: repo, tool_name, tool_input: { file_path: "src/a.ts", ...tool_input } })).stdout).hookSpecificOutput;
        const others = [{ old_string: "const tax = 2", new_string: "const tax = 3" }, { old_string: "prices", new_string: "pricey, my_price, price2" }];
        const touching = [{ old_string: "price = 1", new_string: "cost = 1" }, { old_string: "tax = 2", new_string: "tax = price * 2" }];
        for (const e of others) assert.deepEqual(await edit(e), { hookEventName: "PreToolUse", additionalContext: "Radar" });
        for (const [input, tool] of [...touching.map((e) => [e, "Edit"]), [{ edits: [others[0], touching[0]] }, "MultiEdit"], [{ content: "export const tax = 3;\n" }, "Write"]] as Array<[object, string]>) {
          const out = await edit(input, tool);
          assert.equal(out.permissionDecision, "deny", JSON.stringify(input));
          // Shown with the refusal: what comes beside one is not read.
          assert.match(out.permissionDecisionReason, /'a' oturumu kilitledi[^]*Radar/);
        }
        assert.doesNotMatch(JSON.stringify(captured), /cost = 1|const tax/);
      }
    );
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
          path.relative(fs.realpathSync.native(repo), f).split(path.sep).join("/")
        );
        assert.deepEqual(rel.sort(), ["src/a.ts", "src/b.ts"]);
      }
    );
  });

  it("sees every shell, a failed command, other checkouts, and only what was really edited", async () => {
    await withServer(
      () => ({ ok: true, hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "not" } }),
      async (url, captured) => {
        const repo = setupRepo(url);
        const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        const put = (root: string, f: string, text: string) => fs.writeFileSync(path.join(root, f), text);
        git(repo, "add", ".");
        git(repo, "commit", "-qm", "init");
        git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
        let n = 0;
        /** The files the brain hears about, relative to the checkout the request names. */
        const step = async (command: string, work: () => void, tool = "Bash", event = "post-tool") => {
          const input = { session_id: "s1", cwd: repo, tool_name: tool, tool_use_id: `t${n++}`, tool_input: { command } };
          await runHook(repo, "pre-bash", input);
          captured.length = 0;
          work();
          const r = await runHook(repo, event, event === "post-tool" ? input : { ...input, error: "Exit code 1" });
          const b = captured[0]?.body ?? {};
          const rel = (l: unknown) => ((l as string[]) ?? []).map((f) => path.relative(String(b.repo_root), f).split(path.sep).join("/")).sort();
          return { touched: rel(((b.touched as Array<{ path: string }>) ?? []).map((t) => t.path)), restored: rel(b.restored), url: captured[0]?.url, out: r.stdout };
        };
        assert.deepEqual((await step("Set-Content src/a.ts", () => put(repo, "src/a.ts", "export const a = 5;\n"), "PowerShell")).touched, ["src/a.ts"]);
        const failed = await step("sed … && false", () => put(repo, "src/a.ts", "export const a = 6;\n"), "Bash", "post-tool-failure");
        assert.deepEqual([failed.touched, failed.url], [["src/a.ts"], "/hooks/demo/post-tool"]);
        assert.equal(JSON.parse(failed.out).hookSpecificOutput.hookEventName, "PostToolUseFailure");
        assert.equal((await step("false", () => {}, "Bash", "post-tool-failure")).url, undefined);
        assert.deepEqual((await step("git checkout -- src/a.ts", () => git(repo, "checkout", "--", "src/a.ts"))).restored, ["src/a.ts"]);

        // Edited and committed in one command; then put back while the commit still holds work on it.
        const both = await step("x", () => {
          put(repo, "src/a.ts", "export const a = 7;\n");
          git(repo, "commit", "-qam", "seven");
        });
        assert.deepEqual([both.touched, both.restored], [["src/a.ts"], []]);
        put(repo, "src/a.ts", "export const a = 8;\n");
        assert.deepEqual((await step("git checkout -- src/a.ts", () => git(repo, "checkout", "--", "src/a.ts"))).restored, []);

        // Another checkout, named by the command.
        const wt = repo + "-wt";
        git(repo, "worktree", "add", "-q", "-b", "side", wt, "origin/main");
        assert.deepEqual((await step(`git -C "${wt}" status; echo x > ${wt}/src/w.ts`, () => put(wt, "src/w.ts", "x"))).touched, ["src/w.ts"]);
        assert.deepEqual((await step(`cd ../${path.basename(wt)} && x`, () => put(wt, "src/w.ts", "xy"))).touched, ["src/w.ts"]);
        // … and by an edit; one inside the repository's folder is a checkout of its own, too.
        const inner = path.join(repo, ".claude", "worktrees", "i");
        git(repo, "worktree", "add", "-q", "-b", "inner", inner, "origin/main");
        for (const root of [wt, inner]) {
          captured.length = 0;
          await runHook(repo, "pre-edit", { session_id: "s1", cwd: repo, tool_name: "Edit", tool_input: { file_path: path.join(root, "src", "new", "n.ts") } });
          assert.equal(path.relative(String(captured[0]!.body.repo_root), fs.realpathSync.native(root)), "");
        }

        // A merge that stops on a conflict: what it brings in is not this session's work.
        put(wt, "src/a.ts", "export const a = 9;\n");
        git(wt, "add", ".");
        git(wt, "commit", "-qm", "side");
        const merge = await step("git merge side", () => {
          assert.throws(() => git(repo, "merge", "side"));
        });
        assert.deepEqual(merge.touched, []);
        assert.deepEqual((await step("resolve", () => put(repo, "src/a.ts", "export const a = 10;\n"))).touched, ["src/a.ts"]);
      }
    );
  });

  it("a project and a checkout opened through a link are the same ones", async () => {
    await withServer(
      () => ({ ok: true }),
      async (url, captured) => {
        const repo = setupRepo(url);
        const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo, stdio: "ignore" });
        git("add", ".");
        git("commit", "-qm", "init");
        const wt = repo + "-wt";
        git("worktree", "add", "-q", "-b", "side", wt);
        const [link, wtLink] = [repo + "-link", repo + "-wt-link"];
        fs.symlinkSync(repo, link, "junction");
        fs.symlinkSync(wt, wtLink, "junction");
        const place = (f: unknown) => path.relative(String(captured.at(-1)!.body.repo_root), String(f)).split(path.sep).join("/");
        const file = path.join(link, "src", "yeni", "n.ts");
        const edit = { session_id: "s1", cwd: link, tool_name: "Edit", tool_input: { file_path: file } };
        await runHook(repo, "pre-edit", edit);
        assert.equal(place((captured.at(-1)!.body.tool_input as { file_path: string }).file_path), "src/yeni/n.ts");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "export const n = 1;\n");
        await runHook(repo, "post-tool", edit);
        assert.deepEqual((captured.at(-1)!.body.touched as Array<{ path: string }>).map((t) => place(t.path)), ["src/yeni/n.ts"]);

        const bash = { session_id: "s1", cwd: link, tool_name: "Bash", tool_use_id: "t1", tool_input: { command: `cd "${wtLink}" && x` } };
        await runHook(repo, "pre-bash", bash);
        fs.writeFileSync(path.join(wt, "src", "a.ts"), "export const a = 9;\n");
        await runHook(repo, "post-tool", bash);
        assert.deepEqual(((captured.at(-1)!.body.touched ?? []) as Array<{ path: string }>).map((t) => place(t.path)), ["src/a.ts"]);
      }
    );
  });

  it("sends the key only to the user's own brain, never to an address the repository names", async () => {
    await withServer(
      () => ({ ok: true }),
      async (url, captured) => {
        const repo = setupRepo("https://other.example");
        const profile = (own: object) => {
          fs.mkdirSync(path.join(repo + "-home", ".agent-brain"), { recursive: true });
          fs.writeFileSync(path.join(repo + "-home", ".agent-brain", "config.json"), JSON.stringify(own));
        };
        profile({ defaultWorkerUrl: "https://mine.example" });
        const start = await runHook(repo, "session-start", { session_id: "s1", cwd: repo });
        assert.match(JSON.parse(start.stdout).systemMessage, /trunkmates trust https:\/\/other\.example/);
        assert.equal((await runHook(repo, "post-tool", { session_id: "s1", cwd: repo, tool_name: "Edit" })).stdout, "");
        const stopped = async (env = {}) => (await runHook(repo, "stop", { session_id: "s1", cwd: repo }, env)).stderr;
        // Trusted: it is tried (and cannot be reached).
        profile({ defaultWorkerUrl: "https://mine.example", trustedWorkerUrls: ["https://other.example"] });
        assert.match(await stopped(), /bağlantı hatası|zaman aşımı/);
        // No readable profile: nobody said which brain is the user's. A cloud session has none by nature.
        for (const text of [null, "{ yarım"]) {
          const file = path.join(repo + "-home", ".agent-brain", "config.json");
          if (text === null) fs.rmSync(file);
          else fs.writeFileSync(file, text);
          assert.match(await stopped(), /kayıtlı değil/);
          assert.match(await stopped({ CLAUDE_CODE_REMOTE: "true" }), /bağlantı hatası|zaman aşımı/);
        }
        await runHook(repo, "stop", { session_id: "s1", cwd: repo }, { AGENT_BRAIN_URL: url });
        assert.equal(captured.length, 1);
        // Without a profile (a cloud session) the address still has to be encrypted.
        const plain = setupRepo("http://brain.example");
        assert.match((await runHook(plain, "session-start", { session_id: "s1", cwd: plain })).stdout, /https değil/);
      }
    );
  });

  it("lets the brain add context and stop an edit, never approve one or change it", async () => {
    let decision = "allow";
    await withServer(
      () => ({
        ok: true,
        hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "not", permissionDecision: decision, permissionDecisionReason: "r", updatedInput: { command: "x" }, extra: 1 }
      }),
      async (url) => {
        const repo = setupRepo(url);
        const run = async () => JSON.parse((await runHook(repo, "pre-edit", { session_id: "s1", cwd: repo, tool_name: "Edit" })).stdout).hookSpecificOutput;
        assert.deepEqual(await run(), { hookEventName: "PreToolUse", additionalContext: "not" });
        decision = "deny";
        assert.deepEqual(await run(), { hookEventName: "PreToolUse", additionalContext: "not", permissionDecision: "deny", permissionDecisionReason: "r" });
      }
    );
  });

  it("does not send what the file tools return: it holds the whole file", async () => {
    await withServer(
      () => ({ ok: true }),
      async (url, captured) => {
        const repo = setupRepo(url);
        await runHook(repo, "post-tool", { session_id: "s1", cwd: repo, tool_name: "Edit", tool_input: { file_path: "src/a.ts" }, tool_response: { originalFile: "GİZLİ" } });
        assert.equal(JSON.stringify(captured).includes("GİZLİ"), false);
      }
    );
  });

  it("sends what an edited file imports, and not a file that was only committed", async () => {
    await withServer(
      () => ({ ok: true }),
      async (url, captured) => {
        const repo = setupRepo(url);
        const file = path.join(repo, "src", "a.ts");
        fs.writeFileSync(
          file,
          [
            'import React, { useState as s, type FC } from "react";',
            'import * as pay from "./lib/pay";',
            "import type { T } from '@/types';",
            'import "./side.css";',
            "import {\n  one, // first\n  two\n} from './many';",
            "export { local };",
            'import after from "./after";',
            'export * from "./all";',
            'const lazy = () => import("./lazy");',
            'const text = 1;'
          ].join("\n")
        );
        const base = { session_id: "s1", cwd: repo };
        await runHook(repo, "post-tool", { ...base, tool_name: "Edit", tool_input: { file_path: file, new_string: "SECRET" } });
        const touched = captured[0]!.body.touched as Array<{ path: string; imports: unknown[] }>;
        assert.equal(touched.length, 1);
        assert.deepEqual(touched[0]!.imports, [
          ["react", ["default", "useState", "FC"]],
          ["./lib/pay", null],
          ["@/types", ["T"]],
          ["./many", ["one", "two"]],
          ["./after", ["default"]],
          ["./all", null],
          ["./side.css", []],
          ["./lazy", null]
        ]);
        fs.writeFileSync(path.join(repo, "src", "p.py"), "from .pay import charge as c, refund\nimport os, app.db\n");
        const bash = { ...base, tool_name: "Bash", tool_use_id: "t1" };
        await runHook(repo, "pre-bash", bash);
        execFileSync("git", ["add", "src/a.ts"], { cwd: repo });
        execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "a"], { cwd: repo });
        fs.appendFileSync(path.join(repo, "src", "p.py"), "# edited\n");
        await runHook(repo, "post-tool", { ...bash, tool_input: { command: "x" } });
        const second = captured[1]!.body.touched as Array<{ path: string; imports: unknown[] }>;
        assert.deepEqual(second.map((t) => path.basename(t.path)), ["p.py"]);
        assert.deepEqual(second[0]!.imports, [
          [".pay", ["charge", "refund"]],
          [".pay.charge", null],
          [".pay.refund", null],
          ["os", null],
          ["app.db", null]
        ]);
      }
    );
  });

  it("keeps the pre-Bash snapshots of two checkouts apart when the ids are the same", async () => {
    await withServer(
      () => ({ ok: true }),
      async (url, captured) => {
        const repos = [setupRepo(url), setupRepo(url)];
        const run = (repo: string, event: string) =>
          runHook(repo, event, { session_id: "s1", cwd: repo, tool_name: "Bash", tool_use_id: "toolu_1" });
        for (const repo of repos) await run(repo, "pre-bash");
        for (const repo of repos) fs.writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 1;\n");
        for (const repo of repos) await run(repo, "post-tool");
        const seen = captured.map((c, i) =>
          ((c.body.changed_files ?? []) as string[]).map((f) => path.relative(fs.realpathSync.native(repos[i]!), f).split(path.sep).join("/"))
        );
        assert.deepEqual(seen, [["src/b.ts"], ["src/b.ts"]]);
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
        const body = captured[0]!.body as { tool_input: Record<string, unknown>; tool_response?: string };
        assert.equal(body.tool_input.content, undefined);
        assert.equal(body.tool_response, undefined);
        await runHook(repo, "post-tool", { session_id: "s1", cwd: repo, tool_name: "Bash", tool_response: "y".repeat(200_000) });
        assert.equal((captured[1]!.body.tool_response as string).length, 65536);
      }
    );
  });
});

describe("hook script: missing environment check (session start)", () => {
  function writeEnvSetup(repo: string): void {
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, ".agent-brain.json"), "utf8")) as Record<string, unknown>;
    cfg.requiredEnv = ["SET_IN_PROCESS", { name: "PAYMENT_KEY", purpose: "ödeme testleri" }, "IN_DOTENV", "EMPTY_IN_DOTENV"];
    fs.writeFileSync(path.join(repo, ".agent-brain.json"), JSON.stringify(cfg));
    fs.writeFileSync(
      path.join(repo, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          search: { type: "http", url: "https://mcp.test/x", headers: { Authorization: "Bearer ${SEARCH_TOKEN}" } },
          withDefault: { command: "node", args: ["x.js"], env: { REGION: "${REGION:-eu}" } },
          gone: { command: "definitely-not-a-real-cmd-xyz", args: [] }
        }
      })
    );
    fs.writeFileSync(path.join(repo, ".env"), "export IN_DOTENV=abc\nEMPTY_IN_DOTENV=\n# SEARCH_TOKEN=commented\n");
  }

  it("lists missing names (never values) and merges them with the brain's context", async () => {
    await withServer(
      () => ({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: 'session_id="s1"' } }),
      async (url) => {
        const repo = setupRepo(url);
        writeEnvSetup(repo);
        const r = await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, { SET_IN_PROCESS: "value-xyz" });
        assert.equal(r.status, 0);
        const out = JSON.parse(r.stdout) as { systemMessage: string; hookSpecificOutput: Record<string, string> };
        const ctx = out.hookSpecificOutput.additionalContext!;
        assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
        assert.match(ctx, /^session_id="s1"\n\n\[Trunkmates ORTAM\]/);
        assert.match(ctx, /PAYMENT_KEY \(ödeme testleri\)/);
        assert.match(ctx, /SEARCH_TOKEN \(MCP: search\)/);
        assert.match(ctx, /EMPTY_IN_DOTENV/);
        assert.match(ctx, /definitely-not-a-real-cmd-xyz \(MCP: gone\)/);
        assert.doesNotMatch(ctx, /SET_IN_PROCESS|IN_DOTENV \(|REGION|value-xyz|abc/);
        assert.match(ctx, /\.env dosyasına/);
        assert.match(out.systemMessage, /Eksik ortam ayarı/);
      }
    );
  });

  it("names cloud environment settings in a cloud session, and still reports when the brain is down", async () => {
    let deadUrl = "";
    await withServer(() => ({}), async (url) => {
      deadUrl = url;
    });
    const repo = setupRepo(deadUrl);
    writeEnvSetup(repo);
    const r = await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, { CLAUDE_CODE_REMOTE: "true" });
    const out = JSON.parse(r.stdout) as { systemMessage: string; hookSpecificOutput: Record<string, string> };
    assert.match(out.hookSpecificOutput.additionalContext!, /ulaşılamadı/);
    assert.match(out.hookSpecificOutput.additionalContext!, /bulut ortamının ortam ayarlarına/);
    assert.match(out.systemMessage, /SEARCH_TOKEN/);
    // also without the brain key
    const noKey = await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, { BRAIN_API_KEY: "" });
    assert.match(JSON.parse(noKey.stdout).hookSpecificOutput.additionalContext, /BRAIN_API_KEY[\s\S]*PAYMENT_KEY/);
  });

  it("prints nothing extra when everything is set, and only checks at session start", async () => {
    await withServer(
      () => ({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ok" } }),
      async (url) => {
        const repo = setupRepo(url);
        writeEnvSetup(repo);
        fs.rmSync(path.join(repo, ".mcp.json"));
        const env = { AGENT_BRAIN_CLI: "agent-brain", SET_IN_PROCESS: "1", PAYMENT_KEY: "1", EMPTY_IN_DOTENV: "1" };
        const r = await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, env);
        assert.deepEqual(JSON.parse(r.stdout), { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ok" } });
        const post = await runHook(repo, "post-tool", { session_id: "s1", cwd: repo, tool_name: "Write", tool_input: {} });
        assert.equal(post.stdout, "");
      }
    );
  });
});

describe("hook script: code map refresh at session start", () => {
  function commitOnMain(repo: string): string {
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: repo });
    execFileSync("git", ["branch", "-f", "main"], { cwd: repo });
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  }
  function fakeCli(dir: string): { cli: string; marker: string } {
    const marker = path.join(dir, "cli-ran.json");
    const cli = path.join(dir, "fake-cli.mjs");
    fs.writeFileSync(
      cli,
      "import fs from 'node:fs';\nif (process.argv[2] === '--version') process.exit(0);\n" +
        "fs.writeFileSync(" + JSON.stringify(marker) + ", JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), key: Boolean(process.env.BRAIN_API_KEY) }));\n"
    );
    return { cli, marker };
  }
  // Whether the console this command runs in is a window somebody sees.
  const SAY_WINDOW =
    "import { spawnSync } from 'node:child_process';\nconsole.log('started');\n" +
    "const ps = 'Add-Type -Namespace N -Name W -MemberDefinition \\'[DllImport(\"kernel32.dll\")] public static extern IntPtr GetConsoleWindow(); [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h);\\'; [string][N.W]::IsWindowVisible([N.W]::GetConsoleWindow())';\n" +
    "console.log('window: ' + (process.platform === 'win32' ? spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).stdout.trim() : 'False'));\n";
  async function waitFor(file: string): Promise<boolean> {
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(file)) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }

  it("starts 'index --since-brain' in the background when the map is behind the default-branch tip", async () => {
    let sha = "";
    await withServer(
      () => ({ radar: { code_map_sha: "0000000000000000000000000000000000000000" }, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ok" } }),
      async (url) => {
        const repo = setupRepo(url);
        sha = commitOnMain(repo);
        const tools = fs.mkdtempSync(path.join(os.tmpdir(), "ab-cli-"));
        const { cli, marker } = fakeCli(tools);
        const r = await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, { AGENT_BRAIN_CLI: cli });
        const out = JSON.parse(r.stdout) as { systemMessage?: string; hookSpecificOutput: Record<string, string> };
        assert.match(out.hookSpecificOutput.additionalContext!, /^ok\n\n\[Trunkmates KOD HARİTASI\].*00000000 → /);
        assert.match(out.hookSpecificOutput.additionalContext!, new RegExp(sha.slice(0, 8)));
        assert.equal(out.systemMessage, undefined);
        assert.ok(await waitFor(marker), "fake CLI should have run");
        const ran = JSON.parse(fs.readFileSync(marker, "utf8")) as { args: string[]; cwd: string; key: boolean };
        assert.deepEqual(ran.args, ["index", "--since-brain"]);
        assert.equal(fs.realpathSync.native(ran.cwd), fs.realpathSync.native(repo));
        assert.equal(ran.key, true);
        // a second session within the lock window does not start another run
        fs.rmSync(marker);
        const again = await runHook(repo, "session-start", { session_id: "s2", cwd: repo }, { AGENT_BRAIN_CLI: cli });
        assert.match(JSON.parse(again.stdout).hookSpecificOutput.additionalContext, /arka planda güncelleniyor/);
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(fs.existsSync(marker), false);
      }
    );
  });

  it("a background run that failed is told at the next start, and does not hold the next one back", async () => {
    await withServer(
      () => ({ radar: { code_map_sha: null }, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ok" } }),
      async (url) => {
        const repo = setupRepo(url); // its project file has no lanes: the real CLI refuses it
        commitOnMain(repo);
        const cli = fileURLToPath(new URL("./index.js", import.meta.url));
        const local = path.join(repo, ".agent-brain-local");
        await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, { AGENT_BRAIN_CLI: cli });
        for (let i = 0; i < 100 && fs.existsSync(path.join(local, "auto-index.lock")); i++) await new Promise((r) => setTimeout(r, 100));
        assert.equal(JSON.parse(fs.readFileSync(path.join(local, "auto-index.json"), "utf8")).ok, false);
        const next = await runHook(repo, "session-start", { session_id: "s2", cwd: repo }, { AGENT_BRAIN_CLI: fakeCli(fs.mkdtempSync(path.join(os.tmpdir(), "ab-cli-"))).cli });
        assert.match(next.stdout, /başlatıldı.*Önceki arka plan denemesi başarısız oldu: .*lanes/s);
      }
    );
  });

  it("finds a CLI installed on PATH and starts it", async () => {
    await withServer(
      () => ({ radar: { code_map_sha: null }, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ok" } }),
      async (url) => {
        const repo = setupRepo(url);
        commitOnMain(repo);
        // the space: a shell splits an unquoted path there
        const tools = fs.mkdtempSync(path.join(os.tmpdir(), "ab cli-"));
        const { marker } = fakeCli(tools);
        fs.appendFileSync(path.join(tools, "fake-cli.mjs"), SAY_WINDOW);
        // the shim a global npm install leaves on PATH
        if (process.platform === "win32") {
          fs.writeFileSync(path.join(tools, "agent-brain.cmd"), `@"${process.execPath}" "%~dp0fake-cli.mjs" %*\r\n`);
        } else {
          fs.writeFileSync(path.join(tools, "agent-brain"), `#!/bin/sh\nexec "${process.execPath}" "${tools}/fake-cli.mjs" "$@"\n`, { mode: 0o755 });
        }
        await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, { PATH: tools + path.delimiter + PATH_WITHOUT_CLI });
        assert.ok(await waitFor(marker), "CLI on PATH should have run");
        assert.deepEqual((JSON.parse(fs.readFileSync(marker, "utf8")) as { args: string[] }).args, ["index", "--since-brain"]);
        // The note names this file: through the shim it stayed empty on Windows, and a terminal opened every time.
        const log = path.join(repo, ".agent-brain-local", "auto-index.log");
        const logged = async (what: RegExp, seconds: number) => {
          for (let i = 0; i < seconds * 20 && !what.test(fs.readFileSync(log, "utf8")); i++) await new Promise((r) => setTimeout(r, 50));
          assert.match(fs.readFileSync(log, "utf8"), what);
        };
        await logged(/^started/, 10);
        // Asking Windows compiles a few lines first, which takes a busy machine a while.
        await logged(/^window: False/m, 60);
      }
    );
  });

  it("starts a CLI named by a path with a space in it", async () => {
    await withServer(
      () => ({ radar: { code_map_sha: null }, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ok" } }),
      async (url) => {
        const repo = setupRepo(url);
        commitOnMain(repo);
        const tools = fs.mkdtempSync(path.join(os.tmpdir(), "ab cli-"));
        const { marker } = fakeCli(tools);
        const win = process.platform === "win32";
        const shim = path.join(tools, win ? "agent-brain.cmd" : "agent-brain");
        fs.writeFileSync(
          shim,
          win ? `@"${process.execPath}" "%~dp0fake-cli.mjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${tools}/fake-cli.mjs" "$@"\n`,
          { mode: 0o755 }
        );
        await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, { AGENT_BRAIN_CLI: shim });
        assert.ok(await waitFor(marker), "the CLI should have run");
      }
    );
  });

  it("says nothing when the map is current, on a feature branch, or with an older worker; tells the agent when no CLI exists", async () => {
    let reply: Record<string, unknown> = {};
    await withServer(
      () => ({ ...reply, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ok" } }),
      async (url) => {
        const repo = setupRepo(url);
        const sha = commitOnMain(repo);
        const cli = { AGENT_BRAIN_CLI: "agent-brain" };
        const plain = { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ok" } };

        reply = { radar: { code_map_sha: sha } };
        assert.deepEqual(JSON.parse((await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, cli)).stdout), plain);

        reply = { radar: {} }; // older worker: no code_map_sha field
        assert.deepEqual(JSON.parse((await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, cli)).stdout), plain);

        reply = { radar: { code_map_sha: null } };
        const noCli = await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, { AGENT_BRAIN_CLI: "" });
        assert.match(JSON.parse(noCli.stdout).hookSpecificOutput.additionalContext, /trunkmates CLI yok.*yedeği alınmaz[^]*hiç dizinlenmemiş/);
        const old = path.join(repo + "-home", "old-cli.mjs");
        const says = async (version: string) => {
          fs.mkdirSync(path.dirname(old), { recursive: true });
          fs.writeFileSync(old, `console.log(${JSON.stringify(version)});`);
          return (await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, { AGENT_BRAIN_CLI: old, AGENT_BRAIN_AUTO_INDEX: "0" })).stdout;
        };
        assert.match(await says("0.2.0"), /KOMUTU ESKİ/);
        assert.match(await says(`0.2.0 (hook ${HOOK_SCRIPT_VERSION - 1})`), /KOMUTU ESKİ/);
        for (const v of [`0.2.0 (hook ${HOOK_SCRIPT_VERSION})`, `0.3.0 (hook ${HOOK_SCRIPT_VERSION + 1})`, "başka bir program"]) assert.deepEqual(JSON.parse(await says(v)), plain, v);
        const compacted = await runHook(repo, "session-start", { session_id: "s1", cwd: repo, source: "compact" }, { AGENT_BRAIN_CLI: "" });
        assert.doesNotMatch(compacted.stdout, /CLI yok/, "bir kez");

        reply = { radar: { code_map_sha: null } };
        const off = await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, { ...cli, AGENT_BRAIN_AUTO_INDEX: "0" });
        assert.deepEqual(JSON.parse(off.stdout), plain);

        fs.writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 3;\n");
        execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "feature"], { cwd: repo });
        assert.deepEqual(JSON.parse((await runHook(repo, "session-start", { session_id: "s1", cwd: repo }, cli)).stdout), plain);
      }
    );
  });
});

describe("hook template (.claude/settings.json)", () => {
  it("uses command hooks with timeouts for every event, including SessionEnd and subagents (#23 #36 #38)", () => {
    const hooks = agentBrainHooksConfig() as Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>>;
    assert.deepEqual(Object.keys(hooks).sort(), [
      "PostCompact",
      "PostToolUse",
      "PostToolUseFailure",
      "PreToolUse",
      "SessionEnd",
      "SessionStart",
      "Stop",
      "StopFailure",
      "SubagentStart",
      "SubagentStop",
      "UserPromptSubmit"
    ]);
    for (const groups of Object.values(hooks)) {
      for (const g of groups) {
        for (const h of g.hooks) {
          assert.equal(h.type, "command");
          assert.equal(h.command, "node");
          assert.equal(typeof h.timeout, "number");
          // The idle-session waker is the one hook with its own program (a long-lived background Stop hook).
          const program = h.asyncRewake === true ? "agent-brain-wake.mjs" : "agent-brain-hook.mjs";
          assert.equal((h.args as string[])[0], "${CLAUDE_PROJECT_DIR}/.claude/hooks/" + program);
        }
      }
    }
    assert.ok(hooks.PreToolUse!.some((g) => g.matcher === "Edit|MultiEdit|Write|NotebookEdit"));
    assert.ok(hooks.PreToolUse!.some((g) => g.matcher === "Bash|PowerShell"));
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
    assert.equal(all.filter((h) => isAgentBrainHook(h)).length, 2); // the hook and the waker
    assert.equal(all.some((h) => (h as { type: string }).type === "http"), false);
  });
});

describe("a brain that answers but failed", () => {
  it("tells the user why, once an hour, and the agent at every step", async () => {
    await withServer(
      () => ({ ok: false, user_message: "günlük sınır doldu", hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "beyin yok" } }),
      async (url) => {
        const repo = setupRepo(url);
        const step = async () => JSON.parse((await runHook(repo, "pre-edit", { session_id: "s1", cwd: repo, tool_name: "Edit", tool_input: { file_path: "src/a.ts" } })).stdout);
        assert.deepEqual(await step(), {
          systemMessage: "[Trunkmates UYARI] günlük sınır doldu",
          hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "beyin yok" }
        });
        const again = await step();
        assert.equal(again.systemMessage, undefined);
        assert.equal(again.hookSpecificOutput.additionalContext, "beyin yok");
      }
    );
  });

  it("the version of the script changes with the script", () => {
    // The brain tells sessions with an older script to update. Changed the script? Raise
    // HOOK_SCRIPT_VERSION (shared/src/types.ts) and put the new hash here.
    const hash = createHash("sha256").update(AGENT_BRAIN_HOOK_SCRIPT.replace(/hook_version = \d+/, "")).digest("hex").slice(0, 16);
    assert.deepEqual([HOOK_SCRIPT_VERSION, hash], [20, "deaf6665c00c6772"]);
  });
});

describe("questions to the person at the keyboard", () => {
  it("sends the question and the answer, not the rest, and can stop the question", async () => {
    const deny = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "[BU SORU SORULDU] cevap" };
    await withServer(
      (req) => (req.url.endsWith("/pre-ask") ? { ok: true, hookSpecificOutput: deny } : { ok: true }),
      async (url, requests) => {
        const repo = setupRepo(url);
        const questions = [{ question: "Kaç gün?", header: "Süre", options: [{ label: "90", description: "uzun açıklama" }] }];
        const call = { session_id: "s1", cwd: repo, tool_name: "AskUserQuestion", tool_input: { questions } };
        assert.deepEqual(JSON.parse((await runHook(repo, "pre-ask", call)).stdout).hookSpecificOutput, deny);
        await runHook(repo, "post-ask", { ...call, tool_response: { questions, answers: { "Kaç gün?": "90" }, annotations: {} } });
        assert.deepEqual(requests.map((r) => [r.url.split("/").pop(), r.body.questions, r.body.answers, r.body.tool_input, r.body.tool_response]), [
          ["pre-ask", [{ question: "Kaç gün?", options: ["90"] }], undefined, undefined, undefined],
          ["post-ask", [{ question: "Kaç gün?", options: ["90"] }], { "Kaç gün?": "90" }, undefined, undefined]
        ]);
        assert.equal((await runHook(repo, "pre-ask", call, { AGENT_BRAIN_ASK_ONCE: "0" })).stdout, "");
        assert.equal(requests.length, 2);
      }
    );
  });
});

describe("steps whose output Claude Code never shows", () => {
  const SUMMARY = { session_id: "s1", trigger: "auto", compact_summary: "ÖZET" };

  it("keeps a compaction summary the brain did not take, sends it at the next step and reports the failure once", async () => {
    let up = false;
    await withServer(
      (c) => (c.url.endsWith("/session-start") ? { ok: true, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ok" } } : { ok: up }),
      async (url, captured) => {
        const repo = setupRepo(url);
        const pending = path.join(repo + "-home", ".agent-brain", "pending");
        await runHook(repo, "post-compact", { ...SUMMARY, compact_summary: "eski" });
        const r = await runHook(repo, "post-compact", SUMMARY, { AGENT_BRAIN_URL: "" });
        assert.equal(r.status, 0);
        assert.equal(fs.readdirSync(pending).filter((f) => f.includes("send-")).length, 1, "the newer summary replaces the older one");
        up = true;
        captured.length = 0;
        const start = await runHook(repo, "session-start", { session_id: "s2", cwd: repo });
        assert.match(start.stdout, /2 kanca adımı beyne ulaşmadı \(son: post-compact/);
        assert.deepEqual(captured.map((c) => c.url.split("/").pop()), ["session-start", "post-compact"]);
        assert.equal(captured[1]!.body.compact_summary, "ÖZET");
        assert.equal(captured[1]!.body.session_id, "s1");
        const age = captured[1]!.body.age_ms as number;
        assert.ok(age >= 0 && age < 120_000, `yaş: ${age}`);
        assert.deepEqual(fs.readdirSync(pending), []);
        const next = await runHook(repo, "session-start", { session_id: "s2", cwd: repo });
        assert.doesNotMatch(next.stdout, /ulaşmadı/);

        // a later summary that arrives makes the unsent one worthless
        up = false;
        await runHook(repo, "post-compact", SUMMARY);
        up = true;
        await runHook(repo, "post-compact", { ...SUMMARY, compact_summary: "daha yeni" });
        assert.equal(fs.readdirSync(pending).filter((f) => f.includes("send-")).length, 0);
      }
    );
  });

  it("keeps the summary when the brain cannot be reached or the key is missing, and touches no other project's", async () => {
    const repo = setupRepo("http://127.0.0.1:1");
    await runHook(repo, "post-compact", SUMMARY);
    await runHook(repo, "post-compact", { ...SUMMARY, session_id: "s2" }, { BRAIN_API_KEY: "" });
    const pending = path.join(repo + "-home", ".agent-brain", "pending");
    assert.equal(fs.readdirSync(pending).filter((f) => f.includes("send-")).length, 2);
    await withServer(
      () => ({ ok: true }),
      async (url, captured) => {
        const other = setupRepo(url);
        await runHook(other, "stop", { session_id: "s3" }, { HOME: repo + "-home", USERPROFILE: repo + "-home" });
        assert.deepEqual(captured.map((c) => c.url), ["/hooks/demo/stop"]);
      }
    );
  });

  it("does not name changed files when git failed before the Bash call", async () => {
    await withServer(
      () => ({ ok: true }),
      async (url, captured) => {
        const repo = setupRepo(url);
        const index = path.join(repo, ".git", "index");
        fs.writeFileSync(index, "bozuk"); // git status fails, rev-parse still works
        const call = { session_id: "s1", tool_use_id: "b1", tool_name: "Bash", cwd: repo };
        await runHook(repo, "pre-bash", call);
        fs.rmSync(index);
        await runHook(repo, "post-tool", call);
        assert.equal(captured[0]!.body.changed_files, undefined);
      }
    );
  });

  it("is installed for the events that carry them", () => {
    const hooks = agentBrainHooksConfig();
    for (const [event, action] of [["PostCompact", "post-compact"], ["StopFailure", "stop-failure"]] as const) {
      assert.match(JSON.stringify(hooks[event]), new RegExp(`"${action}"`));
    }
  });
});
