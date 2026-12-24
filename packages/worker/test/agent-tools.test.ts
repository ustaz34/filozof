import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ProjectBrainDO } from "../src/brain-do.js";

/** What agents do with the tools, as they do it: through MCP, and seen by the hooks of the others. */
const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };

async function hook(p: string, action: string, session_id: string, body: object = {}) {
  const res = await exports.default.fetch(`http://example.com/hooks/${p}/${action}`, { method: "POST", headers: HEADERS, body: JSON.stringify({ session_id, ...body }) });
  expect(res.status).toBe(200);
  return res.json<Record<string, any>>();
}
async function tool(p: string, name: string, args: object): Promise<{ failed: boolean; text: string; data: Record<string, any> }> {
  const res = await exports.default.fetch(`http://example.com/mcp/${p}`, {
    method: "POST",
    headers: { ...HEADERS, Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
  });
  const body = await res.text();
  const { result } = JSON.parse(/^data: (.*)$/m.exec(body)?.[1] ?? body) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  const text = result.content.map((c) => c.text).join("\n");
  let data = {};
  try {
    data = JSON.parse(text) as object;
  } catch {} // a sentence
  return { failed: Boolean(result.isError), text, data };
}
const files = (p: string, ...paths: string[]) =>
  env.PROJECT_BRAIN.getByName(p).syncCodeGraph({
    projectId: p,
    nodes: paths.map((f) => ({ node_id: `file:${f}`, node_type: "file" as const, path_or_name: f, content_hash: `h-${f}` })),
    edges: []
  });
const edit = async (p: string, s: string, file_path: string) => {
  const r = await hook(p, "pre-edit", s, { cwd: "/r", repo_root: "/r", tool_input: { file_path: `/r/${file_path}` } });
  return { stopped: r.hookSpecificOutput?.permissionDecision === "deny", said: String(r.hookSpecificOutput?.additionalContext ?? "") };
};
const start = (p: string, s: string) => hook(p, "session-start", s, { source: "startup" });
const step = (p: string, s: string) => hook(p, "post-tool", s, { tool_name: "Bash", tool_input: { command: "ls" } });
const said = (r: Record<string, any>) => String(r.hookSpecificOutput?.additionalContext ?? "");

describe("a path as the agent knows it", () => {
  it("is the file of the repository, wherever the copy is; one nobody can place is refused, not kept", async () => {
    const p = "at-path";
    await files(p, "src/lib/price.js", "lib/price.js", "src/api/users.js");
    const claimed = await tool(p, "claim_symbols", { file_path: "C:\\work\\app\\src\\lib\\price.js", intent: "x", severity: "breaking_contract", session_id: "a" });
    expect(claimed.data.claim.file_path).toBe("src/lib/price.js");
    expect((await edit(p, "b", "src/lib/price.js")).stopped).toBe(true);
    const over = await tool(p, "override_claim", { file_path: "/home/u/app/src/lib/price.js", reason: "acil", session_id: "b" });
    expect(over.failed).toBe(false);
    expect((await tool(p, "release_claims", { file_path: "C:/work/app/src/lib/price.js", session_id: "a" })).data.released).toBe(1);

    await tool(p, "report_dead_end", { scope_paths: ["/home/u/app/src/api/users.js"], symptom: "s", tried_approach: "t", why_failed: "w", session_id: "a" });
    expect((await tool(p, "list_dead_ends", { file_path: "C:/x/src/api/users.js" })).data.count).toBe(1);
    const kept = await tool(p, "memory_save", { category: "pitfall", content: "users yavaş", related_files: ["C:/x/src/api/users.js", "src/api/**"], session_id: "a" });
    expect(JSON.parse(kept.data.item.related_files_json)).toEqual(["src/api/users.js", "src/api/**"]);
    expect((await tool(p, "get_impact_radius", { file_path: "/x/src/api/users.js" })).data.file_path).toBe("src/api/users.js");

    for (const [name, args] of [
      ["claim_symbols", { file_path: "/home/u/app/src/yeni.js", intent: "x" }],
      ["claim_symbols", { file_path: "../app/src/yeni.js", intent: "x" }],
      ["report_dead_end", { scope_paths: ["C:/app/src/yeni.js"], symptom: "s", tried_approach: "t", why_failed: "w" }],
      ["memory_save", { category: "pitfall", content: "yeni kayıt", related_files: ["~/app/src/yeni.js"] }]
    ] as const) {
      const r = await tool(p, name, { ...args, session_id: "a" });
      expect(r.failed, name).toBe(true);
      expect(r.text, name).toMatch(/depo köküne göre/);
    }
    expect((await tool(p, "claim_symbols", { file_path: "src/yeni.js", intent: "x", session_id: "a" })).failed).toBe(false);
  }, 30_000);
});

describe("two sessions in one file", () => {
  it("work on different symbols without locking each other out, and are told of each other", async () => {
    const p = "at-symbols";
    const claim = (session_id: string, symbol_name: string) => tool(p, "claim_symbols", { file_path: "src/a.js", symbol_name, intent: `${symbol_name} değişiyor`, severity: "breaking_contract", session_id });
    await claim("a", "total");
    await claim("b", "tax");
    for (const s of ["a", "b"]) expect((await edit(p, s, "src/a.js")).stopped, s).toBe(false);
    expect((await edit(p, "b", "src/a.js")).said).toMatch(/total/);
    // Somebody who said nothing about the file is still stopped.
    expect((await edit(p, "c", "src/a.js")).stopped).toBe(true);
    // The same symbol: whoever said it first goes on.
    await claim("b", "total");
    expect((await edit(p, "a", "src/a.js")).stopped).toBe(false);
    expect((await edit(p, "b", "src/a.js")).stopped).toBe(true);
  });

  it("who only mentioned a symbol first does not pass whoever locked it since", async () => {
    const p = "at-raise";
    const claim = (session_id: string, severity: string) => tool(p, "claim_symbols", { file_path: "src/a.js", symbol_name: "total", intent: "x", severity, session_id });
    await claim("a", "advisory");
    await claim("b", "breaking_contract");
    await claim("a", "breaking_contract");
    expect((await edit(p, "a", "src/a.js")).stopped).toBe(true);
    expect((await edit(p, "b", "src/a.js")).stopped).toBe(false);
    // Said again, a lock keeps its place; one that had run out does not.
    await claim("b", "breaking_contract");
    expect((await edit(p, "b", "src/a.js")).stopped).toBe(false);
    await runInDurableObject(env.PROJECT_BRAIN.getByName(p), async (_i: ProjectBrainDO, s) => {
      s.storage.sql.exec("UPDATE symbol_claims SET expires_at = 1 WHERE session_id = 'b'");
    });
    await claim("b", "breaking_contract");
    expect((await edit(p, "a", "src/a.js")).stopped).toBe(false);
    expect((await edit(p, "b", "src/a.js")).stopped).toBe(true);
  });

  it("the hook hears which symbols of the file are locked, until they are overridden", async () => {
    const p = "at-names";
    const claim = (session_id: string, symbol_name: string) => tool(p, "claim_symbols", { file_path: "src/a.js", symbol_name, intent: "ücret kuruşa geçiyor", severity: "breaking_contract", session_id });
    await claim("a", "total");
    await claim("b", "tax");
    await claim("b~alt", "vat");
    const locked = async (s: string) => ((await hook(p, "pre-edit", s, { cwd: "/r", repo_root: "/r", tool_input: { file_path: "/r/src/a.js" } })).locked_symbols ?? []) as Array<{ symbol_name: string; message: string }>;
    const [only, ...more] = await locked("b");
    expect(more).toEqual([]);
    expect(only!.symbol_name).toBe("total");
    expect(only!.message).toMatch(/'a'[^]*total[^]*ücret kuruşa geçiyor[^]*override_claim/);
    await tool(p, "override_claim", { file_path: "src/a.js", symbol_name: "total", reason: "acil düzeltme", session_id: "b" });
    expect(await locked("b")).toEqual([]);

    // Passing one lock, or one held by its own subagent, does not open the others.
    await claim("c~alt", "sum");
    await claim("c", "sum");
    expect((await locked("c")).map((l) => l.symbol_name).sort()).toEqual(["tax", "total", "vat"]);
    await claim("d", "tax");
    expect((await edit(p, "d", "src/a.js")).stopped).toBe(true);
    await tool(p, "override_claim", { file_path: "src/a.js", symbol_name: "tax", reason: "acil düzeltme", session_id: "d" });
    expect((await locked("d")).map((l) => l.symbol_name).sort()).toEqual(["sum", "sum", "total", "vat"]);
  });

  it("an override opens the file, with a symbol or without, and its holder hears of it", async () => {
    const p = "at-override";
    const lock = (file_path: string) => tool(p, "claim_symbols", { file_path, symbol_name: "total", intent: "x", severity: "breaking_contract", session_id: "a" });
    await start(p, "a");
    await start(p, "x");
    let heard = "";
    for (const [i, symbol_name] of [undefined, "total", "tax"].entries()) {
      heard += (await lock(`src/${i}.js`)).text;
      expect((await edit(p, "b", `src/${i}.js`)).stopped).toBe(true);
      const r = await tool(p, "override_claim", { file_path: `src/${i}.js`, symbol_name, reason: "acil düzeltme", session_id: "b" });
      expect(r.failed, String(symbol_name)).toBe(false);
      expect((await edit(p, "b", `src/${i}.js`)).stopped, String(symbol_name)).toBe(false);
    }
    heard += said(await step(p, "a"));
    for (const i of [0, 1, 2]) expect(heard).toMatch(new RegExp(`src/${i}\\.js#total[^]*?acil düzeltme`));
    expect(said(await step(p, "x"))).not.toMatch(/acil düzeltme/);
    expect((await tool(p, "get_radar", {})).text).toMatch(/OVERRIDE_USED/);
  });

  it("an override of one claim is none of the other", async () => {
    const p = "at-override-one";
    const file_path = "src/two.js";
    for (const [session_id, symbol_name] of [["a", "total"], ["c", "tax"]] as const) await tool(p, "claim_symbols", { file_path, symbol_name, intent: "x", severity: "breaking_contract", session_id });
    const pass = (symbol_name: string) => tool(p, "override_claim", { file_path, symbol_name, reason: "acil düzeltme", session_id: "b" });
    await pass("total");
    const still = await edit(p, "b", file_path);
    expect(still.stopped).toBe(true);
    await pass("tax");
    expect((await edit(p, "b", file_path)).stopped).toBe(false);
  });
});

describe("what belongs to somebody else", () => {
  it("a contract is not overwritten by naming its owner's task", async () => {
    const p = "at-contract";
    await start(p, "a");
    const task_id = "users";
    await tool(p, "register_session", { environment: "local", task_id, session_id: "a" });
    const publish = (session_id: string, spec: string, extra: object = {}) => tool(p, "publish_contract", { contract_id: "users-api", owner_task_id: task_id, spec_json: spec, session_id, ...extra });
    expect((await publish("a", '{"v":1}')).failed).toBe(false);
    const taken = await publish("b", '{"v":2}');
    expect(taken.failed).toBe(true);
    expect(taken.text).toMatch(/not_owner/);
    // Leaving out who asks is not a way in.
    const nameless = await exports.default.fetch(`http://example.com/api/${p}/contracts`, { method: "POST", headers: HEADERS, body: JSON.stringify({ contract_id: "users-api", owner_task_id: task_id, spec_json: '{"v":2}' }) });
    expect(nameless.status).toBe(409);
    expect(JSON.stringify(await nameless.json())).toMatch(/not_owner[^]*session_id|session_id[^]*not_owner/);
    expect((await publish("a~alt", '{"v":3}')).data.contract.version, "its own subagent").toBe(2);
    expect((await publish("b", '{"v":4}', { takeover_reason: "sahibi istedi" })).data.contract.version).toBe(3);
    // Nobody works on that task any more.
    await hook(p, "session-end", "a", { reason: "clear" });
    expect((await publish("c", '{"v":5}')).failed).toBe(false);
  });

  it("a warning to one session is not everybody's news", async () => {
    const p = "at-blocked";
    await start(p, "a");
    await tool(p, "post_event", { event_type: "BLOCKED", target_scope: "a", summary: "yalnız sana", session_id: "b" });
    await tool(p, "post_event", { event_type: "BLOCKED", summary: "herkese", session_id: "b" });
    const news = said(await start(p, "c"));
    expect(news).toMatch(/Kritik bildirimler:.*\bb\b.*herkese/);
    expect(news).not.toMatch(/yalnız sana/);
    expect(said(await step(p, "a"))).toMatch(/yalnız sana/);
  });
});

describe("a dead end", () => {
  it("names its files, and shown for a neighbour it is shown again for the file itself", async () => {
    const p = "at-dead";
    const node = (f: string) => ({ node_id: `file:${f}`, node_type: "file" as const, path_or_name: f, content_hash: f });
    await env.PROJECT_BRAIN.getByName(p).syncCodeGraph({
      projectId: p,
      nodes: ["src/a.js", "src/b.js", "src/c.js"].map(node),
      edges: ["src/b.js", "src/c.js"].map((f) => ({ from_node: `file:${f}`, to_node: "file:src/a.js", edge_type: "imports" as const }))
    });
    await tool(p, "report_dead_end", { scope_paths: ["src/a.js"], symptom: "kilitleniyor", tried_approach: "t", why_failed: "w", session_id: "z" });
    const see = async (file: string) => {
      const r = await hook(p, "pre-edit", "s", { cwd: "/r", repo_root: "/r", tool_input: { file_path: `/r/${file}` } });
      if (r.ack) await hook(p, "ack", "s", { ack: r.ack });
      return said(r);
    };
    expect(await see("src/b.js")).toMatch(/src\/a\.js[^]*kilitleniyor/);
    expect(await see("src/c.js")).not.toMatch(/kilitleniyor/);
    expect(await see("src/a.js")).toMatch(/kilitleniyor/);
    expect(await see("src/a.js")).not.toMatch(/kilitleniyor/);
  });
});

describe("the first map of a project", () => {
  it("does not call what was already known out of date; a change after it does", async () => {
    const p = "at-first";
    const stub = env.PROJECT_BRAIN.getByName(p);
    const { data } = await tool(p, "memory_save", { category: "pitfall", content: "a yavaş", related_files: ["src/a.js"], session_id: "s" });
    const state = async () => (await stub.memorySearch({ projectId: p, query: "yavaş" }))[0]!.staleness_status;
    expect((await files(p, "src/a.js")).stale_memories_marked).toBe(0);
    expect(await state()).not.toBe("stale_review_needed");
    await stub.syncCodeGraph({ projectId: p, nodes: [{ node_id: "file:src/a.js", node_type: "file", path_or_name: "src/a.js", content_hash: "başka" }], edges: [] });
    expect(await state()).toBe("stale_review_needed");
    expect(data.item.id).toMatch(/^mem_/);
  });
});

describe("a call that goes nowhere says so", () => {
  it("messages, events, subscriptions and dependencies to something that is not there", async () => {
    const p = "at-nowhere";
    await start(p, "a");
    await tool(p, "register_session", { environment: "local", task_id: "var", session_id: "a" });
    expect((await tool(p, "ask_agent", { to_task_id: "yok", question: "?", session_id: "b" })).data.target.note).toMatch(/'yok' adlı bir görev yok/);
    expect((await tool(p, "ask_agent", { to_task_id: "var", question: "?", session_id: "b" })).data.target.note).toBeUndefined();
    expect((await tool(p, "post_event", { event_type: "INFO", target_scope: "yok", summary: "x", session_id: "b" })).data.note).toMatch(/kimseye gösterilmez/);
    for (const target_scope of ["all", "a", "var"]) expect((await tool(p, "post_event", { event_type: "INFO", target_scope, summary: "x", session_id: "b" })).data.note, target_scope).toBeUndefined();
    const contract = await tool(p, "publish_contract", { contract_id: "k", owner_task_id: "var", spec_json: "{bozuk", session_id: "a" });
    expect(contract.data.note).toMatch(/geçerli JSON değil/);
    expect((await tool(p, "subscribe_contract", { contract_id: "k", task_id: "yok-görev" })).data.note).toMatch(/'yok-görev' adlı bir görev yok/);
    expect((await tool(p, "subscribe_contract", { contract_id: "k", task_id: "var" })).data.note).toBeUndefined();
    // A session that joins a task somebody is working on gets its mail: it should know.
    expect((await tool(p, "register_session", { environment: "local", task_id: "var", session_id: "c" })).data.note).toBeUndefined();
    await tool(p, "save_handoff", { task_id: "var", snapshot: snapshot("var"), session_id: "a" });
    expect((await tool(p, "register_session", { environment: "local", task_id: "var", session_id: "d" })).data.note).toMatch(/'a' oturumu/);
  });

  it("a handoff is kept whatever its dependencies are", async () => {
    const p = "at-handoff";
    await tool(p, "publish_contract", { contract_id: "k", owner_task_id: "t", spec_json: "{}", session_id: "a" });
    const save = (extra: object) => tool(p, "save_handoff", { task_id: "t", snapshot: snapshot("t"), session_id: "a", ...extra });
    const own = await save({ depends_on: ["k", "usres-api"], patch_text: "diff --git a/x b/x\n" });
    expect(own.failed, own.text).toBe(false);
    expect(JSON.parse(own.data.task.depends_on_json)).toEqual(["usres-api"]);
    expect(own.data.notes.join("\n")).toMatch(/'k'[^]*kendi/);
    expect(own.data.notes.join("\n")).toMatch(/'usres-api'[^]*yok/);
    await env.PROJECT_BRAIN.getByName(p).setTaskDependencies({ projectId: p, task_id: "u", depends_on: ["t"] });
    const ring = await save({ depends_on: ["u"] });
    expect(ring.failed, ring.text).toBe(false);
    expect(JSON.parse(ring.data.task.depends_on_json)).toEqual(["usres-api"]);
    expect(ring.data.notes.join("\n")).toMatch(/Döngüsel/);
    expect(ring.data.notes.join("\n")).toMatch(/önceki yama/);
    expect((await save({ patch_text: "" })).data.notes ?? []).toEqual([]);
  });
});

const snapshot = (task_id: string) => ({
  task_id,
  original_goal: "iş",
  current_cursor: { phase: "implementation", next_immediate_action: "sürdür" },
  dead_ends_do_not_repeat: [],
  files_touched_and_learned: [],
  workspace_ref: { base_main_sha: "a".repeat(40) },
  updated_at: 1
});
