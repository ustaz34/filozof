import { BrainBase } from "./base.js";
import {
  type BrainEvent,
  type BrainEventType,
  type ClaimConflictWarning,
  type ClaimSeverity,
  type LandingQueueEntry,
  type MemoryItem,
  type PreEditDecision,
  type RadarSummary,
  type SessionEnvironment,
  type SessionRecord,
  type SymbolClaim,
  matchGlob,
  normalizeRepoPath
} from "@agent-brain/shared";

export class BrainSessions extends BrainBase {
  async registerSession(input: {
    projectId: string;
    session_id?: string;
    environment: SessionEnvironment;
    machine_label?: string;
    branch?: string;
    task_id?: string;
  }): Promise<{
    session: SessionRecord;
    radar: RadarSummary;
    recent_decisions: MemoryItem[];
  }> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const sessionId = input.session_id?.trim() || `sess_${crypto.randomUUID().slice(0, 12)}`;

    this.ctx.storage.sql.exec(
      `INSERT INTO sessions (session_id, task_id, environment, machine_label, branch, status, last_heartbeat, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         task_id = COALESCE(excluded.task_id, sessions.task_id),
         environment = excluded.environment,
         machine_label = COALESCE(excluded.machine_label, sessions.machine_label),
         branch = COALESCE(excluded.branch, sessions.branch),
         status = 'active',
         last_heartbeat = excluded.last_heartbeat`,
      sessionId,
      input.task_id ?? null,
      input.environment,
      input.machine_label ?? null,
      input.branch ?? null,
      now,
      now
    );

    await this.ensureAlarmScheduled();

    const session = this.ctx.storage.sql
      .exec<SessionRecord>("SELECT * FROM sessions WHERE session_id = ?", sessionId)
      .one();

