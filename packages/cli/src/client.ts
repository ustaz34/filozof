import { LANG_HEADER, lang, say } from "@agent-brain/shared";
import type { UsageAnswer } from "./usage-report.js";
import type { FileInterfaceChange } from "./api-diff.js";
import type { BrokenCheck } from "./release-checks.js";
import type {
  AcquireLandingResult,
  AgentBrainConfig,
  BrainStatus,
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
    readonly status: number | null,
    /** Machine-readable `code` of the error body, when there is one. */
    readonly code: string | null = null
  ) {
    super(message);
    this.name = "AgentBrainApiError";
  }
}

/** A landing request that hangs would let the token run out before it is tried again. */
const LANDING_TIMEOUT_MS = 15_000;
/** A request nobody set a limit for must not hang for ever either; the slowest ones send a patch over a slow line. */
const DEFAULT_TIMEOUT_MS = 180_000;

export interface BackupRow {
  t: string;
  r: Record<string, unknown>;
}

export class BrainClient {
  readonly baseUrl: string;
  private readonly projectId: string;
  readonly apiKey: string;

  constructor(options: BrainClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.projectId = options.projectId;
    this.apiKey = options.apiKey;
  }

  exportPage(cursor?: string): Promise<{ schema_version: number; rows: BackupRow[]; next_cursor: string | null }> {
    return this.request("GET", `backup${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
  }

  importPage(input: { import_id: string; rows: BackupRow[]; done?: boolean }): Promise<{ imported: number; skipped: number }> {
    return this.request("POST", "backup", input);
  }

  restoreProject(to: { at: number } | { bookmark: string }): Promise<{ bookmark: string; undo_bookmark: string }> {
    return this.request("POST", `restore?confirm=${encodeURIComponent(this.projectId)}`, to);
  }

  deleteRecord(kind: string, id: string): Promise<{ ok: true }> {
    return this.request("DELETE", `records/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`);
  }

  deleteProjectStep(): Promise<{ done: boolean; vectors: number; files: number }> {
    return this.request("DELETE", `project?confirm=${encodeURIComponent(this.projectId)}`);
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { timeoutMs?: number } = {}
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const url = `${this.baseUrl}/api/${encodeURIComponent(this.projectId)}/${path.replace(/^\/+/, "")}`;
    let res: Response;
    let text: string;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          [LANG_HEADER]: lang(),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {})
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs)
      });
      text = await res.text();
    } catch (err) {
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new AgentBrainApiError(
          say(
            `Trunkmates API hatası (${method} ${path}): ${timeoutMs} ms içinde yanıt gelmedi (zaman aşımı).`,
            `Trunkmates API error (${method} ${path}): no answer within ${timeoutMs} ms (timeout).`
          ),
          null
        );
      }
      // Node only says "fetch failed"; the reason is in its cause.
      const cause = err instanceof Error && err.cause instanceof Error ? err.cause : null;
      const why = cause ? (cause as { code?: string }).code ?? cause.message : err instanceof Error ? err.message : String(err);
      throw new AgentBrainApiError(say(`Beyne ulaşılamadı: ${this.baseUrl} (${why}).`, `The brain could not be reached: ${this.baseUrl} (${why}).`), null);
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
      const code = typeof parsed === "object" && parsed !== null && "code" in parsed ? String((parsed as { code: unknown }).code) : null;
      throw new AgentBrainApiError(say(`Trunkmates API hatası (${method} ${path}): ${errMsg}`, `Trunkmates API error (${method} ${path}): ${errMsg}`), res.status, code);
    }

    return parsed as T;
  }

  getContracts(): Promise<{ contracts: { contract_id: string }[] }> {
    return this.request("GET", "contracts", undefined, { timeoutMs: 10_000 });
  }

  /** Test records another machine shared, packed; null: none. */
  async getTestRecords(key: string): Promise<{ payload: string; full_at: number } | null> {
    const r = await this.request<{ record: { payload: string; full_at: number } | null }>("GET", `test-records/${key}`, undefined, { timeoutMs: 30_000 });
    return r.record;
  }

  putTestRecords(input: { key: string; full_at: number; payload: string; session_id: string }): Promise<{ ok: true; kept: boolean }> {
    const { key, ...body } = input;
    return this.request("PUT", `test-records/${key}`, body, { timeoutMs: 60_000 });
  }

  getConfig(): Promise<{ config?: AgentBrainConfig | null }> {
    return this.request("GET", "config", undefined, { timeoutMs: 10_000 });
  }

  syncConfig(config: AgentBrainConfig): Promise<{ ok: true; config: AgentBrainConfig }> {
    return this.request("PUT", "config", config, { timeoutMs: LANDING_TIMEOUT_MS });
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
  }): Promise<{ item: MemoryItem; vector_indexed: boolean; already_saved?: true; absorbed?: string[] }> {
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
    takeover?: boolean;
  }): Promise<{ task: TaskRecord; patch_ref: string | null; skipped?: boolean }> {
    return this.request("POST", "handoff", input);
  }

  resumeTask(input: {
    task_id: string;
    new_session_id?: string;
    environment?: SessionEnvironment;
    machine_label?: string;
    /** Read the bundle without taking the task over. */
    peek?: boolean;
    takeover?: boolean;
    takeover_reason?: string;
  }): Promise<ResumeTaskBundle> {
    return this.request("POST", "resume", input);
  }

  /** Paths of every file in the brain's code map. */
  getUsage(days: number): Promise<{ usage: UsageAnswer }> {
    return this.request("GET", `usage?days=${days}`);
  }

  getStatus(): Promise<{ status: BrainStatus }> {
    return this.request("GET", "status");
  }

  listCodeMapFiles(): Promise<{ files: string[] }> {
    return this.request("GET", "graph/files");
  }

  /** The task and its last handoff, or null when there is none yet. */
  async getTask(taskId: string): Promise<{ task: TaskRecord; handoff_snapshot: HandoffSnapshot | null } | null> {
    try {
      return await this.request("GET", `tasks/${encodeURIComponent(taskId)}`);
    } catch (err) {
      if (err instanceof AgentBrainApiError && err.status === 404) return null;
      throw err;
    }
  }

  /** #18: one page of a stored handoff patch (worker route GET /api/:projectId/handoff/:task_id/patch). */
  getHandoffPatchChunk(taskId: string, offset: number, limit = 256 * 1024, place?: string): Promise<HandoffPatchChunkResponse> {
    return this.request("GET", `handoff/${encodeURIComponent(taskId)}/patch?offset=${offset}&limit=${limit}${place ? `&place=${place}` : ""}`);
  }

  saveWorkBackup(input: {
    session_id: string;
    place: string;
    label: string;
    branch?: string;
    base_sha: string;
    patch_text: string;
    files: number;
    skipped: Array<{ path: string; reason: string }>;
  }): Promise<{ ok: true; task_id: string }> {
    return this.request("POST", "work-backup", input);
  }

  acquireLandingToken(input: {
    session_id: string;
    task_id?: string;
    lane_id: string;
    base_sha: string;
    origin_main_sha?: string;
    changed_files: string[];
    imports?: string[] | null;
    override_reason?: string;
    attempt_id?: string;
  }): Promise<AcquireLandingResult> {
    return this.request("POST", "landing/acquire", input, { timeoutMs: LANDING_TIMEOUT_MS });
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
    return this.request("GET", `landing/${encodeURIComponent(queueId)}`, undefined, { timeoutMs: LANDING_TIMEOUT_MS });
  }

  /** Tells the brain which exported interfaces changed on the default branch (api-diff.ts). */
  reportInterfaceChanges(input: {
    session_id?: string;
    sha?: string;
    shas?: string[];
    changed_files: string[];
    changes: FileInterfaceChange[];
  }): Promise<{ ok: true; notified: string[] }> {
    return this.request("POST", "interface-changes", input);
  }

  /** Things people here deploy by hand that this landing changed and nobody has deployed since. */
  landedNotLive(input: { sha: string; gone: string[] }): Promise<{ ok: true; pending: Array<{ resource: string; because: string }> }> {
    return this.request("POST", "landed-deploys", input);
  }

  /** Checks (CI, deploy) a landed commit turned red: tells the session that landed it. */
  reportBrokenChecks(input: { session_id: string; task_id?: string; sha: string; broken: BrokenCheck[] }): Promise<{ ok: true; told: string }> {
    return this.request("POST", "broken-checks", input);
  }

  /** Whether everything between the tested base and `onto_sha` is a recorded landing that leaves this work alone. */
  checkLanding(input: { queue_id: string; base_sha: string; onto_sha: string; changed_files: string[] }): Promise<{ ok: true; reverify_required: boolean; reason?: string }> {
    return this.request("POST", "landing/check", input, { timeoutMs: LANDING_TIMEOUT_MS });
  }

  /** Extends the held landing token. 409 = not the holder / already expired (caller must not push). */
  renewLanding(input: { queue_id: string; session_id: string }): Promise<{ ok: boolean; expires_at: number }> {
    return this.request("POST", "landing/renew", input, { timeoutMs: LANDING_TIMEOUT_MS });
  }

  /**
   * Drops a queue entry (waiting or granted) so the queue moves on. Falls back to
   * `landing/complete {status:"aborted"}` on workers that predate the abort route.
   */
  async abortLanding(input: { queue_id: string; session_id: string; reason?: string }): Promise<{ ok: boolean }> {
    try {
      return await this.request<{ ok: boolean }>("POST", "landing/abort", input, { timeoutMs: LANDING_TIMEOUT_MS });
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
    session_id?: string;
    onto_sha?: string;
    override_reason?: string;
  }): Promise<{ entry: LandingQueueEntry; promoted_next: LandingQueueEntry | null }> {
    return this.request("POST", "landing/complete", input, { timeoutMs: 2 * LANDING_TIMEOUT_MS });
  }
}
