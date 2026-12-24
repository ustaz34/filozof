import { AgentBrainConfigSchema } from "@agent-brain/shared";
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildFtsPhrase, buildFtsQuery, fuseSearchLists, rankByDeclaredTerms, reciprocalRankFusion, unspacedPieces } from "../src/memory/lexical.js";
import { makeCodeMapVectorId } from "../src/memory/vector.js";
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

  it("finds a word inside a sentence written without spaces", async () => {
    expect(unspacedPieces("支払い処理 api")).toEqual(["支払", "払い", "い処", "処理"]);
    expect(unspacedPieces("ödeme akışı")).toEqual([]);
    const p = "sq-cjk";
    const stub = env.PROJECT_BRAIN.getByName(p);
    for (const content of ["注文の支払い処理は必ずゲートを通す", "ユーザー登録の画面を変更した", "退款必须经过网关审批", "ödeme kapıdan geçer"]) {
      await stub.memorySave({ projectId: p, category: "architecture", content });
    }
    const first = async (query: string) => (await stub.memorySearch({ projectId: p, query, limit: 5 }))[0]?.content;
    expect(await first("支払い処理")).toContain("支払い処理");
    expect(await first("网关")).toContain("网关");
    expect(await first("ödeme")).toContain("ödeme");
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

describe("a file's own name outweighs a mention of it", () => {
  const file = (p: string, summary: string, exports: string[] = []) => ({
    node_id: `file:${p}`, node_type: "file" as const, path_or_name: p, content_hash: p, summary, exports
  });
  const top = async (stub: DurableObjectStub, projectId: string, query: string) =>
    ((await (stub as never as { searchCodeMapWithMode(i: object): Promise<{ items: { path_or_name: string }[] }> }).searchCodeMapWithMode({ projectId, query, limit: 3 })).items[0]?.path_or_name);

  it("the glossary term of a long file beats short files that only talk about it", async () => {
    const p = "sq-terms";
    const stub = env.PROJECT_BRAIN.getByName(p);
    const many = Array.from({ length: 60 }, (_, i) => `helperNumber${i}`);
    await stub.syncCodeGraph({
      projectId: p,
      nodes: [
        file("shared/v3/engine.ts", `Single source of truth. ${"Pure function, versioned snapshot. ".repeat(8)} | exports(${many.join(", ")}) | terimler(finans motoru, vergi hesabı) | alan(Para: finans motoru, komisyon)`, many),
        ...Array.from({ length: 30 }, (_, i) => file(`src/ui/Card${i}.tsx`, `Finans motoru kartı | alan(Para: finans motoru, komisyon)`))
      ],
      edges: []
    });
    expect(await top(stub, p, "finans motoru nerede")).toBe("shared/v3/engine.ts");
  });

  it("splits a summary into name and text, whatever parts it has", async () => {
    const p = "sq-columns";
    const stub = env.PROJECT_BRAIN.getByName(p);
    const nodes = [
      file("a/one.ts", "Açıklama load(x) | exports(q) | terimler(kapı) | ad(one two) | alan(Para: kasa)"),
      file("a/two.ts", "ad(project room)"),
      file("a/three.ts", "Yalnız açıklama"),
      file("a/four.ts", "alan(Para: kasa)")
    ];
    await stub.syncCodeGraph({ projectId: p, nodes, edges: [] });
    const rows = await readRows<{ name: string; body: string }>(stub, "SELECT name, body FROM code_fts ORDER BY rowid");
    expect(rows.map((r) => r.name.includes("kapi") || r.name.includes("project room"))).toEqual([true, true, false, false]);
    expect(rows[0]!.name).not.toMatch(/kasa|load/);
    expect(rows[0]!.body).toMatch(/load\(x\).*exports\(q\).*kasa/);
    expect(rows[0]!.body).not.toContain("terimler");
    expect(rows[2]!.body).toContain("Yalniz açiklama");
    expect(rows[3]!.body).toContain("kasa");
  });

  it("ranks the rarer declared term first and ignores terms that are not in the query as written", () => {
    const c = [
      { id: "wide1", summary: "x | terimler(sayfa)" },
      { id: "wide2", summary: "terimler(sayfa) | ad(b)" },
      { id: "room", summary: "x | terimler(sayfa, proje odası)" },
      { id: "no", summary: "x | terimler(proje)" },
      { id: "none", summary: null }
    ];
    expect(rankByDeclaredTerms("Proje Odası sayfa", c)).toEqual(["room", "no", "wide1", "wide2"]);
    expect(rankByDeclaredTerms("projeler", c)).toEqual([]);
  });
});

describe("search over more files than the candidate pool", () => {
  it("a document missing from one list counts as just below its cut", () => {
    const filler = (p: string) => Array.from({ length: 49 }, (_, i) => `${p}${i}`);
    const { scores, best } = fuseSearchLists([["top", ...filler("v").slice(1), "both"], [...filler("k"), "both"]], []);
    expect(scores.get("top")!).toBeGreaterThan(scores.get("both")!);
    expect(best).toBeGreaterThanOrEqual(Math.max(...scores.values()));
    // The phrase list only adds, and an empty list punishes nobody.
    const alone = fuseSearchLists([["a", "b"], []], [["b"]]);
    expect(alone.scores.get("b")!).toBeGreaterThan(alone.scores.get("a")!);
    expect(alone.scores.get("a")).toBeCloseTo(1 / 61);
  });

  it("finds the best semantic match among 120 files that share a common word", async () => {
    const p = "pool-proj";
    const stub = env.PROJECT_BRAIN.getByName(p);
    const vectorize = new FakeVectorize();
    await injectVectorBindings(stub, new FakeAi(), vectorize);
    await stub.configureProject({ projectId: p, config: testConfig(p) });
    const nodes = Array.from({ length: 120 }, (_, i) => ({
      node_id: `file:src/tax/part${i}.ts`, node_type: "file" as const, path_or_name: `src/tax/part${i}.ts`, content_hash: `h${i}`,
      summary: i === 77 ? "engine" : "tax report line", exports: []
    }));
    await stub.syncCodeGraph({ projectId: p, nodes, edges: [] });
    await drainAlarms(stub);
    // First in the semantic list, absent from the keyword list, while 49 files are in both: ranked
    // about 19th. Without the floor it came after all of them.
    const query = vectorize.query.bind(vectorize);
    vectorize.query = (async (...args: Parameters<typeof query>) => {
      const res = await query(...args);
      const hit = [...vectorize.vectors.values()].find((v) => v.id.includes("part77"))!;
      const rest = res.matches.filter((m) => m.id !== hit.id).slice(0, 49);
      return { ...res, matches: [{ ...rest[0]!, id: hit.id, score: 0.99, metadata: hit.metadata }, ...rest] };
    }) as typeof vectorize.query;
    const res = await stub.searchCodeMapWithMode({ projectId: p, query: "line report", limit: 25 });
    expect(res.items.map((i) => i.path_or_name)).toContain("src/tax/part77.ts");
  });

  it("matches a four-letter word with one vowel suffix, and the word 'zaman'", () => {
    expect(buildFtsQuery("primi")).toContain('"prim"');
    expect(buildFtsQuery("ne zaman")).toContain("zaman");
  });
});

describe("code map vector ids", () => {
  it("differ for paths that only differ in characters an id cannot hold, or in a cut project name", () => {
    expect(makeCodeMapVectorId("p", "file:src/ödeme.ts")).not.toBe(makeCodeMapVectorId("p", "file:src/üdeme.ts"));
    const long = `file:${"a/".repeat(40)}x.ts`;
    expect(makeCodeMapVectorId("a-long-project-name-one", long)).not.toBe(makeCodeMapVectorId("a-long-project-name-two", long));
    expect(makeCodeMapVectorId("p", "file:src/a.ts")).toBe("cm:p:file:src/a.ts");
    for (const id of [makeCodeMapVectorId("p", "file:src/ödeme.ts"), makeCodeMapVectorId("a-long-project-name-one", long)]) {
      expect(id.length).toBeLessThanOrEqual(64);
      expect(id).toMatch(/^[\x21-\x7e]+$/);
    }
  });
});