    const radar = await this.getRadar({ projectId });
    const recentDecisions = this.ctx.storage.sql
      .exec<MemoryItem>(
        "SELECT * FROM memory_items WHERE status = 'active' ORDER BY created_at DESC LIMIT 5"
      )
      .toArray();

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "session_registered",
      timestamp: now
    });

    return {
      session,
      radar,
      recent_decisions: recentDecisions
    };
  }

  async getRadar(input?: { projectId?: string; scope?: string }): Promise<RadarSummary> {
    const projectId = this.ensureProjectId(input?.projectId);
    const now = Date.now();
    const scope = input?.scope?.trim();

    const activeSessions = this.ctx.storage.sql
      .exec<SessionRecord>(
        "SELECT * FROM sessions WHERE status = 'active' ORDER BY last_heartbeat DESC"
      )
      .toArray();

    let activeClaims = this.ctx.storage.sql
      .exec<SymbolClaim>(
        "SELECT * FROM symbol_claims WHERE expires_at > ? ORDER BY created_at DESC",
        now
      )
      .toArray();

    let recentEvents = this.ctx.storage.sql
      .exec<BrainEvent>("SELECT * FROM events ORDER BY created_at DESC LIMIT 25")
      .toArray();

    if (scope && scope !== "all") {
      const normScope = normalizeRepoPath(scope);
      activeClaims = activeClaims.filter(
        (c) =>
          c.file_path.startsWith(normScope) ||
          c.session_id === scope ||
          c.task_id === scope
      );
      recentEvents = recentEvents.filter(
        (e) =>
          e.target_scope === "all" ||
          e.target_scope === scope ||
          e.target_scope.startsWith(normScope)
      );
    }

    const landingQueue = this.ctx.storage.sql
      .exec<LandingQueueEntry>(
        "SELECT * FROM landing_queue WHERE status IN ('waiting', 'token_granted') ORDER BY created_at ASC"
      )
      .toArray();

    return {
      project_id: projectId,
      latest_main_sha: this.getMeta("latest_main_sha"),
      active_sessions: activeSessions,
      active_claims: activeClaims,
      recent_events: recentEvents,
      landing_queue: landingQueue,
      generated_at: now
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Symbol Claims & Optimistic Radar / Pre-Edit Check
  // ---------------------------------------------------------------------------

  async claimSymbols(input: {
    projectId: string;
    session_id: string;
    task_id?: string;
    file_path: string;
    symbol_name?: string;
    intent: string;
    severity?: ClaimSeverity;
  }): Promise<{
    claim: SymbolClaim;
    conflicts: ClaimConflictWarning[];
  }> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    const normFile = normalizeRepoPath(input.file_path);
    const symbolName = input.symbol_name?.trim() || "*";
    const severity: ClaimSeverity = input.severity ?? "advisory";
    const expiresAt = now + this.getLeaseTtlMs();

    // Refresh heartbeat if session exists
    this.ctx.storage.sql.exec(
      "UPDATE sessions SET last_heartbeat = ?, status = 'active' WHERE session_id = ?",
      now,
      input.session_id
    );

    // Find overlapping unexpired claims from OTHER sessions
    const otherClaims = this.ctx.storage.sql
      .exec<SymbolClaim & { machine_label: string | null }>(
        `SELECT c.*, s.machine_label
         FROM symbol_claims c
         LEFT JOIN sessions s ON s.session_id = c.session_id
         WHERE c.file_path = ? AND c.session_id != ? AND c.expires_at > ?`,
        normFile,
        input.session_id,
        now
      )
      .toArray();

    const conflicts: ClaimConflictWarning[] = [];
    for (const other of otherClaims) {
      const symbolOverlap =
        other.symbol_name === "*" ||
        symbolName === "*" ||
        other.symbol_name === symbolName;
      if (symbolOverlap) {
        const blocking = other.severity === "breaking_contract";
        conflicts.push({
          claim: {
            id: other.id,
            session_id: other.session_id,
            task_id: other.task_id,
            file_path: other.file_path,
            symbol_name: other.symbol_name,
            intent: other.intent,
            severity: other.severity,
            expires_at: other.expires_at,
            created_at: other.created_at
          },
          owner_machine_label: other.machine_label ?? null,
          blocking,
          message: blocking
            ? `[BLOKLAYICI KONTRAT DEĞİŞİKLİĞİ] Oturum '${other.session_id}' (${other.machine_label ?? "ajan"}) '${normFile}#${other.symbol_name}' üzerinde kırıcı değişiklik yapıyor: "${other.intent}"`
            : `[RADAR UYARISI] Oturum '${other.session_id}' (${other.machine_label ?? "ajan"}) aynı bölgede çalışıyor ('${normFile}#${other.symbol_name}'): "${other.intent}"`
        });
      }
    }

    // Replace existing same session + file + symbol claim or insert new
    const existingOwn = this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM symbol_claims WHERE session_id = ? AND file_path = ? AND symbol_name = ?",
        input.session_id,
        normFile,
        symbolName
      )
      .toArray()[0];

    const claimId = existingOwn?.id ?? `clm_${crypto.randomUUID().slice(0, 12)}`;
    this.ctx.storage.sql.exec(
      `INSERT INTO symbol_claims (id, session_id, task_id, file_path, symbol_name, intent, severity, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         task_id = COALESCE(excluded.task_id, symbol_claims.task_id),
         intent = excluded.intent,
         severity = excluded.severity,
         expires_at = excluded.expires_at`,
      claimId,
      input.session_id,
      input.task_id ?? null,
      normFile,
      symbolName,
      input.intent,
      severity,
      expiresAt,
      now
    );

    await this.ensureAlarmScheduled();

    const claim = this.ctx.storage.sql
      .exec<SymbolClaim>("SELECT * FROM symbol_claims WHERE id = ?", claimId)
      .one();

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "symbol_claimed",
      timestamp: now
    });

    return { claim, conflicts };
  }

  async checkPreEdit(input: {
    projectId: string;
    session_id?: string;
    file_path: string;
    symbol_name?: string;
    override_reason?: string;
  }): Promise<PreEditDecision & { overridden?: boolean }> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const normFile = normalizeRepoPath(input.file_path);
    const symbolName = input.symbol_name?.trim() || "*";
    const callerSession = input.session_id?.trim() || "";

    if (callerSession) {
      this.ctx.storage.sql.exec(
        "UPDATE sessions SET last_heartbeat = ?, status = 'active' WHERE session_id = ?",
        now,
        callerSession
      );
    }

    const activeClaims = this.ctx.storage.sql
      .exec<SymbolClaim>(
        "SELECT * FROM symbol_claims WHERE file_path = ? AND session_id != ? AND expires_at > ?",
        normFile,
        callerSession,
        now
      )
      .toArray();

    const blockingClaims: SymbolClaim[] = [];
    const advisoryNotes: string[] = [];

    for (const c of activeClaims) {
      const overlaps =
        c.symbol_name === "*" || symbolName === "*" || c.symbol_name === symbolName;
      if (!overlaps) continue;

      if (c.severity === "breaking_contract") {
        blockingClaims.push(c);
      } else {
        advisoryNotes.push(
          `Radar: '${c.session_id}' oturumu '${c.file_path}#${c.symbol_name}' üzerinde çalışıyor (Niyet: ${c.intent}).`
        );
      }
    }

    const cfg = this.getStoredConfig();
    const hotAppendOnly = Boolean(
      cfg?.hotAppendOnlyFiles?.some((pat) => matchGlob(pat, normFile))
    );
    if (hotAppendOnly) {
      advisoryNotes.push(
        `Sıcak Dosya Notu: '${normFile}' bir append-only ortak dosyadır; mevcut satırları yeniden sıralamadan yalnızca ekleme yapın.`
      );
    }

    // Transparent escape hatch: if blocked by breaking_contract and caller supplied override_reason,
    // log OVERRIDE_USED transparently to the event board and allow continuation.
    const overrideReason = input.override_reason?.trim();
    if (blockingClaims.length > 0 && overrideReason) {
      await this.postEvent({
        projectId,
        from_session: callerSession || "unknown",
        event_type: "OVERRIDE_USED",
        target_scope: "all",
        summary: `[KAÇIŞ KAPISI] '${callerSession || "ajan"}' oturumu '${normFile}' üzerindeki breaking_contract kilidini aştı. Gerekçe: ${overrideReason}`,
        payload: {
          file_path: normFile,
          override_reason: overrideReason,
          bypassed_claims: blockingClaims.map((c) => c.id)
        }
      });
      advisoryNotes.push(
        `[KAÇIŞ KAPISI KAYDEDİLDİ] breaking_contract kilidi override_reason ile aşıldı: "${overrideReason}"`
      );
      return {
        allowed: true,
        overridden: true,
        blocking_claims: blockingClaims,
        advisory_notes: advisoryNotes,
        hot_append_only: hotAppendOnly
      };
    }

    return {
      allowed: blockingClaims.length === 0,
      blocking_claims: blockingClaims,
      advisory_notes: advisoryNotes,
      hot_append_only: hotAppendOnly
    };
  }

  // ---------------------------------------------------------------------------
  // 3. Structured Event Board
  // ---------------------------------------------------------------------------

  async postEvent(input: {
    projectId: string;
    from_session: string;
    event_type: BrainEventType;
    target_scope?: string;
    summary: string;
    payload?: Record<string, unknown>;
  }): Promise<BrainEvent> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    const id = `evt_${crypto.randomUUID().slice(0, 12)}`;
    const targetScope = input.target_scope?.trim() || "all";
    const payloadJson = input.payload ? JSON.stringify(input.payload) : null;

    this.ctx.storage.sql.exec(
      `INSERT INTO events (id, from_session, target_scope, event_type, summary, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.from_session,
      targetScope,
      input.event_type,
      input.summary,
      payloadJson,
      now
    );

    const event: BrainEvent = {
      id,
      from_session: input.from_session,
      target_scope: targetScope,
      event_type: input.event_type,
      summary: input.summary,
      payload_json: payloadJson,
      created_at: now
    };

    this.broadcastWs({ type: "EVENT", data: event });
    return event;
  }
}
