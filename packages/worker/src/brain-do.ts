import { DurableObject } from "cloudflare:workers";
import {
  type AcquireLandingResult,
  type AgentBrainConfig,
  AgentBrainConfigSchema,
  type BrainEvent,
  type BrainEventType,
  type ClaimConflictWarning,
  type ClaimSeverity,
  type ContractRecord,
  type ContractStatus,
  type ContractSubscriber,
  type ContractUpdateNotice,
  type DashboardSnapshot,
  DEFAULT_ALARM_INTERVAL_MS,
  DEFAULT_LANDING_TOKEN_TTL_SECONDS,
  DEFAULT_LEASE_TTL_SECONDS,
  type HandoffSnapshot,
  HandoffSnapshotSchema,
  INLINE_PATCH_MAX_BYTES,
  type LandingQueueEntry,
  MAX_R2_PATCH_BYTES,
  MAX_RAW_PATCH_BYTES,
  MAX_VERBATIM_TURNS,
  MAX_VERBATIM_TURN_BYTES,
  type MemoryCategory,
  type MemoryItem,
  type PreEditDecision,
  type RadarSummary,
  type ResumeTaskBundle,
  type SessionEnvironment,
  type SessionRecord,
  type SymbolClaim,
  type TaskRecord,
  type VerbatimTurn,
  type WsMessage,
  matchGlob,
  normalizeRepoPath
} from "@agent-brain/shared";
import { BRAIN_SQLITE_SCHEMA } from "./db/schema.js";
import type { Env } from "./env.js";
import {
  type LandedCommitRecord,
  computeEffectiveLandingRules,
  detectDependencyCycle,
  evaluateMissingDependencies,
  evaluateReverifyRequirement
} from "./landing/lanes.js";
import {
  rankMemoriesLexically,
  removeSupersededVector,
  searchVectorMatches,
  upsertMemoryVector
} from "./memory/vector.js";
import { verifyDashboardTokenValue } from "./security/auth.js";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const bytes = utf8Encoder.encode(text);
  if (bytes.byteLength <= maxBytes) {
    return text;
  }
  const suffix = utf8Encoder.encode("…[truncated]");
  const sliceLen = Math.max(0, maxBytes - suffix.byteLength);
  let end = sliceLen;
  // Avoid splitting a multi-byte UTF-8 sequence (continuation bytes start with 10xxxxxx)
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end--;
  }
  return utf8Decoder.decode(bytes.subarray(0, end)) + "…[truncated]";
}

interface WsAttachment {
  authenticated: boolean;
  projectId?: string;
}

