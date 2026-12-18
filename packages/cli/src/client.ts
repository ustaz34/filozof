import type {
  AcquireLandingResult,
  AgentBrainConfig,
  CodeEdgeType,
  CodeNodeType,
  ContractRecord,
  DashboardSnapshot,
  HandoffSnapshot,
  ImpactRadiusResult,
  LandingQueueEntry,
  MemoryCategory,
  MemoryItem,
  RadarSummary,
  ResumeTaskBundle,
  SessionEnvironment,
  TaskRecord,
  WakeTargetKind,
  WakeTargetRecord
} from "@agent-brain/shared";
import type { HandoffPatchChunkResponse } from "./handoff-patch.js";
import { INDEXER_VERSION } from "./indexer.js";

export interface BrainClientOptions {
  baseUrl: string;
  projectId: string;
  apiKey: string;
}

/** API error with the HTTP status, so callers can tell retryable failures from permanent ones. */
export class AgentBrainApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null
  ) {
    super(message);
    this.name = "AgentBrainApiError";
  }
}

export class BrainClient {
  private readonly baseUrl: string;
  private readonly projectId: string;
  private readonly apiKey: string;

  constructor(options: BrainClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.projectId = options.projectId;
    this.apiKey = options.apiKey;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { timeoutMs?: number } = {}
  ): Promise<T> {
    const url = `${this.baseUrl}/api/${encodeURIComponent(this.projectId)}/${path.replace(/^\/+/, "")}`;
    let res: Response;
    let text: string;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {})
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {})
      });
      text = await res.text();
    } catch (err) {
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new AgentBrainApiError(
          `AgentBrain API hatası (${method} ${path}): ${options.timeoutMs} ms içinde yanıt gelmedi (zaman aşımı).`,
          null
        );
      }
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }

    if (!res.ok) {
      const errMsg =
        typeof parsed === "object" && parsed !== null && "error" in parsed
          ? String((parsed as { error: unknown }).error)
          : `HTTP ${res.status}: ${text.slice(0, 300)}`;
      throw new AgentBrainApiError(`AgentBrain API hatası (${method} ${path}): ${errMsg}`, res.status);
    }

    return parsed as T;
  }

  syncConfig(config: AgentBrainConfig): Promise<{ ok: true; config: AgentBrainConfig }> {
    return this.request("PUT", "config", config);
  }

  getRadar(scope?: string): Promise<RadarSummary> {
    const q = scope ? `?scope=${encodeURIComponent(scope)}` : "";
    return this.request("GET", `radar${q}`);
  }

  getSnapshot(): Promise<DashboardSnapshot> {
    return this.request("GET", "snapshot");
  }

  saveMemory(input: {
    category: MemoryCategory;
    scope?: string;
    content: string;
    supersedes_id?: string;
    created_by?: string;
  }): Promise<{ item: MemoryItem; vector_indexed: boolean }> {
    return this.request("POST", "memory", input);
  }

  saveHandoff(input: {
    task_id: string;
    session_id?: string;
    title?: string;
    lane_id?: string;
    status?: "queued" | "in_progress" | "paused" | "landed";
    depends_on?: string[];
    snapshot: HandoffSnapshot;
    patch_text?: string;
    /** Leave an existing task untouched (import mode); the reply then has skipped: true. */
    if_absent?: boolean;
  }): Promise<{ task: TaskRecord; patch_ref: string | null; skipped?: boolean }> {
    return this.request("POST", "handoff", input);
  }

  resumeTask(input: {
    task_id: string;
    new_session_id?: string;
    environment?: SessionEnvironment;
    machine_label?: string;
  }): Promise<ResumeTaskBundle> {
    return this.request("POST", "resume", input);
  }

  /** #18: one page of a stored handoff patch (worker route GET /api/:projectId/handoff/:task_id/patch). */
  getHandoffPatchChunk(taskId: string, offset: number, limit = 256 * 1024): Promise<HandoffPatchChunkResponse> {
    return this.request("GET", `handoff/${encodeURIComponent(taskId)}/patch?offset=${offset}&limit=${limit}`);
  }

  acquireLandingToken(input: {
    session_id: string;
    task_id?: string;
    lane_id: string;
    base_sha: string;
    origin_main_sha?: string;
    changed_files: string[];
    override_reason?: string;
  }): Promise<AcquireLandingResult> {
    return this.request("POST", "landing/acquire", input);
  }

  /** Marks the default-branch commit the code map matches (PUT /graph/head). */
  setCodeMapHead(input: { sha: string; branch?: string }): Promise<{ ok: true; code_map_sha: string }> {
    return this.request("PUT", "graph/head", input);
  }

  /** One POST /graph/sync. Large scans go through sendGraphSyncChunks (indexer.ts) in chunks. */
  syncCodeGraph(input: {
    indexer_version?: string;
    nodes: Array<{
      node_id: string;
      node_type: CodeNodeType;
      path_or_name: string;
      content_hash?: string | null;
      summary?: string | null;
      exports?: string[];
    }>;
    edges: Array<{
      from_node: string;
      to_node: string;
      edge_type: CodeEdgeType;
      metadata_json?: string | null;
    }>;
    deleted_paths?: string[];
    /** Who changed the files and when (#39): the worker keeps their own memories fresh. */
    session_id?: string;
    task_id?: string;
    changed_at?: number;
  }, options: { timeoutMs?: number } = {}): Promise<{
    upserted_nodes: number;
    skipped_unchanged: number;
    upserted_edges: number;
    deleted_nodes: number;
    stale_memories_marked: number;
    vector_indexed: number;
  }> {
    // The worker refuses syncs from an older indexer than the project already uses (409 stale_indexer).
    return this.request("POST", "graph/sync", { indexer_version: INDEXER_VERSION, ...input }, { timeoutMs: options.timeoutMs });
  }

  getImpactRadius(filePath: string, depth = 2): Promise<ImpactRadiusResult> {
    return this.request(
      "GET",
      `graph/impact?file=${encodeURIComponent(filePath)}&depth=${depth}`
    );
  }

  markContractSkeletonLanded(input: {
    contract_id: string;
    skeleton_sha: string;
    files: string[];
    session_id?: string;
  }): Promise<{ ok: true; contract: ContractRecord; notified_tasks: string[] }> {
    return this.request("POST", "contracts/skeleton", input);
  }

  registerWakeTarget(input: {
    target_id?: string;
    task_id?: string;
    kind: WakeTargetKind;
    endpoint_url?: string;
    secret_header_env?: string;
    events?: string[];
  }): Promise<WakeTargetRecord> {
    return this.request("POST", "wake/targets", input);
  }

  getLandingEntry(queueId: string): Promise<{ ok: true; entry: LandingQueueEntry }> {
    return this.request("GET", `landing/${encodeURIComponent(queueId)}`);
  }

  /** Extends the held landing token. 409 = not the holder / already expired (caller must not push). */
  renewLanding(input: { queue_id: string; session_id: string }): Promise<{ ok: boolean; expires_at: number }> {
    return this.request("POST", "landing/renew", input);
  }

  /**
   * Drops a queue entry (waiting or granted) so the queue moves on. Falls back to
   * `landing/complete {status:"aborted"}` on workers that predate the abort route.
   */
  async abortLanding(input: { queue_id: string; session_id: string; reason?: string }): Promise<{ ok: boolean }> {
    try {
      return await this.request<{ ok: boolean }>("POST", "landing/abort", input);
    } catch (err) {
      if (err instanceof AgentBrainApiError && err.status === 404 && /Unknown API route/.test(err.message)) {
        await this.completeLanding({ queue_id: input.queue_id, status: "aborted" });
        return { ok: true };
      }
      throw err;
    }
  }

  completeLanding(input: {
    queue_id: string;
    landed_sha?: string;
    status: "landed" | "aborted";
  }): Promise<{ entry: LandingQueueEntry; promoted_next: LandingQueueEntry | null }> {
    return this.request("POST", "landing/complete", input);
  }
}
