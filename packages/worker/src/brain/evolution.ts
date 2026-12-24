import { redactSecrets, redactSecretsDeep, stripInvisible, say } from "@agent-brain/shared";
import { BrainImmunity } from "./immunity.js";
import type {
  DynamicExtensionRecord,
  ExtensionKind,
  ExtensionReviewStatus,
  UpgradeProposalRecord,
  UpgradeProposalStatus
} from "@agent-brain/shared";

type ExtensionRow = DynamicExtensionRecord & { approved_body: string | null; approved_at: number | null };

export type RegisterExtensionResult =
  | (DynamicExtensionRecord & { ok: true })
  | { ok: false; error: string; code: "kind_immutable"; existing_kind: ExtensionKind };

/**
 * What an agent may read of an extension row (#32): kv_state as is; protocol/playbook only their
 * last human-approved body. A pending revision of an approved protocol keeps serving the approved
 * body (flagged pending_revision) until a human approves the new one. Never-approved rows: null.
 */
export function agentVisibleExtension(
  row: ExtensionRow
): (DynamicExtensionRecord & { pending_revision?: boolean }) | null {
  const { approved_body, approved_at: _approvedAt, ...rec } = row;
  if (rec.kind === "kv_state") return rec;
  if (rec.review_status === "approved" && (approved_body === null || approved_body === rec.schema_or_body)) {
    return rec;
  }
  if (approved_body === null) return null;
  return { ...rec, schema_or_body: approved_body, review_status: "approved", pending_revision: true };
}

