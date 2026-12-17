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
    // unless caller explicitly invokes the logged escape hatch via override_reason.
    const effectiveTaskId = this.resolveLandingTaskId(input.session_id, input.task_id);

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
        effectiveTaskId,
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
        effectiveTaskId,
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
      effectiveTaskId,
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

      // Rows queued before #8 (or by a session bound to a task later) carry no task_id.
      if (!entry.task_id) {
        const derived = this.resolveLandingTaskId(entry.session_id, null);
        if (derived) {
          entry.task_id = derived;
          this.ctx.storage.sql.exec(
            "UPDATE landing_queue SET task_id = ? WHERE id = ?",
            derived,
            entry.id
          );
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
                landed_sha: input.landed_sha
              }
            });
            await this.dispatchWake({
              projectId,
              event_type: "DEPENDENCY_READY",
              task_id: candidate.task_id,
              summary: `Görev '${candidate.task_id}' için bağımlılıklar tamamlandı (ready_to_land).`,
              payload: {
                task_id: candidate.task_id,
                unlocked_by_task: entry.task_id,
                landed_sha: input.landed_sha
              }
            });
          }
        }
      }
      // Memory Decay: flag active memories referencing any file touched in this landing
      this.markStaleMemoriesForFiles(
        normalizedFiles,
        `İlgili dosya(lar) main dalına inen commit (${input.landed_sha.slice(0, 8)}) ile değişti.`
      );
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
}
