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
  contractsTbody: document.getElementById("contracts-tbody")
};

let ws = null;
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
}

function renderContracts(contracts) {
  if (el.contractsCount) {
    el.contractsCount.textContent = `${contracts.length} CONTRACTS`;
  }
  if (!el.contractsTbody) return;
  if (!contracts || contracts.length === 0) {
    el.contractsTbody.innerHTML = `<tr><td colspan="6" class="muted">Yayınlanmış sözleşme yok.</td></tr>`;
    return;
  }
  el.contractsTbody.innerHTML = contracts
    .map((c) => {
      const specPreview =
        c.spec_json && c.spec_json.length > 90 ? `${c.spec_json.slice(0, 90)}...` : c.spec_json || "";
      const subs = (c.subscribers || []).join(", ") || "-";
      const badgeCls = c.status === "landed" ? "badge-active" : c.status === "locked" ? "badge-danger" : "";
      return `<tr>
        <td><strong>${esc(c.contract_id)}</strong></td>
        <td>v${esc(c.version)}</td>
        <td><span class="badge ${badgeCls}">${esc(c.status)}</span></td>
        <td>${esc(c.owner_task_id)}</td>
        <td>${esc(subs)}</td>
        <td class="muted">${esc(specPreview)}</td>
      </tr>`;
    })
    .join("");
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

function connectWs() {
  const { projectId, token } = getCreds();
  if (!projectId || !token) return;

  localStorage.setItem(LS_PROJECT, projectId);
  localStorage.setItem(LS_TOKEN, token);

  if (ws) {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  // Never pass token in URL query string (avoids leaking secrets in Cloudflare Logs / Traces).
  const wsUrl = `${proto}//${location.host}/ws/${encodeURIComponent(projectId)}`;
  setWsState(false, "CONNECTING...");

  ws = new WebSocket(wsUrl);
  ws.addEventListener("open", () => {
    ws.send(JSON.stringify({ type: "AUTH", token }));
    setWsState(true, "LIVE");
  });
  ws.addEventListener("message", (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "SNAPSHOT") {
        renderSnapshot(msg.data);
      } else if (msg.type === "STATE_CHANGED" || msg.type === "EVENT") {
        fetchSnapshot().catch(() => {});
      }
    } catch {
      // ignore
    }
  });
  ws.addEventListener("close", () => {
    setWsState(false, "DISCONNECTED");
  });
  ws.addEventListener("error", () => {
    setWsState(false, "AUTH / WS ERROR");
  });
}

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

// Auto-restore saved credentials (never read token from URL query string)
const params = new URLSearchParams(location.search);
el.projectInput.value = params.get("project") || localStorage.getItem(LS_PROJECT) || "demo-project";
el.tokenInput.value = localStorage.getItem(LS_TOKEN) || "";
if (el.projectInput.value && el.tokenInput.value) {
  connectWs();
}
