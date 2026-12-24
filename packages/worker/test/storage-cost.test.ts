import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ProjectBrainDO } from "../src/brain-do.js";

/** Runs `use` with a counter of the rows every SQL statement reads and writes, indexes included. */
async function counted(name: string, use: (brain: ProjectBrainDO, cost: () => { written: number; read: number }) => Promise<void>) {
  await runInDurableObject(env.PROJECT_BRAIN.getByName(name), async (brain, state) => {
    const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
    const over = <T extends object>(target: T, own: Record<PropertyKey, unknown>): T =>
      new Proxy(target, {
        get: (t, k) => {
          if (k in own) return own[k];
          const v = Reflect.get(t, k, t) as unknown;
          return typeof v === "function" ? v.bind(t) : v;
        }
      });
    const sql = over(state.storage.sql, {
      exec: (query: string, ...args: SqlStorageValue[]) => {
        const c = state.storage.sql.exec(query, ...args);
        cursors.push(c);
        return c;
      }
    });
    Object.defineProperty(brain, "ctx", { value: over(state, { storage: over(state.storage, { sql }) }), configurable: true });
    await use(brain as ProjectBrainDO, () => {
      const sum = { written: 0, read: 0 };
      for (const c of cursors.splice(0)) {
        sum.written += c.rowsWritten;
        sum.read += c.rowsRead;
      }
      return sum;
    });
  });
}

const FILES = 500;
const EDGES = 1500;
const map = (projectId: string, content: string) => ({
  projectId,
  nodes: Array.from({ length: FILES }, (_, i) => ({ node_id: `file:a${i}.ts`, node_type: "file" as const, path_or_name: `a${i}.ts`, content_hash: content + i, summary: "x y", exports: ["a"] })),
  edges: Array.from({ length: EDGES }, (_, i) => ({ from_node: `file:a${i % FILES}.ts`, to_node: `file:b${i}.ts`, edge_type: "imports" as const }))
});

