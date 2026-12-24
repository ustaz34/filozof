import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { HOOK_SCRIPT_VERSION } from "@agent-brain/shared";
import type { ProjectBrainDO } from "../src/brain-do.js";
import type { Env } from "../src/env.js";
import { handleHookRequest } from "../src/hooks/handler.js";

const API_HEADERS = {
  Authorization: "Bearer test-brain-secret-key",
  "Content-Type": "application/json"
};

interface HookResult {
  ok?: boolean;
  allowed?: boolean;
  ignored_path?: string;
  file_path?: string;
  changed_files?: string[];
  deny_message?: string;
  additionalContext?: string;
  error?: string;
  hookSpecificOutput?: {
    hookEventName: string;
    permissionDecision?: string;
    permissionDecisionReason?: string;
    additionalContext?: string;
  };
}

async function hook(projectId: string, action: string, body: Record<string, unknown>) {
  const res = await exports.default.fetch(`http://example.com/hooks/${projectId}/${action}`, {
    method: "POST",
    headers: API_HEADERS,
    body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json<HookResult>() };
}

async function lock(projectId: string, sessionId: string, filePath: string) {
  const stub = env.PROJECT_BRAIN.getByName(projectId);
  await stub.registerSession({ projectId, session_id: sessionId, environment: "local" });
  await stub.claimSymbols({
    projectId,
    session_id: sessionId,
    file_path: filePath,
    symbol_name: "*",
    intent: "breaking refactor",
    severity: "breaking_contract"
  });
}

function sql<T>(projectId: string, query: string, ...params: unknown[]): Promise<T[]> {
  const stub = env.PROJECT_BRAIN.getByName(projectId);
  return runInDurableObject(stub, async (_i: ProjectBrainDO, state) =>
    state.storage.sql.exec(query, ...params).toArray() as T[]
  );
}

describe("#1 hook paths become repo-relative (Windows, POSIX, WSL, worktree)", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    [
      "windows absolute + windows cwd",
      { tool_input: { file_path: "C:\\Users\\alice\\acme-web-shop\\src\\x.ts" }, cwd: "C:\\Users\\alice\\acme-web-shop" }
    ],
    [
      "windows lower-case drive, forward slashes",
      { tool_input: { file_path: "c:/users/alice/acme-web-shop/src/x.ts" }, cwd: "C:\\Users\\alice\\acme-web-shop" }
    ],
    [
      "posix absolute, cwd in a subdirectory, repo_root from the hook script",
      { tool_input: { file_path: "/home/u/repo/src/x.ts" }, cwd: "/home/u/repo/supabase", repo_root: "/home/u/repo" }
    ],
    [
      "posix relative to a subdirectory cwd",
      { tool_input: { file_path: "../src/x.ts" }, cwd: "/home/u/repo/supabase", repo_root: "/home/u/repo" }
    ],
    [
      "WSL /mnt/c path against a Windows root",
      { tool_input: { file_path: "/mnt/c/Users/alice/acme-web-shop/src/x.ts" }, cwd: "C:\\Users\\alice\\acme-web-shop" }
    ],
    [
      "git worktree: cwd/repo_root is the worktree, project_dir the main checkout",
      {
        tool_input: { file_path: "/tmp/wt/feature/src/x.ts" },
        cwd: "/tmp/wt/feature",
        repo_root: "/tmp/wt/feature",
        project_dir: "/home/u/repo"
      }
    ]
  ];

  for (const [name, extra] of cases) {
    it(`${name} hits the claim on src/x.ts`, async () => {
      const projectId = `path-${name.replace(/[^a-z]/gi, "").slice(0, 30).toLowerCase()}`;
      await lock(projectId, "sess-owner", "src/x.ts");
      const r = await hook(projectId, "pre-edit", { session_id: "sess-other", ...extra });
      expect(r.body.allowed).toBe(false);
      expect(r.body.hookSpecificOutput?.permissionDecision).toBe("deny");
    });
  }

  it("ignores paths outside the repo instead of storing them absolute", async () => {
    const projectId = "path-outside";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.registerSession({ projectId, session_id: "sess-out", environment: "local", task_id: "task-out" });
    const pre = await hook(projectId, "pre-edit", {
      session_id: "sess-out",
      cwd: "/home/u/repo",
      tool_input: { file_path: "/home/u/.claude/CLAUDE.md" }
    });
    expect(pre.body.allowed).toBe(true);
    expect(pre.body.ignored_path).toBe("outside_repo");
    expect(pre.body.hookSpecificOutput?.permissionDecision).toBeUndefined();

    const post = await hook(projectId, "post-tool", {
      session_id: "sess-out",
      cwd: "/home/u/repo",
      tool_name: "Write",
      tool_input: { file_path: "/home/u/.claude/CLAUDE.md" }
    });
    expect(post.body.file_path).toBeUndefined();
    const inRepo = await hook(projectId, "post-tool", {
      session_id: "sess-out",
      cwd: "C:\\repo",
      tool_name: "Edit",
      tool_input: { file_path: "C:\\repo\\src\\app.ts" }
    });
    expect(inRepo.body.file_path).toBe("src/app.ts");
    const [task] = await sql<{ verbatim_tail_json: string }>(projectId, "SELECT verbatim_tail_json FROM tasks WHERE task_id = 'task-out'");
    expect(task!.verbatim_tail_json).not.toContain("/home/u/.claude");
    expect(task!.verbatim_tail_json).toContain("src/app.ts");
    expect(task!.verbatim_tail_json).not.toContain("C:\\\\repo");
  });
});

