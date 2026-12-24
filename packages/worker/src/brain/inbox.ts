import type {
  AgentMessageRecord,
  BrainEvent,
  ContractRecord,
  ContractUpdateNotice,
  DeadEndRecord
} from "@agent-brain/shared";

/**
 * What is waiting for one caller, and how it stops waiting.
 *
 * Reading (`peek*`) and marking as seen (`ackInbox`) are two steps on purpose. They used to be one:
 * a notice was marked delivered the moment it was put into a response, so it was lost whenever the
 * response was dropped (a hook that ignores the body, a timeout), cut to the size limit, or answered
 * to the wrong caller. Now only what was really put in front of the model is acknowledged, by the
 * hook program after it printed the text. The failure mode is a repeat, never a loss.
 */

export interface InboxAck {
  questions?: string[];
  answers?: string[];
  /** [contract_id, subscribed task, version shown] */
  contracts?: Array<[string, string, number]>;
  dead_ends?: string[];
  /** created_at of the newest shown event (events are shown oldest first). */
  events_until?: number;
}

export type InboxContract = ContractUpdateNotice & { task_id: string };

export interface Inbox {
  questions: AgentMessageRecord[];
  answers: AgentMessageRecord[];
  contracts: InboxContract[];
  dead_ends: InboxDeadEnd[];
  events: BrainEvent[];
}

const MINUTE = 60_000;
/** An unanswered question is shown again this long after it was last shown (then never on its own). */
export const QUESTION_REMINDER_MS = [30 * MINUTE, 180 * MINUTE];
/** Shown once plus the reminders. */
export const MAX_QUESTION_SHOWS = QUESTION_REMINDER_MS.length + 1;
const INBOX_LIST_LIMIT = 20;

/** Board traffic that has its own delivery, or is a record and not a notice for the target (a HANDOFF aimed at one session is). */
const EVENT_TYPES_NOT_DELIVERED = ["AGENT_QUESTION", "AGENT_REPLY", "CONTRACT_UPDATED", "HANDOFF", "LANDED"];

/** `near`: found for a neighbour of its files. Seen there, it is still to be shown at the files themselves. */
export type InboxDeadEnd = DeadEndRecord & { near?: true };
export const NEAR = "~near";
export const deadEndSeenId = (d: InboxDeadEnd): string => (d.near ? `${d.id}${NEAR}` : d.id);
export function deadEndFiles(d: Pick<DeadEndRecord, "scope_paths_json">): string {
  try {
    return (JSON.parse(d.scope_paths_json) as string[]).join(", ");
  } catch {
    return "";
  }
}

export const familyOf = (sessionId: string): string => {
  const i = sessionId.indexOf("~");
  return i < 0 ? sessionId : sessionId.slice(0, i);
};
export const isSubagentSession = (sessionId: string): boolean => sessionId.includes("~");

const marks = (n: number): string => Array.from({ length: n }, () => "?").join(",");

/**
 * Tasks whose mail belongs to this caller: the one it names, the one its session registered and the
 * open ones it owns (a session that takes over or saves a second task gets that task's mail too).
 * A subagent has none: it shares its parent's task and would swallow the parent's messages.
 */
export function callerTasks(sql: SqlStorage, sessionId: string | null, taskId: string | null): string[] {
  if (sessionId && isSubagentSession(sessionId)) return [];
  const tasks = new Set<string>();
  if (taskId) tasks.add(taskId);
  if (sessionId) {
    for (const r of sql
      .exec<{ task_id: string | null }>(
        `SELECT task_id FROM sessions WHERE session_id = ?1
         UNION SELECT task_id FROM (SELECT task_id FROM tasks WHERE owner_session_id = ?1 AND status != 'landed'
                                    ORDER BY updated_at DESC LIMIT 40)`,
        sessionId
      )
      .toArray()) {
      if (r.task_id) tasks.add(r.task_id);
    }
  }
  return [...tasks].slice(0, 50);
}

/**
 * Who reads mail for this session now: the session that took its work over, and for a subagent that
 * has finished its main session.
 */
export function currentReceiver(sql: SqlStorage, sessionId: string): string {
  let id = sessionId;
  for (let i = 0; i < 8; i++) {
    const row = sql
      .exec<{ status: string; handed_to: string | null }>("SELECT status, handed_to FROM sessions WHERE session_id = ?", id)
      .toArray()[0];
    if (row?.status === "handed_off" && row.handed_to) id = row.handed_to;
    else if (isSubagentSession(id) && row?.status !== "active") id = familyOf(id);
    else break;
  }
  return id;
}

/**
 * The task moved to another session, and what was waiting unread moves with it. Mail addressed to the
 * previous session itself stays with it while it still has other open work.
 */
