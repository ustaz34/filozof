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
  extensionsList: document.getElementById("extensions-list"),
  pageTitle: document.getElementById("page-title"),
  pageSubtitle: document.getElementById("page-subtitle"),
  activeProjectLabel: document.getElementById("active-project-label"),
  connectToggleBtn: document.getElementById("connect-toggle-btn"),
  connectCloseBtn: document.getElementById("connect-close-btn"),
  navCountSessions: document.getElementById("nav-count-sessions"),
  navCountMemory: document.getElementById("nav-count-memory"),
  navCountCoord: document.getElementById("nav-count-coord"),
  navCountEvo: document.getElementById("nav-count-evo")
};

let ws = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let currentSnapshot = null;
let activeSearchResults = null;

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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
  const { projectId } = getCreds();
  if (el.activeProjectLabel) {
    el.activeProjectLabel.textContent = projectId || "Bağlı değil";
  }
  if (online && el.form) {
    el.form.classList.add("is-collapsed");
  }
}

async function apiFetch(method, subPath, body) {
  const { projectId, token } = getCreds();
  if (!projectId || !token) throw new Error("PROJECT_ID ve DASHBOARD_TOKEN zorunludur.");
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

  if (el.navCountSessions) {
    el.navCountSessions.textContent = String(activeSessions.length);
  }
  if (el.navCountMemory) {
    el.navCountMemory.textContent = String(activeMemories.length);
  }
  if (el.navCountCoord) {
    el.navCountCoord.textContent = String(
      (snap.contracts || []).length + (snap.tasks || []).length
    );
  }
  if (el.navCountEvo) {
    const evoCount =
      (snap.upgrade_proposals || []).filter((p) => p.status === "proposed").length +
      (snap.dead_ends || []).filter((d) => d.status === "active").length +
      (snap.agent_messages || []).filter((m) => m.status === "open").length +
      (snap.dynamic_extensions || []).filter(
        (x) => x.kind !== "kv_state" && (x.review_status || "pending") === "pending"
      ).length;
    el.navCountEvo.textContent = String(evoCount);
    el.navCountEvo.classList.toggle("has-alert", evoCount > 0);
  }

  // Sessions
  if (!snap.sessions || snap.sessions.length === 0) {
    el.sessionsTbody.innerHTML = `<tr><td colspan="5" class="muted">Aktif oturum yok.</td></tr>`;
  } else {
    el.sessionsTbody.innerHTML = snap.sessions
      .map(
        (s) => `<tr>
          <td>${esc(s.session_id)}<div class="muted">${esc(s.machine_label || "")}</div></td>
          <td>${esc(s.environment)}</td>
          <td>${esc(s.branch || "-")}</td>
          <td>${esc(s.task_id || "-")}</td>
          <td><span class="badge ${s.status === "active" ? "badge-active" : ""}">${esc(s.status)}</span></td>
        </tr>`
      )
      .join("");
  }

  // Claims
  if (!snap.claims || snap.claims.length === 0) {
    el.claimsTbody.innerHTML = `<tr><td colspan="4" class="muted">Aktif sembol bildirimi yok.</td></tr>`;
  } else {
    el.claimsTbody.innerHTML = snap.claims
      .map(
        (c) => `<tr>
          <td><span class="badge ${c.severity === "breaking_contract" ? "badge-danger" : "badge-active"}">${esc(c.severity)}</span></td>
          <td>${esc(c.file_path)}#${esc(c.symbol_name)}</td>
          <td>${esc(c.session_id)}</td>
          <td>${esc(c.intent)}</td>
        </tr>`
      )
      .join("");
  }

  // Landing queue
  if (!snap.landing_queue || snap.landing_queue.length === 0) {
    el.queueTbody.innerHTML = `<tr><td colspan="4" class="muted">İniş kuyruğu boş.</td></tr>`;
  } else {
    el.queueTbody.innerHTML = snap.landing_queue
      .map(
        (q) => `<tr>
          <td>${esc(q.lane_id)}</td>
          <td><span class="badge ${q.status === "reverify_required" || q.status === "aborted" ? "badge-danger" : "badge-active"}">${esc(q.status)}</span></td>
          <td>${esc(q.session_id)}</td>
          <td>${esc((q.base_sha || "").slice(0, 7))} -&gt; ${esc(q.landed_sha ? q.landed_sha.slice(0, 7) : "...")}</td>
        </tr>`
      )
      .join("");
  }

  // Tasks (Handoff vault)
  if (!snap.tasks || snap.tasks.length === 0) {
    el.tasksList.innerHTML = `<div class="muted pad">Kayıtlı görev yok.</div>`;
  } else {
    el.tasksList.innerHTML = snap.tasks
      .map((t) => {
        let cursor = "";
        let deadEnds = 0;
        if (t.handoff_snapshot_json) {
          try {
            const parsed = JSON.parse(t.handoff_snapshot_json);
            cursor = `[${parsed.current_cursor?.phase}] ${parsed.current_cursor?.next_immediate_action || ""}`;
            deadEnds = (parsed.dead_ends_do_not_repeat || []).length;
          } catch {
            // ignore
          }
        }
        let depsList = [];
        if (t.depends_on_json) {
          try {
            depsList = JSON.parse(t.depends_on_json);
          } catch {
            depsList = [];
          }
        }
        return `<div class="card-row">
          <div class="card-row-head">
            <strong>${esc(t.task_id)} // ${esc(t.title)}</strong>
            <span class="badge ${t.status === "ready_to_land" ? "badge-active" : ""}">${esc(t.status)}</span>
          </div>
          <div class="muted">Sahip: ${esc(t.owner_session_id || "-")} | Dal: ${esc(t.wip_branch || "-")} | Elenen yollar: ${deadEnds}</div>
          ${depsList.length > 0 ? `<div class="muted">Bağımlılıklar: ${depsList.map((d) => `<span class="badge">${esc(d)}</span>`).join(" ")}</div>` : ""}
          ${cursor ? `<div>&gt;&gt;&gt; ${esc(cursor)}</div>` : ""}
        </div>`;
      })
      .join("");
  }

  renderMemories(activeSearchResults ?? snap.memories ?? []);
  renderEvents(snap.events ?? []);
  renderContracts(snap.contracts ?? []);
  renderLiveGraph(snap);
  renderEvolutionTab(snap);
}

