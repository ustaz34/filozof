import { BrainEvolution } from "./evolution.js";
import {
  type AcquireLandingResult,
  type LandingQueueEntry,
  type TaskRecord,
  DEFAULT_ALARM_INTERVAL_MS
} from "@agent-brain/shared";
import {
  type LandedCommitRecord,
  computeEffectiveLandingRules,
  evaluateMissingDependencies,
  evaluateReverifyRequirement
} from "../landing/lanes.js";
import { landingPromoteFreshnessMs, landingWaitLeaseMs } from "./settings.js";
import {
  type PruneReport,
  type RetentionPolicy,
  DAY_MS,
  DEFAULT_RETENTION,
  PRUNE_BATCH_ROWS,
  RetentionPolicyPatchSchema,
  RetentionPolicySchema
} from "./retention.js";

export class BrainLanding extends BrainEvolution {
  /**
   * The task a landing belongs to: explicit task_id, else the task the session is bound to,
   * else the single unfinished task the session owns. Stored on the queue row so that
   * completeLanding can mark the task landed, land its contracts and wake dependents (#8).
   */
  protected resolveLandingTaskId(sessionId: string, explicitTaskId?: string | null): string | null {
    const explicit = explicitTaskId?.trim();
    if (explicit) return explicit;
    const bound = this.ctx.storage.sql
      .exec<{ task_id: string | null }>("SELECT task_id FROM sessions WHERE session_id = ?", sessionId)
      .toArray()[0]?.task_id;
    if (bound) return bound;
    const owned = this.ctx.storage.sql
      .exec<{ task_id: string }>(
        "SELECT task_id FROM tasks WHERE owner_session_id = ? AND status != 'landed' LIMIT 2",
        sessionId
      )
      .toArray();
    // Ambiguous ownership (several open tasks) is not guessed.
    return owned.length === 1 ? owned[0]!.task_id : null;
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

  /**
   * Commits recorded after `baseSha`, read through indexes (#48) instead of loading the whole
   * history on every acquire. An unknown base needs a re-verify anyway, so it returns no commits.
   */
  private getCommitsAfterBase(baseSha: string): {
    commits: LandedCommitRecord[];
    known: boolean;
  } {
    const bySha = this.ctx.storage.sql
      .exec<{ seq: number }>("SELECT seq FROM landed_commits WHERE sha = ?", baseSha)
      .toArray()[0];
    if (bySha) {
      return {
        commits: this.ctx.storage.sql
          .exec<LandedCommitRecord>("SELECT * FROM landed_commits WHERE seq > ? ORDER BY seq ASC", bySha.seq)
          .toArray(),
        known: true
      };
    }
    const byParent = this.ctx.storage.sql
      .exec<{ seq: number | null }>(
        "SELECT MIN(seq) AS seq FROM landed_commits WHERE parent_base_sha = ?",
        baseSha
      )
      .one().seq;
    if (byParent !== null) {
      return {
        commits: this.ctx.storage.sql
          .exec<LandedCommitRecord>("SELECT * FROM landed_commits WHERE seq >= ? ORDER BY seq ASC", byParent)
          .toArray(),
        known: true
      };
    }
    const any = this.ctx.storage.sql.exec<{ seq: number }>("SELECT seq FROM landed_commits LIMIT 1").toArray();
    return { commits: [], known: any.length === 0 };
  }

  // ---------------------------------------------------------------------------
  // 6A. Queue row helpers: liveness (#20), grant sequence + monotonic main (#21)
  // ---------------------------------------------------------------------------

  private nextGrantSeq(now: number): number {
    const next = Number(this.getMeta("landing_grant_seq") ?? "0") + 1;
    this.setMeta("landing_grant_seq", String(next), now);
    return next;
  }

  /**
   * Ends tokens whose TTL ran out and waiting entries whose holder stopped polling/renewing.
   * A dead entry is never promoted: it is closed here before any promotion runs.
   */
  protected expireDeadLandingEntries(now: number): number {
    const expiredTokens = this.ctx.storage.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM landing_queue
         WHERE status = 'token_granted' AND token_expires_at IS NOT NULL AND token_expires_at <= ?`,
        now
      )
      .one().cnt;
    if (expiredTokens > 0) {
      this.ctx.storage.sql.exec(
        `UPDATE landing_queue
         SET status = 'aborted', end_reason = 'token_expired', updated_at = ?
         WHERE status = 'token_granted' AND token_expires_at IS NOT NULL AND token_expires_at <= ?`,
        now,
        now
      );
    }
    const deadWaiting = this.ctx.storage.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM landing_queue
         WHERE status = 'waiting' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
        now
      )
      .one().cnt;
    if (deadWaiting > 0) {
      this.ctx.storage.sql.exec(
        `UPDATE landing_queue
         SET status = 'aborted', end_reason = 'wait_lease_expired', updated_at = ?
         WHERE status = 'waiting' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
        now,
        now
      );
    }
    return expiredTokens + deadWaiting;
  }

  private getActiveTokenHolder(now: number): LandingQueueEntry | undefined {
    return this.ctx.storage.sql
      .exec<LandingQueueEntry>(
        `SELECT * FROM landing_queue
         WHERE status = 'token_granted' AND token_expires_at > ?
         ORDER BY created_at ASC LIMIT 1`,
        now
      )
      .toArray()[0];
  }

  private grantRow(id: string, now: number): number {
    const expiresAt = now + this.getLandingTokenTtlMs();
    this.ctx.storage.sql.exec(
      `UPDATE landing_queue
       SET status = 'token_granted', token_expires_at = ?, grant_seq = ?, lease_expires_at = NULL,
           last_seen_at = ?, updated_at = ?
       WHERE id = ?`,
      expiresAt,
      this.nextGrantSeq(now),
      now,
      now,
      id
    );
    return expiresAt;
  }

  /** Walks recorded first-landing parents from `fromSha`; true if `ancestorSha` is reached. */
  private isRecordedAncestor(ancestorSha: string, fromSha: string): boolean {
    let cursor: string | null = fromSha;
    for (let steps = 0; cursor && steps < 1000; steps++) {
      if (cursor === ancestorSha) return true;
      cursor =
        this.ctx.storage.sql
          .exec<{ parent_base_sha: string }>(
            "SELECT parent_base_sha FROM landed_commits WHERE sha = ?",
            cursor
          )
          .toArray()[0]?.parent_base_sha ?? null;
    }
    return false;
  }

  /**
   * Decides whether a completed landing may move `latest_main_sha` (#21). Pushes to main are
   * fast-forward only, so the newest push descends from every earlier one. A completion that
   * arrives late (its token expired, another landing pushed after it) must not move main back.
   *  1. `onto_sha` (origin/main the CLI rebased onto right before pushing) equal to, or
   *     descending from, the current main => this commit descends from it => advance.
   *  2. The current main descends from this commit (recorded chain) => stale => keep.
   *  3. Otherwise fall back to token grant order, which is push order while tokens are
   *     honoured: advance only if this landing was granted after the one that set main.
   */
  private shouldAdvanceMain(params: {
    current: string | null;
    landedSha: string;
    ontoSha: string | null;
    grantSeq: number | null;
  }): boolean {
    const { current, landedSha, ontoSha, grantSeq } = params;
    if (!current) return true;
    if (current === landedSha) return false;
    if (ontoSha && (ontoSha === current || this.isRecordedAncestor(current, ontoSha))) return true;
    if (this.isRecordedAncestor(landedSha, current)) return false;
    const currentSeqRaw = this.getMeta("latest_main_grant_seq");
    const currentSeq = currentSeqRaw === null ? null : Number(currentSeqRaw);
    if (currentSeq === null || !Number.isFinite(currentSeq)) return true;
    return grantSeq !== null && grantSeq > currentSeq;
  }

  // ---------------------------------------------------------------------------
  // 6B. Acquire / renew / abort / complete
  // ---------------------------------------------------------------------------

  async acquireLandingToken(input: {
    projectId: string;
    session_id: string;
    task_id?: string;
    lane_id: string;
    base_sha: string;
    origin_main_sha?: string;
    changed_files: string[];
    override_reason?: string;
  }): Promise<AcquireLandingResult> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const cfg = this.getStoredConfig();
    const { effectiveLockKey, normalizedFiles } = computeEffectiveLandingRules(
      cfg,
      input.lane_id,
      input.changed_files
    );
    const laneCfg = cfg?.lanes.find((l) => l.id === input.lane_id);
    const waitLeaseMs = landingWaitLeaseMs(this.env);

    // Close dead tokens/waiters first, then let live waiters ahead of us get the token (FIFO).
    this.expireDeadLandingEntries(now);
    if (!this.getActiveTokenHolder(now)) {
      this.promoteNextWaitingLanding(now);
    }

    const latestMainSha = this.getMeta("latest_main_sha");

    // Dependency-Gated Landing Check: block token if any depends_on task/contract is not 'landed'
    // unless caller explicitly invokes the logged escape hatch via override_reason.
    const effectiveTaskId = this.resolveLandingTaskId(input.session_id, input.task_id);

    // Retry dedupe (#20): a session (or another session of the same task) that already has a
    // live entry reuses it instead of inserting a duplicate that would later be promoted dead.
    const ownLive = this.ctx.storage.sql
      .exec<LandingQueueEntry>(
        `SELECT * FROM landing_queue
         WHERE status IN ('waiting', 'token_granted')
           AND (session_id = ? OR (? IS NOT NULL AND task_id = ?))
         ORDER BY CASE status WHEN 'token_granted' THEN 0 ELSE 1 END, created_at ASC`,
        input.session_id,
        effectiveTaskId,
        effectiveTaskId
      )
      .toArray();
    const ownToken = ownLive.find(
      (e) => e.status === "token_granted" && e.session_id === input.session_id
    );
    if (ownToken) {
      // Idempotent retry by the holder
      return {
        queue_id: ownToken.id,
        status: "token_granted",
        lane_id: ownToken.lane_id,
        effective_lock_key: effectiveLockKey,
        token_expires_at: ownToken.token_expires_at,
        reverify_required: false,
        latest_main_sha: latestMainSha
      };
    }
    const reusable = ownLive.find((e) => e.status === "waiting");
    // Any further duplicates of this session/task are superseded by the reused (or new) row.
    for (const dup of ownLive) {
      if (dup.status === "waiting" && dup.id !== reusable?.id) {
        this.ctx.storage.sql.exec(
          "UPDATE landing_queue SET status = 'aborted', end_reason = 'superseded', updated_at = ? WHERE id = ?",
          now,
          dup.id
        );
      }
    }
    const queueId = reusable?.id ?? `lnd_${crypto.randomUUID().slice(0, 12)}`;

    const writeRow = (
      status: "waiting" | "waiting_dependency" | "reverify_required" | "token_granted",
      leaseExpiresAt: number | null
    ): void => {
      if (reusable) {
        this.ctx.storage.sql.exec(
          `UPDATE landing_queue
           SET session_id = ?, task_id = ?, lane_id = ?, base_sha = ?, changed_files_json = ?,
               status = ?, token_expires_at = NULL, lease_expires_at = ?, last_seen_at = ?, updated_at = ?
           WHERE id = ?`,
          input.session_id,
          effectiveTaskId,
          input.lane_id,
          input.base_sha,
          JSON.stringify(normalizedFiles),
          status,
          leaseExpiresAt,
          now,
          now,
          queueId
        );
      } else {
        this.ctx.storage.sql.exec(
          `INSERT INTO landing_queue (id, session_id, task_id, lane_id, base_sha, changed_files_json, status,
             token_expires_at, landed_sha, created_at, lease_expires_at, last_seen_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
          queueId,
          input.session_id,
          effectiveTaskId,
          input.lane_id,
          input.base_sha,
          JSON.stringify(normalizedFiles),
          status,
          now,
          leaseExpiresAt,
          now,
          now
        );
      }
    };

    const missingDeps = this.getTaskMissingDependencies(effectiveTaskId);
    if (missingDeps.length > 0) {
      const overrideReason = input.override_reason?.trim();
      if (overrideReason) {
        await this.postEvent({
          projectId,
          from_session: input.session_id,
          event_type: "OVERRIDE_USED",
          target_scope: "all",
          summary: `[KAÇIŞ KAPISI] Görev '${effectiveTaskId ?? input.session_id}' bağımlılık kapısını aştı. Gerekçe: ${overrideReason}`,
          payload: {
            task_id: effectiveTaskId,
            override_reason: overrideReason,
            bypassed_dependencies: missingDeps
          }
        });
      } else {
        writeRow("waiting_dependency", null);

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
      writeRow("reverify_required", null);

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
    const activeTokenHolder = this.getActiveTokenHolder(now);

    if (activeTokenHolder) {
      writeRow("waiting", now + waitLeaseMs);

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
        reason: `Şu anda '${activeTokenHolder.session_id}' oturumu (${activeTokenHolder.lane_id} şeridi) push biletini tutuyor; kuyruğa alındı. Kayıt ${Math.round(waitLeaseMs / 1000)} sn içinde yoklanmaz/yenilenmezse düşer.`,
        latest_main_sha: latestMainSha
      };
    }

    writeRow("waiting", null);
    const tokenExpiresAt = this.grantRow(queueId, now);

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

  protected promoteNextWaitingLanding(now: number): LandingQueueEntry | null {
    if (this.getActiveTokenHolder(now)) {
      return null;
    }

    // Only live (lease not run out) and recently seen entries are candidates (#20).
    const waitingEntries = this.ctx.storage.sql
      .exec<LandingQueueEntry & { last_seen_at: number | null; lease_expires_at: number | null }>(
        `SELECT * FROM landing_queue
         WHERE status = 'waiting'
           AND (lease_expires_at IS NULL OR lease_expires_at > ?)
         ORDER BY created_at ASC`,
        now
      )
      .toArray();

    const cfg = this.getStoredConfig();
    const latestMainSha = this.getMeta("latest_main_sha");
    const freshnessMs = landingPromoteFreshnessMs(this.env);

    for (const candidate of waitingEntries) {
      const lastSeen = candidate.last_seen_at ?? candidate.created_at;
      if (lastSeen < now - freshnessMs) {
        // Possibly abandoned: skip until its owner polls/renews again (that re-runs promotion).
        continue;
      }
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
          "UPDATE landing_queue SET status = 'reverify_required', token_expires_at = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?",
          now,
          candidate.id
        );
        continue;
      }

      const expiresAt = this.grantRow(candidate.id, now);
      return {
        ...candidate,
        status: "token_granted",
        token_expires_at: expiresAt
      };
    }

    return null;
  }

  /**
   * Heartbeat for a live queue entry (#20/#21): extends a waiting entry's lease or the holder's
   * token. Fails (`expired`) once the lease/token already ran out; a dead entry is never revived.
   */
  async renewLanding(input: {
    projectId: string;
    queue_id: string;
    session_id: string;
  }): Promise<
    | { ok: true; status: "waiting" | "token_granted"; expires_at: number }
    | { ok: false; code: "not_found" | "not_holder" | "expired" | "not_active"; error: string; status?: string }
  > {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    const entry = this.ctx.storage.sql
      .exec<LandingQueueEntry & { lease_expires_at: number | null; end_reason: string | null }>(
        "SELECT * FROM landing_queue WHERE id = ?",
        input.queue_id
      )
      .toArray()[0];
    if (!entry) {
      return { ok: false, code: "not_found", error: `İniş kuyruğu kaydı bulunamadı: '${input.queue_id}'` };
    }
    if (entry.session_id !== input.session_id) {
      return {
        ok: false,
        code: "not_holder",
        status: entry.status,
        error: `Kayıt '${input.queue_id}' bu oturuma ait değil (sahibi: '${entry.session_id}').`
      };
    }
    const expired =
      (entry.status === "token_granted" && (entry.token_expires_at ?? 0) <= now) ||
      (entry.status === "waiting" && entry.lease_expires_at !== null && entry.lease_expires_at <= now) ||
      (entry.status === "aborted" &&
        (entry.end_reason === "token_expired" || entry.end_reason === "wait_lease_expired"));
    if (expired) {
      this.expireDeadLandingEntries(now);
      return {
        ok: false,
        code: "expired",
        status: "aborted",
        error: `Kayıt '${input.queue_id}' süresi dolduğu için düştü; yeniden 'acquire' edin.`
      };
    }
    if (entry.status === "token_granted") {
      const expiresAt = now + this.getLandingTokenTtlMs();
      this.ctx.storage.sql.exec(
        "UPDATE landing_queue SET token_expires_at = ?, last_seen_at = ?, updated_at = ? WHERE id = ?",
        expiresAt,
        now,
        now,
        entry.id
      );
      await this.ensureAlarmScheduled();
      return { ok: true, status: "token_granted", expires_at: expiresAt };
    }
    if (entry.status === "waiting") {
      const expiresAt = now + landingWaitLeaseMs(this.env);
      this.ctx.storage.sql.exec(
        "UPDATE landing_queue SET lease_expires_at = ?, last_seen_at = ?, updated_at = ? WHERE id = ?",
        expiresAt,
        now,
        now,
        entry.id
      );
      // A renewed waiter may be next in line while nobody holds the token.
      this.expireDeadLandingEntries(now);
      const promoted = this.promoteNextWaitingLanding(now);
      if (promoted?.id === entry.id && promoted.token_expires_at !== null) {
        this.broadcastWs({ type: "STATE_CHANGED", reason: "landing_token_granted", timestamp: now });
        return { ok: true, status: "token_granted", expires_at: promoted.token_expires_at };
      }
      await this.ensureAlarmScheduled();
      return { ok: true, status: "waiting", expires_at: expiresAt };
    }
    return {
      ok: false,
      code: "not_active",
      status: entry.status,
      error: `Kayıt '${input.queue_id}' artık etkin değil (status=${entry.status}).`
    };
  }

  /**
   * Poll used by `GET /api/:projectId/landing/:id`. Polling a waiting entry counts as its
   * heartbeat (older CLIs only poll), and runs promotion so a freed token is handed over
   * without waiting for the alarm.
   */
  async pollLandingEntry(queueId: string): Promise<LandingQueueEntry | null> {
    const now = Date.now();
    const entry = this.ctx.storage.sql
      .exec<LandingQueueEntry & { lease_expires_at: number | null }>(
        "SELECT * FROM landing_queue WHERE id = ?",
        queueId
      )
      .toArray()[0];
    if (!entry) return null;
    if (entry.status === "waiting" && (entry.lease_expires_at === null || entry.lease_expires_at > now)) {
      this.ctx.storage.sql.exec(
        "UPDATE landing_queue SET lease_expires_at = ?, last_seen_at = ? WHERE id = ?",
        now + landingWaitLeaseMs(this.env),
        now,
        queueId
      );
    }
    if (this.expireDeadLandingEntries(now) > 0 || entry.status === "waiting") {
      this.promoteNextWaitingLanding(now);
    }
    return this.getLandingEntry(queueId);
  }

  /** Gives up a queue entry (waiting or holding the token) and hands the token on (#20/#21). */
  async abortLanding(input: {
    projectId: string;
    queue_id: string;
    session_id: string;
    reason?: string;
  }): Promise<
    | { ok: true; entry: LandingQueueEntry; promoted_next: LandingQueueEntry | null }
    | { ok: false; code: "not_found" | "not_holder" | "already_landed"; error: string }
  > {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    const entry = this.ctx.storage.sql
      .exec<LandingQueueEntry>("SELECT * FROM landing_queue WHERE id = ?", input.queue_id)
      .toArray()[0];
    if (!entry) {
      return { ok: false, code: "not_found", error: `İniş kuyruğu kaydı bulunamadı: '${input.queue_id}'` };
    }
    if (entry.session_id !== input.session_id) {
      return {
        ok: false,
        code: "not_holder",
        error: `Kayıt '${input.queue_id}' bu oturuma ait değil (sahibi: '${entry.session_id}').`
      };
    }
    if (entry.status === "landed") {
      return { ok: false, code: "already_landed", error: `Kayıt '${input.queue_id}' zaten indi.` };
    }
    if (entry.status !== "aborted") {
      this.ctx.storage.sql.exec(
        `UPDATE landing_queue
         SET status = 'aborted', token_expires_at = NULL, lease_expires_at = NULL, end_reason = ?, updated_at = ?
         WHERE id = ?`,
        (input.reason?.trim() || "aborted_by_client").slice(0, 200),
        now,
        entry.id
      );
    }
    this.expireDeadLandingEntries(now);
    const promotedNext = this.promoteNextWaitingLanding(now);
    this.broadcastWs({ type: "STATE_CHANGED", reason: "landing_aborted", timestamp: now });
    return {
      ok: true,
      entry: this.ctx.storage.sql
        .exec<LandingQueueEntry>("SELECT * FROM landing_queue WHERE id = ?", entry.id)
        .one(),
      promoted_next: promotedNext
    };
  }

  /** Throwing variant kept for RPC/MCP callers; REST uses completeLandingChecked (409 on conflict). */
  async completeLanding(input: CompleteLandingInput): Promise<CompleteLandingOk> {
    const res = await this.completeLandingChecked(input);
    if (!res.ok) {
      throw new Error(res.error);
    }
    return res;
  }

  async completeLandingChecked(
    input: CompleteLandingInput
  ): Promise<CompleteLandingOk | CompleteLandingConflict> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();

    const entry = this.ctx.storage.sql
      .exec<LandingQueueEntry & { grant_seq: number | null; end_reason: string | null }>(
        "SELECT * FROM landing_queue WHERE id = ?",
        input.queue_id
      )
      .toArray()[0];

    if (!entry) {
      throw new Error(`İniş kuyruğu kaydı bulunamadı: '${input.queue_id}'`);
    }

    const callerSession = input.session_id?.trim() || null;
    const overrideReason = input.override_reason?.trim() || null;

    if (input.status === "aborted") {
      if (callerSession && callerSession !== entry.session_id) {
        return {
          ok: false,
          code: "not_holder",
          error: `Kayıt '${input.queue_id}' bu oturuma ait değil (sahibi: '${entry.session_id}').`
        };
      }
      if (entry.status === "landed") {
        return { ok: false, code: "already_landed", error: `Kayıt '${input.queue_id}' zaten indi.` };
      }
      const aborted = await this.abortLanding({
        projectId,
        queue_id: entry.id,
        session_id: entry.session_id,
        reason: "aborted_by_client"
      });
      if (!aborted.ok) {
        return { ok: false, code: aborted.code, error: aborted.error };
      }
      return { ok: true, entry: aborted.entry, promoted_next: aborted.promoted_next, main_advanced: false, latest_main_sha: this.getMeta("latest_main_sha") };
    }

    if (!input.landed_sha) {
      throw new Error("status='landed' için landed_sha zorunludur.");
    }

    if (entry.status === "landed") {
      if (entry.landed_sha === input.landed_sha) {
        // Idempotent retry of a completion that already went through.
        return { ok: true, entry, promoted_next: null, main_advanced: false, latest_main_sha: this.getMeta("latest_main_sha") };
      }
      return {
        ok: false,
        code: "already_landed",
        error: `Kayıt '${input.queue_id}' zaten '${entry.landed_sha ?? "?"}' olarak indi.`
      };
    }

    // Only the current, unexpired token holder may complete (#21).
    let conflict: CompleteLandingConflict | null = null;
    if (callerSession && callerSession !== entry.session_id) {
      conflict = {
        ok: false,
        code: "not_holder",
        error: `İniş jetonu reddedildi: kayıt '${input.queue_id}' '${entry.session_id}' oturumuna ait.`
      };
    } else if (
      (entry.status === "token_granted" && (entry.token_expires_at ?? 0) <= now) ||
      (entry.status === "aborted" && entry.end_reason === "token_expired")
    ) {
      conflict = {
        ok: false,
        code: "expired",
        error: `İniş jetonu reddedildi: '${input.queue_id}' jetonunun süresi doldu (yenilenmedi). Push gerçekten yapıldıysa override_reason ile kaydı tamamlayın.`
      };
    } else if (entry.status !== "token_granted") {
      conflict = {
        ok: false,
        code: "not_holder",
        error: `İniş jetonu reddedildi: kayıt '${input.queue_id}' jeton tutmuyor (status=${entry.status}).`
      };
    }

    if (conflict) {
      if (!overrideReason) {
        return conflict;
      }
      await this.postEvent({
        projectId,
        from_session: callerSession ?? entry.session_id,
        event_type: "OVERRIDE_USED",
        target_scope: "all",
        summary: `[KAÇIŞ KAPISI] '${input.queue_id}' inişi jeton kontrolü (${conflict.code}) aşılarak tamamlandı. Gerekçe: ${overrideReason}`,
        payload: {
          queue_id: input.queue_id,
          landed_sha: input.landed_sha,
          rejected_code: conflict.code,
          entry_status: entry.status,
          override_reason: overrideReason
        }
      });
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

    const currentMain = this.getMeta("latest_main_sha");
    const ontoSha = input.onto_sha?.trim() || null;
    const mainAdvances = this.shouldAdvanceMain({
      current: currentMain,
      landedSha: input.landed_sha,
      ontoSha,
      grantSeq: entry.grant_seq ?? null
    });

    this.ctx.storage.sql.exec(
      `UPDATE landing_queue
       SET status = 'landed', landed_sha = ?, token_expires_at = NULL, onto_sha = ?, updated_at = ?
       WHERE id = ?`,
      input.landed_sha,
      ontoSha,
      now,
      input.queue_id
    );

    this.ctx.storage.sql.exec(
      `INSERT INTO landed_commits (sha, parent_base_sha, lane_id, lock_key, invalidates_all, changed_files_json, session_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sha) DO NOTHING`,
      input.landed_sha,
      ontoSha ?? currentMain ?? entry.base_sha,
      entry.lane_id,
      effectiveLockKey,
      invalidatesAll ? 1 : 0,
      JSON.stringify(normalizedFiles),
      entry.session_id,
      now
    );

    if (mainAdvances) {
      this.setMeta("latest_main_sha", input.landed_sha, now);
      this.setMeta("latest_main_grant_seq", String(entry.grant_seq ?? this.nextGrantSeq(now)), now);
    }

    const pendingWakes = await this.finishLandedTask({
      projectId,
      entry,
      landedSha: input.landed_sha,
      normalizedFiles,
      invalidatesAll,
      now
    });

    // Hand the token on first; wake deliveries (network I/O) must never hold the queue (#29).
    this.expireDeadLandingEntries(now);
    const promotedNext = this.promoteNextWaitingLanding(now);
    const outboxIds: string[] = [];
    for (const w of pendingWakes) {
      outboxIds.push(...this.enqueueWake(w).outbox_ids);
    }
    if (outboxIds.length > 0) {
      // Durable outbox + alarm retry; waitUntil keeps the object alive while the first attempt runs.
      // https://developers.cloudflare.com/durable-objects/api/state/ (waitUntil)
      await this.scheduleAlarmNoLaterThan(now + 30_000);
      this.ctx.waitUntil(
        this.flushWakeOutbox({ ids: outboxIds }).catch((err) =>
          console.error(JSON.stringify({ level: "error", where: "wake_flush", error: String(err) }))
        )
      );
    }
    const updatedEntry = this.ctx.storage.sql
      .exec<LandingQueueEntry>("SELECT * FROM landing_queue WHERE id = ?", input.queue_id)
      .one();

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "landing_landed",
      timestamp: now
    });

    return {
      ok: true,
      entry: updatedEntry,
      promoted_next: promotedNext,
      main_advanced: mainAdvances,
      latest_main_sha: this.getMeta("latest_main_sha")
    };
  }

  private async finishLandedTask(params: {
    projectId: string;
    entry: LandingQueueEntry;
    landedSha: string;
    normalizedFiles: string[];
    invalidatesAll: boolean;
    now: number;
  }): Promise<PendingWake[]> {
    const { projectId, entry, landedSha, normalizedFiles, invalidatesAll, now } = params;
    const wakes: PendingWake[] = [];
    // Release claims owned by this session/task on landed files, mark task & its contracts landed,
    // and unlock dependent tasks whose dependencies are now all 'landed'
    const unblockedTaskIds: string[] = [];
    const landedContractIds: string[] = [];

    // Rows queued before #8 (or by a session bound to a task later) carry no task_id.
    if (!entry.task_id) {
      const derived = this.resolveLandingTaskId(entry.session_id, null);
      if (derived) {
        entry.task_id = derived;
        this.ctx.storage.sql.exec("UPDATE landing_queue SET task_id = ? WHERE id = ?", derived, entry.id);
      }
    }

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
              landed_sha: landedSha
            }
          });
          // Wakes are only queued here; completeLanding dispatches them after promotion (#29).
          wakes.push({
            event_type: "DEPENDENCY_READY",
            task_id: candidate.task_id,
            summary: `Görev '${candidate.task_id}' için bağımlılıklar tamamlandı (ready_to_land).`,
            payload: {
              task_id: candidate.task_id,
              unlocked_by_task: entry.task_id,
              landed_sha: landedSha
            }
          });
        }
      }
    }
    // Memory Decay: flag active memories referencing any file touched in this landing
    // #39: memories written by the landing's own session/task, or after the landing started,
    // already describe the new code and stay fresh.
    this.markStaleMemoriesForFiles(
      normalizedFiles,
      `İlgili dosya(lar) main dalına inen commit (${landedSha.slice(0, 8)}) ile değişti.`,
      { changed_at: entry.created_at, actor_ids: [entry.session_id, entry.task_id] }
    );
    this.ctx.storage.sql.exec("DELETE FROM symbol_claims WHERE session_id = ?", entry.session_id);

    await this.postEvent({
      projectId,
      from_session: entry.session_id,
      event_type: "LANDED",
      target_scope: "all",
      summary: `Şerit '${entry.lane_id}' main dalına indi (${landedSha.slice(0, 8)})${invalidatesAll ? " [TÜM ŞERİTLERİ GEÇERSİZ KILAR]" : ""}.`,
      payload: {
        queue_id: entry.id,
        lane_id: entry.lane_id,
        landed_sha: landedSha,
        invalidates_all: invalidatesAll,
        changed_files: normalizedFiles
      }
    });
    return wakes;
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

  getRetentionPolicy(): RetentionPolicy {
    const raw = this.getMeta("retention_json");
    if (!raw) return DEFAULT_RETENTION;
    try {
      return RetentionPolicySchema.parse(JSON.parse(raw));
    } catch {
      return DEFAULT_RETENTION;
    }
  }

  /** Merges `retention` into the stored policy (#48); unknown keys are rejected. */
  async setRetentionPolicy(input: {
    projectId: string;
    retention: Partial<RetentionPolicy>;
  }): Promise<{ ok: true; retention: RetentionPolicy }> {
    this.ensureProjectId(input.projectId);
    const patch = RetentionPolicyPatchSchema.strict().parse(input.retention);
    const merged = RetentionPolicySchema.parse({ ...this.getRetentionPolicy(), ...patch });
    this.setMeta("retention_json", JSON.stringify(merged));
    return { ok: true, retention: merged };
  }

  /**
   * Deletes what no longer serves coordination (#48). Runs from the alarm at most once per
   * `pruneIntervalMinutes` unless `force`; each table loses at most PRUNE_BATCH_ROWS rows per run.
   */
  async pruneStorage(input: { now?: number; force?: boolean } = {}): Promise<PruneReport> {
    const now = input.now ?? Date.now();
    const policy = this.getRetentionPolicy();
    const report: PruneReport = {
      ran: false,
      sessions: 0,
      landing_rows: 0,
      landed_commits: 0,
      events: 0,
      landed_patches_dropped: 0,
      patch_blobs: 0,
      r2_objects: 0,
      wake_outbox: 0,
      claim_overrides: 0
    };
    const last = Number(this.getMeta("last_prune_at") ?? "0");
    if (!input.force && now - last < policy.pruneIntervalMinutes * 60_000) return report;
    this.setMeta("last_prune_at", String(now), now);
    report.ran = true;

    const sql = this.ctx.storage.sql;
    // Counted before deleting: rowsWritten also counts index writes, so it is not a row count.
    const del = (table: string, where: string, ...params: unknown[]): number => {
      const pick = `SELECT rowid FROM ${table} WHERE ${where} LIMIT ${PRUNE_BATCH_ROWS}`;
      const n = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM (${pick})`, ...params).one().n;
      if (n > 0) sql.exec(`DELETE FROM ${table} WHERE rowid IN (${pick})`, ...params);
      return n;
    };

    report.sessions = del(
      "sessions",
      "status != 'active' AND last_heartbeat < ?",
      now - policy.sessionDays * DAY_MS
    );
    report.landing_rows = del(
      "landing_queue",
      "status NOT IN ('waiting', 'token_granted') AND COALESCE(updated_at, created_at) < ?",
      now - policy.landingDays * DAY_MS
    );
    const maxSeq = sql.exec<{ m: number | null }>("SELECT MAX(seq) AS m FROM landed_commits").one().m;
    if (maxSeq !== null) {
      report.landed_commits = del("landed_commits", "seq <= ?", maxSeq - policy.landedCommitsKeep);
    }
    report.events = del("events", "created_at < ?", now - policy.eventDays * DAY_MS);
    const eventCount = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM events").one().n;
    if (eventCount > policy.eventMaxRows) {
      const cut = sql
        .exec<{ created_at: number }>(
          "SELECT created_at FROM events ORDER BY created_at DESC LIMIT 1 OFFSET ?",
          policy.eventMaxRows
        )
        .toArray()[0];
      if (cut) report.events += del("events", "created_at <= ?", cut.created_at);
    }
    report.wake_outbox = del(
      "wake_outbox",
      "status NOT IN ('pending', 'delivering') AND updated_at < ?",
      now - policy.wakeOutboxDays * DAY_MS
    );
    report.claim_overrides = del("claim_overrides", "expires_at <= ?", now);

    // Patches of long-landed tasks: the change is on main, the blob is dead weight.
    const landedCutoff = now - policy.landedPatchDays * DAY_MS;
    report.landed_patches_dropped = sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM tasks WHERE status = 'landed' AND patch_ref IS NOT NULL AND updated_at < ?",
        landedCutoff
      )
      .one().n;
    if (report.landed_patches_dropped > 0) {
      sql.exec(
        "UPDATE tasks SET patch_ref = NULL WHERE status = 'landed' AND patch_ref IS NOT NULL AND updated_at < ?",
        landedCutoff
      );
    }

    const graceCutoff = now - policy.orphanPatchGraceMinutes * 60_000;
    report.patch_blobs = del(
      "patch_blobs",
      `created_at < ? AND ('sqlite:' || patch_key) NOT IN (SELECT patch_ref FROM tasks WHERE patch_ref IS NOT NULL)`,
      graceCutoff
    );
    report.r2_objects = await this.pruneOrphanR2Patches(graceCutoff);
    return report;
  }

  /**
   * One R2 list page per run (list returns at most 1000 keys and delete takes at most 1000:
   * https://developers.cloudflare.com/r2/api/workers/workers-api-reference/); the cursor is kept
   * in project_meta so the next run continues.
   */
  private async pruneOrphanR2Patches(graceCutoff: number): Promise<number> {
    const bucket = this.env.ARTIFACTS_BUCKET;
    if (!bucket) return 0;
    const projectId = this.getMeta("project_id") ?? "default";
    const cursor = this.getMeta("r2_prune_cursor") ?? undefined;
    const listing = await bucket.list({ prefix: `patches/${projectId}/`, limit: 1000, cursor });
    const referenced = new Set(
      this.ctx.storage.sql
        .exec<{ patch_ref: string }>("SELECT patch_ref FROM tasks WHERE patch_ref LIKE 'r2:%'")
        .toArray()
        .map((r) => r.patch_ref.slice(3))
    );
    const orphans = listing.objects
      .filter((o) => !referenced.has(o.key) && o.uploaded.getTime() < graceCutoff)
      .map((o) => o.key);
    if (orphans.length > 0) await bucket.delete(orphans);
    if (listing.truncated) {
      this.setMeta("r2_prune_cursor", listing.cursor);
    } else {
      this.ctx.storage.sql.exec("DELETE FROM project_meta WHERE key = 'r2_prune_cursor'");
    }
    return orphans.length;
  }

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

    // Dead tokens and dead waiters are closed before promotion, so a dead entry never gets it.
    const expiredLandingCount = this.expireDeadLandingEntries(now);
    const promoted = this.promoteNextWaitingLanding(now);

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

    if (expiredClaimsCount > 0 || expiredLandingCount > 0 || staleSessionsCount > 0 || promoted) {
      this.broadcastWs({
        type: "STATE_CHANGED",
        reason: "alarm_cleanup",
        timestamp: now
      });
    }

    // Retention (#48): throttled, batched; a failure must not stop the alarm either.
    try {
      await this.pruneStorage({ now });
    } catch (err) {
      console.error(JSON.stringify({ level: "error", where: "alarm_prune", error: String(err) }));
    }

    // Retry due wake deliveries; a failure here must not stop the alarm from rescheduling.
    // (Alarm retries stop after six failures: https://developers.cloudflare.com/durable-objects/api/alarms/)
    try {
      await this.flushWakeOutbox();
    } catch (err) {
      console.error(JSON.stringify({ level: "error", where: "alarm_wake_flush", error: String(err) }));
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

    const nextWakeDue = this.ctx.storage.sql
      .exec<{ next: number | null }>(
        `SELECT MIN(CASE status WHEN 'pending' THEN next_attempt_at ELSE updated_at + 120000 END) AS next
         FROM wake_outbox WHERE status IN ('pending', 'delivering')`
      )
      .one().next;
    const candidates: number[] = [];
    if (remainingActive > 0) candidates.push(now + DEFAULT_ALARM_INTERVAL_MS);
    if (nextWakeDue !== null) candidates.push(Math.max(nextWakeDue, Date.now() + 1000));
    if (candidates.length > 0) {
      await this.ctx.storage.setAlarm(Math.min(...candidates));
    }
  }
}

export interface CompleteLandingInput {
  projectId: string;
  queue_id: string;
  landed_sha?: string;
  status: "landed" | "aborted";
  /** Caller's session; when given it must be the holder's. */
  session_id?: string;
  /** origin/<default> sha the CLI rebased onto right before the push (fast-forward base). */
  onto_sha?: string;
  /** Logged escape hatch for completing with an expired/foreign token (push already happened). */
  override_reason?: string;
}

export interface CompleteLandingOk {
  ok: true;
  entry: LandingQueueEntry;
  promoted_next: LandingQueueEntry | null;
  main_advanced: boolean;
  latest_main_sha: string | null;
}

export interface CompleteLandingConflict {
  ok: false;
  code: "not_holder" | "expired" | "already_landed" | "not_found";
  error: string;
}

type PendingWake = {
  event_type: string;
  task_id?: string;
  summary: string;
  payload?: Record<string, unknown>;
};
