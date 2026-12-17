import { BrainSessions } from "./sessions.js";
import {
  type MemoryCategory,
  type MemoryItem,
  normalizeRepoPath
} from "@agent-brain/shared";
import {
  type SearchMode,
  makeVectorId,
  queryVectorsByKind,
  rankMemoriesLexically
} from "../memory/vector.js";
import {
  type VectorCoverage,
  type VectorQueueResult,
  memoryVectorCoverage,
  nextVectorDueAt,
  processVectorQueue
} from "../memory/vector-queue.js";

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
  }): Promise<{ item: MemoryItem; vector_indexed: boolean }> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    const id = `mem_${crypto.randomUUID().slice(0, 12)}`;
    const scope = input.scope?.trim() || "global";
    const relatedFilesJson =
      input.related_files && input.related_files.length > 0
        ? JSON.stringify(
            Array.from(new Set(input.related_files.map(normalizeRepoPath).filter(Boolean)))
          )
        : null;

    // Synchronous, atomic SQLite writes (no await between related SQL mutations!)
    this.ctx.storage.sql.exec(
      `INSERT INTO memory_items (id, category, scope, content, status, superseded_by, created_by, related_files_json, staleness_status, stale_reason, created_at)
       VALUES (?, ?, ?, ?, 'active', NULL, ?, ?, 'fresh', NULL, ?)`,
      id,
      input.category,
      scope,
      input.content,
      input.created_by ?? null,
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

    return { item, vector_indexed: vectorIndexed };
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

    const activeRows = this.ctx.storage.sql
      .exec<MemoryItem & { vector_indexed: number }>(
        "SELECT * FROM memory_items WHERE status = 'active' ORDER BY created_at DESC"
      )
      .toArray()
      .filter((row) =>
        input.scope ? row.scope === "global" || row.scope === input.scope : true
      );

    const coverage = memoryVectorCoverage(this.ctx.storage.sql);
    if (activeRows.length === 0) {
      return {
        items: [],
        search_mode: "lexical_fallback",
        search_reason: "no_active_memories",
        vector_coverage: coverage
      };
    }

    const byVectorId = new Map(activeRows.map((r) => [makeVectorId(projectId, r.id), r]));
    const outcome = await queryVectorsByKind(
      this.env,
      projectId,
      "memory",
      input.query,
      Math.max(limit * 3, 10),
      coverage.indexed
    );
    const lexicalMatches = rankMemoriesLexically(activeRows, input.query, limit);

    const merged = new Map<string, MemoryItem & { score: number }>();
    for (const vm of outcome.matches) {
      const row = byVectorId.get(vm.id);
      if (row) merged.set(row.id, { ...row, score: vm.score });
    }
    for (const lm of lexicalMatches) {
      const existing = merged.get(lm.id);
      if (existing) {
        existing.score = Math.max(existing.score, lm.score);
      } else {
        merged.set(lm.id, lm);
      }
    }

    const items = Array.from(merged.values())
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
  }): Promise<MemoryItem | null> {
    this.ensureProjectId(input.projectId);
    const existing = this.ctx.storage.sql
      .exec<MemoryItem>("SELECT * FROM memory_items WHERE id = ?", input.id)
      .toArray()[0];
    if (!existing) return null;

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
           vector_next_retry_at = CASE WHEN ? THEN 0 ELSE vector_next_retry_at END
       WHERE id = ?`,
      nextContent,
      nextCategory,
      nextScope,
      nextStatus,
      textChanged ? 1 : 0,
      textChanged ? 1 : 0,
      textChanged ? 1 : 0,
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
    const flowGlobs = (this.getStoredConfig()?.flows ?? []).flatMap((f) => f.paths);
    return processVectorQueue({
      sql: this.ctx.storage.sql,
      env: this.env,
      projectId: this.ensureProjectId(),
      now: Date.now(),
      flowGlobs,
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

  protected markStaleMemoriesForFiles(changedFiles: string[], reason: string): number {
    if (changedFiles.length === 0) return 0;
    const changedSet = new Set(changedFiles.map(normalizeRepoPath).filter(Boolean));
    if (changedSet.size === 0) return 0;

    const activeMemories = this.ctx.storage.sql
      .exec<MemoryItem>(
        "SELECT * FROM memory_items WHERE status = 'active' AND related_files_json IS NOT NULL"
      )
      .toArray();

    let marked = 0;
    for (const mem of activeMemories) {
      let rels: string[] = [];
      try {
        rels = JSON.parse(mem.related_files_json ?? "[]") as string[];
      } catch {
        continue;
      }
      const hit = rels.map(normalizeRepoPath).filter((f) => changedSet.has(f));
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
