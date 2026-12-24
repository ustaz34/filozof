import { redactSecrets } from "@agent-brain/shared";
import { familyOf } from "./inbox.js";
import { isTestPath } from "../memory/vector-queue.js";
import { DAY_MS } from "./retention.js";

/**
 * Deploys and database migrations land in one place for everybody. The hooks name what a command is
 * about to deploy ("edge:pay", "worker:api", "db"); here one session at a time holds that name, and the
 * commit it was last deployed from is kept, so that a checkout without that commit can be warned before
 * it takes the deploy back.
 */

/** Also the end of a lock whose holder never came back. */
export const DEPLOY_LEASE_MS = 10 * 60_000;
export const DEPLOY_MEMORY_DAYS = 90;
const MAX_RESOURCES = 20;

export interface DeployLast {
  resource: string;
  session_id: string;
  branch: string | null;
  sha: string | null;
  dirty: boolean;
  at: number;
}
export interface DeployStart {
  /** Being deployed by somebody else right now: nothing was locked for the caller. */
  held: Array<{ resource: string; session_id: string; since: number; until: number }>;
  last: DeployLast[];
}

/** What a hook sent as deploy names; anything malformed, or that holds a credential, is dropped. */
export const readDeploys = (raw: unknown): string[] =>
  Array.isArray(raw) ? [...new Set(raw.filter((r): r is string => typeof r === "string" && /^[\p{L}\p{N}][\p{L}\p{N}:@./_*? -]{0,199}$/u.test(r) && redactSecrets(r) === r))].slice(0, MAX_RESOURCES) : [];
export const readSha = (raw: unknown): string | null => (typeof raw === "string" && /^[0-9a-f]{7,64}$/.test(raw) ? raw : null);

/** "edge:*" is every function; "edge:?" is one whose name the hook could not tell, so it may be any of them. */
const overlap = (a: string, b: string): boolean => a === b || [[a, b], [b, a]].some(([all, one]) => /:[*?]$/.test(all!) && one!.startsWith(all!.slice(0, -1)));

type Row = { resource: string; holder: string | null; started_at: number; lease_until: number; sha: string | null; branch: string | null; dirty: number; last_session: string | null; last_at: number | null };

export function beginDeploy(sql: SqlStorage, sessionId: string, resources: string[], now: number): DeployStart {
  const rows = sql
    .exec<Row>("SELECT * FROM deploys")
    .toArray()
    .filter((r) => resources.some((x) => overlap(x, r.resource)));
  const held = rows
    .filter((r) => r.holder !== null && r.holder !== sessionId && r.lease_until > now)
    .map((r) => ({ resource: r.resource, session_id: r.holder!, since: r.started_at, until: r.lease_until }));
  if (held.length > 0) return { held, last: [] };
  for (const r of resources) {
    sql.exec(
      `INSERT INTO deploys (resource, holder, started_at, lease_until) VALUES (?, ?, ?, ?)
       ON CONFLICT(resource) DO UPDATE SET holder = excluded.holder, started_at = excluded.started_at, lease_until = excluded.lease_until`,
      r,
      sessionId,
      now,
      now + DEPLOY_LEASE_MS
    );
  }
  return {
    held: [],
    last: rows
      .filter((r) => r.last_at !== null && r.last_session !== null)
      .sort((a, b) => b.last_at! - a.last_at!)
      .map((r) => ({ resource: r.resource, session_id: r.last_session!, branch: r.branch, sha: r.sha, dirty: r.dirty === 1, at: r.last_at! }))
  };
}

export interface DeployEnd {
  resources: string[];
  /** false: refused, cancelled or failed; the last deploy stays what it was. */
  done: boolean;
  /** Started in the background: it is still running, so the lock stays until its end is told or it runs out. */
  running: boolean;
  /** Told late: how long ago it ended. */
  age_ms: number;
  sha: string | null;
  branch: string | null;
  dirty: boolean;
}

export function endDeploy(sql: SqlStorage, sessionId: string, end: DeployEnd, now: number): void {
  const at = now - end.age_ms;
  for (const r of end.resources) {
    // Which one an unknown one was cannot be written down, and what is known about the others stays true.
    if (end.done && !r.endsWith(":?")) {
      sql.exec(
        `INSERT INTO deploys (resource, started_at, lease_until, sha, branch, dirty, last_session, last_at) VALUES (?1, ?6, 0, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(resource) DO UPDATE SET sha = ?2, branch = ?3, dirty = ?4, last_session = ?5, last_at = ?6 WHERE last_at IS NULL OR last_at <= ?6`,
        r,
        end.sha,
        end.branch,
        end.dirty ? 1 : 0,
        sessionId,
        at
      );
      // All of them were deployed: what is known about single ones is older, unless this end is told late.
      if (r.endsWith(":*")) sql.exec("DELETE FROM deploys WHERE resource <> ?1 AND substr(resource, 1, length(?1) - 1) = substr(?1, 1, length(?1) - 1) AND (holder IS NULL OR lease_until <= ?2) AND (last_at IS NULL OR last_at <= ?3)", r, now, at);
    }
    if (end.done && !r.endsWith(":?")) {
      for (const p of sql.exec<{ resource: string }>("SELECT resource FROM pending_deploys").toArray()) {
        if (overlap(r, p.resource) || (isDb(r) && isDb(p.resource))) sql.exec("DELETE FROM pending_deploys WHERE resource = ? AND at <= ?", p.resource, at);
      }
    }
    if (!end.running) sql.exec("UPDATE deploys SET holder = NULL, lease_until = 0 WHERE resource = ? AND holder = ?", r, sessionId);
  }
}

