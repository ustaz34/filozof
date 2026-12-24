import { redactSecrets, say } from "@agent-brain/shared";
import { BrainHandoff } from "./handoff.js";
import { joinTaskIfNone } from "./inbox.js";
import type {
  ContractRecord,
  ContractStatus,
  ContractSubscriber,
  ContractUpdateNotice,
  TaskRecord
} from "@agent-brain/shared";

export type PublishContractResult =
  | { ok: true; contract: ContractRecord; notified_tasks: string[]; status_reset?: boolean; note?: string }
  | {
      ok: false;
      error: string;
      code: "not_owner" | "version_conflict";
      current_version: number;
      owner_task_id: string;
    };

export class BrainContracts extends BrainHandoff {
  /**
   * Publishes a new contract version (#40):
   * - Only the current owner task may publish a new version. Another task must pass
   *   `takeover_reason`; the takeover is logged (contracts.takeover_log_json + an INFO event).
   * - `expected_version` (optimistic concurrency): when given and the stored version differs, the
   *   write is refused with code version_conflict instead of last-writer-wins.
   * - Changing the spec of a 'landed' contract puts it back to 'locked' (or the explicit non-landed
   *   status given) and clears skeleton_landed: the landed code no longer matches the spec.
   */
  async publishContract(input: {
    projectId: string;
    contract_id: string;
    owner_task_id: string;
    spec_json: string;
    status?: ContractStatus;
    session_id?: string;
    expected_version?: number;
    takeover_reason?: string;
  }): Promise<PublishContractResult> {
    input = { ...input, spec_json: redactSecrets(input.spec_json) };
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const existing = this.ctx.storage.sql
      .exec<ContractRecord & { takeover_log_json: string | null }>(
        "SELECT * FROM contracts WHERE contract_id = ?",
        input.contract_id
      )
      .toArray()[0];

    if (existing && input.expected_version !== undefined && existing.version !== input.expected_version) {
      return {
        ok: false,
        code: "version_conflict",
        error: say(
          `Sözleşme '${input.contract_id}' şu an v${existing.version}; siz v${input.expected_version} üzerine yazmaya çalıştınız. Güncel spec'i okuyup expected_version=${existing.version} ile tekrar deneyin.`,
          `Contract '${input.contract_id}' is at v${existing.version}; you tried to write on top of v${input.expected_version}. Read the current spec and try again with expected_version=${existing.version}.`
        ),
        current_version: existing.version,
        owner_task_id: existing.owner_task_id
      };
    }
    const takeoverReason = input.takeover_reason?.trim() || "";
    // Naming the task that owns it is not owning it: somebody else may be at work on that task.
    const owner = existing ? this.liveSessionOn(existing.owner_task_id, input.session_id?.trim() || "", now) : null;
    const isTakeover = !!existing && (existing.owner_task_id !== input.owner_task_id || owner !== null);
    if (isTakeover && !takeoverReason) {
      return {
        ok: false,
        code: "not_owner",
        error: say(
          `Sözleşme '${input.contract_id}' '${existing.owner_task_id}' görevine ait${owner ? ` ve o görevde '${owner}' oturumu çalışıyor` : ""}. ${owner && !input.session_id ? "O oturum sizseniz session_id verin. " : ""}Sahipliği devralmak için takeover_reason verin (kayda geçer).`,
          `Contract '${input.contract_id}' belongs to task '${existing.owner_task_id}'${owner ? ` and session '${owner}' is working on that task` : ""}. ${owner && !input.session_id ? "If that session is you, pass session_id." : ""}To take it over, give takeover_reason (it is recorded).`
        ),
        current_version: existing.version,
        owner_task_id: existing.owner_task_id
      };
    }

    const nextVersion = existing ? existing.version + 1 : 1;
    const specChanged = !!existing && existing.spec_json !== input.spec_json;
    const statusReset = !!existing && existing.status === "landed" && specChanged;
    const nextStatus: ContractStatus = statusReset
      ? input.status && input.status !== "landed"
        ? input.status
        : "locked"
      : (input.status ?? existing?.status ?? "proposed");
    let takeoverLog: unknown[] = [];
    if (existing?.takeover_log_json) {
      try {
        const parsed = JSON.parse(existing.takeover_log_json) as unknown;
        if (Array.isArray(parsed)) takeoverLog = parsed;
      } catch {
        takeoverLog = [];
      }
    }
    if (isTakeover) {
      takeoverLog.push({
        at: now,
        from_owner: existing.owner_task_id,
        to_owner: input.owner_task_id,
        by_session: input.session_id ?? null,
        reason: takeoverReason,
        version: nextVersion
      });
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO contracts (contract_id, owner_task_id, version, status, spec_json, updated_at, takeover_log_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(contract_id) DO UPDATE SET
         owner_task_id = excluded.owner_task_id,
         version = excluded.version,
         status = excluded.status,
         spec_json = excluded.spec_json,
         updated_at = excluded.updated_at,
         takeover_log_json = excluded.takeover_log_json,
         skeleton_landed = CASE WHEN ? THEN 0 ELSE skeleton_landed END`,
      input.contract_id,
      input.owner_task_id,
      nextVersion,
      nextStatus,
      input.spec_json,
      now,
      takeoverLog.length > 0 ? JSON.stringify(takeoverLog) : null,
      statusReset ? 1 : 0
    );
    if (isTakeover) {
      await this.postEvent({
        projectId,
        from_session: input.session_id ?? input.owner_task_id,
        event_type: "INFO",
        target_scope: existing.owner_task_id,
        summary: say(
          `Sözleşme '${input.contract_id}' sahipliği '${existing.owner_task_id}' → '${input.owner_task_id}' devralındı: ${takeoverReason}`,
          `Contract '${input.contract_id}' was taken over, '${existing.owner_task_id}' → '${input.owner_task_id}': ${takeoverReason}`
        ),
        payload: {
          kind: "contract_takeover",
          contract_id: input.contract_id,
          from_owner: existing.owner_task_id,
          to_owner: input.owner_task_id,
          reason: takeoverReason
        }
      });
    }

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
          summary: say(
            `[YÜKSEK ÖNCELİK] Sözleşme '${input.contract_id}' v${nextVersion} olarak güncellendi (sahip: ${input.owner_task_id}, durum: ${nextStatus}).`,
            `[HIGH PRIORITY] Contract '${input.contract_id}' is now v${nextVersion} (owner: ${input.owner_task_id}, status: ${nextStatus}).`
          ),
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
        summary: say(
          `Sözleşme '${input.contract_id}' v${nextVersion} yayınlandı (sahip: ${input.owner_task_id}, durum: ${nextStatus}).`,
          `Contract '${input.contract_id}' v${nextVersion} was published (owner: ${input.owner_task_id}, status: ${nextStatus}).`
        ),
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

    let note: string | undefined;
    try {
      JSON.parse(input.spec_json);
    } catch {
      note = say(
        "spec_json geçerli JSON değil; olduğu gibi kaydedildi. Aboneler onu okuyacak: düz metin değilse düzeltip yeniden yayınla.",
        "spec_json is not valid JSON; it was saved as it is. Subscribers will read it: unless it is meant to be plain text, fix it and publish again."
      );
    }
    return { ok: true, contract, notified_tasks: notifiedTasks, ...(statusReset ? { status_reset: true } : {}), ...(note ? { note } : {}) };
  }

  async subscribeContract(input: {
    projectId: string;
    contract_id: string;
    task_id: string;
    /** The subscribing session: joins the task when it has none, so the updates reach it. */
    session_id?: string;
    add_dependency?: boolean;
  }): Promise<
    | { ok: true; contract: ContractRecord; subscription: ContractSubscriber; note?: string }
    | { ok: false; error: string }
  > {
    const projectId = this.ensureProjectId(input.projectId);
    const contract = this.ctx.storage.sql
      .exec<ContractRecord>("SELECT * FROM contracts WHERE contract_id = ?", input.contract_id)
      .toArray()[0];

    if (!contract) {
      return { ok: false, error: say(`Sözleşme bulunamadı: '${input.contract_id}'`, `Contract not found: '${input.contract_id}'`) };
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

    if (input.session_id) joinTaskIfNone(this.ctx.storage.sql, input.session_id, input.task_id);
    const note = this.isKnownTask(input.task_id) ? undefined : say(
      `'${input.task_id}' adlı bir görev yok: biri bu adla görev açana kadar güncellemeleri kimse görmez.`,
      `There is no task named '${input.task_id}': nobody sees the updates until somebody opens a task with that name.`
    );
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

    return { ok: true, contract, subscription, ...(note ? { note } : {}) };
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

  async markContractSkeletonLanded(input: {
    projectId: string;
    contract_id: string;
    skeleton_sha: string;
    files: string[];
    session_id?: string;
  }): Promise<{ ok: true; contract: ContractRecord; notified_tasks: string[] } | { ok: false; error: string }> {
    const projectId = this.ensureProjectId(input.projectId);
    const existing = this.ctx.storage.sql
      .exec<ContractRecord>("SELECT * FROM contracts WHERE contract_id = ?", input.contract_id)
      .toArray()[0];
    if (!existing) {
      return { ok: false, error: say(`Sözleşme bulunamadı: '${input.contract_id}'`, `Contract not found: '${input.contract_id}'`) };
    }

    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE contracts SET skeleton_landed = 1, skeleton_sha = ?, updated_at = ? WHERE contract_id = ?",
      input.skeleton_sha,
      now,
      input.contract_id
    );

    const updated = this.ctx.storage.sql
      .exec<ContractRecord>("SELECT * FROM contracts WHERE contract_id = ?", input.contract_id)
      .one();

    const subs = this.ctx.storage.sql
      .exec<ContractSubscriber>(
        "SELECT * FROM contract_subscribers WHERE contract_id = ?",
        input.contract_id
      )
      .toArray();
    const notified = subs.map((s) => s.task_id);

    // One event per subscriber: an event for "all" is only on the radar and reaches nobody.
    for (const scope of notified.length > 0 ? notified : ["all"]) await this.postEvent({
      projectId,
      from_session: input.session_id ?? existing.owner_task_id,
      event_type: "SKELETON_LANDED",
      target_scope: scope,
      summary: say(
        `[İSKELET İNDİ] Sözleşme '${input.contract_id}' iskelet dosyaları main'e indi (${input.skeleton_sha.slice(0, 8)}): ${input.files.join(", ")}`,
        `[SKELETON LANDED] The skeleton files of contract '${input.contract_id}' landed on main (${input.skeleton_sha.slice(0, 8)}): ${input.files.join(", ")}`
      ),
      payload: {
        contract_id: input.contract_id,
        skeleton_sha: input.skeleton_sha,
        files: input.files,
        notified_tasks: notified
      }
    });

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "skeleton_landed",
      timestamp: now
    });

    return { ok: true, contract: updated, notified_tasks: notified };
  }
}
