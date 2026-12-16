import { z } from "zod";

export const PROTOCOL_VERSION = "1.0.0" as const;
export const DEFAULT_LEASE_TTL_SECONDS = 900;
export const DEFAULT_LANDING_TOKEN_TTL_SECONDS = 60;
export const DEFAULT_ALARM_INTERVAL_MS = 60_000;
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

export type MemoryItem = {
  id: string;
  category: MemoryCategory;
  scope: string;
  content: string;
  status: MemoryStatus;
  superseded_by: string | null;
  created_by: string | null;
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
};

export const ContractStatusSchema = z.enum(["proposed", "locked", "landed"]);
export type ContractStatus = z.infer<typeof ContractStatusSchema>;

export type ContractRecord = {
  contract_id: string;
  owner_task_id: string;
  version: number;
  status: ContractStatus;
  spec_json: string;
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
  recent_events: BrainEvent[];
  landing_queue: LandingQueueEntry[];
  generated_at: number;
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

export interface DashboardSnapshot {
  project_id: string;
  latest_main_sha: string | null;
  sessions: SessionRecord[];
  claims: SymbolClaim[];
  events: BrainEvent[];
  memories: MemoryItem[];
  tasks: TaskRecord[];
  contracts: Array<ContractRecord & { subscribers: string[] }>;
  landing_queue: LandingQueueEntry[];
  timestamp: number;
}

export type WsMessage =
  | { type: "SNAPSHOT"; data: DashboardSnapshot }
  | { type: "EVENT"; data: BrainEvent }
  | { type: "STATE_CHANGED"; reason: string; timestamp: number }
  | { type: "PONG"; timestamp: number };
