import { env, exports } from "cloudflare:workers";
import { listDurableObjectIds } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  HttpError,
  classifyError,
  decodeParam,
  isProjectAllowed,
  validateProjectId
} from "../src/security/request-policy.js";
import type { Env } from "../src/env.js";

const AGENT = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
const HUMAN = { Authorization: "Bearer test-dashboard-secret-token", "Content-Type": "application/json" };

function api(projectId: string, sub: string, init: RequestInit = {}) {
  return exports.default.fetch(`http://example.com/api/${projectId}/${sub}`, init);
}

function config(projectId: string, testCommand = "pnpm test") {
  return {
    projectId,
    lanes: [{ id: "app", paths: ["src/**"], testCommand, mode: "parallel" }]
  };
}

describe("#32 admin-only routes need DASHBOARD_TOKEN", () => {
  it("PUT config: agent key bootstraps and re-sends the same config, but cannot change it", async () => {
    const p = "routes-config";
    const first = await api(p, "config", { method: "PUT", headers: AGENT, body: JSON.stringify(config(p)) });
    expect(first.status).toBe(200);

    const same = await api(p, "config", { method: "PUT", headers: AGENT, body: JSON.stringify(config(p)) });
    expect(same.status).toBe(200);
    expect((await same.json<{ unchanged?: boolean }>()).unchanged).toBe(true);

    const changed = await api(p, "config", {
      method: "PUT",
      headers: AGENT,
      body: JSON.stringify(config(p, "rm -rf / # agent lane"))
    });
    expect(changed.status).toBe(403);
    expect((await changed.json<{ code: string }>()).code).toBe("admin_required");
    const stored = await (await api(p, "config", { headers: AGENT })).json<{ config: { lanes: Array<{ testCommand: string }> } }>();
    expect(stored.config.lanes[0]!.testCommand).toBe("pnpm test");

    const human = await api(p, "config", {
      method: "PUT",
      headers: HUMAN,
      body: JSON.stringify(config(p, "npm run check"))
    });
    expect(human.status).toBe(200);
    const after = await (await api(p, "config", { headers: AGENT })).json<{ config: { lanes: Array<{ testCommand: string }> } }>();
    expect(after.config.lanes[0]!.testCommand).toBe("npm run check");
  });

  it("upgrade approval, retention, prune and vector reindex refuse BRAIN_API_KEY with 403", async () => {
    const p = "routes-admin";
    const proposed = await api(p, "upgrades", {
      method: "POST",
      headers: AGENT,
      body: JSON.stringify({
        title: "Kendi önerim",
        friction_evidence: "x",
        proposed_change: "y",
        acceptance_criteria: "z"
      })
    });
    expect(proposed.status).toBe(200);
    const id = (await proposed.json<{ id: string }>()).id;
    expect(id).toBeTruthy();

    const selfApprove = await api(p, `upgrades/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: AGENT,
      body: JSON.stringify({ status: "assigned" })
    });
    expect(selfApprove.status).toBe(403);

    for (const [method, sub, body] of [
      ["PUT", "retention", { eventDays: 1 }],
      ["POST", "maintenance/prune", {}],
      ["POST", "memory/reindex-vectors", {}]
    ] as const) {
      const r = await api(p, sub, { method, headers: AGENT, body: JSON.stringify(body) });
      expect(r.status, `${method} ${sub}`).toBe(403);
      const noAuth = await api(p, sub, { method, body: JSON.stringify(body) });
      expect(noAuth.status, `${method} ${sub} without token`).toBe(401);
    }

    const humanApprove = await api(p, `upgrades/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: HUMAN,
      body: JSON.stringify({ status: "assigned" })
    });
    expect(humanApprove.status).toBe(200);
    const prune = await api(p, "maintenance/prune", { method: "POST", headers: HUMAN, body: "{}" });
    expect(prune.status).toBe(200);
    // Settings are readable with either key
    expect((await api(p, "retention", { headers: HUMAN })).status).toBe(200);
    expect((await api(p, "retention", { headers: AGENT })).status).toBe(200);
    expect((await api(p, "config", { headers: HUMAN })).status).toBe(200);
  });

  it("re-registering a pending protocol as kv_state is refused and stays hidden from agents and the agent snapshot", async () => {
    const p = "routes-kv-bypass";
    const reg = await api(p, "extensions", {
      method: "POST",
      headers: AGENT,
      body: JSON.stringify({ key: "proto.x", kind: "protocol", schema_or_body: "GİZLİ-PROTOKOL-METNİ" })
    });
    expect(reg.status).toBe(200);
    const asKv = await api(p, "extensions", {
      method: "POST",
      headers: AGENT,
      body: JSON.stringify({ key: "proto.x", kind: "kv_state", schema_or_body: "GİZLİ-PROTOKOL-METNİ" })
    });
    expect(asKv.status).toBe(409);

    const listed = await (await api(p, "extensions", { headers: AGENT })).text();
    expect(listed).not.toContain("GİZLİ-PROTOKOL-METNİ");
    const agentSnap = await (await api(p, "snapshot", { headers: AGENT })).text();
    expect(agentSnap).not.toContain("GİZLİ-PROTOKOL-METNİ");
    const humanSnap = await (await api(p, "snapshot", { headers: HUMAN })).text();
    expect(humanSnap).toContain("GİZLİ-PROTOKOL-METNİ");
  });
});

