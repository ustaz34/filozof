import { BrainCodeGraph } from "./code-graph.js";
import { pathInScope, scopesOverlap } from "./path-scope.js";
import {
  type AgentMessageRecord,
  type DeadEndRecord,
  type DeadEndStatus,
  normalizeRepoPath
} from "@agent-brain/shared";

/**
 * Retention for this package's tables (#48), applied by the alarm (pruneImmunityTables):
 * - dead_end_seen: rows of resolved/deleted dead ends at once; rows of sessions that no longer
 *   exist after DEAD_END_SEEN_ORPHAN_MS.
 * - dead_ends: resolved ones after RESOLVED_DEAD_END_RETENTION_MS (active ones are kept).
 * - agent_messages: answered and delivered to the asker after ANSWERED_MESSAGE_RETENTION_MS;
 *   open questions already delivered to the target after OPEN_MESSAGE_RETENTION_MS.
 */
export const DEAD_END_SEEN_ORPHAN_MS = 7 * 24 * 60 * 60 * 1000;
export const RESOLVED_DEAD_END_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
export const ANSWERED_MESSAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const OPEN_MESSAGE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/** Max dead ends returned by listDeadEnds (applied AFTER status/file filtering, #41). */
export const DEAD_END_LIST_LIMIT = 100;