function renderContracts(contracts) {
  if (el.contractsCount) {
    el.contractsCount.textContent = `${contracts.length} CONTRACTS`;
  }
  if (!el.contractsTbody) return;
  if (!contracts || contracts.length === 0) {
    el.contractsTbody.innerHTML = `<tr><td colspan="7" class="muted">Yayınlanmış sözleşme yok.</td></tr>`;
    return;
  }
  el.contractsTbody.innerHTML = contracts
    .map((c) => {
      const specPreview =
        c.spec_json && c.spec_json.length > 90 ? `${c.spec_json.slice(0, 90)}...` : c.spec_json || "";
      const subs = (c.subscribers || []).join(", ") || "-";
      const badgeCls = c.status === "landed" ? "badge-active" : c.status === "locked" ? "badge-danger" : "";
      const skelBadge = c.skeleton_landed
        ? `<span class="badge badge-active">LANDED ${(c.skeleton_sha || "").slice(0, 6)}</span>`
        : `<span class="muted">-</span>`;
      return `<tr>
        <td><strong>${esc(c.contract_id)}</strong></td>
        <td>v${esc(c.version)}</td>
        <td><span class="badge ${badgeCls}">${esc(c.status)}</span></td>
        <td>${skelBadge}</td>
        <td>${esc(c.owner_task_id)}</td>
        <td>${esc(subs)}</td>
        <td class="muted">${esc(specPreview)}</td>
      </tr>`;
    })
    .join("");
}

