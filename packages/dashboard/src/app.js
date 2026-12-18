import { backoffDelayMs, createCoalescedRunner, shouldReconnect } from "./live.js";

const LS_PROJECT = "agent_brain_project_id";
const LS_TOKEN = "agent_brain_dashboard_token";

const el = {
  form: document.getElementById("connect-form"),
  projectInput: document.getElementById("project-input"),
  tokenInput: document.getElementById("token-input"),
  refreshBtn: document.getElementById("refresh-btn"),
  wsDot: document.getElementById("ws-dot"),
  wsStatus: document.getElementById("ws-status"),
  mainSha: document.getElementById("main-sha"),
  lastSync: document.getElementById("last-sync"),
  pageTitle: document.getElementById("page-title"),
  pageSub: document.getElementById("page-sub"),
  toast: document.getElementById("toast"),
  kpiSessions: document.getElementById("kpi-sessions"),
  kpiClaims: document.getElementById("kpi-claims"),
  kpiQueue: document.getElementById("kpi-queue"),
  kpiMemories: document.getElementById("kpi-memories"),
  sessionsTbody: document.getElementById("sessions-tbody"),
  claimsTbody: document.getElementById("claims-tbody"),
  queueTbody: document.getElementById("queue-tbody"),
  tasksList: document.getElementById("tasks-list"),
  memoryForm: document.getElementById("memory-form"),
  memCategory: document.getElementById("mem-category"),
  memScope: document.getElementById("mem-scope"),
  memContent: document.getElementById("mem-content"),
  memSearchInput: document.getElementById("mem-search-input"),
  memSearchBtn: document.getElementById("mem-search-btn"),
  memClearBtn: document.getElementById("mem-clear-btn"),
  memoryList: document.getElementById("memory-list"),
  eventForm: document.getElementById("event-form"),
  evtType: document.getElementById("evt-type"),
  evtScope: document.getElementById("evt-scope"),
  evtSummary: document.getElementById("evt-summary"),
  eventsList: document.getElementById("events-list"),
  contractsCount: document.getElementById("contracts-count"),
  contractsTbody: document.getElementById("contracts-tbody"),
  graphSvg: document.getElementById("live-graph-svg"),
  graphStats: document.getElementById("graph-stats"),
  graphDetail: document.getElementById("graph-detail"),
  proposalsCount: document.getElementById("proposals-count"),
  proposalsList: document.getElementById("proposals-list"),
  deadEndsList: document.getElementById("dead-ends-list"),
  messagesList: document.getElementById("messages-list"),
  extensionsList: document.getElementById("extensions-list")
};

let ws = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let currentSnapshot = null;
let activeSearchResults = null;
let demoMode = false;

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---------- labels: show plain Turkish, keep the raw value in the title ----------

const STATUS = {
  active: ["Aktif", "badge-active"],
  idle: ["Boşta", ""],
  handed_off: ["Devretti", "badge-muted"],
  closed: ["Kapandı", "badge-muted"],
  superseded: ["Eskidi", "badge-muted"],
  queued: ["Sırada", "badge-info"],
  in_progress: ["Sürüyor", "badge-info"],
  paused: ["Duraklatıldı", "badge-warn"],
  ready_to_land: ["İnmeye hazır", "badge-active"],
  landed: ["İndi", "badge-active"],
  waiting: ["Bekliyor", "badge-info"],
  waiting_dependency: ["Bağımlılık bekliyor", "badge-warn"],
  token_granted: ["Sırası geldi", "badge-active"],
  reverify_required: ["Yeniden doğrulanmalı", "badge-danger"],
  aborted: ["İptal", "badge-danger"],
  draft: ["Taslak", ""],
  published: ["Yayında", "badge-info"],
  locked: ["Kilitli", "badge-danger"],
  open: ["Açık", "badge-warn"],
  answered: ["Yanıtlandı", "badge-active"],
  proposed: ["Önerildi", "badge-info"],
  assigned: ["Atandı", "badge-active"],
  rejected: ["Reddedildi", "badge-danger"],
  merged: ["Birleşti", "badge-active"],
  pending: ["Onay bekliyor", "badge-warn"],
  approved: ["Onaylı", "badge-active"],
  resolved: ["Çözüldü", "badge-active"],
  advisory: ["Bilgi amaçlı", "badge-info"],
  breaking_contract: ["Kontratı kırar", "badge-danger"]
};

const CATEGORY = { architecture: "Mimari", contract: "Kontrat", pitfall: "Tuzak", convention: "Kural" };

