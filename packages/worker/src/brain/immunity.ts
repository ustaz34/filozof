import { BrainCodeGraph } from "./code-graph.js";
import {
  type AgentMessageRecord,
  type DeadEndRecord,
  type DeadEndStatus,
  matchGlob,
  normalizeRepoPath
} from "@agent-brain/shared";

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
  }): Promise<DeadEndRecord[]> {
    if (input?.projectId) this.ensureProjectId(input.projectId);
    let rows = this.ctx.storage.sql
      .exec<DeadEndRecord>("SELECT * FROM dead_ends ORDER BY created_at DESC LIMIT 100")
      .toArray();
    if (input?.status) {
      rows = rows.filter((r) => r.status === input.status);
    }
    if (input?.file_path) {
      const norm = normalizeRepoPath(input.file_path);
      rows = rows.filter((r) => {
        try {
          const paths = JSON.parse(r.scope_paths_json) as string[];
          return paths.some((p) => p === norm || matchGlob(p, norm));
        } catch {
          return false;
        }
      });
    }
    return rows;
  }

  async consumeRelevantDeadEnds(input: {
    projectId: string;
    session_id: string;
    file_path?: string;
  }): Promise<DeadEndRecord[]> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();

    const active = this.ctx.storage.sql
      .exec<DeadEndRecord>("SELECT * FROM dead_ends WHERE status = 'active' ORDER BY created_at DESC")
      .toArray();
    if (active.length === 0) return [];

    const seenRows = this.ctx.storage.sql
      .exec<{ dead_end_id: string }>(
        "SELECT dead_end_id FROM dead_end_seen WHERE session_id = ?",
        input.session_id
      )
      .toArray();
    const seenSet = new Set(seenRows.map((r) => r.dead_end_id));

    const matchTargets = new Set<string>();
    if (input.file_path) {
      const norm = normalizeRepoPath(input.file_path);
      matchTargets.add(norm);
      const impact = await this.getImpactRadius({ projectId, file_path: norm, depth: 1 });
      for (const nb of impact.direct_neighbors) {
        matchTargets.add(normalizeRepoPath(nb));
      }
    }

    const matched: DeadEndRecord[] = [];
    for (const de of active) {
      if (seenSet.has(de.id)) continue;
      if (input.file_path) {
        let scopes: string[] = [];
        try {
          scopes = JSON.parse(de.scope_paths_json) as string[];
        } catch {
          scopes = [];
        }
        const overlaps = scopes.some((sp) => {
          const normSp = normalizeRepoPath(sp);
          for (const t of matchTargets) {
            if (normSp === t || matchGlob(normSp, t)) return true;
          }
          return false;
        });
        if (!overlaps) continue;
      }

      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO dead_end_seen (dead_end_id, session_id, seen_at) VALUES (?, ?, ?)",
        de.id,
        input.session_id,
        now
      );
      matched.push(de);
    }

    return matched;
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
