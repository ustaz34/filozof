import { drawHerd } from "./herd.js";
import { backoffDelayMs, createCoalescedRunner, shouldReconnect } from "./live.js";
import { detailView, drawGraph, graphOf } from "./map.js";
import { brainLine, proposalPrompt, sha256Hex } from "./review.js";
import * as views from "./views.js";
import { LANGUAGE_NAMES, keepLang, locale, pageLang, say, translatePage } from "./words.js";

const $ = (id) => document.getElementById(id);
const LS_PROJECT = "agent_brain_project_id";
const LS_TOKEN = "agent_brain_dashboard_token";

/** Extension texts as last drawn, by key: an approval is for the text on the screen. */
let shownBodies = new Map();
let ws = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let current = null;
let searchResults = null;
let nodes = new Map();

translatePage(document);

const creds = () => ({ projectId: $("project-input").value.trim(), token: $("token-input").value.trim() });

async function api(method, path, body) {
  const { projectId, token } = creds();
  if (!projectId || !token) throw new Error(say("Önce bir projeye bağlanın.", "Connect to a project first."));
  const res = await fetch(`/api/${encodeURIComponent(projectId)}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Agent-Brain-Lang": pageLang(),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

let noticeTimer = null;
function notice(text, bad = false) {
  const box = $("notice");
  box.textContent = text;
  box.classList.toggle("bad", bad);
  box.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (box.hidden = true), bad ? 12_000 : 5_000);
}
const failed = (err) => notice(err.message, true);
/** Runs what a button is for; what goes wrong is said on the page. */
const act = (run) => async (event) => {
  event.preventDefault();
  try {
    await run(event);
  } catch (err) {
    failed(err);
  }
};

// --- The scene ---------------------------------------------------------------------------------------

function drawScene() {
  if (!current) return;
  const herd = views.herdOf(current);
  const [first, second] = views.headline(herd);
  $("headline").textContent = first;
  $("subline").textContent = second;
  const svg = $("herd-svg");
  const { width, height } = svg.getBoundingClientRect();
  if (!width) return; // another tab is open
  // Who does not land stands a little behind the commit.
  const { svg: drawn, rest, left } = drawHerd(herd.members, width - (herd.landing ? 0 : 44), height, Math.min(0.78, (height - 26) / 176));
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.innerHTML = drawn + (rest ? `<text class="rest" x="${Math.max(0, left - 44)}" y="${height - 12}">+${rest}</text>` : "");
}

function drawTrunk(snap) {
  const sha = snap.latest_main_sha?.slice(0, 7) ?? "";
  const before = $("main-sha").textContent;
  $("main-sha").textContent = sha;
  const commit = $("commit");
  commit.classList.remove("new");
  // Something has landed while the page was open: the one moment that moves by itself.
  if (before && sha && before !== sha) requestAnimationFrame(() => commit.classList.add("new"));
}

const lone = () => {
  const svg = $("lone-svg");
  const { width, height } = svg.getBoundingClientRect();
  if (!width) return;
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  const scale = Math.min(height / 176, width / 262);
  svg.innerHTML = drawHerd([{ id: "", name: "", calf: false }], width - 10 * scale, height, scale).svg;
};

/** The form instead of the herd. */
function askForConnection(open) {
  $("connect-form").hidden = !open;
  $("scene").hidden = open;
  $("connect-close-btn").hidden = !current;
  document.body.classList.toggle("connecting", open);
  if (open) lone();
  else drawScene();
}

new ResizeObserver(() => ($("scene").hidden ? lone() : drawScene())).observe(document.body);

// --- The views ---------------------------------------------------------------------------------------

function render(snap) {
  current = snap;
  document.body.dataset.connection = "live";
  drawTrunk(snap);
  drawScene();

  const count = (id, n) => ($(id).textContent = n ? String(n) : "");
  count("nav-memory", (snap.memories ?? []).filter((m) => m.status === "active").length);
  count("nav-coordination", (snap.tasks ?? []).filter((t) => t.status !== "landed").length + (snap.contracts ?? []).length);
  count("nav-evolution", views.waitingFor(snap));

  $("sessions").innerHTML = views.sessionsView(snap);
  $("landings").innerHTML = views.landingsView(snap);
  $("events").innerHTML = views.eventsView(snap);
  $("memories").innerHTML = views.memoriesView(searchResults ?? snap.memories);
  $("tasks").innerHTML = views.tasksView(snap);
  $("claims").innerHTML = views.claimsView(snap);
  $("contracts").innerHTML = views.contractsView(snap);
  $("proposals").innerHTML = views.proposalsView(snap);
  $("extensions").innerHTML = views.extensionsView(snap);
  $("messages").innerHTML = views.messagesView(snap);
  $("dead-ends").innerHTML = views.deadEndsView(snap);
  shownBodies = new Map((snap.dynamic_extensions ?? []).map((x) => [x.key, x.schema_or_body]));

  const graph = graphOf(snap);
  const drawn = drawGraph(graph);
  nodes = graph.nodes;
  $("live-graph-svg").setAttribute("viewBox", `0 0 ${drawn.width} ${drawn.height}`);
  $("live-graph-svg").innerHTML = drawn.svg;

  const at = new Date(snap.timestamp || Date.now()).toLocaleTimeString(locale());
  $("brain-status").textContent = [brainLine(snap.brain), say(`${at} itibarıyla`, `as of ${at}`)].filter(Boolean).join(", ");
}

const refresh = async () => render(await api("GET", "snapshot"));
// Many agents produce bursts of STATE_CHANGED; refresh the snapshot once per burst (#49).
const refreshSoon = createCoalescedRunner(refresh, { waitMs: 400 });

document.querySelector("[role=tablist]").addEventListener("click", (e) => {
  const chosen = e.target.closest("[data-tab]");
  if (!chosen) return;
  document.body.dataset.view = chosen.dataset.tab;
  for (const tab of document.querySelectorAll("[data-tab]")) {
    tab.setAttribute("aria-selected", String(tab === chosen));
    $(`tab-${tab.dataset.tab}`).hidden = tab !== chosen;
  }
  drawScene();
});

$("herd-svg").addEventListener("click", (e) => {
  const mate = e.target.closest("[data-session]");
  const row = mate && document.querySelector(`[data-row="${CSS.escape(mate.dataset.session)}"]`);
  if (!row) return;
  row.scrollIntoView({ block: "center", behavior: "smooth" });
  row.classList.remove("found");
  requestAnimationFrame(() => row.classList.add("found"));
});

function showNode(e) {
  const box = e.target.closest("[data-node-id]");
  const node = box && nodes.get(box.dataset.nodeId);
  if (!node) return;
  for (const n of document.querySelectorAll(".node.chosen")) n.classList.remove("chosen");
  box.classList.add("chosen");
  $("graph-detail").innerHTML = detailView(node);
}
$("live-graph-svg").addEventListener("click", showNode);
$("live-graph-svg").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  e.preventDefault();
  showNode(e);
});

// --- The connection ----------------------------------------------------------------------------------

function connection(online, label) {
  $("ws-dot").dataset.state = online ? "online" : "offline";
  $("ws-status").textContent = label;
  $("project-name").textContent = creds().projectId;
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  const delay = backoffDelayMs(reconnectAttempt);
  reconnectAttempt += 1;
  connection(false, say(`${Math.round(delay / 1000)} sn sonra yeniden denenecek`, `trying again in ${Math.round(delay / 1000)} s`));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect({ manual: false });
  }, delay);
}

function connect({ manual = true } = {}) {
  const { projectId, token } = creds();
  if (!projectId || !token) return;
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
      // already closed
    }
  }

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  // Never pass token in URL query string (avoids leaking secrets in Cloudflare Logs / Traces).
  const sock = new WebSocket(`${proto}//${location.host}/ws/${encodeURIComponent(projectId)}`);
  connection(false, say("bağlanıyor", "connecting"));
  ws = sock;
  sock.addEventListener("open", () => sock.send(JSON.stringify({ type: "AUTH", token })));
  sock.addEventListener("message", (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return; // not for this page
    }
    if (msg.type === "SNAPSHOT") {
      reconnectAttempt = 0;
      connection(true, say("canlı", "live"));
      render(msg.data);
      if (!$("connect-form").hidden) askForConnection(false);
    } else if (msg.type === "STATE_CHANGED" || msg.type === "EVENT") {
      refreshSoon();
    }
  });
  sock.addEventListener("close", (ev) => {
    if (ws !== sock) return; // replaced by a newer connection
    ws = null;
    if (shouldReconnect(ev.code)) return scheduleReconnect();
    connection(false, say("bağlı değil", "not connected"));
    failed(new Error(say("Bu projenin beyni anahtarı kabul etmedi. Proje kimliğini ve DASHBOARD_TOKEN'ı kontrol edin.", "The brain of this project did not accept the key. Check the project id and the DASHBOARD_TOKEN.")));
    askForConnection(true);
  });
}

