import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ProjectBrainDO } from "../src/brain-do.js";
import { limitBody } from "../src/security/request-policy.js";

const DASH = { Authorization: "Bearer test-dashboard-secret-token", "Content-Type": "application/json" };
const AGENT = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
const api = (projectId: string, path: string, init: RequestInit = {}) =>
  exports.default.fetch(`http://example.com/api/${projectId}/${path}`, { headers: DASH, ...init });
type Page = { rows: Array<{ t: string; r: Record<string, unknown> }>; next_cursor: string | null };

const snapshot = (task_id: string, goal: string) => ({
  task_id,
  original_goal: goal,
  current_cursor: { phase: "implementation" as const, next_immediate_action: "sürdür" },
  dead_ends_do_not_repeat: [],
  files_touched_and_learned: [],
  workspace_ref: { base_main_sha: "m0" },
  updated_at: Date.now()
});

async function seed(projectId: string, memories = 3) {
  const stub = env.PROJECT_BRAIN.getByName(projectId);
  for (const s of ["a", "b"]) await stub.registerSession({ projectId, session_id: s, task_id: `t-${s}`, environment: "local" });
  for (let i = 0; i < memories; i++) {
    const m = await stub.memorySave({ projectId, scope: "global", category: "pitfall", content: `Tuzak ${i}: ayrıntı`, session_id: "a" } as Parameters<ProjectBrainDO["memorySave"]>[0]);
    if (!m.ok) throw new Error(JSON.stringify(m));
  }
  await stub.saveHandoff({ projectId, task_id: "t-a", session_id: "a", snapshot: snapshot("t-a", "Hedef ğüş"), patch_text: "diff --git a/x b/x\n+ğüş\n" });
  const asked = await stub.askAgentChecked({ projectId, session_id: "a", to_session_id: "b", question: "Hazır mı?" });
  if (!asked.ok) throw new Error(asked.error);
  return stub;
}