/** The Durable Objects free plan allows 5 million rows read and 100,000 written a day. */
describe("what the brain costs in rows", () => {
  it("indexing writes a file and its imports once, and only the difference after that", async () => {
    await counted("cost-map", async (brain, cost) => {
      cost();
      await brain.syncCodeGraph(map("cost-map", "1"));
      // The CLI's estimate before a large index (estimateRowsWritten).
      expect(cost().written).toBeLessThanOrEqual(FILES * 10 + EDGES * 3 + 10);
      await brain.syncCodeGraph(map("cost-map", "1"));
      const same = cost();
      expect(same.written).toBeLessThan(10);
      expect(same.read).toBeLessThan(EDGES);
      await brain.syncCodeGraph(map("cost-map", "2"));
      expect(cost().written).toBeLessThan(FILES * 7);
      const moved = map("cost-map", "2");
      moved.nodes = [{ ...moved.nodes[0]!, content_hash: "yeni" }];
      moved.edges = [{ ...moved.edges[0]!, to_node: "file:başka.ts" }];
      await brain.syncCodeGraph(moved);
      const out = brain["ctx"].storage.sql.exec<{ to_node: string }>("SELECT to_node FROM code_edges WHERE from_node = 'file:a0.ts'").toArray();
      expect(out.map((e) => e.to_node)).toEqual(["file:başka.ts"]);
    });
  });

  it("an alarm with nothing to do does not read the map", async () => {
    await counted("cost-alarm", async (brain, cost) => {
      await brain.syncCodeGraph(map("cost-alarm", "1"));
      brain["ctx"].storage.sql.exec("UPDATE code_nodes SET vector_indexed = 1");
      await brain.registerSession({ projectId: "cost-alarm", session_id: "s", environment: "local" });
      await brain.alarm(); // the hourly part
      cost();
      await brain.alarm();
      expect(cost().read).toBeLessThan(100);
    });
  });

  it("a year of memories and messages does not make every minute and every step dearer", async () => {
    const p = "cost-year";
    await counted(p, async (brain, cost) => {
      await brain.registerSession({ projectId: p, session_id: "s", environment: "local", task_id: "t" });
      const sql = brain["ctx"].storage.sql;
      sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
        INSERT INTO memory_items (id, category, scope, content, status, created_by, staleness_status, created_at, vector_indexed)
        SELECT 'm' || i, 'pitfall', 'global', 'kayıt ' || i, CASE WHEN i % 10 = 0 THEN 'superseded' ELSE 'active' END, 'x', 'fresh', i, CASE WHEN i % 10 = 0 THEN 3 ELSE 1 END FROM n`);
      sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1800)
        INSERT INTO agent_messages (id, from_session_id, from_task_id, to_task_id, question, answer, status, delivered_to_sender, created_at, answered_at)
        SELECT 'q' || i, 's' || (i % 50), 'f', 't' || (i % 50), 'soru', 'yanıt', 'answered', 1, i, i FROM n`);
      sql.exec("UPDATE agent_messages SET delivered_to_sender = 0, from_session_id = 's', created_at = ? WHERE id = 'q7'", Date.now());
      await brain.alarm(); // the hourly part
      const costs: Record<string, number> = {};
      const measure = async (name: string, run: () => Promise<unknown>) => {
        cost();
        const got = await run();
        costs[name] = cost().read;
        return got;
      };
      await measure("alarm", () => brain.alarm());
      const inbox = await measure("inbox", () => brain.peekInbox({ projectId: p, session_id: "s", task_id: "t" }));
      expect(JSON.stringify(inbox)).toContain("q7");
      await measure("session", () => brain.registerSession({ projectId: p, session_id: "s2", environment: "local" }));
      await measure("edit", () => brain.preEditBundle({ projectId: p, session_id: "s", file_path: "src/yeni.ts" }));
      for (const [name, read] of Object.entries(costs)) expect(read, name).toBeLessThan(150);
    });
  }, 60_000);

  it("a large map and a long history do not make a question, a new session or the dashboard dearer", async () => {
    const p = "cost-large";
    await counted(p, async (brain, cost) => {
      await brain.registerSession({ projectId: p, session_id: "me", environment: "local" });
      const sql = brain["ctx"].storage.sql;
      const now = Date.now();
      const many = (n: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n})`;
      sql.exec(`${many(20_000)} INSERT INTO code_nodes (node_id, node_type, path_or_name, content_hash, summary, exports_json, updated_at, vector_indexed)
        SELECT 'file:src/f' || i || '.ts', 'file', 'src/f' || i || '.ts', 'h' || i, 's', '["a"]', ${now}, i % 3 FROM n`);
      sql.exec(`${many(2000)} INSERT INTO memory_items (id, category, scope, content, status, created_by, staleness_status, created_at, vector_indexed, related_files_json)
        SELECT 'm' || i, 'pitfall', 'global', 'kayıt ' || i, 'active', 'x', 'fresh', ${now} - i, 1, '["src/f' || i || '.ts"]' FROM n`);
      sql.exec(`${many(2000)} INSERT INTO tasks (task_id, title, original_goal, owner_session_id, status, verbatim_tail_json, updated_at, depends_on_json)
        SELECT 'task-' || i, 'g', 'h', 's' || (i % 200), CASE WHEN i % 40 = 0 THEN 'paused' ELSE 'landed' END, '[]', ${now} - 2000 + i, CASE WHEN i = 2000 THEN '["task-1999","task-80"]' END FROM n`);
      sql.exec(`${many(200)} INSERT INTO sessions (session_id, environment, status, last_heartbeat, created_at) SELECT 's' || i, 'local', 'idle', ${now}, ${now} FROM n`);
      sql.exec(`${many(4000)} INSERT INTO session_files (session_id, file_path, imports_json, touched_at) SELECT 's' || (i % 200), 'src/f' || i || '.ts', NULL, ${now} - i FROM n`);
      sql.exec("INSERT INTO code_edges (from_node, to_node, edge_type) VALUES ('file:src/f1.ts', 'file:src/f2.ts', 'imports')");

      const costs: Record<string, number> = {};
      const measure = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
        cost();
        const got = await run();
        costs[name] = cost().read;
        return got;
      };
      const same = Array.from({ length: 25 }, (_, i) => ({ node_id: `file:src/f${i + 1}.ts`, node_type: "file" as const, path_or_name: `src/f${i + 1}.ts`, content_hash: `h${i + 1}` }));
      const synced = await measure("unchanged chunk", () => brain.syncCodeGraph({ projectId: p, nodes: same, edges: [] }));
      expect(synced).toMatchObject({ vector_pending: 6666, vector_skipped: 6667 });
      await measure("search", () => brain.searchCodeMap({ projectId: p, query: "ödeme akışı" }));
      expect(await measure("status", () => brain.getStatus(p))).toMatchObject({ code_files: 20_000, vectors_pending: 6666 });
      const started = await measure("session", () => brain.registerSession({ projectId: p, session_id: "yeni", environment: "local" }));
      expect(started.radar.open_tasks).toHaveLength(20);
      expect(started.radar.open_tasks![0]).toMatchObject({ task_id: "task-2000", waiting_on: ["task-80"] });
      await brain.preEditBundle({ projectId: p, session_id: "me", file_path: "src/yeni.ts" });
      const edit = await measure("edit", () => brain.preEditBundle({ projectId: p, session_id: "me", file_path: "src/f7.ts" }));
      expect(edit.lessons.map((l) => l.id)).toEqual(["m7"]);
      const snap = await measure("dashboard", () => brain.getDashboardSnapshot(p));
      expect(snap.code_nodes[0]!.path_or_name, "what is being worked on comes first").toBe("src/f1.ts");
      expect(snap.code_nodes.length).toBe(40);
      expect(snap.code_edges).toHaveLength(1);
      expect(snap.tasks[0]!.task_id).toBe("task-2000");
      expect(snap.tasks).toHaveLength(50);
      expect(snap.memories).toHaveLength(100);
      for (const [name, read] of Object.entries(costs)) expect(read, name).toBeLessThan(name === "dashboard" ? 1500 : 600);
    });
  }, 60_000);

  it("the count of files by vector state follows every way a file changes it", async () => {
    await counted("cost-count", async (brain) => {
      const p = "cost-count";
      const sql = brain["ctx"].storage.sql;
      const agree = () => {
        const n = (state: number) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM code_nodes WHERE vector_indexed = ?", state).one().n;
        const real = { indexed: n(1), pending: n(0), skipped: n(2) };
        expect(sql.exec("SELECT indexed, pending, skipped FROM code_counts").one()).toEqual(real);
        return real;
      };
      await brain.syncCodeGraph(map(p, "1"));
      expect(agree().pending).toBe(FILES);
      sql.exec("UPDATE code_nodes SET vector_indexed = 1 WHERE rowid % 2 = 0");
      sql.exec("UPDATE code_nodes SET vector_indexed = 2 WHERE rowid % 5 = 0");
      expect(agree()).toEqual({ indexed: 200, pending: 200, skipped: 100 });
      await brain.syncCodeGraph({ projectId: p, nodes: [{ node_id: "table:x", node_type: "table", path_or_name: "x" }, { ...map(p, "2").nodes[9]! }], edges: [], deleted_paths: ["a0.ts", "a1.ts"] });
      agree();
    });
  });

  it("a retry far away does not hold back the cleanup of the minute", async () => {
    await counted("cost-late", async (brain) => {
      const storage = brain["ctx"].storage;
      await storage.setAlarm(Date.now() + 6 * 60 * 60_000);
      await brain.registerSession({ projectId: "cost-late", session_id: "s", environment: "local" });
      expect((await storage.getAlarm())! - Date.now()).toBeLessThanOrEqual(60_000);
    });
  });

  it("a tool step writes its turn, not the heartbeat again", async () => {
    await counted("cost-step", async (brain, cost) => {
      const step = () => brain.recordToolTurn({ projectId: "cost-step", session_id: "s", task_id: "t", summary: "x" });
      await brain.registerSession({ projectId: "cost-step", session_id: "s", environment: "local", task_id: "t" });
      await brain.claimSymbols({ projectId: "cost-step", session_id: "s", file_path: "a.ts", intent: "i" });
      await step();
      cost();
      await step();
      expect(cost().written).toBe(1);
      const sql = brain["ctx"].storage.sql;
      const old = Date.now() - 5 * 60_000;
      sql.exec("UPDATE sessions SET last_heartbeat = ?, status = 'idle'", old);
      sql.exec("UPDATE symbol_claims SET expires_at = ?", Date.now() + 60_000);
      await step();
      const s = sql.exec<{ last_heartbeat: number; status: string }>("SELECT last_heartbeat, status FROM sessions").one();
      expect(s.status).toBe("active");
      expect(s.last_heartbeat).toBeGreaterThan(old + 60_000);
      expect(sql.exec<{ e: number }>("SELECT expires_at AS e FROM symbol_claims").one().e).toBeGreaterThan(Date.now() + 10 * 60_000);
    });
  });

  it("status names the size, the waiting files and the last fault, once per place", async () => {
    await counted("cost-status", async (brain) => {
      await brain.syncCodeGraph(map("cost-status", "1"));
      const secret = "ghp_" + "z".repeat(36);
      brain.rememberError("budama", `bozuk ${secret}`);
      brain.rememberError("budama", "ikinci");
      const s = await brain.getStatus("cost-status");
      expect(s.database_bytes).toBeGreaterThan(0);
      expect(s).toMatchObject({ code_files: FILES, vectors_pending: FILES, last_error: { where: "budama" } });
      expect(s.last_error!.message).toMatch(/^bozuk /);
      expect(s.last_error!.message).not.toContain(secret);
    });
  });
});