// Network came back: reconnect now instead of waiting out the backoff.
window.addEventListener("online", () => {
  if (!ws) connect();
});

$("connect-form").addEventListener("submit", (e) => {
  e.preventDefault();
  searchResults = null;
  connect();
});
$("connect-toggle-btn").addEventListener("click", () => askForConnection($("connect-form").hidden));
$("connect-close-btn").addEventListener("click", () => askForConnection(false));

// --- What a person does here -------------------------------------------------------------------------

$("refresh-btn").addEventListener("click", act(() => {
  searchResults = null;
  return refresh();
}));

$("memory-form").addEventListener("submit", act(async () => {
  await api("POST", "memory", {
    category: $("mem-category").value,
    scope: $("mem-scope").value.trim() || "global",
    content: $("mem-content").value.trim(),
    created_by: "mission-control"
  });
  $("mem-content").value = "";
  searchResults = null;
  await refresh();
  notice(say("Kaydedildi. Ajanlar bunu artık görür.", "Saved. The agents see it from now on."));
}));

$("memories").addEventListener("click", act(async (e) => {
  const button = e.target.closest("[data-toggle-mem]");
  if (!button) return;
  await api("PATCH", `memory/${encodeURIComponent(button.dataset.toggleMem)}`, { status: button.dataset.nextStatus });
  searchResults = null;
  await refresh();
}));

