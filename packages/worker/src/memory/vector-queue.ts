import { type CodeNodeRecord, type FlowConfig, type MemoryItem, flowMatchesFile, say } from "@agent-brain/shared";
import type { Env } from "../env.js";
import {
  codeMapEmbeddingText,
  codeMapVectorMetadata,
  deleteVectorIds,
  generateEmbeddings,
  makeCodeMapVectorId,
  makeVectorId,
  memoryEmbeddingText,
  memoryVectorMetadata,
  upsertVectorsBatched
} from "./vector.js";

/**
 * Vector bookkeeping states stored in memory_items.vector_indexed / code_nodes.vector_indexed.
 * Embedding happens in bounded batches (inline for small writes, otherwise in the DO alarm),
 * so a failed Workers AI / Vectorize call is retried with backoff instead of being forgotten
 * (#16), and a big initial index never runs hundreds of AI calls inside one request (#17).
 */
export const VEC_PENDING = 0;
export const VEC_INDEXED = 1;
export const VEC_SKIPPED = 2;
export const VEC_NOT_APPLICABLE = 3;

/**
 * Items embedded per queue run. 128 items = 4 Workers AI calls (EMBED_BATCH_SIZE 32) + 1
 * Vectorize upsert + at most 1 delete, i.e. ~6 subrequests per run, far below the Free plan's
 * 1,000 subrequests to Cloudflare services per invocation
 * (https://developers.cloudflare.com/workers/platform/limits/#subrequests). CPU time spent
 * waiting on those calls does not count toward the CPU limit
 * (https://developers.cloudflare.com/durable-objects/platform/limits/ FAQ: "CPU time is active
 * processing time: not time spent waiting on network requests"). Alarm wall time limit is 15 min.
 */
export const VECTOR_MAX_ITEMS_PER_RUN = 128;
/** Writes with at most this many changed items are embedded inline; larger ones go to the alarm. */
export const VECTOR_INLINE_MAX_ITEMS = 32;
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;
const SQL_IN_CHUNK = 90; // DO SQLite allows at most 100 bound parameters per statement

export function vectorBackoffMs(attempts: number): number {
  const exp = Math.min(Math.max(attempts, 1) - 1, 20);
  return Math.min(30_000 * 2 ** exp, MAX_BACKOFF_MS);
}

/**
 * Code-map vector policy (#17). Configured with Worker vars:
 * - VECTOR_CODE_MAP_MODE: "budget" (default) | "all" | "flows" | "off"
 * - VECTOR_CODE_MAP_BUDGET: max file vectors per project in "budget" mode (default 3500).
 * Why a default budget: the Workers Free plan stores 5,000,000 vector dimensions per account
 * (https://developers.cloudflare.com/workers/platform/pricing/#vectorize); bge-m3 vectors have
 * 1024 dimensions, so the whole account holds 4,882 vectors. A ~15k-file repo cannot fit; 3,500
 * file vectors leaves room for ~1,300 memory vectors. Files that don't fit stay searchable
 * lexically (search_code_map merges lexical results) and are reported as skipped.
 * On Workers Paid (10M dimensions included, then billed) set VECTOR_CODE_MAP_MODE=all.
 * Budget mode fills the budget by `codeMapVectorTier` (flow source files, other source files,
 * migrations/docs/archives, tests), most recently changed first within a tier.
 */
export interface CodeMapVectorPolicy {
  mode: "budget" | "all" | "flows" | "off";
  budget: number;
}

export const DEFAULT_CODE_MAP_VECTOR_BUDGET = 3500;

