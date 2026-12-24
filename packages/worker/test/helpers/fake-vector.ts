/**
 * In-memory stand-ins for the Workers AI (bge-m3) and Vectorize bindings, modelled on the
 * documented behaviour the worker relies on:
 * - query topK <= 100 with returnMetadata "none"/"indexed", <= 50 with "all" or returnValues
 *   (https://developers.cloudflare.com/vectorize/reference/client-api/#topk)
 * - upsert batch <= 1000 vectors from a Worker binding (https://developers.cloudflare.com/vectorize/platform/limits/)
 * - metadata filters only see properties that had a metadata index when the vector was upserted
 *   (https://developers.cloudflare.com/vectorize/reference/metadata-filtering/)
 * - returnMetadata "indexed" returns only indexed properties.
 * - scores are approximate, and lower than the real cosine, unless returnValues is asked for
 *   (https://developers.cloudflare.com/vectorize/best-practices/query-vectors/#control-over-scoring-precision-and-query-accuracy;
 *   measured on a live index with bge-m3: 0.09 to 0.13 lower)
 * Violations throw, like the real service, and are recorded in `violations`.
 */
import { runInDurableObject } from "cloudflare:test";

const DIMS = 16;

function fold(text: string): string {
  return text.normalize("NFKC").toLocaleLowerCase("tr").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\u0131/g, "i");
}

export function fakeEmbed(text: string): number[] {
  const v = new Array(DIMS).fill(0);
  for (const tok of fold(text).split(/[^a-z0-9_]+/).filter((t) => t.length >= 2)) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    v[(h >>> 0) % DIMS] += 1;
  }
  const norm = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1;
  return v.map((x) => x / norm);
}

export class FakeAi {
  calls: number[] = []; // batch size per call
  failRemaining = 0;
  failAll = false;
  async run(_model: string, input: { text: string | string[] }): Promise<{ shape: number[]; data: number[][] }> {
    const texts = Array.isArray(input.text) ? input.text : [input.text];
    this.calls.push(texts.length);
    if (this.failAll || this.failRemaining > 0) {
      if (this.failRemaining > 0) this.failRemaining--;
      throw new Error("3040: Capacity temporarily exceeded");
    }
    return { shape: [texts.length, DIMS], data: texts.map(fakeEmbed) };
  }
}

type Stored = {
  id: string;
  values: number[];
  metadata: Record<string, unknown>;
  indexedSnapshot: Set<string>;
};

export class FakeVectorize {
  indexedProps = new Set<string>(["projectId", "status", "kind"]);
  vectors = new Map<string, Stored>();
  queries: Array<{ topK: number; filter?: Record<string, unknown>; returnMetadata?: string }> = [];
  static readonly APPROXIMATE_LOSS = 0.11;
  upsertBatches: number[] = [];
  deleted: string[] = [];
  violations: string[] = [];
  failQuery = false;
  failUpsert = false;

  async upsert(vectors: Array<{ id: string; values: number[]; metadata?: Record<string, unknown> }>) {
    if (vectors.length > 1000) {
      this.violations.push(`upsert batch ${vectors.length} > 1000`);
      throw new Error("VECTOR_UPSERT_ERROR: batch too large");
    }
    if (this.failUpsert) throw new Error("VECTOR_UPSERT_ERROR: simulated outage");
    this.upsertBatches.push(vectors.length);
    for (const v of vectors) {
      this.vectors.set(v.id, {
        id: v.id,
        values: v.values,
        metadata: v.metadata ?? {},
        indexedSnapshot: new Set(this.indexedProps)
      });
    }
    return { mutationId: "m" };
  }

  async deleteByIds(ids: string[]) {
    for (const id of ids) {
      this.deleted.push(id);
      this.vectors.delete(id);
    }
    return { mutationId: "d" };
  }

  async query(
    vec: number[],
    opts: { topK?: number; filter?: Record<string, unknown>; returnMetadata?: string; returnValues?: boolean }
  ) {
    const topK = opts.topK ?? 5;
    this.queries.push({ topK, filter: opts.filter, returnMetadata: opts.returnMetadata });
    const heavy = opts.returnValues === true || opts.returnMetadata === "all";
    const max = heavy ? 50 : 100;
    if (topK > max) {
      this.violations.push(`topK ${topK} > ${max} (returnMetadata=${opts.returnMetadata})`);
      throw new Error(`VECTOR_QUERY_ERROR: topK out of range (max ${max})`);
    }
    if (this.failQuery) throw new Error("VECTOR_QUERY_ERROR: simulated outage");
    const matches = [...this.vectors.values()]
      .filter((s) => {
        for (const [k, want] of Object.entries(opts.filter ?? {})) {
          if (!s.indexedSnapshot.has(k)) return false;
          const expected = typeof want === "object" && want !== null && "$eq" in want ? (want as { $eq: unknown }).$eq : want;
          if (s.metadata[k] !== expected) return false;
        }
        return true;
      })
      .map((s) => ({
        id: s.id,
        score: s.values.reduce((a, x, i) => a + x * (vec[i] ?? 0), 0) - (opts.returnValues ? 0 : FakeVectorize.APPROXIMATE_LOSS),
        metadata:
          opts.returnMetadata === "all"
            ? s.metadata
            : opts.returnMetadata === "indexed"
              ? Object.fromEntries(Object.entries(s.metadata).filter(([k]) => s.indexedSnapshot.has(k)))
              : undefined
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
    return { count: matches.length, matches };
  }
}

export async function injectVectorBindings(
  stub: DurableObjectStub,
  ai: FakeAi,
  index: FakeVectorize,
  extra: Record<string, unknown> = {}
): Promise<void> {
  await runInDurableObject(stub, async (inst: unknown) => {
    const o = inst as { env: Record<string, unknown> };
    o.env = { ...o.env, AI: ai, MEMORY_INDEX: index, ...extra };
  });
}

export async function readRows<T>(stub: DurableObjectStub, query: string, ...params: unknown[]): Promise<T[]> {
  return runInDurableObject(stub, async (_inst: unknown, state: DurableObjectState) =>
    state.storage.sql.exec(query, ...params).toArray() as T[]
  );
}