export class BrainEvolution extends BrainImmunity {
  /**
   * Registers or revises an extension (#32). The kind of an existing key is immutable: re-saving
   * a protocol as kv_state (approved on write) would skip human review. protocol/playbook
   * revisions wait for review; the previously approved body stays in force meanwhile.
   */
  async registerExtension(input: {
    projectId: string;
    key: string;
    kind: ExtensionKind;
    schema_or_body: string;
    created_by_task?: string;
  }): Promise<RegisterExtensionResult> {
    this.ensureProjectId(input.projectId);
    input = { ...input, schema_or_body: redactSecrets(stripInvisible(input.schema_or_body)) };
    const now = Date.now();
    const key = input.key.trim();
    const existing = this.ctx.storage.sql
      .exec<ExtensionRow>("SELECT * FROM dynamic_extensions WHERE key = ?", key)
      .toArray()[0];
    if (existing && existing.kind !== input.kind) {
      return {
        ok: false,
        code: "kind_immutable",
        existing_kind: existing.kind,
        error: say(
          `Uzantı '${key}' türü '${existing.kind}'; tür değiştirilemez (onay adımını atlatırdı). Farklı bir anahtar kullanın.`,
          `Extension '${key}' has kind '${existing.kind}'; the kind cannot change (that would skip the approval). Use another key.`
        )
      };
    }
    // protocol/playbook are instructions for the whole fleet: every new or changed body
    // waits for a human review. kv_state is plain shared state and is approved on write.
    const isState = input.kind === "kv_state";
    const unchangedApproved =
      !!existing && existing.review_status === "approved" && existing.schema_or_body === input.schema_or_body;
    const reviewStatus: ExtensionReviewStatus = isState || unchangedApproved ? "approved" : "pending";
    this.ctx.storage.sql.exec(
      `INSERT INTO dynamic_extensions (key, kind, schema_or_body, created_by_task, updated_at, review_status, approved_body, approved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         schema_or_body = excluded.schema_or_body,
         created_by_task = COALESCE(excluded.created_by_task, dynamic_extensions.created_by_task),
         updated_at = excluded.updated_at,
         review_status = excluded.review_status,
         approved_body = CASE WHEN ? THEN excluded.approved_body ELSE dynamic_extensions.approved_body END,
         approved_at = CASE WHEN ? THEN excluded.approved_at ELSE dynamic_extensions.approved_at END`,
      key,
      input.kind,
      input.schema_or_body,
      input.created_by_task ?? null,
      now,
      reviewStatus,
      isState ? input.schema_or_body : null,
      isState ? now : null,
      isState ? 1 : 0,
      isState ? 1 : 0
    );

    const rec = this.ctx.storage.sql
      .exec<ExtensionRow>("SELECT * FROM dynamic_extensions WHERE key = ?", key)
      .one();

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "extension_registered",
      timestamp: now
    });
    const { approved_body: _b, approved_at: _a, ...plain } = rec;
    return { ok: true, ...plain };
  }

  /**
   * Lists extensions. By default only what agents may read (see agentVisibleExtension): approved
   * bodies and kv_state. The dashboard (DASHBOARD_TOKEN) passes include_unreviewed to see the raw rows.
   */
  async queryExtensions(input?: {
    projectId?: string;
    kind?: ExtensionKind;
    key_prefix?: string;
    include_unreviewed?: boolean;
  }): Promise<DynamicExtensionRecord[]> {
    if (input?.projectId) this.ensureProjectId(input.projectId);
    const raw = this.ctx.storage.sql
      .exec<ExtensionRow>("SELECT * FROM dynamic_extensions ORDER BY updated_at DESC")
      .toArray();
    let rows: DynamicExtensionRecord[] = input?.include_unreviewed
      ? raw.map(({ approved_body: _b, approved_at: _a, ...r }) => r)
      : raw.map(agentVisibleExtension).filter((r): r is DynamicExtensionRecord => r !== null);
    if (input?.kind) {
      rows = rows.filter((r) => r.kind === input.kind);
    }
    if (input?.key_prefix) {
      rows = rows.filter((r) => r.key.startsWith(input.key_prefix!));
    }
    return rows;
  }

  /**
   * Human review of an agent-written protocol/playbook (REST route requires DASHBOARD_TOKEN).
   * approved: the current body becomes the approved body. rejected: a pending revision is dropped
   * and the last approved body (if any) is restored.
   */
  async reviewExtension(input: {
    projectId: string;
    key: string;
    review_status: ExtensionReviewStatus;
    /** SHA-256 (hex) of the body the reviewer read. Approving needs it. */
    body_sha256?: string;
  }): Promise<DynamicExtensionRecord | { changed: true } | { invisible: true } | null> {
    this.ensureProjectId(input.projectId);
    const key = input.key.trim();
    const existing = this.ctx.storage.sql
      .exec<ExtensionRow>("SELECT * FROM dynamic_extensions WHERE key = ?", key)
      .toArray()[0];
    if (!existing) return null;
    if (input.review_status === "approved") {
      // Rows from before this rule: a reader cannot approve what the page cannot show.
      if (stripInvisible(existing.schema_or_body) !== existing.schema_or_body) return { invisible: true };
      // The text may have been replaced since the page was loaded: approve what was read, or nothing.
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(existing.schema_or_body));
      const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
      if (hex !== input.body_sha256?.toLowerCase()) return { changed: true };
      const current = this.ctx.storage.sql.exec<ExtensionRow>("SELECT * FROM dynamic_extensions WHERE key = ?", key).toArray()[0];
      if (current?.schema_or_body !== existing.schema_or_body) return { changed: true };
    }
    const now = Date.now();
    if (input.review_status === "approved") {
      this.ctx.storage.sql.exec(
        "UPDATE dynamic_extensions SET review_status = 'approved', approved_body = schema_or_body, approved_at = ? WHERE key = ?",
        now,
        key
      );
    } else if (input.review_status === "rejected" && existing.approved_body !== null) {
      this.ctx.storage.sql.exec(
        "UPDATE dynamic_extensions SET review_status = 'approved', schema_or_body = approved_body WHERE key = ?",
        key
      );
    } else {
      this.ctx.storage.sql.exec(
        "UPDATE dynamic_extensions SET review_status = ? WHERE key = ?",
        input.review_status,
        key
      );
    }
    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "extension_reviewed",
      timestamp: now
    });
    const { approved_body: _b, approved_at: _a, ...plain } = this.ctx.storage.sql
      .exec<ExtensionRow>("SELECT * FROM dynamic_extensions WHERE key = ?", key)
      .one();
    return plain;
  }

  async proposeBrainUpgrade(input: {
    projectId: string;
    title: string;
    friction_evidence: string;
    proposed_change: string;
    acceptance_criteria: string;
    created_by?: string;
  }): Promise<UpgradeProposalRecord> {
    input = redactSecretsDeep(input);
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
      summary: say(
        `[ÖZ-EVRİM ÖNERİSİ] ${rec.title} (PR/Test kapısından geçirilerek bakımcı ajana atanabilir)`,
        `[IMPROVEMENT PROPOSAL] ${rec.title} (can go to a maintainer agent, through the PR/test gate)`
      ),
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