export function readCodeMapVectorPolicy(env: Env): CodeMapVectorPolicy {
  const rawMode = typeof env.VECTOR_CODE_MAP_MODE === "string" ? env.VECTOR_CODE_MAP_MODE.trim() : "";
  const mode = (["budget", "all", "flows", "off"] as const).find((m) => m === rawMode) ?? "budget";
  const rawBudget =
    typeof env.VECTOR_CODE_MAP_BUDGET === "string" ? Number.parseInt(env.VECTOR_CODE_MAP_BUDGET, 10) : NaN;
  const budget = Number.isFinite(rawBudget) && rawBudget >= 0 ? rawBudget : DEFAULT_CODE_MAP_VECTOR_BUDGET;
  return { mode, budget };
}

/**
 * Daily code-map embedding budget (free-quota guard). Workers AI includes 10,000 neurons per day
 * on every plan (https://developers.cloudflare.com/workers-ai/platform/pricing/); a full re-embed of
 * a ~17k-file repo measured ~21,500 neurons in one day (2026-12-18), i.e. ~1.2 neurons per file text.
 * The default 6,000 file embeddings/day keeps code-map work, plus memory writes, inside the free
 * allocation: a large re-index is spread over several days instead of being billed.
 * VECTOR_DAILY_CODE_EMBED_LIMIT overrides it; "0" pauses code-map embedding, "off" removes the cap.
 * Memory items are never held back by this budget (few, and they are what agents search first).
 */
export const DEFAULT_DAILY_CODE_EMBED_LIMIT = 6000;
const CODE_EMBED_META_KEY = "code_embed_budget";
const CODE_EMBED_PAUSE_KEY = "code_embed_pause_until";

export function readDailyCodeEmbedLimit(env: Env): number {
  const raw = typeof env.VECTOR_DAILY_CODE_EMBED_LIMIT === "string" ? env.VECTOR_DAILY_CODE_EMBED_LIMIT.trim() : "";
  if (raw === "off") return Number.POSITIVE_INFINITY;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DAILY_CODE_EMBED_LIMIT;
}