let graphNodeLookup = new Map();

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

  // Column 0: Sessions & Tasks
  for (const s of (snap.sessions || []).slice(0, 8)) {
    addNode(`sess:${s.session_id}`, `${s.session_id}`, "session", s);
  }
  for (const t of (snap.tasks || []).slice(0, 8)) {
    addNode(`task:${t.task_id}`, `TASK: ${t.task_id}`, "task", t);
    if (t.owner_session_id && nodeIds.has(`sess:${t.owner_session_id}`)) {
      edges.push({ from: `sess:${t.owner_session_id}`, to: `task:${t.task_id}`, label: "owns" });
    }
  }

  // Column 1: Claims & Code Graph nodes
  for (const c of (snap.claims || []).slice(0, 8)) {
    const fid = `file:${c.file_path}`;
    addNode(fid, `${c.file_path}#${c.symbol_name}`, c.severity === "breaking_contract" ? "danger" : "file", c);
    if (nodeIds.has(`sess:${c.session_id}`)) {
      edges.push({ from: `sess:${c.session_id}`, to: fid, label: c.severity });
    }
  }
  for (const cn of (snap.code_nodes || []).slice(0, 12)) {
    addNode(cn.node_id, cn.path_or_name, cn.node_type, cn);
  }

  // Column 2: Contracts
  for (const ct of (snap.contracts || []).slice(0, 8)) {
    const cid = `contract:${ct.contract_id}`;
    addNode(cid, `${ct.contract_id} v${ct.version}`, "contract", ct);
    if (nodeIds.has(`task:${ct.owner_task_id}`)) {
      edges.push({ from: `task:${ct.owner_task_id}`, to: cid, label: "publishes" });
    }
  }

  // Dependency & code graph & Q&A edges
  for (const t of snap.tasks || []) {
    if (!t.depends_on_json) continue;
    try {
      for (const dep of JSON.parse(t.depends_on_json)) {
        const target = nodeIds.has(`contract:${dep}`)
          ? `contract:${dep}`
          : nodeIds.has(`task:${dep}`)
            ? `task:${dep}`
            : null;
        if (target && nodeIds.has(`task:${t.task_id}`)) {
          edges.push({ from: `task:${t.task_id}`, to: target, label: "depends_on", danger: true });
        }
      }
    } catch {
      // ignore
    }
  }
  for (const ce of (snap.code_edges || []).slice(0, 30)) {
    if (nodeIds.has(ce.from_node) && nodeIds.has(ce.to_node)) {
      edges.push({ from: ce.from_node, to: ce.to_node, label: ce.edge_type });
    }
  }
  for (const m of (snap.agent_messages || []).filter((x) => x.status === "open").slice(0, 8)) {
    addNode(`task:${m.from_task_id}`, `TASK: ${m.from_task_id}`, "task", m);
    addNode(`task:${m.to_task_id}`, `TASK: ${m.to_task_id}`, "task", m);
    edges.push({ from: `task:${m.from_task_id}`, to: `task:${m.to_task_id}`, label: "ask_agent", danger: true });
  }

  if (el.graphStats) {
    el.graphStats.textContent = `${nodes.length} NODES / ${edges.length} EDGES`;
  }

  // Deterministic 3-column blueprint layout
  const cols = [[], [], []];
  for (const n of nodes) {
    if (n.kind === "session" || n.kind === "task") cols[0].push(n);
    else if (n.kind === "contract") cols[2].push(n);
    else cols[1].push(n);
  }

  const pos = new Map();
  const colX = [30, 355, 690];
  graphNodeLookup = new Map();
  cols.forEach((col, ci) => {
    col.forEach((n, ri) => {
      const x = colX[ci];
      const y = 30 + ri * 62;
      pos.set(n.id, { x, y, w: 240, h: 42 });
      graphNodeLookup.set(n.id, n);
    });
  });

  const maxRows = Math.max(cols[0].length, cols[1].length, cols[2].length, 5);
  const svgH = Math.max(460, 60 + maxRows * 62);
  el.graphSvg.setAttribute("viewBox", `0 0 960 ${svgH}`);

  const edgeSvg = edges
    .map((e) => {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (!a || !b) return "";
      const x1 = a.x + a.w;
      const y1 = a.y + a.h / 2;
      const x2 = b.x;
      const y2 = b.y + b.h / 2;
      const stroke = e.danger ? "#e27874" : "rgba(236,232,223,0.18)";
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="1.3" />`;
    })
    .join("");

  const nodeSvg = nodes
    .map((n) => {
      const p = pos.get(n.id);
      if (!p) return "";
      const stroke =
        n.kind === "danger"
          ? "#e27874"
          : n.kind === "contract"
            ? "#d97757"
            : n.kind === "session"
              ? "#79b887"
              : "rgba(236,232,223,0.16)";
      const fill =
        n.kind === "danger"
          ? "#382726"
          : n.kind === "contract"
            ? "#392c26"
            : "#30302e";
      const label = n.label.length > 28 ? `${n.label.slice(0, 27)}…` : n.label;
      return `<g class="graph-node" data-node-id="${esc(n.id)}">
        <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="10" fill="${fill}" stroke="${stroke}" stroke-width="1.3" />
        <text x="${p.x + 10}" y="${p.y + 16}" fill="#847e74" font-size="9" font-family="Plus Jakarta Sans, sans-serif" font-weight="600">${esc(n.kind.toUpperCase())}</text>
        <text x="${p.x + 10}" y="${p.y + 32}" fill="#ece8df" font-size="11.5" font-family="JetBrains Mono, monospace">${esc(label)}</text>
      </g>`;
    })
    .join("");

  el.graphSvg.innerHTML = edgeSvg + nodeSvg;
}

function renderEvolutionTab(snap) {
  const proposals = snap.upgrade_proposals || [];
  if (el.proposalsCount) el.proposalsCount.textContent = `${proposals.length} PROPOSALS`;
  if (el.proposalsList) {
    if (proposals.length === 0) {
      el.proposalsList.innerHTML = `<div class="muted pad">Kayıtlı çekirdek geliştirme önerisi yok.</div>`;
    } else {
      el.proposalsList.innerHTML = proposals
        .map(
          (p) => `<div class="card-row">
            <div class="card-row-head">
              <strong>${esc(p.title)}</strong>
              <span class="badge badge-active">${esc(p.status)}</span>
            </div>
            <div class="muted">Kanıt: ${esc(p.friction_evidence)}</div>
            <div>Öneri: ${esc(p.proposed_change)}</div>
            <div class="muted">Kabul Kriteri: ${esc(p.acceptance_criteria)}</div>
            <div style="margin-top:6px; display:flex; gap:6px; flex-wrap:wrap;">
              <button type="button" class="btn btn-xs" data-handoff-proposal="${esc(p.id)}">BAKIMCI AJANA DEVRET (COPY PROMPT)</button>
              <button type="button" class="btn btn-xs" data-proposal-status="${esc(p.id)}" data-next="assigned">ASSIGN</button>
              <button type="button" class="btn btn-xs" data-proposal-status="${esc(p.id)}" data-next="rejected">REJECT</button>
            </div>
          </div>`
        )
        .join("");
    }
  }

  const deadEnds = snap.dead_ends || [];
  if (el.deadEndsList) {
    el.deadEndsList.innerHTML =
      deadEnds.length === 0
        ? `<div class="muted pad">Aktif dead-end bildirimi yok.</div>`
        : deadEnds
            .map(
              (d) => `<div class="card-row">
                <div class="card-row-head">
                  <span class="badge badge-danger">${esc(d.status)}</span>
                  <span class="muted">${esc(d.scope_paths_json)}</span>
                </div>
                <div><strong>${esc(d.symptom)}</strong> — Denenen: ${esc(d.tried_approach)}</div>
                <div class="muted">Neden başarısız: ${esc(d.why_failed)}</div>
              </div>`
            )
            .join("");
  }

  const msgs = snap.agent_messages || [];
  if (el.messagesList) {
    el.messagesList.innerHTML =
      msgs.length === 0
        ? `<div class="muted pad">Henüz ajanlar arası soru yok.</div>`
        : msgs
            .map(
              (m) => `<div class="card-row">
                <div class="card-row-head">
                  <span class="badge ${m.status === "open" ? "badge-danger" : "badge-active"}">${esc(m.status)}</span>
                  <span class="muted">${esc(m.from_task_id)} -&gt; ${esc(m.to_task_id)}</span>
                </div>
                <div>Soru: ${esc(m.question)}</div>
                ${m.answer ? `<div class="muted">Yanıt: ${esc(m.answer)}</div>` : ""}
              </div>`
            )
            .join("");
  }

  const exts = snap.dynamic_extensions || [];
  if (el.extensionsList) {
    el.extensionsList.innerHTML =
      exts.length === 0
        ? `<div class="muted pad">Kayıtlı dinamik uzantı yok.</div>`
        : exts
            .map(
              (x) => {
                const review = x.review_status || "pending";
                const reviewBadge =
                  review === "approved" ? "badge-active" : review === "rejected" ? "badge-danger" : "";
                const needsReview = x.kind !== "kv_state";
                return `<div class="card-row">
                <div class="card-row-head">
                  <strong>${esc(x.key)}</strong>
                  <span class="badge">${esc(x.kind)}</span>
                  <span class="badge ${reviewBadge}">${esc(review)}</span>
                </div>
                <div class="muted">${esc(x.schema_or_body.slice(0, 140))}</div>
                ${
                  needsReview
                    ? `<div class="muted">Ajan yazdı (${esc(x.created_by_task || "?")}). Onaylanana kadar diğer ajanlara gösterilmez.</div>
                <div style="margin-top:6px; display:flex; gap:6px; flex-wrap:wrap;">
                  <button type="button" class="btn btn-xs" data-ext-review="${esc(x.key)}" data-next="approved">ONAYLA</button>
                  <button type="button" class="btn btn-xs" data-ext-review="${esc(x.key)}" data-next="rejected">REDDET</button>
                </div>`
                    : ""
                }
              </div>`;
              }
            )
            .join("");
  }
}

function renderMemories(items) {
  if (!items || items.length === 0) {
    el.memoryList.innerHTML = `<div class="muted pad">Hafıza kaydı bulunamadı.</div>`;
    return;
  }
  el.memoryList.innerHTML = items
    .map((m) => {
      const isSuperseded = m.status !== "active";
      return `<div class="card-row">
        <div class="card-row-head">
          <div>
            <span class="badge ${isSuperseded ? "badge-muted" : "badge-active"}">${esc(m.category)}</span>
            ${m.staleness_status === "stale_review_needed" ? `<span class="badge badge-danger">STALE REVIEW</span>` : ""}
            <span class="muted">(${esc(m.scope)}) ${m.score ? `score=${Number(m.score).toFixed(2)}` : ""}</span>
          </div>
          <button type="button" class="btn btn-xs" data-toggle-mem="${esc(m.id)}" data-next-status="${isSuperseded ? "active" : "superseded"}">
            ${isSuperseded ? "REACTIVATE" : "SUPERSEDE"}
          </button>
        </div>
        <div class="${isSuperseded ? "muted" : ""}">${esc(m.content)}</div>
      </div>`;
    })
    .join("");
}

function renderEvents(events) {
  if (!events || events.length === 0) {
    el.eventsList.innerHTML = `<div class="muted pad">Henüz olay yok.</div>`;
    return;
  }
  el.eventsList.innerHTML = events
    .map(
      (e) => `<div class="card-row">
        <div class="card-row-head">
          <span class="badge ${e.event_type === "INTERFACE_CHANGED" || e.event_type === "BLOCKED" ? "badge-danger" : "badge-active"}">${esc(e.event_type)}</span>
          <span class="muted">${esc(e.from_session)} -&gt; ${esc(e.target_scope)} | ${new Date(e.created_at).toLocaleTimeString("tr-TR")}</span>
        </div>
        <div>${esc(e.summary)}</div>
      </div>`
    )
    .join("");
}

async function fetchSnapshot() {
  const snap = await apiFetch("GET", "snapshot");
  renderSnapshot(snap);
}

// Many agents produce bursts of STATE_CHANGED; refresh the snapshot once per burst (#49).
const scheduleSnapshotRefresh = createCoalescedRunner(() => fetchSnapshot(), { waitMs: 400 });

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  const delay = backoffDelayMs(reconnectAttempt);
  reconnectAttempt += 1;
  setWsState(false, `YENİDEN BAĞLANIYOR (${Math.round(delay / 1000)} sn)...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWs({ manual: false });
  }, delay);
}

