import { say } from "./lang.js";
import { z } from "zod";
import { truncateUtf8End, truncateUtf8Middle } from "./text.js";
import type { BrainEvent, SymbolClaim, TaskRecord } from "./types.js";

export const HandoffPhaseSchema = z.enum([
  "exploration",
  "planning",
  "implementation",
  "testing",
  "landing"
]);
export type HandoffPhase = z.infer<typeof HandoffPhaseSchema>;

export const HandoffSnapshotSchema = z.object({
  task_id: z.string().min(1),
  original_goal: z.string().min(1),
  current_cursor: z.object({
    phase: HandoffPhaseSchema,
    active_file: z.string().optional(),
    next_immediate_action: z.string().min(1)
  }),
  dead_ends_do_not_repeat: z.array(z.string()).default([]),
  files_touched_and_learned: z
    .array(
      z.object({
        path: z.string().min(1),
        note: z.string()
      })
    )
    .default([]),
  workspace_ref: z.object({
    wip_branch: z.string().optional(),
    base_main_sha: z.string().min(1),
    r2_patch_key: z.string().optional(),
    last_test_output: z.string().optional()
  }),
  updated_at: z.number().int()
});

export type HandoffSnapshot = z.infer<typeof HandoffSnapshotSchema>;

export const VerbatimTurnSchema = z.object({
  timestamp: z.number().int(),
  session_id: z.string().min(1),
  tool_name: z.string().optional(),
  summary: z.string().min(1),
  raw_output: z.string().optional()
});

export type VerbatimTurn = z.infer<typeof VerbatimTurnSchema>;

export interface ResumeTaskBundle {
  task: TaskRecord;
  new_owner_session_id: string;
  previous_owner_session_id: string | null;
  transferred_claims: SymbolClaim[];
  handoff_snapshot: HandoffSnapshot | null;
  verbatim_tail: VerbatimTurn[];
  critical_events: BrainEvent[];
  /** Newest compaction summary of the session that worked on the task (first page; read_task_text pages on). */
  session_summary?: { text: string; updated_at: number; next_offset: number | null };
  inline_patch?: string | null;
  /** Work of the task's sessions that is not on origin, one per work tree; `trunkmates recover` brings it back. */
  work_backups?: WorkBackupInfo[];
}

export interface WorkBackupInfo {
  /** Which work tree of which machine: an opaque key. */
  place: string;
  /** Its folder name. */
  label: string;
  branch: string | null;
  base_sha: string;
  files: number;
  /** Changed files the backup does not hold, with the reason. */
  skipped: Array<{ path: string; reason: string }>;
  raw_bytes: number;
  updated_at: number;
}

/**
 * #18: caps for every free-text field of a handoff snapshot. The zod schema stays
 * unbounded on purpose (it doubles as an MCP tool input schema, and rejecting a large
 * handoff would lose the agent's work); callers run capHandoffSnapshot() after parsing,
 * before storing and before returning a snapshot from resume_task.
 *
 * Worst case after capping is about 50 KB of UTF-8, so a snapshot fits in one SQLite row
 * and in one MCP tool result together with the rest of the resume bundle. These numbers
 * are deliberately conservative: the Durable Object SQLite row/statement limits
 * (https://developers.cloudflare.com/durable-objects/platform/limits/) and Claude Code's
 * MCP output limit (https://code.claude.com/docs/en/mcp, "MCP output limits and warnings")
 * could not be re-read in this session, so these caps do not rely on their exact values.
 */
export const HANDOFF_LIMITS = {
  /** Kept as head (25%) + tail (75%): test runners print the summary and failures last. */
  last_test_output_bytes: 8 * 1024,
  original_goal_bytes: 4 * 1024,
  next_immediate_action_bytes: 2 * 1024,
  path_bytes: 512,
  dead_end_bytes: 512,
  dead_ends_max_items: 20,
  file_note_bytes: 400,
  files_touched_max_items: 40,
  ref_bytes: 512
} as const;

function droppedItemsMarker(count: number): string {
  return say(`…[kırpıldı: ${count} kayıt daha atlandı]…`, `…[shortened: ${count} more records left out]…`);
}

/**
 * Returns a copy of `snapshot` whose strings and lists are within HANDOFF_LIMITS, with a
 * visible Turkish marker wherever something was cut. Lists keep their newest entries (the
 * end of the array) and get one marker entry at the front. Idempotent; a snapshot already
 * within limits comes back deep-equal.
 */
export function capHandoffSnapshot(snapshot: HandoffSnapshot): HandoffSnapshot {
  const L = HANDOFF_LIMITS;
  const deadEnds = snapshot.dead_ends_do_not_repeat ?? [];
  const files = snapshot.files_touched_and_learned ?? [];
  const keptDeadEnds =
    deadEnds.length > L.dead_ends_max_items
      ? [
          droppedItemsMarker(deadEnds.length - (L.dead_ends_max_items - 1)),
          ...deadEnds.slice(deadEnds.length - (L.dead_ends_max_items - 1))
        ]
      : deadEnds;
  const keptFiles =
    files.length > L.files_touched_max_items
      ? [
          { path: "…", note: droppedItemsMarker(files.length - (L.files_touched_max_items - 1)) },
          ...files.slice(files.length - (L.files_touched_max_items - 1))
        ]
      : files;
  const ws = snapshot.workspace_ref;
  const cursor = snapshot.current_cursor;
  return {
    ...snapshot,
    original_goal: truncateUtf8End(snapshot.original_goal, L.original_goal_bytes),
    current_cursor: {
      ...cursor,
      ...(cursor.active_file !== undefined
        ? { active_file: truncateUtf8End(cursor.active_file, L.path_bytes) }
        : {}),
      next_immediate_action: truncateUtf8End(cursor.next_immediate_action, L.next_immediate_action_bytes)
    },
    dead_ends_do_not_repeat: keptDeadEnds.map((d) => truncateUtf8End(d, L.dead_end_bytes)),
    files_touched_and_learned: keptFiles.map((f) => ({
      path: truncateUtf8End(f.path, L.path_bytes),
      note: truncateUtf8End(f.note, L.file_note_bytes)
    })),
    workspace_ref: {
      ...ws,
      ...(ws.wip_branch !== undefined ? { wip_branch: truncateUtf8End(ws.wip_branch, L.ref_bytes) } : {}),
      base_main_sha: truncateUtf8End(ws.base_main_sha, L.ref_bytes),
      ...(ws.r2_patch_key !== undefined ? { r2_patch_key: truncateUtf8End(ws.r2_patch_key, L.ref_bytes) } : {}),
      ...(ws.last_test_output !== undefined
        ? { last_test_output: truncateUtf8Middle(ws.last_test_output, L.last_test_output_bytes) }
        : {})
    }
  };
}
