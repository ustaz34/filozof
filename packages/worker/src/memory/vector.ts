import type { MemoryItem } from "@agent-brain/shared";
import type { Env } from "../env.js";

export const EMBEDDING_MODEL = "@cf/baai/bge-m3" as const;

export function makeVectorId(projectId: string, memoryId: string): string {
  // Vectorize IDs max 64 bytes
  const raw = `${projectId}:${memoryId}`;
  return raw.length <= 64 ? raw : `${projectId.slice(0, 24)}:${memoryId.slice(0, 38)}`;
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

/**
 * Fast lexical fallback & zero-latency consistency merger for newly written items
 * before Vectorize's async mutation queue settles (or in offline local tests).
 */
export function rankMemoriesLexically(
  items: MemoryItem[],
  query: string,
  limit: number
): Array<MemoryItem & { score: number }> {
  const normalizedQuery = query.toLowerCase().trim();
  if (!normalizedQuery) {
    return items.slice(0, limit).map((item) => ({ ...item, score: 1 }));
  }
  const tokens = normalizedQuery
    .split(/[\s,.;:!?()[\]{}"'`/\\+-]+/)
    .filter((t) => t.length >= 2);

  const scored = items
    .map((item) => {
      const hay = `${item.category} ${item.scope} ${item.content}`.toLowerCase();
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
