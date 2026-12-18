import { BrainSessions } from "./sessions.js";
import { pathInScope } from "./path-scope.js";
import { checkSensitiveMemoryText } from "../memory/sensitive.js";
import {
  type MemoryCategory,
  type MemoryItem,
  normalizeRepoPath
} from "@agent-brain/shared";

/** Options for markStaleMemoriesForFiles (#39). */
export interface StaleMarkOptions {
  /**
   * When the change happened (e.g. the landed commit's time, or when the landing started).
   * Memories created at or after this moment already describe the new state and stay fresh.
   */
  changed_at?: number;
  /** Session/task ids behind the change (the landing's session_id, task_id): their own memories stay fresh. */
  actor_ids?: Array<string | null | undefined>;
}
import {
  type SearchMode,
  makeVectorId,
  queryVectorsByKind
} from "../memory/vector.js";
import { RRF_K, SEARCH_CANDIDATE_POOL, reciprocalRankFusion, searchLexical, searchPhrase } from "../memory/lexical.js";
import {
  type VectorCoverage,
  type VectorQueueResult,
  memoryVectorCoverage,
  nextVectorDueAt,
  processVectorQueue
} from "../memory/vector-queue.js";

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export type MemorySaveResult =
  | { ok: true; item: MemoryItem; vector_indexed: boolean }
  | {
      ok: false;
      error: string;
      /** supersede_conflict: the target was already superseded; sensitive_content: secret detected (#31). */
      code: "supersede_conflict" | "supersede_target_missing" | "sensitive_content";
      /** Id of the memory that already superseded the requested one, if any. */
      conflict_with: string | null;
    };

export interface MemorySearchOutcome {
  items: Array<MemoryItem & { score: number }>;
  search_mode: SearchMode;
  search_reason?: string;
  vector_coverage: VectorCoverage;
}

export class BrainMemory extends BrainSessions {
  // ---------------------------------------------------------------------------
  // 4. Shared Long-Term Memory (SQLite + Workers AI + Vectorize with Supersession)
  // ---------------------------------------------------------------------------