function parseScopes(json: string): string[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export class BrainImmunity extends BrainCodeGraph {
  async reportDeadEnd(input: {
    projectId: string;
    task_id?: string;
    session_id?: string;
    scope_paths: string[];
    symptom: string;
    tried_approach: string;
    why_failed: string;
  }): Promise<DeadEndRecord> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const id = `de_${crypto.randomUUID().slice(0, 10)}`;
    const normPaths = Array.from(new Set(input.scope_paths.map(normalizeRepoPath).filter(Boolean)));

    this.ctx.storage.sql.exec(
      `INSERT INTO dead_ends (id, task_id, session_id, scope_paths_json, symptom, tried_approach, why_failed, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      id,
      input.task_id ?? null,
      input.session_id ?? null,
      JSON.stringify(normPaths),
      input.symptom.trim(),
      input.tried_approach.trim(),
      input.why_failed.trim(),
      now
    );

    // Reporter already knows about their own dead-end
    if (input.session_id) {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO dead_end_seen (dead_end_id, session_id, seen_at) VALUES (?, ?, ?)",
        id,
        input.session_id,
        now
      );
    }

    const rec = this.ctx.storage.sql
      .exec<DeadEndRecord>("SELECT * FROM dead_ends WHERE id = ?", id)
      .one();

    await this.postEvent({
      projectId,
      from_session: input.session_id ?? input.task_id ?? "agent",
      event_type: "DEAD_END_REPORTED",
      target_scope: "all",
      summary: `[BAĞIŞIKLIK] Elenen yol bildirildi (${normPaths.slice(0, 2).join(", ")}): ${rec.symptom}`,
      payload: { dead_end_id: rec.id, scope_paths: normPaths }
    });

    return rec;
  }

  async listDeadEnds(input?: {
    projectId?: string;
    status?: DeadEndStatus;
    file_path?: string;
    limit?: number;
  }): Promise<DeadEndRecord[]> {
    if (input?.projectId) this.ensureProjectId(input.projectId);
    const limit = Math.min(Math.max(Math.trunc(input?.limit ?? DEAD_END_LIST_LIMIT), 1), DEAD_END_LIST_LIMIT);
    // Status filter in SQL; the path filter can't be expressed in SQL (dir prefix / glob), so it
    // runs on the status-filtered rows and the LIMIT is applied after it (#41): an old matching
    // dead end must not vanish behind 100 newer unrelated ones.
    const rows = input?.status
      ? this.ctx.storage.sql
          .exec<DeadEndRecord>("SELECT * FROM dead_ends WHERE status = ? ORDER BY created_at DESC", input.status)
          .toArray()
      : this.ctx.storage.sql.exec<DeadEndRecord>("SELECT * FROM dead_ends ORDER BY created_at DESC").toArray();
    if (!input?.file_path) return rows.slice(0, limit);
    const norm = normalizeRepoPath(input.file_path);
    return rows.filter((r) => parseScopes(r.scope_paths_json).some((p) => scopesOverlap(p, norm))).slice(0, limit);
  }

  /**
   * Marks a dead end resolved (#41) so it is no longer pushed to agents. `resolution` says what
   * changed (e.g. "Deno 2 ile çözüldü"). Returns null when the id is unknown.
   */
  async resolveDeadEnd(input: {
    projectId: string;
    id: string;
    resolution: string;
    resolved_by?: string;
  }): Promise<DeadEndRecord | null> {
    const projectId = this.ensureProjectId(input.projectId);
    const existing = this.ctx.storage.sql
      .exec<DeadEndRecord>("SELECT * FROM dead_ends WHERE id = ?", input.id)
      .toArray()[0];
    if (!existing) return null;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE dead_ends SET status = 'resolved', resolution = ?, resolved_at = ?, resolved_by = ? WHERE id = ?",
      input.resolution.trim(),
      now,
      input.resolved_by ?? null,
      input.id
    );
    const rec = this.ctx.storage.sql.exec<DeadEndRecord>("SELECT * FROM dead_ends WHERE id = ?", input.id).one();
    if (existing.status !== "resolved") {
      await this.postEvent({
        projectId,
        from_session: input.resolved_by ?? "agent",
        // No DEAD_END_RESOLVED in the shared BrainEventType enum (owned by packages/shared): INFO + payload.kind.
        event_type: "INFO",
        target_scope: "all",
        summary: `[BAĞIŞIKLIK] Elenen yol çözüldü (${parseScopes(rec.scope_paths_json).slice(0, 2).join(", ")}): ${input.resolution.trim()}`,
        payload: { kind: "dead_end_resolved", dead_end_id: rec.id }
      });
    }
    return rec;
  }

  /**
   * Active dead ends relevant to `file_path` (or all, without a path) that this session has not
   * seen yet. Scopes match by exact path, directory prefix or glob in either direction (#41).
   * Only the returned (at most `limit`) dead ends are marked seen, so a caller that shows 3 of 10
   * gets the other 7 next time.
   * `neighbor_paths` lets a caller that already computed the impact radius skip a second BFS.
   */
  async consumeRelevantDeadEnds(input: {
    projectId: string;
    session_id: string;
    file_path?: string;
    limit?: number;
    neighbor_paths?: string[];
  }): Promise<DeadEndRecord[]> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const limit = input.limit !== undefined ? Math.max(Math.trunc(input.limit), 0) : Number.POSITIVE_INFINITY;
    if (limit === 0) return [];

    const active = this.ctx.storage.sql
      .exec<DeadEndRecord>(
        `SELECT d.* FROM dead_ends d
         WHERE d.status = 'active'
           AND NOT EXISTS (SELECT 1 FROM dead_end_seen s WHERE s.dead_end_id = d.id AND s.session_id = ?)
         ORDER BY d.created_at DESC`,
        input.session_id
      )
      .toArray();
    if (active.length === 0) return [];

    const matchTargets = new Set<string>();
    if (input.file_path) {
      const norm = normalizeRepoPath(input.file_path);
      matchTargets.add(norm);
      const neighbors =
        input.neighbor_paths ??
        (await this.getImpactRadius({ projectId, file_path: norm, depth: 1 })).direct_neighbors;
      for (const nb of neighbors) {
        const n = normalizeRepoPath(nb);
        if (n) matchTargets.add(n);
      }
    }

    const matched: DeadEndRecord[] = [];
    for (const de of active) {
      if (matched.length >= limit) break;
      if (input.file_path) {
        const scopes = parseScopes(de.scope_paths_json);
        const norm = normalizeRepoPath(input.file_path);
        // The edited file itself: overlap either way (dead end on "src/db" vs edit of
        // "src/db/x.ts", or dead end on a file inside a directory being edited).
        // Impact neighbours: only when the neighbour lies inside the dead end's scope.
        const overlaps = scopes.some(
          (sp) => scopesOverlap(sp, norm) || [...matchTargets].some((t) => t !== norm && pathInScope(sp, t))
        );
        if (!overlaps) continue;
      }
      matched.push(de);
    }
    for (const de of matched) {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO dead_end_seen (dead_end_id, session_id, seen_at) VALUES (?, ?, ?)",
        de.id,
        input.session_id,
        now
      );
    }

    return matched;
  }

  /** Retention pass for dead_ends / dead_end_seen / agent_messages (#48). Synchronous SQL only. */
  protected pruneImmunityTables(now: number = Date.now()): {
    dead_end_seen: number;
    dead_ends: number;
    agent_messages: number;
  } {
    const sql = this.ctx.storage.sql;
    const deadEnds = sql.exec(
      "DELETE FROM dead_ends WHERE status = 'resolved' AND COALESCE(resolved_at, created_at) < ?",
      now - RESOLVED_DEAD_END_RETENTION_MS
    ).rowsWritten;
    const seen =
      sql.exec(
        `DELETE FROM dead_end_seen
         WHERE dead_end_id NOT IN (SELECT id FROM dead_ends WHERE status = 'active')`
      ).rowsWritten +
      sql.exec(
        `DELETE FROM dead_end_seen
         WHERE seen_at < ? AND session_id NOT IN (SELECT session_id FROM sessions)`,
        now - DEAD_END_SEEN_ORPHAN_MS
      ).rowsWritten;
    const msgs = sql.exec(
      `DELETE FROM agent_messages
       WHERE (status = 'answered' AND delivered_to_sender = 1 AND COALESCE(answered_at, created_at) < ?)
          OR (status = 'open' AND delivered_to_target = 1 AND created_at < ?)`,
      now - ANSWERED_MESSAGE_RETENTION_MS,
      now - OPEN_MESSAGE_RETENTION_MS
    ).rowsWritten;
    return { dead_end_seen: seen, dead_ends: deadEnds, agent_messages: msgs };
  }

  async askAgent(input: {
    projectId: string;
    from_task_id: string;
    to_task_id: string;
    question: string;
    session_id?: string;
  }): Promise<AgentMessageRecord> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const id = `msg_${crypto.randomUUID().slice(0, 10)}`;

    this.ctx.storage.sql.exec(
      `INSERT INTO agent_messages (id, from_task_id, to_task_id, question, answer, status, delivered_to_target, delivered_to_sender, created_at, answered_at)
       VALUES (?, ?, ?, ?, NULL, 'open', 0, 0, ?, NULL)`,
      id,
      input.from_task_id.trim(),
      input.to_task_id.trim(),
      input.question.trim(),
      now
    );

    const rec = this.ctx.storage.sql
      .exec<AgentMessageRecord>("SELECT * FROM agent_messages WHERE id = ?", id)
      .one();

    await this.postEvent({
      projectId,
      from_session: input.session_id ?? input.from_task_id,
      event_type: "AGENT_QUESTION",
      target_scope: rec.to_task_id,
      summary: `[SORU -> ${rec.to_task_id}] (${rec.from_task_id}): ${rec.question}`,
      payload: { message_id: rec.id, from_task_id: rec.from_task_id, to_task_id: rec.to_task_id }
    });

    await this.dispatchWake({
      projectId,
      event_type: "AGENT_QUESTION",
      task_id: rec.to_task_id,
      summary: `Görev '${rec.from_task_id}' soru sordu: ${rec.question}`,
      payload: { message_id: rec.id, from_task_id: rec.from_task_id }
    });

    return rec;
  }

  async replyAgent(input: {
    projectId: string;
    message_id: string;
    answer: string;
    session_id?: string;
  }): Promise<{ ok: true; message: AgentMessageRecord } | { ok: false; error: string }> {
    const projectId = this.ensureProjectId(input.projectId);
    const existing = this.ctx.storage.sql
      .exec<AgentMessageRecord>("SELECT * FROM agent_messages WHERE id = ?", input.message_id)
      .toArray()[0];
    if (!existing) {
      return { ok: false, error: `Mesaj bulunamadı: '${input.message_id}'` };
    }

    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE agent_messages
       SET answer = ?, status = 'answered', answered_at = ?, delivered_to_target = 1, delivered_to_sender = 0
       WHERE id = ?`,
      input.answer.trim(),
      now,
      input.message_id
    );

    const updated = this.ctx.storage.sql
      .exec<AgentMessageRecord>("SELECT * FROM agent_messages WHERE id = ?", input.message_id)
      .one();

    await this.postEvent({
      projectId,
      from_session: input.session_id ?? updated.to_task_id,
      event_type: "AGENT_REPLY",
      target_scope: updated.from_task_id,
      summary: `[YANIT -> ${updated.from_task_id}] (${updated.to_task_id}): ${updated.answer}`,
      payload: { message_id: updated.id, from_task_id: updated.from_task_id, to_task_id: updated.to_task_id }
    });

    await this.dispatchWake({
      projectId,
      event_type: "AGENT_REPLY",
      task_id: updated.from_task_id,
      summary: `Görev '${updated.to_task_id}' sorunuza yanıt verdi: ${updated.answer}`,
      payload: { message_id: updated.id }
    });

    return { ok: true, message: updated };
  }

  async consumePendingAgentMessages(input: {
    projectId: string;
    session_id?: string;
    task_id?: string;
  }): Promise<{ open_questions: AgentMessageRecord[]; answered_questions: AgentMessageRecord[] }> {
    this.ensureProjectId(input.projectId);
    let effectiveTaskId = input.task_id?.trim() || null;
    if (!effectiveTaskId && input.session_id) {
      effectiveTaskId =
        this.ctx.storage.sql
          .exec<{ task_id: string | null }>(
            "SELECT task_id FROM sessions WHERE session_id = ?",
            input.session_id
          )
          .toArray()[0]?.task_id ?? null;
    }
    if (!effectiveTaskId) {
      return { open_questions: [], answered_questions: [] };
    }

    const openQuestions = this.ctx.storage.sql
      .exec<AgentMessageRecord>(
        `SELECT * FROM agent_messages
         WHERE to_task_id = ? AND status = 'open' AND delivered_to_target = 0
         ORDER BY created_at ASC`,
        effectiveTaskId
      )
      .toArray();
    for (const q of openQuestions) {
      this.ctx.storage.sql.exec(
        "UPDATE agent_messages SET delivered_to_target = 1 WHERE id = ?",
        q.id
      );
    }

    const answeredQuestions = this.ctx.storage.sql
      .exec<AgentMessageRecord>(
        `SELECT * FROM agent_messages
         WHERE from_task_id = ? AND status = 'answered' AND delivered_to_sender = 0
         ORDER BY answered_at ASC`,
        effectiveTaskId
      )
      .toArray();
    for (const a of answeredQuestions) {
      this.ctx.storage.sql.exec(
        "UPDATE agent_messages SET delivered_to_sender = 1 WHERE id = ?",
        a.id
      );
    }

    return { open_questions: openQuestions, answered_questions: answeredQuestions };
  }
}