export const releaseDeploys = (sql: SqlStorage, sessionId: string): void => {
  sql.exec("UPDATE deploys SET holder = NULL, lease_until = 0 WHERE holder = ?", sessionId);
};
export const deployCutoff = (now: number): number => now - DEPLOY_MEMORY_DAYS * DAY_MS;

// --- Landed, but not live ---------------------------------------------------------------------
// What a landing changed for things that somebody deploys by hand. Things nobody was seen deploying
// (a CI does it, or nothing does) are never mentioned.

export const PENDING_DEPLOY_DAYS = 14;
/** By hand within this time: then it is a habit here. */
const BY_HAND_MS = 30 * DAY_MS;
const MAX_REACH = 5000;
const isDb = (resource: string): boolean => resource === "db" || resource.startsWith("db:");
const MIGRATION = /(^|\/)(migrations|drizzle)\/[^/]+\.sql$|(^|\/)prisma\/migrations\/[^/]+\/migration\.sql$/;
const EDGE_FN = /(?:^|\/)supabase\/functions\/([A-Za-z0-9][\w-]*)\//;

export interface PendingDeploy {
  resource: string;
  session_id: string;
  sha: string;
  /** The changed file it is about. */
  because: string;
  at: number;
}

/**
 * Runs while a landing is recorded: the notes about when its session last changed which file are still
 * there, and the code map still knows who imported a file that is gone now.
 */
export function noteLanded(sql: SqlStorage, input: { session_id: string; sha: string; files: string[] }, now: number): void {
  const known = sql.exec<{ resource: string; last_session: string; last_at: number }>("SELECT resource, last_session, last_at FROM deploys WHERE last_at > ?", now - BY_HAND_MS).toArray();
  const me = familyOf(input.session_id);
  const mine = known.filter((k) => familyOf(k.last_session) === me);
  const note = (resource: string, because: string) =>
    void sql.exec("INSERT OR REPLACE INTO pending_deploys (resource, session_id, sha, because, at) VALUES (?, ?, ?, ?, ?)", resource, input.session_id, input.sha, because, now);

  const migration = input.files.find((f) => MIGRATION.test(f));
  // Which migration a deploy applied is not known; a session that applied any is taken at its word.
  if (migration && known.some((k) => isDb(k.resource)) && !mine.some((k) => isDb(k.resource))) note("db", migration);
  if (!known.some((k) => k.resource.startsWith("edge:"))) return;

  // Deployed first and landed later is as good: what counts is when the session last changed the file.
  // From the latest change on, every file belongs to the latest change that reaches it.
  const changed = input.files
    .filter((f) => !isTestPath(f) && !MIGRATION.test(f) && !/\.(md|mdx|txt)$/i.test(f))
    .map((file) => ({ file, at: sql.exec<{ t: number }>("SELECT touched_at AS t FROM session_files WHERE session_id = ? AND file_path = ?", me, file).toArray()[0]?.t ?? 0 }))
    .sort((a, b) => b.at - a.at);
  const reached = new Map<string, { file: string; at: number }>();
  for (const c of changed) {
    const open = [c.file];
    for (let f = open.pop(); f !== undefined && reached.size < MAX_REACH; f = open.pop()) {
      if (reached.has(f)) continue;
      reached.set(f, c);
      for (const { path } of sql
        .exec<{ path: string }>(
          `SELECT n.path_or_name AS path FROM code_edges e JOIN code_nodes n ON n.node_id = e.from_node
           WHERE e.to_node = ? AND e.edge_type = 'imports' AND n.node_type = 'file' LIMIT 1000`,
          `file:${f}`
        )
        .toArray()) if (!isTestPath(path)) open.push(path);
    }
  }
  const latest = new Map<string, { file: string; at: number }>();
  for (const [f, c] of reached) {
    const fn = EDGE_FN.exec(f)?.[1];
    if (fn && !((latest.get(fn)?.at ?? -1) >= c.at)) latest.set(fn, c);
  }
  for (const [fn, c] of latest) if (!mine.some((k) => overlap(k.resource, `edge:${fn}`) && k.last_at >= c.at)) note(`edge:${fn}`, c.file);
}

/** What one landing left to deploy. `gone`: things that landing removed. */
export function landedNotLive(sql: SqlStorage, sha: string, gone: string[]): PendingDeploy[] {
  for (const r of gone) sql.exec("DELETE FROM pending_deploys WHERE sha = ? AND resource = ?", sha, r);
  return sql.exec<PendingDeploy & Record<string, SqlStorageValue>>("SELECT * FROM pending_deploys WHERE sha = ? ORDER BY resource", sha).toArray();
}

/** Still not live a while after they landed: nobody is about to do it. */
export const forgottenDeploys = (sql: SqlStorage, now: number): PendingDeploy[] =>
  sql.exec<PendingDeploy & Record<string, SqlStorageValue>>("SELECT * FROM pending_deploys WHERE at < ? AND at > ? ORDER BY at DESC LIMIT 200", now - 60 * 60_000, now - PENDING_DEPLOY_DAYS * DAY_MS).toArray();
