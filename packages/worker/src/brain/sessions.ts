import { BrainBase } from "./base.js";
import {
  type BrainEvent,
  type BrainEventType,
  type ClaimConflictWarning,
  type ClaimSeverity,
  type LandingQueueEntry,
  type MemoryItem,
  type OpenTaskSummary,
  type PreEditDecision,
  type RadarSummary,
  type SessionEnvironment,
  type SessionListItem,
  type SessionRecord,
  type SymbolClaim,
  type TaskStatus,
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
      open_tasks: this.listOpenTasks(activeSessions),
      code_map_sha: this.getMeta("code_map_sha"),
      generated_at: now
    };
  }

  /**
   * Registered sessions with the ids ask_agent(to_session_id) needs. Unlike the radar (which lists
   * only 'active' sessions) this keeps 'idle' ones: a session waiting for its user between turns
   * turns 'idle' after one lease TTL without a heartbeat, and it can still be written to (the
   * message reaches it on its next step, or at once when its waker runs). Newest heartbeat first;
   * sub-agent sessions (`<session>~<agent>`) are left out unless asked for.
   */
  async listSessions(input?: {
    projectId?: string;
    status?: "active" | "idle" | "all";
    include_subagents?: boolean;
    limit?: number;
  }): Promise<{ now: number; count: number; lease_ttl_sec: number; sessions: SessionListItem[] }> {
    if (input?.projectId) this.ensureProjectId(input.projectId);
    const now = Date.now();
    const limit = Math.min(Math.max(Math.trunc(input?.limit ?? 30), 1), 100);
    const where: string[] = [];
    const params: unknown[] = [];
    if (input?.status === "active" || input?.status === "idle") {
      where.push("status = ?");
      params.push(input.status);
    }
    if (!input?.include_subagents) where.push("session_id NOT LIKE '%~%'");
    const rows = this.ctx.storage.sql
      .exec<SessionRecord>(
        `SELECT * FROM sessions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY last_heartbeat DESC LIMIT ?`,
        ...params,
        limit
      )
      .toArray();
    const sessions: SessionListItem[] = rows.map((r) => ({
      session_id: r.session_id,
      task_id: r.task_id,
      machine_label: r.machine_label,
      branch: r.branch,
      environment: r.environment,
      status: r.status,
      last_heartbeat: r.last_heartbeat,
      heartbeat_age_sec: Math.max(0, Math.round((now - r.last_heartbeat) / 1000))
    }));
    return { now, count: sessions.length, lease_ttl_sec: Math.round(this.getLeaseTtlMs() / 1000), sessions };
  }

  /** Unfinished tasks without a live owner (see RadarSummary.open_tasks). */
  listOpenTasks(activeSessions: SessionRecord[], limit = 20): OpenTaskSummary[] {
    const active = new Set(activeSessions.map((s) => s.session_id));
    const rows = this.ctx.storage.sql
      .exec<{
        task_id: string;
        title: string;
        status: TaskStatus;
        owner_session_id: string | null;
        depends_on_json: string | null;
        updated_at: number;
      }>(
        "SELECT task_id, title, status, owner_session_id, depends_on_json, updated_at FROM tasks WHERE status NOT IN ('landed', 'ready_to_land') ORDER BY updated_at DESC LIMIT 500"
      )
      .toArray();
    const landed = new Set(
      this.ctx.storage.sql
        .exec<{ task_id: string }>("SELECT task_id FROM tasks WHERE status = 'landed'")
        .toArray()
        .map((r) => r.task_id)
    );
    const out: OpenTaskSummary[] = [];
    for (const r of rows) {
      const orphan =
        r.status === "queued" || r.status === "paused" || !r.owner_session_id || !active.has(r.owner_session_id);
      if (!orphan) continue;
      let deps: string[] = [];
      try {
        const parsed: unknown = JSON.parse(r.depends_on_json ?? "[]");
        if (Array.isArray(parsed)) deps = parsed.filter((d): d is string => typeof d === "string");
      } catch {
        deps = [];
      }
      out.push({
        task_id: r.task_id,
        title: r.title,
        status: r.status,
        owner_session_id: r.owner_session_id,
        waiting_on: deps.filter((d) => !landed.has(d)),
        updated_at: r.updated_at
      });
      if (out.length >= limit) break;
    }
    return out;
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
    this.extendSessionClaims(input.session_id, now);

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
  }): Promise<PreEditDecision & { overridden?: boolean; denied?: PreEditDenial[]; deny_message?: string }> {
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
      this.extendSessionClaims(callerSession, now);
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

    // Per-session bypass recorded by overrideClaim (#22): honoured only while unexpired and only
    // for the very claims that were bypassed; a new blocking claim needs a new override.
    if (blockingClaims.length > 0 && callerSession) {
      const bypass = this.findActiveBypass(callerSession, normFile, symbolName, blockingClaims, now);
      if (bypass) {
        advisoryNotes.push(
          `[KAÇIŞ KAPISI ETKİN] '${normFile}' üzerindeki breaking_contract kilidi bu oturum için daha önce gerekçeyle aşıldı: "${bypass.reason}"`
        );
        return {
          allowed: true,
          overridden: true,
          blocking_claims: blockingClaims,
          advisory_notes: advisoryNotes,
          hot_append_only: hotAppendOnly
        };
      }
    }

    if (blockingClaims.length > 0) {
      const labels = new Map(
        this.ctx.storage.sql
          .exec<{ session_id: string; machine_label: string | null }>(
            `SELECT session_id, machine_label FROM sessions WHERE session_id IN (${blockingClaims.map(() => "?").join(",")})`,
            ...blockingClaims.map((c) => c.session_id)
          )
          .toArray()
          .map((r) => [r.session_id, r.machine_label] as const)
      );
      const denied: PreEditDenial[] = blockingClaims.map((c) => ({
        claim_id: c.id,
        holder_session_id: c.session_id,
        holder_machine_label: labels.get(c.session_id) ?? null,
        holder_task_id: c.task_id ?? null,
        file_path: c.file_path,
        symbol_name: c.symbol_name ?? "*",
        intent: c.intent,
        expires_at: c.expires_at
      }));
      const holders = denied
        .map(
          (d) =>
            `'${d.holder_session_id}' (${d.holder_machine_label ?? "ajan"}) '${d.file_path}#${d.symbol_name}' kilidini ${new Date(d.expires_at).toISOString()} tarihine kadar tutuyor`
        )
        .join("; ");
      return {
        allowed: false,
        blocking_claims: blockingClaims,
        advisory_notes: advisoryNotes,
        hot_append_only: hotAppendOnly,
        denied,
        deny_message:
          `[KİLİTLİ] ${holders}. Sahibi çöktüyse veya işi bittiyse: sahibi \`release_claims\` ile bırakabilir; ` +
          `siz de gerekçe yazarak \`override_claim\` (file_path, reason) ile geçebilirsiniz (OVERRIDE_USED olarak herkese kaydedilir).`
      };
    }

    return {
      allowed: true,
      blocking_claims: blockingClaims,
      advisory_notes: advisoryNotes,
      hot_append_only: hotAppendOnly
    };
  }

  /** Heartbeat keeps a live session's own claims alive (#22): expiry moves to now + lease TTL. */
  protected extendSessionClaims(sessionId: string, now = Date.now()): void {
    this.ctx.storage.sql.exec(
      "UPDATE symbol_claims SET expires_at = MAX(expires_at, ?) WHERE session_id = ? AND expires_at > ?",
      now + this.getLeaseTtlMs(),
      sessionId,
      now
    );
  }

  protected findActiveBypass(
    sessionId: string,
    normFile: string,
    symbolName: string,
    blockingClaims: SymbolClaim[],
    now: number
  ): { reason: string } | null {
    const rows = this.ctx.storage.sql
      .exec<{ symbol_name: string; bypassed_claim_ids_json: string; reason: string }>(
        "SELECT symbol_name, bypassed_claim_ids_json, reason FROM claim_overrides WHERE session_id = ? AND file_path = ? AND expires_at > ? ORDER BY created_at DESC",
        sessionId,
        normFile,
        now
      )
      .toArray();
    for (const row of rows) {
      if (row.symbol_name !== "*" && symbolName !== "*" && row.symbol_name !== symbolName) continue;
      if (row.symbol_name !== "*" && symbolName === "*") continue;
      let ids: string[] = [];
      try {
        ids = JSON.parse(row.bypassed_claim_ids_json) as string[];
      } catch {
        ids = [];
      }
      if (blockingClaims.every((c) => ids.includes(c.id))) return { reason: row.reason };
    }
    return null;
  }

  /**
   * Releases the caller's own claims (#22): all of them, or one file, or one file#symbol.
   * Only the holder's session can release; others use overrideClaim.
   */
  async releaseClaims(input: {
    projectId: string;
    session_id: string;
    file_path?: string;
    symbol_name?: string;
  }): Promise<{ ok: true; released: number; claim_ids: string[] }> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    const where: string[] = ["session_id = ?"];
    const params: unknown[] = [input.session_id];
    if (input.file_path) {
      where.push("file_path = ?");
      params.push(normalizeRepoPath(input.file_path));
      if (input.symbol_name?.trim()) {
        where.push("symbol_name = ?");
        params.push(input.symbol_name.trim());
      }
    }
    const ids = this.ctx.storage.sql
      .exec<{ id: string }>(`SELECT id FROM symbol_claims WHERE ${where.join(" AND ")}`, ...params)
      .toArray()
      .map((r) => r.id);
    if (ids.length > 0) {
      this.ctx.storage.sql.exec(`DELETE FROM symbol_claims WHERE ${where.join(" AND ")}`, ...params);
      this.broadcastWs({ type: "STATE_CHANGED", reason: "claims_released", timestamp: now });
    }
    return { ok: true, released: ids.length, claim_ids: ids };
  }

  /**
   * Logged escape hatch for a blocking (breaking_contract) claim held by another session (#22):
   * posts OVERRIDE_USED and stores a per-session bypass that checkPreEdit honours for the bypassed
   * claims until it expires (one lease TTL). The holder's claim itself is left in place.
   */
  async overrideClaim(input: {
    projectId: string;
    session_id: string;
    file_path: string;
    symbol_name?: string;
    reason: string;
  }): Promise<
    | { ok: true; override_id: string; bypassed_claims: SymbolClaim[]; expires_at: number }
    | { ok: false; code: "nothing_to_override" | "reason_required"; error: string }
  > {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const reason = input.reason?.trim() ?? "";
    if (!reason) {
      return { ok: false, code: "reason_required", error: "Kilidi geçmek için gerekçe (reason) zorunludur." };
    }
    const normFile = normalizeRepoPath(input.file_path);
    const symbolName = input.symbol_name?.trim() || "*";
    const blocking = this.ctx.storage.sql
      .exec<SymbolClaim>(
        "SELECT * FROM symbol_claims WHERE file_path = ? AND session_id != ? AND expires_at > ? AND severity = 'breaking_contract'",
        normFile,
        input.session_id,
        now
      )
      .toArray()
      .filter((c) => c.symbol_name === "*" || symbolName === "*" || c.symbol_name === symbolName);
    if (blocking.length === 0) {
      return {
        ok: false,
        code: "nothing_to_override",
        error: `'${normFile}' üzerinde geçilecek etkin bir breaking_contract kilidi yok.`
      };
    }
    const id = `ovr_${crypto.randomUUID().slice(0, 12)}`;
    const expiresAt = now + this.getLeaseTtlMs();
    this.ctx.storage.sql.exec(
      `INSERT INTO claim_overrides (id, session_id, file_path, symbol_name, bypassed_claim_ids_json, reason, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.session_id,
      normFile,
      symbolName,
      JSON.stringify(blocking.map((c) => c.id)),
      reason.slice(0, 500),
      expiresAt,
      now
    );
    await this.postEvent({
      projectId,
      from_session: input.session_id,
      event_type: "OVERRIDE_USED",
      target_scope: "all",
      summary: `[KAÇIŞ KAPISI] '${input.session_id}' oturumu '${normFile}#${symbolName}' üzerindeki breaking_contract kilidini aştı (sahipler: ${[...new Set(blocking.map((c) => c.session_id))].join(", ")}). Gerekçe: ${reason.slice(0, 500)}`,
      payload: {
        file_path: normFile,
        symbol_name: symbolName,
        override_reason: reason.slice(0, 500),
        bypassed_claims: blocking.map((c) => c.id),
        expires_at: expiresAt
      }
    });
    await this.ensureAlarmScheduled();
    return { ok: true, override_id: id, bypassed_claims: blocking, expires_at: expiresAt };
  }

  /**
   * Real end of a session (Claude Code SessionEnd, #23): the session goes idle, its claims and
   * bypasses are released, and tasks it owns that are in progress are paused (paused_reason
   * 'session_end', so they can be resumed by anyone and are restored by the owner's next turn).
   */
  async endSession(input: {
    projectId: string;
    session_id: string;
    reason?: string;
  }): Promise<{ ok: true; found: boolean; released_claims: number; paused_tasks: string[] }> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    const found =
      this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE session_id = ?", input.session_id)
        .one().n > 0;
    this.ctx.storage.sql.exec(
      "UPDATE sessions SET status = 'idle', last_heartbeat = ? WHERE session_id = ? AND status = 'active'",
      now,
      input.session_id
    );
    const released =
      this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM symbol_claims WHERE session_id = ?", input.session_id)
        .one().n ?? 0;
    this.ctx.storage.sql.exec("DELETE FROM symbol_claims WHERE session_id = ?", input.session_id);
    this.ctx.storage.sql.exec("DELETE FROM claim_overrides WHERE session_id = ?", input.session_id);
    const paused = this.ctx.storage.sql
      .exec<{ task_id: string }>(
        "SELECT task_id FROM tasks WHERE owner_session_id = ? AND status = 'in_progress'",
        input.session_id
      )
      .toArray()
      .map((r) => r.task_id);
    if (paused.length > 0) {
      this.ctx.storage.sql.exec(
        "UPDATE tasks SET status = 'paused', paused_reason = 'session_end', updated_at = ? WHERE owner_session_id = ? AND status = 'in_progress'",
        now,
        input.session_id
      );
    }
    this.broadcastWs({ type: "STATE_CHANGED", reason: "session_ended", timestamp: now });
    return { ok: true, found, released_claims: released, paused_tasks: paused };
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

/** One blocking claim behind a denied pre-edit check (#22). */
export interface PreEditDenial {
  claim_id: string;
  holder_session_id: string;
  holder_machine_label: string | null;
  holder_task_id: string | null;
  file_path: string;
  symbol_name: string;
  intent: string;
  expires_at: number;
}