  async memorySave(input: {
    projectId: string;
    category: MemoryCategory;
    scope?: string;
    content: string;
    supersedes_id?: string;
    created_by?: string;
    related_files?: string[];
  }): Promise<MemorySaveResult> {
    this.ensureProjectId(input.projectId);
    const sensitive = checkSensitiveMemoryText(input.content, input.scope, ...(input.related_files ?? []));
    if (sensitive) {
      return { ok: false, code: "sensitive_content", error: sensitive, conflict_with: null };
    }
    const now = Date.now();
    const id = `mem_${crypto.randomUUID().slice(0, 12)}`;
    const scope = input.scope?.trim() || "global";
    const relatedFilesJson =
      input.related_files && input.related_files.length > 0
        ? JSON.stringify(
            Array.from(new Set(input.related_files.map(normalizeRepoPath).filter(Boolean)))
          )
        : null;

    // Two agents superseding the same rule concurrently would leave two contradicting active
    // rules (#39): the second writer must read the current rule first.
    if (input.supersedes_id) {
      const target = this.ctx.storage.sql
        .exec<MemoryItem>("SELECT * FROM memory_items WHERE id = ?", input.supersedes_id)
        .toArray()[0];
      if (!target) {
        return {
          ok: false,
          code: "supersede_target_missing",
          error: `Değiştirilecek hafıza bulunamadı: '${input.supersedes_id}'.`,
          conflict_with: null
        };
      }
      if (target.status !== "active") {
        return {
          ok: false,
          code: "supersede_conflict",
          error: `Hafıza '${input.supersedes_id}' zaten ${target.superseded_by ? `'${target.superseded_by}' ile ` : ""}değiştirilmiş; önce güncel kuralı memory_search ile okuyup onu supersedes_id olarak verin.`,
          conflict_with: target.superseded_by
        };
      }
    }
    const createdByTask = input.created_by
      ? (this.ctx.storage.sql
          .exec<{ task_id: string | null }>("SELECT task_id FROM sessions WHERE session_id = ?", input.created_by)
          .toArray()[0]?.task_id ?? null)
      : null;

    // Synchronous, atomic SQLite writes (no await between related SQL mutations!)
    this.ctx.storage.sql.exec(
      `INSERT INTO memory_items (id, category, scope, content, status, superseded_by, created_by, created_by_task, related_files_json, staleness_status, stale_reason, created_at)
       VALUES (?, ?, ?, ?, 'active', NULL, ?, ?, ?, 'fresh', NULL, ?)`,
      id,
      input.category,
      scope,
      input.content,
      input.created_by ?? null,
      createdByTask,
      relatedFilesJson,
      now
    );

    if (input.supersedes_id) {
      this.ctx.storage.sql.exec(
        `UPDATE memory_items
         SET status = 'superseded', superseded_by = ?
         WHERE id = ? AND status = 'active'`,
        id,
        input.supersedes_id
      );
    }

    // Embed inline (1 AI call + 1 upsert, plus the superseded vector's delete). On failure the
    // row stays vector_indexed = 0 and the alarm retries it with backoff (#16).
    const q = await this.runVectorQueue({ memoryIds: [id], maxItems: 1 });
    const vectorIndexed = q.indexed_memory_ids.includes(id);
    await this.scheduleVectorWork();

    const item = this.ctx.storage.sql
      .exec<MemoryItem>("SELECT * FROM memory_items WHERE id = ?", id)
      .one();

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "memory_saved",
      timestamp: now
    });

    return { ok: true, item, vector_indexed: vectorIndexed };
  }

  /**
   * Memory search that reports how it was answered (#3): `search_mode` is "hybrid" when the
   * kind-filtered vector query worked, "vector_kind_unfiltered" when the `kind` metadata index
   * seems missing, "lexical_fallback" (with `search_reason`) when no vector results were possible.
   */
  async memorySearchWithMode(input: {
    projectId: string;
    query: string;
    limit?: number;
    scope?: string;
  }): Promise<MemorySearchOutcome> {
    const projectId = this.ensureProjectId(input.projectId);
    const limit = Math.min(Math.max(input.limit ?? 5, 1), 25);
    const sql = this.ctx.storage.sql;
    const inScope = (row: MemoryItem) =>
      input.scope ? row.scope === "global" || row.scope === input.scope : true;

    const coverage = memoryVectorCoverage(sql);
    const anyActive = sql.exec("SELECT 1 FROM memory_items WHERE status = 'active' LIMIT 1").toArray().length > 0;
    if (!anyActive) {
      return { items: [], search_mode: "lexical_fallback", search_reason: "no_active_memories", vector_coverage: coverage };
    }
    if (!input.query.trim()) {
      const recent = sql
        .exec<MemoryItem>("SELECT * FROM memory_items WHERE status = 'active' ORDER BY created_at DESC LIMIT ?", limit * 4)
        .toArray()
        .filter(inScope)
        .slice(0, limit)
        .map((row) => ({ ...row, score: 1 }));
      return { items: recent, search_mode: "lexical_fallback", search_reason: "empty_query", vector_coverage: coverage };
    }

    // Both halves return a candidate pool; reciprocal rank fusion orders the union (#hybrid).
    // Fixed candidate depth: the ranking of the top results must not depend on how many the
    // caller asked for (limit 10 and limit 25 used to fuse different lists and disagree).
    const pool = SEARCH_CANDIDATE_POOL;
    const lexHits = searchLexical(sql, "memory_fts", input.query, pool);
    const phraseHits = searchPhrase(sql, "memory_fts", input.query, pool);
    const outcome = await queryVectorsByKind(this.env, projectId, "memory", input.query, pool, coverage.indexed);
    const vectorIds = outcome.matches
      .filter((m) => m.metadata?.kind !== "code_map" && !m.id.startsWith("cm:"))
      .map((m) =>
        typeof m.metadata?.memoryId === "string" ? m.metadata.memoryId : m.id.split(":").slice(1).join(":")
      );

    const rows = new Map<string, MemoryItem>();
    const byRowid = new Map<number, string>();
    for (const part of chunk([...new Set([...lexHits, ...phraseHits].map((h) => h.rowid))], 90)) {
      for (const row of sql
        .exec<MemoryItem & { _rowid: number }>(
          `SELECT rowid AS _rowid, * FROM memory_items WHERE rowid IN (${part.map(() => "?").join(",")}) AND status = 'active'`,
          ...part
        )
        .toArray()) {
        const { _rowid, ...item } = row;
        byRowid.set(Number(_rowid), item.id);
        rows.set(item.id, item as MemoryItem);
      }
    }
    const missing = vectorIds.filter((id) => !rows.has(id));
    for (const part of chunk(missing, 90)) {
      for (const row of sql
        .exec<MemoryItem>(
          `SELECT * FROM memory_items WHERE id IN (${part.map(() => "?").join(",")}) AND status = 'active'`,
          ...part
        )
        .toArray()) {
        rows.set(row.id, row);
      }
    }

    const keep = (id: string | undefined): id is string => !!id && rows.has(id) && inScope(rows.get(id)!);
    const lexicalList = lexHits.map((h) => byRowid.get(h.rowid)).filter(keep);
    const vectorList = vectorIds.filter(keep);
    const phraseList = phraseHits.map((h) => byRowid.get(h.rowid)).filter(keep);
    const lists = [vectorList, lexicalList, phraseList].filter((l) => l.length > 0);
    const fused = reciprocalRankFusion(lists);
    // Normalised so a document ranked first by every non-empty list scores 1.0.
    const best = Math.max(lists.length, 1) / (RRF_K + 1);

    const items = Array.from(fused.entries())
      .map(([id, s]) => ({ ...rows.get(id)!, score: Math.round((s / best) * 1000) / 1000 }))
      .sort((a, b) => b.score - a.score || b.created_at - a.created_at)
      .slice(0, limit);
    return {
      items,
      search_mode: outcome.search_mode,
      ...(outcome.search_reason ? { search_reason: outcome.search_reason } : {}),
      vector_coverage: coverage
    };
  }

  /** Backward-compatible array form; every item carries search_mode / search_reason. */
  async memorySearch(input: {
    projectId: string;
    query: string;
    limit?: number;
    scope?: string;
  }): Promise<Array<MemoryItem & { score: number; search_mode: SearchMode; search_reason?: string }>> {
    const res = await this.memorySearchWithMode(input);
    return res.items.map((item) => ({
      ...item,
      search_mode: res.search_mode,
      ...(res.search_reason ? { search_reason: res.search_reason } : {})
    }));
  }

  async updateMemoryItem(input: {
    projectId: string;
    id: string;
    content?: string;
    category?: MemoryCategory;
    scope?: string;
    status?: "active" | "superseded";
  }): Promise<MemoryItem | null | { rejected: true; error: string }> {
    this.ensureProjectId(input.projectId);
    const existing = this.ctx.storage.sql
      .exec<MemoryItem>("SELECT * FROM memory_items WHERE id = ?", input.id)
      .toArray()[0];
    if (!existing) return null;
    const sensitive = checkSensitiveMemoryText(input.content, input.scope);
    if (sensitive) return { rejected: true, error: sensitive };

    const nextContent = input.content ?? existing.content;
    const nextCategory = input.category ?? existing.category;
    const nextScope = input.scope ?? existing.scope;
    const nextStatus = input.status ?? existing.status;

    const textChanged =
      nextContent !== existing.content || nextCategory !== existing.category || nextScope !== existing.scope;
    this.ctx.storage.sql.exec(
      `UPDATE memory_items
       SET content = ?, category = ?, scope = ?, status = ?,
           vector_indexed = CASE WHEN ? THEN 0 ELSE vector_indexed END,
           vector_attempts = CASE WHEN ? THEN 0 ELSE vector_attempts END,
           vector_next_retry_at = CASE WHEN ? THEN 0 ELSE vector_next_retry_at END,
           staleness_status = 'fresh', stale_reason = NULL, reviewed_at = ?
       WHERE id = ?`,
      nextContent,
      nextCategory,
      nextScope,
      nextStatus,
      textChanged ? 1 : 0,
      textChanged ? 1 : 0,
      textChanged ? 1 : 0,
      Date.now(),
      input.id
    );

    const beforeVector = this.ctx.storage.sql
      .exec<MemoryItem>("SELECT * FROM memory_items WHERE id = ?", input.id)
      .one();

    if (beforeVector.status === "active") {
      await this.runVectorQueue({ memoryIds: [beforeVector.id], maxItems: 1 });
    } else {
      await this.runVectorQueue({ maxItems: 0 }); // deletes the now-superseded vector
    }
    await this.scheduleVectorWork();
    const updated = this.ctx.storage.sql
      .exec<MemoryItem>("SELECT * FROM memory_items WHERE id = ?", input.id)
      .one();

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "memory_updated",
      timestamp: Date.now()
    });
    return updated;
  }

  // ---------------------------------------------------------------------------
  // Vector queue helpers (#16/#17): bounded, batched, retried with backoff by the alarm.
  // ---------------------------------------------------------------------------

  protected async runVectorQueue(opts: {
    maxItems: number;
    memoryIds?: string[];
    nodeIds?: string[];
  }): Promise<VectorQueueResult> {
    const flows = this.getStoredConfig()?.flows ?? [];
    return processVectorQueue({
      sql: this.ctx.storage.sql,
      env: this.env,
      projectId: this.ensureProjectId(),
      now: Date.now(),
      flows,
      ...opts
    });
  }

  /** Makes sure the alarm fires when the vector queue next has due work (never later). */
  protected async scheduleVectorWork(minDelayMs = 1000): Promise<void> {
    if (!this.env.AI || !this.env.MEMORY_INDEX) return;
    const due = nextVectorDueAt(this.ctx.storage.sql);
    if (due === null) return;
    const at = Math.max(due, Date.now() + minDelayMs);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  /** Re-queues every vector (e.g. after creating the `kind` metadata index). */
  async reindexVectors(input: { projectId: string; include_skipped?: boolean }): Promise<{
    memory_requeued: number;
    code_nodes_requeued: number;
  }> {
    this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    const nodeStates = input.include_skipped ? "0, 1, 2" : "0, 1";
    const mem = sql
      .exec<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM memory_items WHERE status = 'active' AND vector_indexed IN (0, 1)"
      )
      .one().cnt;
    const nodes = sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM code_nodes WHERE node_type = 'file' AND vector_indexed IN (${nodeStates})`
      )
      .one().cnt;
    sql.exec(
      `UPDATE memory_items SET vector_indexed = 0, vector_attempts = 0, vector_next_retry_at = 0
       WHERE status = 'active' AND vector_indexed IN (0, 1)`
    );
    sql.exec(
      `UPDATE code_nodes SET vector_indexed = 0, vector_attempts = 0, vector_next_retry_at = 0
       WHERE node_type = 'file' AND vector_indexed IN (${nodeStates})`
    );
    await this.scheduleVectorWork(0);
    return { memory_requeued: mem, code_nodes_requeued: nodes };
  }

  /**
   * Human/agent review of a stale memory (#39). still_valid=true clears the stale flag;
   * still_valid=false retires the memory (status superseded, vector removed by the queue).
   */
  async reviewMemoryItem(input: {
    projectId: string;
    id: string;
    still_valid: boolean;
    note?: string;
    reviewed_by?: string;
  }): Promise<MemoryItem | null> {
    this.ensureProjectId(input.projectId);
    const existing = this.ctx.storage.sql
      .exec<MemoryItem>("SELECT * FROM memory_items WHERE id = ?", input.id)
      .toArray()[0];
    if (!existing) return null;
    const now = Date.now();
    const note = input.note?.trim() || null;
    if (input.still_valid) {
      this.ctx.storage.sql.exec(
        `UPDATE memory_items
         SET staleness_status = 'fresh', stale_reason = NULL, reviewed_at = ?, review_note = ?
         WHERE id = ?`,
        now,
        note,
        input.id
      );
    } else {
      this.ctx.storage.sql.exec(
        `UPDATE memory_items
         SET status = 'superseded', staleness_status = 'fresh', stale_reason = NULL, reviewed_at = ?, review_note = ?
         WHERE id = ?`,
        now,
        note ?? `Gözden geçirildi: artık geçerli değil${input.reviewed_by ? ` (${input.reviewed_by})` : ""}`,
        input.id
      );
      await this.runVectorQueue({ maxItems: 0 });
      await this.scheduleVectorWork();
    }
    this.broadcastWs({ type: "STATE_CHANGED", reason: "memory_reviewed", timestamp: now });
    return this.ctx.storage.sql
      .exec<MemoryItem>("SELECT * FROM memory_items WHERE id = ?", input.id)
      .one();
  }

  /**
   * Flags active memories whose related_files cover any changed file (exact path, directory
   * prefix or glob, #39). Memories created at/after `opts.changed_at`, or by one of
   * `opts.actor_ids` (the session/task whose landing caused the change), are left fresh.
   */
  protected markStaleMemoriesForFiles(
    changedFiles: string[],
    reason: string,
    opts: StaleMarkOptions = {}
  ): number {
    if (changedFiles.length === 0) return 0;
    const changed = Array.from(new Set(changedFiles.map(normalizeRepoPath).filter(Boolean)));
    if (changed.length === 0) return 0;
    const actors = new Set((opts.actor_ids ?? []).filter((a): a is string => typeof a === "string" && a.length > 0));

    const activeMemories = this.ctx.storage.sql
      .exec<MemoryItem & { created_by_task: string | null }>(
        "SELECT * FROM memory_items WHERE status = 'active' AND related_files_json IS NOT NULL"
      )
      .toArray();

    let marked = 0;
    for (const mem of activeMemories) {
      if (opts.changed_at !== undefined && mem.created_at >= opts.changed_at) continue;
      if (
        (mem.created_by && actors.has(mem.created_by)) ||
        (mem.created_by_task && actors.has(mem.created_by_task))
      ) {
        continue;
      }
      let rels: string[] = [];
      try {
        rels = JSON.parse(mem.related_files_json ?? "[]") as string[];
      } catch {
        continue;
      }
      const hit = changed.filter((f) => rels.some((r) => pathInScope(r, f)));
      if (hit.length > 0) {
        this.ctx.storage.sql.exec(
          `UPDATE memory_items
           SET staleness_status = 'stale_review_needed', stale_reason = ?
           WHERE id = ?`,
          `${reason} [${hit.slice(0, 3).join(", ")}]`,
          mem.id
        );
        marked++;
      }
    }
    return marked;
  }
}
