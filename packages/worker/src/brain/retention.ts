import { z } from "zod";

/**
 * Storage retention for one project's Durable Object (#48). Stored in project_meta
 * ('retention_json'); every field is optional and falls back to the default below.
 *
 * Why it matters: a SQLite-backed DO holds at most 10 GB (1 GB on the Free plan) and a
 * string/BLOB/row is at most 8 MB, https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export const RetentionPolicySchema = z.object({
  /** Minimum minutes between two prune runs triggered by the alarm. */
  pruneIntervalMinutes: z.number().int().min(1).max(24 * 60).default(60),
  /** Non-active sessions whose last heartbeat is older than this are deleted. */
  // As long as events: a session that comes back needs its own row to know what it has not seen.
  sessionDays: z.number().min(0.01).max(3650).default(30),
  /** Finished landing_queue rows (anything but waiting/token_granted) older than this are deleted. */
  landingDays: z.number().min(0.01).max(3650).default(7),
  /** landed_commits keeps only the newest N rows (older bases just require a re-verify). */
  landedCommitsKeep: z.number().int().min(50).max(1_000_000).default(2000),
  /** Events older than this are deleted... */
  eventDays: z.number().min(0.01).max(3650).default(30),
  /** ...and never more than this many are kept. */
  eventMaxRows: z.number().int().min(100).max(10_000_000).default(50_000),
  /** Patches of tasks landed longer ago than this are dropped (the code is on main). */
  landedPatchDays: z.number().min(0.01).max(3650).default(7),
  /** Delivered/failed wake_outbox rows older than this are deleted. */
  wakeOutboxDays: z.number().min(0.01).max(3650).default(7),
  /** Unreferenced patch blobs/R2 objects younger than this are kept (an upload may be in flight). */
  orphanPatchGraceMinutes: z.number().int().min(5).max(7 * 24 * 60).default(60)
});

export type RetentionPolicy = z.infer<typeof RetentionPolicySchema>;
export const RetentionPolicyPatchSchema = RetentionPolicySchema.partial();

export const DEFAULT_RETENTION: RetentionPolicy = RetentionPolicySchema.parse({});

/** Rows deleted per table per prune run, so one alarm never does unbounded work. */
export const PRUNE_BATCH_ROWS = 5000;

export const DAY_MS = 24 * 60 * 60 * 1000;

export interface PruneReport {
  ran: boolean;
  sessions: number;
  landing_rows: number;
  landed_commits: number;
  events: number;
  landed_patches_dropped: number;
  patch_blobs: number;
  r2_objects: number;
  wake_outbox: number;
  claim_overrides: number;
}
