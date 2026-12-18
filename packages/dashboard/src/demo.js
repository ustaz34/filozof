// Sample snapshot for `?demo=1`: lets anyone preview Mission Control without a worker or token.
// Every name here is made up.
export function demoSnapshot() {
  const now = Date.now();
  const min = 60 * 1000;
  const handoff = (phase, next, deadEnds = 0) =>
    JSON.stringify({
      current_cursor: { phase, next_immediate_action: next },
      dead_ends_do_not_repeat: Array.from({ length: deadEnds }, (_, i) => ({ approach: `yol ${i + 1}` }))
    });
  return {
    project_id: "ornek-proje",
    latest_main_sha: "f20c046a91b2c3d4e5f60718293a4b5c6d7e8f90",
    timestamp: now,
    sessions: [
      { session_id: "ajan-odeme-7f2", environment: "cloud", machine_label: "bulut · Opus", branch: "claude/iade-akisi", task_id: "iade-akisi", status: "active", last_heartbeat: now - 20000 },
      { session_id: "ajan-panel-3c9", environment: "local", machine_label: "Masaüstü", branch: "claude/panel-grafik", task_id: "panel-grafik", status: "active", last_heartbeat: now - 45000 },
      { session_id: "ajan-mobil-a41", environment: "cloud", machine_label: "bulut · Opus", branch: "claude/push-bildirim", task_id: "push-bildirim", status: "idle", last_heartbeat: now - 9 * min },
      { session_id: "ajan-eski-118", environment: "local", machine_label: "Dizüstü", branch: "main", task_id: null, status: "handed_off", last_heartbeat: now - 3 * 60 * min }
    ],
    claims: [
      { id: "c1", session_id: "ajan-odeme-7f2", file_path: "src/payments/refund.ts", symbol_name: "createRefund", severity: "breaking_contract", intent: "İade tutarı artık kuruş cinsinden dönecek" },
      { id: "c2", session_id: "ajan-panel-3c9", file_path: "src/admin/charts.tsx", symbol_name: "RevenueChart", severity: "advisory", intent: "Grafiğe haftalık görünüm ekleniyor" }
    ],
    landing_queue: [
      { lane_id: "web", status: "token_granted", session_id: "ajan-panel-3c9", base_sha: "f20c046a9", landed_sha: null },
      { lane_id: "payments", status: "waiting_dependency", session_id: "ajan-odeme-7f2", base_sha: "f20c046a9", landed_sha: null },
      { lane_id: "mobile", status: "landed", session_id: "ajan-mobil-a41", base_sha: "bfd692d11", landed_sha: "f20c046a9" }
    ],
    tasks: [
      { task_id: "iade-akisi", title: "Kısmi iade akışı", status: "in_progress", owner_session_id: "ajan-odeme-7f2", wip_branch: "claude/iade-akisi", updated_at: now - 6 * min, depends_on_json: JSON.stringify(["refund-api"]), handoff_snapshot_json: handoff("uygulama", "Stripe webhook'unda kısmi iadeyi işle, sonra testleri yaz", 2) },
      { task_id: "panel-grafik", title: "Gelir grafiğine haftalık görünüm", status: "ready_to_land", owner_session_id: "ajan-panel-3c9", wip_branch: "claude/panel-grafik", updated_at: now - 2 * min, depends_on_json: "[]", handoff_snapshot_json: handoff("doğrulama", "İniş sırası geldi, land komutunu çalıştır") },
      { task_id: "beyin-ana-4c1d", title: "Kargo eklentisi için teklif ekranı", status: "paused", owner_session_id: null, wip_branch: null, updated_at: now - 26 * 60 * min, depends_on_json: "[]", handoff_snapshot_json: handoff("planlama", "Kargo firmalarının fiyat API'lerini karşılaştır") }
    ],
    memories: [
      { id: "m1", category: "contract", scope: "src/payments", status: "active", content: "Tüm para tutarları kuruş cinsinden tamsayı tutulur, float kullanılmaz." },
      { id: "m2", category: "pitfall", scope: "global", status: "active", staleness_status: "stale_review_needed", content: "Supabase RLS politikası servis anahtarıyla atlanır; istemci tarafında servis anahtarı asla kullanılmaz." },
      { id: "m3", category: "architecture", scope: "apps/mobile", status: "active", content: "Mobil uygulama Expo ile; yerel modül gerekirse önce config plugin dene." },
      { id: "m4", category: "convention", scope: "global", status: "active", content: "Dal adları claude/ önekiyle başlar, ana dala yalnız iniş kuyruğundan girilir." },
      { id: "m5", category: "pitfall", scope: "src/admin", status: "superseded", content: "Grafik kütüphanesi SSR'da çalışmıyor (artık düzeltildi)." }
    ],
    events: [
      { event_type: "INTERFACE_CHANGED", from_session: "ajan-odeme-7f2", target_scope: "src/payments", summary: "createRefund artık kuruş döndürüyor; çağıran yerler güncellenmeli.", created_at: now - 4 * min },
      { event_type: "LANDED", from_session: "ajan-mobil-a41", target_scope: "all", summary: "Push bildirim izni ekranı ana dala indi.", created_at: now - 18 * min },
      { event_type: "DEPENDENCY_READY", from_session: "ajan-panel-3c9", target_scope: "all", summary: "Ortak grafik bileşeni hazır, kullanılabilir.", created_at: now - 41 * min },
      { event_type: "INFO", from_session: "mission-control", target_scope: "all", summary: "Bu akşam 22:00'de deploy var, ana dala iniş 21:30'da duracak.", created_at: now - 70 * min }
    ],
    contracts: [
      { contract_id: "refund-api", version: 2, status: "locked", skeleton_landed: 1, skeleton_sha: "a1b2c3d4", owner_task_id: "iade-akisi", subscribers: ["panel-grafik (v1)"], spec_json: '{"createRefund":{"input":{"orderId":"string","amountKurus":"int"},"output":{"refundId":"string"}}}' },
      { contract_id: "chart-kit", version: 1, status: "landed", skeleton_landed: 1, skeleton_sha: "9e8d7c6b", owner_task_id: "panel-grafik", subscribers: [], spec_json: '{"RevenueChart":{"props":{"range":"week|month"}}}' }
    ],
    code_nodes: [
      { node_id: "n1", node_type: "table", path_or_name: "refunds" },
      { node_id: "n2", node_type: "endpoint", path_or_name: "POST /api/refunds" },
      { node_id: "n3", node_type: "flow", path_or_name: "odeme" }
    ],
    code_edges: [],
    dead_ends: [
      { status: "active", symptom: "Webhook iki kez tetikleniyor", tried_approach: "İstek kimliğiyle bellek içi kilit", why_failed: "Worker örnekleri belleği paylaşmıyor", scope_paths_json: JSON.stringify(["src/payments/webhook.ts"]) }
    ],
    agent_messages: [
      { status: "open", from_task_id: "panel-grafik", to_task_id: "iade-akisi", question: "İade grafiğinde negatif tutar mı göstereyim, ayrı seri mi?" },
      { status: "answered", from_task_id: "push-bildirim", to_task_id: "panel-grafik", question: "Bildirim sayacı hangi tablodan okunuyor?", answer: "notifications tablosu, read_at boş olanlar." }
    ],
    upgrade_proposals: [
      { id: "u1", title: "Test komutu şeride göre otomatik bulunsun", status: "proposed", friction_evidence: "3 ajan yanlış test komutunu çalıştırdı", proposed_change: "init, package.json betiklerinden her şeridin test komutunu çıkarsın", acceptance_criteria: "Loop deposunda her şerit için doğru komut yazılır" }
    ],
    dynamic_extensions: [
      { key: "playbook:iade", kind: "playbook", review_status: "pending", created_by_task: "iade-akisi", schema_or_body: "İade ile ilgili bir değişiklikte önce refund-api kontratını oku, sonra webhook testini çalıştır." },
      { key: "protocol:deploy-saati", kind: "protocol", review_status: "approved", created_by_task: "panel-grafik", schema_or_body: "Deploy gecesi 21:30'dan sonra ana dala iniş yapılmaz." }
    ]
  };
}