describe("#35 WebSocket authentication", () => {
  it("closes a socket that never sends AUTH (1008) and never creates a DO before auth", async () => {
    const ghost = "ws-ghost-never-auth";
    const before = (await listDurableObjectIds(env.PROJECT_BRAIN)).map((i) => i.toString());

    const res = await exports.default.fetch(`http://example.com/ws/${ghost}`, { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(101);
    const socket = res.webSocket!;
    socket.accept();
    const started = Date.now();
    const code = await new Promise<number>((resolve) => {
      socket.addEventListener("close", (ev) => resolve(ev.code), { once: true });
    });
    expect(code).toBe(1008);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000); // WS_AUTH_TIMEOUT_MS=1500 in tests

    const bad = await exports.default.fetch(`http://example.com/ws/${ghost}`, { headers: { Upgrade: "websocket" } });
    const badSocket = bad.webSocket!;
    badSocket.accept();
    const badCode = new Promise<number>((resolve) => {
      badSocket.addEventListener("close", (ev) => resolve(ev.code), { once: true });
    });
    badSocket.send(JSON.stringify({ type: "AUTH", token: "wrong" }));
    expect(await badCode).toBe(1008);

    const after = (await listDurableObjectIds(env.PROJECT_BRAIN)).map((i) => i.toString());
    const ghostId = env.PROJECT_BRAIN.idFromName(ghost).toString();
    expect(before).not.toContain(ghostId);
    expect(after).not.toContain(ghostId);
  });

  it("relays the DO feed after AUTH; only DASHBOARD_TOKEN gets unreviewed bodies", async () => {
    const p = "ws-relay-proj";
    await api(p, "extensions", {
      method: "POST",
      headers: AGENT,
      body: JSON.stringify({ key: "proto.ws", kind: "protocol", schema_or_body: "WS-ONAYSIZ-METİN" })
    });

    async function firstSnapshot(token: string): Promise<{ text: string; socket: WebSocket }> {
      const res = await exports.default.fetch(`http://example.com/ws/${p}`, { headers: { Upgrade: "websocket" } });
      const socket = res.webSocket!;
      socket.accept();
      const msg = new Promise<string>((resolve) => {
        socket.addEventListener("message", (ev) => resolve(String(ev.data)), { once: true });
      });
      socket.send(JSON.stringify({ type: "AUTH", token }));
      return { text: await msg, socket };
    }

    const agent = await firstSnapshot("test-brain-secret-key");
    expect(JSON.parse(agent.text).type).toBe("SNAPSHOT");
    expect(agent.text).not.toContain("WS-ONAYSIZ-METİN");
    agent.socket.close(1000, "done");

    const human = await firstSnapshot("test-dashboard-secret-token");
    expect(human.text).toContain("WS-ONAYSIZ-METİN");
    const pong = new Promise<string>((resolve) => {
      human.socket.addEventListener("message", (ev) => resolve(String(ev.data)), { once: true });
    });
    human.socket.send(JSON.stringify({ type: "PING" }));
    expect(JSON.parse(await pong).type).toBe("PONG");
    human.socket.close(1000, "done");

    // Header-authenticated upgrade (CLI daemon) gets the feed directly
    const hdr = await exports.default.fetch(`http://example.com/ws/${p}`, {
      headers: { Upgrade: "websocket", Authorization: "Bearer test-brain-secret-key" }
    });
    expect(hdr.status).toBe(101);
    const hs = hdr.webSocket!;
    const hmsg = new Promise<string>((resolve) => {
      hs.addEventListener("message", (ev) => resolve(String(ev.data)), { once: true });
    });
    hs.accept();
    expect(JSON.parse(await hmsg).type).toBe("SNAPSHOT");
    hs.close(1000, "done");

    // A spoofed internal marker header does not authenticate
    const spoof = await exports.default.fetch(`http://example.com/ws/${p}`, {
      headers: { "X-Brain-Ws-Authenticated": "1", "X-Brain-Ws-Human": "1" }
    });
    expect(spoof.status).toBe(401);
  });

  it("BRAIN_ALLOWED_PROJECTS limits which project ids are served", () => {
    const e = { BRAIN_ALLOWED_PROJECTS: "loop, filozof" } as unknown as Env;
    expect(isProjectAllowed(e, "loop")).toBe(true);
    expect(isProjectAllowed(e, "random-name")).toBe(false);
    expect(isProjectAllowed({} as unknown as Env, "anything")).toBe(true);
  });
});

describe("#49 request robustness", () => {
  it("malformed % escapes are 400, not an uncaught URIError", async () => {
    expect(validateProjectId("%E0%A4%A")).toBeNull();
    expect(() => decodeParam("%ZZ")).toThrow(HttpError);

    const badProject = await exports.default.fetch("http://example.com/api/%E0%A4%A/snapshot", { headers: AGENT });
    expect(badProject.status).toBe(400);
    const badMemory = await api("routes-robust", "memory/%E0%A4%A/review", {
      method: "POST",
      headers: AGENT,
      body: JSON.stringify({ still_valid: true })
    });
    expect(badMemory.status).toBe(400);
    expect((await badMemory.json<{ code: string }>()).code).toBe("bad_path_encoding");
    const badQueue = await api("routes-robust", "landing/%ZZ", { headers: AGENT });
    expect(badQueue.status).toBe(400);
  });

  it("tolerates trailing and doubled slashes", async () => {
    const r1 = await exports.default.fetch("http://example.com/api/routes-robust/snapshot/", { headers: AGENT });
    expect(r1.status).toBe(200);
    const r2 = await exports.default.fetch("http://example.com//api/routes-robust//radar/", { headers: AGENT });
    expect(r2.status).toBe(200);
  });

  it("bad JSON and schema errors are 400 with a clean message", async () => {
    const badJson = await api("routes-robust", "memory", { method: "POST", headers: AGENT, body: "{not json" });
    expect(badJson.status).toBe(400);
    const j1 = await badJson.json<{ error: string; code: string }>();
    expect(j1.code).toBe("invalid_json");
    expect(j1.error).not.toMatch(/at |Unexpected token|SyntaxError/);

    const badShape = await api("routes-robust", "memory", {
      method: "POST",
      headers: AGENT,
      body: JSON.stringify({ category: "nope", content: "" })
    });
    expect(badShape.status).toBe(400);
    const j2 = await badShape.json<{ error: string; code: string }>();
    expect(j2.code).toBe("validation_error");
    expect(j2.error).toMatch(/^Geçersiz istek: /);
    expect(j2.error).not.toContain('"code"'); // no raw zod JSON dump
  });

  it("DO domain errors stay 400; runtime/storage failures become a generic 500", () => {
    const domain = classifyError(new Error("Görev bulunamadı: 'x'"));
    expect(domain.status).toBe(400);
    expect(domain.body.error).toBe("Görev bulunamadı: 'x'");

    const typeErr = classifyError(new TypeError("Cannot read properties of undefined (reading 'foo')"));
    expect(typeErr.status).toBe(500);
    expect(typeErr.body.error).not.toContain("Cannot read");
    expect(typeErr.log).toBe(true);

    const sqlite = classifyError(new Error("UNIQUE constraint failed: tasks.task_id: SQLITE_CONSTRAINT"));
    expect(sqlite.status).toBe(500);
    expect(sqlite.body.error).not.toContain("SQLITE");

    const remoteZod = Object.assign(new Error(JSON.stringify([{ path: ["lanes", 0, "id"], message: "Required" }])), {
      name: "ZodError"
    });
    const z = classifyError(remoteZod);
    expect(z.status).toBe(400);
    expect(z.body.error).toBe("Geçersiz istek: lanes.0.id: Required");

    const overloaded = classifyError(Object.assign(new Error("Durable Object is overloaded"), { overloaded: true }));
    expect(overloaded.status).toBe(503);
  });
});

describe("#42 worker word search uses the shared fold/tokenizer", () => {
  it("rankMemoriesLexically / rankCodeNodesLexically match shared foldForSearch semantics", async () => {
    const { rankMemoriesLexically, rankCodeNodesLexically } = await import("../src/memory/vector.js");
    const mod = (await import("../src/memory/vector.js")) as Record<string, unknown>;
    expect(mod.foldForSearch).toBeUndefined(); // no worker-local duplicate left

    const item = {
      id: "m1",
      category: "architecture",
      scope: "global",
      content: "Straße adresi ödeme_akışı içinde normalize edilir",
      status: "active",
      created_at: 1
    } as unknown as Parameters<typeof rankMemoriesLexically>[0][number];
    // shared fold maps ß -> ss; the old worker copy did not
    expect(rankMemoriesLexically([item], "STRASSE", 5)).toHaveLength(1);
    expect(rankMemoriesLexically([item], "ODEME_AKISI", 5)).toHaveLength(1);

    const node = {
      node_id: "n1",
      node_type: "file",
      path_or_name: "src/pages/İadeTalebi.tsx",
      summary: null,
      exports_json: null,
      updated_at: 1
    } as unknown as Parameters<typeof rankCodeNodesLexically>[0][number];
    expect(rankCodeNodesLexically([node], "iadetalebi", 5)).toHaveLength(1);
  });
});

describe("#39 landing staleness spares the lander's own and newer memories", () => {
  it("completeLanding passes changed_at=entry.created_at and actor_ids=[session, task]", async () => {
    const { runInDurableObject } = await import("cloudflare:test");
    const projectId = "stale-landing-proj";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await runInDurableObject(stub, async (_i, state) => {
      state.storage.sql.exec("INSERT INTO project_meta (key, value, updated_at) VALUES ('latest_main_sha', 'base0', 1)");
    });
    const save = async (content: string, created_by: string) => {
      const r = await stub.memorySave({ projectId, category: "architecture", content, created_by, related_files: ["src/a.ts"] });
      if (!r.ok) throw new Error(r.error);
      return r.item.id;
    };
    const other = await save("Diğer ajanın eski notu a.ts hakkında", "other-session");
    const mine = await save("İnen oturumun kendi notu a.ts hakkında", "lander");
    const myTask = await save("Görevin notu a.ts hakkında", "task-L");
    await runInDurableObject(stub, async (_i, state) => {
      state.storage.sql.exec("UPDATE memory_items SET created_at = 1000");
    });

    const acq = await stub.acquireLandingToken({
      projectId, session_id: "lander", task_id: "task-L", lane_id: "web", base_sha: "base0", changed_files: ["src/a.ts"]
    });
    expect(acq.status).toBe("token_granted");
    const after = await save("Başka ajanın iniş sırasında yazdığı yeni not", "other-session-2");

    const done = await stub.completeLanding({
      projectId, queue_id: acq.queue_id, status: "landed", landed_sha: "new1sha", session_id: "lander"
    });
    expect(done.ok ?? true).toBeTruthy();

    const status = await runInDurableObject(stub, async (_i, state) =>
      Object.fromEntries(
        state.storage.sql
          .exec<{ id: string; staleness_status: string }>("SELECT id, staleness_status FROM memory_items")
          .toArray()
          .map((r) => [r.id, r.staleness_status])
      )
    );
    expect(status[other]).toBe("stale_review_needed");
    expect(status[mine]).toBe("fresh");
    expect(status[myTask]).toBe("fresh");
    expect(status[after]).toBe("fresh");
  });
});

describe("#48 versioned schema migrations and orphan code-node pruning", () => {
  it("records every migration once, re-runs idempotently on a pre-versioning DO, stops on failure", async () => {
    const { runInDurableObject } = await import("cloudflare:test");
    const { SCHEMA_MIGRATIONS, runSchemaMigrations } = await import("../src/brain/migrations.js");
    const stub = env.PROJECT_BRAIN.getByName("migrations-proj");
    await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      const versions = sql.exec<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version").toArray().map((r) => r.version);
      expect(versions).toEqual(SCHEMA_MIGRATIONS.map((m) => m.version));
      const meta = sql.exec<{ value: string }>("SELECT value FROM project_meta WHERE key = 'schema_version'").one();
      expect(Number(meta.value)).toBe(Math.max(...SCHEMA_MIGRATIONS.map((m) => m.version)));

      // Second run: nothing to do
      expect(runSchemaMigrations(state.storage).applied).toEqual([]);

      // A DO deployed before versioning: columns exist, no record. Every migration re-runs cleanly.
      sql.exec("DROP TABLE schema_migrations");
      const rerun = runSchemaMigrations(state.storage);
      expect(rerun.applied).toEqual(SCHEMA_MIGRATIONS.map((m) => m.version));

      // A failing migration is not recorded and later ones do not run
      const extra = [
        { version: 1001, name: "ok", up: ({ sql: q }: { sql: SqlStorage }) => q.exec("CREATE TABLE IF NOT EXISTS mig_probe (x INTEGER)") },
        { version: 1002, name: "boom", up: () => { throw new Error("boom"); } },
        { version: 1003, name: "after", up: ({ sql: q }: { sql: SqlStorage }) => q.exec("CREATE TABLE IF NOT EXISTS mig_after (x INTEGER)") }
      ];
      expect(() => runSchemaMigrations(state.storage, extra)).toThrow("boom");
      const recorded = sql.exec<{ version: number }>("SELECT version FROM schema_migrations WHERE version > 1000").toArray().map((r) => r.version);
      expect(recorded).toEqual([1001]);
      expect(sql.exec("SELECT name FROM sqlite_master WHERE name = 'mig_after'").toArray()).toHaveLength(0);
    });
  });

  it("the alarm deletes old non-file nodes that have no edges, keeps linked and recent ones", async () => {
    const { runInDurableObject, runDurableObjectAlarm } = await import("cloudflare:test");
    const projectId = "orphan-proj";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.syncCodeGraph({
      projectId,
      nodes: [
        { node_id: "file:src/a.ts", node_type: "file", path_or_name: "src/a.ts" },
        { node_id: "table:users", node_type: "table", path_or_name: "users" },
        { node_id: "table:orders", node_type: "table", path_or_name: "orders" },
        { node_id: "table:fresh", node_type: "table", path_or_name: "fresh" }
      ],
      edges: [{ from_node: "file:src/a.ts", to_node: "table:users", edge_type: "touches_table" }]
    } as Parameters<typeof stub.syncCodeGraph>[0]);
    await runInDurableObject(stub, async (_i, state) => {
      state.storage.sql.exec("UPDATE code_nodes SET updated_at = 1 WHERE node_id != 'table:fresh'");
      state.storage.sql.exec("UPDATE code_nodes SET vector_indexed = 1 WHERE node_id = 'table:orders'");
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const left = await runInDurableObject(stub, async (_i, state) => ({
      nodes: state.storage.sql.exec<{ node_id: string }>("SELECT node_id FROM code_nodes ORDER BY node_id").toArray().map((r) => r.node_id),
      deletions: state.storage.sql.exec<{ vector_id: string }>("SELECT vector_id FROM vector_deletions").toArray().map((r) => r.vector_id)
    }));
    expect(left.nodes).toEqual(["file:src/a.ts", "table:fresh", "table:users"]);
    const { makeCodeMapVectorId } = await import("../src/memory/vector.js");
    expect(left.deletions).toContain(makeCodeMapVectorId(projectId, "table:orders"));
  });
});