const EVENT = {
  INFO: ["Bilgi", ""],
  INTERFACE_CHANGED: ["Arayüz değişti", "danger"],
  CONTRACT_UPDATED: ["Kontrat güncellendi", ""],
  DEPENDENCY_READY: ["Bağımlılık hazır", "ok"],
  BLOCKED: ["Engellendi", "danger"],
  HANDOFF: ["Devir", ""],
  LANDED: ["İndi", "ok"]
};

function badge(value) {
  const [label, cls] = STATUS[value] || [value || "-", ""];
  return `<span class="badge ${cls}" title="${esc(value)}">${esc(label)}</span>`;
}

function shortSha(sha, n = 7) {
  return sha ? esc(String(sha).slice(0, n)) : "…";
}

function timeAgo(ts) {
  if (!ts) return "";
  const s = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 1000));
  if (s < 60) return "az önce";
  if (s < 3600) return `${Math.round(s / 60)} dk önce`;
  if (s < 86400) return `${Math.round(s / 3600)} sa önce`;
  return `${Math.round(s / 86400)} gün önce`;
}

function emptyRow(cols, text) {
  return `<tr><td colspan="${cols}" class="muted">${esc(text)}</td></tr>`;
}

function emptyList(text) {
  return `<div class="muted pad">${esc(text)}</div>`;
}

let toastTimer = null;
function toast(message, { error = false } = {}) {
  if (!el.toast) return;
  el.toast.textContent = message;
  el.toast.classList.toggle("error", error);
  el.toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove("show"), error ? 5000 : 2800);
}

function showError(err) {
  toast(err && err.message ? err.message : String(err), { error: true });
}

function getCreds() {
  return {
    projectId: el.projectInput.value.trim(),
    token: el.tokenInput.value.trim()
  };
}

function setWsState(online, label) {
  el.wsDot.dataset.state = online ? "online" : "offline";
  el.wsStatus.textContent = label;
}