export function moveMail(sql: SqlStorage, from: string, to: string, taskId: string, now: number): void {
  if (familyOf(from) === familyOf(to)) return;
  // The new owner has not seen what the previous one was shown and did not answer.
  sql.exec(
    "UPDATE agent_messages SET delivered_to_target = 0, target_offers = 0 WHERE status = 'open' AND to_session_id IS NULL AND to_task_id = ?",
    taskId
  );
  const busy =
    sql.exec("SELECT 1 FROM tasks WHERE owner_session_id = ? AND task_id != ? AND status != 'landed' LIMIT 1", from, taskId).toArray().length > 0;
  if (!busy) {
    sql.exec(
      `UPDATE agent_messages SET to_session_id = ?1, delivered_to_target = 0, target_offers = 0
       WHERE status = 'open' AND to_session_id = ?2 AND COALESCE(from_session_id, '') != ?1`,
      to,
      from
    );
    sql.exec(
      `UPDATE agent_messages SET from_session_id = ?1
       WHERE from_session_id = ?2 AND (status = 'open' OR delivered_to_sender = 0) AND COALESCE(to_session_id, '') != ?1`,
      to,
      from
    );
  }
  const prev = sql
    .exec<{ seen: number }>("SELECT COALESCE(events_seen_until, created_at) AS seen FROM sessions WHERE session_id = ?", from)
    .toArray()[0];
  if (!prev) return;
  // Events are read by time: an unread one is dated again, or the new session's cursor is already past it.
  const unread = sql
    .exec<{ id: string }>(
      `SELECT id FROM events WHERE target_scope IN (?, ?) AND created_at > ?
         AND event_type NOT IN (${EVENT_TYPES_NOT_DELIVERED.map((t) => `'${t}'`).join(",")})
       ORDER BY created_at ASC LIMIT 50`,
      taskId,
      busy ? taskId : from,
      prev.seen
    )
    .toArray();
  unread.forEach((e, i) =>
    sql.exec("UPDATE events SET created_at = ?, target_scope = CASE WHEN target_scope = ? THEN ? ELSE target_scope END WHERE id = ?", now + 1 + i, from, to, e.id)
  );
}

/** Answers to a subagent that has finished go to its main session (`?` twice: the prefix `<session>~`). */
const FINISHED_SUBAGENTS_MAIL = `(substr(from_session_id, 1, length(?)) = ?
  AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = agent_messages.from_session_id AND s.status = 'active'))`;
const subagentPrefix = (sessionId: string | null): string => (sessionId && !isSubagentSession(sessionId) ? `${sessionId}~` : "~");

/**
 * A session that works on a task without having registered it (it only named the task in a call)
 * joins it, so the task's mail reaches it. A session that has a task keeps it.
 */
export function joinTaskIfNone(sql: SqlStorage, sessionId: string, taskId: string): void {
  if (isSubagentSession(sessionId)) return;
  sql.exec("UPDATE sessions SET task_id = ? WHERE session_id = ? AND task_id IS NULL", taskId, sessionId);
}

export function peekQuestions(
  sql: SqlStorage,
  sessionId: string | null,
  tasks: string[],
  opts: { now?: number } = {}
): AgentMessageRecord[] {
  if (!sessionId && tasks.length === 0) return [];
  const now = opts.now ?? Date.now();
  const due = `(delivered_to_target = 0 OR ${QUESTION_REMINDER_MS.map(
    (ms, i) => `(target_offers = ${i + 1} AND target_offered_at < ${now - ms})`
  ).join(" OR ")})`;
  return sql
    .exec<AgentMessageRecord>(
      `SELECT * FROM agent_messages
       WHERE status = 'open' AND ${due}
         AND (to_session_id = ? ${tasks.length ? `OR (to_session_id IS NULL AND to_task_id IN (${marks(tasks.length)}))` : ""})
         AND (from_session_id IS NULL OR from_session_id != ?)
       ORDER BY created_at ASC LIMIT ${INBOX_LIST_LIMIT}`,
      sessionId ?? "",
      ...tasks,
      sessionId ?? ""
    )
    .toArray();
}

export function peekAnswers(sql: SqlStorage, sessionId: string | null, tasks: string[]): AgentMessageRecord[] {
  if (!sessionId && tasks.length === 0) return [];
  return sql
    .exec<AgentMessageRecord>(
      `SELECT * FROM agent_messages
       WHERE status = 'answered' AND delivered_to_sender = 0
         AND (from_session_id = ? OR ${FINISHED_SUBAGENTS_MAIL} ${tasks.length ? `OR from_task_id IN (${marks(tasks.length)})` : ""})
       ORDER BY answered_at ASC LIMIT ${INBOX_LIST_LIMIT}`,
      sessionId ?? "",
      subagentPrefix(sessionId),
      subagentPrefix(sessionId),
      ...tasks
    )
    .toArray();
}

