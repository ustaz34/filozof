import { type UsageReport, countUse, usageReport } from "./usage.js";
import { type ErrorNote, errorId, errorPattern, noteError } from "./errors.js";
import { type Peer, type TouchedFile, newPeers } from "./interface-notices.js";
import { type AskedBefore, type Question, afterAsking, beforeAsking } from "./questions.js";
import { type DeployEnd, type DeployStart, type PendingDeploy, beginDeploy, endDeploy, forgottenDeploys, landedNotLive } from "./deploys.js";
import { type TestRecordInput, getTestRecord, putTestRecord } from "./test-records.js";
import { type Lesson, MAX_LESSON_FILES, forgetLessons, newLessons } from "./lessons.js";
import { PROMPT_CANDIDATES, hasVectors, promptQuery, recordsForPrompt } from "./prompt-memory.js";
import { BrainBackup } from "./backup.js";
import type {
  AgentMessageRecord,
  BrainAlertsEnvelope,
  BrainEvent,
  BrainStatus,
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
import {
  type Inbox,
  type InboxAck,
  ackInbox,
  callerTasks,
  deadEndFiles,
  deadEndSeenId,
  peekAnswers,
  peekContracts,
  peekEvents,
  peekQuestions
} from "./inbox.js";
import { inLanguage } from "../language.js";
import { redactSensitiveContent, say } from "@agent-brain/shared";
import { queryVectorsByKind } from "../memory/vector.js";
import { VECTOR_MAX_ITEMS_PER_RUN, codeMapVectorCoverage, nextVectorDueAt } from "../memory/vector-queue.js";
import type { ImpactRadiusResultBounded } from "./code-graph.js";

/** Everything the Claude Code pre-edit hook needs, from ONE Durable Object RPC (#50). */
export interface PreEditBundle {
  /** Other sessions with open work in this file; each is named once. */
  peers: Peer[];
  /** What earlier sessions wrote down about this file; each is shown once. */
  lessons: Lesson[];
  /** What is waiting for the caller. Nothing is marked seen; the hook acknowledges what it showed. */
  inbox: Inbox;
  /** null when no file_path was given (nothing to check). */
  decision: Awaited<ReturnType<ProjectBrainDO["checkPreEdit"]>> | null;
  config: Awaited<ReturnType<ProjectBrainDO["getProjectConfig"]>>;
  impact: ImpactRadiusResultBounded | null;
}

/** `_brain_alerts` budget in characters; what does not fit comes with the next call. */
const ALERTS_BUDGET_CHARS = 12_000;

/** How often the alarm does the work that reads whole tables. */
const HOUSEKEEPING_MS = 60 * 60 * 1000;
/** Files of the code map in a dashboard snapshot. */
const MAP_EXCERPT_FILES = 40;

export class ProjectBrainDO extends BrainBackup {
  /** Everything waiting for this caller. Marks nothing. Dead ends only when `dead_end_limit` > 0. */
  async peekInbox(input: {
    projectId: string;
    session_id?: string;
    task_id?: string;
    file_path?: string;
    neighbor_paths?: string[];
    dead_end_limit?: number;
  }): Promise<Inbox> {
    const projectId = this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    const sid = input.session_id?.trim() || null;
    const tasks = callerTasks(sql, sid, input.task_id?.trim() || null);
    return {
      questions: peekQuestions(sql, sid, tasks),
      answers: peekAnswers(sql, sid, tasks),
      contracts: peekContracts(sql, tasks),
      events: peekEvents(sql, sid, tasks),
      dead_ends:
        sid && (input.dead_end_limit ?? 0) > 0
          ? await this.relevantDeadEnds({
              projectId,
              session_id: sid,
              file_path: input.file_path,
              neighbor_paths: input.neighbor_paths,
              limit: input.dead_end_limit
            })
          : []
    };
  }

  /** The caller showed these; each is marked only if it really belongs to the caller. */
  async acknowledgeInbox(input: { projectId: string; session_id?: string; task_id?: string; ack: InboxAck }): Promise<{ ok: true }> {
    this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    const sid = input.session_id?.trim() || null;
    ackInbox(sql, sid, callerTasks(sql, sid, input.task_id?.trim() || null), input.ack);
    return { ok: true };
  }

  /**
   * Compact piggyback alert envelope attached to MCP tool responses (`_brain_alerts`), so agents
   * stay coordinated even when hooks are unavailable. An MCP result has no "it was shown" signal:
   * what is put into the envelope is acknowledged at once (a question comes back as a reminder),
   * what does not fit the budget is left for the next call.
   */
  async consumeBrainAlerts(input: {
    projectId: string;
    session_id?: string;
    task_id?: string;
  }): Promise<BrainAlertsEnvelope | null> {
    const inbox = await this.peekInbox({ ...input, dead_end_limit: 3 });
    const alerts: BrainAlertsEnvelope = {};
    const ack: InboxAck = {};
    let used = 0;
    let more = false;
    /** The first item always goes in, however large. */
    const put = <T>(item: T, add: (item: T) => void): boolean => {
      const size = JSON.stringify(item).length;
      if (used > 0 && used + size > ALERTS_BUDGET_CHARS) {
        more = true;
        return false;
      }
      used += size;
      add(item);
      return true;
    };
    for (const q of inbox.questions) {
      put(
        {
          id: q.id,
          from_task_id: q.from_task_id,
          ...(q.from_session_id ? { from_session_id: q.from_session_id } : {}),
          question: q.question
        },
        (x) => {
          (alerts.open_questions ??= []).push(x);
          (ack.questions ??= []).push(q.id);
        }
      );
    }
    for (const a of inbox.answers) {
      put({ id: a.id, to_task_id: a.to_task_id, question: a.question, answer: a.answer ?? "" }, (x) => {
        (alerts.answered_questions ??= []).push(x);
        (ack.answers ??= []).push(a.id);
      });
    }
    for (const e of inbox.events) {
      const ok = put({ id: e.id, event_type: e.event_type, from_session: e.from_session, summary: e.summary }, (x) => {
        (alerts.events ??= []).push(x);
        ack.events_until = e.created_at;
      });
      if (!ok) {
        // The cursor is a time: do not step over an unshown event of the same millisecond.
        if (ack.events_until === e.created_at) ack.events_until = e.created_at - 1;
        break;
      }
    }
    for (const c of inbox.contracts) {
      const { task_id, ...notice } = c;
      put(notice, (x) => {
        (alerts.contract_updates ??= []).push(x);
        (ack.contracts ??= []).push([c.contract_id, task_id, c.current_version]);
      });
    }
    for (const d of inbox.dead_ends) {
      put({ id: d.id, files: deadEndFiles(d), symptom: d.symptom, tried_approach: d.tried_approach, why_failed: d.why_failed }, (x) => {
        (alerts.dead_ends ??= []).push(x);
        (ack.dead_ends ??= []).push(deadEndSeenId(d));
      });
    }
    if (used === 0) return null;
    if (more) alerts.more = true;
    await this.acknowledgeInbox({ ...input, ack });
    return alerts;
  }

  /**
   * Pre-edit hook bundle (#50): everything the hook needs in one RPC and one impact BFS (the
   * depth-2 impact's direct neighbours feed the dead-end match).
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
    const who = { projectId, session_id: input.session_id, task_id: input.task_id };
    const config = await this.getProjectConfig(projectId);
    const filePath = input.file_path?.trim();
    if (!filePath) {
      return { inbox: await this.peekInbox(who), decision: null, config, impact: null, peers: [], lessons: [] };
    }
    const decision = await this.checkPreEdit({
      projectId,
      session_id: input.session_id,
      file_path: filePath,
      symbol_name: input.symbol_name,
      override_reason: input.override_reason
    });
    const impact = await this.getImpactRadius({ projectId, file_path: filePath, depth: input.impact_depth ?? 2 });
    const inbox = await this.peekInbox({
      ...who,
      file_path: filePath,
      neighbor_paths: impact.direct_neighbors,
      dead_end_limit: 10
    });
    const peers = input.session_id && !decision.hot_append_only ? newPeers(this.ctx.storage.sql, input.session_id, filePath, Date.now()) : [];
    // A refused edit does not happen: its lessons wait for the one that does.
    const lessons = input.session_id && decision.allowed && !decision.hot_append_only ? this.lessonsFor(input.session_id, [filePath]) : [];
    return { inbox, decision, config, impact, peers, lessons };
  }

  async beforeAsking(input: { projectId: string; session_id: string; questions: Question[] }): Promise<AskedBefore[]> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    this.beat(input.session_id, now);
    return beforeAsking(this.ctx.storage.sql, input.session_id, input.questions, now);
  }
  async afterAsking(input: { projectId: string; session_id: string; questions: Array<Question & { answer: string }> }): Promise<AskedBefore[]> {
    this.ensureProjectId(input.projectId);
    return afterAsking(this.ctx.storage.sql, input.session_id, input.questions, Date.now());
  }

  async beginDeploy(input: { projectId: string; session_id: string; resources: string[] }): Promise<DeployStart> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    this.beat(input.session_id, now);
    return beginDeploy(this.ctx.storage.sql, input.session_id, input.resources, now);
  }
  async landedNotLive(input: { projectId: string; sha: string; gone: string[] }): Promise<{ ok: true; pending: PendingDeploy[] }> {
    this.ensureProjectId(input.projectId);
    return { ok: true, pending: landedNotLive(this.ctx.storage.sql, input.sha, input.gone) };
  }
  async forgottenDeploys(projectId: string): Promise<PendingDeploy[]> {
    this.ensureProjectId(projectId);
    return forgottenDeploys(this.ctx.storage.sql, Date.now());
  }
  async endDeploy(input: { projectId: string; session_id: string; end: DeployEnd }): Promise<void> {
    this.ensureProjectId(input.projectId);
    endDeploy(this.ctx.storage.sql, input.session_id, input.end, Date.now());
  }

  async countUse(projectId: string, uses: Record<string, number>): Promise<void> {
    this.ensureProjectId(projectId);
    countUse(this.ctx.storage.sql, uses, Date.now());
  }
  async getUsage(projectId: string, days: number): Promise<UsageReport> {
    this.ensureProjectId(projectId);
    return usageReport(this.ctx.storage.sql, days, Date.now());
  }

  async putTestRecord(projectId: string, input: TestRecordInput): Promise<boolean> {
    this.ensureProjectId(projectId);
    return putTestRecord(this.ctx.storage.sql, input, Date.now());
  }
  async getTestRecord(projectId: string, key: string): Promise<{ payload: string; full_at: number } | null> {
    this.ensureProjectId(projectId);
    return getTestRecord(this.ctx.storage.sql, key);
  }

  /** A note is never worth the lock decision it travels with. */
  private lessonsFor(sessionId: string, files: string[]): Lesson[] {
    try {
      return newLessons(this.ctx.storage.sql, sessionId, files, Date.now(), () => this.memoriesWithFiles());
    } catch (err) {
      this.rememberError(say("dosyanın dersleri", "lessons of the file"), err instanceof Error ? err.message : String(err));
      return [];
    }
  }

  /** What the team knows about the message a person just sent. Nothing of the message is kept. */
  async memoriesForPrompt(input: { projectId: string; session_id: string; prompt: unknown; said: unknown }): Promise<Lesson[]> {
    const projectId = this.ensureProjectId(input.projectId);
    const query = promptQuery(input.prompt, input.said, (s) => redactSensitiveContent(s).text);
    if (!query || !hasVectors(this.ctx.storage.sql)) return [];
    const found = await queryVectorsByKind(this.env, projectId, "memory", query, PROMPT_CANDIDATES, 1, true);
    return recordsForPrompt(this.ctx.storage.sql, input.session_id, found.matches, Date.now());
  }

  async forgetLessons(input: { projectId: string; session_id: string }): Promise<void> {
    this.ensureProjectId(input.projectId);
    forgetLessons(this.ctx.storage.sql, input.session_id);
  }

  /**
   * Alarm: the landing/session cleanup in BrainLanding.alarm() first, then one bounded pass of
   * the vector queue (#16/#17); the alarm is re-armed while vector work is due. Also prunes
   * dead ends / dead_end_seen / agent_messages and orphan non-file code nodes (#48). Superseded-memory vectors are deleted by
   * the vector queue itself.
   */
  override alarm(): Promise<void> {
    return inLanguage(this.language(), () => this.cleanUp());
  }

  private async cleanUp(): Promise<void> {
    await super.alarm();
    const now = Date.now();
    // The alarm comes every minute while anyone works; what reads whole tables is done once an hour.
    const hourly = now - Number(this.getMeta("last_housekeeping_at") ?? "0") >= HOUSEKEEPING_MS;
    if (hourly) {
      this.setMeta("last_housekeeping_at", String(now), now);
      for (const prune of [() => this.pruneImmunityTables(now), () => this.pruneOrphanCodeNodes(now)]) {
        try {
          prune();
        } catch (err) {
          this.rememberError(say("budama", "pruning"), err instanceof Error ? err.message : String(err));
        }
      }
    }
    const due = nextVectorDueAt(this.ctx.storage.sql);
    if (hourly || (due !== null && due <= now)) {
      const q = await this.runVectorQueue({ maxItems: VECTOR_MAX_ITEMS_PER_RUN });
      if (q.errors.length > 0) this.rememberError(say("arama dizini", "search index"), q.errors[0]!);
    }
    await this.scheduleVectorWork();
  }

  /** What `doctor` and the dashboard show about the brain itself. */
  async getStatus(projectId: string): Promise<BrainStatus> {
    this.ensureProjectId(projectId);
    const code = codeMapVectorCoverage(this.ctx.storage.sql);
    let last_error: BrainStatus["last_error"] = null;
    try {
      last_error = JSON.parse(this.getMeta("last_error") ?? "null") as BrainStatus["last_error"];
    } catch {
      // unreadable: none
    }
    return {
      database_bytes: this.ctx.storage.sql.databaseSize,
      schema_version: Number(this.getMeta("schema_version") ?? "0"),
      code_files: code.indexed + code.pending + code.skipped,
      vectors_pending: code.pending,
      last_error
    };
  }

  /**
   * Everything one finished tool step needs, in one request: the mail as it was before the step, the
   * touched files, the locks a shell command ran over, and the turn itself.
   */
  /** A shell command failed: what is known about that error, when there is something to say. */
  async noteError(input: { projectId: string; session_id: string; line: string }): Promise<ErrorNote | null> {
    this.ensureProjectId(input.projectId);
    const pattern = errorPattern(input.line);
    if (!pattern) return null;
    const id = await errorId(pattern);
    return this.ctx.storage.transactionSync(() => noteError(this.ctx.storage.sql, { id, pattern, session_id: input.session_id, now: Date.now() }));
  }

  async postToolStep(input: {
    projectId: string;
    session_id: string;
    task_id?: string;
    touched: TouchedFile[];
    restored: string[];
    check_paths: string[];
    turn: { tool_name?: string; summary: string; raw_output?: string };
    deploy?: DeployEnd;
  }) {
    if (input.deploy) endDeploy(this.ctx.storage.sql, input.session_id, input.deploy, Date.now());
    const who = { projectId: input.projectId, session_id: input.session_id, task_id: input.task_id };
    const inbox = await this.peekInbox(who);
    if (input.touched.length + input.restored.length > 0) {
      await this.recordTouchedFiles({ projectId: input.projectId, session_id: input.session_id, files: input.touched, restored: input.restored });
    }
    const decisions: Awaited<ReturnType<ProjectBrainDO["checkPreEdit"]>>[] = [];
    for (const file_path of input.check_paths) {
      decisions.push(await this.checkPreEdit({ projectId: input.projectId, session_id: input.session_id, file_path }));
    }
    // Files a command changed had no step before the edit where their lessons could be shown.
    const own = input.check_paths.filter((_, i) => !decisions[i]!.hot_append_only);
    const lessons = own.length <= MAX_LESSON_FILES ? this.lessonsFor(input.session_id, own) : [];
    const turn = await this.recordToolTurn({ ...who, ...input.turn, mark_stopped: false });
    return { inbox, decisions, turn, lessons };
  }

  // ---------------------------------------------------------------------------
  // 8. Dashboard Snapshot & WebSocket Hibernation API
  // ---------------------------------------------------------------------------

  /** The part of the code map the dashboard draws: the files being worked on and what ties them to each other. */
  private mapExcerpt(): Pick<DashboardSnapshot, "code_nodes" | "code_edges"> {
    const sql = this.ctx.storage.sql;
    const nodes = (rest: string, ...params: SqlStorageValue[]) => sql.exec<CodeNodeRecord>(`SELECT * FROM code_nodes ${rest}`, ...params).toArray();
    const touched = sql.exec<{ id: string }>("SELECT 'file:' || file_path AS id FROM session_files ORDER BY touched_at DESC LIMIT ?", MAP_EXCERPT_FILES).toArray();
    const worked = [...new Set(touched.map((t) => t.id))].flatMap((id) => nodes("WHERE node_id = ?", id));
    const shown = new Set(worked.map((n) => n.node_id));
    const newest = nodes("ORDER BY rowid DESC LIMIT ?", MAP_EXCERPT_FILES).filter((n) => !shown.has(n.node_id));
    const code_nodes = [...worked, ...newest].slice(0, MAP_EXCERPT_FILES);
    const drawn = new Set(code_nodes.map((n) => n.node_id));
    const code_edges = [...drawn].flatMap((id) => sql.exec<CodeEdgeRecord>("SELECT * FROM code_edges WHERE from_node = ?", id).toArray()).filter((e) => drawn.has(e.to_node));
    return { code_nodes, code_edges };
  }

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
      brain: await this.getStatus(pid),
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
        .exec<MemoryItem>("SELECT * FROM memory_items ORDER BY rowid DESC LIMIT 100")
        .toArray(),
      // Open tasks have an index; of the finished ones, which only grow in number, the last opened are read.
      tasks: ["NOT IN ('landed', 'ready_to_land') ORDER BY updated_at", "IN ('landed', 'ready_to_land') ORDER BY rowid"]
        .flatMap((which) => this.ctx.storage.sql.exec<TaskRecord>(`SELECT * FROM tasks WHERE status ${which} DESC LIMIT 50`).toArray())
        .sort((a, b) => b.updated_at - a.updated_at)
        .slice(0, 50),
      contracts: contractsRaw.map((c) => ({
        ...c,
        subscribers: subMap.get(c.contract_id) ?? []
      })),
      landing_queue: this.ctx.storage.sql
        .exec<LandingQueueEntry>("SELECT * FROM landing_queue ORDER BY created_at DESC LIMIT 30")
        .toArray(),
      ...this.mapExcerpt(),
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

    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      // The Worker authenticates before it contacts this DO (#35): an upgrade without its
      // marker never gets a socket, so no unauthenticated socket can sit open here.
      if (request.headers.get("X-Brain-Ws-Authenticated") !== "1") {
        return new Response("Unauthorized WebSocket", { status: 401 });
      }
      if (projectId) {
        this.ensureProjectId(projectId);
      }
      const human = request.headers.get("X-Brain-Ws-Human") === "1";
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server, ["dashboard"]);
      server.serializeAttachment({
        authenticated: true,
        projectId,
        human
      } satisfies WsAttachment);

      const snapshot = await this.getDashboardSnapshot(projectId, { include_unreviewed: human });
      server.send(JSON.stringify({ type: "SNAPSHOT", data: snapshot } satisfies WsMessage));

      return new Response(null, { status: 101, webSocket: client });
    }

    if (projectId) {
      this.ensureProjectId(projectId);
    }
    return Response.json(await inLanguage(this.language(), () => this.getDashboardSnapshot(projectId)));
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    const att = (ws.deserializeAttachment() as WsAttachment | null) ?? {
      authenticated: false
    };

    try {
      const parsed = JSON.parse(text) as { type?: string; token?: string };

      if (!att.authenticated) {
        // Not reachable for sockets accepted by fetch() above (#35); kept as a guard for
        // sockets from an older deployment that hibernated before the upgrade.
        ws.close(1008, "Unauthorized");
        return;
      }

      if (parsed.type === "PING") {
        ws.send(JSON.stringify({ type: "PONG", timestamp: Date.now() } satisfies WsMessage));
      } else if (parsed.type === "REQUEST_SNAPSHOT") {
        const snap = await inLanguage(this.language(), () => this.getDashboardSnapshot(att.projectId, { include_unreviewed: att.human === true }));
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