async function apiFetch(method, subPath, body) {
  if (demoMode) throw new Error("Örnek veri modunda değişiklik kaydedilmez.");
  const { projectId, token } = getCreds();
  if (!projectId || !token) throw new Error("Proje adı ve pano anahtarı gerekli.");
  const res = await fetch(`/api/${encodeURIComponent(projectId)}/${subPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function parseJson(text, fallback) {
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

// ---------- overview ----------

function renderSnapshot(snap) {
  currentSnapshot = snap;
  el.mainSha.textContent = snap.latest_main_sha ? snap.latest_main_sha.slice(0, 8) : "--------";
  el.lastSync.textContent = new Date(snap.timestamp || Date.now()).toLocaleTimeString("tr-TR");

  const activeSessions = (snap.sessions || []).filter((s) => s.status === "active");
  const activeMemories = (snap.memories || []).filter((m) => m.status === "active");
  const activeQueue = (snap.landing_queue || []).filter(
    (q) => q.status === "waiting" || q.status === "token_granted"
  );

  el.kpiSessions.textContent = String(activeSessions.length);
  el.kpiClaims.textContent = String((snap.claims || []).length);
  el.kpiQueue.textContent = String(activeQueue.length);
  el.kpiMemories.textContent = String(activeMemories.length);

  const sessions = snap.sessions || [];
  el.sessionsTbody.innerHTML =
    sessions.length === 0
      ? emptyRow(5, "Şu an bağlı oturum yok.")
      : sessions
          .map(
            (s) => `<tr>
          <td><div class="cell-main mono">${esc(s.session_id)}</div><div class="muted">${esc(s.machine_label || "")}</div></td>
          <td>${esc(s.environment === "cloud" ? "Bulut" : s.environment === "local" ? "Yerel" : s.environment)}</td>
          <td class="mono">${esc(s.branch || "-")}</td>
          <td class="mono">${esc(s.task_id || "-")}</td>
          <td>${badge(s.status)}</td>
        </tr>`
          )
          .join("");

  const claims = snap.claims || [];
  el.claimsTbody.innerHTML =
    claims.length === 0
      ? emptyRow(4, "Şu an aynı yere dokunan ajan yok.")
      : claims
          .map(
            (c) => `<tr>
          <td>${badge(c.severity)}</td>
          <td class="mono">${esc(c.file_path)}<span class="muted">#${esc(c.symbol_name)}</span></td>
          <td class="mono">${esc(c.session_id)}</td>
          <td>${esc(c.intent)}</td>
        </tr>`
          )
          .join("");

  const queue = snap.landing_queue || [];
  el.queueTbody.innerHTML =
    queue.length === 0
      ? emptyRow(4, "İniş kuyruğu boş.")
      : queue
          .map(
            (q) => `<tr>
          <td class="cell-main">${esc(q.lane_id)}</td>
          <td>${badge(q.status)}</td>
          <td class="mono">${esc(q.session_id)}</td>
          <td class="mono">${shortSha(q.base_sha)} → ${shortSha(q.landed_sha)}</td>
        </tr>`
          )
          .join("");

  const tasks = snap.tasks || [];
  el.tasksList.innerHTML =
    tasks.length === 0
      ? emptyList("Kayıtlı görev yok.")
      : tasks
          .map((t) => {
            const snapshot = parseJson(t.handoff_snapshot_json, null);
            const next = snapshot?.current_cursor?.next_immediate_action || "";
            const phase = snapshot?.current_cursor?.phase || "";
            const deadEnds = (snapshot?.dead_ends_do_not_repeat || []).length;
            const deps = parseJson(t.depends_on_json, []);
            return `<div class="card-row">
          <div class="card-row-head">
            <span class="row-title">${esc(t.title)}</span>
            ${badge(t.status)}
          </div>
          <div class="row-meta">
            <span class="mono">${esc(t.task_id)}</span>
            <span>Sahip: ${esc(t.owner_session_id || "yok")}</span>
            ${t.wip_branch ? `<span>Dal: <span class="mono">${esc(t.wip_branch)}</span></span>` : ""}
            ${deadEnds ? `<span>${deadEnds} çıkmaz yol</span>` : ""}
            ${t.updated_at ? `<span>${esc(timeAgo(t.updated_at))}</span>` : ""}
          </div>
          ${deps.length > 0 ? `<div class="chips"><span class="muted">Bekliyor:</span>${deps.map((d) => `<span class="badge">${esc(d)}</span>`).join("")}</div>` : ""}
          ${next ? `<div class="row-next">${phase ? `<strong>${esc(phase)}</strong> · ` : ""}${esc(next)}</div>` : ""}
        </div>`;
          })
          .join("");

  renderMemories(activeSearchResults ?? snap.memories ?? []);
  renderEvents(snap.events ?? []);
  renderContracts(snap.contracts ?? []);
  renderLiveGraph(snap);
  renderEvolutionTab(snap);
}

function renderContracts(contracts) {
  if (el.contractsCount) el.contractsCount.textContent = `${contracts.length} sözleşme`;
  if (!el.contractsTbody) return;
  if (!contracts || contracts.length === 0) {
    el.contractsTbody.innerHTML = emptyRow(7, "Yayınlanmış sözleşme yok.");
    return;
  }
  el.contractsTbody.innerHTML = contracts
    .map((c) => {
      const spec = c.spec_json || "";
      const specPreview = spec.length > 90 ? `${spec.slice(0, 90)}…` : spec;
      const subs = (c.subscribers || []).join(", ") || "-";
      const skel = c.skeleton_landed
        ? `<span class="badge badge-active">İndi · ${esc((c.skeleton_sha || "").slice(0, 6))}</span>`
        : `<span class="muted">-</span>`;
      return `<tr>
        <td class="cell-main mono">${esc(c.contract_id)}</td>
        <td>v${esc(c.version)}</td>
        <td>${badge(c.status)}</td>
        <td>${skel}</td>
        <td class="mono">${esc(c.owner_task_id)}</td>
        <td class="mono">${esc(subs)}</td>
        <td class="muted mono">${esc(specPreview)}</td>
      </tr>`;
    })
    .join("");
}

// ---------- live graph ----------

let graphNodeLookup = new Map();

const KIND_LABEL = {
  session: "OTURUM",
  task: "GÖREV",
  contract: "SÖZLEŞME",
  danger: "RİSKLİ DEĞİŞİKLİK",
  file: "DOSYA",
  table: "TABLO",
  endpoint: "UÇ NOKTA",
  flow: "AKIŞ",
  event: "OLAY"
};
const KIND_CLASS = new Set(["session", "task", "contract", "danger", "file"]);

function renderLiveGraph(snap) {
  if (!el.graphSvg) return;
  const nodes = [];
  const edges = [];
  const nodeIds = new Set();

  const addNode = (id, label, kind, meta) => {
    if (nodeIds.has(id)) return;
    nodeIds.add(id);
    nodes.push({ id, label, kind, meta });
  };

  for (const s of (snap.sessions || []).slice(0, 8)) {
    addNode(`sess:${s.session_id}`, s.session_id, "session", s);
  }
  for (const t of (snap.tasks || []).slice(0, 8)) {
    addNode(`task:${t.task_id}`, t.title || t.task_id, "task", t);
    if (t.owner_session_id && nodeIds.has(`sess:${t.owner_session_id}`)) {
      edges.push({ from: `sess:${t.owner_session_id}`, to: `task:${t.task_id}`, label: "owns" });
    }
  }
  for (const c of (snap.claims || []).slice(0, 8)) {
    const fid = `file:${c.file_path}`;
    addNode(fid, `${c.file_path}#${c.symbol_name}`, c.severity === "breaking_contract" ? "danger" : "file", c);
    if (nodeIds.has(`sess:${c.session_id}`)) {
      edges.push({ from: `sess:${c.session_id}`, to: fid, label: c.severity, danger: c.severity === "breaking_contract" });
    }
  }
  for (const cn of (snap.code_nodes || []).slice(0, 12)) {
    addNode(cn.node_id, cn.path_or_name, cn.node_type, cn);
  }
  for (const ct of (snap.contracts || []).slice(0, 8)) {
    const cid = `contract:${ct.contract_id}`;
    addNode(cid, `${ct.contract_id} v${ct.version}`, "contract", ct);
    if (nodeIds.has(`task:${ct.owner_task_id}`)) {
      edges.push({ from: `task:${ct.owner_task_id}`, to: cid, label: "publishes" });
    }
  }
  for (const t of snap.tasks || []) {
    for (const dep of parseJson(t.depends_on_json, [])) {
      const target = nodeIds.has(`contract:${dep}`)
        ? `contract:${dep}`
        : nodeIds.has(`task:${dep}`)
          ? `task:${dep}`
          : null;
      if (target && nodeIds.has(`task:${t.task_id}`)) {
        edges.push({ from: `task:${t.task_id}`, to: target, label: "depends_on", danger: true });
      }
    }
  }
  for (const ce of (snap.code_edges || []).slice(0, 30)) {
    if (nodeIds.has(ce.from_node) && nodeIds.has(ce.to_node)) {
      edges.push({ from: ce.from_node, to: ce.to_node, label: ce.edge_type });
    }
  }
  for (const m of (snap.agent_messages || []).filter((x) => x.status === "open").slice(0, 8)) {
    addNode(`task:${m.from_task_id}`, m.from_task_id, "task", m);
    addNode(`task:${m.to_task_id}`, m.to_task_id, "task", m);
    edges.push({ from: `task:${m.from_task_id}`, to: `task:${m.to_task_id}`, label: "ask_agent", danger: true });
  }

  if (el.graphStats) el.graphStats.textContent = `${nodes.length} düğüm · ${edges.length} bağ`;

  const cols = [[], [], []];
  for (const n of nodes) {
    if (n.kind === "session" || n.kind === "task") cols[0].push(n);
    else if (n.kind === "contract") cols[2].push(n);
    else cols[1].push(n);
  }

  const W = 236;
  const H = 46;
  const GAP = 62;
  const TOP = 44;
  const colX = [28, 362, 696];
  const pos = new Map();
  graphNodeLookup = new Map();
  cols.forEach((col, ci) => {
    col.forEach((n, ri) => {
      pos.set(n.id, { x: colX[ci], y: TOP + ri * GAP, w: W, h: H });
      graphNodeLookup.set(n.id, n);
    });
  });

  const maxRows = Math.max(cols[0].length, cols[1].length, cols[2].length, 6);
  const svgH = Math.max(460, TOP + 20 + maxRows * GAP);
  el.graphSvg.setAttribute("viewBox", `0 0 960 ${svgH}`);

  if (nodes.length === 0) {
    el.graphSvg.innerHTML = `<text x="480" y="${svgH / 2}" text-anchor="middle" class="graph-col-title">Bağlanınca oturumlar, görevler ve sözleşmeler burada görünür</text>`;
    return;
  }

  const titles = ["OTURUMLAR VE GÖREVLER", "DOSYALAR VE KOD", "SÖZLEŞMELER"]
    .map((t, i) => `<text x="${colX[i]}" y="24" class="graph-col-title">${t}</text>`)
    .join("");

  const edgeSvg = edges
    .map((e) => {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (!a || !b) return "";
      let x1 = a.x + a.w;
      let y1 = a.y + a.h / 2;
      let x2 = b.x;
      const y2 = b.y + b.h / 2;
      if (a.x === b.x) {
        // same column: loop out to the right
        x1 = a.x + a.w;
        x2 = b.x + b.w;
        const bulge = x1 + 40;
        return `<path class="graph-edge${e.danger ? " danger" : ""}" d="M${x1},${y1} C${bulge},${y1} ${bulge},${y2} ${x2},${y2}"><title>${esc(e.label)}</title></path>`;
      }
      if (b.x < a.x) {
        x1 = a.x;
        x2 = b.x + b.w;
      }
      const mid = (x1 + x2) / 2;
      return `<path class="graph-edge${e.danger ? " danger" : ""}" d="M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}"><title>${esc(e.label)}</title></path>`;
    })
    .join("");

  const nodeSvg = nodes
    .map((n) => {
      const p = pos.get(n.id);
      if (!p) return "";
      const kindCls = KIND_CLASS.has(n.kind) ? `gk-${n.kind}` : "gk-other";
      const kindText = KIND_LABEL[n.kind] || String(n.kind || "").toUpperCase();
      const label = n.label.length > 30 ? `${n.label.slice(0, 29)}…` : n.label;
      return `<g class="graph-node ${kindCls}" data-node-id="${esc(n.id)}">
        <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="9" />
        <rect class="gn-bar" x="${p.x}" y="${p.y + 8}" width="3" height="${p.h - 16}" rx="1.5" />
        <text class="gn-kind" x="${p.x + 14}" y="${p.y + 18}">${esc(kindText)}</text>
        <text class="gn-label" x="${p.x + 14}" y="${p.y + 35}">${esc(label)}</text>
        <title>${esc(n.label)}</title>
      </g>`;
    })
    .join("");

  el.graphSvg.innerHTML = titles + edgeSvg + nodeSvg;
}

