import { AgentBrainConfigSchema } from "@agent-brain/shared";
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildFtsPhrase, buildFtsQuery, reciprocalRankFusion } from "../src/memory/lexical.js";
import { pathPrior, versionedNameKey } from "../src/brain/code-graph.js";
import { FakeAi, FakeVectorize, injectVectorBindings, readRows } from "./helpers/fake-vector.js";

function testConfig(projectId: string) {
  return AgentBrainConfigSchema.parse({
    projectId,
    lanes: [{ id: "core", paths: ["**"], testCommand: "true" }]
  });
}

async function drainAlarms(stub: DurableObjectStub, max = 50): Promise<number> {
  let runs = 0;
  while (runs < max && (await runDurableObjectAlarm(stub))) runs++;
  return runs;
}

describe("hybrid search: FTS5/BM25 + reciprocal rank fusion", () => {
  it("builds safe FTS queries: Turkish folding, stopwords, prefix stems, phrase", () => {
    expect(buildFtsQuery("Kullanıcı hesabı nasıl SİLİNİR?")).toBe('"kullanici"* OR "kullan"* OR "hesabi"* OR "hesa"* OR "silinir"* OR "sili"*');
    expect(buildFtsQuery("ne mi ve")).toBeNull();
    // quotes and FTS operators in the input cannot break out of a term
    expect(buildFtsQuery('a" OR x:* NEAR(')).toBe('"near"*');
    expect(buildFtsQuery("escrow_status")).toBe('"escrow"* OR "escr"* OR "status"* OR "stat"*');
    expect(buildFtsPhrase("escrow-transition")).toBe('"escrow transition"*');
    expect(buildFtsPhrase("tek")).toBeNull();
  });

  it("ranks the source file before its test and before migrations unless they were asked for", () => {
    const f = (p: string) => ({ node_type: "file" as const, path_or_name: p });
    expect(pathPrior(f("supabase/functions/shopify-webhook/index.ts"), "shopify webhook")).toBe(1);
    expect(pathPrior(f("supabase/functions/shopify-webhook/index.test.ts"), "shopify webhook")).toBe(0.8);
    expect(pathPrior(f("supabase/functions/shopify-webhook/index.test.ts"), "shopify webhook testi")).toBe(1);
    expect(pathPrior(f("supabase/migrations/20261204_x.sql"), "hesap silme")).toBe(0.9);
    expect(pathPrior(f("supabase/migrations/20261204_x.sql"), "hesap silme göçü")).toBe(1);
    expect(pathPrior({ node_type: "flow", path_or_name: "veri-yasami" }, "x")).toBe(1);
  });

  it("indexer version gate: an older CLI cannot overwrite a newer code map", async () => {
    const stub = env.PROJECT_BRAIN.getByName("indexer-gate-proj");
    await stub.configureProject({ projectId: "indexer-gate-proj", config: testConfig("indexer-gate-proj") });
    expect(await stub.acceptIndexerVersion({ projectId: "indexer-gate-proj" })).toEqual({ ok: true, version: 0 });
    expect(await stub.acceptIndexerVersion({ projectId: "indexer-gate-proj", version: "5" })).toEqual({ ok: true, version: 5 });
    const old = await stub.acceptIndexerVersion({ projectId: "indexer-gate-proj", version: "4" });
    expect(old.ok).toBe(false);
    if (!old.ok) expect(old.required).toBe(5);
    expect((await stub.acceptIndexerVersion({ projectId: "indexer-gate-proj" })).ok).toBe(false);
    // a version above what the worker knows is refused and does not raise the gate
    expect((await stub.acceptIndexerVersion({ projectId: "indexer-gate-proj", version: "999999" })).ok).toBe(false);
    expect((await stub.acceptIndexerVersion({ projectId: "indexer-gate-proj", version: "6" })).ok).toBe(false);
    expect((await stub.acceptIndexerVersion({ projectId: "indexer-gate-proj", version: "5" })).ok).toBe(true);
  });

  it("versioned copies of one name collapse to one result key", () => {
    expect(versionedNameKey("supabase/migrations/20261018111157_olay_ayna_is.sql")).toBe("supabase/migrations/olay_ayna_is.sql");
    expect(versionedNameKey("supabase/migrations/20261024200322_olay_ayna_is.sql")).toBe("supabase/migrations/olay_ayna_is.sql");
    expect(versionedNameKey("20261018_x.sql")).toBe("x.sql");
    expect(versionedNameKey("src/pages/ProjectRoom.tsx")).toBeNull();
    expect(versionedNameKey("src/v2/2024_report.ts")).toBeNull();
  });

  it("fuses by rank: found by both lists beats found by one", () => {
    const s = reciprocalRankFusion([["a", "b", "c"], ["b", "d"]]);
    expect([...s.entries()].sort((x, y) => y[1] - x[1])[0]?.[0]).toBe("b");
  });

  it("BM25 does not let a long note that mentions every word outrank the note about the question", async () => {
    const stub = env.PROJECT_BRAIN.getByName("len-proj");
    const filler = Array.from({ length: 400 }, (_, i) => `madde${i} genel not`).join(" ");
    const long = await stub.memorySave({
      projectId: "len-proj",
      category: "architecture",
      content: `Uzun görev kaydı. ${filler} komisyon geçer, influencer geçer, yüzde de geçer. ${filler}`
    });
    const short = await stub.memorySave({
      projectId: "len-proj",
      category: "convention",
      content: "Komisyon INFLUENCER'dan %15 alınır, Reklam Veren'den asla."
    });
    expect(long.ok && short.ok).toBe(true);
    const res = await stub.memorySearchWithMode({ projectId: "len-proj", query: "komisyon kimden alınır influencer", limit: 5 });
    expect(res.items[0]?.content).toContain("%15");
  });

  it("keeps the FTS index in sync on update, supersede and delete (triggers)", async () => {
    const stub = env.PROJECT_BRAIN.getByName("sync-proj");
    const a = await stub.memorySave({ projectId: "sync-proj", category: "pitfall", content: "Zebra kuralı eski" });
    if (!a.ok) throw new Error("save");
    expect((await stub.memorySearch({ projectId: "sync-proj", query: "zebra" })).map((h) => h.id)).toContain(a.item.id);

    const b = await stub.memorySave({
      projectId: "sync-proj",
      category: "pitfall",
      content: "Zürafa kuralı yeni",
      supersedes_id: a.item.id
    });
    if (!b.ok) throw new Error("supersede");
    const afterSupersede = await stub.memorySearch({ projectId: "sync-proj", query: "zebra" });
    expect(afterSupersede.map((h) => h.id)).not.toContain(a.item.id);
    expect((await stub.memorySearch({ projectId: "sync-proj", query: "zurafa" })).map((h) => h.id)).toContain(b.item.id);

    const fts = await readRows<{ n: number }>(stub, "SELECT COUNT(*) AS n FROM memory_fts");
    const base = await readRows<{ n: number }>(stub, "SELECT COUNT(*) AS n FROM memory_items");
    expect(fts[0]?.n).toBe(base[0]?.n);
  });

  it("code map: an exact path or identifier wins over loosely related files; renamed nodes are re-indexed", async () => {
    const stub = env.PROJECT_BRAIN.getByName("code-q-proj");
    await injectVectorBindings(stub, new FakeAi(), new FakeVectorize());
    await stub.configureProject({ projectId: "code-q-proj", config: testConfig("code-q-proj") });
    const nodes = [
      { node_id: "f:a", node_type: "file" as const, path_or_name: "supabase/functions/escrow-transition/index.ts", content_hash: "1", summary: "exports(handler)", exports: ["handler"] },
      { node_id: "f:b", node_type: "file" as const, path_or_name: "supabase/functions/escrow-release/index.ts", content_hash: "2", summary: "exports(handler)", exports: ["handler"] },
      { node_id: "f:c", node_type: "file" as const, path_or_name: "src/lib/transition-helpers.ts", content_hash: "3", summary: "exports(transitionTo)", exports: ["transitionTo"] },
      ...Array.from({ length: 30 }, (_, i) => ({
        node_id: `f:x${i}`, node_type: "file" as const, path_or_name: `src/misc/escrow${i}.ts`, content_hash: `x${i}`, summary: "escrow", exports: []
      }))
    ];
    await stub.syncCodeGraph({ projectId: "code-q-proj", nodes, edges: [] });
    await drainAlarms(stub);

    const res = await stub.searchCodeMapWithMode({ projectId: "code-q-proj", query: "escrow-transition", limit: 5 });
    expect(res.items[0]?.path_or_name).toBe("supabase/functions/escrow-transition/index.ts");

    // upsert with a new summary updates the FTS row (code_fts_au trigger)
    await stub.syncCodeGraph({
      projectId: "code-q-proj",
      nodes: [{ ...nodes[2]!, content_hash: "3b", summary: "kanguru durum makinesi" }],
      edges: []
    });
    // the top of the ranking does not depend on how many results were asked for
    const top3 = await stub.searchCodeMapWithMode({ projectId: "code-q-proj", query: "escrow transition", limit: 3 });
    const top25 = await stub.searchCodeMapWithMode({ projectId: "code-q-proj", query: "escrow transition", limit: 25 });
    expect(top3.items.map((i) => i.path_or_name)).toEqual(top25.items.slice(0, 3).map((i) => i.path_or_name));
    const kanguru = await stub.searchCodeMapWithMode({ projectId: "code-q-proj", query: "kanguru", limit: 3 });
    expect(kanguru.items[0]?.path_or_name).toBe("src/lib/transition-helpers.ts");
    const fts = await readRows<{ n: number }>(stub, "SELECT COUNT(*) AS n FROM code_fts");
    const base = await readRows<{ n: number }>(stub, "SELECT COUNT(*) AS n FROM code_nodes");
    expect(fts[0]?.n).toBe(base[0]?.n);
  });
});