async function gzipCompress(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

async function gzipDecompress(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

export class ProjectBrainDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(BRAIN_SQLITE_SCHEMA);
      // Safe online migration for existing live DO instances created before depends_on_json
      const taskCols = this.ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(tasks)")
        .toArray();
      if (!taskCols.some((c) => c.name === "depends_on_json")) {
        this.ctx.storage.sql.exec("ALTER TABLE tasks ADD COLUMN depends_on_json TEXT");
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Project Meta & Configuration Helpers
  // ---------------------------------------------------------------------------

  private getMeta(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM project_meta WHERE key = ?", key)
      .toArray();
    return rows[0]?.value ?? null;
  }

  private setMeta(key: string, value: string, now = Date.now()): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO project_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      value,
      now
    );
  }

  private ensureProjectId(projectId?: string): string {
    const existing = this.getMeta("project_id");
    if (projectId && projectId !== existing) {
      this.setMeta("project_id", projectId);
      return projectId;
    }
    return existing ?? projectId ?? "default";
  }

  private getStoredConfig(): AgentBrainConfig | null {
    const raw = this.getMeta("config_json");
    if (!raw) return null;
    try {
      return AgentBrainConfigSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  private getLeaseTtlMs(): number {
    const cfg = this.getStoredConfig();
    return (cfg?.leaseTtlSeconds ?? DEFAULT_LEASE_TTL_SECONDS) * 1000;
  }

  private getLandingTokenTtlMs(): number {
    const cfg = this.getStoredConfig();
    return (cfg?.landingTokenTtlSeconds ?? DEFAULT_LANDING_TOKEN_TTL_SECONDS) * 1000;
  }

  private async ensureAlarmScheduled(): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null) {
      await this.ctx.storage.setAlarm(Date.now() + DEFAULT_ALARM_INTERVAL_MS);
    }
  }

  async configureProject(input: {
    projectId: string;
    config: AgentBrainConfig;
  }): Promise<{ ok: true; config: AgentBrainConfig }> {
    const parsed = AgentBrainConfigSchema.parse(input.config);
    this.ensureProjectId(input.projectId);
    this.setMeta("config_json", JSON.stringify(parsed));
    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "project_configured",
      timestamp: Date.now()
    });
    return { ok: true, config: parsed };
  }

  async getProjectConfig(projectId?: string): Promise<AgentBrainConfig | null> {
    if (projectId) this.ensureProjectId(projectId);
    return this.getStoredConfig();
  }

  // ---------------------------------------------------------------------------
  // 1. Sessions & Radar
  // ---------------------------------------------------------------------------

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
  }): Promise<PreEditDecision> {
    this.ensureProjectId(input.projectId);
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
  }): Promise<{ item: MemoryItem; vector_indexed: boolean }> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const id = `mem_${crypto.randomUUID().slice(0, 12)}`;
    const scope = input.scope?.trim() || "global";

    // Synchronous, atomic SQLite writes (no await between related SQL mutations!)
    this.ctx.storage.sql.exec(
      `INSERT INTO memory_items (id, category, scope, content, status, superseded_by, created_by, created_at)
       VALUES (?, ?, ?, ?, 'active', NULL, ?, ?)`,
      id,
      input.category,
      scope,
      input.content,
      input.created_by ?? null,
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

  // ---------------------------------------------------------------------------
  // 5. Seamless Handoff, Verbatim Tail & Patch Storage (R2 + Gzip SQLite Fallback)
  // ---------------------------------------------------------------------------

  async savePatchArtifact(input: {
    projectId: string;
    task_id: string;
    patch_text: string;
  }): Promise<{ patch_key: string; storage: "r2" | "sqlite_gzip"; raw_bytes: number }> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const rawBytes = utf8Encoder.encode(input.patch_text).byteLength;

    const maxRaw = this.env.ARTIFACTS_BUCKET ? MAX_R2_PATCH_BYTES : MAX_RAW_PATCH_BYTES;
    if (rawBytes > maxRaw) {
      throw new Error(
        `Patch boyutu üst sınırı aşıyor (${rawBytes} byte > ${maxRaw} byte). Lockfile/binary dosyaları hariç tutun veya wip dalına push yapın.`
      );
    }

    const patchKey = `patches/${projectId}/${input.task_id}/${now}.patch.gz`;
    const compressed = await gzipCompress(input.patch_text);

    if (this.env.ARTIFACTS_BUCKET) {
      await this.env.ARTIFACTS_BUCKET.put(patchKey, compressed, {
        httpMetadata: { contentType: "application/gzip" },
        customMetadata: { taskId: input.task_id, rawBytes: String(rawBytes) }
      });
      this.ctx.storage.sql.exec(
        "UPDATE tasks SET patch_ref = ?, updated_at = ? WHERE task_id = ?",
        `r2:${patchKey}`,
        now,
        input.task_id
      );
      return { patch_key: `r2:${patchKey}`, storage: "r2", raw_bytes: rawBytes };
    }

    if (compressed.byteLength > INLINE_PATCH_MAX_BYTES) {
      throw new Error(
        `Sıkıştırılmış SQLite patch boyutu üst sınırı aşıyor (${compressed.byteLength} byte > ${INLINE_PATCH_MAX_BYTES} byte). R2 aktifleştirin veya wip dalı kullanın.`
      );
    }

    // Automatic Free-Tier SQLite gzipped BLOB fallback when R2 is not enabled
    this.ctx.storage.sql.exec(
      `INSERT INTO patch_blobs (patch_key, task_id, encoding, payload, raw_bytes, created_at)
       VALUES (?, ?, 'gzip', ?, ?, ?)
       ON CONFLICT(patch_key) DO UPDATE SET payload = excluded.payload, raw_bytes = excluded.raw_bytes`,
      patchKey,
      input.task_id,
      compressed,
      rawBytes,
      now
    );

    this.ctx.storage.sql.exec(
      "UPDATE tasks SET patch_ref = ?, updated_at = ? WHERE task_id = ?",
      `sqlite:${patchKey}`,
      now,
      input.task_id
    );

    return { patch_key: `sqlite:${patchKey}`, storage: "sqlite_gzip", raw_bytes: rawBytes };
  }

  async loadPatchArtifact(patchRef: string | null): Promise<string | null> {
    if (!patchRef) return null;

    if (patchRef.startsWith("r2:")) {
      const key = patchRef.slice(3);
      if (!this.env.ARTIFACTS_BUCKET) return null;
      const obj = await this.env.ARTIFACTS_BUCKET.get(key);
      if (!obj) return null;
      return gzipDecompress(await obj.arrayBuffer());
    }

    if (patchRef.startsWith("sqlite:")) {
      const key = patchRef.slice(7);
      const row = this.ctx.storage.sql
        .exec<{ payload: ArrayBuffer }>(
          "SELECT payload FROM patch_blobs WHERE patch_key = ?",
          key
        )
        .toArray()[0];
      if (!row) return null;
      return gzipDecompress(row.payload);
    }

    return patchRef;
  }

  async saveHandoff(input: {
    projectId: string;
    task_id: string;
    session_id?: string;
    title?: string;
    lane_id?: string;
    status?: "queued" | "in_progress" | "paused" | "ready_to_land" | "landed";
    depends_on?: string[];
    snapshot: HandoffSnapshot;
    patch_text?: string;
  }): Promise<{ task: TaskRecord; patch_ref: string | null }> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const validated = HandoffSnapshotSchema.parse({
      ...input.snapshot,
      task_id: input.task_id,
      updated_at: input.snapshot.updated_at || now
    });

    const existing = this.ctx.storage.sql
      .exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", input.task_id)
      .toArray()[0];

    let patchRef = existing?.patch_ref ?? validated.workspace_ref.r2_patch_key ?? null;
    if (input.patch_text) {
      const stored = await this.savePatchArtifact({
        projectId,
        task_id: input.task_id,
        patch_text: input.patch_text
      });
      patchRef = stored.patch_key;
      validated.workspace_ref.r2_patch_key = patchRef;
    }

    const title =
      input.title?.trim() ||
      existing?.title ||
      validated.original_goal.slice(0, 80);

    const cleanedDependsOn =
      input.depends_on !== undefined
        ? Array.from(new Set(input.depends_on.map((d) => d.trim()).filter(Boolean)))
        : undefined;
    if (cleanedDependsOn && cleanedDependsOn.length > 0) {
      this.assertNoDependencyCycle(input.task_id, cleanedDependsOn);
    }

    const dependsOnJson =
      cleanedDependsOn !== undefined
        ? JSON.stringify(cleanedDependsOn)
        : (existing?.depends_on_json ?? null);

    this.ctx.storage.sql.exec(
      `INSERT INTO tasks (
        task_id, title, original_goal, owner_session_id, lane_id, wip_branch,
        status, handoff_snapshot_json, verbatim_tail_json, patch_ref, depends_on_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        title = excluded.title,
        original_goal = excluded.original_goal,
        owner_session_id = COALESCE(excluded.owner_session_id, tasks.owner_session_id),
        lane_id = COALESCE(excluded.lane_id, tasks.lane_id),
        wip_branch = COALESCE(excluded.wip_branch, tasks.wip_branch),
        status = excluded.status,
        handoff_snapshot_json = excluded.handoff_snapshot_json,
        patch_ref = COALESCE(excluded.patch_ref, tasks.patch_ref),
        depends_on_json = COALESCE(excluded.depends_on_json, tasks.depends_on_json),
        updated_at = excluded.updated_at`,
      input.task_id,
      title,
      validated.original_goal,
      input.session_id ?? existing?.owner_session_id ?? null,
      input.lane_id ?? existing?.lane_id ?? null,
      validated.workspace_ref.wip_branch ?? existing?.wip_branch ?? null,
      input.status ?? "in_progress",
      JSON.stringify(validated),
      existing?.verbatim_tail_json ?? "[]",
      patchRef,
      dependsOnJson,
      now
    );

    const task = this.ctx.storage.sql
      .exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", input.task_id)
      .one();

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "handoff_saved",
      timestamp: now
    });

    return { task, patch_ref: patchRef };
  }

  async recordToolTurn(input: {
    projectId: string;
    session_id: string;
    task_id?: string;
    tool_name?: string;
    summary: string;
    raw_output?: string;
    mark_stopped?: boolean;
  }): Promise<{ ok: true; heartbeat: number; tail_length: number }> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();

    const sessionRow = this.ctx.storage.sql
      .exec<SessionRecord>("SELECT * FROM sessions WHERE session_id = ?", input.session_id)
      .toArray()[0];

    if (sessionRow) {
      this.ctx.storage.sql.exec(
        "UPDATE sessions SET last_heartbeat = ?, status = ? WHERE session_id = ?",
        now,
        input.mark_stopped ? "idle" : "active",
        input.session_id
      );
    }

    const effectiveTaskId = input.task_id ?? sessionRow?.task_id ?? null;
    let tailLength = 0;

    if (effectiveTaskId) {
      const taskRow = this.ctx.storage.sql
        .exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", effectiveTaskId)
        .toArray()[0];

      let turns: VerbatimTurn[] = [];
      if (taskRow?.verbatim_tail_json) {
        try {
          turns = JSON.parse(taskRow.verbatim_tail_json) as VerbatimTurn[];
        } catch {
          turns = [];
        }
      }

      const cappedSummary = truncateUtf8Bytes(input.summary, 1024);
      const cappedOutput = input.raw_output
        ? truncateUtf8Bytes(input.raw_output, MAX_VERBATIM_TURN_BYTES)
        : undefined;

      turns.push({
        timestamp: now,
        session_id: input.session_id,
        tool_name: input.tool_name,
        summary: cappedSummary,
        raw_output: cappedOutput
      });
      if (turns.length > MAX_VERBATIM_TURNS) {
        turns = turns.slice(turns.length - MAX_VERBATIM_TURNS);
      }
      tailLength = turns.length;

      if (taskRow) {
        this.ctx.storage.sql.exec(
          "UPDATE tasks SET verbatim_tail_json = ?, status = ?, updated_at = ? WHERE task_id = ?",
          JSON.stringify(turns),
          input.mark_stopped && taskRow.status === "in_progress" ? "paused" : taskRow.status,
          now,
          effectiveTaskId
        );
      } else {
        this.ctx.storage.sql.exec(
          `INSERT INTO tasks (task_id, title, original_goal, owner_session_id, status, verbatim_tail_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          effectiveTaskId,
          effectiveTaskId,
          input.summary.slice(0, 500),
          input.session_id,
          input.mark_stopped ? "paused" : "in_progress",
          JSON.stringify(turns),
          now
        );
      }
    }

    await this.ensureAlarmScheduled();

    if (input.mark_stopped) {
      this.broadcastWs({
        type: "STATE_CHANGED",
        reason: "session_stopped",
        timestamp: now
      });
    }

    return { ok: true, heartbeat: now, tail_length: tailLength };
  }

  async resumeTask(input: {
    projectId: string;
    task_id: string;
    new_session_id?: string;
    environment?: SessionEnvironment;
    machine_label?: string;
  }): Promise<ResumeTaskBundle> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();

    const existingTask = this.ctx.storage.sql
      .exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", input.task_id)
      .toArray()[0];

    if (!existingTask) {
      throw new Error(`Görev bulunamadı: '${input.task_id}'`);
    }

    const newSessionId =
      input.new_session_id?.trim() || `sess_${crypto.randomUUID().slice(0, 12)}`;
    const prevOwner = existingTask.owner_session_id;
    const newExpiry = now + this.getLeaseTtlMs();

    // Atomic SQLite handoff block: session registration, old session status, task ownership & symbol claims transfer!
    this.ctx.storage.sql.exec(
      `INSERT INTO sessions (session_id, task_id, environment, machine_label, branch, status, last_heartbeat, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         task_id = excluded.task_id,
         status = 'active',
         last_heartbeat = excluded.last_heartbeat`,
      newSessionId,
      input.task_id,
      input.environment ?? "local",
      input.machine_label ?? null,
      existingTask.wip_branch,
      now,
      now
    );

    if (prevOwner && prevOwner !== newSessionId) {
      this.ctx.storage.sql.exec(
        "UPDATE sessions SET status = 'handed_off' WHERE session_id = ?",
        prevOwner
      );
      this.ctx.storage.sql.exec(
        `UPDATE symbol_claims
         SET session_id = ?, expires_at = ?
         WHERE (session_id = ? OR task_id = ?) AND expires_at > ?`,
        newSessionId,
        newExpiry,
        prevOwner,
        input.task_id,
        now
      );
    } else {
      this.ctx.storage.sql.exec(
        "UPDATE symbol_claims SET session_id = ?, expires_at = ? WHERE task_id = ? AND expires_at > ?",
        newSessionId,
        newExpiry,
        input.task_id,
        now
      );
    }

    this.ctx.storage.sql.exec(
      "UPDATE tasks SET owner_session_id = ?, status = 'in_progress', updated_at = ? WHERE task_id = ?",
      newSessionId,
      now,
      input.task_id
    );

    await this.ensureAlarmScheduled();

    const updatedTask = this.ctx.storage.sql
      .exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", input.task_id)
      .one();

    const transferredClaims = this.ctx.storage.sql
      .exec<SymbolClaim>(
        "SELECT * FROM symbol_claims WHERE session_id = ? AND expires_at > ?",
        newSessionId,
        now
      )
      .toArray();

    let snapshot: HandoffSnapshot | null = null;
    if (updatedTask.handoff_snapshot_json) {
      try {
        snapshot = HandoffSnapshotSchema.parse(JSON.parse(updatedTask.handoff_snapshot_json));
      } catch {
        snapshot = null;
      }
    }

    let verbatimTail: VerbatimTurn[] = [];
    if (updatedTask.verbatim_tail_json) {
      try {
        verbatimTail = JSON.parse(updatedTask.verbatim_tail_json) as VerbatimTurn[];
      } catch {
        verbatimTail = [];
      }
    }

    const criticalEvents = this.ctx.storage.sql
      .exec<BrainEvent>(
        `SELECT * FROM events
         WHERE event_type IN ('INTERFACE_CHANGED', 'BLOCKED', 'LANDED')
         ORDER BY created_at DESC LIMIT 15`
      )
      .toArray();

    const inlinePatch = await this.loadPatchArtifact(updatedTask.patch_ref);

    await this.postEvent({
      projectId,
      from_session: newSessionId,
      event_type: "HANDOFF",
      target_scope: "all",
      summary: `Görev '${input.task_id}' yeni oturum '${newSessionId}' tarafından devralındı (önceki: ${prevOwner ?? "yok"}).`
    });

    return {
      task: updatedTask,
      new_owner_session_id: newSessionId,
      previous_owner_session_id: prevOwner,
      transferred_claims: transferredClaims,
      handoff_snapshot: snapshot,
      verbatim_tail: verbatimTail,
      critical_events: criticalEvents,
      inline_patch: inlinePatch
    };
  }

  // ---------------------------------------------------------------------------
  // 5B. Contract-First Parallel Development & Dependency Management
  // ---------------------------------------------------------------------------

  private assertNoDependencyCycle(taskId: string, proposedDeps: string[]): void {
    const allTasks = this.ctx.storage.sql
      .exec<{ task_id: string; depends_on_json: string | null }>(
        "SELECT task_id, depends_on_json FROM tasks"
      )
      .toArray();
    const taskDepsById = new Map<string, string[]>();
    for (const t of allTasks) {
      if (!t.depends_on_json) continue;
      try {
        const parsed = JSON.parse(t.depends_on_json) as string[];
        if (Array.isArray(parsed)) {
          taskDepsById.set(t.task_id, parsed);
        }
      } catch {
        // ignore malformed json
      }
    }

    const allContracts = this.ctx.storage.sql
      .exec<{ contract_id: string; owner_task_id: string }>(
        "SELECT contract_id, owner_task_id FROM contracts"
      )
      .toArray();
    const contractOwnerById = new Map(
      allContracts.map((c) => [c.contract_id, c.owner_task_id])
    );

    const cycle = detectDependencyCycle({
      taskId,
      proposedDeps,
      taskDepsById,
      contractOwnerById
    });
    if (cycle) {
      throw new Error(`Döngüsel bağımlılık tespit edildi: ${cycle.join(" -> ")}`);
    }
  }

  async setTaskDependencies(input: {
    projectId: string;
    task_id: string;
    depends_on: string[];
    title?: string;
  }): Promise<{ ok: true; task: TaskRecord } | { ok: false; error: string }> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    const cleaned = Array.from(new Set(input.depends_on.map((d) => d.trim()).filter(Boolean)));
    try {
      this.assertNoDependencyCycle(input.task_id, cleaned);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const dependsJson = JSON.stringify(cleaned);

    const existing = this.ctx.storage.sql
      .exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", input.task_id)
      .toArray()[0];

    if (existing) {
      this.ctx.storage.sql.exec(
        "UPDATE tasks SET depends_on_json = ?, updated_at = ? WHERE task_id = ?",
        dependsJson,
        now,
        input.task_id
      );
    } else {
      this.ctx.storage.sql.exec(
        `INSERT INTO tasks (task_id, title, original_goal, status, depends_on_json, updated_at)
         VALUES (?, ?, ?, 'in_progress', ?, ?)`,
        input.task_id,
        input.title ?? input.task_id,
        input.title ?? `Görev ${input.task_id}`,
        dependsJson,
        now
      );
    }

    const updated = this.ctx.storage.sql
      .exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", input.task_id)
      .one();

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "task_dependencies_updated",
      timestamp: now
    });
    return { ok: true, task: updated };
  }

  async publishContract(input: {
    projectId: string;
    contract_id: string;
    owner_task_id: string;
    spec_json: string;
    status?: ContractStatus;
    session_id?: string;
  }): Promise<{ contract: ContractRecord; notified_tasks: string[] }> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const existing = this.ctx.storage.sql
      .exec<ContractRecord>("SELECT * FROM contracts WHERE contract_id = ?", input.contract_id)
      .toArray()[0];

    const nextVersion = existing ? existing.version + 1 : 1;
    const nextStatus: ContractStatus = input.status ?? existing?.status ?? "proposed";

    this.ctx.storage.sql.exec(
      `INSERT INTO contracts (contract_id, owner_task_id, version, status, spec_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(contract_id) DO UPDATE SET
         owner_task_id = excluded.owner_task_id,
         version = excluded.version,
         status = excluded.status,
         spec_json = excluded.spec_json,
         updated_at = excluded.updated_at`,
      input.contract_id,
      input.owner_task_id,
      nextVersion,
      nextStatus,
      input.spec_json,
      now
    );

    const contract = this.ctx.storage.sql
      .exec<ContractRecord>("SELECT * FROM contracts WHERE contract_id = ?", input.contract_id)
      .one();

    const subscribers = this.ctx.storage.sql
      .exec<ContractSubscriber>(
        "SELECT * FROM contract_subscribers WHERE contract_id = ?",
        input.contract_id
      )
      .toArray();

    const notifiedTasks: string[] = [];
    const fromSession = input.session_id ?? input.owner_task_id;

    if (subscribers.length > 0) {
      for (const sub of subscribers) {
        notifiedTasks.push(sub.task_id);
        await this.postEvent({
          projectId,
          from_session: fromSession,
          event_type: "CONTRACT_UPDATED",
          target_scope: sub.task_id,
          summary: `[YÜKSEK ÖNCELİK] Sözleşme '${input.contract_id}' v${nextVersion} olarak güncellendi (sahip: ${input.owner_task_id}, durum: ${nextStatus}).`,
          payload: {
            priority: "high",
            contract_id: input.contract_id,
            owner_task_id: input.owner_task_id,
            version: nextVersion,
            previous_version: existing?.version ?? 0,
            status: nextStatus,
            spec_json: input.spec_json
          }
        });
      }
    } else {
      await this.postEvent({
        projectId,
        from_session: fromSession,
        event_type: "CONTRACT_UPDATED",
        target_scope: "all",
        summary: `Sözleşme '${input.contract_id}' v${nextVersion} yayınlandı (sahip: ${input.owner_task_id}, durum: ${nextStatus}).`,
        payload: {
          priority: "high",
          contract_id: input.contract_id,
          owner_task_id: input.owner_task_id,
          version: nextVersion,
          status: nextStatus
        }
      });
    }

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "contract_published",
      timestamp: now
    });

    return { contract, notified_tasks: notifiedTasks };
  }

  async subscribeContract(input: {
    projectId: string;
    contract_id: string;
    task_id: string;
    add_dependency?: boolean;
  }): Promise<
    | { ok: true; contract: ContractRecord; subscription: ContractSubscriber }
    | { ok: false; error: string }
  > {
    const projectId = this.ensureProjectId(input.projectId);
    const contract = this.ctx.storage.sql
      .exec<ContractRecord>("SELECT * FROM contracts WHERE contract_id = ?", input.contract_id)
      .toArray()[0];

    if (!contract) {
      return { ok: false, error: `Sözleşme bulunamadı: '${input.contract_id}'` };
    }

    let nextDepsToPersist: string[] | null = null;
    if (input.add_dependency) {
      const taskRow = this.ctx.storage.sql
        .exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", input.task_id)
        .toArray()[0];
      let deps: string[] = [];
      if (taskRow?.depends_on_json) {
        try {
          deps = JSON.parse(taskRow.depends_on_json) as string[];
        } catch {
          deps = [];
        }
      }
      if (!deps.includes(input.contract_id)) {
        deps.push(input.contract_id);
        // Validate cycle BEFORE mutating contract_subscribers or tasks
        try {
          this.assertNoDependencyCycle(input.task_id, deps);
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        nextDepsToPersist = deps;
      }
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO contract_subscribers (contract_id, task_id, seen_version)
       VALUES (?, ?, ?)
       ON CONFLICT(contract_id, task_id) DO UPDATE SET seen_version = excluded.seen_version`,
      input.contract_id,
      input.task_id,
      contract.version
    );

    if (nextDepsToPersist) {
      await this.setTaskDependencies({
        projectId,
        task_id: input.task_id,
        depends_on: nextDepsToPersist
      });
    }

    const subscription = this.ctx.storage.sql
      .exec<ContractSubscriber>(
        "SELECT * FROM contract_subscribers WHERE contract_id = ? AND task_id = ?",
        input.contract_id,
        input.task_id
      )
      .one();

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "contract_subscribed",
      timestamp: Date.now()
    });

    return { ok: true, contract, subscription };
  }

  async getContracts(input?: {
    projectId?: string;
    status?: ContractStatus;
    owner_task_id?: string;
    task_id?: string;
  }): Promise<Array<ContractRecord & { subscribers: ContractSubscriber[] }>> {
    this.ensureProjectId(input?.projectId);

    let contracts = this.ctx.storage.sql
      .exec<ContractRecord>("SELECT * FROM contracts ORDER BY updated_at DESC")
      .toArray();

    if (input?.status) {
      contracts = contracts.filter((c) => c.status === input.status);
    }
    if (input?.owner_task_id) {
      contracts = contracts.filter((c) => c.owner_task_id === input.owner_task_id);
    }

    const allSubs = this.ctx.storage.sql
      .exec<ContractSubscriber>("SELECT * FROM contract_subscribers")
      .toArray();
    const subsByContract = new Map<string, ContractSubscriber[]>();
    for (const sub of allSubs) {
      const list = subsByContract.get(sub.contract_id) ?? [];
      list.push(sub);
      subsByContract.set(sub.contract_id, list);
    }

    let enriched = contracts.map((c) => ({
      ...c,
      subscribers: subsByContract.get(c.contract_id) ?? []
    }));

    if (input?.task_id) {
      enriched = enriched.filter((c) =>
        c.subscribers.some((s) => s.task_id === input.task_id)
      );
    }

    return enriched;
  }

  async consumeUnseenContractUpdates(input: {
    projectId: string;
    session_id?: string;
    task_id?: string;
  }): Promise<ContractUpdateNotice[]> {
    this.ensureProjectId(input.projectId);
    let effectiveTaskId = input.task_id?.trim() || null;

    if (!effectiveTaskId && input.session_id) {
      const sessionRow = this.ctx.storage.sql
        .exec<{ task_id: string | null }>(
          "SELECT task_id FROM sessions WHERE session_id = ?",
          input.session_id
        )
        .toArray()[0];
      effectiveTaskId = sessionRow?.task_id ?? null;
    }

    if (!effectiveTaskId) {
      return [];
    }

    const rows = this.ctx.storage.sql
      .exec<ContractRecord & { seen_version: number }>(
        `SELECT c.*, cs.seen_version
         FROM contract_subscribers cs
         JOIN contracts c ON c.contract_id = cs.contract_id
         WHERE cs.task_id = ? AND c.version > cs.seen_version
         ORDER BY c.updated_at ASC`,
        effectiveTaskId
      )
      .toArray();

    const notices: ContractUpdateNotice[] = [];
    for (const row of rows) {
      this.ctx.storage.sql.exec(
        "UPDATE contract_subscribers SET seen_version = ? WHERE contract_id = ? AND task_id = ?",
        row.version,
        row.contract_id,
        effectiveTaskId
      );
      notices.push({
        contract_id: row.contract_id,
        owner_task_id: row.owner_task_id,
        previous_seen_version: row.seen_version,
        current_version: row.version,
        status: row.status,
        spec_json: row.spec_json
      });
    }

    return notices;
  }

  private getTaskMissingDependencies(taskId: string | null | undefined) {
    if (!taskId) return [];
    const taskRow = this.ctx.storage.sql
      .exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", taskId)
      .toArray()[0];
    if (!taskRow?.depends_on_json) return [];

    let dependsOn: string[] = [];
    try {
      dependsOn = JSON.parse(taskRow.depends_on_json) as string[];
    } catch {
      return [];
    }
    if (!Array.isArray(dependsOn) || dependsOn.length === 0) return [];

    const allTasks = this.ctx.storage.sql
      .exec<{ task_id: string; status: string }>("SELECT task_id, status FROM tasks")
      .toArray();
    const allContracts = this.ctx.storage.sql
      .exec<{ contract_id: string; status: string }>("SELECT contract_id, status FROM contracts")
      .toArray();

    return evaluateMissingDependencies({
      dependsOn,
      taskStatusById: new Map(allTasks.map((t) => [t.task_id, t.status])),
      contractStatusById: new Map(allContracts.map((c) => [c.contract_id, c.status]))
    });
  }

  // ---------------------------------------------------------------------------
  // 6. Trunk-Based Parallel Lane Landing Token Protocol
  // ---------------------------------------------------------------------------

  private getCommitsAfterBase(baseSha: string): {
    commits: LandedCommitRecord[];
    known: boolean;
  } {
    const allCommits = this.ctx.storage.sql
      .exec<LandedCommitRecord>("SELECT * FROM landed_commits ORDER BY seq ASC")
      .toArray();

    if (allCommits.length === 0) {
      return { commits: [], known: true };
    }

    // Check if baseSha matches any commit's sha or the very first commit's parent_base_sha
    const matchByShaIdx = allCommits.findIndex((c) => c.sha === baseSha);
    if (matchByShaIdx >= 0) {
      return { commits: allCommits.slice(matchByShaIdx + 1), known: true };
    }

    const matchByParentIdx = allCommits.findIndex((c) => c.parent_base_sha === baseSha);
    if (matchByParentIdx >= 0) {
      return { commits: allCommits.slice(matchByParentIdx), known: true };
    }

    return { commits: allCommits, known: false };
  }

  async acquireLandingToken(input: {
    projectId: string;
    session_id: string;
    task_id?: string;
    lane_id: string;
    base_sha: string;
    origin_main_sha?: string;
    changed_files: string[];
  }): Promise<AcquireLandingResult> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    const cfg = this.getStoredConfig();
    const { effectiveLockKey, normalizedFiles } = computeEffectiveLandingRules(
      cfg,
      input.lane_id,
      input.changed_files
    );
    const laneCfg = cfg?.lanes.find((l) => l.id === input.lane_id);

    // Expire any stale granted tokens right away before checking queue state
    this.ctx.storage.sql.exec(
      `UPDATE landing_queue
       SET status = 'aborted'
       WHERE status = 'token_granted' AND token_expires_at IS NOT NULL AND token_expires_at <= ?`,
      now
    );

    const latestMainSha = this.getMeta("latest_main_sha");
    const queueId = `lnd_${crypto.randomUUID().slice(0, 12)}`;

    // Dependency-Gated Landing Check: block token if any depends_on task/contract is not 'landed'
    const effectiveTaskId =
      input.task_id ??
      this.ctx.storage.sql
        .exec<{ task_id: string | null }>(
          "SELECT task_id FROM sessions WHERE session_id = ?",
          input.session_id
        )
        .toArray()[0]?.task_id ??
      null;

    const missingDeps = this.getTaskMissingDependencies(effectiveTaskId);
    if (missingDeps.length > 0) {
      this.ctx.storage.sql.exec(
        `INSERT INTO landing_queue (id, session_id, task_id, lane_id, base_sha, changed_files_json, status, token_expires_at, landed_sha, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'waiting_dependency', NULL, NULL, ?)`,
        queueId,
        input.session_id,
        effectiveTaskId,
        input.lane_id,
        input.base_sha,
        JSON.stringify(normalizedFiles),
        now
      );

      this.broadcastWs({
        type: "STATE_CHANGED",
        reason: "landing_waiting_dependency",
        timestamp: now
      });

      return {
        queue_id: queueId,
        status: "waiting_dependency",
        lane_id: input.lane_id,
        effective_lock_key: effectiveLockKey,
        token_expires_at: null,
        reverify_required: false,
        missing: missingDeps,
        reason: `Bağımlılık kapısı: henüz 'landed' olmayan bağımlılıklar var (${missingDeps
          .map((m) => `${m.kind}:${m.id}=${m.current_status}`)
          .join(", ")}).`,
        latest_main_sha: latestMainSha
      };
    }

    const { commits: commitsAfterBase, known: baseShaKnown } = this.getCommitsAfterBase(
      input.base_sha
    );

    const evalResult = evaluateReverifyRequirement({
      baseSha: input.base_sha,
      latestMainSha,
      originMainSha: input.origin_main_sha,
      commitsAfterBase,
      baseShaKnownInHistory: baseShaKnown,
      requestedLaneId: input.lane_id,
      effectiveLockKey,
      normalizedFiles,
      laneMode: laneCfg?.mode
    });

    if (evalResult.reverifyRequired) {
      this.ctx.storage.sql.exec(
        `INSERT INTO landing_queue (id, session_id, task_id, lane_id, base_sha, changed_files_json, status, token_expires_at, landed_sha, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'reverify_required', NULL, NULL, ?)`,
        queueId,
        input.session_id,
        input.task_id ?? null,
        input.lane_id,
        input.base_sha,
        JSON.stringify(normalizedFiles),
        now
      );

      this.broadcastWs({
        type: "STATE_CHANGED",
        reason: "landing_reverify_required",
        timestamp: now
      });

      return {
        queue_id: queueId,
        status: "reverify_required",
        lane_id: input.lane_id,
        effective_lock_key: effectiveLockKey,
        token_expires_at: null,
        reverify_required: true,
        reason: evalResult.reason,
        latest_main_sha: latestMainSha
      };
    }

    // Check if another session currently holds an active atomic push token (`token_granted`)
    const activeTokenHolder = this.ctx.storage.sql
      .exec<LandingQueueEntry>(
        `SELECT * FROM landing_queue
         WHERE status = 'token_granted' AND token_expires_at > ?
         ORDER BY created_at ASC LIMIT 1`,
        now
      )
      .toArray()[0];

    if (activeTokenHolder && activeTokenHolder.session_id !== input.session_id) {
      this.ctx.storage.sql.exec(
        `INSERT INTO landing_queue (id, session_id, task_id, lane_id, base_sha, changed_files_json, status, token_expires_at, landed_sha, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'waiting', NULL, NULL, ?)`,
        queueId,
        input.session_id,
        input.task_id ?? null,
        input.lane_id,
        input.base_sha,
        JSON.stringify(normalizedFiles),
        now
      );

      await this.ensureAlarmScheduled();
      this.broadcastWs({
        type: "STATE_CHANGED",
        reason: "landing_queued",
        timestamp: now
      });

      return {
        queue_id: queueId,
        status: "waiting",
        lane_id: input.lane_id,
        effective_lock_key: effectiveLockKey,
        token_expires_at: null,
        reverify_required: false,
        reason: `Şu anda '${activeTokenHolder.session_id}' oturumu (${activeTokenHolder.lane_id} şeridi) push biletini tutuyor; kuyruğa alındı.`,
        latest_main_sha: latestMainSha
      };
    }

    // Reuse existing active token if the same session calls retry idempotently
    if (activeTokenHolder && activeTokenHolder.session_id === input.session_id) {
      return {
        queue_id: activeTokenHolder.id,
        status: "token_granted",
        lane_id: activeTokenHolder.lane_id,
        effective_lock_key: effectiveLockKey,
        token_expires_at: activeTokenHolder.token_expires_at,
        reverify_required: false,
        latest_main_sha: latestMainSha
      };
    }

    const tokenExpiresAt = now + this.getLandingTokenTtlMs();
    this.ctx.storage.sql.exec(
      `INSERT INTO landing_queue (id, session_id, task_id, lane_id, base_sha, changed_files_json, status, token_expires_at, landed_sha, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'token_granted', ?, NULL, ?)`,
      queueId,
      input.session_id,
      input.task_id ?? null,
      input.lane_id,
      input.base_sha,
      JSON.stringify(normalizedFiles),
      tokenExpiresAt,
      now
    );

    await this.ensureAlarmScheduled();
    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "landing_token_granted",
      timestamp: now
    });

    return {
      queue_id: queueId,
      status: "token_granted",
      lane_id: input.lane_id,
      effective_lock_key: effectiveLockKey,
      token_expires_at: tokenExpiresAt,
      reverify_required: false,
      latest_main_sha: latestMainSha
    };
  }

  private promoteNextWaitingLanding(now: number): LandingQueueEntry | null {
    const activeToken = this.ctx.storage.sql
      .exec<LandingQueueEntry>(
        "SELECT * FROM landing_queue WHERE status = 'token_granted' AND token_expires_at > ? LIMIT 1",
        now
      )
      .toArray()[0];

    if (activeToken) {
      return null;
    }

    const waitingEntries = this.ctx.storage.sql
      .exec<LandingQueueEntry>(
        "SELECT * FROM landing_queue WHERE status = 'waiting' ORDER BY created_at ASC"
      )
      .toArray();

    const cfg = this.getStoredConfig();
    const latestMainSha = this.getMeta("latest_main_sha");

    for (const candidate of waitingEntries) {
      let files: string[] = [];
      try {
        files = JSON.parse(candidate.changed_files_json) as string[];
      } catch {
        files = [];
      }
      const { effectiveLockKey, normalizedFiles } = computeEffectiveLandingRules(
        cfg,
        candidate.lane_id,
        files
      );
      const laneCfg = cfg?.lanes.find((l) => l.id === candidate.lane_id);
      const { commits: commitsAfterBase, known } = this.getCommitsAfterBase(candidate.base_sha);
      const check = evaluateReverifyRequirement({
        baseSha: candidate.base_sha,
        latestMainSha,
        commitsAfterBase,
        baseShaKnownInHistory: known,
        requestedLaneId: candidate.lane_id,
        effectiveLockKey,
        normalizedFiles,
        laneMode: laneCfg?.mode
      });

      if (check.reverifyRequired) {
        this.ctx.storage.sql.exec(
          "UPDATE landing_queue SET status = 'reverify_required', token_expires_at = NULL WHERE id = ?",
          candidate.id
        );
        continue;
      }

      const expiresAt = now + this.getLandingTokenTtlMs();
      this.ctx.storage.sql.exec(
        "UPDATE landing_queue SET status = 'token_granted', token_expires_at = ? WHERE id = ?",
        expiresAt,
        candidate.id
      );

      return {
        ...candidate,
        status: "token_granted",
        token_expires_at: expiresAt
      };
    }

    return null;
  }

  async completeLanding(input: {
    projectId: string;
    queue_id: string;
    landed_sha?: string;
    status: "landed" | "aborted";
  }): Promise<{
    entry: LandingQueueEntry;
    promoted_next: LandingQueueEntry | null;
  }> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();

    const entry = this.ctx.storage.sql
      .exec<LandingQueueEntry>("SELECT * FROM landing_queue WHERE id = ?", input.queue_id)
      .toArray()[0];

    if (!entry) {
      throw new Error(`İniş kuyruğu kaydı bulunamadı: '${input.queue_id}'`);
    }

    if (input.status === "landed") {
      if (!input.landed_sha) {
        throw new Error("status='landed' için landed_sha zorunludur.");
      }

      const cfg = this.getStoredConfig();
      let files: string[] = [];
      try {
        files = JSON.parse(entry.changed_files_json) as string[];
      } catch {
        files = [];
      }
      const { effectiveLockKey, invalidatesAll, normalizedFiles } = computeEffectiveLandingRules(
        cfg,
        entry.lane_id,
        files
      );

      const previousMainSha = this.getMeta("latest_main_sha") ?? entry.base_sha;

      this.ctx.storage.sql.exec(
        `UPDATE landing_queue
         SET status = 'landed', landed_sha = ?, token_expires_at = NULL
         WHERE id = ?`,
        input.landed_sha,
        input.queue_id
      );

      this.ctx.storage.sql.exec(
        `INSERT INTO landed_commits (sha, parent_base_sha, lane_id, lock_key, invalidates_all, changed_files_json, session_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(sha) DO NOTHING`,
        input.landed_sha,
        previousMainSha,
        entry.lane_id,
        effectiveLockKey,
        invalidatesAll ? 1 : 0,
        JSON.stringify(normalizedFiles),
        entry.session_id,
        now
      );

      this.setMeta("latest_main_sha", input.landed_sha, now);

      // Release claims owned by this session/task on landed files, mark task & its contracts landed,
      // and unlock dependent tasks whose dependencies are now all 'landed'
      const unblockedTaskIds: string[] = [];
      const landedContractIds: string[] = [];

      if (entry.task_id) {
        this.ctx.storage.sql.exec(
          "UPDATE tasks SET status = 'landed', updated_at = ? WHERE task_id = ?",
          now,
          entry.task_id
        );

        const ownedContracts = this.ctx.storage.sql
          .exec<{ contract_id: string }>(
            "SELECT contract_id FROM contracts WHERE owner_task_id = ?",
            entry.task_id
          )
          .toArray();
        for (const c of ownedContracts) {
          landedContractIds.push(c.contract_id);
        }
        if (landedContractIds.length > 0) {
          this.ctx.storage.sql.exec(
            "UPDATE contracts SET status = 'landed', updated_at = ? WHERE owner_task_id = ?",
            now,
            entry.task_id
          );
        }

        const candidateTasks = this.ctx.storage.sql
          .exec<TaskRecord>(
            "SELECT * FROM tasks WHERE status != 'landed' AND depends_on_json IS NOT NULL"
          )
          .toArray();

        const newlyLandedSet = new Set<string>([entry.task_id, ...landedContractIds]);

        for (const candidate of candidateTasks) {
          let deps: string[] = [];
          try {
            deps = JSON.parse(candidate.depends_on_json ?? "[]") as string[];
          } catch {
            continue;
          }
          if (!deps.some((d) => newlyLandedSet.has(d))) {
            continue;
          }
          const remainingMissing = this.getTaskMissingDependencies(candidate.task_id);
          if (remainingMissing.length === 0) {
            this.ctx.storage.sql.exec(
              "UPDATE tasks SET status = 'ready_to_land', updated_at = ? WHERE task_id = ?",
              now,
              candidate.task_id
            );
            unblockedTaskIds.push(candidate.task_id);
            await this.postEvent({
              projectId,
              from_session: entry.session_id,
              event_type: "DEPENDENCY_READY",
              target_scope: candidate.task_id,
              summary: `Görev '${candidate.task_id}' için tüm bağımlılıklar main'e indi ('ready_to_land').`,
              payload: {
                task_id: candidate.task_id,
                unlocked_by_task: entry.task_id,
                landed_contracts: landedContractIds,
                landed_sha: input.landed_sha
              }
            });
          }
        }
      }
      this.ctx.storage.sql.exec(
        "DELETE FROM symbol_claims WHERE session_id = ?",
        entry.session_id
      );

      await this.postEvent({
        projectId,
        from_session: entry.session_id,
        event_type: "LANDED",
        target_scope: "all",
        summary: `Şerit '${entry.lane_id}' main dalına indi (${input.landed_sha.slice(0, 8)})${invalidatesAll ? " [TÜM ŞERİTLERİ GEÇERSİZ KILAR]" : ""}.`,
        payload: {
          queue_id: entry.id,
          lane_id: entry.lane_id,
          landed_sha: input.landed_sha,
          invalidates_all: invalidatesAll,
          changed_files: normalizedFiles
        }
      });
    } else {
      this.ctx.storage.sql.exec(
        "UPDATE landing_queue SET status = 'aborted', token_expires_at = NULL WHERE id = ?",
        input.queue_id
      );
    }

    const promotedNext = this.promoteNextWaitingLanding(now);
    const updatedEntry = this.ctx.storage.sql
      .exec<LandingQueueEntry>("SELECT * FROM landing_queue WHERE id = ?", input.queue_id)
      .one();

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: `landing_${input.status}`,
      timestamp: now
    });

    return {
      entry: updatedEntry,
      promoted_next: promotedNext
    };
  }

  async getLandingEntry(queueId: string): Promise<LandingQueueEntry | null> {
    return (
      this.ctx.storage.sql
        .exec<LandingQueueEntry>("SELECT * FROM landing_queue WHERE id = ?", queueId)
        .toArray()[0] ?? null
    );
  }

  // ---------------------------------------------------------------------------
  // 7. Alarms API Cleanup (Zero-Cost Idle Free-Tier Friendly)
  // ---------------------------------------------------------------------------

  async alarm(): Promise<void> {
    const now = Date.now();
    const idleCutoff = now - this.getLeaseTtlMs();

    const expiredClaimsCount =
      this.ctx.storage.sql
        .exec<{ cnt: number }>(
          "SELECT COUNT(*) as cnt FROM symbol_claims WHERE expires_at <= ?",
          now
        )
        .one().cnt ?? 0;

    if (expiredClaimsCount > 0) {
      this.ctx.storage.sql.exec("DELETE FROM symbol_claims WHERE expires_at <= ?", now);
    }

    const expiredTokensCount =
      this.ctx.storage.sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(*) as cnt FROM landing_queue
           WHERE status = 'token_granted' AND token_expires_at IS NOT NULL AND token_expires_at <= ?`,
          now
        )
        .one().cnt ?? 0;

    let promoted: LandingQueueEntry | null = null;
    if (expiredTokensCount > 0) {
      this.ctx.storage.sql.exec(
        `UPDATE landing_queue
         SET status = 'aborted', token_expires_at = NULL
         WHERE status = 'token_granted' AND token_expires_at IS NOT NULL AND token_expires_at <= ?`,
        now
      );
      promoted = this.promoteNextWaitingLanding(now);
    }

    const staleSessionsCount =
      this.ctx.storage.sql
        .exec<{ cnt: number }>(
          "SELECT COUNT(*) as cnt FROM sessions WHERE status = 'active' AND last_heartbeat <= ?",
          idleCutoff
        )
        .one().cnt ?? 0;

    if (staleSessionsCount > 0) {
      this.ctx.storage.sql.exec(
        "UPDATE sessions SET status = 'idle' WHERE status = 'active' AND last_heartbeat <= ?",
        idleCutoff
      );
    }

    if (expiredClaimsCount > 0 || expiredTokensCount > 0 || staleSessionsCount > 0 || promoted) {
      this.broadcastWs({
        type: "STATE_CHANGED",
        reason: "alarm_cleanup",
        timestamp: now
      });
    }

    // Only reschedule if active records still require future TTL supervision
    const remainingActive =
      (this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) as cnt FROM sessions WHERE status = 'active'")
        .one().cnt ?? 0) +
      (this.ctx.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) as cnt FROM symbol_claims WHERE expires_at > ?", now)
        .one().cnt ?? 0) +
      (this.ctx.storage.sql
        .exec<{ cnt: number }>(
          "SELECT COUNT(*) as cnt FROM landing_queue WHERE status IN ('token_granted', 'waiting')"
        )
        .one().cnt ?? 0);

    if (remainingActive > 0) {
      await this.ctx.storage.setAlarm(now + DEFAULT_ALARM_INTERVAL_MS);
    }
  }

  // ---------------------------------------------------------------------------
  // 8. Dashboard Snapshot & WebSocket Hibernation API
  // ---------------------------------------------------------------------------

  async getDashboardSnapshot(projectId?: string): Promise<DashboardSnapshot> {
    const pid = this.ensureProjectId(projectId);
    const now = Date.now();

    const contractsRaw = this.ctx.storage.sql
      .exec<ContractRecord>("SELECT * FROM contracts ORDER BY updated_at DESC LIMIT 50")
      .toArray();
    const subsRaw = this.ctx.storage.sql
      .exec<ContractSubscriber>("SELECT * FROM contract_subscribers")
      .toArray();
    const subMap = new Map<string, string[]>();
    for (const s of subsRaw) {
      const list = subMap.get(s.contract_id) ?? [];
      list.push(`${s.task_id} (v${s.seen_version})`);
      subMap.set(s.contract_id, list);
    }

    return {
      project_id: pid,
      latest_main_sha: this.getMeta("latest_main_sha"),
      sessions: this.ctx.storage.sql
        .exec<SessionRecord>("SELECT * FROM sessions ORDER BY last_heartbeat DESC LIMIT 50")
        .toArray(),
      claims: this.ctx.storage.sql
        .exec<SymbolClaim>(
          "SELECT * FROM symbol_claims WHERE expires_at > ? ORDER BY created_at DESC",
          now
        )
        .toArray(),
      events: this.ctx.storage.sql
        .exec<BrainEvent>("SELECT * FROM events ORDER BY created_at DESC LIMIT 50")
        .toArray(),
      memories: this.ctx.storage.sql
        .exec<MemoryItem>("SELECT * FROM memory_items ORDER BY created_at DESC LIMIT 100")
        .toArray(),
      tasks: this.ctx.storage.sql
        .exec<TaskRecord>("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 50")
        .toArray(),
      contracts: contractsRaw.map((c) => ({
        ...c,
        subscribers: subMap.get(c.contract_id) ?? []
      })),
      landing_queue: this.ctx.storage.sql
        .exec<LandingQueueEntry>("SELECT * FROM landing_queue ORDER BY created_at DESC LIMIT 30")
        .toArray(),
      timestamp: now
    };
  }

  private broadcastWs(msg: WsMessage): void {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    const serialized = JSON.stringify(msg);
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att?.authenticated) continue;
      try {
        ws.send(serialized);
      } catch {
        // Closed/stale socket will be cleaned up by webSocketClose/webSocketError
      }
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const projectId = url.searchParams.get("projectId") ?? undefined;
    if (projectId) {
      this.ensureProjectId(projectId);
    }

    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const preAuthed = request.headers.get("X-Brain-Ws-Authenticated") === "1";
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server, ["dashboard"]);
      server.serializeAttachment({
        authenticated: preAuthed,
        projectId
      } satisfies WsAttachment);

      if (preAuthed) {
        const snapshot = await this.getDashboardSnapshot(projectId);
        server.send(JSON.stringify({ type: "SNAPSHOT", data: snapshot } satisfies WsMessage));
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    return Response.json(await this.getDashboardSnapshot(projectId));
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    const att = (ws.deserializeAttachment() as WsAttachment | null) ?? {
      authenticated: false
    };

    try {
      const parsed = JSON.parse(text) as { type?: string; token?: string };

      if (!att.authenticated) {
        if (parsed.type === "AUTH" && typeof parsed.token === "string") {
          const ok = await verifyDashboardTokenValue(
            parsed.token,
            this.env.DASHBOARD_TOKEN,
            this.env.BRAIN_API_KEY
          );
          if (ok) {
            ws.serializeAttachment({
              authenticated: true,
              projectId: att.projectId
            } satisfies WsAttachment);
            const snap = await this.getDashboardSnapshot(att.projectId);
            ws.send(JSON.stringify({ type: "SNAPSHOT", data: snap } satisfies WsMessage));
            return;
          }
        }
        ws.close(1008, "Unauthorized");
        return;
      }

      if (parsed.type === "PING") {
        ws.send(JSON.stringify({ type: "PONG", timestamp: Date.now() } satisfies WsMessage));
      } else if (parsed.type === "REQUEST_SNAPSHOT") {
        const snap = await this.getDashboardSnapshot(att.projectId);
        ws.send(JSON.stringify({ type: "SNAPSHOT", data: snap } satisfies WsMessage));
      }
    } catch {
      if (!att.authenticated) {
        ws.close(1008, "Unauthorized");
      }
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): Promise<void> {
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
      ws.close(code, reason);
    } else {
      ws.close();
    }
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // ignore
    }
  }
}