// ---------- evolution & immunity ----------

function renderEvolutionTab(snap) {
  const proposals = snap.upgrade_proposals || [];
  if (el.proposalsCount) el.proposalsCount.textContent = `${proposals.length} öneri`;
  if (el.proposalsList) {
    el.proposalsList.innerHTML =
      proposals.length === 0
        ? emptyList("Kayıtlı öneri yok.")
        : proposals
            .map(
              (p) => `<div class="card-row">
            <div class="card-row-head">
              <span class="row-title">${esc(p.title)}</span>
              ${badge(p.status)}
            </div>
            <div class="muted">Neden: ${esc(p.friction_evidence)}</div>
            <div>${esc(p.proposed_change)}</div>
            <div class="muted">Bitti sayılması için: ${esc(p.acceptance_criteria)}</div>
            <div class="row-actions">
              <button type="button" class="btn btn-xs" data-handoff-proposal="${esc(p.id)}">Ajan için metni kopyala</button>
              <button type="button" class="btn btn-xs btn-ok" data-proposal-status="${esc(p.id)}" data-next="assigned">Ata</button>
              <button type="button" class="btn btn-xs btn-danger" data-proposal-status="${esc(p.id)}" data-next="rejected">Reddet</button>
            </div>
          </div>`
            )
            .join("");
  }

  const deadEnds = snap.dead_ends || [];
  if (el.deadEndsList) {
    el.deadEndsList.innerHTML =
      deadEnds.length === 0
        ? emptyList("Kayıtlı çıkmaz yol yok.")
        : deadEnds
            .map((d) => {
              const scope = parseJson(d.scope_paths_json, []);
              return `<div class="card-row">
                <div class="card-row-head">
                  <span class="row-title">${esc(d.symptom)}</span>
                  ${badge(d.status)}
                </div>
                <div>Denenen: ${esc(d.tried_approach)}</div>
                <div class="muted">Neden olmadı: ${esc(d.why_failed)}</div>
                ${Array.isArray(scope) && scope.length ? `<div class="chips">${scope.map((s) => `<span class="badge mono">${esc(s)}</span>`).join("")}</div>` : ""}
              </div>`;
            })
            .join("");
  }

  const msgs = snap.agent_messages || [];
  if (el.messagesList) {
    el.messagesList.innerHTML =
      msgs.length === 0
        ? emptyList("Henüz soru yok.")
        : msgs
            .map(
              (m) => `<div class="card-row">
                <div class="card-row-head">
                  <span class="row-meta"><span class="mono">${esc(m.from_task_id)}</span>→<span class="mono">${esc(m.to_task_id)}</span></span>
                  ${badge(m.status)}
                </div>
                <div>${esc(m.question)}</div>
                ${m.answer ? `<div class="row-next">${esc(m.answer)}</div>` : ""}
              </div>`
            )
            .join("");
  }

  const exts = snap.dynamic_extensions || [];
  if (el.extensionsList) {
    el.extensionsList.innerHTML =
      exts.length === 0
        ? emptyList("Kayıtlı uzantı yok.")
        : exts
            .map((x) => {
              const review = x.review_status || "pending";
              const needsReview = x.kind !== "kv_state";
              return `<div class="card-row">
                <div class="card-row-head">
                  <span class="row-title mono">${esc(x.key)}</span>
                  <div><span class="badge">${esc(x.kind)}</span>${needsReview ? badge(review) : ""}</div>
                </div>
                <div class="muted">${esc(String(x.schema_or_body || "").slice(0, 160))}</div>
                ${
                  needsReview
                    ? `<div class="row-meta">Yazan görev: ${esc(x.created_by_task || "?")}</div>
                <div class="row-actions">
                  <button type="button" class="btn btn-xs btn-ok" data-ext-review="${esc(x.key)}" data-next="approved">Onayla</button>
                  <button type="button" class="btn btn-xs btn-danger" data-ext-review="${esc(x.key)}" data-next="rejected">Reddet</button>
                </div>`
                    : ""
                }
              </div>`;
            })
            .join("");
  }
}

