import { BrainImmunity } from "./immunity.js";
import type {
  DynamicExtensionRecord,
  ExtensionKind,
  ExtensionReviewStatus,
  UpgradeProposalRecord,
  UpgradeProposalStatus
} from "@agent-brain/shared";

export class BrainEvolution extends BrainImmunity {
  async registerExtension(input: {
    projectId: string;
    key: string;
    kind: ExtensionKind;
    schema_or_body: string;
    created_by_task?: string;
  }): Promise<DynamicExtensionRecord> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    // protocol/playbook are instructions for the whole fleet: every new or changed body
    // waits for a human review. kv_state is plain shared state and is approved on write.
    const reviewStatus: ExtensionReviewStatus = input.kind === "kv_state" ? "approved" : "pending";
    this.ctx.storage.sql.exec(
      `INSERT INTO dynamic_extensions (key, kind, schema_or_body, created_by_task, updated_at, review_status)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         kind = excluded.kind,
         schema_or_body = excluded.schema_or_body,
         created_by_task = COALESCE(excluded.created_by_task, dynamic_extensions.created_by_task),
         updated_at = excluded.updated_at,
         review_status = excluded.review_status`,
      input.key.trim(),
      input.kind,
      input.schema_or_body,
      input.created_by_task ?? null,
      now,
      reviewStatus
    );

    const rec = this.ctx.storage.sql
      .exec<DynamicExtensionRecord>(
        "SELECT * FROM dynamic_extensions WHERE key = ?",
        input.key.trim()
      )
      .one();

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "extension_registered",
      timestamp: now
    });
    return rec;
  }

  /**
   * Lists extensions. By default only reviewed ones (approved protocol/playbook and kv_state)
   * are returned, because this is what agents read. The dashboard passes include_unreviewed.
   */
  async queryExtensions(input?: {
    projectId?: string;
    kind?: ExtensionKind;
    key_prefix?: string;
    include_unreviewed?: boolean;
  }): Promise<DynamicExtensionRecord[]> {
    if (input?.projectId) this.ensureProjectId(input.projectId);
    let rows = this.ctx.storage.sql
      .exec<DynamicExtensionRecord>("SELECT * FROM dynamic_extensions ORDER BY updated_at DESC")
      .toArray();
    if (!input?.include_unreviewed) {
      rows = rows.filter((r) => r.review_status === "approved");
    }
    if (input?.kind) {
      rows = rows.filter((r) => r.kind === input.kind);
    }
    if (input?.key_prefix) {
      rows = rows.filter((r) => r.key.startsWith(input.key_prefix!));
    }
    return rows;
  }

  /** Human review of an agent-written protocol/playbook (REST route requires DASHBOARD_TOKEN). */
  async reviewExtension(input: {
    projectId: string;
    key: string;
    review_status: ExtensionReviewStatus;
  }): Promise<DynamicExtensionRecord | null> {
    this.ensureProjectId(input.projectId);
    const key = input.key.trim();
    const existing = this.ctx.storage.sql
      .exec<DynamicExtensionRecord>("SELECT * FROM dynamic_extensions WHERE key = ?", key)
      .toArray()[0];
    if (!existing) return null;
    this.ctx.storage.sql.exec(
      "UPDATE dynamic_extensions SET review_status = ? WHERE key = ?",
      input.review_status,
      key
    );
    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "extension_reviewed",
      timestamp: Date.now()
    });
    return this.ctx.storage.sql
      .exec<DynamicExtensionRecord>("SELECT * FROM dynamic_extensions WHERE key = ?", key)
      .one();
  }

  async proposeBrainUpgrade(input: {
    projectId: string;
    title: string;
    friction_evidence: string;
    proposed_change: string;
    acceptance_criteria: string;
    created_by?: string;
  }): Promise<UpgradeProposalRecord> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();
    const id = `upg_${crypto.randomUUID().slice(0, 10)}`;

    this.ctx.storage.sql.exec(
      `INSERT INTO upgrade_proposals (id, title, friction_evidence, proposed_change, acceptance_criteria, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?)`,
      id,
      input.title.trim(),
      input.friction_evidence.trim(),
      input.proposed_change.trim(),
      input.acceptance_criteria.trim(),
      input.created_by ?? null,
      now
    );

    const rec = this.ctx.storage.sql
      .exec<UpgradeProposalRecord>("SELECT * FROM upgrade_proposals WHERE id = ?", id)
      .one();

    await this.postEvent({
      projectId,
      from_session: input.created_by ?? "agent",
      event_type: "UPGRADE_PROPOSED",
      target_scope: "all",
      summary: `[ÖZ-EVRİM ÖNERİSİ] ${rec.title} (PR/Test kapısından geçirilerek bakımcı ajana atanabilir)`,
      payload: { proposal_id: rec.id }
    });

    return rec;
  }

  async updateUpgradeProposalStatus(input: {
    projectId: string;
    id: string;
    status: UpgradeProposalStatus;
  }): Promise<UpgradeProposalRecord | null> {
    this.ensureProjectId(input.projectId);
    const existing = this.ctx.storage.sql
      .exec<UpgradeProposalRecord>("SELECT * FROM upgrade_proposals WHERE id = ?", input.id)
      .toArray()[0];
    if (!existing) return null;

    this.ctx.storage.sql.exec(
      "UPDATE upgrade_proposals SET status = ? WHERE id = ?",
      input.status,
      input.id
    );
    const updated = this.ctx.storage.sql
      .exec<UpgradeProposalRecord>("SELECT * FROM upgrade_proposals WHERE id = ?", input.id)
      .one();

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "upgrade_proposal_updated",
      timestamp: Date.now()
    });
    return updated;
  }
}
