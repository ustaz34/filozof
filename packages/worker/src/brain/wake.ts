import { BrainContracts } from "./contracts.js";
import type {
  WakeTargetKind,
  WakeTargetRecord,
  WsMessage
} from "@agent-brain/shared";
import {
  utf8Encoder
} from "./codec.js";
import {
  WAKE_WEBHOOK_TIMEOUT_MS,
  checkClaudeRoutineUrl,
  checkWakeSecretEnvName,
  checkWebhookUrl,
  parseAllowedWebhookHosts
} from "../security/webhook-policy.js";

export class BrainWake extends BrainContracts {
  /** Outbound fetch used for wake deliveries (seam so tests can observe/stub deliveries). */
  protected wakeFetch(url: string, init: RequestInit): Promise<Response> {
    return fetch(url, init);
  }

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

    // Outbound webhooks only to operator-approved hosts (WAKE_WEBHOOK_ALLOWED_HOSTS), https only.
    // Claude Code Routines strictly pinned to https://api.anthropic.com/v1/claude_code/routines/<id>/fire.
    let endpointUrl: string | null = null;
    if (input.kind === "webhook") {
      const check = checkWebhookUrl(
        input.endpoint_url,
        parseAllowedWebhookHosts(this.env.WAKE_WEBHOOK_ALLOWED_HOSTS)
      );
      if (!check.ok) {
        throw new Error(`Webhook hedefi reddedildi: ${check.reason}`);
      }
      endpointUrl = check.url;
    } else if (input.kind === "claude_routine") {
      const check = checkClaudeRoutineUrl(input.endpoint_url);
      if (!check.ok) {
        throw new Error(`Claude Routine hedefi reddedildi: ${check.reason}`);
      }
      endpointUrl = check.url;
    }
    const secretCheck = checkWakeSecretEnvName(input.secret_header_env);
    if (!secretCheck.ok) {
      throw new Error(`Webhook hedefi reddedildi: ${secretCheck.reason}`);
    }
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
      endpointUrl,
      input.secret_header_env?.trim() || null,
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
  }): Promise<{
    ws_notified: number;
    webhooks_attempted: number;
    routines_fired: number;
    fired_sessions: Array<{ target_id: string; session_id?: string; session_url?: string }>;
  }> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();

    // 1. Push WAKE frame over Hibernation WebSockets (reaches `agent-brain daemon`, `agent-brain channel` + dashboard)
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

    // 2. Dispatch signed HTTP webhooks and Claude Code Routines (/fire) for matching active `wake_targets`
    const targets = this.ctx.storage.sql
      .exec<WakeTargetRecord>(
        "SELECT * FROM wake_targets WHERE active = 1 AND kind IN ('webhook', 'claude_routine')"
      )
      .toArray();

    // Re-check on every dispatch: rows written before this policy, or hosts later removed
    // from the allowlist, are skipped instead of being called.
    const allowedHosts = parseAllowedWebhookHosts(this.env.WAKE_WEBHOOK_ALLOWED_HOSTS);
    const deliveries: Promise<unknown>[] = [];
    let routinesFired = 0;
    const firedSessions: Array<{ target_id: string; session_id?: string; session_url?: string }> =
      [];

    for (const t of targets) {
      if (t.task_id && input.task_id && t.task_id !== input.task_id) continue;

      const secretCheck = checkWakeSecretEnvName(t.secret_header_env);
      if (!secretCheck.ok) continue;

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

      if (t.kind === "claude_routine") {
        const routineCheck = checkClaudeRoutineUrl(t.endpoint_url);
        if (!routineCheck.ok) continue;

        const tokenEnvName = t.secret_header_env?.trim() || "CLAUDE_ROUTINE_TOKEN";
        const routineToken =
          typeof this.env[tokenEnvName] === "string"
            ? (this.env[tokenEnvName] as string).trim()
            : "";
        if (!routineToken) {
          await this.postEvent({
            projectId: input.projectId,
            from_session: "system",
            event_type: "WAKE_TASK",
            target_scope: input.task_id ?? "all",
            summary: `[CLAUDE_ROUTINE_SKIPPED] '${t.target_id}' atlandı: '${tokenEnvName}' Cloudflare Secret tanımlı değil.`,
            payload: {
              routine_status: "skipped_missing_secret",
              target_id: t.target_id,
              secret_env: tokenEnvName
            }
          });
          continue;
        }

        const promptLines = [
          `[AgentBrain Wake] event=${input.event_type} project=${input.projectId}${input.task_id ? ` task=${input.task_id}` : ""}`,
          `Summary: ${input.summary}`
        ];
        if (input.task_id) {
          promptLines.push(
            `Next step: Call resume_task(task_id="${input.task_id}") or inspect pending AgentBrain MCP alerts/messages and continue.`
          );
        }

        routinesFired++;
        try {
          const resp = await this.wakeFetch(routineCheck.url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${routineToken}`,
              "anthropic-beta": "experimental-cc-routine-2026-04-01",
              "anthropic-version": "2023-06-01",
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ text: promptLines.join("\n") }),
            redirect: "manual",
            signal: AbortSignal.timeout(WAKE_WEBHOOK_TIMEOUT_MS)
          });

          let sessionId: string | undefined;
          let sessionUrl: string | undefined;
          if (resp.ok) {
            try {
              const data = (await resp.json()) as {
                claude_code_session_id?: string;
                claude_code_session_url?: string;
              };
              sessionId = data.claude_code_session_id;
              sessionUrl = data.claude_code_session_url;
            } catch {
              // ignore non-JSON body
            }
            firedSessions.push({
              target_id: t.target_id,
              session_id: sessionId,
              session_url: sessionUrl
            });
            await this.postEvent({
              projectId: input.projectId,
              from_session: "system",
              event_type: "WAKE_TASK",
              target_scope: input.task_id ?? "all",
              summary: `[CLAUDE_ROUTINE_FIRED] Claude Code bulut oturumu uyandırıldı (${t.target_id})${sessionUrl ? `: ${sessionUrl}` : ""}`,
              payload: {
                routine_status: "fired",
                target_id: t.target_id,
                event_type: input.event_type,
                claude_code_session_id: sessionId,
                claude_code_session_url: sessionUrl
              }
            });
          } else {
            await this.postEvent({
              projectId: input.projectId,
              from_session: "system",
              event_type: "WAKE_TASK",
              target_scope: input.task_id ?? "all",
              summary: `[CLAUDE_ROUTINE_ERROR] Claude Code Routine '${t.target_id}' HTTP ${resp.status} döndü.`,
              payload: { routine_status: "http_error", target_id: t.target_id, status: resp.status }
            });
          }
        } catch {
          // Non-fatal; unreachable routine endpoint should never break DO coordination
        }
        continue;
      }

      const urlCheck = checkWebhookUrl(t.endpoint_url, allowedHosts);
      if (!urlCheck.ok) continue;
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

      deliveries.push(
        this.wakeFetch(urlCheck.url, {
          method: "POST",
          headers,
          body: bodyStr,
          // Never follow a redirect off the approved host; never let a slow endpoint stall the DO.
          redirect: "manual",
          signal: AbortSignal.timeout(WAKE_WEBHOOK_TIMEOUT_MS)
        })
      );
    }

    // Non-fatal: an unreachable endpoint must never break DO coordination
    await Promise.allSettled(deliveries);
    const webhooksAttempted = deliveries.length;

    return {
      ws_notified: wsNotified,
      webhooks_attempted: webhooksAttempted,
      routines_fired: routinesFired,
      fired_sessions: firedSessions
    };
  }
}