function connectWs({ manual = true } = {}) {
  const { projectId, token } = getCreds();
  if (!projectId || !token) return;

  localStorage.setItem(LS_PROJECT, projectId);
  localStorage.setItem(LS_TOKEN, token);

  if (manual) {
    reconnectAttempt = 0;
  }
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
  setWsState(false, "CONNECTING...");

  const sock = new WebSocket(wsUrl);
  ws = sock;
  sock.addEventListener("open", () => {
    sock.send(JSON.stringify({ type: "AUTH", token }));
    setWsState(false, "AUTH...");
  });
  sock.addEventListener("message", (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "SNAPSHOT") {
        reconnectAttempt = 0;
        setWsState(true, "LIVE");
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
      setWsState(false, "YETKİSİZ: DASHBOARD_TOKEN'ı kontrol edin");
      return;
    }
    scheduleReconnect();
  });
  sock.addEventListener("error", () => {
    if (ws === sock) setWsState(false, "WS ERROR");
  });
}

// Network came back: reconnect now instead of waiting out the backoff.
window.addEventListener("online", () => {
  if (!ws) connectWs({ manual: true });
});

el.form.addEventListener("submit", (e) => {
  e.preventDefault();
  activeSearchResults = null;
  connectWs();
});

el.refreshBtn.addEventListener("click", () => {
  activeSearchResults = null;
  fetchSnapshot().catch((err) => alert(err.message));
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
  } catch (err) {
    alert(err.message);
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
    alert(err.message);
  }
});

