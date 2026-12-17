import { BrainLanding } from "./landing.js";
import type {
  AgentMessageRecord,
  BrainAlertsEnvelope,
  BrainEvent,
  CodeEdgeRecord,
  CodeNodeRecord,
  ContractRecord,
  ContractSubscriber,
  DashboardSnapshot,
  DeadEndRecord,
  DynamicExtensionRecord,
  LandingQueueEntry,
  MemoryItem,
  SessionRecord,
  SymbolClaim,
  TaskRecord,
  UpgradeProposalRecord,
  WakeTargetRecord,
  WsMessage
} from "@agent-brain/shared";
import {
  type WsAttachment
} from "./codec.js";
import { verifyDashboardTokenValue } from "../security/auth.js";
import { VECTOR_MAX_ITEMS_PER_RUN } from "../memory/vector-queue.js";
import type { ImpactRadiusResultBounded } from "./code-graph.js";

/** Everything the Claude Code pre-edit hook needs, from ONE Durable Object RPC (#50). */
export interface PreEditBundle {
  contract_updates: Awaited<ReturnType<ProjectBrainDO["consumeUnseenContractUpdates"]>>;
  agent_messages: Awaited<ReturnType<ProjectBrainDO["consumePendingAgentMessages"]>>;
  /** null when no file_path was given (nothing to check). */
  decision: Awaited<ReturnType<ProjectBrainDO["checkPreEdit"]>> | null;
  config: Awaited<ReturnType<ProjectBrainDO["getProjectConfig"]>>;
  impact: ImpactRadiusResultBounded | null;
  dead_ends: DeadEndRecord[];
}

export class ProjectBrainDO extends BrainLanding {
  /**
   * Compact piggyback alert envelope attached to every MCP tool response (`_brain_alerts`)
   * so agents stay coordinated even when HTTP hooks are unavailable (e.g. cloud sessions).
   */
  async consumeBrainAlerts(input: {
    projectId: string;
    session_id?: string;
    task_id?: string;
  }): Promise<BrainAlertsEnvelope | null> {
    const projectId = this.ensureProjectId(input.projectId);
    const contractUpdates = await this.consumeUnseenContractUpdates({
      projectId,
      session_id: input.session_id,
      task_id: input.task_id
    });
    const msgs = await this.consumePendingAgentMessages({
      projectId,
      session_id: input.session_id,
      task_id: input.task_id
    });
    const deadEnds = input.session_id
      ? await this.consumeRelevantDeadEnds({
          projectId,
          session_id: input.session_id,
          // Only the 3 shown are marked seen; the rest come in later envelopes (#41).
          limit: 3
        })
      : [];

    const alerts: BrainAlertsEnvelope = {};
    if (contractUpdates.length > 0) {
      alerts.contract_updates = contractUpdates;
    }
    if (msgs.open_questions.length > 0) {
      alerts.open_questions = msgs.open_questions.map((q) => ({
        id: q.id,
        from_task_id: q.from_task_id,
        question: q.question
      }));
    }
    if (msgs.answered_questions.length > 0) {
      alerts.answered_questions = msgs.answered_questions.map((a) => ({
        id: a.id,
        to_task_id: a.to_task_id,
        question: a.question,
        answer: a.answer ?? ""
      }));
    }
    if (deadEnds.length > 0) {
      alerts.dead_ends = deadEnds.map((d) => ({
        id: d.id,
        symptom: d.symptom,
        tried_approach: d.tried_approach,
        why_failed: d.why_failed
      }));
    }

    return Object.keys(alerts).length > 0 ? alerts : null;
  }