function renderMemories(items) {
  if (!items || items.length === 0) {
    el.memoryList.innerHTML = emptyList(activeSearchResults ? "Aramaya uyan kayıt yok." : "Hafıza kaydı yok.");
    return;
  }
  el.memoryList.innerHTML = items
    .map((m) => {
      const isSuperseded = m.status !== "active";
      const cat = CATEGORY[m.category] || m.category;
      const catCls =
        m.category === "pitfall" ? "badge-warn" : m.category === "contract" ? "badge-info" : "badge-active";
      return `<div class="card-row">
        <div class="card-row-head">
          <div>
            <span class="badge ${isSuperseded ? "badge-muted" : catCls}">${esc(cat)}</span>
            ${m.staleness_status === "stale_review_needed" ? `<span class="badge badge-danger">Gözden geçir</span>` : ""}
            ${isSuperseded ? badge(m.status) : ""}
            <span class="muted mono">${esc(m.scope)}</span>
            ${m.score ? `<span class="muted">· benzerlik ${Number(m.score).toFixed(2)}</span>` : ""}
          </div>
          <button type="button" class="btn btn-xs" data-toggle-mem="${esc(m.id)}" data-next-status="${isSuperseded ? "active" : "superseded"}">
            ${isSuperseded ? "Geri al" : "Eskit"}
          </button>
        </div>
        <div class="${isSuperseded ? "muted" : ""}">${esc(m.content)}</div>
      </div>`;
    })
    .join("");
}

