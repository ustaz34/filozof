import { redactSecrets, say } from "@agent-brain/shared";
import { BrainCodeGraph } from "./code-graph.js";
import { pathInScope, requestBudget, scopeBudget, scopesOverlap, spent, unusableScope } from "./path-scope.js";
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
import { type InboxDeadEnd, NEAR, ackInbox, callerTasks, currentReceiver, familyOf, peekAnswers, peekEvents, peekQuestions } from "./inbox.js";
import { wakeBacklogGraceMs } from "./settings.js";
import type { SaveHandoffInput } from "./handoff.js";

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
/** An asker is told once that a question has had no answer for this long. */
export const SILENT_QUESTION_MS = 24 * 60 * 60 * 1000;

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
      redactSecrets(input.symptom.trim()),
      redactSecrets(input.tried_approach.trim()),
      redactSecrets(input.why_failed.trim()),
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
      summary: say(
        `[BAĞIŞIKLIK] Elenen yol bildirildi (${normPaths.slice(0, 2).join(", ")}): ${rec.symptom}`,
        `[DEAD END] A way that fails was reported (${normPaths.slice(0, 2).join(", ")}): ${rec.symptom}`
      ),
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
    const request = requestBudget();
    const uncompared: DeadEndRecord[] = [];
    const hits = rows.filter((r) => {
      const budget = scopeBudget(request);
      if (parseScopes(r.scope_paths_json).some((p) => scopesOverlap(p, norm, budget))) return true;
      if (spent(budget)) uncompared.push(r);
      return false;
    });
    return [...hits, ...uncompared].slice(0, limit);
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
    const resolution = redactSecrets(input.resolution.trim());
    this.ctx.storage.sql.exec(
      "UPDATE dead_ends SET status = 'resolved', resolution = ?, resolved_at = ?, resolved_by = ? WHERE id = ?",
      resolution,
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
        summary: say(
          `[BAĞIŞIKLIK] Elenen yol çözüldü (${parseScopes(rec.scope_paths_json).slice(0, 2).join(", ")}): ${resolution}`,
          `[DEAD END] No longer a dead end (${parseScopes(rec.scope_paths_json).slice(0, 2).join(", ")}): ${resolution}`
        ),
        payload: { kind: "dead_end_resolved", dead_end_id: rec.id }
      });
    }
    return rec;
  }

  /**
   * Active dead ends relevant to `file_path` (or all, without a path) that this session has not
   * seen yet. Scopes match by exact path, directory prefix or glob in either direction (#41).
   * Marks nothing: the caller acknowledges the ones it showed (ackInbox).
   * `neighbor_paths` lets a caller that already computed the impact radius skip a second BFS.
   */
  async relevantDeadEnds(input: {
    projectId: string;
    session_id: string;
    file_path?: string;
    limit?: number;
    neighbor_paths?: string[];
  }): Promise<InboxDeadEnd[]> {
    const projectId = this.ensureProjectId(input.projectId);
    const limit = input.limit !== undefined ? Math.max(Math.trunc(input.limit), 0) : Number.POSITIVE_INFINITY;
    if (limit === 0) return [];

    const active = this.ctx.storage.sql
      .exec<DeadEndRecord & { near_seen: number }>(
        `SELECT d.*, EXISTS(SELECT 1 FROM dead_end_seen s WHERE s.dead_end_id = d.id || '${NEAR}' AND s.session_id = ?1) AS near_seen FROM dead_ends d
         WHERE d.status = 'active'
           AND NOT EXISTS (SELECT 1 FROM dead_end_seen s WHERE s.dead_end_id = d.id AND s.session_id = ?1)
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

    const matched: InboxDeadEnd[] = [];
    const uncompared: DeadEndRecord[] = [];
    const request = requestBudget();
    for (const { near_seen, ...de } of active) {
      if (matched.length >= limit) break;
      if (input.file_path) {
        const scopes = parseScopes(de.scope_paths_json);
        const budget = scopeBudget(request);
        const norm = normalizeRepoPath(input.file_path);
        // The edited file itself: overlap either way (dead end on "src/db" vs edit of
        // "src/db/x.ts", or dead end on a file inside a directory being edited).
        // Impact neighbours: only when the neighbour lies inside the dead end's scope.
        if (!scopes.some((sp) => scopesOverlap(sp, norm, budget))) {
          const near = scopes.some((sp) => [...matchTargets].some((t) => t !== norm && pathInScope(sp, t, budget)));
          // Seen beside another file, it still has to be said at the file it is about.
          if (near && !near_seen) matched.push({ ...de, near: true });
          else if (!near && spent(budget)) uncompared.push(de);
          continue;
        }
      }
      matched.push(de);
    }
    // Not fully compared: a warning too many is better than one too few, but behind the real ones.
    return [...matched, ...uncompared].slice(0, limit);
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
         WHERE replace(dead_end_id, '${NEAR}', '') NOT IN (SELECT id FROM dead_ends WHERE status = 'active')`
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
          OR ((to_session_id IS NOT NULL OR from_task_id LIKE 'session:%') AND created_at < ?)
          OR created_at < ?`,
      now - ANSWERED_MESSAGE_RETENTION_MS,
      now - OPEN_MESSAGE_RETENTION_MS,
      now - OPEN_MESSAGE_RETENTION_MS,
      // To a task nobody ever opened again.
      now - 6 * OPEN_MESSAGE_RETENTION_MS
    ).rowsWritten;
    this.reportSilentQuestions(now);
    return { dead_end_seen: seen, dead_ends: deadEnds, agent_messages: msgs };
  }

  /** Tells each asker once about a question nobody has answered: it may be waiting for it. */
  private reportSilentQuestions(now: number): void {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<AgentMessageRecord>(
        "SELECT * FROM agent_messages WHERE status = 'open' AND reply_needed = 1 AND silence_noted = 0 AND created_at < ? ORDER BY created_at LIMIT 50",
        now - SILENT_QUESTION_MS
      )
      .toArray();
    for (const m of rows) {
      const seen = m.delivered_to_target ? say("gösterildi ama yanıtlanmadı", "shown but not answered") : say(
        "henüz gösterilmedi (oturum kapalı ya da görev sahipsiz olabilir)",
        "not shown yet (the session may be closed, or nobody has the task)"
      );
      sql.exec(
        "INSERT INTO events (id, from_session, target_scope, event_type, summary, payload_json, created_at) VALUES (?, 'system', ?, 'INFO', ?, NULL, ?)",
        `evt_${crypto.randomUUID().slice(0, 12)}`,
        m.from_session_id ? currentReceiver(sql, m.from_session_id) : m.from_task_id,
        say(
          `Sorduğun soru ${Math.round((now - m.created_at) / 3_600_000)} saattir yanıtsız: ${m.id}, hedef ${m.to_task_id}; ${seen}. Yanıtı bekleme: kendin karar ver ya da kullanıcıya sor. Soru: "${m.question.slice(0, 200)}"`,
          `Your question has been waiting for ${Math.round((now - m.created_at) / 3_600_000)} h: ${m.id}, to ${m.to_task_id}; ${seen}. Do not wait for the answer: decide yourself or ask the user. Question: "${m.question.slice(0, 200)}"`
        ),
        now
      );
      sql.exec("UPDATE agent_messages SET silence_noted = 1 WHERE id = ?", m.id);
    }
  }

  /**
   * Also keeps the ways a handoff rules out as dead ends of the files they name, so whoever edits
   * those files is warned, not only the session that reads the handoff.
   */
  override async saveHandoffChecked(input: SaveHandoffInput) {
    const res = await super.saveHandoffChecked(input);
    if (!res.ok || res.saved.skipped) return res;
    const sql = this.ctx.storage.sql;
    let entries: string[] = [];
    try {
      const snap = JSON.parse(res.saved.task.handoff_snapshot_json ?? "{}") as { dead_ends_do_not_repeat?: string[] };
      entries = (snap.dead_ends_do_not_repeat ?? []).map((e) => redactSecrets(e.trim())).filter(Boolean);
    } catch {
      // unreadable snapshot: nothing to take from it
    }
    for (const entry of entries.slice(0, 20)) {
      const named = [...new Set(entry.match(/[\w.@()[\]-]+(?:\/[\w.@()[\]-]+)+/g) ?? [])].map((p) => normalizeRepoPath(p.replace(/[.)\]]+$/, "")));
      const files = named
        .slice(0, 10)
        .filter((p) => sql.exec("SELECT 1 FROM code_nodes WHERE node_id = ?", `file:${p}`).toArray().length > 0);
      if (files.length === 0) continue;
      if (sql.exec("SELECT 1 FROM dead_ends WHERE tried_approach = ? LIMIT 1", entry).toArray().length > 0) continue;
      await this.reportDeadEnd({
        projectId: input.projectId,
        task_id: input.task_id,
        session_id: input.session_id,
        scope_paths: files,
        symptom: say(`'${input.task_id}' görevinin devir notu`, `handoff note of task '${input.task_id}'`),
        tried_approach: entry,
        why_failed: say("Devir notunda 'tekrar deneme' diye yazıldı.", "The handoff note says: do not try again.")
      });
    }
    return res;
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
    /** false: information only. Shown once, never reminded, no answer expected. */
    reply_needed?: boolean;
  }): Promise<AskAgentResult> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    const senderSession = input.session_id?.trim() || null;
    const explicitSession = input.to_session_id?.trim() || null;
    const explicitTask = input.to_task_id?.trim() || null;

    if (!explicitSession && !explicitTask) {
      return { ok: false, code: "target_required", error: say(
        "Hedef gerekli: to_task_id (görev) ya da to_session_id (oturum).",
        "A recipient is required: to_task_id (a task) or to_session_id (a session)."
      ) };
    }
    if (explicitSession && explicitTask) {
      return {
        ok: false,
        code: "target_ambiguous",
        error: say(
          "to_task_id ve to_session_id birlikte verilemez: göreve mi, tek bir oturuma mı yazıyorsun?",
          "to_task_id and to_session_id cannot go together: are you writing to a task or to one session?"
        )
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
    const asked = toSession;
    if (toSession) {
      toSession = currentReceiver(sql, toSession);
      if (senderSession && senderSession === toSession) {
        return { ok: false, code: "self_message", error: say("Kendi oturumuna soru gönderemezsin.", "You cannot send a question to your own session.") };
      }
      const row = sql
        .exec<SessionRecord>("SELECT * FROM sessions WHERE session_id = ?", toSession)
        .toArray()[0];
      if (!row) {
        return {
          ok: false,
          code: "unknown_session",
          error: say(
            `Oturum bulunamadı: '${toSession}'. Kayıtlı oturumları list_sessions aracıyla gör.`,
            `Session not found: '${toSession}'. The list_sessions tool shows the known sessions.`
          )
        };
      }
      const ageSec = Math.max(0, Math.round((now - row.last_heartbeat) / 1000));
      target = {
        kind: "session",
        id: toSession,
        session_status: row.status,
        task_id: row.task_id,
        last_heartbeat_age_sec: ageSec,
        ...(toSession !== asked
          ? { note: say(
            `'${asked}' artık çalışmıyor; mesaj işini sürdüren '${toSession}' oturumuna gitti.`,
            `'${asked}' no longer runs; the message went to session '${toSession}', which goes on with its work.`
          ) }
          : row.status === "closed"
            ? { note: say(
              "Hedef oturum KAPALI: biri onu yeniden açana kadar mesajı görmez. Yanıtı bekleme; iş göreve aitse to_task_id ile yaz (devralan oturum görür).",
              "That session is CLOSED: nobody sees the message until somebody opens it again. Do not wait for an answer; if it is about a task, write to to_task_id (whoever takes the task over will see it)."
            ) }
            : row.status !== "active"
              ? {
                  note:
                    say(
                      "Hedef oturum boşta: mesaj bir sonraki adımında teslim edilir " +
                    "(oturumda uyandırıcı kuruluysa — trunkmates init — kısa sürede uyandırılır).",
                      "That session is idle: it gets the message at its next step (soon, if the session has the waker that trunkmates init installs)."
                    )
                }
              : {})
      };
    } else {
      target = {
        kind: "task",
        id: toTask!,
        ...(this.isKnownTask(toTask!) ? {} : { note: say(
          `'${toTask}' adlı bir görev yok: biri bu adla görev açana kadar mesajı kimse görmez. Kimlikleri list_sessions ve get_radar verir.`,
          `There is no task named '${toTask}': nobody sees the message until somebody opens a task with that name. list_sessions and get_radar give the ids.`
        ) })
      };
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
        error: say("Gönderen belli değil: from_task_id ya da session_id ver.", "The sender is unknown: pass from_task_id or session_id.")
      };
    }
    const fromLabel = senderTask ?? sessionAddressLabel(senderSession!);
    const toLabel = toSession ? sessionAddressLabel(toSession) : toTask!;
    const question = redactSecrets(input.question.trim());
    const id = `msg_${crypto.randomUUID().slice(0, 10)}`;

    sql.exec(
      `INSERT INTO agent_messages (id, from_task_id, to_task_id, from_session_id, to_session_id, question, answer, status, delivered_to_target, delivered_to_sender, created_at, answered_at, reply_needed)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 'open', 0, 0, ?, NULL, ?)`,
      id,
      fromLabel,
      toLabel,
      senderSession,
      toSession,
      question,
      now,
      input.reply_needed === false ? 0 : 1
    );
    const rec = sql.exec<AgentMessageRecord>("SELECT * FROM agent_messages WHERE id = ?", id).one();

    await this.postEvent({
      projectId,
      from_session: senderSession ?? fromLabel,
      event_type: "AGENT_QUESTION",
      target_scope: toSession ?? toLabel,
      summary: `[${say("SORU", "QUESTION")} -> ${toLabel}] (${fromLabel}): ${rec.question}`,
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
      summary: say(`Görev '${fromLabel}' soru sordu: ${rec.question}`, `Task '${fromLabel}' asked a question: ${rec.question}`),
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
      return { ok: false, error: say(`Mesaj bulunamadı: '${input.message_id}'`, `Message not found: '${input.message_id}'`) };
    }
    const replier = input.session_id?.trim() || null;
    if (existing.status === "answered" && existing.answer !== null) {
      // A second answer would silently replace the first, which the asker may already have acted on.
      return {
        ok: false,
        error: say(
          `Bu soru zaten yanıtlandı (${existing.id}): "${sanitizeAgentText(existing.answer, { maxBytes: 500 })}". Eklemek istediğin varsa ask_agent ile yeni mesaj gönder.`,
          `This question is already answered (${existing.id}): "${sanitizeAgentText(existing.answer, { maxBytes: 500 })}". To add something, send a new message with ask_agent.`
        )
      };
    }
    if (existing.to_session_id && replier && familyOf(replier) !== familyOf(existing.to_session_id)) {
      return { ok: false, error: say(
        `Bu soru '${existing.to_session_id}' oturumuna soruldu; onun yerine yanıtlanamaz.`,
        `This question went to session '${existing.to_session_id}'; nobody else can answer it.`
      ) };
    }

    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE agent_messages
       SET answer = ?, status = 'answered', answered_at = ?, answered_by_session = ?, delivered_to_target = 1, delivered_to_sender = 0
       WHERE id = ?`,
      redactSecrets(input.answer.trim()),
      now,
      replier,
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
      summary: say(
        `[YANIT -> ${updated.from_task_id}] (${updated.to_task_id}): ${updated.answer}`,
        `[ANSWER -> ${updated.from_task_id}] (${updated.to_task_id}): ${updated.answer}`
      ),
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
      summary: say(`Görev '${updated.to_task_id}' sorunuza yanıt verdi: ${updated.answer}`, `Task '${updated.to_task_id}' answered your question: ${updated.answer}`),
      payload: { message_id: updated.id, ...(askerIsSession ? { session_id: askerScope } : {}) }
    });

    return { ok: true, message: updated };
  }

  /** Peek + acknowledge in one step, for callers that certainly show what they get. */
  async consumePendingAgentMessages(input: {
    projectId: string;
    session_id?: string;
    task_id?: string;
  }): Promise<{ open_questions: AgentMessageRecord[]; answered_questions: AgentMessageRecord[] }> {
    this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    const sid = input.session_id?.trim() || null;
    const tasks = callerTasks(sql, sid, input.task_id?.trim() || null);
    const open_questions = peekQuestions(sql, sid, tasks);
    const answered_questions = peekAnswers(sql, sid, tasks);
    ackInbox(sql, sid, tasks, { questions: open_questions.map((q) => q.id), answers: answered_questions.map((a) => a.id) });
    return { open_questions, answered_questions };
  }

  /** One message with its full text, for a party of it; without an id, what is open for or by the caller. */
  async getMessages(input: { projectId: string; session_id: string; message_id?: string }): Promise<AgentMessageRecord[]> {
    this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    const sid = input.session_id.trim();
    const tasks = callerTasks(sql, sid, null);
    const inTasks = tasks.length ? tasks.map(() => "?").join(",") : "NULL";
    return sql
      .exec<AgentMessageRecord>(
        `SELECT * FROM agent_messages
         WHERE ${input.message_id ? "id = ?" : "status = ?"}
           AND (to_session_id = ? OR from_session_id = ? OR (to_session_id IS NULL AND to_task_id IN (${inTasks})) OR from_task_id IN (${inTasks}))
         ORDER BY created_at DESC LIMIT 20`,
        input.message_id ?? "open",
        sid,
        sid,
        ...tasks,
        ...tasks
      )
      .toArray();
  }

  /**
   * The idle-session waker's poll (`POST /hooks/:projectId/wake-check`): what is waiting for this
   * session right now. Read-only and cheap: a handful of indexed lookups, no config parse, no
   * heartbeat. It uses the same lookups as the hooks, so an item stops counting once it was shown.
   *
   * - events count only when they ask for attention (DEPENDENCY_READY, WAKE_TASK by an agent);
   * - `all` (current waker): everything unread, however old. The waker remembers what it already
   *   woke for, so an item missed while the machine slept still wakes the session;
   * - `since` (wakers installed before): only items newer than the cursor, in worker time; without
   *   a cursor, now - grace.
   */
  async peekWakeSignals(input: {
    projectId: string;
    session_id: string;
    task_id?: string;
    since?: number | null;
    all?: boolean;
  }): Promise<WakeSignals> {
    this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const sid = input.session_id.trim();
    const since = input.all
      ? 0
      : typeof input.since === "number" && Number.isFinite(input.since) && input.since > 0
        ? Math.min(Math.floor(input.since), now)
        : now - wakeBacklogGraceMs(this.env);
    const tasks = callerTasks(sql, sid, input.task_id?.trim() || null);
    const label = (s: string) => sanitizeAgentText(s, { maxBytes: WAKE_POLL_LABEL_BYTES });
    const fresh = <T extends { created_at: number }>(items: T[]) => items.filter((x) => x.created_at > since);

    const q = fresh(peekQuestions(sql, sid, tasks, { now }).map((m) => ({ id: m.id, from: label(m.from_task_id), created_at: m.created_at })));
    const a = fresh(
      peekAnswers(sql, sid, tasks).map((m) => ({ id: m.id, from: label(m.to_task_id), created_at: m.answered_at ?? m.created_at }))
    );
    const e = fresh(
      peekEvents(sql, sid, tasks, WAKE_EVENT_TYPES).map((x) => ({
        id: x.id,
        event_type: x.event_type,
        scope: label(x.target_scope),
        created_at: x.created_at
      }))
    );
    const lists = [q, a, e];
    const more = lists.some((l) => l.length > WAKE_POLL_LIST_LIMIT);
    for (const l of lists) l.length = Math.min(l.length, WAKE_POLL_LIST_LIMIT);
    return {
      ok: true,
      now,
      since,
      total: q.length + a.length + e.length,
      open_questions: q,
      answers: a,
      events: e,
      more,
      max_created_at: [...q, ...a, ...e].reduce((m, x) => Math.max(m, x.created_at), 0)
    };
  }
}

/** Events that wake an idle session; the others are shown at its next step. */
const WAKE_EVENT_TYPES = ["DEPENDENCY_READY", "WAKE_TASK"];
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