el.memSearchBtn.addEventListener("click", async () => {
  const q = el.memSearchInput.value.trim();
  if (!q) {
    activeSearchResults = null;
    if (currentSnapshot) renderMemories(currentSnapshot.memories);
    return;
  }
  try {
    const res = await apiFetch("GET", `memory/search?q=${encodeURIComponent(q)}&limit=10`);
    activeSearchResults = res.items || [];
    renderMemories(activeSearchResults);
  } catch (err) {
    alert(err.message);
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
  } catch (err) {
    alert(err.message);
  }
});

// Tab switching, SVG node detail click & Upgrade Proposal handoff actions
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.getAttribute("data-tab");
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    const panel = document.getElementById(`tab-${tab}`);
    if (panel) panel.classList.add("active");
    if (el.pageTitle) el.pageTitle.textContent = btn.getAttribute("data-title") || "Filozof";
    if (el.pageSubtitle) el.pageSubtitle.textContent = btn.getAttribute("data-subtitle") || "";
  });
});

if (el.connectToggleBtn && el.form) {
  el.connectToggleBtn.addEventListener("click", () => {
    el.form.classList.toggle("is-collapsed");
  });
}
if (el.connectCloseBtn && el.form) {
  el.connectCloseBtn.addEventListener("click", () => {
    el.form.classList.add("is-collapsed");
  });
}

