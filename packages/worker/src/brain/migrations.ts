/**
 * Versioned, recorded schema migrations for ProjectBrainDO's SQLite storage (#48).
 *
 * BRAIN_SQLITE_SCHEMA (CREATE ... IF NOT EXISTS) still runs first on every start; everything that
 * changes an existing table is a numbered migration below. Each runs once per Durable Object, in
 * its own transaction together with the row that records it in `schema_migrations`, and is
 * written to be idempotent: DOs deployed before this table existed already have most of these
 * columns, so on their first start every migration re-runs harmlessly and is recorded.
 *
 * Adding a change: append a new entry with the next version number. Never renumber, edit or
 * remove an entry that has shipped.
 */

import { MAX_QUESTION_SHOWS } from "./inbox.js";
import { createCodeCounts } from "../memory/vector-queue.js";
import { createCodeIndex, createLexicalIndexes, rebuildLexicalIndexes } from "../memory/lexical.js";

export interface MigrationContext {
  sql: SqlStorage;
  /** ALTER TABLE ... ADD COLUMN only when the column is missing. */
  ensureCol(table: string, col: string, ddlType: string): void;
}

export interface SchemaMigration {
  version: number;
  name: string;
  up(ctx: MigrationContext): void;
}

export const SCHEMA_MIGRATIONS_TABLE_DDL = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
)`;

export const SCHEMA_MIGRATIONS: SchemaMigration[] = [
  {
    version: 1,
    name: "tasks_memory_contracts_core_columns",
    up: ({ ensureCol }) => {
      ensureCol("tasks", "depends_on_json", "TEXT");
      ensureCol("memory_items", "related_files_json", "TEXT");
      ensureCol("memory_items", "staleness_status", "TEXT NOT NULL DEFAULT 'fresh'");
      ensureCol("memory_items", "stale_reason", "TEXT");
      ensureCol("contracts", "skeleton_landed", "INTEGER NOT NULL DEFAULT 0");
      ensureCol("contracts", "skeleton_sha", "TEXT");
    }
  },
  {
    version: 2,
    name: "dynamic_extensions_review_status",
    // Agent-written protocols/playbooks need human review before other agents see them.
    up: ({ ensureCol }) => ensureCol("dynamic_extensions", "review_status", "TEXT NOT NULL DEFAULT 'pending'")
  },
  {
    version: 3,
    name: "landing_queue_liveness",
    // Landing queue liveness, renew/abort and monotonic main (#20, #21)
    up: ({ sql, ensureCol }) => {
      ensureCol("landing_queue", "lease_expires_at", "INTEGER");
      ensureCol("landing_queue", "last_seen_at", "INTEGER");
      ensureCol("landing_queue", "grant_seq", "INTEGER");
      ensureCol("landing_queue", "onto_sha", "TEXT");
      ensureCol("landing_queue", "end_reason", "TEXT");
      ensureCol("landing_queue", "updated_at", "INTEGER");
      sql.exec("CREATE INDEX IF NOT EXISTS idx_landing_queue_session ON landing_queue(session_id, status)");
    }
  },
  {
    version: 4,
    name: "session_lifecycle_claim_overrides",
    // Session lifecycle and claim release/override (#22, #23). 'stop'/'session_end' pauses are
    // undone by the owner's next tool turn; a handoff's explicit pause (NULL) is not.
    up: ({ sql, ensureCol }) => {
      ensureCol("tasks", "paused_reason", "TEXT");
      sql.exec(
        `CREATE TABLE IF NOT EXISTS claim_overrides (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          file_path TEXT NOT NULL,
          symbol_name TEXT NOT NULL DEFAULT '*',
          bypassed_claim_ids_json TEXT NOT NULL,
          reason TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        )`
      );
      sql.exec("CREATE INDEX IF NOT EXISTS idx_claim_overrides_session ON claim_overrides(session_id, file_path)");
      sql.exec("CREATE INDEX IF NOT EXISTS idx_claims_session ON symbol_claims(session_id)");
    }
  },
  {
    version: 5,
    name: "alarm_cleanup_indexes",
    // Indexes for alarm cleanup and status scans (#48)
    up: ({ sql }) => {
      sql.exec(
        `CREATE INDEX IF NOT EXISTS idx_landing_queue_status ON landing_queue(status);
         CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status, last_heartbeat);
         CREATE INDEX IF NOT EXISTS idx_claims_expires ON symbol_claims(expires_at);
         CREATE INDEX IF NOT EXISTS idx_landed_commits_parent ON landed_commits(parent_base_sha);
         CREATE INDEX IF NOT EXISTS idx_patch_blobs_created ON patch_blobs(created_at);
         CREATE INDEX IF NOT EXISTS idx_tasks_patch_ref ON tasks(patch_ref)`
      );
    }
  },
  {
    version: 6,
    name: "vector_bookkeeping",
    // Vector index bookkeeping (#16): 0 = pending, 1 = indexed, 2 = skipped by the code-map vector
    // policy/budget (#17), 3 = not applicable (non-file node / superseded memory whose vector is
    // gone). Old rows default to 0, so the alarm re-upserts them once with the `kind` metadata
    // (#3 backward compatibility: legacy vectors had no indexed `kind`).
    up: ({ sql, ensureCol }) => {
      for (const table of ["memory_items", "code_nodes"]) {
        ensureCol(table, "vector_indexed", "INTEGER NOT NULL DEFAULT 0");
        ensureCol(table, "vector_attempts", "INTEGER NOT NULL DEFAULT 0");
        ensureCol(table, "vector_next_retry_at", "INTEGER NOT NULL DEFAULT 0");
        ensureCol(table, "vector_error", "TEXT");
      }
      sql.exec("UPDATE code_nodes SET vector_indexed = 3 WHERE node_type != 'file' AND vector_indexed = 0");
      sql.exec(
        "CREATE INDEX IF NOT EXISTS idx_memory_vector_pending ON memory_items(vector_indexed, vector_next_retry_at)"
      );
      sql.exec(
        "CREATE INDEX IF NOT EXISTS idx_code_nodes_vector_pending ON code_nodes(vector_indexed, vector_next_retry_at)"
      );
    }
  },
  {
    version: 7,
    name: "memory_items_status_index",
    up: ({ sql }) => sql.exec("CREATE INDEX IF NOT EXISTS idx_memory_items_status ON memory_items(status)")
  },
  {
    version: 8,
    name: "memory_review_columns",
    // Memory review / staleness bookkeeping (#39)
    up: ({ ensureCol }) => {
      ensureCol("memory_items", "reviewed_at", "INTEGER");
      ensureCol("memory_items", "review_note", "TEXT");
      ensureCol("memory_items", "created_by_task", "TEXT");
    }
  },
  {
    version: 9,
    name: "contract_takeover_log",
    // Contract ownership takeovers (#40)
    up: ({ ensureCol }) => ensureCol("contracts", "takeover_log_json", "TEXT")
  },
  {
    version: 10,
    name: "dead_end_resolution",
    // Dead-end resolution (#41)
    up: ({ ensureCol }) => {
      ensureCol("dead_ends", "resolution", "TEXT");
      ensureCol("dead_ends", "resolved_at", "INTEGER");
      ensureCol("dead_ends", "resolved_by", "TEXT");
    }
  },
  {
    version: 11,
    name: "kv_state_never_pending",
    // kv_state is plain shared state, not instructions: it never waits for review.
    up: ({ sql }) =>
      sql.exec(
        "UPDATE dynamic_extensions SET review_status = 'approved' WHERE kind = 'kv_state' AND review_status = 'pending'"
      )
  },
  {
    version: 12,
    name: "extension_approved_body",
    // Last human-approved body of a protocol/playbook (#32): served to agents while a newer
    // revision waits for review. Backfill: rows approved before this column existed.
    up: ({ sql, ensureCol }) => {
      ensureCol("dynamic_extensions", "approved_body", "TEXT");
      ensureCol("dynamic_extensions", "approved_at", "INTEGER");
      sql.exec(
        "UPDATE dynamic_extensions SET approved_body = schema_or_body, approved_at = updated_at WHERE review_status = 'approved' AND approved_body IS NULL"
      );
    }
  },
  {
    version: 13,
    name: "agent_messages_session_addressing",
    // ask_agent can address ONE SESSION (most sessions have no task) and a session without a task
    // can ask; the idle-session waker polls these tables every ~20 s, so every lookup it makes is
    // indexed: unread messages per session, answers per asking session, and board events per
    // target scope. The columns are added here, not in BRAIN_SQLITE_SCHEMA: an existing Durable
    // Object runs that CREATE TABLE IF NOT EXISTS (without the columns) before any migration.
    up: ({ sql, ensureCol }) => {
      ensureCol("agent_messages", "from_session_id", "TEXT");
      ensureCol("agent_messages", "to_session_id", "TEXT");
      sql.exec("CREATE INDEX IF NOT EXISTS idx_agent_messages_to_session ON agent_messages(to_session_id, status)");
      sql.exec("CREATE INDEX IF NOT EXISTS idx_agent_messages_from_session ON agent_messages(from_session_id, status)");
      sql.exec("CREATE INDEX IF NOT EXISTS idx_events_scope_created ON events(target_scope, created_at)");
    }
  },
  {
    version: 14,
    name: "lexical_fts5_indexes",
    // Lexical half of hybrid search moves from a JS scan over every row (no length normalisation,
    // every row billed as read) to FTS5/BM25 tables kept in sync by triggers; backfilled here.
    up: ({ sql }) => createLexicalIndexes(sql)
  },
  {
    version: 15,
    name: "task_pinned_goal",
    // A session's main goal ("ana görev") lives on its task, apart from the handoff snapshot that
    // every save_handoff rewrites; hooks read it back after context compaction on any machine.
    up: ({ ensureCol }) => {
      ensureCol("tasks", "pinned_goal", "TEXT");
      ensureCol("tasks", "pinned_goal_updated_at", "INTEGER");
    }
  },
  {
    version: 16,
    name: "inbox_shown_then_acknowledged",
    // Notices are acknowledged after they were shown (brain/inbox.ts) and an unanswered question is
    // shown again. Questions an older worker marked delivered without knowing whether anybody saw
    // them get one reminder if they are recent. Events before now count as seen.
    up: ({ sql, ensureCol }) => {
      ensureCol("agent_messages", "target_offers", "INTEGER NOT NULL DEFAULT 0");
      ensureCol("agent_messages", "target_offered_at", "INTEGER");
      ensureCol("agent_messages", "answered_by_session", "TEXT");
      ensureCol("sessions", "events_seen_until", "INTEGER");
      const now = Date.now();
      sql.exec(
        `UPDATE agent_messages SET target_offered_at = created_at, target_offers = CASE WHEN created_at > ? THEN ? ELSE ? END
         WHERE status = 'open' AND delivered_to_target = 1 AND target_offers = 0`,
        now - 7 * 24 * 60 * 60 * 1000,
        MAX_QUESTION_SHOWS - 1,
        MAX_QUESTION_SHOWS
      );
      sql.exec("UPDATE sessions SET events_seen_until = ? WHERE events_seen_until IS NULL", now);
      sql.exec("CREATE INDEX IF NOT EXISTS idx_tasks_owner_session ON tasks(owner_session_id, updated_at)");
    }
  },
  {
    version: 17,
    name: "session_continuity",
    // brain/continuity.ts: tasks the brain opens for sessions, and long texts kept out of the task row
    // (every task list reads the whole row).
    up: ({ sql, ensureCol }) => {
      ensureCol("tasks", "auto_session", "INTEGER NOT NULL DEFAULT 0");
      ensureCol("tasks", "pinned_goal_by", "TEXT");
      sql.exec(
        `CREATE TABLE IF NOT EXISTS task_texts (
           task_id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, session_id TEXT, updated_at INTEGER NOT NULL,
           PRIMARY KEY (task_id, kind)
         )`
      );
    }
  },
  {
    version: 18,
    name: "code_vector_ids_without_collisions",
    // makeCodeMapVectorId changed for paths with characters Vectorize ids cannot hold, and for long
    // paths of projects with a long name: those files are embedded again under their new id.
    up: ({ sql }) => {
      const project = sql.exec<{ value: string }>("SELECT value FROM project_meta WHERE key = 'project_id'").toArray()[0]?.value ?? "";
      sql.exec(
        `UPDATE code_nodes SET vector_indexed = 0, vector_attempts = 0, vector_next_retry_at = 0
         WHERE node_type = 'file' AND vector_indexed = 1
           AND (node_id GLOB '*[^a-zA-Z0-9._:/-]*' OR (? > 18 AND length(node_id) + ? > 60))`,
        project.length,
        project.length
      );
    }
  },
  {
    version: 19,
    name: "code_fts_name_column",
    up: ({ sql }) => {
      createCodeIndex(sql);
      rebuildLexicalIndexes(sql);
    }
  },
  {
    version: 20,
    name: "interface_notices",
    up: ({ sql }) => {
      // What each session (family) is working on, and what those files import (interface-notices.ts).
      sql.exec(`CREATE TABLE IF NOT EXISTS session_files (
        session_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        imports_json TEXT,
        touched_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, file_path)
      )`);
      sql.exec("CREATE INDEX IF NOT EXISTS idx_session_files_touched ON session_files(touched_at)");
      sql.exec(`CREATE TABLE IF NOT EXISTS interface_changes (
        file_path TEXT NOT NULL,
        name TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (file_path, name, detail)
      )`);
    }
  },
  {
    version: 21,
    name: "landing_attempts",
    up: ({ ensureCol }) => {
      ensureCol("landing_queue", "attempt_id", "TEXT");
      ensureCol("landing_queue", "granted_at", "INTEGER");
    }
  },
  {
    version: 22,
    name: "peer_notes",
    up: ({ sql }) => {
      // Who was already told that another session has open work in the same file.
      sql.exec(`CREATE TABLE IF NOT EXISTS peer_notes (
        session_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        other_session TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, file_path, other_session)
      )`);
      sql.exec("CREATE INDEX IF NOT EXISTS idx_session_files_path ON session_files(file_path)");
    }
  },
  {
    version: 23,
    name: "mail_follows_the_task",
    up: ({ sql, ensureCol }) => {
      ensureCol("sessions", "handed_to", "TEXT");
      ensureCol("agent_messages", "reply_needed", "INTEGER NOT NULL DEFAULT 1");
      ensureCol("agent_messages", "silence_noted", "INTEGER NOT NULL DEFAULT 0");
      // Only questions asked from now on are reported as unanswered.
      sql.exec("UPDATE agent_messages SET silence_noted = 1");
    }
  },
  {
    // Every alarm asks whether a superseded memory still has a vector: without this it read all memories.
    version: 24,
    name: "superseded_vector_index",
    up: ({ sql }) => {
      sql.exec(
        "CREATE INDEX IF NOT EXISTS idx_memory_vector_superseded ON memory_items(id) WHERE status != 'active' AND vector_indexed IN (0, 1)"
      );
    }
  },
  {
    version: 25,
    name: "landing_imports",
    up: ({ ensureCol }) => {
      // What the files of a landing import: a list, 'null' when the client cannot tell, NULL from an older client.
      ensureCol("landing_queue", "imports_json", "TEXT");
      ensureCol("landed_commits", "imports_json", "TEXT");
    }
  },
  {
    version: 26,
    name: "lesson_notes",
    up: ({ sql }) => {
      // Per session: the files whose lessons were looked up, and the memories that were shown.
      sql.exec(`CREATE TABLE IF NOT EXISTS lesson_notes (
        session_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, subject)
      )`);
      sql.exec("CREATE INDEX IF NOT EXISTS idx_memory_related ON memory_items(id) WHERE status = 'active' AND related_files_json IS NOT NULL");
    }
  },
  {
    version: 27,
    name: "deploys",
    up: ({ sql }) => {
      // One row per thing that is deployed: who is at it now, and what it was last deployed from.
      sql.exec(`CREATE TABLE IF NOT EXISTS deploys (
        resource TEXT PRIMARY KEY,
        holder TEXT,
        started_at INTEGER NOT NULL,
        lease_until INTEGER NOT NULL,
        sha TEXT,
        branch TEXT,
        dirty INTEGER NOT NULL DEFAULT 0,
        last_session TEXT,
        last_at INTEGER
      )`);
    }
  },
  {
    version: 28,
    name: "test_records",
    up: ({ sql }) => {
      sql.exec(`CREATE TABLE IF NOT EXISTS test_records (
        key TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        full_at INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        saved_at INTEGER NOT NULL
      )`);
    }
  },
  {
    version: 29,
    name: "work_backups",
    up: ({ sql }) => {
      sql.exec(`CREATE TABLE IF NOT EXISTS work_backups (
        task_id TEXT NOT NULL,
        place TEXT NOT NULL,
        label TEXT NOT NULL,
        branch TEXT,
        base_sha TEXT NOT NULL,
        patch_ref TEXT NOT NULL,
        files INTEGER NOT NULL,
        skipped_json TEXT NOT NULL,
        raw_bytes INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, place)
      )`);
    }
  },
  {
    version: 30,
    name: "error_memory",
    up: ({ sql }) => {
      sql.exec(`CREATE TABLE IF NOT EXISTS error_memory (
        id TEXT PRIMARY KEY,
        pattern TEXT NOT NULL,
        solution_id TEXT,
        last_at INTEGER NOT NULL
      )`);
      sql.exec(`CREATE TABLE IF NOT EXISTS error_sessions (
        error_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        count INTEGER NOT NULL,
        repeats INTEGER NOT NULL,
        told TEXT NOT NULL,
        last_at INTEGER NOT NULL,
        PRIMARY KEY (error_id, session_id)
      )`);
    }
  },
  {
    version: 31,
    name: "work_lines",
    up: ({ sql }) => {
      sql.exec(`CREATE TABLE IF NOT EXISTS work_lines (
        file_path TEXT NOT NULL,
        task_id TEXT NOT NULL,
        place TEXT NOT NULL,
        created INTEGER NOT NULL,
        changes_json TEXT NOT NULL,
        PRIMARY KEY (file_path, task_id, place)
      ) WITHOUT ROWID`);
      sql.exec("CREATE INDEX IF NOT EXISTS idx_work_lines_task ON work_lines(task_id, place)");
    }
  },
  {
    version: 32,
    name: "usage_counts",
    up: ({ sql }) => {
      sql.exec("CREATE TABLE IF NOT EXISTS usage_counts (day TEXT NOT NULL, name TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (day, name)) WITHOUT ROWID");
    }
  },
  {
    version: 33,
    name: "pending_deploys",
    up: ({ sql }) => {
      // Landed on the default branch, but what is live was deployed before that.
      sql.exec("CREATE TABLE IF NOT EXISTS pending_deploys (resource TEXT PRIMARY KEY, session_id TEXT NOT NULL, sha TEXT NOT NULL, because TEXT NOT NULL, at INTEGER NOT NULL)");
    }
  },
  {
    version: 34,
    name: "asked",
    up: ({ sql }) => {
      // What sessions asked the person at the keyboard, and what the answer was (NULL: still open).
      sql.exec("CREATE TABLE IF NOT EXISTS asked (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, question TEXT NOT NULL, options TEXT NOT NULL, answer TEXT, at INTEGER NOT NULL)");
      sql.exec("CREATE INDEX IF NOT EXISTS idx_asked_at ON asked(at)");
      // Which session was already told about which of them.
      sql.exec("CREATE TABLE IF NOT EXISTS asked_told (session_id TEXT NOT NULL, asked_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (session_id, asked_id)) WITHOUT ROWID");
    }
  },
  {
    // Questions asked at every step or every minute read tables that only grow: a year of memories and messages.
    version: 35,
    name: "indexes_for_a_long_life",
    up: ({ sql }) => {
      sql.exec("CREATE INDEX IF NOT EXISTS idx_agent_messages_answer_waiting ON agent_messages(answered_at) WHERE status = 'answered' AND delivered_to_sender = 0");
      sql.exec("CREATE INDEX IF NOT EXISTS idx_memory_newest ON memory_items(status, created_at)");
      sql.exec("CREATE INDEX IF NOT EXISTS idx_memory_with_files ON memory_items(id) WHERE status = 'active' AND related_files_json IS NOT NULL");
    }
  },
  {
    version: 36,
    name: "counts_and_open_tasks_without_reading_everything",
    up: ({ sql }) => {
      createCodeCounts(sql);
      // Without updated_at: the index is not written at every heartbeat of a task.
      sql.exec("CREATE INDEX IF NOT EXISTS idx_tasks_open ON tasks(auto_session) WHERE status NOT IN ('landed', 'ready_to_land')");
    }
  },
  {
    version: 37,
    name: "projects_from_before_english_stay_turkish",
    up: ({ sql }) => {
      // Until now the brain spoke only Turkish. Their owners get what they had until they choose a language.
      sql.exec("INSERT OR IGNORE INTO project_meta (key, value, updated_at) SELECT 'language', 'tr', updated_at FROM project_meta WHERE key = 'project_id'");
    }
  }
];

export interface MigrationRunResult {
  applied: number[];
  schema_version: number;
}

/**
 * Applies every migration whose version is not yet recorded, in ascending order. A migration
 * and its record commit together (`transactionSync`), so a failure leaves neither and the
 * exception propagates (the DO start fails loudly rather than running on a half-migrated schema).
 */
export function runSchemaMigrations(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  migrations: SchemaMigration[] = SCHEMA_MIGRATIONS,
  now: number = Date.now()
): MigrationRunResult {
  const sql = storage.sql;
  sql.exec(SCHEMA_MIGRATIONS_TABLE_DDL);
  const done = new Set(
    sql
      .exec<{ version: number }>("SELECT version FROM schema_migrations")
      .toArray()
      .map((r) => Number(r.version))
  );
  const ensureCol = (table: string, col: string, ddlType: string) => {
    const cols = sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray();
    if (!cols.some((c) => c.name === col)) {
      sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddlType}`);
    }
  };
  const applied: number[] = [];
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (done.has(m.version)) continue;
    storage.transactionSync(() => {
      m.up({ sql, ensureCol });
      sql.exec(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
        m.version,
        m.name,
        now
      );
    });
    applied.push(m.version);
  }
  const top = sql.exec<{ v: number | null }>("SELECT MAX(version) AS v FROM schema_migrations").one();
  return { applied, schema_version: Number(top.v ?? 0) };
}
