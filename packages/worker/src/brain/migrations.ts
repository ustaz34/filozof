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

import { createLexicalIndexes } from "../memory/lexical.js";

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