export function peekContracts(sql: SqlStorage, tasks: string[]): InboxContract[] {
  if (tasks.length === 0) return [];
  return sql
    .exec<ContractRecord & { seen_version: number; subscriber_task: string }>(
      `SELECT c.*, cs.seen_version, cs.task_id AS subscriber_task
       FROM contract_subscribers cs JOIN contracts c ON c.contract_id = cs.contract_id
       WHERE cs.task_id IN (${marks(tasks.length)}) AND c.version > cs.seen_version
       ORDER BY c.updated_at ASC LIMIT ${INBOX_LIST_LIMIT}`,
      ...tasks
    )
    .toArray()
    .map((row) => ({
      contract_id: row.contract_id,
      owner_task_id: row.owner_task_id,
      previous_seen_version: row.seen_version,
      current_version: row.version,
      status: row.status,
      spec_json: row.spec_json,
      task_id: row.subscriber_task
    }));
}

/** Events aimed at this session or one of its tasks that it has not been shown, oldest first. */
export function peekEvents(sql: SqlStorage, sessionId: string | null, tasks: string[], types?: string[]): BrainEvent[] {
  if (!sessionId) return [];
  const session = sql
    .exec<{ created_at: number; events_seen_until: number | null }>(
      "SELECT created_at, events_seen_until FROM sessions WHERE session_id = ?",
      sessionId
    )
    .toArray()[0];
  if (!session) return [];
  const family = familyOf(sessionId);
  return sql
    .exec<BrainEvent>(
      `SELECT * FROM events
       WHERE target_scope IN (${marks(tasks.length + 1)}) AND created_at > ?
         AND ${types ? `event_type IN (${marks(types.length)})` : `(event_type NOT IN (${EVENT_TYPES_NOT_DELIVERED.map((t) => `'${t}'`).join(",")}) OR (event_type = 'HANDOFF' AND target_scope = ?))`}
         AND NOT (event_type = 'WAKE_TASK' AND from_session = 'system')
         AND from_session != ? AND substr(from_session, 1, ?) != ?
       ORDER BY created_at ASC LIMIT ${INBOX_LIST_LIMIT}`,
      sessionId,
      ...tasks,
      session.events_seen_until ?? session.created_at,
      ...(types ?? [sessionId]),
      family,
      family.length + 1,
      `${family}~`
    )
    .toArray();
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 100) : []);

/** Marks what the caller was shown. Every update is limited to the caller's own mail. */
export function ackInbox(
  sql: SqlStorage,
  sessionId: string | null,
  tasks: string[],
  ack: InboxAck,
  now = Date.now()
): void {
  const inTasks = tasks.length ? marks(tasks.length) : "NULL";
  for (const id of strings(ack.questions)) {
    sql.exec(
      // A message that wants no answer is finished once it was read.
      `UPDATE agent_messages SET delivered_to_target = 1, target_offers = target_offers + 1, target_offered_at = ?1,
         status = CASE reply_needed WHEN 0 THEN 'answered' ELSE status END,
         answered_at = CASE reply_needed WHEN 0 THEN ?1 ELSE answered_at END,
         delivered_to_sender = CASE reply_needed WHEN 0 THEN 1 ELSE delivered_to_sender END
       WHERE id = ? AND status = 'open' AND (to_session_id = ? OR (to_session_id IS NULL AND to_task_id IN (${inTasks})))`,
      now,
      id,
      sessionId ?? "",
      ...tasks
    );
  }
  for (const id of strings(ack.answers)) {
    sql.exec(
      `UPDATE agent_messages SET delivered_to_sender = 1
       WHERE id = ? AND status = 'answered' AND (from_session_id = ? OR ${FINISHED_SUBAGENTS_MAIL} OR from_task_id IN (${inTasks}))`,
      id,
      sessionId ?? "",
      subagentPrefix(sessionId),
      subagentPrefix(sessionId),
      ...tasks
    );
  }
  for (const c of Array.isArray(ack.contracts) ? ack.contracts.slice(0, 100) : []) {
    if (!Array.isArray(c) || typeof c[2] !== "number" || !tasks.includes(c[1])) continue;
    sql.exec(
      "UPDATE contract_subscribers SET seen_version = MAX(seen_version, ?) WHERE contract_id = ? AND task_id = ?",
      c[2],
      String(c[0]),
      c[1]
    );
  }
  if (!sessionId) return;
  for (const id of strings(ack.dead_ends)) {
    sql.exec("INSERT OR IGNORE INTO dead_end_seen (dead_end_id, session_id, seen_at) VALUES (?, ?, ?)", id, sessionId, now);
  }
  if (typeof ack.events_until === "number" && Number.isFinite(ack.events_until)) {
    sql.exec(
      "UPDATE sessions SET events_seen_until = MAX(COALESCE(events_seen_until, 0), ?) WHERE session_id = ?",
      Math.min(ack.events_until, now),
      sessionId
    );
  }
}
