import { redactSensitiveContent, say } from "@agent-brain/shared";
import { familyOf, isSubagentSession } from "./inbox.js";
import { truncateUtf8Bytes } from "./codec.js";

/**
 * What lets a session's work go on in another session, account or machine without anybody preparing
 * it: a usage limit or a closed laptop gives no time for save_handoff. Every session gets a task at
 * its first finished turn; the hooks keep its last turns, its newest compaction summary and its
 * pinned goal there, and `resume_task` returns them.
 */

/** Days without use after which what was said in a task is dropped, and a task opened here with it. */
export const AUTO_SESSION_TASK_DAYS = 30;

export type TaskTextKind = "session_summary" | "pinned_goal";

const TASK_TEXT_MAX_BYTES = 512 * 1024;
/** Characters per page; an MCP result over 50,000 characters is moved to a file by Claude Code. */
export const TASK_TEXT_PAGE_CHARS = 30_000;

/** The session's task; opens `session-<first 8 of the id>` when it has none and `create` allows it. */
export function ensureSessionTask(
  sql: SqlStorage,
  sessionId: string,
  opts: {
    title?: string;
    create: boolean;
    /** True for a task another live session owns: this session helps there, its own record goes elsewhere. */
    foreign?: (taskId: string) => boolean;
  },
  now = Date.now()
): string | null {
  if (isSubagentSession(sessionId)) return null;
  const session = sql
    .exec<{ task_id: string | null }>("SELECT task_id FROM sessions WHERE session_id = ?", sessionId)
    .toArray()[0];
  if (session?.task_id && !opts.foreign?.(session.task_id)) {
    // Registering names a task without opening it; a summary stored under a missing task cannot be resumed.
    sql.exec(
      `INSERT OR IGNORE INTO tasks (task_id, title, original_goal, owner_session_id, status, verbatim_tail_json, updated_at)
       VALUES (?1, ?1, ?1, ?2, 'in_progress', '[]', ?3)`,
      session.task_id,
      sessionId,
      now
    );
    return session.task_id;
  }
  if (!opts.create) return null;
  if (!session) {
    // The brain was unreachable when the session started.
    sql.exec(
      "INSERT INTO sessions (session_id, environment, status, last_heartbeat, created_at) VALUES (?, 'local', 'active', ?, ?)",
      sessionId,
      now,
      now
    );
  }
  const ownerOf = (id: string) =>
    sql.exec<{ owner_session_id: string | null }>("SELECT owner_session_id FROM tasks WHERE task_id = ?", id).toArray()[0];
  let taskId = `session-${sessionId.slice(0, 8)}`;
  const taken = ownerOf(taskId);
  // Same first 8 characters, or this session's earlier task that another session took over.
  if (taken && taken.owner_session_id !== sessionId) taskId = `session-${sessionId}`;
  const again = ownerOf(taskId);
  if (again && again.owner_session_id !== sessionId) taskId = `session-${sessionId}-${now.toString(36)}`;
  const unnamed = say(`Oturum ${sessionId.slice(0, 8)}`, `Session ${sessionId.slice(0, 8)}`);
  const title = redactSensitiveContent((opts.title ?? "").split("\n").find((l) => l.trim())?.trim() ?? "").text.slice(0, 120);
  sql.exec(
    `INSERT OR IGNORE INTO tasks (task_id, title, original_goal, owner_session_id, status, verbatim_tail_json, updated_at, auto_session)
     VALUES (?, ?, ?, ?, 'in_progress', '[]', ?, 1)`,
    taskId,
    title || unnamed,
    title || unnamed,
    sessionId,
    now
  );
  sql.exec("UPDATE sessions SET task_id = ? WHERE session_id = ? AND task_id IS NULL", taskId, sessionId);
  return taskId;
}

export function saveTaskText(
  sql: SqlStorage,
  taskId: string,
  kind: Exclude<TaskTextKind, "pinned_goal">,
  text: string,
  sessionId: string,
  /** When it was written. An older text never replaces a newer one. */
  at = Date.now()
): { bytes: number; redacted: number; stale?: boolean } {
  const newer = sql.exec("SELECT 1 FROM task_texts WHERE task_id = ? AND kind = ? AND updated_at > ?", taskId, kind, at).toArray().length > 0;
  if (newer) return { bytes: 0, redacted: 0, stale: true };
  const { text: clean, findings } = redactSensitiveContent(text);
  const body = truncateUtf8Bytes(clean, TASK_TEXT_MAX_BYTES);
  sql.exec(
    `INSERT INTO task_texts (task_id, kind, body, session_id, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(task_id, kind) DO UPDATE SET body = excluded.body, session_id = excluded.session_id, updated_at = excluded.updated_at`,
    taskId,
    kind,
    body,
    familyOf(sessionId),
    at
  );
  sql.exec("UPDATE tasks SET updated_at = MAX(updated_at, ?) WHERE task_id = ?", at, taskId);
  return { bytes: new TextEncoder().encode(body).byteLength, redacted: findings.length };
}

export interface TaskTextPage {
  text: string;
  offset: number;
  /** Pass it as `offset` for the next page; null on the last one. */
  next_offset: number | null;
  total_chars: number;
  updated_at: number;
}

export function readTaskText(sql: SqlStorage, taskId: string, kind: TaskTextKind, offset = 0): TaskTextPage | null {
  const row = (
    kind === "pinned_goal"
      ? sql.exec<{ body: string; updated_at: number }>(
          "SELECT pinned_goal AS body, COALESCE(pinned_goal_updated_at, updated_at) AS updated_at FROM tasks WHERE task_id = ? AND pinned_goal IS NOT NULL",
          taskId
        )
      : sql.exec<{ body: string; updated_at: number }>("SELECT body, updated_at FROM task_texts WHERE task_id = ? AND kind = ?", taskId, kind)
  ).toArray()[0];
  if (!row) return null;
  const start = Math.min(Math.max(0, Math.floor(offset)), row.body.length);
  let end = Math.min(row.body.length, start + TASK_TEXT_PAGE_CHARS);
  // Do not split a surrogate pair between two pages.
  if (end < row.body.length && (row.body.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
  return {
    text: row.body.slice(start, end),
    offset: start,
    next_offset: end < row.body.length ? end : null,
    total_chars: row.body.length,
    updated_at: row.updated_at
  };
}