function renderEvents(events) {
  if (!events || events.length === 0) {
    el.eventsList.innerHTML = emptyList("Henüz olay yok.");
    return;
  }
  el.eventsList.innerHTML = events
    .map((e) => {
      const [label, tone] = EVENT[e.event_type] || [e.event_type, ""];
      const cls = tone === "danger" ? "badge-danger" : tone === "ok" ? "badge-active" : "badge-info";
      return `<div class="card-row" data-tone="${tone}">
        <div class="card-row-head">
          <span class="badge ${cls}">${esc(label)}</span>
          <span class="row-meta"><span class="mono">${esc(e.from_session)}</span>→<span>${esc(e.target_scope === "all" ? "herkes" : e.target_scope)}</span><span>${new Date(e.created_at).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" })}</span></span>
        </div>
        <div>${esc(e.summary)}</div>
      </div>`;
    })
    .join("");
}

// ---------- live connection ----------

async function fetchSnapshot() {
  if (demoMode) {
    renderSnapshot(currentSnapshot);
    return;
  }
  const snap = await apiFetch("GET", "snapshot");
  renderSnapshot(snap);
}

// Many agents produce bursts of STATE_CHANGED; refresh the snapshot once per burst (#49).
const scheduleSnapshotRefresh = createCoalescedRunner(() => fetchSnapshot(), { waitMs: 400 });

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  const delay = backoffDelayMs(reconnectAttempt);
  reconnectAttempt += 1;
  setWsState(false, `Yeniden bağlanıyor (${Math.round(delay / 1000)} sn)`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWs({ manual: false });
  }, delay);
}

