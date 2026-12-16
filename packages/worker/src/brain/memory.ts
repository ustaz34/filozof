import { BrainSessions } from "./sessions.js";
import {
  type MemoryCategory,
  type MemoryItem,
  normalizeRepoPath
} from "@agent-brain/shared";
import {
  rankMemoriesLexically,
  removeSupersededVector,
  searchVectorMatches,
  upsertMemoryVector
} from "../memory/vector.js";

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
    const projectId = this.ensureProjectId(input.projectId);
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

    const item = this.ctx.storage.sql
      .exec<MemoryItem>("SELECT * FROM memory_items WHERE id = ?", id)
      .one();

    const vectorIndexed = await upsertMemoryVector(this.env, projectId, item);
    if (input.supersedes_id) {
      await removeSupersededVector(this.env, projectId, input.supersedes_id);
    }

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "memory_saved",
      timestamp: now
    });

    return { item, vector_indexed: vectorIndexed };
  }

  async memorySearch(input: {
    projectId: string;
    query: string;
    limit?: number;
    scope?: string;
  }): Promise<Array<MemoryItem & { score: number }>> {
    const projectId = this.ensureProjectId(input.projectId);
    const limit = Math.min(Math.max(input.limit ?? 5, 1), 25);

    const activeRows = this.ctx.storage.sql
      .exec<MemoryItem>(
        "SELECT * FROM memory_items WHERE status = 'active' ORDER BY created_at DESC"
      )
      .toArray()
      .filter((row) =>
        input.scope ? row.scope === "global" || row.scope === input.scope : true
      );

    if (activeRows.length === 0) {
      return [];
    }

    const activeMap = new Map(activeRows.map((r) => [r.id, r]));
    const vectorMatches = await searchVectorMatches(this.env, projectId, input.query, limit);
    const lexicalMatches = rankMemoriesLexically(activeRows, input.query, limit);

    const merged = new Map<string, MemoryItem & { score: number }>();

    for (const vm of vectorMatches) {
      const row = activeMap.get(vm.memoryId);
      if (row) {
        merged.set(row.id, { ...row, score: vm.score });
      }
    }

    for (const lm of lexicalMatches) {
      const existing = merged.get(lm.id);
      if (existing) {
        existing.score = Math.max(existing.score, lm.score);
      } else {
        merged.set(lm.id, lm);
      }
    }

    return Array.from(merged.values())
      .sort((a, b) => b.score - a.score || b.created_at - a.created_at)
      .slice(0, limit);
  }

  async updateMemoryItem(input: {
    projectId: string;
    id: string;
    content?: string;
    category?: MemoryCategory;
    scope?: string;
    status?: "active" | "superseded";
  }): Promise<MemoryItem | null> {
    const projectId = this.ensureProjectId(input.projectId);
    const existing = this.ctx.storage.sql
      .exec<MemoryItem>("SELECT * FROM memory_items WHERE id = ?", input.id)
      .toArray()[0];
    if (!existing) return null;

    const nextContent = input.content ?? existing.content;
    const nextCategory = input.category ?? existing.category;
    const nextScope = input.scope ?? existing.scope;
    const nextStatus = input.status ?? existing.status;

    this.ctx.storage.sql.exec(
      `UPDATE memory_items
       SET content = ?, category = ?, scope = ?, status = ?
       WHERE id = ?`,
      nextContent,
      nextCategory,
      nextScope,
      nextStatus,
      input.id
    );

    const updated = this.ctx.storage.sql
      .exec<MemoryItem>("SELECT * FROM memory_items WHERE id = ?", input.id)
      .one();

    if (updated.status === "active") {
      await upsertMemoryVector(this.env, projectId, updated);
    } else {
      await removeSupersededVector(this.env, projectId, updated.id);
    }

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "memory_updated",
      timestamp: Date.now()
    });
    return updated;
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