  /**
   * Pre-edit hook bundle (#50). The hook (packages/worker/src/hooks/handler.ts, pre-edit) used
   * to make 6 DO RPCs per edit with a file path (consumeUnseenContractUpdates,
   * consumePendingAgentMessages, checkPreEdit, getProjectConfig, getImpactRadius depth 2,
   * consumeRelevantDeadEnds), and consumeRelevantDeadEnds ran a second impact BFS internally.
   * This does the same work in one RPC and one BFS: the depth-2 impact's direct neighbours feed
   * the dead-end match. Order matches the hook: consume contract updates/messages, then check.
   */
  async preEditBundle(input: {
    projectId: string;
    session_id?: string;
    task_id?: string;
    file_path?: string;
    symbol_name?: string;
    override_reason?: string;
    impact_depth?: number;
  }): Promise<PreEditBundle> {
    const projectId = this.ensureProjectId(input.projectId);
    const contract_updates = await this.consumeUnseenContractUpdates({
      projectId,
      session_id: input.session_id,
      task_id: input.task_id
    });
    const agent_messages = await this.consumePendingAgentMessages({
      projectId,
      session_id: input.session_id,
      task_id: input.task_id
    });
    const config = await this.getProjectConfig(projectId);
    const filePath = input.file_path?.trim();
    if (!filePath) {
      return { contract_updates, agent_messages, decision: null, config, impact: null, dead_ends: [] };
    }
    const decision = await this.checkPreEdit({
      projectId,
      session_id: input.session_id,
      file_path: filePath,
      symbol_name: input.symbol_name,
      override_reason: input.override_reason
    });
    const impact = await this.getImpactRadius({ projectId, file_path: filePath, depth: input.impact_depth ?? 2 });
    const dead_ends = input.session_id
      ? await this.consumeRelevantDeadEnds({
          projectId,
          session_id: input.session_id,
          file_path: filePath,
          neighbor_paths: impact.direct_neighbors
        })
      : [];
    return { contract_updates, agent_messages, decision, config, impact, dead_ends };
  }

  /**
   * Alarm: the landing/session cleanup in BrainLanding.alarm() first, then one bounded pass of
   * the vector queue (#16/#17); the alarm is re-armed while vector work is due. Also prunes
   * dead ends / dead_end_seen / agent_messages (#48). Superseded-memory vectors are deleted by
   * the vector queue itself.
   */
  override async alarm(): Promise<void> {
    await super.alarm();
    this.pruneImmunityTables();
    await this.runVectorQueue({ maxItems: VECTOR_MAX_ITEMS_PER_RUN });
    await this.scheduleVectorWork();
  }

  // ---------------------------------------------------------------------------
  // 8. Dashboard Snapshot & WebSocket Hibernation API
  // ---------------------------------------------------------------------------

