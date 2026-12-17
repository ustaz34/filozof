export const BRAIN_SQLITE_SCHEMA = `
-- 1. Aktif Oturumlar (Bulut VM veya Yerel Makine)
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  task_id TEXT,
  environment TEXT NOT NULL,
  machine_label TEXT,
  branch TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  last_heartbeat INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- 2. Sembol ve Niyet Radarı (Sert kilit yerine ince taneli bildirim)
CREATE TABLE IF NOT EXISTS symbol_claims (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  task_id TEXT,
  file_path TEXT NOT NULL,
  symbol_name TEXT DEFAULT '*',
  intent TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'advisory',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_claims_file ON symbol_claims(file_path);

-- 3. Yapılandırılmış Olay ve Mesaj Panosu
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  from_session TEXT NOT NULL,
  target_scope TEXT DEFAULT 'all',
  event_type TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);

-- 4. Uzun Süreli Ortak Hafıza (Vectorize ile senkron + Memory Decay)
CREATE TABLE IF NOT EXISTS memory_items (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  scope TEXT DEFAULT 'global',
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT,
  created_by TEXT,
  related_files_json TEXT,
  staleness_status TEXT NOT NULL DEFAULT 'fresh',
  stale_reason TEXT,
  created_at INTEGER NOT NULL
);

-- 5. Kalıcı Görevler ve Hesaplar Arası Devir (Handoff) Durumu
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  original_goal TEXT NOT NULL,
  owner_session_id TEXT,
  lane_id TEXT,
  wip_branch TEXT,
  status TEXT NOT NULL DEFAULT 'in_progress',
  handoff_snapshot_json TEXT,
  verbatim_tail_json TEXT,
  patch_ref TEXT,
  depends_on_json TEXT,
  updated_at INTEGER NOT NULL
);

-- 6. PR'sız Paralel İniş Kuyruğu ve Biletleri
CREATE TABLE IF NOT EXISTS landing_queue (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  task_id TEXT,
  lane_id TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  changed_files_json TEXT NOT NULL,
  status TEXT NOT NULL,
  token_expires_at INTEGER,
  landed_sha TEXT,
  created_at INTEGER NOT NULL
);

-- 7. Proje Meta Verisi ve Yapılandırma (.agent-brain.json önbelleği + son main SHA)
CREATE TABLE IF NOT EXISTS project_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 8. İniş Geçmişi (base_sha sonrası core invalidation ve dosya çakışması tespiti için)
CREATE TABLE IF NOT EXISTS landed_commits (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  sha TEXT NOT NULL UNIQUE,
  parent_base_sha TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  lock_key TEXT NOT NULL,
  invalidates_all INTEGER NOT NULL DEFAULT 0,
  changed_files_json TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 9. R2 Olmayan Hesaplar İçin Gzip Sıkıştırılmış SQLite Patch Yedeği
CREATE TABLE IF NOT EXISTS patch_blobs (
  patch_key TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  encoding TEXT NOT NULL DEFAULT 'gzip',
  payload BLOB NOT NULL,
  raw_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- 10. Sözleşme Öncelikli Paralel Geliştirme (Contracts & Subscribers)
CREATE TABLE IF NOT EXISTS contracts (
  contract_id TEXT PRIMARY KEY,
  owner_task_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'proposed',
  spec_json TEXT NOT NULL,
  skeleton_landed INTEGER NOT NULL DEFAULT 0,
  skeleton_sha TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS contract_subscribers (
  contract_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  seen_version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (contract_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_contract_subs_task ON contract_subscribers(task_id);

-- 11. Etki Radarı (Code Graph & Code Map)
CREATE TABLE IF NOT EXISTS code_nodes (
  node_id TEXT PRIMARY KEY,
  node_type TEXT NOT NULL,
  path_or_name TEXT NOT NULL,
  content_hash TEXT,
  summary TEXT,
  exports_json TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_code_nodes_type ON code_nodes(node_type);
CREATE INDEX IF NOT EXISTS idx_code_nodes_path ON code_nodes(path_or_name);

CREATE TABLE IF NOT EXISTS code_edges (
  from_node TEXT NOT NULL,
  to_node TEXT NOT NULL,
  edge_type TEXT NOT NULL,
  metadata_json TEXT,
  PRIMARY KEY (from_node, to_node, edge_type)
);
CREATE INDEX IF NOT EXISTS idx_code_edges_from ON code_edges(from_node);
CREATE INDEX IF NOT EXISTS idx_code_edges_to ON code_edges(to_node);

-- 12. Olay Güdümlü Uyandırma (Wake-Up Dispatcher)
CREATE TABLE IF NOT EXISTS wake_targets (
  target_id TEXT PRIMARY KEY,
  task_id TEXT,
  kind TEXT NOT NULL,
  endpoint_url TEXT,
  secret_header_env TEXT,
  events_json TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

-- 13. İki Kademeli Öz-Evrim (Self-Evolution)
CREATE TABLE IF NOT EXISTS dynamic_extensions (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  schema_or_body TEXT NOT NULL,
  created_by_task TEXT,
  updated_at INTEGER NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'pending'
);

CREATE TABLE IF NOT EXISTS upgrade_proposals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  friction_evidence TEXT NOT NULL,
  proposed_change TEXT NOT NULL,
  acceptance_criteria TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed',
  created_by TEXT,
  created_at INTEGER NOT NULL
);

-- 14. Filo Çapında Bağışıklık Sistemi (Canlı Dead-End Yayını)
CREATE TABLE IF NOT EXISTS dead_ends (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  session_id TEXT,
  scope_paths_json TEXT NOT NULL,
  symptom TEXT NOT NULL,
  tried_approach TEXT NOT NULL,
  why_failed TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL
);

-- #48: status filters on the hot paths (search/staleness, dead-end delivery)
CREATE INDEX IF NOT EXISTS idx_dead_ends_status ON dead_ends(status, created_at);

CREATE TABLE IF NOT EXISTS dead_end_seen (
  dead_end_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (dead_end_id, session_id)
);

-- 15. Ajanlar Arası Kısa Soru Hattı (ask_agent / reply_agent)
CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY,
  from_task_id TEXT NOT NULL,
  to_task_id TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  delivered_to_target INTEGER NOT NULL DEFAULT 0,
  delivered_to_sender INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  answered_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_agent_messages_to ON agent_messages(to_task_id, status);
CREATE INDEX IF NOT EXISTS idx_agent_messages_from ON agent_messages(from_task_id, status);

-- 16. Kalıcı Uyandırma Giden Kutusu (#29: tekrar deneme, soğuma, çift uyandırma engeli)
CREATE TABLE IF NOT EXISTS wake_outbox (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL,
  target_id TEXT NOT NULL,
  task_id TEXT,
  event_type TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wake_outbox_due ON wake_outbox(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_wake_outbox_dedupe ON wake_outbox(dedupe_key, created_at);
-- 17. Kuyruktaki Vectorize silmeleri (silinen kod düğümleri / eskiyen hafıza; hata olursa alarm yeniden dener)
CREATE TABLE IF NOT EXISTS vector_deletions (
  vector_id TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
`;
