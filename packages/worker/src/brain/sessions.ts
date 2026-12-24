import { releaseDeploys } from "./deploys.js";
import { familyOf } from "./inbox.js";
import { redactSecrets, redactSecretsDeep, say } from "@agent-brain/shared";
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

/** An owner without a heartbeat for this long is treated as gone. */
export const OWNER_GONE_MS = 24 * 60 * 60 * 1000;

export class BrainSessions extends BrainBase {
  /** A task is "known" when a task row exists or a session is registered on it. */
  protected isKnownTask(taskId: string): boolean {
    const has = (query: string) => this.ctx.storage.sql.exec(query, taskId).toArray().length > 0;
    return has("SELECT 1 FROM tasks WHERE task_id = ? LIMIT 1") || has("SELECT 1 FROM sessions WHERE task_id = ? LIMIT 1");
  }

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
    note?: string;
  }> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const sessionId = input.session_id?.trim() || `sess_${crypto.randomUUID().slice(0, 12)}`;
    const owner = input.task_id ? this.otherLiveOwner(input.task_id, sessionId, now) : null;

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
      redactSecrets(input.machine_label ?? "") || null,
      redactSecrets(input.branch ?? "") || null,
      now,
      now
    );

    // A session row is pruned after some idle days; a session resumed later finds its task again.
    if (!sessionId.includes("~")) {
      this.ctx.storage.sql.exec(
        `UPDATE sessions SET task_id = (SELECT task_id FROM tasks WHERE owner_session_id = ?1 AND status != 'landed'
                                        ORDER BY updated_at DESC LIMIT 1)
         WHERE session_id = ?1 AND task_id IS NULL`,
        sessionId
      );
    }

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
      recent_decisions: recentDecisions,
      ...(owner ? { note: say(
        `'${input.task_id}' görevi şu an '${owner}' oturumunda. Artık göreve yazılanları sen de görürsün; sahibi değilsin. Devralmak için resume_task.`,
        `Task '${input.task_id}' is with session '${owner}' now. From here on you also see what is written to the task; you do not own it. resume_task takes it over.`
      ) } : {})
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
      .exec<BrainEvent & { one: number }>(
        `SELECT e.*, EXISTS(SELECT 1 FROM sessions WHERE session_id = e.target_scope) OR EXISTS(SELECT 1 FROM tasks WHERE task_id = e.target_scope) AS one
         FROM events e ORDER BY e.created_at DESC LIMIT 25`
      )
      .toArray()
      .map(({ one, ...e }) => (one ? { ...e, addressed: true as const } : e));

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

  /** Unfinished tasks nobody is working on right now (see OpenTaskSummary for the two marks). */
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
        paused_reason: string | null;
        owner_status: string | null;
        owner_seen: number | null;
      }>(
        `SELECT t.task_id, t.title, t.status, t.owner_session_id, t.depends_on_json, t.updated_at, t.paused_reason,
                s.status AS owner_status, s.last_heartbeat AS owner_seen
         FROM (SELECT * FROM tasks WHERE status NOT IN ('landed', 'ready_to_land') ORDER BY auto_session ASC, updated_at DESC LIMIT 500) t
         LEFT JOIN sessions s ON s.session_id = t.owner_session_id
         ORDER BY t.auto_session ASC, t.updated_at DESC`
      )
      .toArray();
    // Finished tasks and touched files only grow in number: looked up one by one, never listed.
    const has = (query: string, id: string) => this.ctx.storage.sql.exec(query, id).toArray().length > 0;
    const landed = (id: string) => has("SELECT 1 FROM tasks WHERE task_id = ? AND status = 'landed'", id);
    const editing = (id: string) => has("SELECT 1 FROM session_files WHERE session_id = ? LIMIT 1", id);
    const landedOnce = new Set(
      this.ctx.storage.sql
        .exec<{ id: string }>("SELECT DISTINCT task_id AS id FROM landing_queue WHERE status = 'landed' AND task_id IS NOT NULL")
        .toArray()
        .map((r) => r.id)
    );
    const now = Date.now();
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
      const held =
        r.status === "in_progress" && r.owner_seen !== null && r.owner_seen > now - OWNER_GONE_MS && r.owner_status !== "handed_off" && r.owner_status !== "closed";
      const ended = r.status === "in_progress" ? !held : r.paused_reason === "session_end";
      out.push({
        ...(held ? { owner_silent_sec: Math.round((now - r.owner_seen!) / 1000) } : {}),
        ...(ended && landedOnce.has(r.task_id) && !(r.owner_session_id && editing(r.owner_session_id)) ? { looks_done: true } : {}),
        task_id: r.task_id,
        title: r.title,
        status: r.status,
        owner_session_id: r.owner_session_id,
        waiting_on: deps.filter((d) => !landed(d)),
        updated_at: r.updated_at
      });
    }
    // Finished-looking ones last: the list is for work somebody can go on with.
    return out.sort((a, b) => Number(a.looks_done ?? false) - Number(b.looks_done ?? false)).slice(0, limit);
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

    this.beat(input.session_id, now);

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
            ? say(
              `BLOKLAYICI KONTRAT DEĞİŞİKLİĞİ: Oturum '${other.session_id}' (${other.machine_label ?? "ajan"}) '${normFile}#${other.symbol_name}' üzerinde kırıcı değişiklik yapıyor: "${other.intent}"`,
              `BLOCKING CONTRACT CHANGE: session '${other.session_id}' (${other.machine_label ?? "agent"}) is making a breaking change to '${normFile}#${other.symbol_name}': "${other.intent}"`
            )
            : say(
              `RADAR UYARISI: Oturum '${other.session_id}' (${other.machine_label ?? "ajan"}) aynı bölgede çalışıyor ('${normFile}#${other.symbol_name}'): "${other.intent}"`,
              `RADAR WARNING: session '${other.session_id}' (${other.machine_label ?? "agent"}) is working in the same place ('${normFile}#${other.symbol_name}'): "${other.intent}"`
            )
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
    // Who locked first goes on (checkPreEdit): the place in that order is taken when the lock is, not when the
    // symbol was first mentioned or by a claim that has run out since.
    const place = Math.max(now, ...otherClaims.map((c) => c.created_at + 1));
    this.ctx.storage.sql.exec(
      `INSERT INTO symbol_claims (id, session_id, task_id, file_path, symbol_name, intent, severity, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         task_id = COALESCE(excluded.task_id, symbol_claims.task_id),
         intent = excluded.intent,
         severity = excluded.severity,
         created_at = CASE
           WHEN symbol_claims.expires_at <= ? OR (excluded.severity = 'breaking_contract' AND symbol_claims.severity <> 'breaking_contract')
           THEN excluded.created_at ELSE symbol_claims.created_at END,
         expires_at = excluded.expires_at`,
      claimId,
      input.session_id,
      input.task_id ?? null,
      normFile,
      symbolName,
      redactSecrets(input.intent),
      severity,
      expiresAt,
      place,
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
      this.beat(callerSession, now);
    }

    const claims = this.ctx.storage.sql
      .exec<SymbolClaim>("SELECT * FROM symbol_claims WHERE file_path = ? AND expires_at > ? ORDER BY created_at, rowid", normFile, now)
      .toArray();
    const mine = claims.filter((c) => c.session_id === callerSession);
    const same = (a: string, b: string) => a === "*" || b === "*" || a === b;
    // An edit does not say which symbol it touches; the claims of the session that makes it do.
    const named = symbolName === "*" && mine.length > 0 && mine.every((m) => m.symbol_name !== "*");

    const blockingClaims: SymbolClaim[] = [];
    const advisoryNotes: string[] = [];
    // Locked symbols of this file the edit may not touch although the file is open to it.
    const lockedElsewhere: SymbolClaim[] = [];

    for (const c of claims) {
      if (c.session_id === callerSession || !same(c.symbol_name, symbolName)) continue;

      const elsewhere = named && !mine.some((m) => same(m.symbol_name, c.symbol_name));
      // Two who announce the same change would stop each other for good: the first one goes on.
      const first = mine.some((m) => m.severity === "breaking_contract" && same(m.symbol_name, c.symbol_name) && claims.indexOf(m) < claims.indexOf(c));
      if (c.severity === "breaking_contract" && !elsewhere && !first) {
        blockingClaims.push(c);
      } else if (c.severity === "breaking_contract") {
        if (elsewhere && !this.findActiveBypass(callerSession, normFile, [c], now)) lockedElsewhere.push(c);
        advisoryNotes.push(
          say(
            `Radar: '${c.session_id}' oturumu bu dosyada '${c.symbol_name}' üzerinde kırıcı değişiklik yapıyor (Niyet: ${c.intent}). ` +
            (elsewhere ? `Sen ${mine.map((m) => `'${m.symbol_name}'`).join(", ")} bildirdin: '${c.symbol_name}' tarafına dokunma.` : "Önce sen bildirdin; ask_agent ile anlaşın."),
            `Radar: session '${c.session_id}' is making a breaking change to '${c.symbol_name}' in this file (intent: ${c.intent}). ${(elsewhere ? `You announced ${mine.map((m) => `'${m.symbol_name}'`).join(", ")}: leave '${c.symbol_name}' alone.` : "You announced it first; agree with ask_agent.")}`
          )
        );
      } else {
        advisoryNotes.push(
          say(
            `Radar: '${c.session_id}' oturumu '${c.file_path}#${c.symbol_name}' üzerinde çalışıyor (Niyet: ${c.intent}).`,
            `Radar: session '${c.session_id}' is working on '${c.file_path}#${c.symbol_name}' (intent: ${c.intent}).`
          )
        );
      }
    }

    const cfg = this.getStoredConfig();
    const hotAppendOnly = Boolean(
      cfg?.hotAppendOnlyFiles?.some((pat) => matchGlob(pat, normFile))
    );
    if (hotAppendOnly) {
      advisoryNotes.push(
        say(
          `Sıcak Dosya Notu: '${normFile}' bir append-only ortak dosyadır; mevcut satırları yeniden sıralamadan yalnızca ekleme yapın.`,
          `Busy file: '${normFile}' is a shared append-only file; only add lines, do not reorder the ones that are there.`
        )
      );
    }

    // Transparent escape hatch: if blocked by breaking_contract and caller supplied override_reason,
    // log OVERRIDE_USED transparently to the event board and allow continuation.
    const overrideReason = input.override_reason?.trim();
    if (blockingClaims.length > 0 && overrideReason) {
      await this.announceOverride(projectId, callerSession || say("ajan", "agent"), normFile, blockingClaims, overrideReason);
      advisoryNotes.push(
        say(
          `[KAÇIŞ KAPISI KAYDEDİLDİ] breaking_contract kilidi override_reason ile aşıldı: "${overrideReason}"`,
          `[ESCAPE HATCH RECORDED] A breaking_contract lock was passed with override_reason: "${overrideReason}"`
        )
      );
      return {
        allowed: true,
        overridden: true,
        blocking_claims: blockingClaims,
        advisory_notes: advisoryNotes,
        hot_append_only: hotAppendOnly,
        locked_elsewhere: lockedElsewhere
      };
    }

    // Per-session bypass recorded by overrideClaim (#22): honoured only while unexpired and only
    // for the very claims that were bypassed; a new blocking claim needs a new override.
    if (blockingClaims.length > 0 && callerSession) {
      const bypass = this.findActiveBypass(callerSession, normFile, blockingClaims, now);
      if (bypass) {
        advisoryNotes.push(
          say(
            `[KAÇIŞ KAPISI ETKİN] '${normFile}' üzerindeki breaking_contract kilidi bu oturum için daha önce gerekçeyle aşıldı: "${bypass.reason}"`,
            `[ESCAPE HATCH ACTIVE] This session has already passed the breaking_contract lock on '${normFile}' and gave a reason: "${bypass.reason}"`
          )
        );
        return {
          allowed: true,
          overridden: true,
          blocking_claims: blockingClaims,
          advisory_notes: advisoryNotes,
          hot_append_only: hotAppendOnly,
          locked_elsewhere: lockedElsewhere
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
            say(
              `'${d.holder_session_id}' (${d.holder_machine_label ?? "ajan"}) '${d.file_path}#${d.symbol_name}' kilidini ${new Date(d.expires_at).toISOString()} tarihine kadar tutuyor`,
              `'${d.holder_session_id}' (${d.holder_machine_label ?? "agent"}) holds the lock on '${d.file_path}#${d.symbol_name}' until ${new Date(d.expires_at).toISOString()}`
            )
        )
        .join("; ");
      return {
        allowed: false,
        blocking_claims: blockingClaims,
        advisory_notes: advisoryNotes,
        hot_append_only: hotAppendOnly,
        locked_elsewhere: lockedElsewhere,
        denied,
        deny_message:
          say(
            `[KİLİTLİ] ${holders}. Sahibi çöktüyse veya işi bittiyse: sahibi \`release_claims\` ile bırakabilir; ` +
          `siz de gerekçe yazarak \`override_claim\` (file_path, reason) ile geçebilirsiniz (OVERRIDE_USED olarak kaydedilir ve sahibine bildirilir).`,
            `[EDIT HELD] ${holders}. If the owner crashed or is done: the owner can let go with \`release_claims\`; you can pass it with \`override_claim\` (file_path, reason) and a reason (it is recorded as OVERRIDE_USED and the owner is told).`
          )
      };
    }

    return {
      allowed: true,
      blocking_claims: blockingClaims,
      advisory_notes: advisoryNotes,
      hot_append_only: hotAppendOnly,
      locked_elsewhere: lockedElsewhere
    };
  }

  /** Heartbeat keeps a live session's own claims alive (#22): expiry moves to now + lease TTL. */
  /** How old a recorded time may get before a step writes it again: every write counts against a daily limit. */
  protected beatEveryMs(): number {
    return Math.min(60_000, this.getLeaseTtlMs() / 10);
  }

  /** The session is alive: its heartbeat and its locks move on, at most once per beatEveryMs. */
  protected beat(sessionId: string, now: number): void {
    this.ctx.storage.sql.exec(
      "UPDATE sessions SET last_heartbeat = ?, status = 'active' WHERE session_id = ? AND (status != 'active' OR last_heartbeat <= ?)",
      now,
      sessionId,
      now - this.beatEveryMs()
    );
    this.extendSessionClaims(sessionId, now);
  }

  protected extendSessionClaims(sessionId: string, now = Date.now()): void {
    const until = now + this.getLeaseTtlMs();
    this.ctx.storage.sql.exec(
      "UPDATE symbol_claims SET expires_at = ? WHERE session_id = ? AND expires_at > ? AND expires_at <= ?",
      until,
      sessionId,
      now,
      until - this.beatEveryMs()
    );
  }

  protected findActiveBypass(sessionId: string, normFile: string, blockingClaims: SymbolClaim[], now: number): { reason: string } | null {
    const rows = this.ctx.storage.sql
      .exec<{ bypassed_claim_ids_json: string; reason: string }>(
        "SELECT bypassed_claim_ids_json, reason FROM claim_overrides WHERE session_id = ? AND file_path = ? AND expires_at > ? ORDER BY created_at DESC",
        sessionId,
        normFile,
        now
      )
      .toArray();
    const bypassed = new Set<string>();
    for (const row of rows) {
      try {
        for (const id of JSON.parse(row.bypassed_claim_ids_json) as string[]) bypassed.add(id);
      } catch {} // names no claim
    }
    return rows[0] && blockingClaims.every((c) => bypassed.has(c.id)) ? { reason: rows[0].reason } : null;
  }

  /** Kept on the board, and told to each session whose claim was passed: it goes on believing the file is its own. */
  private async announceOverride(projectId: string, by: string, file: string, claims: SymbolClaim[], reason: string, extra: object = {}): Promise<void> {
    for (const holder of new Set(claims.map((c) => c.session_id))) {
      const passed = claims.filter((c) => c.session_id === holder);
      await this.postEvent({
        projectId,
        from_session: by,
        event_type: "OVERRIDE_USED",
        target_scope: holder,
        summary: say(
          `[KAÇIŞ KAPISI] '${by}' oturumu '${holder}' oturumunun '${file}#${passed.map((c) => c.symbol_name).join(", ")}' üzerindeki breaking_contract kilidini aştı ve dosyayı düzenleyecek. Gerekçe: ${reason}`,
          `[ESCAPE HATCH] Session '${by}' passed the breaking_contract lock of session '${holder}' on '${file}#${passed.map((c) => c.symbol_name).join(", ")}' and is going to edit the file. Reason: ${reason}`
        ),
        payload: { file_path: file, override_reason: reason, bypassed_claims: passed.map((c) => c.id), ...extra }
      });
    }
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
      return { ok: false, code: "reason_required", error: say("Kilidi geçmek için gerekçe (reason) zorunludur.", "Passing a lock needs a reason.") };
    }
    const normFile = normalizeRepoPath(input.file_path);
    const symbolName = input.symbol_name?.trim() || "*";
    const inFile = this.ctx.storage.sql
      .exec<SymbolClaim>(
        "SELECT * FROM symbol_claims WHERE file_path = ? AND session_id != ? AND expires_at > ? AND severity = 'breaking_contract'",
        normFile,
        input.session_id,
        now
      )
      .toArray();
    // An edit is checked for the whole file: a claim on another symbol stops it just as well.
    const named = inFile.filter((c) => c.symbol_name === "*" || symbolName === "*" || c.symbol_name === symbolName);
    const blocking = named.length > 0 ? named : inFile;
    if (blocking.length === 0) {
      return {
        ok: false,
        code: "nothing_to_override",
        error: say(`'${normFile}' üzerinde geçilecek etkin bir breaking_contract kilidi yok.`, `There is no active breaking_contract lock to pass on '${normFile}'.`)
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
    await this.announceOverride(projectId, input.session_id, normFile, blocking, reason.slice(0, 500), { symbol_name: symbolName, expires_at: expiresAt });
    await this.ensureAlarmScheduled();
    return { ok: true, override_id: id, bypassed_claims: blocking, expires_at: expiresAt };
  }

  /** The live session of another family that owns this task; null when there is none. */
  protected otherLiveOwner(taskId: string, sessionId: string | undefined, now = Date.now()): string | null {
    const row = this.ctx.storage.sql
      .exec<{ owner: string }>(
        // Between turns a session has no heartbeat, so "idle" is not "gone": a day without one is.
        `SELECT t.owner_session_id AS owner FROM tasks t JOIN sessions s ON s.session_id = t.owner_session_id
         WHERE t.task_id = ? AND t.status IN ('in_progress', 'ready_to_land') AND s.status NOT IN ('handed_off', 'closed') AND s.last_heartbeat > ?`,
        taskId,
        now - OWNER_GONE_MS
      )
      .toArray()[0];
    if (!row || (sessionId && familyOf(row.owner) === familyOf(sessionId))) return null;
    return row.owner;
  }

  /** A live session at work on this task, when the one that asks (or its subagent) is not on the task itself. */
  protected liveSessionOn(taskId: string, sessionId: string, now: number): string | null {
    const on = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        `SELECT session_id FROM sessions
         WHERE (task_id = ?1 OR session_id = (SELECT owner_session_id FROM tasks WHERE task_id = ?1))
           AND status NOT IN ('handed_off', 'closed') AND last_heartbeat > ?2
         ORDER BY last_heartbeat DESC`,
        taskId,
        now - OWNER_GONE_MS
      )
      .toArray()
      .map((r) => r.session_id);
    return on.some((s) => familyOf(s) === familyOf(sessionId)) ? null : (on[0] ?? null);
  }

  /**
   * Real end of a session (Claude Code SessionEnd, #23): the session is closed until its next step, its claims and
   * bypasses are released, and tasks it owns that are in progress are paused (paused_reason
   * 'session_end', so they can be resumed by anyone and are restored by the owner's next turn).
   */
  /**
   * A lock ends by itself when its session has been idle for one lease. The session is told at its
   * next step: it would otherwise go on believing the file is still its own.
   */
  protected announceExpiredClaims(now: number): void {
    const rows = this.ctx.storage.sql
      .exec<{ session_id: string; n: number; names: string }>(
        `SELECT c.session_id, COUNT(*) AS n, group_concat(c.file_path || '#' || c.symbol_name, ', ') AS names
         FROM symbol_claims c JOIN sessions s ON s.session_id = c.session_id
         WHERE c.expires_at <= ? AND s.status != 'handed_off' GROUP BY c.session_id LIMIT 50`,
        now
      )
      .toArray();
    for (const r of rows) {
      this.ctx.storage.sql.exec(
        "INSERT INTO events (id, from_session, target_scope, event_type, summary, payload_json, created_at) VALUES (?, 'system', ?, 'INFO', ?, NULL, ?)",
        `evt_${crypto.randomUUID().slice(0, 12)}`,
        r.session_id,
        say(
          `Boşta kalınca ${r.n} kilidinin süresi doldu: ${r.names.slice(0, 500)}. Bu dosyalarda sürdüreceksen önce değişip değişmediğine bak ve claim_symbols ile yeniden al.`,
          `${r.n} of your locks ran out while you were idle: ${r.names.slice(0, 500)}. If you go on with these files, check first whether they changed and take the locks again with claim_symbols.`
        ),
        now
      );
    }
  }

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
      "UPDATE sessions SET status = 'closed', last_heartbeat = ? WHERE session_id = ? AND status IN ('active', 'idle')",
      now,
      input.session_id
    );
    const released =
      this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM symbol_claims WHERE session_id = ?", input.session_id)
        .one().n ?? 0;
    this.ctx.storage.sql.exec("DELETE FROM symbol_claims WHERE session_id = ?", input.session_id);
    this.ctx.storage.sql.exec("DELETE FROM claim_overrides WHERE session_id = ?", input.session_id);
    releaseDeploys(this.ctx.storage.sql, input.session_id);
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
    const payloadJson = input.payload ? JSON.stringify(redactSecretsDeep(input.payload)) : null;
    const summary = redactSecrets(input.summary);

    this.ctx.storage.sql.exec(
      `INSERT INTO events (id, from_session, target_scope, event_type, summary, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.from_session,
      targetScope,
      input.event_type,
      summary,
      payloadJson,
      now
    );

    const event: BrainEvent = {
      id,
      from_session: input.from_session,
      target_scope: targetScope,
      event_type: input.event_type,
      summary,
      payload_json: payloadJson,
      created_at: now
    };

    this.broadcastWs({ type: "EVENT", data: event });
    return event;
  }

  /** Who sees an event with this scope, when that is nobody: agents take a wrong id for a delivered message. */
  async scopeNote(input: { projectId: string; target_scope: string }): Promise<string | undefined> {
    this.ensureProjectId(input.projectId);
    const scope = input.target_scope.trim();
    if (!scope || scope === "all" || this.isKnownTask(scope)) return undefined;
    if (this.ctx.storage.sql.exec("SELECT 1 FROM sessions WHERE session_id = ?", scope).toArray().length > 0) return undefined;
    return say(
      `'${scope}' bir oturum ya da görev kimliği değil: olay kimseye gösterilmez, yalnız radarda durur. Kimlikleri list_sessions ve get_radar verir.`,
      `'${scope}' is neither a session nor a task id: the event is shown to nobody and only stays on the radar. list_sessions and get_radar give the ids.`
    );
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
