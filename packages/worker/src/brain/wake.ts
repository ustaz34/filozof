import { BrainContracts } from "./contracts.js";
import type {
  WakeTargetKind,
  WakeTargetRecord,
  WsMessage
} from "@agent-brain/shared";
import {
  utf8Encoder
} from "./codec.js";

export class BrainWake extends BrainContracts {
  async registerWakeTarget(input: {
    projectId: string;
    target_id?: string;
    task_id?: string;
    kind: WakeTargetKind;
    endpoint_url?: string;
    secret_header_env?: string;
    events?: string[];
  }): Promise<WakeTargetRecord> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    const targetId = input.target_id?.trim() || `wake_${crypto.randomUUID().slice(0, 10)}`;
    const eventsJson = JSON.stringify(
      input.events && input.events.length > 0
        ? input.events
        : ["DEPENDENCY_READY", "AGENT_QUESTION", "AGENT_REPLY", "WAKE_TASK"]
    );

    this.ctx.storage.sql.exec(
      `INSERT INTO wake_targets (target_id, task_id, kind, endpoint_url, secret_header_env, events_json, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(target_id) DO UPDATE SET
         task_id = excluded.task_id,
         kind = excluded.kind,
         endpoint_url = excluded.endpoint_url,
         secret_header_env = excluded.secret_header_env,
         events_json = excluded.events_json,
         active = 1`,
      targetId,
      input.task_id ?? null,
      input.kind,
      input.endpoint_url ?? null,
      input.secret_header_env ?? null,
      eventsJson,
      now
    );

    return this.ctx.storage.sql
      .exec<WakeTargetRecord>("SELECT * FROM wake_targets WHERE target_id = ?", targetId)
      .one();
  }

  async listWakeTargets(projectId?: string): Promise<WakeTargetRecord[]> {
    if (projectId) this.ensureProjectId(projectId);
    return this.ctx.storage.sql
      .exec<WakeTargetRecord>("SELECT * FROM wake_targets WHERE active = 1 ORDER BY created_at DESC")
      .toArray();
  }

  async dispatchWake(input: {
    projectId: string;
    event_type: string;
    task_id?: string;
    summary: string;
    payload?: Record<string, unknown>;
  }): Promise<{ ws_notified: number; webhooks_attempted: number }> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();

    // 1. Push WAKE frame over Hibernation WebSockets (reaches `agent-brain daemon` + dashboard)
    const wakeFrame: WsMessage = {
      type: "WAKE",
      data: {
        task_id: input.task_id,
        event_type: input.event_type,
        summary: input.summary,
        payload: input.payload,
        timestamp: now
      }
    };
    this.broadcastWs(wakeFrame);
    const wsNotified = this.ctx.getWebSockets().length;

    // 2. Dispatch signed HTTP webhooks for matching active `wake_targets`
    const targets = this.ctx.storage.sql
      .exec<WakeTargetRecord>("SELECT * FROM wake_targets WHERE active = 1 AND kind = 'webhook'")
      .toArray();

    let webhooksAttempted = 0;
    for (const t of targets) {
      if (!t.endpoint_url) continue;
      if (t.task_id && input.task_id && t.task_id !== input.task_id) continue;

      let subscribedEvents: string[] = [];
      try {
        subscribedEvents = JSON.parse(t.events_json) as string[];
      } catch {
        subscribedEvents = [];
      }
      if (
        subscribedEvents.length > 0 &&
        !subscribedEvents.includes("*") &&
        !subscribedEvents.includes(input.event_type)
      ) {
        continue;
      }

      webhooksAttempted++;
      const bodyStr = JSON.stringify({
        target_id: t.target_id,
        project_id: input.projectId,
        task_id: input.task_id,
        event_type: input.event_type,
        summary: input.summary,
        payload: input.payload ?? {},
        timestamp: now
      });

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-AgentBrain-Event": input.event_type
      };

      const secretEnvName = t.secret_header_env?.trim() || "WAKE_WEBHOOK_SECRET";
      const secretVal =
        typeof this.env[secretEnvName] === "string" ? (this.env[secretEnvName] as string) : null;
      if (secretVal) {
        const key = await crypto.subtle.importKey(
          "raw",
          utf8Encoder.encode(secretVal),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"]
        );
        const sig = await crypto.subtle.sign("HMAC", key, utf8Encoder.encode(bodyStr));
        const hex = Array.from(new Uint8Array(sig))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        headers["X-AgentBrain-Signature"] = `sha256=${hex}`;
      }

      try {
        await fetch(t.endpoint_url, {
          method: "POST",
          headers,
          body: bodyStr
        });
      } catch {
        // Non-fatal; webhook endpoint unreachable should never break DO coordination
      }
    }

    return { ws_notified: wsNotified, webhooks_attempted: webhooksAttempted };
  }
}
