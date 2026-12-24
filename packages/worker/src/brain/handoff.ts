import { redactSecrets, redactSecretsDeep, plural, say } from "@agent-brain/shared";
import { INTERFACE_NOTICE_KIND, moveTouched } from "./interface-notices.js";
import { forgetLineChanges, lineNotices, readLineChanges, saveLineChanges } from "./line-overlap.js";
import { countUse } from "./usage.js";
import { BrainMemory } from "./memory.js";
import {
  type TaskTextKind,
  ensureSessionTask,
  readTaskText,
  saveTaskText
} from "./continuity.js";
import { currentReceiver, familyOf, joinTaskIfNone, moveMail } from "./inbox.js";
import { OWNER_GONE_MS } from "./sessions.js";
import {
  type BrainEvent,
  type HandoffSnapshot,
  type ResumeTaskBundle,
  type WorkBackupInfo,
  type SessionEnvironment,
  type SessionRecord,
  type SymbolClaim,
  type TaskRecord,
  type VerbatimTurn,
  HandoffSnapshotSchema,
  INLINE_PATCH_MAX_BYTES,
  capHandoffSnapshot,
  matchGlob,
  redactSensitiveContent,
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


export interface SaveHandoffInput {
  projectId: string;
  task_id: string;
  session_id?: string;
  title?: string;
  lane_id?: string;
  status?: "queued" | "in_progress" | "paused" | "ready_to_land" | "landed";
  depends_on?: string[];
  snapshot: HandoffSnapshot;
  /** Omitted: the stored patch stays. Empty: it is dropped. */
  patch_text?: string;
  /** Import mode: leave an existing task untouched and report it as skipped. */
  if_absent?: boolean;
  /** Write although another live session owns the task. */
  takeover?: boolean;
  takeover_reason?: string;
}
export interface SaveHandoffResult {
  task: TaskRecord;
  patch_ref: string | null;
  skipped?: boolean;
  /** What was kept differently from what was asked, and what to do about it. */
  notes?: string[];
}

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
        say(
          `Patch boyutu üst sınırı aşıyor (${rawBytes} byte > ${maxRaw} byte). Lockfile/binary dosyaları hariç tutun veya wip dalına push yapın.`,
          `The patch is over the size limit (${rawBytes} bytes > ${maxRaw} bytes). Leave out lockfiles and binaries, or push to the wip branch.`
        )
      );
    }

    // Only stores: the caller points the task at it, after checking the owner again. The random part
    // keeps two saves in the same millisecond apart.
    const patchKey = `patches/${projectId}/${input.task_id}/${now}-${crypto.randomUUID().slice(0, 8)}.patch.gz`;
    const compressed = await gzipCompress(input.patch_text);

    if (this.env.ARTIFACTS_BUCKET) {
      await this.env.ARTIFACTS_BUCKET.put(patchKey, compressed, {
        httpMetadata: { contentType: "application/gzip" },
        customMetadata: { taskId: input.task_id, rawBytes: String(rawBytes) }
      });
      return { patch_key: `r2:${patchKey}`, storage: "r2", raw_bytes: rawBytes };
    }

    if (compressed.byteLength > INLINE_PATCH_MAX_BYTES) {
      throw new Error(
        say(
          `Sıkıştırılmış SQLite patch boyutu üst sınırı aşıyor (${compressed.byteLength} byte > ${INLINE_PATCH_MAX_BYTES} byte). R2 aktifleştirin veya wip dalı kullanın.`,
          `The compressed patch is over the SQLite size limit (${compressed.byteLength} bytes > ${INLINE_PATCH_MAX_BYTES} bytes). Turn on R2 or use the wip branch.`
        )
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

  private async dropPatchArtifact(patchRef: string): Promise<void> {
    if (patchRef.startsWith("r2:")) await this.env.ARTIFACTS_BUCKET?.delete(patchRef.slice(3));
    else if (patchRef.startsWith("sqlite:")) this.ctx.storage.sql.exec("DELETE FROM patch_blobs WHERE patch_key = ?", patchRef.slice(7));
  }

  /**
   * The live session that owns the task, when the caller is not that session or its subagent. A caller
   * without an id is nobody's owner. Every write to a task's record asks this first.
   */
  /** Tells everybody about a forced takeover, and the previous owner that the task is gone. */
  private async announceTakeover(input: { projectId: string; task_id: string; previous: string; by: string; forced: boolean; reason?: string }): Promise<void> {
    if (input.forced) {
      await this.postEvent({
        projectId: input.projectId,
        from_session: input.by,
        event_type: "OVERRIDE_USED",
        target_scope: "all",
        summary: say(
          `[KAÇIŞ KAPISI] Görev '${input.task_id}' '${input.previous}' oturumundan zorla devralındı. Gerekçe: ${input.reason?.trim() || "belirtilmedi"}`,
          `[ESCAPE HATCH] Task '${input.task_id}' was taken from session '${input.previous}' by force. Reason: ${input.reason?.trim() || "not given"}`
        ),
        payload: {
          task_id: input.task_id,
          previous_owner_session_id: input.previous,
          takeover_reason: input.reason ?? null
        }
      });
    }
    if (familyOf(input.previous) !== familyOf(input.by)) {
      await this.postEvent({
        projectId: input.projectId,
        from_session: input.by,
        event_type: "HANDOFF",
        target_scope: input.previous,
        summary: say(
          `'${input.task_id}' görevini '${input.by}' oturumu devraldı; kilitleri de onda. Bu görevde çalışmayı bırak; geri alman gerekiyorsa önce o oturumla konuş (ask_agent).`,
          `Session '${input.by}' took over task '${input.task_id}'; its locks went with it. Stop working on that task; if you need it back, talk to that session first (ask_agent).`
        )
      });
    }
  }

  /** Throwing variant for RPC/MCP callers; REST uses saveHandoffChecked (409). */
  async saveHandoff(input: SaveHandoffInput): Promise<SaveHandoffResult> {
    const res = await this.saveHandoffChecked(input);
    if (!res.ok) throw new Error(res.error);
    return res.saved;
  }

  /**
   * Writes the snapshot and makes the caller the owner. A session whose task was taken over in the
   * meantime must not take it back by saving: while another live session works on the task, only
   * `takeover: true` writes, and that is announced like a forced resume.
   */
  async saveHandoffChecked(input: SaveHandoffInput): Promise<
    { ok: true; saved: SaveHandoffResult } | { ok: false; code: "owner_active"; error: string; current_owner_session_id: string }
  > {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const load = () =>
      this.ctx.storage.sql.exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", input.task_id).toArray()[0];
    type Refusal = Awaited<ReturnType<BrainHandoff["saveHandoffChecked"]>>;
    const refusal = (task: TaskRecord | undefined): Refusal | null => {
      if (task && input.if_absent) return { ok: true, saved: { task, patch_ref: task.patch_ref ?? null, skipped: true } };
      const owner = input.takeover ? null : this.otherLiveOwner(input.task_id, input.session_id, now);
      if (!owner) return null;
      return {
        ok: false,
        code: "owner_active",
        current_owner_session_id: owner,
        error: say(
          `Görev '${input.task_id}' şu an '${owner}' oturumunda; devir kaydı yazılmadı. Kendi işin için ayrı bir task_id kullan ya da görevi önce resume_task ile devral (bilerek üzerine yazmak için takeover=true).`,
          `Task '${input.task_id}' is with session '${owner}' now; the handoff was not saved. Use a task_id of your own for your work, or take the task over with resume_task first (takeover=true overwrites it on purpose).`
        )
      };
    };
    const early = refusal(load());
    if (early) return early;

    // #18: cap every free-text field before storing (HANDOFF_LIMITS, ~50 KB worst case).
    const validated = capHandoffSnapshot(
      HandoffSnapshotSchema.parse({
        ...redactSecretsDeep(input.snapshot),
        task_id: input.task_id,
        updated_at: input.snapshot.updated_at || now
      })
    );

    const stored = input.patch_text
      ? await this.savePatchArtifact({ projectId, task_id: input.task_id, patch_text: input.patch_text })
      : null;

    // Storing the patch awaited, so the task may have a new owner by now: ask again. From here to the
    // write below there is no await.
    const existing = load();
    const late = refusal(existing);
    if (late) {
      if (stored) await this.dropPatchArtifact(stored.patch_key);
      return late;
    }
    const overridden = input.takeover ? this.otherLiveOwner(input.task_id, input.session_id, now) : null;

    let patchRef = existing?.patch_ref ?? validated.workspace_ref.r2_patch_key ?? null;
    if (input.patch_text === "") {
      patchRef = null;
      delete validated.workspace_ref.r2_patch_key;
    } else if (stored) {
      patchRef = stored.patch_key;
      validated.workspace_ref.r2_patch_key = patchRef;
    }

    const title =
      redactSecrets(input.title?.trim() ?? "") ||
      existing?.title ||
      validated.original_goal.slice(0, 80);

    // A handoff is kept whatever is wrong with its dependencies: what was learned would be lost with it.
    const notes: string[] = [];
    let cleanedDependsOn =
      input.depends_on !== undefined
        ? Array.from(new Set(input.depends_on.map((d) => d.trim()).filter(Boolean)))
        : undefined;
    if (cleanedDependsOn && cleanedDependsOn.length > 0) {
      const has = (query: string, ...values: string[]) => this.ctx.storage.sql.exec(query, ...values).toArray().length > 0;
      const own = cleanedDependsOn.filter((d) => d === input.task_id || has("SELECT 1 FROM contracts WHERE contract_id = ? AND owner_task_id = ?", d, input.task_id));
      if (own.length > 0) notes.push(say(
        `depends_on: ${own.map((d) => `'${d}'`).join(", ")} görevin kendi işi; bağımlılık olarak yazılmadı.`,
        `depends_on: ${own.map((d) => `'${d}'`).join(", ")} is the task itself; it was not saved as a dependency.`
      ));
      cleanedDependsOn = cleanedDependsOn.filter((d) => !own.includes(d));
      const missing = cleanedDependsOn.filter((d) => !this.isKnownTask(d) && !has("SELECT 1 FROM contracts WHERE contract_id = ?", d));
      if (missing.length > 0) notes.push(say(
        `depends_on: ${missing.map((d) => `'${d}'`).join(", ")} adlı bir görev ya da sözleşme yok; açılana kadar bu görev inemez. Yazım hatasıysa düzelt.`,
        `depends_on: there is no task or contract named ${missing.map((d) => `'${d}'`).join(", ")}; this task cannot land until there is one. Fix it if it is a typo.`
      ));
      try {
        this.assertNoDependencyCycle(input.task_id, cleanedDependsOn);
      } catch (err) {
        notes.push(say(
          `${err instanceof Error ? err.message : String(err)}. depends_on yazılmadı, öncekiler duruyor.`,
          `${err instanceof Error ? err.message : String(err)}. depends_on was not saved; the earlier ones stay.`
        ));
        cleanedDependsOn = undefined;
      }
    }
    if (input.patch_text === undefined && patchRef) notes.push(say(
      'Görevde önceki yama duruyor ve devralan oturum onu görür. Artık geçersizse patch_text: "" ile yeniden kaydet.',
      "The task still holds an earlier patch, and the session that takes it over will see it. If it no longer applies, save again with patch_text: \"\"."
    ));

    const dependsOnJson =
      cleanedDependsOn !== undefined
        ? JSON.stringify(cleanedDependsOn)
        : (existing?.depends_on_json ?? null);

    const previous = existing?.owner_session_id ?? null;
    const moves = Boolean(previous && input.session_id && familyOf(previous) !== familyOf(input.session_id));
    if (moves && input.session_id) {
      this.moveTaskOwnership({ projectId, task_id: input.task_id }, existing!, input.session_id, now + this.getLeaseTtlMs(), now);
    }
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
        patch_ref = excluded.patch_ref,
        auto_session = 0,
        depends_on_json = COALESCE(excluded.depends_on_json, tasks.depends_on_json),
        updated_at = excluded.updated_at`,
      input.task_id,
      title,
      validated.original_goal,
      // A subagent writes for its main session: the task and its mail stay where the work goes on.
      input.session_id ? familyOf(input.session_id) : (existing?.owner_session_id ?? null),
      input.lane_id ?? existing?.lane_id ?? null,
      validated.workspace_ref.wip_branch ?? existing?.wip_branch ?? null,
      // A late note on finished work does not reopen it; that takes an explicit status.
      input.status ?? (existing?.status === "landed" ? "landed" : "in_progress"),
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
    if (moves || overridden) {
      await this.announceTakeover({
        projectId,
        task_id: input.task_id,
        previous: (overridden ?? previous)!,
        by: input.session_id ?? "cli",
        forced: Boolean(overridden),
        reason: input.takeover_reason
      });
    }

    return { ok: true, saved: { task, patch_ref: patchRef, ...(notes.length > 0 ? { notes } : {}) } };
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

    if (!input.mark_stopped) this.beat(input.session_id, now);
    else if (sessionRow) {
      this.ctx.storage.sql.exec("UPDATE sessions SET last_heartbeat = ?, status = 'idle' WHERE session_id = ?", now, input.session_id);
    }

    const effectiveTaskId =
      [input.task_id, sessionRow?.task_id].find((id) => id && !this.otherLiveOwner(id, input.session_id, now)) ?? null;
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
          (pausedReason === "stop" || pausedReason === "session_end" || pausedReason === "api_limit")
        ) {
          // #23: the owner is working again after a Stop/SessionEnd pause (not after an explicit handoff).
          nextStatus = "in_progress";
          nextPausedReason = null;
        }
        if (nextStatus === taskRow.status && nextPausedReason === pausedReason && now - taskRow.updated_at < this.beatEveryMs()) {
          // Without the indexed columns this is one row instead of three.
          this.ctx.storage.sql.exec("UPDATE tasks SET verbatim_tail_json = ? WHERE task_id = ?", JSON.stringify(turns), effectiveTaskId);
        } else {
          this.ctx.storage.sql.exec(
            "UPDATE tasks SET verbatim_tail_json = ?, status = ?, paused_reason = ?, updated_at = ? WHERE task_id = ?",
            JSON.stringify(turns),
            nextStatus,
            nextPausedReason,
            now,
            effectiveTaskId
          );
        }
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
    /** A work backup of the task instead of its handoff patch. */
    place?: string;
  }): Promise<HandoffPatchChunk | { ok: false; code: "not_found" | "no_patch"; error: string }> {
    this.ensureProjectId(input.projectId);
    const task = this.ctx.storage.sql
      .exec<{ patch_ref: string | null }>("SELECT patch_ref FROM tasks WHERE task_id = ?", input.task_id)
      .toArray()[0];
    if (!task) {
      return { ok: false, code: "not_found", error: say(`Görev bulunamadı: '${input.task_id}'`, `Task not found: '${input.task_id}'`) };
    }
    const ref = input.place
      ? (this.ctx.storage.sql.exec<{ patch_ref: string }>("SELECT patch_ref FROM work_backups WHERE task_id = ? AND place = ?", input.task_id, input.place).toArray()[0]?.patch_ref ?? null)
      : task.patch_ref;
    const patch = await this.loadPatchArtifact(ref);
    if (patch === null) {
      return { ok: false, code: "no_patch", error: say(`Görev '${input.task_id}' için kayıtlı yama yok.`, `Task '${input.task_id}' has no saved patch.`) };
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
    const own = await this.ownSessionTask(input);
    return this.recordToolTurn({
      projectId: input.projectId,
      session_id: input.session_id,
      task_id: own ?? input.task_id,
      tool_name: "Stop",
      summary: input.summary?.trim() || say("Tur tamamlandı", "Turn finished"),
      raw_output: input.raw_output,
      mark_stopped: false
    });
  }

  /** The session's task, opened here when it has none and the project allows it (continuity.ts). */
  private async ownSessionTask(input: { projectId: string; session_id: string; task_id?: string; summary?: string }): Promise<string | null> {
    const projectId = this.ensureProjectId(input.projectId);
    // A task id from the environment may name a task that is unknown here or belongs to somebody else by now.
    const known = input.task_id
      ? this.ctx.storage.sql.exec("SELECT 1 FROM tasks WHERE task_id = ?", input.task_id).toArray().length > 0
      : false;
    if (known && !this.otherLiveOwner(input.task_id!, input.session_id)) return input.task_id!;
    const cfg = await this.getProjectConfig(projectId);
    return ensureSessionTask(this.ctx.storage.sql, input.session_id, {
      title: input.summary,
      create: cfg?.memoryPolicy?.sessionTasks ?? true,
      foreign: (id) => this.otherLiveOwner(id, input.session_id) !== null
    });
  }

  /** Calls an idle session back to work; what can do that is a layer above (wake.ts). */
  protected async wakeSession(_projectId: string, _sessionId: string, _summary: string, _payload: Record<string, unknown>): Promise<void> {}

  /**
   * Who goes on with the work of a session that handed it over and has done nothing since. A limit ends
   * the turn, the next session may take the task over at once, and the backup of the first one is only
   * then on its way.
   */
  private heirOf(sessionId: string): { session_id: string; task_id: string } | null {
    const sql = this.ctx.storage.sql;
    const heir = currentReceiver(sql, familyOf(sessionId));
    if (heir === familyOf(sessionId)) return null;
    const task = sql.exec<{ task_id: string | null }>("SELECT task_id FROM sessions WHERE session_id = ?", heir).toArray()[0]?.task_id;
    return task ? { session_id: heir, task_id: task } : null;
  }

  /**
   * The work tree of a session as it stands at the end of a turn: what origin does not have. One per
   * work tree, the newest; an empty patch says that everything there is on origin now.
   */
  async saveWorkBackup(input: {
    projectId: string;
    session_id: string;
    task_id?: string;
    place: string;
    label: string;
    branch?: string;
    base_sha: string;
    patch_text: string;
    files: number;
    skipped: Array<{ path: string; reason: string }>;
  }): Promise<{ ok: true; task_id: string } | { ok: false; error: string }> {
    const projectId = this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    const heir = this.heirOf(input.session_id);
    const taskId = heir?.task_id ?? (await this.ownSessionTask(input));
    if (!taskId) return { ok: false, error: say(
      "bu oturumun görevi yok (alt ajan ya da memoryPolicy.sessionTasks kapalı)",
      "this session has no task (a subagent, or memoryPolicy.sessionTasks is off)"
    ) };
    const news = heir !== null && input.patch_text !== "" && sql.exec("SELECT 1 FROM work_backups WHERE task_id = ? AND place = ?", taskId, input.place).toArray().length === 0;
    const stored = input.patch_text ? await this.savePatchArtifact({ projectId, task_id: taskId, patch_text: input.patch_text }) : null;
    const gone = this.ctx.storage.transactionSync(() => {
      const old = sql.exec<{ patch_ref: string }>("SELECT patch_ref FROM work_backups WHERE task_id = ? AND place = ?", taskId, input.place).toArray();
      if (!stored) {
        sql.exec("DELETE FROM work_backups WHERE task_id = ? AND place = ?", taskId, input.place);
        forgetLineChanges(sql, taskId, input.place);
        return old;
      }
      const now = Date.now();
      sql.exec(
        `INSERT OR REPLACE INTO work_backups (task_id, place, label, branch, base_sha, patch_ref, files, skipped_json, raw_bytes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        taskId,
        input.place,
        redactSecrets(input.label),
        input.branch ? redactSecrets(input.branch) : null,
        input.base_sha,
        stored.patch_key,
        input.files,
        JSON.stringify(input.skipped.slice(0, 50)),
        stored.raw_bytes,
        now
      );
      sql.exec("UPDATE tasks SET updated_at = MAX(updated_at, ?) WHERE task_id = ?", now, taskId);
      const extra = sql
        .exec<{ patch_ref: string; place: string }>("SELECT patch_ref, place FROM work_backups WHERE task_id = ? ORDER BY updated_at DESC LIMIT -1 OFFSET ?", taskId, MAX_WORK_BACKUPS)
        .toArray();
      for (const e of extra) {
        sql.exec("DELETE FROM work_backups WHERE task_id = ? AND place = ?", taskId, e.place);
        forgetLineChanges(sql, taskId, e.place);
      }
      return [...old, ...extra];
    });
    for (const g of gone) await this.dropPatchArtifact(g.patch_ref);
    try {
      await this.tellLineOverlap(projectId, input, taskId);
    } catch (err) {
      // The backup is made; the note about it is an extra.
      this.rememberError(say("satır çakışması", "line overlap"), err instanceof Error ? err.message : String(err));
    }
    if (heir && news) {
      const summary = redactSecrets(
        say(
          `Devraldığın '${taskId}' görevinin önceki oturumunda origin'e gitmemiş kod vardı; yedeği şimdi geldi (${input.label}, ${input.files} dosya). ` +
          `Aynı işi yeniden yazmadan önce bak: 'trunkmates recover ${taskId}' yeni bir çalışma kopyasına açar.`,
          `The previous session of task '${taskId}', which you took over, had code that never reached origin; its backup has just arrived (${input.label}, ${plural(input.files, "file")}). Look before you write the same thing again: 'trunkmates recover ${taskId}' opens it in a new work tree.`
        )
      );
      const payload = { kind: "late_work_backup", task_id: taskId, to_session_id: heir.session_id };
      await this.postEvent({ projectId, from_session: input.session_id, event_type: "WAKE_TASK", target_scope: heir.session_id, summary, payload });
      await this.wakeSession(projectId, heir.session_id, summary, payload);
    }
    return { ok: true, task_id: taskId };
  }

  /** Tells the session whose work just arrived which of its lines another one has already changed. */
  private async tellLineOverlap(projectId: string, input: { session_id: string; place: string; base_sha: string; patch_text: string }, taskId: string): Promise<void> {
    const shared = (await this.getProjectConfig(projectId))?.hotAppendOnlyFiles ?? [];
    const files = readLineChanges(redactSecrets(input.patch_text)).filter((f) => !shared.some((p) => matchGlob(p, f.path)));
    const now = Date.now();
    const notices = this.ctx.storage.transactionSync(() => {
      saveLineChanges(this.ctx.storage.sql, taskId, input.place, files);
      const found = lineNotices(this.ctx.storage.sql, { sessionId: input.session_id, taskId, baseSha: input.base_sha, files, now });
      countUse(this.ctx.storage.sql, { work_backup: input.patch_text ? 1 : 0, line_overlap: found.length }, now);
      return found;
    });
    for (const n of notices) {
      await this.postEvent({
        projectId,
        from_session: n.from_session,
        event_type: "INTERFACE_CHANGED",
        target_scope: input.session_id,
        summary: n.summary,
        payload: { kind: INTERFACE_NOTICE_KIND, files: n.files }
      });
    }
  }

  listWorkBackups(taskId: string): WorkBackupInfo[] {
    return this.ctx.storage.sql
      .exec<Omit<WorkBackupInfo, "skipped"> & { skipped_json: string }>(
        "SELECT place, label, branch, base_sha, files, skipped_json, raw_bytes, updated_at FROM work_backups WHERE task_id = ? ORDER BY updated_at DESC",
        taskId
      )
      .toArray()
      .map(({ skipped_json, ...b }) => ({ ...b, skipped: JSON.parse(skipped_json) as WorkBackupInfo["skipped"] }));
  }

  /** PostCompact hook: keeps the newest compaction summary of the session with its task. */
  async saveSessionSummary(input: {
    projectId: string;
    session_id: string;
    task_id?: string;
    summary: string;
    /** How long ago it was written (a summary the hook could not send then). */
    age_ms?: number;
  }): Promise<{ ok: true; task_id: string; bytes: number; redacted: number; stale?: boolean } | { ok: false; error: string }> {
    const taskId = await this.ownSessionTask({ ...input, summary: undefined });
    if (!taskId) return { ok: false, error: say(
      "bu oturumun görevi yok (alt ajan ya da memoryPolicy.sessionTasks kapalı)",
      "this session has no task (a subagent, or memoryPolicy.sessionTasks is off)"
    ) };
    return { ok: true, task_id: taskId, ...saveTaskText(this.ctx.storage.sql, taskId, "session_summary", input.summary, input.session_id, Date.now() - Math.max(0, input.age_ms ?? 0)) };
  }

  /**
   * StopFailure hook: the turn ended with an API error. When the account cannot go on (usage limit,
   * billing, sign-in) the task is released, so another account can take it over at once.
   */
  async recordTurnFailure(input: {
    projectId: string;
    session_id: string;
    task_id?: string;
    error: string;
    released: boolean;
  }): Promise<{ ok: true; released_tasks: string[] }> {
    const own = await this.ownSessionTask(input);
    await this.recordToolTurn({
      projectId: input.projectId,
      session_id: input.session_id,
      task_id: own ?? input.task_id,
      tool_name: "StopFailure",
      summary: say(`Tur API hatasıyla bitti: ${input.error}`, `The turn ended with an API error: ${input.error}`)
    });
    if (!input.released) return { ok: true, released_tasks: [] };
    const tasks = this.ctx.storage.sql
      .exec<{ task_id: string }>(
        "SELECT task_id FROM tasks WHERE owner_session_id = ? AND status = 'in_progress'",
        input.session_id
      )
      .toArray()
      .map((t) => t.task_id);
    this.ctx.storage.sql.exec(
      "UPDATE tasks SET status = 'paused', paused_reason = 'api_limit' WHERE owner_session_id = ? AND status = 'in_progress'",
      input.session_id
    );
    return { ok: true, released_tasks: tasks };
  }

  /** The goal pinned on the session's task (else on another task it owns), for the SessionStart context. */
  async getSessionGoal(input: { projectId: string; session_id: string; task_id?: string }): Promise<{ task_id: string; goal: string } | null> {
    this.ensureProjectId(input.projectId);
    const rows = this.ctx.storage.sql
      .exec<{ task_id: string; goal: string }>(
        `WITH named(id) AS (SELECT COALESCE(?1, (SELECT task_id FROM sessions WHERE session_id = ?2)))
         SELECT task_id, pinned_goal AS goal FROM tasks
         WHERE pinned_goal IS NOT NULL AND (task_id = (SELECT id FROM named) OR (owner_session_id = ?2 AND status = 'in_progress'))
         ORDER BY task_id = (SELECT id FROM named) DESC, pinned_goal_updated_at DESC LIMIT 5`,
        input.task_id ?? null,
        input.session_id
      )
      .toArray();
    return rows.find((r) => !this.otherLiveOwner(r.task_id, input.session_id)) ?? null;
  }

  /** One page of a long task text (pinned goal, last compaction summary). */
  async readTaskText(input: { projectId: string; task_id: string; kind: TaskTextKind; offset?: number }) {
    this.ensureProjectId(input.projectId);
    return readTaskText(this.ctx.storage.sql, input.task_id, input.kind, input.offset);
  }

  /** Session registration, the old session's release, ownership and locks: one step, no await in between. */
  private moveTaskOwnership(input: ResumeTaskInput, existingTask: TaskRecord, newSessionId: string, newExpiry: number, now: number): void {
    const prevOwner = existingTask.owner_session_id;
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
      redactSecrets(input.machine_label ?? "") || null,
      existingTask.wip_branch,
      now,
      now
    );

    if (prevOwner && prevOwner !== newSessionId) {
      // The task leaves the previous owner's session too: it no longer gets the task's mail, and its
      // next turns are not written into the task.
      this.ctx.storage.sql.exec(
        "UPDATE sessions SET status = 'handed_off', handed_to = ?, task_id = NULL WHERE session_id = ? AND (task_id IS NULL OR task_id = ?)",
        familyOf(newSessionId),
        prevOwner,
        input.task_id
      );
      this.ctx.storage.sql.exec(
        `UPDATE symbol_claims
         SET session_id = ?, expires_at = ?
         WHERE ((session_id = ? AND task_id IS NULL) OR task_id = ?) AND expires_at > ?`,
        newSessionId,
        newExpiry,
        prevOwner,
        input.task_id,
        now
      );
      moveTouched(this.ctx.storage.sql, prevOwner, newSessionId);
      moveMail(this.ctx.storage.sql, prevOwner, newSessionId, input.task_id, now);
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
   *  - no other live session holds the task (otherLiveOwner: a session that only waits for its user
   *    still does), or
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
      throw new Error(say(`Görev bulunamadı: '${input.task_id}'`, `Task not found: '${input.task_id}'`));
    }

    const newSessionId =
      input.new_session_id?.trim() || `sess_${crypto.randomUUID().slice(0, 12)}`;
    const prevOwner = existingTask.owner_session_id;
    const newExpiry = now + this.getLeaseTtlMs();

    if (input.peek) {
      // Only read: a person looking at the task from a terminal is not a session that can own it.
    } else if (input.expected_owner_session_id !== undefined) {
      const expected = input.expected_owner_session_id?.trim() || null;
      if (expected !== prevOwner) {
        return {
          ok: false,
          code: "owner_changed",
          current_owner_session_id: prevOwner,
          error: say(
            `Görev '${input.task_id}' sahibi değişti: beklenen '${expected ?? "yok"}', şu anki '${prevOwner ?? "yok"}'. Görev başka bir oturum tarafından devralınmış olabilir.`,
            `The owner of task '${input.task_id}' changed: expected '${expected ?? "none"}', now '${prevOwner ?? "none"}'. Another session may have taken it over.`
          )
        };
      }
    } else if (prevOwner && prevOwner !== newSessionId && !input.takeover) {
      if (this.otherLiveOwner(input.task_id, newSessionId, now)) {
        const owner = this.ctx.storage.sql
          .exec<SessionRecord>("SELECT * FROM sessions WHERE session_id = ?", prevOwner)
          .toArray()[0];
        const silentMin = Math.round((now - (owner?.last_heartbeat ?? now)) / 60_000);
        return {
          ok: false,
          code: "owner_active",
          current_owner_session_id: prevOwner,
          error: say(
            `Görev '${input.task_id}' '${prevOwner}' oturumunda (${owner?.machine_label ?? "ajan"}, son sinyal ${silentMin} dk önce). O oturum kapandıysa ya da kullanıcı devralmanı istiyorsa takeover=true ve takeover_reason verin (kayda geçer).`,
            `Task '${input.task_id}' is with session '${prevOwner}' (${owner?.machine_label ?? "agent"}, last signal ${silentMin} min ago). If that session has ended, or the user wants you to take over, pass takeover=true and takeover_reason (it is recorded).`
          )
        };
      }
    }

    if (!input.peek) this.moveTaskOwnership(input, existingTask, newSessionId, newExpiry, now);

    await this.ensureAlarmScheduled();

    const updatedTask = this.ctx.storage.sql
      .exec<TaskRecord>("SELECT * FROM tasks WHERE task_id = ?", input.task_id)
      .one();

    const transferredClaims = this.ctx.storage.sql
      .exec<SymbolClaim>(
        "SELECT * FROM symbol_claims WHERE session_id = ? AND expires_at > ?",
        input.peek ? (prevOwner ?? "") : newSessionId,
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
           AND COALESCE(json_extract(payload_json, '$.kind'), '') != '${INTERFACE_NOTICE_KIND}'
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

    if (!input.peek) {
      if (prevOwner && prevOwner !== newSessionId) {
        await this.announceTakeover({
          projectId,
          task_id: input.task_id,
          previous: prevOwner,
          by: newSessionId,
          forced: Boolean(input.takeover),
          reason: input.takeover_reason
        });
      }
      await this.postEvent({
        projectId,
        from_session: newSessionId,
        event_type: "HANDOFF",
        target_scope: "all",
        summary: say(
          `Görev '${input.task_id}' yeni oturum '${newSessionId}' tarafından devralındı (önceki: ${prevOwner ?? "yok"}).`,
          `Task '${input.task_id}' was taken over by the new session '${newSessionId}' (before: ${prevOwner ?? "none"}).`
        )
      });
    }

    const summary = readTaskText(this.ctx.storage.sql, input.task_id, "session_summary");
    const backups = this.listWorkBackups(input.task_id);
    const bundle: ResumeTaskBundle = {
      task: updatedTask,
      new_owner_session_id: input.peek ? (prevOwner ?? "") : newSessionId,
      previous_owner_session_id: prevOwner,
      transferred_claims: transferredClaims,
      handoff_snapshot: snapshot,
      verbatim_tail: verbatimTail,
      critical_events: criticalEvents,
      inline_patch: inlinePatch,
      ...(summary ? { session_summary: { text: summary.text, updated_at: summary.updated_at, next_offset: summary.next_offset } } : {}),
      ...(backups.length > 0 ? { work_backups: backups } : {})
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
      throw new Error(say(`Döngüsel bağımlılık tespit edildi: ${cycle.join(" -> ")}`, `Circular dependency: ${cycle.join(" -> ")}`));
    }
  }

  /** Bounds a bad client only: a goal record that grows over weeks must not stop being saved. */
  static readonly PINNED_GOAL_MAX_CHARS = 200_000;

  /**
   * Pins the session's main goal on its task (creates the task if needed). Never touches the
   * handoff snapshot, owner or status of an existing task. The goal is put into the owner's context
   * after every compaction, so while a live session owns the task nobody else can write it.
   */
  async setPinnedGoal(input: {
    projectId: string;
    /** Omitted: the session's own task, opened if needed. */
    task_id?: string;
    goal: string;
    session_id?: string;
    title?: string;
  }): Promise<
    { ok: true; task_id: string; created: boolean; updated_at: number; redacted: number } | { ok: false; error: string; code?: "owner_active" }
  > {
    this.ensureProjectId(input.projectId);
    // Redacted instead of rejected: one user path in the text used to lose the whole goal.
    const { text: goal, findings } = redactSensitiveContent(input.goal.trim());
    if (!goal) return { ok: false, error: say("goal boş olamaz", "goal must not be empty") };
    if (goal.length > BrainHandoff.PINNED_GOAL_MAX_CHARS) {
      return { ok: false, error: say(
        `goal en çok ${BrainHandoff.PINNED_GOAL_MAX_CHARS} karakter olabilir`,
        `goal can have at most ${plural(BrainHandoff.PINNED_GOAL_MAX_CHARS, "character")}`
      ) };
    }
    const taskId = input.task_id ?? (input.session_id ? ensureSessionTask(this.ctx.storage.sql, input.session_id, { create: true, foreign: (id) => this.otherLiveOwner(id, input.session_id) !== null }) : null);
    if (!taskId) return { ok: false, error: say("task_id gerekli (alt ajanın kendi görevi olmaz)", "task_id is required (a subagent has no task of its own)") };
    const now = Date.now();
    const owner = this.otherLiveOwner(taskId, input.session_id, now);
    if (owner) {
      return {
        ok: false,
        code: "owner_active",
        error: say(
          `Görev '${taskId}' şu an '${owner}' oturumunda; ana görevini yalnız o yazar. Değişiklik gerekiyorsa ask_agent ile söyle ya da görevi önce resume_task ile devral.`,
          `Task '${taskId}' is with session '${owner}' now; only that session writes its main goal. If it should change, say so with ask_agent, or take the task over with resume_task first.`
        )
      };
    }
    if (input.session_id) joinTaskIfNone(this.ctx.storage.sql, input.session_id, taskId);
    const title = redactSensitiveContent(input.title?.trim() || goal.split("\n")[0]!.trim()).text.slice(0, 200);
    const existing = this.ctx.storage.sql
      .exec<{ task_id: string; auto_session: number }>("SELECT task_id, auto_session FROM tasks WHERE task_id = ?", taskId)
      .toArray()[0];
    if (existing) {
      this.ctx.storage.sql.exec(
        "UPDATE tasks SET pinned_goal = ?, pinned_goal_updated_at = ?, pinned_goal_by = ?, title = COALESCE(?, title), auto_session = 0 WHERE task_id = ?",
        goal,
        now,
        input.session_id ?? null,
        // A task the brain opened has only a makeshift title.
        input.title?.trim() || existing.auto_session ? title : null,
        taskId
      );
    } else {
      this.ctx.storage.sql.exec(
        `INSERT INTO tasks (task_id, title, original_goal, owner_session_id, status, verbatim_tail_json, updated_at, pinned_goal, pinned_goal_updated_at, pinned_goal_by)
         VALUES (?, ?, ?, ?, 'in_progress', '[]', ?, ?, ?, ?)`,
        taskId,
        title,
        title,
        input.session_id ?? null,
        now,
        goal,
        now,
        input.session_id ?? null
      );
    }
    return { ok: true, task_id: taskId, created: !existing, updated_at: now, redacted: findings.length };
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
        input.title ?? say(`Görev ${input.task_id}`, `Task ${input.task_id}`),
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
  /** Return the bundle without taking the task over. */
  peek?: boolean;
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
/** Work trees of one task that are kept, the newest ones. */
const MAX_WORK_BACKUPS = 20;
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
