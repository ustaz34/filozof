import { z } from "zod";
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
  inline_patch?: string | null;
}