const search = act(async () => {
  const q = $("mem-search-input").value.trim();
  searchResults = q ? ((await api("GET", `memory/search?q=${encodeURIComponent(q)}&limit=10`)).items ?? []) : null;
  if (current) $("memories").innerHTML = views.memoriesView(searchResults ?? current.memories);
});
$("memory-search").addEventListener("submit", search);
// The cross in the search field.
$("mem-search-input").addEventListener("search", (e) => e.target.value || search(e));

$("event-form").addEventListener("submit", act(async () => {
  await api("POST", "events", {
    from_session: "mission-control",
    event_type: $("evt-type").value,
    target_scope: $("evt-scope").value.trim() || "all",
    summary: $("evt-summary").value.trim()
  });
  $("evt-summary").value = "";
  await refresh();
}));

$("proposals").addEventListener("click", act(async (e) => {
  const copy = e.target.closest("[data-handoff-proposal]");
  const proposal = copy && (current?.upgrade_proposals ?? []).find((p) => p.id === copy.dataset.handoffProposal);
  if (proposal) {
    await navigator.clipboard.writeText(proposalPrompt(proposal));
    return notice(say("Metin panoya kopyalandı. Bir ajana yapıştırın; değişiklik yine testten ve onaydan geçer.", "Copied. Paste it to an agent; the change still goes through the tests and your approval."));
  }
  const button = e.target.closest("[data-proposal-status]");
  if (!button) return;
  await api("PATCH", `upgrades/${encodeURIComponent(button.dataset.proposalStatus)}`, { status: button.dataset.next });
  await refresh();
}));

$("extensions").addEventListener("click", act(async (e) => {
  const button = e.target.closest("[data-ext-review]");
  if (!button) return;
  const key = button.dataset.extReview;
  const next = button.dataset.next;
  if (next === "approved" && !confirm(say(`'${key}' uzantısı onaylanınca bütün ajanlara kural olarak gösterilecek. Metni okudunuz mu?`, `Once approved, the extension '${key}' is shown to all agents as a rule. Have you read its text?`))) return;
  try {
    // Requires DASHBOARD_TOKEN; BRAIN_API_KEY is refused so agents cannot approve their own playbooks.
    await api("PATCH", `extensions/${encodeURIComponent(key)}/review`, {
      review_status: next,
      // What this page shows, not what the brain holds now: a text replaced meanwhile is refused.
      body_sha256: await sha256Hex(shownBodies.get(key) ?? "")
    });
  } finally {
    await refresh();
  }
}));

const other = pageLang() === "tr" ? "en" : "tr";
$("lang-btn").textContent = LANGUAGE_NAMES[other];
for (const name of ["title", "aria-label"]) $("lang-btn").setAttribute(name, LANGUAGE_NAMES[other]);
$("lang-btn").lang = other;
$("lang-btn").addEventListener("click", () => {
  keepLang(other);
  location.reload();
});

// Auto-restore saved credentials (never read token from URL query string)
$("project-input").value = new URLSearchParams(location.search).get("project") || localStorage.getItem(LS_PROJECT) || "";
$("token-input").value = localStorage.getItem(LS_TOKEN) || "";
if (creds().projectId && creds().token) connect();
else askForConnection(true);
