import { BrainHandoff } from "./handoff.js";
import type {
  ContractRecord,
  ContractStatus,
  ContractSubscriber,
  ContractUpdateNotice,
  TaskRecord
} from "@agent-brain/shared";

export class BrainContracts extends BrainHandoff {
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
      return { ok: false, error: `Sözleşme bulunamadı: '${input.contract_id}'` };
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

    await this.postEvent({
      projectId,
      from_session: input.session_id ?? existing.owner_task_id,
      event_type: "SKELETON_LANDED",
      target_scope: "all",
      summary: `[İSKELET İNDİ] Sözleşme '${input.contract_id}' iskelet dosyaları main'e indi (${input.skeleton_sha.slice(0, 8)}): ${input.files.join(", ")}`,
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
