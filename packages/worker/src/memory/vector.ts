import { foldForSearch, tokenizeForSearch, type CodeNodeRecord, type MemoryItem, plural, say } from "@agent-brain/shared";
import type { Env } from "../env.js";

export const EMBEDDING_MODEL = "@cf/baai/bge-m3" as const;

export function makeVectorId(projectId: string, memoryId: string): string {
  // Vectorize IDs max 64 bytes
  const raw = `${projectId}:${memoryId}`;
  return raw.length <= 64 ? raw : `${projectId.slice(0, 24)}:${memoryId.slice(0, 38)}`;
}

export function makeCodeMapVectorId(projectId: string, nodeId: string): string {
  const safeNode = nodeId.replace(/[^a-zA-Z0-9._:/-]/g, "_");
  const raw = `cm:${projectId}:${safeNode}`;
  // Two different paths must not share an id: "ödeme.ts" and "üdeme.ts" both become "_deme.ts".
  const lossy = safeNode !== nodeId;
  if (raw.length <= 64 && !lossy) return raw;
  // Deterministic compact hash suffix for long paths
  let h = 2166136261;
  // The project is hashed only where its name is cut below, so ids that were right stay as they are.
  const hashed = (projectId.length > 18 ? `${projectId}:` : "") + nodeId;
  for (let i = 0; i < hashed.length; i++) {
    h ^= hashed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const suffix = (h >>> 0).toString(16).padStart(8, "0");
  return `cm:${projectId.slice(0, 18)}:${safeNode.slice(-30)}:${suffix}`.slice(0, 64);
}

// ---------------------------------------------------------------------------
// Platform limits this module relies on (checked 2026-12-17):
// - Vectorize query topK: max 100 with returnMetadata "none"/"indexed", max 50 with
//   returnMetadata "all" or returnValues true.
//   https://developers.cloudflare.com/vectorize/reference/client-api/#topk
//   https://developers.cloudflare.com/vectorize/platform/limits/
// - Vectorize upsert batch: max 1000 vectors per call from a Worker binding.
//   https://developers.cloudflare.com/vectorize/platform/limits/
// - Metadata filters need a metadata index; vectors upserted BEFORE the index existed are not
//   in it and must be re-upserted. Filter is applied first, topK taken from the filtered set.
//   https://developers.cloudflare.com/vectorize/reference/metadata-filtering/
// - Free plan: 5 million stored vector dimensions per account (= 4,882 bge-m3 vectors of 1024
//   dims); Paid: first 10 million included. https://developers.cloudflare.com/workers/platform/pricing/#vectorize
// - bge-m3: `text` accepts string | string[]; context window 60,000 tokens; `truncate_inputs`
//   truncates instead of erroring. The docs do NOT state a maximum array length, so batches are
//   kept small (EMBED_BATCH_SIZE) and each text is capped (EMBED_TEXT_MAX_CHARS).
//   https://developers.cloudflare.com/workers-ai/models/bge-m3/
//   (`text: string | string[]` is also the type in @cloudflare/workers-types Ai_Cf_Baai_Bge_M3_Input_Embedding.)
// - Workers AI: Text Embeddings rate limit 3000 requests/minute; no batch-size limit stated.
//   https://developers.cloudflare.com/workers-ai/platform/limits/
// - Workers AI Free: 10,000 neurons/day, requests fail with an error past it (reset 00:00 UTC);
//   bge-m3 costs 1,075 neurons per M input tokens (~9.3M tokens/day free). Failures go through
//   the retry/backoff queue (vector-queue.ts), never lost. https://developers.cloudflare.com/workers-ai/platform/pricing/
// - Vectorize queried dimensions: (stored vectors + queries) x dims per month; Free 30M/month,
//   i.e. with a full Free index (4,882 x 1024) roughly 24k searches/month remain.
//   https://developers.cloudflare.com/vectorize/platform/pricing/
// - Max 10 metadata indexes per Vectorize index; only the first 64 bytes of an indexed string are
//   indexed (projectId/status/kind stay well below). https://developers.cloudflare.com/vectorize/platform/limits/
// - deleteByIds: no maximum is documented (client-api and limits pages checked 2026-12-17), so
//   deletes use a small conservative chunk (VECTORIZE_DELETE_BATCH).
// ---------------------------------------------------------------------------
export const VECTORIZE_TOPK_MAX_INDEXED_METADATA = 100;
export const VECTORIZE_TOPK_MAX_ALL_METADATA = 50;
export const VECTORIZE_UPSERT_MAX_BATCH = 1000;
export const VECTORIZE_DELETE_BATCH = 100;
export const EMBED_BATCH_SIZE = 32;
export const EMBED_TEXT_MAX_CHARS = 2000;

export type VectorKind = "memory" | "code_map";

/**
 * How a search was answered. Callers (MCP tools, REST, dashboard) must surface this so agents
 * can tell a semantic answer from a keyword-only one; nothing falls back silently.
 * - hybrid: vector (kind-filtered) + lexical merged
 * - vector_kind_unfiltered: the `kind` metadata filter returned nothing although vectors of this
 *   kind are indexed (index created before the `kind` metadata index) — ran an unfiltered
 *   query and kept only this kind; results may be thinner.
 * - lexical_fallback: no vector results at all; search_reason says why.
 */
export type SearchMode = "hybrid" | "vector_kind_unfiltered" | "lexical_fallback";

export interface VectorQueryOutcome {
  matches: Array<{ id: string; score: number; metadata?: Record<string, unknown> }>;
  search_mode: SearchMode;
  search_reason?: string;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function clampText(text: string): string {
  return text.length > EMBED_TEXT_MAX_CHARS ? text.slice(0, EMBED_TEXT_MAX_CHARS) : text;
}

/**
 * Embeds many texts with as few Workers AI calls as possible. Result `vectors[i]` is null when
 * the batch containing text i failed; `errors` carries the reason per failed batch.
 */
export async function generateEmbeddings(
  ai: Ai | undefined,
  texts: string[]
): Promise<{ vectors: Array<number[] | null>; errors: string[]; calls: number }> {
  const vectors: Array<number[] | null> = texts.map(() => null);
  const errors: string[] = [];
  if (!ai) return { vectors, errors: [say("AI binding yok", "no AI binding")], calls: 0 };
  let calls = 0;
  for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
    const chunk = texts.slice(start, start + EMBED_BATCH_SIZE).map(clampText);
    calls++;
    try {
      const result = (await ai.run(EMBEDDING_MODEL as Parameters<Ai["run"]>[0], {
        text: chunk,
        truncate_inputs: true
      } as never)) as { data?: number[][] };
      const data = result?.data;
      if (!Array.isArray(data) || data.length !== chunk.length) {
        errors.push(
          say(
            `Workers AI ${chunk.length} metin için ${Array.isArray(data) ? data.length : 0} vektör döndürdü`,
            `Workers AI returned ${plural(Array.isArray(data) ? data.length : 0, "vector")} for ${chunk.length} texts`
          )
        );
        continue;
      }
      for (let i = 0; i < chunk.length; i++) {
        const vec = data[i];
        vectors[start + i] = Array.isArray(vec) && vec.length > 0 ? vec : null;
      }
    } catch (err) {
      errors.push(say(`Workers AI hatası: ${errText(err)}`, `Workers AI error: ${errText(err)}`));
    }
  }
  if (errors.length > 0) {
    console.warn(JSON.stringify({ level: "warn", msg: "Workers AI embedding batch failed", errors }));
  }
  return { vectors, errors, calls };
}

export async function generateEmbedding(
  ai: Ai | undefined,
  text: string
): Promise<number[] | null> {
  if (!ai) return null;
  const { vectors } = await generateEmbeddings(ai, [text]);
  return vectors[0] ?? null;
}

export function memoryEmbeddingText(item: Pick<MemoryItem, "category" | "scope" | "content">): string {
  return `[${item.category}] (${item.scope}) ${item.content}`;
}

export function codeMapEmbeddingText(node: CodeNodeRecord): string {
  const exportsText = node.exports_json ? node.exports_json.slice(0, 400) : "";
  return `[${node.node_type}] ${node.path_or_name} | ${node.summary ?? ""} | exports: ${exportsText}`;
}

export function memoryVectorMetadata(projectId: string, item: MemoryItem): Record<string, string> {
  return {
    projectId,
    kind: "memory",
    memoryId: item.id,
    category: item.category,
    scope: item.scope,
    status: item.status
  };
}

export function codeMapVectorMetadata(projectId: string, node: CodeNodeRecord): Record<string, string> {
  return {
    projectId,
    kind: "code_map",
    nodeId: node.node_id,
    nodeType: node.node_type,
    pathOrName: node.path_or_name,
    status: "active"
  };
}

/** Upserts in chunks of VECTORIZE_UPSERT_MAX_BATCH. Returns per-vector success. */
export async function upsertVectorsBatched(
  index: VectorizeIndex,
  vectors: VectorizeVector[]
): Promise<{ ok: boolean[]; errors: string[]; calls: number }> {
  const ok = vectors.map(() => false);
  const errors: string[] = [];
  let calls = 0;
  for (let start = 0; start < vectors.length; start += VECTORIZE_UPSERT_MAX_BATCH) {
    const chunk = vectors.slice(start, start + VECTORIZE_UPSERT_MAX_BATCH);
    calls++;
    try {
      await index.upsert(chunk);
      for (let i = 0; i < chunk.length; i++) ok[start + i] = true;
    } catch (err) {
      errors.push(say(`Vectorize upsert hatası: ${errText(err)}`, `Vectorize upsert error: ${errText(err)}`));
    }
  }
  return { ok, errors, calls };
}

export async function deleteVectorIds(
  index: VectorizeIndex | undefined,
  ids: string[]
): Promise<{ ok: boolean; error?: string }> {
  if (!index) return { ok: false, error: say("MEMORY_INDEX binding yok", "no MEMORY_INDEX binding") };
  if (ids.length === 0) return { ok: true };
  try {
    for (let start = 0; start < ids.length; start += VECTORIZE_DELETE_BATCH) {
      await index.deleteByIds(ids.slice(start, start + VECTORIZE_DELETE_BATCH));
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: say(`Vectorize silme hatası: ${errText(err)}`, `Vectorize deletion error: ${errText(err)}`) };
  }
}

export async function upsertMemoryVector(
  env: Env,
  projectId: string,
  item: MemoryItem
): Promise<boolean> {
  if (!env.AI || !env.MEMORY_INDEX) return false;
  const embedding = await generateEmbedding(env.AI, memoryEmbeddingText(item));
  if (!embedding) return false;
  const res = await upsertVectorsBatched(env.MEMORY_INDEX, [
    { id: makeVectorId(projectId, item.id), values: embedding, metadata: memoryVectorMetadata(projectId, item) }
  ]);
  return res.ok[0] === true;
}

export async function removeSupersededVector(
  env: Env,
  projectId: string,
  memoryId: string
): Promise<boolean> {
  const res = await deleteVectorIds(env.MEMORY_INDEX, [makeVectorId(projectId, memoryId)]);
  return res.ok;
}

/**
 * Kind-filtered vector query. Uses returnMetadata "all" (topK <= 50) so each match carries memoryId / nodeId; callers
 * map vector ids back to SQLite rows. `indexedCount` = how many vectors of this kind SQLite
 * believes are indexed; when the kind filter returns nothing despite indexedCount > 0 we assume
 * the `kind` metadata index is missing (index created by an older setup) and run one unfiltered
 * query, reporting `vector_kind_unfiltered`.
 *
 * Scores are approximate and lower than the real cosine, which is enough for an order. `exact` asks for
 * the real ones, for a caller that compares them with a number
 * (https://developers.cloudflare.com/vectorize/best-practices/query-vectors/#control-over-scoring-precision-and-query-accuracy).
 */
export async function queryVectorsByKind(
  env: Env,
  projectId: string,
  kind: VectorKind,
  queryText: string,
  topK: number,
  indexedCount: number,
  exact = false
): Promise<VectorQueryOutcome> {
  if (!env.AI || !env.MEMORY_INDEX) {
    return { matches: [], search_mode: "lexical_fallback", search_reason: say(
      "vector_bindings_missing: AI veya MEMORY_INDEX bağlı değil",
      "vector_bindings_missing: AI or MEMORY_INDEX is not bound"
    ) };
  }
  if (indexedCount <= 0) {
    return { matches: [], search_mode: "lexical_fallback", search_reason: say(
      "no_indexed_vectors: bu türde henüz gömülmüş kayıt yok (kuyrukta olabilir)",
      "no_indexed_vectors: nothing of this kind has been embedded yet (it may be in the queue)"
    ) };
  }
  const embedding = await generateEmbedding(env.AI, queryText);
  if (!embedding) {
    return { matches: [], search_mode: "lexical_fallback", search_reason: say(
      "embedding_failed: sorgu için Workers AI vektör üretemedi",
      "embedding_failed: Workers AI could not make a vector for the query"
    ) };
  }
  // returnMetadata "all" (topK <= 50) so callers get memoryId / nodeId back without scanning the
  // whole table to map vector ids to rows (long code-map ids are hashed and cannot be reversed).
  const k = Math.min(Math.max(Math.trunc(topK), 1), VECTORIZE_TOPK_MAX_ALL_METADATA);
  let filtered: VectorizeMatches;
  try {
    filtered = await env.MEMORY_INDEX.query(embedding, {
      topK: k,
      filter: { projectId, status: "active", kind },
      returnMetadata: "all",
      returnValues: exact
    });
  } catch (err) {
    console.warn(JSON.stringify({ level: "warn", msg: "Vectorize query failed", kind, error: errText(err) }));
    return { matches: [], search_mode: "lexical_fallback", search_reason: `vectorize_query_failed: ${errText(err)}` };
  }
  const filteredMatches = (filtered.matches ?? []).map((m) => ({
    id: m.id,
    score: m.score,
    metadata: m.metadata as Record<string, unknown> | undefined
  }));
  if (filteredMatches.length > 0) {
    return { matches: filteredMatches, search_mode: "hybrid" };
  }
  // Kind filter returned nothing although SQLite says vectors exist: most likely the index has no
  // `kind` metadata index yet (or the re-tag upserts are still queued). Try once without it.
  try {
    const unfiltered = await env.MEMORY_INDEX.query(embedding, {
      topK: VECTORIZE_TOPK_MAX_ALL_METADATA,
      filter: { projectId, status: "active" },
      returnMetadata: "all",
      returnValues: exact
    });
    return {
      matches: (unfiltered.matches ?? []).map((m) => ({
        id: m.id,
        score: m.score,
        metadata: m.metadata as Record<string, unknown> | undefined
      })),
      search_mode: "vector_kind_unfiltered",
      search_reason:
        say(
          "kind_filter_empty: 'kind' süzgeci sonuç vermedi; Vectorize'da 'kind' metadata dizini eksik olabilir (wrangler vectorize create-metadata-index ... --property-name=kind --type=string, ardından POST /api/:projectId/memory/reindex-vectors).",
          "kind_filter_empty: the 'kind' filter returned nothing; Vectorize may lack the 'kind' metadata index (wrangler vectorize create-metadata-index ... --property-name=kind --type=string, then POST /api/:projectId/memory/reindex-vectors)."
        )
    };
  } catch (err) {
    return { matches: [], search_mode: "lexical_fallback", search_reason: `vectorize_query_failed: ${errText(err)}` };
  }
}

/** Backward-compatible helper: memory vector matches only (kind-filtered). */
export async function searchVectorMatches(
  env: Env,
  projectId: string,
  query: string,
  limit: number
): Promise<Array<{ memoryId: string; score: number }>> {
  const outcome = await queryVectorsByKind(env, projectId, "memory", query, Math.max(limit * 3, 10), 1);
  const out: Array<{ memoryId: string; score: number }> = [];
  for (const m of outcome.matches) {
    if (m.metadata?.kind === "code_map" || m.id.startsWith("cm:")) continue;
    const metaId =
      typeof m.metadata?.memoryId === "string"
        ? m.metadata.memoryId
        : m.id.includes(":")
          ? m.id.split(":").slice(1).join(":")
          : m.id;
    out.push({ memoryId: metaId, score: m.score });
  }
  return out;
}

export async function upsertCodeMapVector(
  env: Env,
  projectId: string,
  node: CodeNodeRecord
): Promise<boolean> {
  if (!env.AI || !env.MEMORY_INDEX) return false;
  const embedding = await generateEmbedding(env.AI, codeMapEmbeddingText(node));
  if (!embedding) return false;
  const res = await upsertVectorsBatched(env.MEMORY_INDEX, [
    {
      id: makeCodeMapVectorId(projectId, node.node_id),
      values: embedding,
      metadata: codeMapVectorMetadata(projectId, node)
    }
  ]);
  return res.ok[0] === true;
}

export async function removeCodeMapVectors(
  env: Env,
  projectId: string,
  nodeIds: string[]
): Promise<boolean> {
  const res = await deleteVectorIds(
    env.MEMORY_INDEX,
    nodeIds.map((nid) => makeCodeMapVectorId(projectId, nid))
  );
  return res.ok;
}

/** Query tokens of 2+ characters, folded the same way as the haystack (#42, shared helper). */
function queryTokens(query: string): string[] {
  return tokenizeForSearch(query).filter((t) => t.length >= 2);
}

/**
 * Fast lexical fallback & zero-latency consistency merger for newly written items
 * before Vectorize's async mutation queue settles (or in offline local tests).
 */
export function rankMemoriesLexically(
  items: MemoryItem[],
  query: string,
  limit: number
): Array<MemoryItem & { score: number }> {
  const normalizedQuery = foldForSearch(query).trim();
  if (!normalizedQuery) {
    return items.slice(0, limit).map((item) => ({ ...item, score: 1 }));
  }
  const tokens = queryTokens(query);

  const scored = items
    .map((item) => {
      const hay = foldForSearch(`${item.category} ${item.scope} ${item.content}`);
      let hits = 0;
      if (hay.includes(normalizedQuery)) {
        hits += 3;
      }
      for (const tok of tokens) {
        if (hay.includes(tok)) {
          hits += 1;
        }
      }
      const score = tokens.length > 0 ? hits / (tokens.length + 3) : hits > 0 ? 1 : 0;
      return { ...item, score };
    })
    .filter((item) => item.score > 0);

  scored.sort((a, b) => b.score - a.score || b.created_at - a.created_at);
  return scored.slice(0, limit);
}

export function rankCodeNodesLexically(
  nodes: CodeNodeRecord[],
  query: string,
  limit: number
): Array<{ node: CodeNodeRecord; score: number }> {
  const normalizedQuery = foldForSearch(query).trim();
  if (!normalizedQuery) {
    return nodes.slice(0, limit).map((node) => ({ node, score: 1 }));
  }
  const tokens = queryTokens(query);

  const scored = nodes
    .map((node) => {
      const hay = foldForSearch(
        `${node.node_type} ${node.path_or_name} ${node.summary ?? ""} ${node.exports_json ?? ""}`
      );
      let hits = 0;
      if (hay.includes(normalizedQuery)) hits += 3;
      for (const tok of tokens) {
        if (hay.includes(tok)) hits += 1;
      }
      const score = tokens.length > 0 ? hits / (tokens.length + 3) : hits > 0 ? 1 : 0;
      return { node, score };
    })
    .filter((x) => x.score > 0);

  scored.sort((a, b) => b.score - a.score || b.node.updated_at - a.node.updated_at);
  return scored.slice(0, limit);
}
