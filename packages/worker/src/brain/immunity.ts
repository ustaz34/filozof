import { BrainCodeGraph } from "./code-graph.js";
import { pathInScope, scopesOverlap } from "./path-scope.js";
import {
  type AgentMessageRecord,
  type DeadEndRecord,
  type DeadEndStatus,
  type SessionRecord,
  type WakeSignals,
  isSessionAddressLabel,
  normalizeRepoPath,
  sanitizeAgentText,
  sessionAddressLabel
} from "@agent-brain/shared";
import { wakeBacklogGraceMs } from "./settings.js";

/**
 * Retention for this package's tables (#48), applied by the alarm (pruneImmunityTables):
 * - dead_end_seen: rows of resolved/deleted dead ends at once; rows of sessions that no longer
 *   exist after DEAD_END_SEEN_ORPHAN_MS.
 * - dead_ends: resolved ones after RESOLVED_DEAD_END_RETENTION_MS (active ones are kept).
 * - agent_messages: answered and delivered to the asker after ANSWERED_MESSAGE_RETENTION_MS;
 *   open questions already delivered to the target after OPEN_MESSAGE_RETENTION_MS; messages
 *   addressed to a session (or asked by a task-less session) that nobody collected within
 *   OPEN_MESSAGE_RETENTION_MS (their session may never come back).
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
          OR (status = 'open' AND delivered_to_target = 1 AND created_at < ?)
          OR ((to_session_id IS NOT NULL OR from_task_id LIKE 'session:%') AND created_at < ?)`,
      now - ANSWERED_MESSAGE_RETENTION_MS,
      now - OPEN_MESSAGE_RETENTION_MS,
      now - OPEN_MESSAGE_RETENTION_MS
    ).rowsWritten;
    return { dead_end_seen: seen, dead_ends: deadEnds, agent_messages: msgs };
  }

  /**
   * ask_agent. The target is a TASK (`to_task_id`, as before) or ONE SESSION (`to_session_id`);
   * a `to_task_id` that is not a known task but is a registered session id is read as that
   * session, so an agent that only has an id still reaches it. A session-addressed message is
   * delivered to that session only (its task does not matter) and the sender may be a session
   * without a task (`from_task_id` omitted).
   */
  async askAgentChecked(input: {
    projectId: string;
    from_task_id?: string;
    to_task_id?: string;
    to_session_id?: string;
    question: string;
    session_id?: string;
  }): Promise<AskAgentResult> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    const senderSession = input.session_id?.trim() || null;
    const explicitSession = input.to_session_id?.trim() || null;
    const explicitTask = input.to_task_id?.trim() || null;

    if (!explicitSession && !explicitTask) {
      return { ok: false, code: "target_required", error: "Hedef gerekli: to_task_id (görev) ya da to_session_id (oturum)." };
    }
    if (explicitSession && explicitTask) {
      return {
        ok: false,
        code: "target_ambiguous",
        error: "to_task_id ve to_session_id birlikte verilemez: göreve mi, tek bir oturuma mı yazıyorsun?"
      };
    }

    let toSession = explicitSession;
    const toTask = explicitTask;
    if (!toSession && toTask && !this.isKnownTask(toTask)) {
      const asSession = sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE session_id = ?", toTask)
        .one().n;
      if (asSession > 0) toSession = toTask;
    }

    let target: AskAgentTargetInfo;
    if (toSession) {
      if (senderSession && senderSession === toSession) {
        return { ok: false, code: "self_message", error: "Kendi oturumuna soru gönderemezsin." };
      }
      const row = sql
        .exec<SessionRecord>("SELECT * FROM sessions WHERE session_id = ?", toSession)
        .toArray()[0];
      if (!row) {
        return {
          ok: false,
          code: "unknown_session",
          error: `Oturum bulunamadı: '${toSession}'. Kayıtlı oturumları list_sessions aracıyla gör.`
        };
      }
      const ageSec = Math.max(0, Math.round((now - row.last_heartbeat) / 1000));
      target = {
        kind: "session",
        id: toSession,
        session_status: row.status,
        task_id: row.task_id,
        last_heartbeat_age_sec: ageSec,
        ...(row.status !== "active"
          ? {
              note:
                "Hedef oturum boşta ya da kapalı görünüyor: mesaj o oturumun bir sonraki hook/MCP adımında teslim edilir " +
                "(oturumda uyandırıcı kuruluysa — agent-brain init — boştaki oturum kısa sürede uyandırılır)."
            }
          : {})
      };
    } else {
      target = { kind: "task", id: toTask! };
    }

    const senderTask =
      input.from_task_id?.trim() ||
      (senderSession
        ? (sql
            .exec<{ task_id: string | null }>("SELECT task_id FROM sessions WHERE session_id = ?", senderSession)
            .toArray()[0]?.task_id ?? null)
        : null);
    if (!senderTask && !senderSession) {
      return {
        ok: false,
        code: "sender_required",
        error: "Gönderen belli değil: from_task_id ya da session_id ver."
      };
    }
    const fromLabel = senderTask ?? sessionAddressLabel(senderSession!);
    const toLabel = toSession ? sessionAddressLabel(toSession) : toTask!;
    const question = input.question.trim();
    const id = `msg_${crypto.randomUUID().slice(0, 10)}`;

    sql.exec(
      `INSERT INTO agent_messages (id, from_task_id, to_task_id, from_session_id, to_session_id, question, answer, status, delivered_to_target, delivered_to_sender, created_at, answered_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 'open', 0, 0, ?, NULL)`,
      id,
      fromLabel,
      toLabel,
      senderSession,
      toSession,
      question,
      now
    );
    const rec = sql.exec<AgentMessageRecord>("SELECT * FROM agent_messages WHERE id = ?", id).one();

    await this.postEvent({
      projectId,
      from_session: senderSession ?? fromLabel,
      event_type: "AGENT_QUESTION",
      target_scope: toSession ?? toLabel,
      summary: `[SORU -> ${toLabel}] (${fromLabel}): ${rec.question}`,
      payload: {
        message_id: rec.id,
        from_task_id: rec.from_task_id,
        to_task_id: rec.to_task_id,
        from_session_id: senderSession,
        to_session_id: toSession
      }
    });

    await this.dispatchWake({
      projectId,
      event_type: "AGENT_QUESTION",
      ...(toSession ? { session_id: toSession } : { task_id: toLabel }),
      summary: `Görev '${fromLabel}' soru sordu: ${rec.question}`,
      payload: { message_id: rec.id, from_task_id: rec.from_task_id, ...(toSession ? { session_id: toSession } : {}) }
    });

    return { ok: true, message: rec, target };
  }

  /** Throwing variant for RPC callers that want the record only (REST/MCP use askAgentChecked). */
  async askAgent(input: {
    projectId: string;
    from_task_id?: string;
    to_task_id?: string;
    to_session_id?: string;
    question: string;
    session_id?: string;
  }): Promise<AgentMessageRecord> {
    const res = await this.askAgentChecked(input);
    if (!res.ok) throw new Error(res.error);
    return res.message;
  }

  /** A task is "known" when a task row exists or a session is registered on it. */
  private isKnownTask(taskId: string): boolean {
    const sql = this.ctx.storage.sql;
    return (
      sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?", taskId).one().n > 0 ||
      sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE task_id = ?", taskId).one().n > 0
    );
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

    // The asker is a task, or (sender without a task) the asking session itself.
    const askerIsSession = isSessionAddressLabel(updated.from_task_id) && Boolean(updated.from_session_id);
    const askerScope = askerIsSession ? updated.from_session_id! : updated.from_task_id;

    await this.postEvent({
      projectId,
      from_session: input.session_id ?? updated.to_task_id,
      event_type: "AGENT_REPLY",
      target_scope: askerScope,
      summary: `[YANIT -> ${updated.from_task_id}] (${updated.to_task_id}): ${updated.answer}`,
      payload: {
        message_id: updated.id,
        from_task_id: updated.from_task_id,
        to_task_id: updated.to_task_id,
        from_session_id: updated.from_session_id ?? null,
        to_session_id: updated.to_session_id ?? null
      }
    });

    await this.dispatchWake({
      projectId,
      event_type: "AGENT_REPLY",
      ...(askerIsSession ? { session_id: askerScope } : { task_id: askerScope }),
      summary: `Görev '${updated.to_task_id}' sorunuza yanıt verdi: ${updated.answer}`,
      payload: { message_id: updated.id, ...(askerIsSession ? { session_id: askerScope } : {}) }
    });

    return { ok: true, message: updated };
  }

  /**
   * Hands the caller its unread messages and marks them delivered. Identity is the session id
   * and/or a task id (the caller's, else the one its session registered):
   * - questions: addressed to this session, or to its task without naming another session;
   * - answers: to questions this session asked, or that its task asked.
   */
  async consumePendingAgentMessages(input: {
    projectId: string;
    session_id?: string;
    task_id?: string;
  }): Promise<{ open_questions: AgentMessageRecord[]; answered_questions: AgentMessageRecord[] }> {
    this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    const sessionId = input.session_id?.trim() || null;
    let effectiveTaskId = input.task_id?.trim() || null;
    if (!effectiveTaskId && sessionId) {
      effectiveTaskId =
        sql
          .exec<{ task_id: string | null }>("SELECT task_id FROM sessions WHERE session_id = ?", sessionId)
          .toArray()[0]?.task_id ?? null;
    }
    if (!effectiveTaskId && !sessionId) {
      return { open_questions: [], answered_questions: [] };
    }

    const openQuestions: AgentMessageRecord[] = [];
    if (sessionId) {
      openQuestions.push(
        ...sql
          .exec<AgentMessageRecord>(
            `SELECT * FROM agent_messages
             WHERE to_session_id = ? AND status = 'open' AND delivered_to_target = 0
             ORDER BY created_at ASC`,
            sessionId
          )
          .toArray()
      );
    }
    if (effectiveTaskId) {
      openQuestions.push(
        ...sql
          .exec<AgentMessageRecord>(
            `SELECT * FROM agent_messages
             WHERE to_task_id = ? AND to_session_id IS NULL AND status = 'open' AND delivered_to_target = 0
             ORDER BY created_at ASC`,
            effectiveTaskId
          )
          .toArray()
      );
    }
    openQuestions.sort((a, b) => a.created_at - b.created_at);
    for (const q of openQuestions) {
      sql.exec("UPDATE agent_messages SET delivered_to_target = 1 WHERE id = ?", q.id);
    }

    const answeredById = new Map<string, AgentMessageRecord>();
    if (sessionId) {
      for (const a of sql
        .exec<AgentMessageRecord>(
          `SELECT * FROM agent_messages
           WHERE from_session_id = ? AND status = 'answered' AND delivered_to_sender = 0
           ORDER BY answered_at ASC`,
          sessionId
        )
        .toArray()) {
        answeredById.set(a.id, a);
      }
    }
    if (effectiveTaskId) {
      for (const a of sql
        .exec<AgentMessageRecord>(
          `SELECT * FROM agent_messages
           WHERE from_task_id = ? AND status = 'answered' AND delivered_to_sender = 0
           ORDER BY answered_at ASC`,
          effectiveTaskId
        )
        .toArray()) {
        answeredById.set(a.id, a);
      }
    }
    const answeredQuestions = [...answeredById.values()].sort(
      (a, b) => (a.answered_at ?? a.created_at) - (b.answered_at ?? b.created_at)
    );
    for (const a of answeredQuestions) {
      sql.exec("UPDATE agent_messages SET delivered_to_sender = 1 WHERE id = ?", a.id);
    }

    return { open_questions: openQuestions, answered_questions: answeredQuestions };
  }

  /**
   * The idle-session waker's poll (`POST /hooks/:projectId/wake-check`): what is waiting for this
   * session right now, WITHOUT consuming anything (the agent still gets it through a hook or an
   * MCP result, and a message it already saw stops counting at once). Kept cheap on purpose: a
   * handful of indexed point lookups, no writes, no config parse.
   *
   * - messages count while unread (the delivered flags are the truth, not a cursor);
   * - answers count by answer time, so an old question answered now is new;
   * - events (DEPENDENCY_READY, WAKE_TASK by an agent) count when aimed at this session or its
   *   task, newer than the cursor, not written by the session's own family, WAKE_TASK not by
   *   'system' (those are delivery logs, not requests);
   * - `since` is the waker's cursor in worker time; without one, now - grace is used so the
   *   backlog from before the waker existed stays quiet.
   */
  async peekWakeSignals(input: {
    projectId: string;
    session_id: string;
    task_id?: string;
    since?: number | null;
  }): Promise<WakeSignals> {
    this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const sid = input.session_id.trim();
    const since =
      typeof input.since === "number" && Number.isFinite(input.since) && input.since > 0
        ? Math.min(Math.floor(input.since), now)
        : now - wakeBacklogGraceMs(this.env);
    let taskId = input.task_id?.trim() || null;
    if (!taskId) {
      taskId =
        sql.exec<{ task_id: string | null }>("SELECT task_id FROM sessions WHERE session_id = ?", sid).toArray()[0]
          ?.task_id ?? null;
    }
    const cap = WAKE_POLL_LIST_LIMIT + 1;
    const label = (s: string) => sanitizeAgentText(s, { maxBytes: WAKE_POLL_LABEL_BYTES });
    type Row = { id: string; label: string; created_at: number };

    const questions = new Map<string, Row>();
    for (const r of sql
      .exec<Row>(
        `SELECT id, from_task_id AS label, created_at FROM agent_messages
         WHERE to_session_id = ? AND status = 'open' AND delivered_to_target = 0 AND created_at > ?
           AND (from_session_id IS NULL OR from_session_id != ?)
         ORDER BY created_at ASC LIMIT ?`,
        sid,
        since,
        sid,
        cap
      )
      .toArray()) {
      questions.set(r.id, r);
    }
    if (taskId) {
      for (const r of sql
        .exec<Row>(
          `SELECT id, from_task_id AS label, created_at FROM agent_messages
           WHERE to_task_id = ? AND to_session_id IS NULL AND status = 'open' AND delivered_to_target = 0 AND created_at > ?
             AND (from_session_id IS NULL OR from_session_id != ?)
           ORDER BY created_at ASC LIMIT ?`,
          taskId,
          since,
          sid,
          cap
        )
        .toArray()) {
        questions.set(r.id, r);
      }
    }

    const answers = new Map<string, Row>();
    for (const r of sql
      .exec<Row>(
        `SELECT id, to_task_id AS label, answered_at AS created_at FROM agent_messages
         WHERE from_session_id = ? AND status = 'answered' AND delivered_to_sender = 0 AND answered_at > ?
         ORDER BY answered_at ASC LIMIT ?`,
        sid,
        since,
        cap
      )
      .toArray()) {
      answers.set(r.id, r);
    }
    if (taskId) {
      for (const r of sql
        .exec<Row>(
          `SELECT id, to_task_id AS label, answered_at AS created_at FROM agent_messages
           WHERE from_task_id = ? AND status = 'answered' AND delivered_to_sender = 0 AND answered_at > ?
           ORDER BY answered_at ASC LIMIT ?`,
          taskId,
          since,
          cap
        )
        .toArray()) {
        answers.set(r.id, r);
      }
    }

    const scopes = taskId ? [sid, taskId] : [sid];
    const family = sid.includes("~") ? sid.slice(0, sid.indexOf("~")) : sid;
    const eventRows = sql
      .exec<{ id: string; event_type: string; target_scope: string; from_session: string; created_at: number }>(
        `SELECT id, event_type, target_scope, from_session, created_at FROM events
         WHERE target_scope IN (${scopes.map(() => "?").join(",")})
           AND event_type IN ('DEPENDENCY_READY', 'WAKE_TASK') AND created_at > ?
         ORDER BY created_at ASC LIMIT ?`,
        ...scopes,
        since,
        cap + 10
      )
      .toArray()
      .filter((e) => {
        if (e.event_type === "WAKE_TASK" && e.from_session === "system") return false;
        const from = e.from_session.includes("~") ? e.from_session.slice(0, e.from_session.indexOf("~")) : e.from_session;
        return from !== family;
      });

    const open_questions = [...questions.values()].sort((a, b) => a.created_at - b.created_at);
    const answerList = [...answers.values()].sort((a, b) => a.created_at - b.created_at);
    const more =
      open_questions.length > WAKE_POLL_LIST_LIMIT ||
      answerList.length > WAKE_POLL_LIST_LIMIT ||
      eventRows.length > WAKE_POLL_LIST_LIMIT;
    const q = open_questions.slice(0, WAKE_POLL_LIST_LIMIT).map((r) => ({ id: r.id, from: label(r.label), created_at: r.created_at }));
    const a = answerList.slice(0, WAKE_POLL_LIST_LIMIT).map((r) => ({ id: r.id, from: label(r.label), created_at: r.created_at }));
    const e = eventRows.slice(0, WAKE_POLL_LIST_LIMIT).map((r) => ({
      id: r.id,
      event_type: r.event_type,
      scope: label(r.target_scope),
      created_at: r.created_at
    }));
    const all = [...q, ...a, ...e];
    return {
      ok: true,
      now,
      since,
      total: all.length,
      open_questions: q,
      answers: a,
      events: e,
      more,
      max_created_at: all.reduce((m, x) => Math.max(m, x.created_at), 0)
    };
  }
}

/** Max items per list in a wake poll answer; the rest is reported as `more`. */
export const WAKE_POLL_LIST_LIMIT = 10;
/** Sender labels in a wake poll answer are agent-written: sanitized and cut to this many bytes. */
export const WAKE_POLL_LABEL_BYTES = 48;

/** Who an ask_agent message went to (the reply of askAgentChecked). */
export interface AskAgentTargetInfo {
  kind: "task" | "session";
  /** The task id or the session id the message was addressed to. */
  id: string;
  /** Session targets: the status and age of its last heartbeat, and the task it registered on. */
  session_status?: string;
  task_id?: string | null;
  last_heartbeat_age_sec?: number;
  note?: string;
}

export type AskAgentFailureCode =
  | "target_required"
  | "target_ambiguous"
  | "unknown_session"
  | "sender_required"
  | "self_message";

export type AskAgentResult =
  | { ok: true; message: AgentMessageRecord; target: AskAgentTargetInfo }
  | { ok: false; code: AskAgentFailureCode; error: string };
