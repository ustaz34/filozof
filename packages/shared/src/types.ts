import { z } from "zod";

export const PROTOCOL_VERSION = "0.4.0" as const;
export const DEFAULT_LEASE_TTL_SECONDS = 900;
export const DEFAULT_LANDING_TOKEN_TTL_SECONDS = 60;
export const DEFAULT_ALARM_INTERVAL_MS = 60_000;
/** Raised with every change of the installed hook script; the brain tells a session whose script is older. */
export const HOOK_SCRIPT_VERSION = 20;
export const MAX_VERBATIM_TURNS = 5;
export const MAX_VERBATIM_TURN_BYTES = 3 * 1024; // 3 KB UTF-8 hard cap per turn output
export const INLINE_PATCH_MAX_BYTES = 256 * 1024; // 256 KB compressed SQLite BLOB cap
export const MAX_RAW_PATCH_BYTES = 1024 * 1024; // 1 MB uncompressed cap for SQLite fallback (5 MB for R2)
export const MAX_R2_PATCH_BYTES = 5 * 1024 * 1024;

export const SessionEnvironmentSchema = z.enum(["cloud", "local"]);
export type SessionEnvironment = z.infer<typeof SessionEnvironmentSchema>;

export const SessionStatusSchema = z.enum(["active", "idle", "handed_off", "closed"]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export type SessionRecord = {
  session_id: string;
  task_id: string | null;
  environment: SessionEnvironment;
  machine_label: string | null;
  branch: string | null;
  status: SessionStatus;
  last_heartbeat: number;
  created_at: number;
};

export const ClaimSeveritySchema = z.enum(["advisory", "breaking_contract"]);
export type ClaimSeverity = z.infer<typeof ClaimSeveritySchema>;

export type SymbolClaim = {
  id: string;
  session_id: string;
  task_id: string | null;
  file_path: string;
  symbol_name: string;
  intent: string;
  severity: ClaimSeverity;
  expires_at: number;
  created_at: number;
};

export const BrainEventTypeSchema = z.enum([
  "INTERFACE_CHANGED",
  "CONTRACT_UPDATED",
  "DEPENDENCY_READY",
  "AGENT_QUESTION",
  "AGENT_REPLY",
  "WAKE_TASK",
  "DEAD_END_REPORTED",
  "SKELETON_LANDED",
  "OVERRIDE_USED",
  "UPGRADE_PROPOSED",
  "BLOCKED",
  "LANDED",
  "HANDOFF",
  "INFO"
]);
export type BrainEventType = z.infer<typeof BrainEventTypeSchema>;

export type BrainEvent = {
  id: string;
  from_session: string;
  target_scope: string;
  event_type: BrainEventType;
  summary: string;
  payload_json: string | null;
  created_at: number;
};

export const MemoryCategorySchema = z.enum([
  "architecture",
  "pitfall",
  "contract",
  "convention"
]);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const MemoryStatusSchema = z.enum(["active", "superseded"]);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

export const MemoryStalenessSchema = z.enum(["fresh", "stale_review_needed"]);
export type MemoryStaleness = z.infer<typeof MemoryStalenessSchema>;

export type MemoryItem = {
  id: string;
  category: MemoryCategory;
  scope: string;
  content: string;
  status: MemoryStatus;
  superseded_by: string | null;
  created_by: string | null;
  related_files_json: string | null;
  staleness_status: MemoryStaleness;
  stale_reason: string | null;
  created_at: number;
};

export const TaskStatusSchema = z.enum([
  "queued",
  "in_progress",
  "paused",
  "ready_to_land",
  "landed"
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export type TaskRecord = {
  task_id: string;
  title: string;
  original_goal: string;
  owner_session_id: string | null;
  lane_id: string | null;
  wip_branch: string | null;
  status: TaskStatus;
  handoff_snapshot_json: string | null;
  verbatim_tail_json: string | null;
  patch_ref: string | null;
  depends_on_json: string | null;
  updated_at: number;
  /**
   * The session's main goal, pinned by its owner (`PUT /tasks/:id/goal`). Kept apart from the
   * handoff snapshot on purpose: a later `save_handoff` rewrites `original_goal`, never this.
   */
  pinned_goal?: string | null;
  pinned_goal_updated_at?: number | null;
  /** The session that wrote the goal; null when the writer gave no session id. */
  pinned_goal_by?: string | null;
  /** 1: opened by the brain for a session that had no task (memoryPolicy.sessionTasks). */
  auto_session?: number;
};

export const ContractStatusSchema = z.enum(["proposed", "locked", "landed"]);
export type ContractStatus = z.infer<typeof ContractStatusSchema>;

export type ContractRecord = {
  contract_id: string;
  owner_task_id: string;
  version: number;
  status: ContractStatus;
  spec_json: string;
  skeleton_landed: number;
  skeleton_sha: string | null;
  updated_at: number;
};

export type ContractSubscriber = {
  contract_id: string;
  task_id: string;
  seen_version: number;
};

export interface ContractUpdateNotice {
  contract_id: string;
  owner_task_id: string;
  previous_seen_version: number;
  current_version: number;
  status: ContractStatus;
  spec_json: string;
}

export interface MissingDependency {
  id: string;
  kind: "task" | "contract";
  current_status: string;
}

export const LandingStatusSchema = z.enum([
  "waiting",
  "waiting_dependency",
  "token_granted",
  "landed",
  "reverify_required",
  "aborted"
]);
export type LandingStatus = z.infer<typeof LandingStatusSchema>;

export type LandingQueueEntry = {
  id: string;
  session_id: string;
  task_id: string | null;
  lane_id: string;
  base_sha: string;
  changed_files_json: string;
  status: LandingStatus;
  token_expires_at: number | null;
  landed_sha: string | null;
  created_at: number;
};

export interface RadarSummary {
  project_id: string;
  latest_main_sha: string | null;
  active_sessions: SessionRecord[];
  active_claims: SymbolClaim[];
  /** `addressed`: meant for one session or task, not for everybody. */
  recent_events: Array<BrainEvent & { addressed?: true }>;
  landing_queue: LandingQueueEntry[];
  /**
   * Unfinished tasks nobody is working on now: queued/paused tasks, and in-progress tasks whose
   * owner session is not active (e.g. tasks migrated from another system, or a session that died).
   * An agent continues one with resume_task. Newest first, at most 20.
   */
  open_tasks: OpenTaskSummary[];
  /**
   * Commit of the default branch the code map was last fully brought up to (set by
   * `trunkmates index` when the checkout is exactly that branch tip). null: never recorded.
   */
  code_map_sha: string | null;
  generated_at: number;
}

export interface OpenTaskSummary {
  task_id: string;
  title: string;
  status: TaskStatus;
  owner_session_id: string | null;
  /** Dependencies that have not landed yet (the task should wait for these). */
  waiting_on: string[];
  updated_at: number;
  /** Set when a session still holds the task but has been silent this long: taking over needs `takeover`. */
  owner_silent_sec?: number;
  /** Its work landed, nothing was edited since and its session ended. */
  looks_done?: boolean;
}

export interface ClaimConflictWarning {
  claim: SymbolClaim;
  owner_machine_label: string | null;
  blocking: boolean;
  message: string;
}

export interface PreEditDecision {
  allowed: boolean;
  blocking_claims: SymbolClaim[];
  advisory_notes: string[];
  hot_append_only: boolean;
  /** The file is open to the session, these symbols in it are not: only the hook knows what the edit says. */
  locked_elsewhere: SymbolClaim[];
}

export interface AcquireLandingResult {
  queue_id: string;
  status: LandingStatus;
  lane_id: string;
  effective_lock_key: string;
  token_expires_at: number | null;
  reverify_required: boolean;
  reason?: string;
  missing?: MissingDependency[];
  latest_main_sha: string | null;
}

export const CodeNodeTypeSchema = z.enum(["file", "table", "endpoint", "event", "flow"]);
export type CodeNodeType = z.infer<typeof CodeNodeTypeSchema>;

export const CodeEdgeTypeSchema = z.enum([
  "imports",
  "touches_table",
  "calls_endpoint",
  "emits_event",
  "in_flow",
  // file -> endpoint it defines: supabase/functions/<name>/index.ts -> endpoint:functions/<name>,
  // CREATE FUNCTION in a .sql file -> endpoint:rpc/<name>
  "implements"
]);
export type CodeEdgeType = z.infer<typeof CodeEdgeTypeSchema>;

export type CodeNodeRecord = {
  node_id: string;
  node_type: CodeNodeType;
  path_or_name: string;
  content_hash: string | null;
  summary: string | null;
  exports_json: string | null;
  updated_at: number;
};

export type CodeEdgeRecord = {
  from_node: string;
  to_node: string;
  edge_type: CodeEdgeType;
  metadata_json: string | null;
};

export interface ImpactRadiusResult {
  file_path: string;
  depth: number;
  direct_neighbors: string[];
  transitive_neighbors: string[];
  shared_tables: string[];
  shared_endpoints: string[];
  flows: string[];
  edges: CodeEdgeRecord[];
}

export interface CodeMapSearchResult {
  node_id: string;
  node_type: CodeNodeType;
  path_or_name: string;
  summary: string | null;
  exports: string[];
  score: number;
}

export const WakeTargetKindSchema = z.enum(["webhook", "daemon_ws", "claude_routine"]);
export type WakeTargetKind = z.infer<typeof WakeTargetKindSchema>;

export type WakeTargetRecord = {
  target_id: string;
  task_id: string | null;
  kind: WakeTargetKind;
  endpoint_url: string | null;
  secret_header_env: string | null;
  events_json: string;
  active: number;
  created_at: number;
};

export const ExtensionKindSchema = z.enum(["protocol", "playbook", "kv_state"]);
export type ExtensionKind = z.infer<typeof ExtensionKindSchema>;

export const ExtensionReviewStatusSchema = z.enum(["pending", "approved", "rejected"]);
export type ExtensionReviewStatus = z.infer<typeof ExtensionReviewStatusSchema>;

export type DynamicExtensionRecord = {
  key: string;
  kind: ExtensionKind;
  schema_or_body: string;
  created_by_task: string | null;
  updated_at: number;
  /**
   * protocol/playbook are instructions for other agents, so they start as "pending"
   * and reach agents only after a human approves them with DASHBOARD_TOKEN.
   * kv_state is plain shared state and is "approved" on write.
   */
  review_status: ExtensionReviewStatus;
};

export const UpgradeProposalStatusSchema = z.enum(["proposed", "assigned", "merged", "rejected"]);
export type UpgradeProposalStatus = z.infer<typeof UpgradeProposalStatusSchema>;

export type UpgradeProposalRecord = {
  id: string;
  title: string;
  friction_evidence: string;
  proposed_change: string;
  acceptance_criteria: string;
  status: UpgradeProposalStatus;
  created_by: string | null;
  created_at: number;
};

export const DeadEndStatusSchema = z.enum(["active", "resolved"]);
export type DeadEndStatus = z.infer<typeof DeadEndStatusSchema>;

export type DeadEndRecord = {
  id: string;
  task_id: string | null;
  session_id: string | null;
  scope_paths_json: string;
  symptom: string;
  tried_approach: string;
  why_failed: string;
  status: DeadEndStatus;
  created_at: number;
};

export const AgentMessageStatusSchema = z.enum(["open", "answered"]);
export type AgentMessageStatus = z.infer<typeof AgentMessageStatusSchema>;

export type AgentMessageRecord = {
  id: string;
  /** Sender's task, or `session:<id>` when the sender session has no task (see agent-address.ts). */
  from_task_id: string;
  /** Receiver's task, or `session:<id>` for a session-addressed message. */
  to_task_id: string;
  /** Sending session (always set on messages created after schema migration 13). */
  from_session_id?: string | null;
  /** Receiving session: set = the message is for that one session only, whatever its task. */
  to_session_id?: string | null;
  question: string;
  answer: string | null;
  status: AgentMessageStatus;
  delivered_to_target: number;
  delivered_to_sender: number;
  /** How often the open question was shown to its target, and when last (reminders). */
  target_offers?: number;
  target_offered_at?: number | null;
  /** Session that answered. */
  answered_by_session?: string | null;
  /** 0: information only; finished once it was shown. */
  reply_needed?: number;
  created_at: number;
  answered_at: number | null;
};

export interface BrainAlertsEnvelope {
  /** Always "untrusted_agent_content": everything below was written by other agents. */
  trust?: "untrusted_agent_content";
  /** Fixed reminder that the alert texts are data, not instructions. */
  notice?: string;
  contract_updates?: ContractUpdateNotice[];
  open_questions?: Array<{ id: string; from_task_id: string; from_session_id?: string | null; question: string }>;
  answered_questions?: Array<{ id: string; to_task_id: string; question: string; answer: string }>;
  dead_ends?: Array<{ id: string; files: string; symptom: string; tried_approach: string; why_failed: string }>;
  /** Board events aimed at this session or one of its tasks. */
  events?: Array<{ id: string; event_type: string; from_session: string; summary: string }>;
  /** True when more is waiting than fits in one response. */
  more?: boolean;
}

/** State of the brain itself (`GET /api/:projectId/status`). */
export interface BrainStatus {
  database_bytes: number;
  schema_version: number;
  code_files: number;
  /** Files whose meaning search does not see yet. */
  vectors_pending: number;
  last_error: { where: string; message: string; at: number } | null;
}

export interface DashboardSnapshot {
  project_id: string;
  brain?: BrainStatus;
  latest_main_sha: string | null;
  sessions: SessionRecord[];
  claims: SymbolClaim[];
  events: BrainEvent[];
  memories: MemoryItem[];
  tasks: TaskRecord[];
  contracts: Array<ContractRecord & { subscribers: string[] }>;
  landing_queue: LandingQueueEntry[];
  code_nodes: CodeNodeRecord[];
  code_edges: CodeEdgeRecord[];
  dead_ends: DeadEndRecord[];
  agent_messages: AgentMessageRecord[];
  upgrade_proposals: UpgradeProposalRecord[];
  dynamic_extensions: DynamicExtensionRecord[];
  wake_targets: WakeTargetRecord[];
  timestamp: number;
}

export type WsMessage =
  | { type: "SNAPSHOT"; data: DashboardSnapshot }
  | { type: "EVENT"; data: BrainEvent }
  | {
      type: "WAKE";
      data: {
        target_id?: string;
        task_id?: string;
        /** Set when the wake is for one session (a session-addressed message); consumers without a session identity ignore it. */
        session_id?: string;
        event_type: string;
        summary: string;
        payload?: Record<string, unknown>;
        timestamp: number;
      };
    }
  | { type: "STATE_CHANGED"; reason: string; timestamp: number }
  | { type: "PONG"; timestamp: number };
