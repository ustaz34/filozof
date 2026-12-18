import { BrainMemory } from "./memory.js";
import { checkSensitiveMemoryText } from "../memory/sensitive.js";
import {
  type BrainEvent,
  type HandoffSnapshot,
  type ResumeTaskBundle,
  type SessionEnvironment,
  type SessionRecord,
  type SymbolClaim,
  type TaskRecord,
  type VerbatimTurn,
  HandoffSnapshotSchema,
  INLINE_PATCH_MAX_BYTES,
  capHandoffSnapshot,
  MAX_R2_PATCH_BYTES,
  MAX_RAW_PATCH_BYTES,
  MAX_VERBATIM_TURNS,
  MAX_VERBATIM_TURN_BYTES
} from "@agent-brain/shared";
import {
  detectDependencyCycle
} from "../landing/lanes.js";
import {
  utf8Encoder,
  truncateUtf8Bytes,
  gzipCompress,
  gzipDecompress
} from "./codec.js";

export class BrainHandoff extends BrainMemory {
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
    /** Import mode: leave an existing task untouched and report it as skipped. */
    if_absent?: boolean;
  }): Promise<{ task: TaskRecord; patch_ref: string | null; skipped?: boolean }> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    if (input.if_absent) {
      const present = this.ctx.storage.sql
        .exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", input.task_id)
        .toArray()[0];
      if (present) return { task: present, patch_ref: present.patch_ref ?? null, skipped: true };
    }
    // #18: cap every free-text field before storing (HANDOFF_LIMITS, ~50 KB worst case).
    const validated = capHandoffSnapshot(
      HandoffSnapshotSchema.parse({
        ...input.snapshot,
        task_id: input.task_id,
        updated_at: input.snapshot.updated_at || now
      })
    );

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
        paused_reason = NULL,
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
    if (!input.mark_stopped) this.extendSessionClaims(input.session_id, now);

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
        const pausedReason = (taskRow as TaskRecord & { paused_reason?: string | null }).paused_reason ?? null;
        let nextStatus = taskRow.status;
        let nextPausedReason = pausedReason;
        if (input.mark_stopped && taskRow.status === "in_progress") {
          nextStatus = "paused";
          nextPausedReason = "stop";
        } else if (
          !input.mark_stopped &&
          taskRow.status === "paused" &&
          taskRow.owner_session_id === input.session_id &&
          (pausedReason === "stop" || pausedReason === "session_end")
        ) {
          // #23: the owner is working again after a Stop/SessionEnd pause (not after an explicit handoff).
          nextStatus = "in_progress";
          nextPausedReason = null;
        }
        this.ctx.storage.sql.exec(
          "UPDATE tasks SET verbatim_tail_json = ?, status = ?, paused_reason = ?, updated_at = ? WHERE task_id = ?",
          JSON.stringify(turns),
          nextStatus,
          nextPausedReason,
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

  /**
   * Reads one piece of a task's stored handoff patch (#18), so a large patch never has to travel
   * in one MCP result. Offsets are UTF-8 byte offsets into the whole patch; a chunk ends after its
   * last newline when it has one (whole lines), otherwise on a UTF-8 character boundary, so
   * concatenating chunks in `next_offset` order reproduces the patch exactly (check `sha256`).
   */
  async getHandoffPatchChunk(input: {
    projectId: string;
    task_id: string;
    offset?: number;
    limit?: number;
  }): Promise<HandoffPatchChunk | { ok: false; code: "not_found" | "no_patch"; error: string }> {
    this.ensureProjectId(input.projectId);
    const task = this.ctx.storage.sql
      .exec<{ patch_ref: string | null }>("SELECT patch_ref FROM tasks WHERE task_id = ?", input.task_id)
      .toArray()[0];
    if (!task) {
      return { ok: false, code: "not_found", error: `Görev bulunamadı: '${input.task_id}'` };
    }
    const patch = await this.loadPatchArtifact(task.patch_ref);
    if (patch === null) {
      return { ok: false, code: "no_patch", error: `Görev '${input.task_id}' için kayıtlı yama yok.` };
    }
    const bytes = utf8Encoder.encode(patch);
    const total = bytes.byteLength;
    const limit = Math.min(
      Math.max(Math.floor(input.limit ?? PATCH_CHUNK_DEFAULT_BYTES), PATCH_CHUNK_MIN_BYTES),
      PATCH_CHUNK_MAX_BYTES
    );
    let offset = Math.max(0, Math.floor(input.offset ?? 0));
    if (offset > total) offset = total;
    // A caller-supplied offset inside a multi-byte character is moved back to its start.
    while (offset > 0 && offset < total && (bytes[offset]! & 0xc0) === 0x80) offset--;

    let end = Math.min(total, offset + limit);
    if (end < total) {
      const lastNl = bytes.lastIndexOf(0x0a, end - 1);
      if (lastNl >= offset) {
        end = lastNl + 1;
      } else {
        while (end > offset && (bytes[end]! & 0xc0) === 0x80) end--;
        if (end === offset) end = Math.min(total, offset + limit); // cannot happen for limit >= 4
      }
    }
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return {
      ok: true,
      task_id: input.task_id,
      offset,
      next_offset: end < total ? end : null,
      total_bytes: total,
      chunk: new TextDecoder().decode(bytes.subarray(offset, end)),
      done: end >= total,
      sha256: Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")
    };
  }

  /**
   * End of one assistant turn (Claude Code `Stop` hook fires after every response, #23): records
   * the turn summary and acts as a heartbeat. Unlike the legacy mark_stopped path it neither idles
   * the session nor pauses the task; a real session end goes through endSession.
   */
  async recordTurnEnd(input: {
    projectId: string;
    session_id: string;
    task_id?: string;
    summary?: string;
    raw_output?: string;
  }): Promise<{ ok: true; heartbeat: number; tail_length: number }> {
    return this.recordToolTurn({
      projectId: input.projectId,
      session_id: input.session_id,
      task_id: input.task_id,
      tool_name: "Stop",
      summary: input.summary?.trim() || "Tur tamamlandı",
      raw_output: input.raw_output,
      mark_stopped: false
    });
  }

  /** Throwing variant for RPC/MCP callers; REST uses resumeTaskChecked (409 on ownership conflict). */
  async resumeTask(input: ResumeTaskInput): Promise<ResumeTaskBundle & { patch_info?: ResumePatchInfo }> {
    // MCP results above 50,000 characters are moved to a file by Claude Code
    // (https://code.claude.com/docs/en/mcp#mcp-output-limits-and-warnings), so the MCP path
    // inlines only small patches unless the caller asks for more.
    const res = await this.resumeTaskChecked({
      ...input,
      inline_patch_max_bytes: input.inline_patch_max_bytes ?? RESUME_INLINE_PATCH_MAX_BYTES
    });
    if (!res.ok) {
      throw new Error(res.error);
    }
    return res.bundle;
  }

  /**
   * Ownership is a compare-and-set (#29): the resume succeeds only if
   *  - `expected_owner_session_id` (when given) equals the current owner, or
   *  - the current owner is free: none, the caller itself, idle/handed off/closed, its heartbeat
   *    is older than the lease, or the task was explicitly released (status paused/queued), or
   *  - `takeover: true` is given; that is logged as OVERRIDE_USED.
   * The check and the ownership write run with no await in between, so two machines resuming
   * the same task cannot both win.
   */
  async resumeTaskChecked(
    input: ResumeTaskInput
  ): Promise<
    | { ok: true; bundle: ResumeTaskBundle & { patch_info?: ResumePatchInfo } }
    | { ok: false; code: "owner_changed" | "owner_active"; error: string; current_owner_session_id: string | null }
  > {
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

    if (input.expected_owner_session_id !== undefined) {
      const expected = input.expected_owner_session_id?.trim() || null;
      if (expected !== prevOwner) {
        return {
          ok: false,
          code: "owner_changed",
          current_owner_session_id: prevOwner,
          error: `Görev '${input.task_id}' sahibi değişti: beklenen '${expected ?? "yok"}', şu anki '${prevOwner ?? "yok"}'. Görev başka bir oturum tarafından devralınmış olabilir.`
        };
      }
    } else if (prevOwner && prevOwner !== newSessionId && !input.takeover) {
      const owner = this.ctx.storage.sql
        .exec<SessionRecord>("SELECT * FROM sessions WHERE session_id = ?", prevOwner)
        .toArray()[0];
      const ownerLive =
        owner !== undefined &&
        owner.status === "active" &&
        owner.last_heartbeat > now - this.getLeaseTtlMs();
      const released = existingTask.status === "paused" || existingTask.status === "queued";
      if (ownerLive && !released) {
        return {
          ok: false,
          code: "owner_active",
          current_owner_session_id: prevOwner,
          error: `Görev '${input.task_id}' hâlâ etkin '${prevOwner}' oturumunda (${owner?.machine_label ?? "ajan"}). Devralmak için expected_owner_session_id='${prevOwner}' ya da takeover=true (gerekçeyle, kayda geçer) verin.`
        };
      }
    }

    const forcedTakeover =
      Boolean(input.takeover) && prevOwner !== null && prevOwner !== newSessionId;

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
      "UPDATE tasks SET owner_session_id = ?, status = 'in_progress', paused_reason = NULL, updated_at = ? WHERE task_id = ?",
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

    const fullPatch = await this.loadPatchArtifact(updatedTask.patch_ref);
    let inlinePatch: string | null = fullPatch;
    let patchInfo: ResumePatchInfo | undefined;
    if (fullPatch !== null) {
      const totalBytes = utf8Encoder.encode(fullPatch).byteLength;
      const inline =
        input.inline_patch_max_bytes === undefined || totalBytes <= input.inline_patch_max_bytes;
      if (!inline) inlinePatch = null;
      patchInfo = {
        total_bytes: totalBytes,
        inline,
        chunk_route: `/api/${projectId}/handoff/${encodeURIComponent(input.task_id)}/patch?offset=0&limit=${PATCH_CHUNK_DEFAULT_BYTES}`
      };
    }

    if (forcedTakeover) {
      await this.postEvent({
        projectId,
        from_session: newSessionId,
        event_type: "OVERRIDE_USED",
        target_scope: "all",
        summary: `[KAÇIŞ KAPISI] Görev '${input.task_id}' '${prevOwner}' oturumundan zorla devralındı. Gerekçe: ${input.takeover_reason?.trim() || "belirtilmedi"}`,
        payload: {
          task_id: input.task_id,
          previous_owner_session_id: prevOwner,
          takeover_reason: input.takeover_reason ?? null
        }
      });
    }

    await this.postEvent({
      projectId,
      from_session: newSessionId,
      event_type: "HANDOFF",
      target_scope: "all",
      summary: `Görev '${input.task_id}' yeni oturum '${newSessionId}' tarafından devralındı (önceki: ${prevOwner ?? "yok"}).`
    });

    const bundle: ResumeTaskBundle = {
      task: updatedTask,
      new_owner_session_id: newSessionId,
      previous_owner_session_id: prevOwner,
      transferred_claims: transferredClaims,
      handoff_snapshot: snapshot,
      verbatim_tail: verbatimTail,
      critical_events: criticalEvents,
      inline_patch: inlinePatch
    };
    return { ok: true, bundle: patchInfo ? { ...bundle, patch_info: patchInfo } : bundle };
  }

  // ---------------------------------------------------------------------------
  // 5B. Contract-First Parallel Development & Dependency Management
  // ---------------------------------------------------------------------------

  protected assertNoDependencyCycle(taskId: string, proposedDeps: string[]): void {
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

  /** Max characters of a pinned goal (a main-goal record is a few KB; this bounds a bad client). */
  static readonly PINNED_GOAL_MAX_CHARS = 40_000;

  /**
   * Pins the session's main goal on its task (creates the task if needed). Never touches the
   * handoff snapshot, owner or status of an existing task.
   */
  async setPinnedGoal(input: {
    projectId: string;
    task_id: string;
    goal: string;
    session_id?: string;
    title?: string;
  }): Promise<{ ok: true; task_id: string; created: boolean; updated_at: number } | { ok: false; error: string }> {
    this.ensureProjectId(input.projectId);
    const goal = input.goal.trim();
    if (!goal) return { ok: false, error: "goal boş olamaz" };
    if (goal.length > BrainHandoff.PINNED_GOAL_MAX_CHARS) {
      return { ok: false, error: `goal en çok ${BrainHandoff.PINNED_GOAL_MAX_CHARS} karakter olabilir` };
    }
    const sensitive = checkSensitiveMemoryText(goal, input.title);
    if (sensitive) return { ok: false, error: sensitive };
    const now = Date.now();
    const title = (input.title?.trim() || goal.split("\n")[0]!.trim()).slice(0, 200);
    const existing = this.ctx.storage.sql
      .exec<{ task_id: string }>("SELECT task_id FROM tasks WHERE task_id = ?", input.task_id)
      .toArray()[0];
    if (existing) {
      this.ctx.storage.sql.exec(
        "UPDATE tasks SET pinned_goal = ?, pinned_goal_updated_at = ?, title = COALESCE(?, title) WHERE task_id = ?",
        goal,
        now,
        input.title?.trim() ? title : null,
        input.task_id
      );
    } else {
      this.ctx.storage.sql.exec(
        `INSERT INTO tasks (task_id, title, original_goal, owner_session_id, status, verbatim_tail_json, updated_at, pinned_goal, pinned_goal_updated_at)
         VALUES (?, ?, ?, ?, 'in_progress', '[]', ?, ?, ?)`,
        input.task_id,
        title,
        title,
        input.session_id ?? null,
        now,
        goal,
        now
      );
    }
    return { ok: true, task_id: input.task_id, created: !existing, updated_at: now };
  }

  /** Read-only view of one task (no ownership change, no event). */
  async getTask(input: {
    projectId: string;
    task_id: string;
  }): Promise<{ task: TaskRecord; handoff_snapshot: HandoffSnapshot | null } | null> {
    this.ensureProjectId(input.projectId);
    const task = this.ctx.storage.sql
      .exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", input.task_id)
      .toArray()[0];
    if (!task) return null;
    let snapshot: HandoffSnapshot | null = null;
    if (task.handoff_snapshot_json) {
      try {
        snapshot = HandoffSnapshotSchema.parse(JSON.parse(task.handoff_snapshot_json));
      } catch {
        snapshot = null;
      }
    }
    return { task, handoff_snapshot: snapshot };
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
}

export interface ResumeTaskInput {
  projectId: string;
  task_id: string;
  new_session_id?: string;
  environment?: SessionEnvironment;
  machine_label?: string;
  /** Compare-and-set: the owner the caller saw (null = unowned). Mismatch => conflict. */
  expected_owner_session_id?: string | null;
  /** Explicit, logged takeover from a live owner. */
  takeover?: boolean;
  takeover_reason?: string;
  /**
   * Inline the stored patch only when it is at most this many UTF-8 bytes; otherwise
   * `inline_patch` is null and `patch_info` says how to page it (#18). Undefined = always inline
   * (REST/CLI default; the stored patch itself is capped at MAX_R2_PATCH_BYTES).
   */
  inline_patch_max_bytes?: number;
}

/** Default inline cap on the MCP resume path; JSON-escaped it stays far below 50,000 chars. */
export const RESUME_INLINE_PATCH_MAX_BYTES = 16 * 1024;
export const PATCH_CHUNK_DEFAULT_BYTES = 16 * 1024;
export const PATCH_CHUNK_MIN_BYTES = 1024;
/**
 * Upper bound per chunk. Far below the 32 MiB DO RPC message limit
 * (https://developers.cloudflare.com/workers/runtime-apis/rpc/) and the 16 MiB response cap
 * Claude Code applies to HTTP MCP servers (https://code.claude.com/docs/en/mcp).
 */
export const PATCH_CHUNK_MAX_BYTES = 1024 * 1024;

export interface ResumePatchInfo {
  total_bytes: number;
  /** true when `inline_patch` carries the whole patch. */
  inline: boolean;
  /** REST route for the first chunk; continue with `next_offset`. */
  chunk_route: string;
}

export interface HandoffPatchChunk {
  ok: true;
  task_id: string;
  offset: number;
  next_offset: number | null;
  total_bytes: number;
  chunk: string;
  done: boolean;
  /** Hex SHA-256 of the whole patch (UTF-8), to verify the reassembled text. */
  sha256: string;
}