function connectWs({ manual = true } = {}) {
  const { projectId, token } = getCreds();
  if (!projectId || !token) return;
  demoMode = false;

  localStorage.setItem(LS_PROJECT, projectId);
  localStorage.setItem(LS_TOKEN, token);

  if (manual) reconnectAttempt = 0;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    const old = ws;
    ws = null; // its close event must not schedule a reconnect
    try {
      old.close(1000, "reconnect");
    } catch {
      // ignore
    }
  }

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  // Never pass token in URL query string (avoids leaking secrets in Cloudflare Logs / Traces).
  const wsUrl = `${proto}//${location.host}/ws/${encodeURIComponent(projectId)}`;
  setWsState(false, "Bağlanıyor…");

  const sock = new WebSocket(wsUrl);
  ws = sock;
  sock.addEventListener("open", () => {
    sock.send(JSON.stringify({ type: "AUTH", token }));
    setWsState(false, "Doğrulanıyor…");
  });
  sock.addEventListener("message", (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "SNAPSHOT") {
        reconnectAttempt = 0;
        setWsState(true, "Canlı");
        renderSnapshot(msg.data);
      } else if (msg.type === "STATE_CHANGED" || msg.type === "EVENT") {
        scheduleSnapshotRefresh();
      }
    } catch {
      // ignore
    }
  });
  sock.addEventListener("close", (ev) => {
    if (ws !== sock) return; // replaced by a newer connection
    ws = null;
    if (!shouldReconnect(ev.code)) {
      setWsState(false, "Anahtar geçersiz");
      toast("Pano anahtarı kabul edilmedi. DASHBOARD_TOKEN'ı kontrol et.", { error: true });
      return;
    }
    scheduleReconnect();
  });
  sock.addEventListener("error", () => {
    if (ws === sock) setWsState(false, "Bağlantı hatası");
  });
}

// Network came back: reconnect now instead of waiting out the backoff.
window.addEventListener("online", () => {
  if (!ws && !demoMode) connectWs({ manual: true });
});

el.form.addEventListener("submit", (e) => {
  e.preventDefault();
  activeSearchResults = null;
  connectWs();
});

el.refreshBtn.addEventListener("click", () => {
  activeSearchResults = null;
  fetchSnapshot()
    .then(() => toast("Güncellendi"))
    .catch(showError);
});

el.memoryForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await apiFetch("POST", "memory", {
      category: el.memCategory.value,
      scope: el.memScope.value.trim() || "global",
      content: el.memContent.value.trim(),
      created_by: "mission-control"
    });
    el.memContent.value = "";
    activeSearchResults = null;
    await fetchSnapshot();
    toast("Hafızaya kaydedildi");
  } catch (err) {
    showError(err);
  }
});

el.memoryList.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-toggle-mem]");
  if (!btn) return;
  const id = btn.getAttribute("data-toggle-mem");
  const status = btn.getAttribute("data-next-status");
  try {
    await apiFetch("PATCH", `memory/${encodeURIComponent(id)}`, { status });
    activeSearchResults = null;
    await fetchSnapshot();
  } catch (err) {
    showError(err);
  }
});

async function runMemorySearch() {
  const q = el.memSearchInput.value.trim();
  if (!q) {
    activeSearchResults = null;
    if (currentSnapshot) renderMemories(currentSnapshot.memories);
    return;
  }
  if (demoMode) {
    const needle = q.toLocaleLowerCase("tr-TR");
    activeSearchResults = (currentSnapshot.memories || []).filter((m) =>
      `${m.content} ${m.scope}`.toLocaleLowerCase("tr-TR").includes(needle)
    );
    renderMemories(activeSearchResults);
    return;
  }
  try {
    const res = await apiFetch("GET", `memory/search?q=${encodeURIComponent(q)}&limit=10`);
    activeSearchResults = res.items || [];
    renderMemories(activeSearchResults);
  } catch (err) {
    showError(err);
  }
}

el.memSearchBtn.addEventListener("click", runMemorySearch);
el.memSearchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    runMemorySearch();
  }
});

el.memClearBtn.addEventListener("click", () => {
  el.memSearchInput.value = "";
  activeSearchResults = null;
  if (currentSnapshot) renderMemories(currentSnapshot.memories);
});

el.eventForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await apiFetch("POST", "events", {
      from_session: "mission-control",
      event_type: el.evtType.value,
      target_scope: el.evtScope.value.trim() || "all",
      summary: el.evtSummary.value.trim()
    });
    el.evtSummary.value = "";
    await fetchSnapshot();
    toast("Duyuru yayınlandı");
  } catch (err) {
    showError(err);
  }
});