describe("#30/#22 pre-edit decisions", () => {
  it("non-blocking path returns only additionalContext, never permissionDecision allow", async () => {
    const projectId = "pre-allow";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.registerSession({ projectId, session_id: "sess-a", environment: "local" });
    await stub.claimSymbols({
      projectId,
      session_id: "sess-a",
      file_path: "src/a.ts",
      symbol_name: "*",
      intent: "small tweak",
      severity: "advisory"
    });
    const r = await hook(projectId, "pre-edit", { session_id: "sess-b", tool_input: { file_path: "src/a.ts" } });
    expect(r.body.allowed).toBe(true);
    expect(r.body.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
    expect(r.body.hookSpecificOutput?.additionalContext).toContain("small tweak");
    expect(r.body.hookSpecificOutput).not.toHaveProperty("permissionDecision");
  });

  it("deny carries the deny_message with release_claims / override_claim", async () => {
    const projectId = "pre-deny";
    await lock(projectId, "sess-a", "src/core.ts");
    const r = await hook(projectId, "pre-edit", { session_id: "sess-b", tool_input: { file_path: "src/core.ts" } });
    expect(r.body.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(r.body.hookSpecificOutput?.permissionDecisionReason).toContain("override_claim");
    expect(r.body.hookSpecificOutput?.permissionDecisionReason).toContain("release_claims");
    expect(r.body.deny_message).toContain("sess-a");
  });

  it("NotebookEdit (notebook_path) is checked like an edit (#36)", async () => {
    const projectId = "pre-notebook";
    await lock(projectId, "sess-a", "notebooks/analysis.ipynb");
    const r = await hook(projectId, "pre-edit", {
      session_id: "sess-b",
      cwd: "/home/u/repo",
      tool_name: "NotebookEdit",
      tool_input: { notebook_path: "/home/u/repo/notebooks/analysis.ipynb", new_source: "x" }
    });
    expect(r.body.hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  it("uses one Durable Object RPC per pre-edit (#50: was 6 with a file path, 2 without)", async () => {
    const projectId = "pre-rpc";
    const real = env.PROJECT_BRAIN.getByName(projectId);
    await real.registerSession({ projectId, session_id: "sess-rpc", environment: "local" });
    const calls: string[] = [];
    const counting = new Proxy(real, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof v === "function" && typeof prop === "string") {
          return (...args: unknown[]) => {
            // Every call crosses in the language of the request: (language, method, arguments).
            calls.push(prop === "inLanguage" ? String(args[1]) : prop);
            // Not .apply(): on an RPC stub that is itself taken for a remote method.
            return (target as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]!(...args);
          };
        }
        return v;
      }
    });
    const fakeEnv = { ...env, PROJECT_BRAIN: { getByName: () => counting } } as unknown as Env;
    const req = (body: unknown) =>
      new Request(`http://example.com/hooks/${projectId}/pre-edit`, { method: "POST", body: JSON.stringify(body) });
    const res = await handleHookRequest(req({ session_id: "sess-rpc", tool_input: { file_path: "src/a.ts" } }), fakeEnv, projectId, "pre-edit");
    expect((await res.json<{ allowed?: boolean }>()).allowed).toBe(true);
    expect(calls).toEqual(["preEditBundle"]);
    calls.length = 0;
    await handleHookRequest(req({ session_id: "sess-rpc", tool_input: {} }), fakeEnv, projectId, "pre-edit");
    expect(calls).toEqual(["preEditBundle"]);
    calls.length = 0;
    const step = await handleHookRequest(
      req({ session_id: "sess-rpc", tool_name: "Bash", tool_input: { command: "x" }, changed_files: ["src/a.ts", "src/b.ts"], touched: [{ path: "src/a.ts", imports: null }], inbox_ack: true }),
      fakeEnv,
      projectId,
      "post-tool"
    );
    expect((await step.json<{ ok: boolean }>()).ok).toBe(true);
    expect(calls).toEqual(["postToolStep"]);
  });

  it("says when the free plan's daily limit is the reason, and keeps other faults for doctor", async () => {
    const failing = (message: string, noted: string[]) =>
      ({
        ...env,
        PROJECT_BRAIN: {
          getByName: () => ({
            inLanguage: async (_lang: string, method: string, [where, m]: string[]) => {
              if (method === "preEditBundle") throw new Error(message);
              noted.push(`${where}: ${m}`);
            }
          })
        }
      }) as unknown as Env;
    const run = async (message: string) => {
      const noted: string[] = [];
      const req = new Request("http://example.com/hooks/x/pre-edit", { method: "POST", body: JSON.stringify({ session_id: "s", tool_input: { file_path: "a.ts" } }) });
      const res = await handleHookRequest(req, failing(message, noted), "x", "pre-edit");
      return { noted, body: await res.json<{ reason: string; user_message: string; additionalContext: string }>() };
    };
    const quota = await run("Exceeded allowed rows written in Durable Objects free tier.");
    expect(quota.body.reason).toBe("quota");
    expect(quota.body.user_message).toMatch(/günlük.*00:00 UTC/);
    expect(quota.body.additionalContext).toMatch(/ücretsiz planının/);
    expect(quota.noted).toEqual([]);
    const updating = await run('The RPC receiver does not implement the method "postToolStep".');
    expect(updating.body).toMatchObject({ reason: "updating" });
    expect(updating.body.user_message).toMatch(/yeni sürüme geçiyor/);
    expect(updating.noted).toEqual([]);
    const other = await run("kırık");
    expect(other.body.reason).toBe("internal");
    expect(other.noted).toEqual(["kanca pre-edit: kırık"]);
  });

  it("tells a session whose installed hook script is older than the brain", async () => {
    const start = async (extra: object) => {
      const res = await exports.default.fetch("http://example.com/hooks/eski-kanca/session-start", {
        method: "POST",
        headers: { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: "s", environment: "local", ...extra })
      });
      return (await res.json<{ additionalContext: string }>()).additionalContext;
    };
    expect(await start({})).toMatch(/kanca betiği ortak beyinden eski/);
    expect(await start({ hook_version: HOOK_SCRIPT_VERSION })).not.toMatch(/ortak beyinden eski/);
  });

  it("fails open with a visible warning when the brain throws (#38)", async () => {
    const broken = {
      getByName: () =>
        new Proxy(
          {},
          {
            get: () => () => Promise.reject(new Error("DO overloaded"))
          }
        )
    };
    const res = await handleHookRequest(
      new Request("http://example.com/hooks/x/pre-edit", {
        method: "POST",
        body: JSON.stringify({ session_id: "s", tool_input: { file_path: "src/a.ts" } })
      }),
      { ...env, PROJECT_BRAIN: broken } as unknown as Env,
      "x",
      "pre-edit"
    );
    expect(res.status).toBe(200);
    const body = await res.json<HookResult>();
    expect(body.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
    expect(body.hookSpecificOutput?.additionalContext).toContain("yanıt veremedi");
    expect(body.hookSpecificOutput).not.toHaveProperty("permissionDecision");
  });
});

describe("#2/#37 session identity", () => {
  it("SessionStart stores machine and branch and tells the agent its session_id", async () => {
    const projectId = "ident-start";
    const r = await hook(projectId, "session-start", {
      session_id: "claude-uuid-1",
      hook_event_name: "SessionStart",
      machine_label: "ALICE-PC",
      branch: "feature/kargo",
      task_id: "task-kargo",
      environment: "local"
    });
    expect(r.body.hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(r.body.hookSpecificOutput?.additionalContext).toContain('session_id="claude-uuid-1"');
    expect(r.body.hookSpecificOutput?.additionalContext).toContain('task_id="task-kargo"');
    const [row] = await sql<{ machine_label: string; branch: string; task_id: string }>(
      projectId,
      "SELECT machine_label, branch, task_id FROM sessions WHERE session_id = 'claude-uuid-1'"
    );
    expect(row).toEqual({ machine_label: "ALICE-PC", branch: "feature/kargo", task_id: "task-kargo" });
  });

  it("rejects a hook without session_id instead of a shared default identity", async () => {
    const r = await hook("ident-none", "pre-edit", { tool_input: { file_path: "src/a.ts" } });
    expect(r.status).toBe(400);
    const rows = await sql<{ n: number }>("ident-none", "SELECT COUNT(*) AS n FROM sessions");
    expect(rows[0]!.n).toBe(0);
  });

  it("gives a subagent its own identity; its parent's lock does not block it, a stranger's does (#36)", async () => {
    const projectId = "ident-sub";
    const start = await hook(projectId, "subagent-start", {
      session_id: "parent-1",
      agent_id: "agent-abc",
      agent_type: "Explore"
    });
    expect(start.body.hookSpecificOutput?.hookEventName).toBe("SubagentStart");
    expect(start.body.hookSpecificOutput?.additionalContext).toContain('session_id="parent-1~agent-abc"');

    await lock(projectId, "parent-1", "src/own.ts");
    const own = await hook(projectId, "pre-edit", {
      session_id: "parent-1",
      agent_id: "agent-abc",
      tool_input: { file_path: "src/own.ts" }
    });
    expect(own.body.allowed).toBe(true);

    await lock(projectId, "stranger", "src/foreign.ts");
    const foreign = await hook(projectId, "pre-edit", {
      session_id: "parent-1",
      agent_id: "agent-abc",
      tool_input: { file_path: "src/foreign.ts" }
    });
    expect(foreign.body.hookSpecificOutput?.permissionDecision).toBe("deny");

    // A claim made by the subagent is its own, and SubagentStop releases it.
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.claimSymbols({
      projectId,
      session_id: "parent-1~agent-abc",
      file_path: "src/sub.ts",
      symbol_name: "*",
      intent: "sub work",
      severity: "advisory"
    });
    await hook(projectId, "subagent-stop", { session_id: "parent-1", agent_id: "agent-abc" });
    const left = await sql<{ n: number }>(projectId, "SELECT COUNT(*) AS n FROM symbol_claims WHERE session_id = 'parent-1~agent-abc'");
    expect(left[0]!.n).toBe(0);
  });
});

describe("#23 Stop is a turn end, SessionEnd ends the session", () => {
  it("Stop keeps the session active and the task in progress; SessionEnd idles, releases and pauses", async () => {
    const projectId = "stop-end";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.registerSession({ projectId, session_id: "sess-s", environment: "local", task_id: "task-s" });
    await hook(projectId, "post-tool", { session_id: "sess-s", tool_name: "Edit", tool_input: { file_path: "src/a.ts" } });
    await stub.claimSymbols({
      projectId,
      session_id: "sess-s",
      file_path: "src/a.ts",
      symbol_name: "*",
      intent: "x",
      severity: "advisory"
    });

    const stop = await hook(projectId, "stop", {
      session_id: "sess-s",
      hook_event_name: "Stop",
      last_assistant_message: "Bitti: testler geçti"
    });
    expect(stop.body.hookSpecificOutput).toBeUndefined();
    let [sess] = await sql<{ status: string }>(projectId, "SELECT status FROM sessions WHERE session_id = 'sess-s'");
    let [task] = await sql<{ status: string; verbatim_tail_json: string }>(
      projectId,
      "SELECT status, verbatim_tail_json FROM tasks WHERE task_id = 'task-s'"
    );
    expect(sess!.status).toBe("active");
    expect(task!.status).toBe("in_progress");
    expect(task!.verbatim_tail_json).toContain("Bitti: testler geçti");

    const end = await hook(projectId, "session-end", { session_id: "sess-s", hook_event_name: "SessionEnd", reason: "prompt_input_exit" });
    expect(end.status).toBe(200);
    [sess] = await sql<{ status: string }>(projectId, "SELECT status FROM sessions WHERE session_id = 'sess-s'");
    [task] = await sql<{ status: string; verbatim_tail_json: string }>(projectId, "SELECT status, verbatim_tail_json FROM tasks WHERE task_id = 'task-s'");
    expect(sess!.status).toBe("closed");
    expect(task!.status).toBe("paused");
    const claims = await sql<{ n: number }>(projectId, "SELECT COUNT(*) AS n FROM symbol_claims WHERE session_id = 'sess-s'");
    expect(claims[0]!.n).toBe(0);
  });
});

describe("#33 raw tool output is redacted and capped before storage", () => {
  it("never stores a secret from tool_response or the Bash command", async () => {
    const projectId = "redact-proj";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.registerSession({ projectId, session_id: "sess-r", environment: "local", task_id: "task-r" });
    const awsKey = "AKIA" + "QWERTYUIOPASDFGH";
    const envSecret = "SUPABASE_SERVICE_ROLE_KEY=" + "sb" + "x9".repeat(20);
    await hook(projectId, "post-tool", {
      session_id: "sess-r",
      tool_name: "Bash",
      tool_input: { command: `curl -H "X-Key: ${awsKey}" https://api.test` },
      tool_response: { stdout: `${envSecret}\n${"log line\n".repeat(20000)}`, stderr: "" }
    });
    const [task] = await sql<{ verbatim_tail_json: string }>(projectId, "SELECT verbatim_tail_json FROM tasks WHERE task_id = 'task-r'");
    const tail = task!.verbatim_tail_json;
    expect(tail).not.toContain(awsKey);
    expect(tail).not.toContain("x9x9x9x9x9");
    // The output arrives as JSON: a secret on a later line stands behind the two characters "\\n".
    const secrets = ["k7".repeat(16), "Qw3" + "rT5yU8iO1pA2sD4fG6hJ", "ghp_" + "a1B2".repeat(9)];
    await hook(projectId, "post-tool", {
      session_id: "sess-r",
      tool_name: "Bash",
      tool_input: { command: "cat .env" },
      tool_response: { stdout: `A=1\nIYZICO_SECRET_KEY=${secrets[0]}\r\nJWT_SECRET="${secrets[1]}"\n\t${secrets[2]}\n`, stderr: "" }
    });
    const [later] = await sql<{ verbatim_tail_json: string }>(projectId, "SELECT verbatim_tail_json FROM tasks WHERE task_id = 'task-r'");
    for (const s of secrets) expect(later!.verbatim_tail_json).not.toContain(s);
    expect(later!.verbatim_tail_json).toContain("A=1");
    expect(tail).toContain("GİZLENDİ");
    const turns = JSON.parse(tail) as Array<{ raw_output?: string }>;
    expect(new TextEncoder().encode(turns[0]!.raw_output ?? "").byteLength).toBeLessThanOrEqual(3 * 1024);
  });
});

describe("#36 Bash edits are seen through changed_files", () => {
  it("records the changed files and warns when Bash wrote over another session's lock", async () => {
    const projectId = "bash-proj";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.registerSession({ projectId, session_id: "sess-bash", environment: "local", task_id: "task-bash" });
    await lock(projectId, "sess-owner", "src/locked.ts");
    const r = await hook(projectId, "post-tool", {
      session_id: "sess-bash",
      cwd: "/home/u/repo",
      repo_root: "/home/u/repo",
      tool_name: "Bash",
      tool_input: { command: "sed -i s/a/b/ src/locked.ts src/free.ts" },
      changed_files: ["/home/u/repo/src/locked.ts", "src/free.ts", "/etc/hosts"]
    });
    expect(r.body.changed_files).toEqual(["src/locked.ts", "src/free.ts"]);
    expect(r.body.hookSpecificOutput?.hookEventName).toBe("PostToolUse");
    expect(r.body.hookSpecificOutput?.additionalContext).toContain("kırıcı kilidi");
    const [task] = await sql<{ verbatim_tail_json: string }>(projectId, "SELECT verbatim_tail_json FROM tasks WHERE task_id = 'task-bash'");
    expect(task!.verbatim_tail_json).toContain("değişen dosyalar: src/locked.ts, src/free.ts");
  });
});

describe("open tasks from another system (Ortak Beyin migration)", () => {
  function snap(taskId: string) {
    return {
      task_id: taskId,
      original_goal: "goal",
      current_cursor: { phase: "planning" as const, next_immediate_action: "start" },
      dead_ends_do_not_repeat: [],
      files_touched_and_learned: [],
      workspace_ref: { base_main_sha: "sha_0" },
      updated_at: Date.now()
    };
  }

  it("if_absent leaves an existing task untouched; radar and SessionStart list ownerless tasks; resume takes one over", async () => {
    const projectId = "open-tasks";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.saveHandoff({ projectId, task_id: "beyin-alt-11", title: "İade webhook", status: "paused", snapshot: snap("beyin-alt-11") });
    await stub.saveHandoff({
      projectId,
      task_id: "beyin-gorev-1",
      title: "Ödeme akışı",
      status: "queued",
      depends_on: ["beyin-alt-11"],
      snapshot: snap("beyin-gorev-1")
    });
    const again = await stub.saveHandoff({
      projectId,
      task_id: "beyin-alt-11",
      title: "DEĞİŞMEMELİ",
      status: "queued",
      if_absent: true,
      snapshot: snap("beyin-alt-11")
    });
    expect(again.skipped).toBe(true);
    expect(again.task.title).toBe("İade webhook");
    expect(again.task.status).toBe("paused");

    // a live session with its own in-progress task: not listed
    await hook(projectId, "session-start", { session_id: "busy", hook_event_name: "SessionStart" });
    await stub.saveHandoff({ projectId, task_id: "own", session_id: "busy", status: "in_progress", snapshot: snap("own") });

    const radar = await stub.getRadar({ projectId });
    const ids = radar.open_tasks.map((t) => t.task_id).sort();
    expect(ids).toEqual(["beyin-alt-11", "beyin-gorev-1"]);
    expect(radar.open_tasks.find((t) => t.task_id === "beyin-gorev-1")!.waiting_on).toEqual(["beyin-alt-11"]);

    const r = await hook(projectId, "session-start", { session_id: "new-agent", hook_event_name: "SessionStart" });
    const ctx = r.body.hookSpecificOutput?.additionalContext ?? "";
    expect(ctx).toContain("Şu an çalışılmayan açık görevler (1)");
    expect(ctx).toContain("beyin-alt-11 «İade webhook» [paused]");
    expect(ctx).not.toContain("beyin-gorev-1"); // still waiting on its part
    expect(ctx).toContain("resume_task");

    const bundle = await stub.resumeTask({ projectId, task_id: "beyin-alt-11", new_session_id: "new-agent" });
    expect(bundle.task.owner_session_id).toBe("new-agent");
    const after = await stub.getRadar({ projectId });
    expect(after.open_tasks.map((t) => t.task_id)).toEqual(["beyin-gorev-1"]);
  });
});

describe("code map commit marker (index --since-brain)", () => {
  it("PUT graph/head stores the commit and radar reports it; bad input is refused", async () => {
    const projectId = "code-map-head";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    expect((await stub.getRadar({ projectId })).code_map_sha).toBeNull();
    const put = (body: unknown) =>
      exports.default.fetch(`http://example.com/api/${projectId}/graph/head`, {
        method: "PUT",
        headers: { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
    const ok = await put({ sha: "ABCDEF1234567890ABCDEF1234567890ABCDEF12", branch: "main" });
    expect(ok.status).toBe(200);
    expect((await stub.getRadar({ projectId })).code_map_sha).toBe("abcdef1234567890abcdef1234567890abcdef12");
    const bad = await put({ sha: "main; rm -rf" });
    expect(bad.status).toBe(400);
    const noAuth = await exports.default.fetch(`http://example.com/api/${projectId}/graph/head`, {
      method: "PUT",
      body: JSON.stringify({ sha: "abcdef1" })
    });
    expect(noAuth.status).toBe(401);
  });
});