  /**
   * `include_unreviewed` (#32): only a caller proven to hold DASHBOARD_TOKEN (the human reviewer)
   * sees pending/rejected protocol and playbook bodies; everyone else (BRAIN_API_KEY = agents)
   * gets the agent view: approved bodies and kv_state only.
   */
  async getDashboardSnapshot(
    projectId?: string,
    opts: { include_unreviewed?: boolean } = {}
  ): Promise<DashboardSnapshot> {
    const pid = this.ensureProjectId(projectId);
    const now = Date.now();

    const contractsRaw = this.ctx.storage.sql
      .exec<ContractRecord>("SELECT * FROM contracts ORDER BY updated_at DESC LIMIT 50")
      .toArray();
    const subsRaw = this.ctx.storage.sql
      .exec<ContractSubscriber>("SELECT * FROM contract_subscribers")
      .toArray();
    const subMap = new Map<string, string[]>();
    for (const s of subsRaw) {
      const list = subMap.get(s.contract_id) ?? [];
      list.push(`${s.task_id} (v${s.seen_version})`);
      subMap.set(s.contract_id, list);
    }

    return {
      project_id: pid,
      latest_main_sha: this.getMeta("latest_main_sha"),
      sessions: this.ctx.storage.sql
        .exec<SessionRecord>("SELECT * FROM sessions ORDER BY last_heartbeat DESC LIMIT 50")
        .toArray(),
      claims: this.ctx.storage.sql
        .exec<SymbolClaim>(
          "SELECT * FROM symbol_claims WHERE expires_at > ? ORDER BY created_at DESC",
          now
        )
        .toArray(),
      events: this.ctx.storage.sql
        .exec<BrainEvent>("SELECT * FROM events ORDER BY created_at DESC LIMIT 50")
        .toArray(),
      memories: this.ctx.storage.sql
        .exec<MemoryItem>("SELECT * FROM memory_items ORDER BY created_at DESC LIMIT 100")
        .toArray(),
      tasks: this.ctx.storage.sql
        .exec<TaskRecord>("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 50")
        .toArray(),
      contracts: contractsRaw.map((c) => ({
        ...c,
        subscribers: subMap.get(c.contract_id) ?? []
      })),
      landing_queue: this.ctx.storage.sql
        .exec<LandingQueueEntry>("SELECT * FROM landing_queue ORDER BY created_at DESC LIMIT 30")
        .toArray(),
      code_nodes: this.ctx.storage.sql
        .exec<CodeNodeRecord>("SELECT * FROM code_nodes ORDER BY updated_at DESC LIMIT 200")
        .toArray(),
      code_edges: this.ctx.storage.sql
        .exec<CodeEdgeRecord>("SELECT * FROM code_edges LIMIT 400")
        .toArray(),
      dead_ends: this.ctx.storage.sql
        .exec<DeadEndRecord>("SELECT * FROM dead_ends ORDER BY created_at DESC LIMIT 50")
        .toArray(),
      agent_messages: this.ctx.storage.sql
        .exec<AgentMessageRecord>("SELECT * FROM agent_messages ORDER BY created_at DESC LIMIT 50")
        .toArray(),
      upgrade_proposals: this.ctx.storage.sql
        .exec<UpgradeProposalRecord>("SELECT * FROM upgrade_proposals ORDER BY created_at DESC LIMIT 30")
        .toArray(),
      dynamic_extensions: (await this.queryExtensions({ include_unreviewed: opts.include_unreviewed === true })).slice(0, 50),
      wake_targets: this.ctx.storage.sql
        .exec<WakeTargetRecord>("SELECT * FROM wake_targets WHERE active = 1 ORDER BY created_at DESC LIMIT 30")
        .toArray(),
      timestamp: now
    };
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const projectId = url.searchParams.get("projectId") ?? undefined;
    if (projectId) {
      this.ensureProjectId(projectId);
    }

    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const preAuthed = request.headers.get("X-Brain-Ws-Authenticated") === "1";
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server, ["dashboard"]);
      // Header-authenticated upgrades can't tell DASHBOARD_TOKEN from BRAIN_API_KEY here, so they
      // get the agent view; the dashboard authenticates with an AUTH frame (human below).
      server.serializeAttachment({
        authenticated: preAuthed,
        projectId,
        human: false
      } satisfies WsAttachment);

      if (preAuthed) {
        const snapshot = await this.getDashboardSnapshot(projectId);
        server.send(JSON.stringify({ type: "SNAPSHOT", data: snapshot } satisfies WsMessage));
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    return Response.json(await this.getDashboardSnapshot(projectId));
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    const att = (ws.deserializeAttachment() as WsAttachment | null) ?? {
      authenticated: false
    };

    try {
      const parsed = JSON.parse(text) as { type?: string; token?: string };

      if (!att.authenticated) {
        if (parsed.type === "AUTH" && typeof parsed.token === "string") {
          const ok = await verifyDashboardTokenValue(
            parsed.token,
            this.env.DASHBOARD_TOKEN,
            this.env.BRAIN_API_KEY
          );
          if (ok) {
            const human = await verifyDashboardTokenValue(parsed.token, this.env.DASHBOARD_TOKEN, undefined);
            ws.serializeAttachment({
              authenticated: true,
              projectId: att.projectId,
              human
            } satisfies WsAttachment);
            const snap = await this.getDashboardSnapshot(att.projectId, { include_unreviewed: human });
            ws.send(JSON.stringify({ type: "SNAPSHOT", data: snap } satisfies WsMessage));
            return;
          }
        }
        ws.close(1008, "Unauthorized");
        return;
      }

      if (parsed.type === "PING") {
        ws.send(JSON.stringify({ type: "PONG", timestamp: Date.now() } satisfies WsMessage));
      } else if (parsed.type === "REQUEST_SNAPSHOT") {
        const snap = await this.getDashboardSnapshot(att.projectId, { include_unreviewed: att.human === true });
        ws.send(JSON.stringify({ type: "SNAPSHOT", data: snap } satisfies WsMessage));
      }
    } catch {
      if (!att.authenticated) {
        ws.close(1008, "Unauthorized");
      }
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): Promise<void> {
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
      ws.close(code, reason);
    } else {
      ws.close();
    }
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // ignore
    }
  }
}
