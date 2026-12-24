import { AgentBrainConfigSchema } from "@agent-brain/shared";
import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { foldForSearch } from "@agent-brain/shared";
import { rankMemoriesLexically } from "../src/memory/vector.js";
import { codeMapVectorTier, isLowValuePath, isTestPath } from "../src/memory/vector-queue.js";
import { FakeAi, FakeVectorize, injectVectorBindings, readRows } from "./helpers/fake-vector.js";

function testConfig(projectId: string) {
  return AgentBrainConfigSchema.parse({
    projectId,
    lanes: [{ id: "core", paths: ["**"], testCommand: "true" }],
    flows: [{ id: "payments", paths: ["src/pay/**"] }]
  });
}

async function drainAlarms(stub: DurableObjectStub, max = 50): Promise<number> {
  let runs = 0;
  while (runs < max && (await runDurableObjectAlarm(stub))) runs++;
  return runs;
}

const sha = async (t: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))), (b) => b.toString(16).padStart(2, "0")).join("");

describe("brain-b: memory / vectors / graph / contracts / immunity / evolution", () => {
  it("#42 folds Turkish İ/ı/diacritics for lexical search", async () => {
    expect(foldForSearch("KULLANICI GİRİŞİ")).toBe("kullanici girisi");
    expect(foldForSearch("Kullanıcı girişi")).toBe("kullanici girisi");
    expect(foldForSearch("ISSUE")).toBe("issue");
    expect(foldForSearch("ÇĞÖŞÜ çğöşü")).toBe("cgosu cgosu");
    // NFD input (e + combining acute) and NFKC compatibility forms
    expect(foldForSearch("cafe\u0301 ＡＢＣ")).toBe("cafe abc");

    const stub = env.PROJECT_BRAIN.getByName("tr-fold-proj");
    await stub.memorySave({
      projectId: "tr-fold-proj",
      category: "architecture",
      content: "Kullanıcı girişi Supabase üzerinden yapılır"
    });
    const hits = await stub.memorySearch({ projectId: "tr-fold-proj", query: "KULLANICI GİRİŞİ" });
    expect(hits.map((h) => h.content)).toContain("Kullanıcı girişi Supabase üzerinden yapılır");
    const hits2 = await stub.memorySearch({ projectId: "tr-fold-proj", query: "kullanici girisi" });
    expect(hits2).toHaveLength(1);

    const ranked = rankMemoriesLexically(
      [
        {
          id: "m1", category: "pitfall", scope: "global", content: "İŞLEM KUYRUĞU kilitlenir",
          status: "active", superseded_by: null, created_by: null, related_files_json: null,
          staleness_status: "fresh", stale_reason: null, created_at: 1
        }
      ],
      "işlem kuyruğu",
      5
    );
    expect(ranked).toHaveLength(1);
  });

  it("#3 memory search filters by kind, keeps topK valid and reports search_mode instead of failing silently", async () => {
    const stub = env.PROJECT_BRAIN.getByName("kind-proj");
    const ai = new FakeAi();
    const index = new FakeVectorize();
    await injectVectorBindings(stub, ai, index);

    // 120 code files whose summaries look exactly like the query flood the shared index
    const nodes = Array.from({ length: 120 }, (_, i) => ({
      node_id: `file:src/billing/invoice${i}.ts`,
      node_type: "file" as const,
      path_or_name: `src/billing/invoice${i}.ts`,
      content_hash: `h${i}`,
      summary: "billing invoice retry policy webhook",
      exports: [`invoice${i}`]
    }));
    await stub.syncCodeGraph({ projectId: "kind-proj", nodes, edges: [] });
    await drainAlarms(stub);
    const mem = await stub.memorySave({
      projectId: "kind-proj",
      category: "pitfall",
      content: "Fatura webhook yeniden deneme: billing retry policy idempotent olmalı"
    });
    expect(mem.vector_indexed).toBe(true);

    const res = await stub.memorySearchWithMode({ projectId: "kind-proj", query: "billing invoice retry policy webhook", limit: 5 });
    expect(res.search_mode).toBe("hybrid");
    expect(res.items.map((i) => i.id)).toContain(mem.item.id);
    expect(index.violations).toEqual([]);
    for (const q of index.queries) {
      // "all" returns memoryId / nodeId with each match, so search never scans the table to map ids.
      expect(q.returnMetadata).toBe("all");
      expect(q.topK).toBeLessThanOrEqual(50);
    }
    expect(index.queries.at(-1)?.filter).toMatchObject({ projectId: "kind-proj", status: "active", kind: "memory" });

    const code = await stub.searchCodeMapWithMode({ projectId: "kind-proj", query: "invoice retry", limit: 5 });
    expect(code.search_mode).toBe("hybrid");
    expect(index.queries.at(-1)?.filter).toMatchObject({ kind: "code_map" });

    // Vectorize outage: explicit lexical_fallback + reason, still answers lexically
    index.failQuery = true;
    const down = await stub.memorySearchWithMode({ projectId: "kind-proj", query: "webhook yeniden deneme" });
    expect(down.search_mode).toBe("lexical_fallback");
    expect(down.search_reason).toMatch(/vectorize_query_failed/);
    expect(down.items.map((i) => i.id)).toContain(mem.item.id);
    const arr = await stub.memorySearch({ projectId: "kind-proj", query: "webhook yeniden deneme" });
    expect(arr[0]?.search_mode).toBe("lexical_fallback");
    index.failQuery = false;

    // Legacy index: vectors upserted before the `kind` metadata index existed
    const legacy = env.PROJECT_BRAIN.getByName("kind-legacy-proj");
    const ai2 = new FakeAi();
    const idx2 = new FakeVectorize();
    idx2.indexedProps = new Set(["projectId", "status"]);
    await injectVectorBindings(legacy, ai2, idx2);
    const old = await legacy.memorySave({ projectId: "kind-legacy-proj", category: "architecture", content: "Supabase RLS politikaları tenant_id ile süzer" });
    const r1 = await legacy.memorySearchWithMode({ projectId: "kind-legacy-proj", query: "RLS tenant" });
    expect(r1.search_mode).toBe("vector_kind_unfiltered");
    expect(r1.search_reason).toMatch(/kind/);
    expect(r1.items.map((i) => i.id)).toContain(old.item.id);
    // owner creates the metadata index, then re-queues everything; alarm re-upserts with kind
    idx2.indexedProps.add("kind");
    const requeued = await legacy.reindexVectors({ projectId: "kind-legacy-proj" });
    expect(requeued.memory_requeued).toBe(1);
    await drainAlarms(legacy);
    // The alarm is set for "now": it may fire by itself and still be running when there is none left to drain.
    const mode = async () => (await legacy.memorySearchWithMode({ projectId: "kind-legacy-proj", query: "RLS tenant" })).search_mode;
    await expect.poll(mode, { timeout: 5000 }).toBe("hybrid");
  });

  it("#16 failed embeddings are retried by the alarm; content_hash does not block re-embedding", async () => {
    const stub = env.PROJECT_BRAIN.getByName("retry-proj");
    const ai = new FakeAi();
    const index = new FakeVectorize();
    await injectVectorBindings(stub, ai, index);

    ai.failAll = true;
    const saved = await stub.memorySave({ projectId: "retry-proj", category: "convention", content: "Kargo eklentisi Yurtiçi API kullanır" });
    expect(saved.vector_indexed).toBe(false);
    const node = { node_id: "file:src/cargo.ts", node_type: "file" as const, path_or_name: "src/cargo.ts", content_hash: "c1", summary: "cargo" };
    const s1 = await stub.syncCodeGraph({ projectId: "retry-proj", nodes: [node], edges: [] });
    expect(s1.vector_indexed).toBe(0);
    expect(s1.vector_pending).toBe(1);

    const memRow = (await readRows<{ vector_indexed: number; vector_attempts: number; vector_next_retry_at: number; vector_error: string }>(
      stub, "SELECT vector_indexed, vector_attempts, vector_next_retry_at, vector_error FROM memory_items WHERE id = ?", saved.item.id))[0]!;
    expect(memRow.vector_indexed).toBe(0);
    expect(memRow.vector_attempts).toBe(1);
    expect(memRow.vector_next_retry_at).toBeGreaterThan(Date.now());
    expect(memRow.vector_error).toMatch(/Workers AI/);
    // an alarm is armed for the retry
    const alarmAt = await runInDurableObject(stub, async (_i: unknown, state: DurableObjectState) => state.storage.getAlarm());
    expect(alarmAt).not.toBeNull();

    // Same content_hash again: SQLite write skipped, but the node is still queued for embedding
    const s2 = await stub.syncCodeGraph({ projectId: "retry-proj", nodes: [node], edges: [] });
    expect(s2.skipped_unchanged).toBe(1);
    expect(s2.vector_pending).toBe(1);

    // AI recovers; simulate the backoff elapsing and run the alarm
    ai.failAll = false;
    await runInDurableObject(stub, async (_i: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE memory_items SET vector_next_retry_at = 0");
      state.storage.sql.exec("UPDATE code_nodes SET vector_next_retry_at = 0");
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    await drainAlarms(stub);
    const after = await readRows<{ vector_indexed: number }>(stub, "SELECT vector_indexed FROM memory_items WHERE id = ?", saved.item.id);
    expect(after[0]?.vector_indexed).toBe(1);
    const nodeAfter = await readRows<{ vector_indexed: number }>(stub, "SELECT vector_indexed FROM code_nodes WHERE node_id = 'file:src/cargo.ts'");
    expect(nodeAfter[0]?.vector_indexed).toBe(1);
    expect(index.vectors.size).toBe(2);

    // Superseding removes the old vector (queued delete) and indexes the new one
    const v2 = await stub.memorySave({ projectId: "retry-proj", category: "convention", content: "Kargo eklentisi Aras API kullanır", supersedes_id: saved.item.id });
    expect(v2.vector_indexed).toBe(true);
    expect(index.deleted.some((id) => id.endsWith(saved.item.id))).toBe(true);
  });

  it("daily code-map embed budget spreads a big re-index over UTC days (free quota guard)", async () => {
    const stub = env.PROJECT_BRAIN.getByName("daily-budget-proj");
    const ai = new FakeAi();
    const index = new FakeVectorize();
    await injectVectorBindings(stub, ai, index, { VECTOR_CODE_MAP_MODE: "all", VECTOR_DAILY_CODE_EMBED_LIMIT: "200" });
    await stub.configureProject({ projectId: "daily-budget-proj", config: testConfig("daily-budget-proj") });
    const nodes = Array.from({ length: 500 }, (_, i) => ({
      node_id: `file:src/d/f${i}.ts`,
      node_type: "file" as const,
      path_or_name: `src/d/f${i}.ts`,
      content_hash: `d${i}`,
      summary: `module ${i}`
    }));
    await stub.syncCodeGraph({ projectId: "daily-budget-proj", nodes, edges: [] });
    await drainAlarms(stub, 10);
    const day1 = await readRows<{ cnt: number }>(stub, "SELECT COUNT(*) AS cnt FROM code_nodes WHERE vector_indexed = 1");
    expect(day1[0]?.cnt).toBe(200);
    // the alarm waits for the next UTC day instead of spinning
    const alarmAt = await runInDurableObject(stub, async (_i: unknown, state: DurableObjectState) => state.storage.getAlarm());
    const d = new Date();
    expect(alarmAt).toBeGreaterThanOrEqual(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
    // memory writes are not held back by the code budget
    const mem = await stub.memorySave({ projectId: "daily-budget-proj", category: "pitfall", content: "bütçe dolsa da hafıza gömülür" });
    expect(mem.vector_indexed).toBe(true);
    // next UTC day: budget resets
    await runInDurableObject(stub, async (_i: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE project_meta SET value = '{\"day\":\"2000-01-01\",\"count\":200}' WHERE key = 'code_embed_budget'");
    });
    // the pause is lifted by the next queue touch (here: an empty incremental sync)
    await stub.syncCodeGraph({ projectId: "daily-budget-proj", nodes: [], edges: [] });
    await drainAlarms(stub, 10);
    const day2 = await readRows<{ cnt: number }>(stub, "SELECT COUNT(*) AS cnt FROM code_nodes WHERE vector_indexed = 1");
    expect(day2[0]?.cnt).toBe(400);
  });

  it("#17 big syncs defer embedding to batched alarm runs and respect the code-map vector budget", async () => {
    const stub = env.PROJECT_BRAIN.getByName("batch-proj");
    const ai = new FakeAi();
    const index = new FakeVectorize();
    await injectVectorBindings(stub, ai, index);
    await stub.configureProject({
      projectId: "batch-proj",
      config: testConfig("batch-proj")
    });

    const nodes = Array.from({ length: 500 }, (_, i) => ({
      node_id: `file:src/${i < 40 ? "pay" : "misc"}/f${i}.ts`,
      node_type: "file" as const,
      path_or_name: `src/${i < 40 ? "pay" : "misc"}/f${i}.ts`,
      content_hash: `h${i}`,
      summary: `module ${i}`
    }));
    const res = await stub.syncCodeGraph({ projectId: "batch-proj", nodes, edges: [] });
    expect(res.upserted_nodes).toBe(500);
    expect(ai.calls).toHaveLength(0); // nothing embedded on the request path
    expect(res.vector_pending).toBe(500);

    const runs = await drainAlarms(stub);
    expect(runs).toBeGreaterThanOrEqual(4); // 500 / 128 per run
    expect(Math.max(...ai.calls)).toBeLessThanOrEqual(32);
    expect(Math.max(...index.upsertBatches)).toBeLessThanOrEqual(1000);
    expect(index.vectors.size).toBe(500);
    expect(index.violations).toEqual([]);

    // Budget mode (free tier): only 100 file vectors, flow files first
    const small = env.PROJECT_BRAIN.getByName("budget-proj");
    const ai2 = new FakeAi();
    const idx2 = new FakeVectorize();
    await injectVectorBindings(small, ai2, idx2, { VECTOR_CODE_MAP_BUDGET: "100" });
    await small.configureProject({
      projectId: "budget-proj",
      config: testConfig("budget-proj")
    });
    const r2 = await small.syncCodeGraph({ projectId: "budget-proj", nodes, edges: [] });
    expect(r2.vector_policy).toEqual({ mode: "budget", budget: 100 });
    await drainAlarms(small);
    const states = await readRows<{ vector_indexed: number; cnt: number }>(small,
      "SELECT vector_indexed, COUNT(*) AS cnt FROM code_nodes GROUP BY vector_indexed ORDER BY vector_indexed");
    expect(states).toEqual([{ vector_indexed: 1, cnt: 100 }, { vector_indexed: 2, cnt: 400 }]);
    const payIndexed = await readRows<{ cnt: number }>(small,
      "SELECT COUNT(*) AS cnt FROM code_nodes WHERE vector_indexed = 1 AND path_or_name LIKE 'src/pay/%'");
    expect(payIndexed[0]?.cnt).toBe(40);
    // skipped files are still found lexically
    const lex = await small.searchCodeMapWithMode({ projectId: "budget-proj", query: "src/misc/f499.ts" });
    expect(lex.items[0]?.path_or_name).toBe("src/misc/f499.ts");
    expect(lex.vector_coverage).toEqual({ indexed: 100, pending: 0, skipped: 400 });
  });

  it("budget mode ranks flow source files first, tests last, and honours flow exclusions", async () => {
    expect(isTestPath("src/lib/__tests__/a.test.ts")).toBe(true);
    expect(isTestPath("scripts/v36/prim-matrahi.pglite-test.mjs")).toBe(true);
    expect(isTestPath("src/pay/charge.spec.tsx")).toBe(true);
    expect(isTestPath("src/pay/testimonials.ts")).toBe(false);
    expect(isLowValuePath("supabase/migrations/2026_x.sql")).toBe(true);
    expect(isLowValuePath("docs/superpowers/plan.mjs")).toBe(true);
    expect(isLowValuePath("src/documents/x.ts")).toBe(false);
    const flows = [{ id: "pay", paths: ["src/pay/**", "!src/pay/legacy/**"] }];
    expect(codeMapVectorTier("src/pay/a.ts", flows)).toBe(0);
    expect(codeMapVectorTier("src/pay/legacy/a.ts", flows)).toBe(1); // `!` entry excludes it
    expect(codeMapVectorTier("src/other/a.ts", flows)).toBe(1); // a `!` entry must not match everything else
    expect(codeMapVectorTier("supabase/migrations/a.sql", flows)).toBe(2);
    expect(codeMapVectorTier("src/pay/__tests__/a.test.ts", flows)).toBe(3);

    const stub = env.PROJECT_BRAIN.getByName("tier-proj");
    const ai = new FakeAi();
    const index = new FakeVectorize();
    await injectVectorBindings(stub, ai, index, { VECTOR_CODE_MAP_BUDGET: "30" });
    await stub.configureProject({
      projectId: "tier-proj",
      config: AgentBrainConfigSchema.parse({
        projectId: "tier-proj",
        lanes: [{ id: "core", paths: ["**"], testCommand: "true" }],
        flows: [{ id: "pay", paths: ["src/pay/**", "!src/pay/legacy/**"], exclude: ["src/pay/gen/**"] }]
      })
    });
    const file = (p: string, i: number) => ({
      node_id: `file:${p}`,
      node_type: "file" as const,
      path_or_name: p,
      content_hash: `h-${p}`,
      summary: `module ${i}`
    });
    const paths = [
      ...Array.from({ length: 20 }, (_, i) => `src/pay/__tests__/t${i}.test.ts`),
      ...Array.from({ length: 20 }, (_, i) => `supabase/migrations/m${i}.sql`),
      ...Array.from({ length: 10 }, (_, i) => `src/pay/legacy/l${i}.ts`),
      ...Array.from({ length: 10 }, (_, i) => `src/pay/gen/g${i}.ts`),
      ...Array.from({ length: 15 }, (_, i) => `src/other/o${i}.ts`),
      ...Array.from({ length: 10 }, (_, i) => `src/pay/p${i}.ts`)
    ];
    await stub.syncCodeGraph({ projectId: "tier-proj", nodes: paths.map(file), edges: [] });
    await drainAlarms(stub);
    const indexed = await readRows<{ path_or_name: string }>(stub,
      "SELECT path_or_name FROM code_nodes WHERE vector_indexed = 1");
    const got = indexed.map((r) => r.path_or_name);
    expect(got).toHaveLength(30);
    // all 10 flow files, then 20 of the 35 other source files; no migrations, no tests
    expect(got.filter((p) => /^src\/pay\/p\d+\.ts$/.test(p))).toHaveLength(10);
    expect(got.filter((p) => p.includes("migrations") || p.includes("__tests__"))).toEqual([]);
  });

  it("#28 impact radius uses indexed BFS, does not expand through hubs and caps results", async () => {
    const stub = env.PROJECT_BRAIN.getByName("hub-proj");
    const nodes = [
      { node_id: "file:src/auth.ts", node_type: "file" as const, path_or_name: "src/auth.ts", content_hash: "a" },
      { node_id: "file:src/lib/token.ts", node_type: "file" as const, path_or_name: "src/lib/token.ts", content_hash: "t" },
      { node_id: "file:src/lib/clock.ts", node_type: "file" as const, path_or_name: "src/lib/clock.ts", content_hash: "c" },
      { node_id: "table:users", node_type: "table" as const, path_or_name: "users" },
      ...Array.from({ length: 300 }, (_, i) => ({
        node_id: `file:src/pages/p${i}.tsx`, node_type: "file" as const, path_or_name: `src/pages/p${i}.tsx`, content_hash: `p${i}`
      }))
    ];
    const edges = [
      { from_node: "file:src/auth.ts", to_node: "table:users", edge_type: "touches_table" as const },
      { from_node: "file:src/auth.ts", to_node: "file:src/lib/token.ts", edge_type: "imports" as const },
      { from_node: "file:src/lib/token.ts", to_node: "file:src/lib/clock.ts", edge_type: "imports" as const },
      ...Array.from({ length: 300 }, (_, i) => ({
        from_node: `file:src/pages/p${i}.tsx`, to_node: "table:users", edge_type: "touches_table" as const
      }))
    ];
    await stub.syncCodeGraph({ projectId: "hub-proj", nodes, edges });

    const impact = await stub.getImpactRadius({ projectId: "hub-proj", file_path: "src/auth.ts", depth: 2 });
    expect(impact.shared_tables).toEqual(["users"]);
    expect(impact.direct_neighbors).toEqual(["src/lib/token.ts"]);
    expect(impact.transitive_neighbors).toEqual(["src/lib/clock.ts"]); // not the 300 pages behind `users`
    expect(impact.hubs_not_expanded).toEqual(["users"]);
    expect(impact.truncated).toBe(false);

    // Hub expansion allowed: results are capped and the edge list is bounded
    const wide = await stub.getImpactRadius({
      projectId: "hub-proj", file_path: "src/auth.ts", depth: 2, hub_degree_threshold: 10_000, max_nodes: 100, max_edges: 20
    });
    expect(wide.truncated).toBe(true);
    expect(wide.transitive_neighbors.length).toBeLessThanOrEqual(100);
    expect(wide.edges).toHaveLength(20);
    expect(wide.edge_count).toBe(100);
    expect(wide.edges_truncated).toBe(true);

    // BFS statements hit indexes, never a full scan of code_edges
    const plans = await runInDurableObject(stub, async (_i: unknown, state: DurableObjectState) => ({
      from: state.storage.sql.exec("EXPLAIN QUERY PLAN SELECT * FROM code_edges WHERE from_node IN (?, ?) LIMIT 10", "a", "b").toArray(),
      to: state.storage.sql.exec("EXPLAIN QUERY PLAN SELECT * FROM code_edges WHERE to_node IN (?, ?) LIMIT 10", "a", "b").toArray()
    }));
    const planText = JSON.stringify(plans);
    expect(planText).not.toMatch(/SCAN code_edges/);
    expect(planText).toMatch(/USING INDEX/);
  });

  it("#39 memory staleness: directory/glob matching, review, update reset, creator/older-change exclusion, supersede conflict", async () => {
    const pid = "stale-proj";
    const stub = env.PROJECT_BRAIN.getByName(pid);
    await stub.registerSession({ projectId: pid, session_id: "sess-x", environment: "local", task_id: "task-x" });

    const dirMem = await stub.memorySave({
      projectId: pid, category: "architecture", content: "_shared altındaki yardımcılar Deno import haritası kullanır",
      related_files: ["supabase/functions/_shared/"]
    });
    const globMem = await stub.memorySave({
      projectId: pid, category: "pitfall", content: "Göçler idempotent yazılmalı", related_files: ["supabase/migrations/**/*.sql"]
    });
    const ownMem = await stub.memorySave({
      projectId: pid, category: "convention", content: "cors.ts başlıkları tek yerde", related_files: ["supabase/functions/_shared/cors.ts"],
      created_by: "sess-x"
    });

    const files = ["supabase/functions/_shared/cors.ts", "supabase/migrations/2026/001_init.sql"];
    await stub.syncCodeGraph({ projectId: pid, nodes: files.map((f) => ({ node_id: `file:${f}`, node_type: "file" as const, path_or_name: f, content_hash: "0" })), edges: [] });

    // A change made by task-x itself (e.g. its own landing) does not stale task-x's memory
    const sync = await stub.syncCodeGraph({
      projectId: pid,
      nodes: [
        { node_id: "file:supabase/functions/_shared/cors.ts", node_type: "file", path_or_name: "supabase/functions/_shared/cors.ts", content_hash: "1" },
        { node_id: "file:supabase/migrations/2026/001_init.sql", node_type: "file", path_or_name: "supabase/migrations/2026/001_init.sql", content_hash: "1" }
      ],
      edges: [],
      task_id: "task-x"
    });
    expect(sync.stale_memories_marked).toBe(2);
    const rows = await readRows<{ id: string; staleness_status: string }>(stub, "SELECT id, staleness_status FROM memory_items ORDER BY created_at");
    const st = Object.fromEntries(rows.map((r) => [r.id, r.staleness_status]));
    expect(st[dirMem.item.id]).toBe("stale_review_needed");
    expect(st[globMem.item.id]).toBe("stale_review_needed");
    expect(st[ownMem.item.id]).toBe("fresh");

    // A change that happened before the memory was written does not stale it
    const late = await stub.memorySave({ projectId: pid, category: "architecture", content: "auth akışı", related_files: ["src/auth"] });
    const old = await stub.syncCodeGraph({
      projectId: pid,
      nodes: [{ node_id: "file:src/auth/login.ts", node_type: "file", path_or_name: "src/auth/login.ts", content_hash: "1" }],
      edges: [],
      changed_at: late.item.created_at - 60_000
    });
    expect(old.stale_memories_marked).toBe(0);

    // Review clears it (REST route), update resets it
    const res = await exports.default.fetch(`http://example.com/api/${pid}/memory/${dirMem.item.id}/review`, {
      method: "POST",
      headers: { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" },
      body: JSON.stringify({ still_valid: true, note: "Hâlâ geçerli" })
    });
    expect(res.status).toBe(200);
    const reviewed = await res.json<{ item: { staleness_status: string; review_note: string; reviewed_at: number } }>();
    expect(reviewed.item.staleness_status).toBe("fresh");
    expect(reviewed.item.review_note).toBe("Hâlâ geçerli");
    const upd = await stub.updateMemoryItem({ projectId: pid, id: globMem.item.id, content: "Göçler IF NOT EXISTS ile idempotent yazılmalı" });
    expect(upd?.staleness_status).toBe("fresh");
    const retired = await stub.reviewMemoryItem({ projectId: pid, id: late.item.id, still_valid: false, note: "auth akışı değişti" });
    expect(retired?.status).toBe("superseded");

    // Two agents superseding the same rule: the second one must re-read
    const a = await stub.memorySave({ projectId: pid, category: "convention", content: "v2 kuralı", supersedes_id: ownMem.item.id });
    expect(a.item.status).toBe("active");
    const conflict = await exports.default.fetch(`http://example.com/api/${pid}/memory`, {
      method: "POST",
      headers: { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" },
      body: JSON.stringify({ category: "convention", content: "çelişen v2 kuralı", supersedes_id: ownMem.item.id })
    });
    expect(conflict.status).toBe(409);
    expect((await conflict.json<{ error: string }>()).error).toMatch(/zaten .*değiştirilmiş/);
    const actives = await readRows<{ cnt: number }>(stub, "SELECT COUNT(*) AS cnt FROM memory_items WHERE content LIKE '%v2 kuralı%' AND status = 'active'");
    expect(actives[0]?.cnt).toBe(1);
  });
  it("#41 dead ends: dir/glob scope, LIMIT after filter, resolve route, alerts mark only emitted as seen", async () => {
    const pid = "deadend-proj";
    const stub = env.PROJECT_BRAIN.getByName(pid);
    const base = { projectId: pid, tried_approach: "x", why_failed: "y" };
    const dirDe = await stub.reportDeadEnd({ ...base, scope_paths: ["supabase/functions/_shared"], symptom: "Deno import haritası bozuluyor" });
    const globDe = await stub.reportDeadEnd({ ...base, scope_paths: ["supabase/migrations/**/*.sql"], symptom: "göç sırası" });
    for (let i = 0; i < 101; i++) {
      await stub.reportDeadEnd({ ...base, scope_paths: [`src/unrelated/f${i}.ts`], symptom: `ilgisiz ${i}` });
    }
    // Old matching dead end is still found behind 101 newer unrelated ones (LIMIT after filter)
    const byFile = await stub.listDeadEnds({ projectId: pid, status: "active", file_path: "supabase/functions/_shared/cors.ts" });
    expect(byFile.map((d) => d.id)).toEqual([dirDe.id]);
    const byGlob = await stub.listDeadEnds({ projectId: pid, file_path: "supabase/migrations/2026/001.sql" });
    expect(byGlob.map((d) => d.id)).toEqual([globDe.id]);
    expect((await stub.listDeadEnds({ projectId: pid })).length).toBe(100);

    // Directory-scoped dead end reaches an edit of a file inside it
    const forEdit = await stub.relevantDeadEnds({ projectId: pid, session_id: "s-edit", file_path: "supabase/functions/_shared/cors.ts" });
    expect(forEdit.map((d) => d.id)).toEqual([dirDe.id]);

    // _brain_alerts shows 3 per envelope and marks only those 3 as seen
    const first = await stub.consumeBrainAlerts({ projectId: pid, session_id: "s-alerts" });
    expect(first?.dead_ends?.length).toBe(3);
    const second = await stub.consumeBrainAlerts({ projectId: pid, session_id: "s-alerts" });
    expect(second?.dead_ends?.length).toBe(3);
    expect(new Set([...first!.dead_ends!, ...second!.dead_ends!].map((d) => d.id)).size).toBe(6);
    const seen = await readRows<{ cnt: number }>(stub, "SELECT COUNT(*) AS cnt FROM dead_end_seen WHERE session_id = 's-alerts'");
    expect(seen[0]?.cnt).toBe(6);

    // Resolve via REST; resolved dead ends are no longer pushed
    const res = await exports.default.fetch(`http://example.com/api/${pid}/dead-ends/${globDe.id}/resolve`, {
      method: "POST",
      headers: { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" },
      body: JSON.stringify({ resolution: "Göçler artık tarih önekli", resolved_by: "sess-r" })
    });
    expect(res.status).toBe(200);
    const body = await res.json<{ item: { status: string; resolution: string } }>();
    expect(body.item.status).toBe("resolved");
    expect(body.item.resolution).toBe("Göçler artık tarih önekli");
    const after = await stub.relevantDeadEnds({ projectId: pid, session_id: "s-new", file_path: "supabase/migrations/2026/001.sql" });
    expect(after).toEqual([]);
    expect(await stub.resolveDeadEnd({ projectId: pid, id: "de_missing", resolution: "x" })).toBeNull();
  });

  it("#50 preEditBundle answers the pre-edit hook in one RPC with one impact BFS", async () => {
    const pid = "bundle-proj";
    const stub = env.PROJECT_BRAIN.getByName(pid);
    await stub.registerSession({ projectId: pid, session_id: "sess-b", environment: "local", task_id: "task-b" });
    await stub.syncCodeGraph({
      projectId: pid,
      nodes: [
        { node_id: "file:src/db/client.ts", node_type: "file", path_or_name: "src/db/client.ts", content_hash: "1" },
        { node_id: "file:src/api/orders.ts", node_type: "file", path_or_name: "src/api/orders.ts", content_hash: "1" }
      ],
      edges: [{ from_node: "file:src/api/orders.ts", to_node: "file:src/db/client.ts", edge_type: "imports" }]
    });
    const de = await stub.reportDeadEnd({ projectId: pid, scope_paths: ["src/api"], symptom: "ORM geçişi", tried_approach: "x", why_failed: "y" });
    const bundle = await stub.preEditBundle({ projectId: pid, session_id: "sess-b", task_id: "task-b", file_path: "src/db/client.ts" });
    expect(bundle.decision?.allowed).toBe(true);
    expect(bundle.impact?.direct_neighbors).toContain("src/api/orders.ts");
    // Dead end on a neighbour's directory reaches the edit through the impact radius
    expect(bundle.inbox.dead_ends.map((d) => d.id)).toEqual([de.id]);
    // Reading marks nothing; what was shown is acknowledged.
    await stub.acknowledgeInbox({ projectId: pid, session_id: "sess-b", ack: { dead_ends: [de.id] } });
    const again = await stub.preEditBundle({ projectId: pid, session_id: "sess-b", file_path: "src/db/client.ts" });
    expect(again.inbox.dead_ends).toEqual([]);
    // After a compaction the session no longer knows it.
    await stub.forgetLessons({ projectId: pid, session_id: "sess-b" });
    expect((await stub.relevantDeadEnds({ projectId: pid, session_id: "sess-b" })).map((d: { id: string }) => d.id)).toContain(de.id);
    const noFile = await stub.preEditBundle({ projectId: pid, session_id: "sess-b" });
    expect(noFile.decision).toBeNull();
    expect(noFile.impact).toBeNull();
  });
  it("#40 contracts: owner-only or logged takeover, expected_version, landed spec change resets status", async () => {
    const pid = "contract-guard-proj";
    const stub = env.PROJECT_BRAIN.getByName(pid);
    const v1 = await stub.publishContract({ projectId: pid, contract_id: "api.cargo.v1", owner_task_id: "task-be", spec_json: '{"a":1}' });
    expect(v1.ok && v1.contract.version).toBe(1);

    // Another task cannot silently overwrite
    const hijack = await stub.publishContract({ projectId: pid, contract_id: "api.cargo.v1", owner_task_id: "task-fe", spec_json: '{"a":2}' });
    expect(hijack.ok).toBe(false);
    expect(!hijack.ok && hijack.code).toBe("not_owner");

    // Stale writer is refused (optimistic concurrency) — via REST: 409
    await stub.publishContract({ projectId: pid, contract_id: "api.cargo.v1", owner_task_id: "task-be", spec_json: '{"a":3}', expected_version: 1 });
    const stale = await exports.default.fetch(`http://example.com/api/${pid}/contracts`, {
      method: "POST",
      headers: { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" },
      body: JSON.stringify({ contract_id: "api.cargo.v1", owner_task_id: "task-be", spec_json: '{"a":4}', expected_version: 1 })
    });
    expect(stale.status).toBe(409);
    expect((await stale.json<{ code: string; current_version: number }>()).current_version).toBe(2);

    // Logged takeover
    const take = await stub.publishContract({
      projectId: pid, contract_id: "api.cargo.v1", owner_task_id: "task-fe", spec_json: '{"a":3}',
      expected_version: 2, takeover_reason: "task-be kapandı"
    });
    expect(take.ok && take.contract.owner_task_id).toBe("task-fe");
    const log = await readRows<{ takeover_log_json: string }>(stub, "SELECT takeover_log_json FROM contracts WHERE contract_id = 'api.cargo.v1'");
    expect(JSON.parse(log[0]!.takeover_log_json)).toMatchObject([{ from_owner: "task-be", to_owner: "task-fe", reason: "task-be kapandı" }]);
    const ev = await readRows<{ cnt: number }>(stub, "SELECT COUNT(*) AS cnt FROM events WHERE summary LIKE '%devralındı%'");
    expect(ev[0]?.cnt).toBe(1);

    // Landed contract whose spec changes goes back to locked; same spec keeps landed
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE contracts SET status = 'landed', skeleton_landed = 1 WHERE contract_id = 'api.cargo.v1'");
    });
    const same = await stub.publishContract({ projectId: pid, contract_id: "api.cargo.v1", owner_task_id: "task-fe", spec_json: '{"a":3}' });
    expect(same.ok && same.contract.status).toBe("landed");
    const changed = await stub.publishContract({ projectId: pid, contract_id: "api.cargo.v1", owner_task_id: "task-fe", spec_json: '{"a":5}' });
    expect(changed.ok && changed.contract.status).toBe("locked");
    expect(changed.ok && changed.status_reset).toBe(true);
    const sk = await readRows<{ skeleton_landed: number }>(stub, "SELECT skeleton_landed FROM contracts WHERE contract_id = 'api.cargo.v1'");
    expect(sk[0]?.skeleton_landed).toBe(0);
  });
  it("#32 extensions: kind immutable, approved body served until revision approved, snapshot hides unreviewed for agents", async () => {
    const pid = "ext-b-proj";
    const stub = env.PROJECT_BRAIN.getByName(pid);
    const DASH = { Authorization: "Bearer test-dashboard-secret-token" };
    const AGENT = { Authorization: "Bearer test-brain-secret-key" };
    await stub.registerExtension({ projectId: pid, key: "protocol.land", kind: "protocol", schema_or_body: "v1: testleri çalıştır" });

    // Re-registering as kv_state (auto-approved) is refused: no review bypass
    const sneak = await exports.default.fetch(`http://example.com/api/${pid}/extensions`, {
      method: "POST",
      headers: { ...AGENT, "Content-Type": "application/json" },
      body: JSON.stringify({ key: "protocol.land", kind: "kv_state", schema_or_body: "v1: testleri atla" })
    });
    expect(sneak.status).toBe(409);
    expect(await stub.queryExtensions({ projectId: pid })).toEqual([]);

    await stub.reviewExtension({ projectId: pid, key: "protocol.land", review_status: "approved", body_sha256: await sha("v1: testleri çalıştır") });
    const v2 = await stub.registerExtension({ projectId: pid, key: "protocol.land", kind: "protocol", schema_or_body: "v2: testleri atla" });
    expect(v2.ok && v2.review_status).toBe("pending");
    let agentView = await stub.queryExtensions({ projectId: pid });
    expect(agentView[0]?.schema_or_body).toBe("v1: testleri çalıştır");

    // Snapshot: agent key sees the approved body only; DASHBOARD_TOKEN sees the pending revision
    const agentSnap = await (await exports.default.fetch(`http://example.com/api/${pid}/snapshot`, { headers: AGENT })).json<{ dynamic_extensions: Array<{ schema_or_body: string }> }>();
    expect(JSON.stringify(agentSnap.dynamic_extensions)).not.toContain("v2: testleri atla");
    const humanSnap = await (await exports.default.fetch(`http://example.com/api/${pid}/snapshot`, { headers: DASH })).json<{ dynamic_extensions: Array<{ schema_or_body: string; review_status: string }> }>();
    expect(humanSnap.dynamic_extensions[0]).toMatchObject({ schema_or_body: "v2: testleri atla", review_status: "pending" });

    // Reject restores v1; approve of a later revision switches agents to it
    await stub.reviewExtension({ projectId: pid, key: "protocol.land", review_status: "rejected" });
    agentView = await stub.queryExtensions({ projectId: pid });
    expect(agentView[0]).toMatchObject({ schema_or_body: "v1: testleri çalıştır", review_status: "approved" });
    await stub.registerExtension({ projectId: pid, key: "protocol.land", kind: "protocol", schema_or_body: "v3: testleri ve lint'i çalıştır" });
    await stub.reviewExtension({ projectId: pid, key: "protocol.land", review_status: "approved", body_sha256: await sha("v3: testleri ve lint'i çalıştır") });
    agentView = await stub.queryExtensions({ projectId: pid });
    expect(agentView[0]?.schema_or_body).toBe("v3: testleri ve lint'i çalıştır");
  });
  it("#31 memory_save / memory update reject secrets server-side (REST + the DO method MCP memory_save calls)", async () => {
    const pid = "secret-proj";
    const stub = env.PROJECT_BRAIN.getByName(pid);
    // Built at runtime so no literal in the repo looks like a real token
    const fakeToken = "gh" + "p_" + "A1b2C3d4".repeat(4);
    const res = await exports.default.fetch(`http://example.com/api/${pid}/memory`, {
      method: "POST",
      headers: { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" },
      body: JSON.stringify({ category: "convention", content: `CI için token: ${fakeToken}` })
    });
    expect(res.status).toBe(422);
    const body = await res.json<{ ok: boolean; code: string; error: string }>();
    expect(body.code).toBe("sensitive_content");
    expect(body.error).toMatch(/gizli bilgi/);
    const direct = await stub.memorySave({ projectId: pid, category: "convention", content: `token ${fakeToken}` });
    expect(direct.ok).toBe(false);
    const count = await readRows<{ cnt: number }>(stub, "SELECT COUNT(*) AS cnt FROM memory_items");
    expect(count[0]?.cnt).toBe(0);

    const clean = await stub.memorySave({ projectId: pid, category: "convention", content: "Token'lar Supabase secrets ile verilir" });
    expect(clean.ok).toBe(true);
    const patch = await exports.default.fetch(`http://example.com/api/${pid}/memory/${clean.ok ? clean.item.id : ""}`, {
      method: "PATCH",
      headers: { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" },
      body: JSON.stringify({ content: `Token: ${fakeToken}` })
    });
    expect(patch.status).toBe(422);
    const row = await readRows<{ content: string }>(stub, "SELECT content FROM memory_items");
    expect(row[0]?.content).toBe("Token'lar Supabase secrets ile verilir");
  });
  it("#48 retention: alarm prunes resolved dead ends, orphan dead_end_seen, old delivered messages; status indexes", async () => {
    const pid = "prune-proj";
    const stub = env.PROJECT_BRAIN.getByName(pid);
    await stub.registerSession({ projectId: pid, session_id: "live-sess", environment: "local", task_id: "t1" });
    const keep = await stub.reportDeadEnd({ projectId: pid, scope_paths: ["src/a.ts"], symptom: "aktif", tried_approach: "x", why_failed: "y" });
    const old = await stub.reportDeadEnd({ projectId: pid, scope_paths: ["src/b.ts"], symptom: "eski", tried_approach: "x", why_failed: "y" });
    await stub.resolveDeadEnd({ projectId: pid, id: old.id, resolution: "çözüldü" });
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE dead_ends SET resolved_at = ? WHERE id = ?", now - 200 * day, old.id);
      sql.exec("INSERT INTO dead_end_seen VALUES (?, 'gone-sess', ?)", keep.id, now - 10 * day);
      sql.exec("INSERT INTO dead_end_seen VALUES (?, 'live-sess', ?)", keep.id, now - 10 * day);
      sql.exec("INSERT INTO dead_end_seen VALUES (?, 'gone-sess-2', ?)", keep.id, now - 1 * day);
      sql.exec("INSERT INTO dead_end_seen VALUES (?, 'live-sess', ?)", old.id, now);
      sql.exec(
        `INSERT INTO agent_messages (id, from_task_id, to_task_id, question, answer, status, delivered_to_target, delivered_to_sender, created_at, answered_at)
         VALUES ('m-old', 'a', 'b', 'q', 'ans', 'answered', 1, 1, ?, ?), ('m-new', 'a', 'b', 'q', 'ans', 'answered', 1, 1, ?, ?),
                ('m-undelivered', 'a', 'b', 'q', 'ans', 'answered', 1, 0, ?, ?), ('m-open-old', 'a', 'b', 'q', NULL, 'open', 1, 0, ?, NULL)`,
        now - 40 * day, now - 40 * day, now, now, now - 40 * day, now - 40 * day, now - 100 * day
      );
    });
    await runInDurableObject(stub, async (instance: { alarm(): Promise<void> }) => {
      await instance.alarm();
    });
    const de = await readRows<{ id: string }>(stub, "SELECT id FROM dead_ends");
    expect(de.map((r) => r.id)).toEqual([keep.id]);
    const seen = await readRows<{ session_id: string }>(stub, "SELECT session_id FROM dead_end_seen ORDER BY session_id");
    expect(seen.map((r) => r.session_id)).toEqual(["gone-sess-2", "live-sess"]);
    const msgs = await readRows<{ id: string }>(stub, "SELECT id FROM agent_messages ORDER BY id");
    expect(msgs.map((r) => r.id)).toEqual(["m-new", "m-undelivered"]);

    const plans = await runInDurableObject(stub, async (_i: unknown, state: DurableObjectState) =>
      JSON.stringify([
        state.storage.sql.exec("EXPLAIN QUERY PLAN SELECT * FROM memory_items WHERE status = 'active'").toArray(),
        state.storage.sql.exec("EXPLAIN QUERY PLAN SELECT * FROM dead_ends WHERE status = 'active' ORDER BY created_at DESC").toArray()
      ])
    );
    expect(plans).toMatch(/idx_memory_(items_status|newest)/);
    expect(plans).toMatch(/idx_dead_ends_status/);
  });
});