export function utcDayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function nextUtcMidnight(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/** Code-map embeddings already spent today (UTC day). */
export function codeEmbedsUsedToday(sql: SqlStorage, now: number): number {
  const row = sql
    .exec<{ value: string }>("SELECT value FROM project_meta WHERE key = ?", CODE_EMBED_META_KEY)
    .toArray()[0];
  if (!row) return 0;
  try {
    const v = JSON.parse(row.value) as { day?: string; count?: number };
    return v.day === utcDayKey(now) && typeof v.count === "number" ? v.count : 0;
  } catch {
    return 0;
  }
}

function writeMeta(sql: SqlStorage, key: string, value: string, now: number): void {
  sql.exec(
    `INSERT INTO project_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    value,
    now
  );
}

function recordCodeEmbeds(sql: SqlStorage, now: number, n: number): void {
  const count = codeEmbedsUsedToday(sql, now) + n;
  writeMeta(sql, CODE_EMBED_META_KEY, JSON.stringify({ day: utcDayKey(now), count }), now);
}

export interface VectorQueueResult {
  bindings_missing: boolean;
  /** True when pending file nodes were held back until the next UTC day by the daily budget. */
  code_budget_exhausted?: boolean;
  indexed_memory_ids: string[];
  indexed_node_ids: string[];
  failed: number;
  deleted: number;
  skipped_by_policy: number;
  ai_calls: number;
  upsert_calls: number;
  errors: string[];
}

type MemRow = MemoryItem & { vector_attempts: number };
type NodeRow = CodeNodeRecord & { vector_attempts: number };

function chunked<T>(items: T[], size = SQL_IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function placeholders(n: number): string {
  return new Array(n).fill("?").join(", ");
}

export function enqueueVectorDeletions(sql: SqlStorage, vectorIds: string[], now: number): void {
  for (const id of vectorIds) {
    sql.exec(
      `INSERT INTO vector_deletions (vector_id, attempts, next_retry_at, last_error, created_at)
       VALUES (?, 0, 0, NULL, ?)
       ON CONFLICT(vector_id) DO UPDATE SET next_retry_at = 0`,
      id,
      now
    );
  }
}

/** Flow rules as the worker needs them: include patterns plus exclusions (`!` entries / `exclude`). */
export type FlowRules = Pick<FlowConfig, "paths" | "exclude">;

/**
 * A file is in a flow by the same include/exclude rules the CLI indexer uses (`flowMatchesFile`).
 * Matching each glob on its own would treat an `!pattern` entry as "every file except pattern"
 * and ignore `exclude`.
 */
function matchesAnyFlow(path: string, flows: ReadonlyArray<FlowRules>): boolean {
  return flows.some((f) => flowMatchesFile(f, path));
}

const TEST_DIR_RE = /(^|\/)(__tests__|__test-shims__|__mocks__|tests?|e2e|fixtures?)\//;
const TEST_FILE_RE = /[.-](test|spec|e2e|pglite-test)\.[cm]?[jt]sx?$/;
const LOW_VALUE_DIR_RE = /(^|\/)(migrations|docs?|examples?|_?arsiv|_?archive|\.superpowers|\.scratch[^/]*)\//;

/** Test files: `__tests__/`, `tests/`, `e2e/`, fixtures, `*.test.*`, `*.spec.*`. */
export function isTestPath(path: string): boolean {
  return TEST_DIR_RE.test(path) || TEST_FILE_RE.test(path);
}

/** Files rarely searched by meaning: database migrations, docs, examples, archives, scratch dirs. */
export function isLowValuePath(path: string): boolean {
  return LOW_VALUE_DIR_RE.test(path);
}

/**
 * Budget-mode priority (lower first): 0 source file in a configured flow, 1 other source file,
 * 2 migration/doc/archive file, 3 test file. A flow often covers most of a repo (tests and
 * migrations included), so flow membership alone would not pick the files worth a vector.
 */
export function codeMapVectorTier(path: string, flows: ReadonlyArray<FlowRules>): number {
  if (isTestPath(path)) return 3;
  if (isLowValuePath(path)) return 2;
  return matchesAnyFlow(path, flows) ? 0 : 1;
}

function byVectorPriority(flows: ReadonlyArray<FlowRules>) {
  const tiers = new Map<string, number>();
  const tier = (p: string) => {
    let t = tiers.get(p);
    if (t === undefined) {
      t = codeMapVectorTier(p, flows);
      tiers.set(p, t);
    }
    return t;
  };
  return (a: { path_or_name: string; updated_at: number }, b: { path_or_name: string; updated_at: number }) =>
    tier(a.path_or_name) - tier(b.path_or_name) || b.updated_at - a.updated_at;
}

/** Moves file nodes between pending (0) and skipped (2) according to the policy. */
export function applyCodeMapVectorPolicy(
  sql: SqlStorage,
  policy: CodeMapVectorPolicy,
  flows: ReadonlyArray<FlowRules>
): number {
  const { indexed, pending, skipped } = codeMapVectorCoverage(sql);

  if (policy.mode === "all") {
    if (skipped > 0) {
      sql.exec("UPDATE code_nodes SET vector_indexed = 0 WHERE node_type = 'file' AND vector_indexed = 2");
    }
    return 0;
  }
  if (policy.mode === "off") {
    if (pending > 0) {
      sql.exec("UPDATE code_nodes SET vector_indexed = 2 WHERE node_type = 'file' AND vector_indexed = 0");
    }
    return pending;
  }

  if (policy.mode === "flows") {
    if (pending === 0 && skipped === 0) return 0;
    const rows = sql
      .exec<{ node_id: string; path_or_name: string; vector_indexed: number }>(
        "SELECT node_id, path_or_name, vector_indexed FROM code_nodes WHERE node_type = 'file' AND vector_indexed IN (0, 2)"
      )
      .toArray();
    const toSkip: string[] = [];
    const toPending: string[] = [];
    for (const r of rows) {
      const inFlow = matchesAnyFlow(r.path_or_name, flows);
      if (r.vector_indexed === VEC_PENDING && !inFlow) toSkip.push(r.node_id);
      if (r.vector_indexed === VEC_SKIPPED && inFlow) toPending.push(r.node_id);
    }
    setNodeVectorState(sql, toSkip, VEC_SKIPPED);
    setNodeVectorState(sql, toPending, VEC_PENDING);
    return toSkip.length;
  }

  // budget
  const allowed = Math.max(policy.budget - indexed, 0);
  if (pending > allowed) {
    const rows = sql
      .exec<{ node_id: string; path_or_name: string; updated_at: number }>(
        "SELECT node_id, path_or_name, updated_at FROM code_nodes WHERE node_type = 'file' AND vector_indexed = 0"
      )
      .toArray();
    rows.sort(byVectorPriority(flows));
    const toSkip = rows.slice(allowed).map((r) => r.node_id);
    setNodeVectorState(sql, toSkip, VEC_SKIPPED);
    return toSkip.length;
  }
  if (pending < allowed && skipped > 0) {
    const rows = sql
      .exec<{ node_id: string; path_or_name: string; updated_at: number }>(
        "SELECT node_id, path_or_name, updated_at FROM code_nodes WHERE node_type = 'file' AND vector_indexed = 2"
      )
      .toArray();
    rows.sort(byVectorPriority(flows));
    setNodeVectorState(
      sql,
      rows.slice(0, allowed - pending).map((r) => r.node_id),
      VEC_PENDING
    );
  }
  return 0;
}

function setNodeVectorState(sql: SqlStorage, nodeIds: string[], state: number): void {
  for (const part of chunked(nodeIds)) {
    sql.exec(
      `UPDATE code_nodes SET vector_indexed = ?, vector_attempts = 0, vector_next_retry_at = 0
       WHERE node_id IN (${placeholders(part.length)})`,
      state,
      ...part
    );
  }
}

/**
 * One bounded pass: pending deletions, superseded-memory vector removal, then embedding of
 * pending memory items and file nodes (oldest/most relevant first), all batched.
 * `memoryIds` / `nodeIds` restrict the embedding pass to specific rows (inline path).
 */
export async function processVectorQueue(args: {
  sql: SqlStorage;
  env: Env;
  projectId: string;
  now: number;
  maxItems: number;
  flows: ReadonlyArray<FlowRules>;
  memoryIds?: string[];
  nodeIds?: string[];
}): Promise<VectorQueueResult> {
  const { sql, env, projectId, now } = args;
  const result: VectorQueueResult = {
    bindings_missing: false,
    indexed_memory_ids: [],
    indexed_node_ids: [],
    failed: 0,
    deleted: 0,
    skipped_by_policy: 0,
    ai_calls: 0,
    upsert_calls: 0,
    errors: []
  };
  if (!env.AI || !env.MEMORY_INDEX) {
    result.bindings_missing = true;
    return result;
  }

  // 1. Deletions: queued ids + vectors of superseded memories (legacy rows included).
  const queued = sql
    .exec<{ vector_id: string; attempts: number }>(
      "SELECT vector_id, attempts FROM vector_deletions WHERE next_retry_at <= ? ORDER BY created_at LIMIT 1000",
      now
    )
    .toArray();
  const superseded = sql
    .exec<{ id: string }>(
      "SELECT id FROM memory_items INDEXED BY idx_memory_vector_superseded WHERE status != 'active' AND vector_indexed IN (0, 1) LIMIT ?",
      Math.max(1000 - queued.length, 0)
    )
    .toArray();
  if (superseded.length > 0) {
    // The deletion queue owns retries from here on.
    enqueueVectorDeletions(
      sql,
      superseded.map((r) => makeVectorId(projectId, r.id)),
      now
    );
    for (const part of chunked(superseded.map((r) => r.id))) {
      sql.exec(
        `UPDATE memory_items SET vector_indexed = 3 WHERE id IN (${placeholders(part.length)})`,
        ...part
      );
    }
  }
  const deleteIds = [
    ...queued.map((q) => q.vector_id),
    ...superseded.map((r) => makeVectorId(projectId, r.id))
  ];
  if (deleteIds.length > 0) {
    const del = await deleteVectorIds(env.MEMORY_INDEX, deleteIds);
    if (del.ok) {
      for (const part of chunked(deleteIds)) {
        sql.exec(`DELETE FROM vector_deletions WHERE vector_id IN (${placeholders(part.length)})`, ...part);
      }
      result.deleted = deleteIds.length;
    } else {
      result.errors.push(del.error ?? say("Vectorize silme hatası", "Vectorize deletion error"));
      const attemptsById = new Map(queued.map((q) => [q.vector_id, q.attempts]));
      for (const id of deleteIds) {
        const attempts = (attemptsById.get(id) ?? 0) + 1;
        sql.exec(
          "UPDATE vector_deletions SET attempts = ?, next_retry_at = ?, last_error = ? WHERE vector_id = ?",
          attempts,
          now + vectorBackoffMs(attempts),
          del.error ?? null,
          id
        );
      }
    }
  }

  // A raised limit or a new UTC day lifts an earlier pause on the next queue touch (any sync or
  // memory write), so held-back files resume without waiting for another midnight.
  if (readDailyCodeEmbedLimit(env) - codeEmbedsUsedToday(sql, now) > 0) {
    sql.exec("DELETE FROM project_meta WHERE key = ?", CODE_EMBED_PAUSE_KEY);
  }

  if (args.maxItems <= 0) return result;

  // 2. Pending memory items.
  let memRows: MemRow[];
  if (args.memoryIds) {
    memRows = [];
    for (const part of chunked(args.memoryIds)) {
      memRows.push(
        ...sql
          .exec<MemRow>(
            `SELECT * FROM memory_items WHERE id IN (${placeholders(part.length)}) AND status = 'active' AND vector_indexed = 0`,
            ...part
          )
          .toArray()
      );
    }
  } else if (args.nodeIds) {
    memRows = [];
  } else {
    memRows = sql
      .exec<MemRow>(
        `SELECT * FROM memory_items
         WHERE status = 'active' AND vector_indexed = 0 AND vector_next_retry_at <= ?
         ORDER BY created_at ASC LIMIT ?`,
        now,
        args.maxItems
      )
      .toArray();
  }
  memRows = memRows.slice(0, args.maxItems);

  // 3. Pending file nodes (after applying the code-map policy).
  let nodeRows: NodeRow[] = [];
  const codeLimit = readDailyCodeEmbedLimit(env);
  const codeLeft = Math.max(codeLimit - codeEmbedsUsedToday(sql, now), 0);
  const remaining = Math.min(args.maxItems - memRows.length, codeLeft);
  if (codeLeft === 0 && !args.memoryIds) {
    // Budget spent: file nodes wait for the next UTC day (nextVectorDueAt honours the pause).
    writeMeta(sql, CODE_EMBED_PAUSE_KEY, String(nextUtcMidnight(now)), now);
    result.code_budget_exhausted = true;
  }
  if (remaining > 0 && !args.memoryIds) {
    result.skipped_by_policy = applyCodeMapVectorPolicy(sql, readCodeMapVectorPolicy(env), args.flows);
    if (args.nodeIds) {
      for (const part of chunked(args.nodeIds)) {
        nodeRows.push(
          ...sql
            .exec<NodeRow>(
              `SELECT * FROM code_nodes WHERE node_id IN (${placeholders(part.length)}) AND node_type = 'file' AND vector_indexed = 0`,
              ...part
            )
            .toArray()
        );
      }
      nodeRows = nodeRows.slice(0, remaining);
    } else {
      nodeRows = sql
        .exec<NodeRow>(
          `SELECT * FROM code_nodes
           WHERE node_type = 'file' AND vector_indexed = 0 AND vector_next_retry_at <= ?
           ORDER BY updated_at DESC LIMIT ?`,
          now,
          remaining
        )
        .toArray();
    }
  }

  if (memRows.length === 0 && nodeRows.length === 0) return result;

  if (nodeRows.length > 0) recordCodeEmbeds(sql, now, nodeRows.length);

  // 4. Embed + upsert in batches.
  const texts = [...memRows.map(memoryEmbeddingText), ...nodeRows.map(codeMapEmbeddingText)];
  const emb = await generateEmbeddings(env.AI, texts);
  result.ai_calls = emb.calls;
  result.errors.push(...emb.errors);

  const vectors: VectorizeVector[] = [];
  const owners: Array<{ kind: "memory"; row: MemRow } | { kind: "node"; row: NodeRow }> = [];
  memRows.forEach((row, i) => {
    const v = emb.vectors[i];
    if (v) {
      vectors.push({ id: makeVectorId(projectId, row.id), values: v, metadata: memoryVectorMetadata(projectId, row) });
      owners.push({ kind: "memory", row });
    }
  });
  nodeRows.forEach((row, i) => {
    const v = emb.vectors[memRows.length + i];
    if (v) {
      vectors.push({
        id: makeCodeMapVectorId(projectId, row.node_id),
        values: v,
        metadata: codeMapVectorMetadata(projectId, row)
      });
      owners.push({ kind: "node", row });
    }
  });

  const up = vectors.length > 0 ? await upsertVectorsBatched(env.MEMORY_INDEX, vectors) : { ok: [], errors: [], calls: 0 };
  result.upsert_calls = up.calls;
  result.errors.push(...up.errors);
  const okMem = new Set<string>();
  const okNode = new Set<string>();
  owners.forEach((o, i) => {
    if (!up.ok[i]) return;
    if (o.kind === "memory") okMem.add(o.row.id);
    else okNode.add(o.row.node_id);
  });
  const lastError = result.errors.at(-1) ?? say("Vektörleme başarısız", "Embedding failed");

  // Conditional updates: if the row changed while we were waiting on AI/Vectorize, it was reset to
  // pending by that write and must stay pending (the vector we wrote is stale).
  for (const row of memRows) {
    if (okMem.has(row.id)) {
      sql.exec(
        `UPDATE memory_items SET vector_indexed = 1, vector_attempts = 0, vector_next_retry_at = 0, vector_error = NULL
         WHERE id = ? AND vector_indexed = 0 AND content = ? AND category = ? AND scope = ? AND status = 'active'`,
        row.id,
        row.content,
        row.category,
        row.scope
      );
      result.indexed_memory_ids.push(row.id);
    } else {
      const attempts = (row.vector_attempts ?? 0) + 1;
      sql.exec(
        `UPDATE memory_items SET vector_attempts = ?, vector_next_retry_at = ?, vector_error = ?
         WHERE id = ? AND vector_indexed = 0`,
        attempts,
        now + vectorBackoffMs(attempts),
        lastError,
        row.id
      );
      result.failed++;
    }
  }
  for (const row of nodeRows) {
    if (okNode.has(row.node_id)) {
      sql.exec(
        `UPDATE code_nodes SET vector_indexed = 1, vector_attempts = 0, vector_next_retry_at = 0, vector_error = NULL
         WHERE node_id = ? AND vector_indexed = 0 AND updated_at = ?`,
        row.node_id,
        row.updated_at
      );
      result.indexed_node_ids.push(row.node_id);
    } else {
      const attempts = (row.vector_attempts ?? 0) + 1;
      sql.exec(
        `UPDATE code_nodes SET vector_attempts = ?, vector_next_retry_at = ?, vector_error = ?
         WHERE node_id = ? AND vector_indexed = 0`,
        attempts,
        now + vectorBackoffMs(attempts),
        lastError,
        row.node_id
      );
      result.failed++;
    }
  }
  return result;
}

/** Earliest time the queue has due work, or null when nothing is pending. Asked every minute: reads a few rows, never the map. */
export function nextVectorDueAt(sql: SqlStorage): number | null {
  const row = sql
    .exec<{ due: number | null }>(
      `SELECT MIN(due) AS due FROM (
         SELECT MIN(vector_next_retry_at) AS due FROM memory_items WHERE status = 'active' AND vector_indexed = 0
         UNION ALL
         SELECT * FROM (SELECT 0 AS due FROM memory_items INDEXED BY idx_memory_vector_superseded WHERE status != 'active' AND vector_indexed IN (0, 1) LIMIT 1)
         UNION ALL
         SELECT MAX(
                  (SELECT vector_next_retry_at FROM code_nodes WHERE vector_indexed = 0 ORDER BY vector_next_retry_at LIMIT 1),
                  COALESCE((SELECT CAST(value AS INTEGER) FROM project_meta WHERE key = '${CODE_EMBED_PAUSE_KEY}'), 0)
                ) AS due
         UNION ALL
         SELECT MIN(next_retry_at) AS due FROM vector_deletions
       )`
    )
    .toArray()[0];
  return row?.due ?? null;
}

export interface VectorCoverage {
  indexed: number;
  pending: number;
  skipped: number;
}

export function memoryVectorCoverage(sql: SqlStorage): VectorCoverage {
  const r = sql
    .exec<{ indexed: number; pending: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN vector_indexed = 1 THEN 1 ELSE 0 END), 0) AS indexed,
         COALESCE(SUM(CASE WHEN vector_indexed = 0 THEN 1 ELSE 0 END), 0) AS pending
       FROM memory_items WHERE status = 'active'`
    )
    .one();
  return { indexed: r.indexed, pending: r.pending, skipped: 0 };
}

export function codeMapVectorCoverage(sql: SqlStorage): VectorCoverage {
  return sql.exec<{ indexed: number; pending: number; skipped: number }>("SELECT indexed, pending, skipped FROM code_counts").one();
}

/**
 * Files by vector state, kept by triggers: every search, status and sync asks, and counting reads the
 * whole map. Only file nodes are ever in these states (others are 3).
 */
export function createCodeCounts(sql: SqlStorage): void {
  sql.exec("CREATE TABLE IF NOT EXISTS code_counts (id INTEGER PRIMARY KEY CHECK (id = 1), indexed INTEGER NOT NULL, pending INTEGER NOT NULL, skipped INTEGER NOT NULL)");
  sql.exec(`INSERT OR REPLACE INTO code_counts
    SELECT 1, COALESCE(SUM(vector_indexed = 1), 0), COALESCE(SUM(vector_indexed = 0), 0), COALESCE(SUM(vector_indexed = 2), 0) FROM code_nodes`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS code_counts_ai AFTER INSERT ON code_nodes WHEN new.vector_indexed < 3 BEGIN
    UPDATE code_counts SET indexed = indexed + (new.vector_indexed = 1), pending = pending + (new.vector_indexed = 0), skipped = skipped + (new.vector_indexed = 2);
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS code_counts_ad AFTER DELETE ON code_nodes WHEN old.vector_indexed < 3 BEGIN
    UPDATE code_counts SET indexed = indexed - (old.vector_indexed = 1), pending = pending - (old.vector_indexed = 0), skipped = skipped - (old.vector_indexed = 2);
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS code_counts_au AFTER UPDATE OF vector_indexed ON code_nodes WHEN old.vector_indexed != new.vector_indexed BEGIN
    UPDATE code_counts SET
      indexed = indexed + (new.vector_indexed = 1) - (old.vector_indexed = 1),
      pending = pending + (new.vector_indexed = 0) - (old.vector_indexed = 0),
      skipped = skipped + (new.vector_indexed = 2) - (old.vector_indexed = 2);
  END`);
}
