/**
 * Addressing of agent-to-agent messages (ask_agent / reply_agent) and the signals the idle-session
 * waker polls for.
 *
 * A message used to be addressed to a TASK only (`to_task_id`). Most Claude Code sessions are not
 * bound to a task (`sessions.task_id` is filled by AGENT_BRAIN_TASK_ID or a handoff), so a message
 * could not reach them. A message can now also be addressed to one SESSION (`to_session_id`).
 *
 * `agent_messages.from_task_id` / `to_task_id` stay NOT NULL (SQLite cannot drop that constraint
 * without rebuilding the table), so a session without a task is stored under the label
 * `session:<session_id>`. The label is display text and a value no real task is expected to have;
 * delivery of a session-addressed message never looks at it (it matches `to_session_id` only).
 */

export const SESSION_ADDRESS_PREFIX = "session:";

export function sessionAddressLabel(sessionId: string): string {
  return `${SESSION_ADDRESS_PREFIX}${sessionId}`;
}

export function isSessionAddressLabel(label: string | null | undefined): boolean {
  return typeof label === "string" && label.startsWith(SESSION_ADDRESS_PREFIX);
}

/**
 * Result of the cheap wake poll (`POST /hooks/:projectId/wake-check`). Reading it consumes
 * nothing: messages stay unread until the agent sees them through a hook or an MCP result.
 * Every `from` / `scope` string was written by another agent and is already sanitized and
 * shortened by the worker.
 */
export type WakeSignals = {
  ok: true;
  /** Worker clock (ms). The waker keeps its cursor in this clock, never in its own. */
  now: number;
  /** Cursor that was applied: the request's `since`, or `now - grace` on the first poll. */
  since: number;
  total: number;
  /** Unread questions addressed to this session or to its task. */
  open_questions: Array<{ id: string; from: string; created_at: number }>;
  /** Answers to this session's / task's questions it has not seen yet (created_at = answer time). */
  answers: Array<{ id: string; from: string; created_at: number }>;
  /** DEPENDENCY_READY / WAKE_TASK events aimed at this session or its task. */
  events: Array<{ id: string; event_type: string; scope: string; created_at: number }>;
  /** True when a list hit its cap (there is more than listed). */
  more: boolean;
  /** Largest created_at among the listed items (0 when none). */
  max_created_at: number;
};

/** What `list_sessions` returns per session (agent-written strings: treat as untrusted data). */
export type SessionListItem = {
  session_id: string;
  task_id: string | null;
  machine_label: string | null;
  branch: string | null;
  environment: string;
  status: string;
  last_heartbeat: number;
  heartbeat_age_sec: number;
};