if (el.graphSvg) {
  el.graphSvg.addEventListener("click", (e) => {
    const g = e.target.closest("[data-node-id]");
    if (!g || !el.graphDetail) return;
    const node = graphNodeLookup.get(g.getAttribute("data-node-id"));
    if (!node) return;
    el.graphDetail.innerHTML = `<div class="card-row">
      <div class="card-row-head">
        <strong>${esc(node.label)}</strong>
        <span class="badge badge-active">${esc(node.kind)}</span>
      </div>
      <pre style="white-space:pre-wrap; word-break:break-word; font-size:11px; margin:8px 0 0;">${esc(JSON.stringify(node.meta, null, 2))}</pre>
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
        await navigator.clipboard?.writeText(handoffPrompt).catch(() => {});
        alert("Bakımcı ajan görev metni panoya kopyalandı (PR/test kapısı korumalı).");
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
        alert(err.message);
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
    if (next === "approved" && !confirm(`'${key}' uzantısı onaylanınca bütün ajanlara kural olarak gösterilecek. Metni okudunuz mu?`)) {
      return;
    }
    try {
      // Requires DASHBOARD_TOKEN; BRAIN_API_KEY is refused so agents cannot approve their own playbooks.
      await apiFetch("PATCH", `extensions/${encodeURIComponent(key)}/review`, { review_status: next });
      await fetchSnapshot();
    } catch (err) {
      alert(err.message);
    }
  });
}

// Auto-restore saved credentials (never read token from URL query string)
const params = new URLSearchParams(location.search);
el.projectInput.value = params.get("project") || localStorage.getItem(LS_PROJECT) || "demo-project";
el.tokenInput.value = localStorage.getItem(LS_TOKEN) || "";
if (el.projectInput.value && el.tokenInput.value) {
  connectWs();
}