async function exportAll(projectId: string): Promise<Page["rows"]> {
  const rows: Page["rows"] = [];
  let cursor: string | null = "";
  while (cursor !== null) {
    const res: Response = await api(projectId, `backup${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
    expect(res.status).toBe(200);
    const page: Page = await res.json<Page>();
    rows.push(...page.rows);
    cursor = page.next_cursor;
  }
  return rows;
}
const importInto = (projectId: string, rows: Page["rows"], import_id = "yedek-1234", done = true) =>
  api(projectId, "backup", { method: "POST", body: JSON.stringify({ import_id, rows, done }) });

describe("backup, restore and deletion", () => {
  it("moves a project to another one: memories, tasks, patch and messages", async () => {
    await seed("yedek-kaynak");
    const rows = await exportAll("yedek-kaynak");
    expect(rows.some((r) => r.t.startsWith("code_") || r.t.startsWith("memory_fts"))).toBe(false);
    const res = await importInto("yedek-hedef", rows);
    expect(await res.json()).toMatchObject({ ok: true, skipped: 0 });

    const target = env.PROJECT_BRAIN.getByName("yedek-hedef");
    const bundle = await target.resumeTask({ projectId: "yedek-hedef", task_id: "t-a", new_session_id: "a", peek: true } as Parameters<ProjectBrainDO["resumeTask"]>[0]);
    expect(JSON.stringify(bundle)).toContain("Hedef ğüş");
    expect(JSON.stringify(bundle)).toContain("+ğüş");
    const counts = await runInDurableObject(target, async (_i: ProjectBrainDO, state) => ({
      memories: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM memory_items").one().n,
      found: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM memory_fts WHERE memory_fts MATCH 'Tuzak'").one().n,
      messages: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM agent_messages").one().n,
      project: state.storage.sql.exec<{ value: string }>("SELECT value FROM project_meta WHERE key = 'project_id'").one().value
    }));
    expect(counts).toEqual({ memories: 3, found: 3, messages: 1, project: "yedek-hedef" });
  }, 30_000);

  it("takes patches that lay in R2, under this project's own name only", async () => {
    const gz = await new Response(new Response("+ğüş\n").body!.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
    const data = btoa(String.fromCharCode(...new Uint8Array(gz)));
    const now = Date.now();
    const key = "patches/baska-proje/t-r2/1.patch.gz";
    const res = await importInto("yedek-r2", [
      { t: "tasks", r: { task_id: "t-r2", title: "x", original_goal: "x", status: "paused", patch_ref: `r2:${key}`, handoff_snapshot_json: JSON.stringify(snapshot("t-r2", "x")), created_at: now, updated_at: now, bilinmeyen_kolon: 1 } },
      { t: "~r2", r: { key, data } },
      { t: "~r2", r: { key: "patches/x/../../sir", data } },
      { t: "~r2", r: { key: "patches/x/t/kayip", data: null } },
      { t: "schema_migrations", r: { version: 9999 } }
    ]);
    expect(await res.json()).toMatchObject({ ok: true, imported: 2, skipped: 3 });
    const target = env.PROJECT_BRAIN.getByName("yedek-r2");
    const bundle = JSON.stringify(await target.resumeTask({ projectId: "yedek-r2", task_id: "t-r2", new_session_id: "a", peek: true } as Parameters<ProjectBrainDO["resumeTask"]>[0]));
    expect(bundle).toContain("+ğüş");
    expect(bundle).not.toContain("baska-proje");
  }, 30_000);

  it("pages without losing or repeating a row", async () => {
    const stub = await seed("yedek-sayfa", 1);
    await runInDurableObject(stub, async (_i: ProjectBrainDO, state) => {
      state.storage.sql.exec("CREATE TABLE sayfa_deneme (id TEXT PRIMARY KEY)");
      for (let i = 0; i < 1234; i++) state.storage.sql.exec("INSERT INTO sayfa_deneme VALUES (?)", `s${i}`);
    });
    const ids = (await exportAll("yedek-sayfa")).filter((r) => r.t === "sayfa_deneme").map((r) => r.r.id);
    expect(ids).toHaveLength(1234);
    expect(new Set(ids).size).toBe(1234);
  }, 30_000);

  it("never writes over a project that has something, but goes on with an import that was cut off", async () => {
    await seed("yedek-k2");
    const rows = await exportAll("yedek-k2");
    await seed("yedek-dolu", 1);
    expect((await importInto("yedek-dolu", rows)).status).toBe(409);
    expect((await importInto("yedek-yarim", rows.slice(0, 8), "yarim-0001", false)).status).toBe(200);
    expect((await importInto("yedek-yarim", rows, "yarim-0001")).status).toBe(200);
    expect((await importInto("yedek-yarim", rows, "baska-0001")).status).toBe(409);
    // Rows that came twice are in the search index once, and the index agrees with the table.
    const index = await runInDurableObject(env.PROJECT_BRAIN.getByName("yedek-yarim"), async (_i: ProjectBrainDO, s) => ({
      rows: s.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM memory_items").one().n,
      docs: s.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM memory_fts_docsize").one().n
    }));
    expect(index).toEqual({ rows: 3, docs: 3 });
  }, 30_000);

  it("deletes one record with what hangs on it, and a whole project", async () => {
    const stub = await seed("yedek-sil");
    expect((await api("yedek-sil", "records/task/t-a", { method: "DELETE" })).status).toBe(200);
    expect((await api("yedek-sil", "records/task/t-a", { method: "DELETE" })).status).toBe(404);
    expect((await api("yedek-sil", "records/sqlite_master/x", { method: "DELETE" })).status).toBe(404);
    expect(await env.ARTIFACTS_BUCKET?.list({ prefix: "patches/yedek-sil/" }).then((l) => l.objects.length)).toBeFalsy();
    const left = await runInDurableObject(stub, async (_i: ProjectBrainDO, s) => s.storage.sql.exec<{ n: number }>("SELECT (SELECT COUNT(*) FROM patch_blobs) + (SELECT COUNT(*) FROM tasks WHERE task_id = 't-a') AS n").one().n);
    expect(left).toBe(0);

    expect((await api("yedek-sil", "project", { method: "DELETE" })).status).toBe(400);
    expect((await api("yedek-sil", "project?confirm=yedek-baska", { method: "DELETE" })).status).toBe(400);
    let done = false;
    for (let i = 0; i < 10 && !done; i++) {
      const res = await api("yedek-sil", "project?confirm=yedek-sil", { method: "DELETE" });
      expect(res.status).toBe(200);
      done = (await res.json<{ done: boolean }>()).done;
    }
    expect(done).toBe(true);
    // The next call finds a working, empty brain: the one that comes before it has started again, and the one after.
    for (const wait of [0, 300]) {
      await new Promise((r) => setTimeout(r, wait));
      const snap = await api("yedek-sil", "snapshot");
      const text = await snap.text();
      expect(snap.status, text).toBe(200);
      expect(text).not.toContain("Tuzak");
    }
  }, 30_000);

  it("is only for the owner's token, and going back needs a time within 30 days", async () => {
    for (const [method, path] of [["GET", "backup"], ["POST", "backup"], ["POST", "restore?confirm=yedek-yetki"], ["DELETE", "project?confirm=yedek-yetki"], ["DELETE", "records/task/x"]] as const) {
      expect((await api("yedek-yetki", path, { method, headers: AGENT, ...(method === "POST" ? { body: "{}" } : {}) })).status).toBe(403);
    }
    const back = (body: unknown, q = "?confirm=yedek-yetki") => api("yedek-yetki", `restore${q}`, { method: "POST", body: JSON.stringify(body) });
    expect((await back({ at: Date.now() - 1000 }, "")).status).toBe(400);
    expect((await back({ at: Date.now() - 31 * 86_400_000 })).status).toBe(400);
    expect((await back({ at: Date.now() + 60_000 })).status).toBe(400);
    expect((await back({})).status).toBe(400);
  });
});

describe("request bodies", () => {
  it("are refused above the route's limit, with and without Content-Length", async () => {
    const big = "x".repeat(2 * 1024 * 1024 + 1);
    const make = () => new Request("http://x/hooks/p/stop", { method: "POST", body: big });
    const declared = new Request(make(), { headers: { "Content-Length": String(big.length) } });
    await expect(limitBody(declared, "hooks")).rejects.toThrow(/çok büyük/);
    const streamed = new Request("http://x/hooks/p/stop", { method: "POST", body: new Response(big).body });
    await expect(limitBody(streamed, "hooks")).rejects.toThrow(/çok büyük/);
    expect(await (await limitBody(new Request("http://x/", { method: "POST", body: new Response("küçük").body }), "hooks")).text()).toBe("küçük");
  });
});

describe("contracts and shared state", () => {
  it("are stored without secrets", async () => {
    const projectId = "sozlesme-sir";
    const secret = "k7Pq".repeat(8);
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.registerSession({ projectId, session_id: "a", task_id: "t-a", environment: "local" });
    const spec = `type A = { password: string }\nPAY_SECRET_KEY=${secret}`;
    await stub.publishContract({ projectId, contract_id: "c1", owner_task_id: "t-a", spec_json: spec } as Parameters<ProjectBrainDO["publishContract"]>[0]);
    await stub.registerExtension({ projectId, key: "kv.x", kind: "kv_state", schema_or_body: spec });
    const dump = await runInDurableObject(stub, async (_i: ProjectBrainDO, s) => JSON.stringify([s.storage.sql.exec("SELECT * FROM contracts").toArray(), s.storage.sql.exec("SELECT * FROM dynamic_extensions").toArray()]));
    expect(dump).not.toContain(secret);
    expect(dump.match(/type A = \{ password: string \}/g)).toHaveLength(3);
  });
});