// Tabs
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.getAttribute("data-tab");
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    const panel = document.getElementById(`tab-${tab}`);
    if (panel) panel.classList.add("active");
    if (el.pageTitle) el.pageTitle.textContent = btn.getAttribute("data-title") || "";
    if (el.pageSub) el.pageSub.textContent = btn.getAttribute("data-sub") || "";
  });
});

if (el.graphSvg) {
  el.graphSvg.addEventListener("click", (e) => {
    const g = e.target.closest("[data-node-id]");
    if (!g || !el.graphDetail) return;
    const node = graphNodeLookup.get(g.getAttribute("data-node-id"));
    if (!node) return;
    el.graphSvg.querySelectorAll(".graph-node.selected").forEach((n) => n.classList.remove("selected"));
    g.classList.add("selected");
    el.graphDetail.innerHTML = `<div class="card-row">
      <div class="card-row-head">
        <span class="row-title">${esc(node.label)}</span>
        <span class="badge badge-info">${esc(KIND_LABEL[node.kind] || node.kind)}</span>
      </div>
      <pre class="detail-pre">${esc(JSON.stringify(node.meta, null, 2))}</pre>
    </div>`;
  });
}

if (el.proposalsList) {
  el.proposalsList.addEventListener("click", async (e) => {
    const copyBtn = e.target.closest("[data-handoff-proposal]");
    if (copyBtn && currentSnapshot) {
      const id = copyBtn.getAttribute("data-handoff-proposal");
      const prop = (currentSnapshot.upgrade_proposals || []).find((p) => p.id === id);
      if (prop) {
        const handoffPrompt = `AgentBrain Öz-Evrim Görevi (${prop.id}): ${prop.title}\n\nKanıt: ${prop.friction_evidence}\nÖnerilen Değişiklik: ${prop.proposed_change}\nKabul Kriteri: ${prop.acceptance_criteria}\n\nKural: Değişikliği izole dalda uygula, pnpm build && pnpm test (workerd + CLI) geçir, doğrulanmamış kodu doğrudan canlıya basmadan PR/onay kapısından geçir.`;
        try {
          await navigator.clipboard.writeText(handoffPrompt);
          toast("Ajan için görev metni kopyalandı");
        } catch {
          toast("Kopyalanamadı: tarayıcı panoya erişime izin vermedi.", { error: true });
        }
      }
      return;
    }
    const statusBtn = e.target.closest("[data-proposal-status]");
    if (statusBtn) {
      const id = statusBtn.getAttribute("data-proposal-status");
      const next = statusBtn.getAttribute("data-next");
      try {
        await apiFetch("PATCH", `upgrades/${encodeURIComponent(id)}`, { status: next });
        await fetchSnapshot();
      } catch (err) {
        showError(err);
      }
    }
  });
}

if (el.extensionsList) {
  el.extensionsList.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-ext-review]");
    if (!btn) return;
    const key = btn.getAttribute("data-ext-review");
    const next = btn.getAttribute("data-next");
    if (next === "approved" && !confirm(`'${key}' onaylanınca bütün ajanlara kural olarak gösterilecek. Metni okudun mu?`)) {
      return;
    }
    try {
      // Requires DASHBOARD_TOKEN; BRAIN_API_KEY is refused so agents cannot approve their own playbooks.
      await apiFetch("PATCH", `extensions/${encodeURIComponent(key)}/review`, { review_status: next });
      await fetchSnapshot();
    } catch (err) {
      showError(err);
    }
  });
}

// ---------- start ----------

const params = new URLSearchParams(location.search);
if (params.get("demo") === "1") {
  // Sample data so the panel can be previewed without a worker or a token. Nothing is sent anywhere.
  demoMode = true;
  import("./demo.js").then(({ demoSnapshot }) => {
    el.projectInput.value = "ornek-proje";
    setWsState(true, "Örnek veri");
    renderSnapshot(demoSnapshot());
  });
} else {
  // Auto-restore saved credentials (never read token from URL query string)
  el.projectInput.value = params.get("project") || localStorage.getItem(LS_PROJECT) || "";
  el.tokenInput.value = localStorage.getItem(LS_TOKEN) || "";
  if (el.projectInput.value && el.tokenInput.value) {
    connectWs();
  } else {
    renderSnapshot({});
  }
}
