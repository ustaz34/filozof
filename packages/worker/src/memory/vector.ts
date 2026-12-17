import type { CodeNodeRecord, MemoryItem } from "@agent-brain/shared";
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
  if (raw.length <= 64) return raw;
  // Deterministic compact hash suffix for long paths
  let h = 2166136261;
  for (let i = 0; i < safeNode.length; i++) {
    h ^= safeNode.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const suffix = (h >>> 0).toString(16).padStart(8, "0");
  return `cm:${projectId.slice(0, 18)}:${safeNode.slice(-30)}:${suffix}`.slice(0, 64);
}

export async function generateEmbedding(
  ai: Ai | undefined,
  text: string
): Promise<number[] | null> {
  if (!ai) {
    return null;
  }
  try {
    const result = (await ai.run(EMBEDDING_MODEL as Parameters<Ai["run"]>[0], {
      text: [text]
    })) as { data?: number[][] };
    const vec = result?.data?.[0];
    return Array.isArray(vec) && vec.length > 0 ? vec : null;
  } catch (err) {
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "Workers AI embedding generation skipped/fallback",
        error: err instanceof Error ? err.message : String(err)
      })
    );
    return null;
  }
}

export async function upsertMemoryVector(
  env: Env,
  projectId: string,
  item: MemoryItem
): Promise<boolean> {
  if (!env.AI || !env.MEMORY_INDEX) {
    return false;
  }
  const embedding = await generateEmbedding(
    env.AI,
    `[${item.category}] (${item.scope}) ${item.content}`
  );
  if (!embedding) {
    return false;
  }
  try {
    await env.MEMORY_INDEX.upsert([
      {
        id: makeVectorId(projectId, item.id),
        values: embedding,
        metadata: {
          projectId,
          kind: "memory",
          memoryId: item.id,
          category: item.category,
          scope: item.scope,
          status: item.status
        }
      }
    ]);
    return true;
  } catch (err) {
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "Vectorize upsert failed, relying on DO SQLite storage",
        error: err instanceof Error ? err.message : String(err)
      })
    );
    return false;
  }
}

export async function removeSupersededVector(
  env: Env,
  projectId: string,
  memoryId: string
): Promise<void> {
  if (!env.MEMORY_INDEX) {
    return;
  }
  try {
    await env.MEMORY_INDEX.deleteByIds([makeVectorId(projectId, memoryId)]);
  } catch {
    // Non-fatal; SQLite status='active' check enforces strong consistency regardless
  }
}

export async function searchVectorMatches(
  env: Env,
  projectId: string,
  query: string,
  limit: number
): Promise<Array<{ memoryId: string; score: number }>> {
  if (!env.AI || !env.MEMORY_INDEX) {
    return [];
  }
  const embedding = await generateEmbedding(env.AI, query);
  if (!embedding) {
    return [];
  }
  try {
    const matches = await env.MEMORY_INDEX.query(embedding, {
      topK: Math.min(Math.max(limit * 3, 10), 30),
      filter: { projectId, status: "active" },
      returnMetadata: "all"
    });
    const out: Array<{ memoryId: string; score: number }> = [];
    for (const m of matches.matches ?? []) {
      // Backward compatible: older memory records had no `kind` field; exclude only `code_map`
      if (m.metadata?.kind === "code_map") continue;
      const metaId =
        typeof m.metadata?.memoryId === "string"
          ? m.metadata.memoryId
          : m.id.includes(":")
            ? m.id.split(":").slice(1).join(":")
            : m.id;
      out.push({ memoryId: metaId, score: m.score });
    }
    return out;
  } catch (err) {
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "Vectorize query fallback to DO SQLite lexical scorer",
        error: err instanceof Error ? err.message : String(err)
      })
    );
    return [];
  }
}

export async function upsertCodeMapVector(
  env: Env,
  projectId: string,
  node: CodeNodeRecord
): Promise<boolean> {
  if (!env.AI || !env.MEMORY_INDEX) {
    return false;
  }
  const exportsText = node.exports_json ? node.exports_json.slice(0, 400) : "";
  const summaryCard = `[${node.node_type}] ${node.path_or_name} | ${node.summary ?? ""} | exports: ${exportsText}`;
  const embedding = await generateEmbedding(env.AI, summaryCard);
  if (!embedding) {
    return false;
  }
  try {
    await env.MEMORY_INDEX.upsert([
      {
        id: makeCodeMapVectorId(projectId, node.node_id),
        values: embedding,
        metadata: {
          projectId,
          kind: "code_map",
          nodeId: node.node_id,
          nodeType: node.node_type,
          pathOrName: node.path_or_name,
          status: "active"
        }
      }
    ]);
    return true;
  } catch (err) {
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "Code map Vectorize upsert failed, relying on DO SQLite",
        error: err instanceof Error ? err.message : String(err)
      })
    );
    return false;
  }
}

export async function removeCodeMapVectors(
  env: Env,
  projectId: string,
  nodeIds: string[]
): Promise<void> {
  if (!env.MEMORY_INDEX || nodeIds.length === 0) {
    return;
  }
  try {
    await env.MEMORY_INDEX.deleteByIds(
      nodeIds.map((nid) => makeCodeMapVectorId(projectId, nid))
    );
  } catch {
    // Non-fatal
  }
}

export async function searchCodeMapVectors(
  env: Env,
  projectId: string,
  query: string,
  limit: number
): Promise<Array<{ nodeId: string; score: number }>> {
  if (!env.AI || !env.MEMORY_INDEX) {
    return [];
  }
  const embedding = await generateEmbedding(env.AI, query);
  if (!embedding) {
    return [];
  }
  try {
    const matches = await env.MEMORY_INDEX.query(embedding, {
      topK: Math.min(Math.max(limit * 2, 10), 25),
      filter: { projectId, status: "active" },
      returnMetadata: "all"
    });
    const out: Array<{ nodeId: string; score: number }> = [];
    for (const m of matches.matches ?? []) {
      if (m.metadata?.kind !== "code_map") continue;
      if (typeof m.metadata?.nodeId === "string") {
        out.push({ nodeId: m.metadata.nodeId, score: m.score });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Turkish-aware folding for lexical matching (#42). Local copy until the shared
 * `foldForSearch` lands in @agent-brain/shared; keep the same name and semantics so the
 * merge can switch imports without behaviour change.
 * - NFKC first (compatibility forms such as full-width letters),
 * - toLocaleLowerCase("tr") so `İ` -> `i` and `I` -> `ı` (plain toLowerCase turns `İ` into `i̇`),
 * - strip combining marks (ç ğ ö ş ü â î û -> c g o s u a i u, `i̇` -> `i`),
 * - fold dotless `ı` to `i` so "ISSUE", "issue", "ıssue" and "İşlem"/"islem" all meet.
 */
export function foldForSearch(text: string): string {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase("tr")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\u0131/g, "i")
    .normalize("NFC");
}

const LEXICAL_TOKEN_SPLIT = /[\s,.;:!?()[\]{}"'`/\\+-]+/;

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
  const tokens = normalizedQuery.split(LEXICAL_TOKEN_SPLIT).filter((t) => t.length >= 2);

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
  const tokens = normalizedQuery.split(LEXICAL_TOKEN_SPLIT).filter((t) => t.length >= 2);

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
