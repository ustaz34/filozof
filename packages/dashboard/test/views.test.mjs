import assert from "node:assert/strict";
import fs from "node:fs";
import { beforeEach, test } from "node:test";
import { drawHerd, standing } from "../src/herd.js";
import { detailView, drawGraph, graphOf } from "../src/map.js";
import { ago, callerIn, nameOf } from "../src/names.js";
import * as views from "../src/views.js";
import { speak } from "../src/words.js";

beforeEach(() => speak("en"));

const A = "5a641a95-143c-5047-b8a2-779867a4e2bc";
const B = "9c1e07b2-77aa-4c0e-9f34-0a5a2cd0e911";
const session = (session_id, more = {}) => ({ session_id, status: "active", environment: "local", last_heartbeat: 1, ...more });
const snapshot = (more = {}) => ({
  sessions: [session(`${B}~agent-7`), session(A, { branch: "main", task_id: "checkout" }), session(B, { branch: "feature/cart-merge" })],
  landing_queue: [],
  ...more
});
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

test("a session has one name on the whole page", () => {
  const who = callerIn(snapshot());
  assert.equal(who(B), "cart-merge");
  assert.equal(who(`${B}~agent-7`), "cart-merge subagent");
  assert.equal(who(A), "checkout", "everybody is on main: the task says more");
  assert.equal(who(`session:${B}`), "cart-merge");
  assert.equal(who("web"), "web", "a lane");
  assert.equal(who("all"), "everyone");
  assert.equal(who("77b0f9de-1a2b-4c3d-8e4f-5061728394a5"), "77b0f9de", "one that is not in the snapshot any more");

  const snap = snapshot({
    events: [{ event_type: "INFO", from_session: B, target_scope: "all", summary: "x" }],
    claims: [{ file_path: "a.ts", symbol_name: "f", session_id: B, intent: "y", severity: "advisory" }],
    tasks: [{ task_id: "t", status: "paused", owner_session_id: B }],
    landing_queue: [{ queue_id: "q", session_id: B, status: "landed", lane_id: "web", created_at: 1 }],
    agent_messages: [{ from_task_id: `session:${B}`, to_task_id: "t", question: "?", status: "open" }]
  });
  for (const view of ["sessionsView", "eventsView", "claimsView", "tasksView", "landingsView", "messagesView"]) {
    const shown = text(views[view](snap));
    assert.match(shown, /cart-merge/, view);
    if (view !== "sessionsView") assert.doesNotMatch(shown, /9c1e07b2/, view);
  }
});

test("the table of sessions is in the order of the herd, and who has left comes last", () => {
  const snap = snapshot({ landing_queue: [{ session_id: B, status: "token_granted", created_at: 5 }] });
  snap.sessions.unshift(session("old", { status: "closed", last_heartbeat: 9 }));
  const rows = [...views.sessionsView(snap).matchAll(/data-row="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(rows, [B, `${B}~agent-7`, A, "old"]);
  const herd = views.herdOf(snap);
  assert.deepEqual(herd.members.map((m) => [m.id, m.calf]), [[B, false], [`${B}~agent-7`, true], [A, false]]);
  assert.equal(herd.landing, true);
});

test("the queue follows in its order, before those who do not land", () => {
  const snap = {
    sessions: [session("late", { last_heartbeat: 900 }), session("third"), session("second"), session("first")],
    landing_queue: [
      { session_id: "third", status: "waiting", created_at: 30 },
      { session_id: "first", status: "token_granted", created_at: 40 },
      { session_id: "second", status: "waiting_dependency", created_at: 20 }
    ]
  };
  assert.deepEqual(views.herdOf(snap).members.map((m) => m.id), ["first", "second", "third", "late"]);
  assert.deepEqual(views.headline(views.herdOf(snap)), ["4 agents are working.", "One is landing on the trunk, 2 wait behind it."]);
});

test("an event does not say its kind twice", () => {
  const shown = (event_type, summary) => text(views.eventsView({ events: [{ event_type, from_session: "a", target_scope: "all", summary }] }));
  assert.match(shown("AGENT_QUESTION", "[QUESTION -> checkout] (invoice): Does it?"), /everyone Does it\?$/);
  assert.match(shown("DEAD_END_REPORTED", "[BAĞIŞIKLIK] Elenen yol bildirildi"), /everyone Elenen yol bildirildi$/);
  assert.match(shown("INFO", "[WAKE_FAILED] no answer"), /\[WAKE_FAILED\] no answer$/, "a note has no other name for what it is");
  assert.match(shown("LANDED", "[web] shipped"), /\[web\] shipped$/, "a person's own brackets stay");
});

test("nothing an agent wrote becomes part of the page", () => {
  const evil = `"><img src=x onerror=alert(1)>`;
  const all = (keys) => Object.fromEntries(keys.map((k) => [k, evil]));
  const snap = {
    sessions: [{ ...all(["session_id", "branch", "task_id", "machine_label", "environment"]), status: "active" }, { session_id: `${evil}~${evil}`, status: evil }],
    landing_queue: [{ ...all(["queue_id", "session_id", "lane_id", "base_sha", "landed_sha", "status"]), created_at: 1 }],
    events: [{ ...all(["event_type", "from_session", "target_scope", "summary"]), created_at: 1 }],
    memories: [{ ...all(["id", "category", "scope", "content", "status"]), score: 0.5 }],
    tasks: [{ ...all(["task_id", "title", "status", "owner_session_id", "wip_branch"]), depends_on_json: JSON.stringify([evil]), handoff_snapshot_json: JSON.stringify({ current_cursor: { phase: evil, next_immediate_action: evil }, dead_ends_do_not_repeat: [evil] }) }],
    claims: [all(["file_path", "symbol_name", "session_id", "intent", "severity"])],
    contracts: [{ ...all(["contract_id", "version", "status", "owner_task_id", "spec_json", "skeleton_sha"]), skeleton_landed: 1, subscribers: [evil] }],
    upgrade_proposals: [all(["id", "title", "status", "friction_evidence", "proposed_change", "acceptance_criteria"])],
    dynamic_extensions: [all(["key", "kind", "schema_or_body", "review_status", "created_by_task"])],
    agent_messages: [{ ...all(["from_task_id", "to_task_id", "question", "answer"]), status: "open" }],
    dead_ends: [{ ...all(["symptom", "tried_approach", "why_failed", "status"]), scope_paths_json: JSON.stringify([evil]) }],
    code_nodes: [all(["node_id", "path_or_name", "node_type"])]
  };
  const drawn = Object.entries(views).filter(([name]) => name.endsWith("View")).map(([name, view]) => [name, view(name === "memoriesView" ? snap.memories : snap)]);
  assert.equal(drawn.length, 11);
  drawn.push(["herd", drawHerd(views.herdOf(snap).members, 900, 170).svg], ["map", drawGraph(graphOf(snap)).svg]);
  for (const node of graphOf(snap).nodes.values()) drawn.push([`detail of ${node.kind}`, detailView({ ...node, meta: { ...node.meta, [evil]: evil } })]);
  for (const [name, html] of drawn) {
    assert.doesNotMatch(html, /<img/, name);
    // An attribute that was closed from inside leaves its rest as attributes of its own.
    assert.doesNotMatch(html.replace(/"[^"]*"/g, '""'), /<[^>]*onerror/, name);
  }
});

test("the map names the sessions like the herd, and lists what it knows about a box", () => {
  const { nodes, edges } = graphOf(snapshot({ claims: [{ file_path: "a.ts", symbol_name: "f", session_id: B, severity: "breaking_contract", task_id: null, scope_json: '["x"]', created_at: 1_800_000_000_000 }] }));
  assert.deepEqual([...nodes.values()].map((x) => x.label), ["checkout", "cart-merge", "cart-merge subagent", "a.ts#f"]);
  assert.deepEqual(edges, [{ from: `sess:${B}`, to: "file:a.ts", danger: true }]);
  const detail = text(detailView(nodes.get("file:a.ts")));
  assert.match(detail, /^a\.ts#f Locked file file_path a\.ts/);
  assert.match(detail, /scope_json &quot;x&quot; created_at .*2027/);
  assert.doesNotMatch(detail, /task_id/, "an empty field");
  const beat = text(detailView({ label: "s", kind: "session", meta: { last_heartbeat: 1_798_124_178_529, revision: 7 } }));
  assert.match(beat, /last_heartbeat .*2026/, "a time is a time, whatever its field is called");
  assert.match(beat, /revision 7$/);
});

test("a brain with nothing in it says what to do, in both languages", () => {
  for (const lang of ["en", "tr"]) {
    speak(lang);
    for (const [name, view] of Object.entries(views)) if (name.endsWith("View")) assert.match(view(name === "memoriesView" ? [] : {}), /^<p class="empty">.{8,}<\/p>$/, `${name} ${lang}`);
    assert.deepEqual(views.herdOf({}).members, []);
    assert.equal(views.waitingFor({}), 0);
    assert.equal(views.headline(views.herdOf({})).length, 2);
  }
  assert.equal(views.headline(views.herdOf({}))[0], "Şu an çalışan ajan yok.");
});

test("what is decided is not offered again, and says what it means", () => {
  const extension = (review_status) => views.extensionsView({ dynamic_extensions: [{ key: "k", kind: "playbook", schema_or_body: "b", review_status }] });
  const proposal = (status) => views.proposalsView({ upgrade_proposals: [{ id: "p", title: "t", status }] });
  const offers = (html) => [...html.matchAll(/data-next="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(offers(extension("pending")), ["approved", "rejected"]);
  assert.deepEqual(offers(extension("approved")), ["rejected"]);
  assert.deepEqual(offers(extension("rejected")), ["approved"]);
  assert.match(text(extension("pending")), /do not see it until you approve it/);
  assert.match(text(extension("approved")), /All agents see it/);
  assert.match(text(extension("rejected")), /Other agents do not see it\./);
  assert.deepEqual(offers(proposal("proposed")), ["assigned", "rejected"]);
  assert.deepEqual(offers(proposal("assigned")), ["rejected"]);
  assert.deepEqual(offers(proposal("rejected")), ["assigned"]);
  assert.deepEqual(offers(proposal("merged")), []);
});

test("a value of a newer brain is shown as it is", () => {
  assert.equal(nameOf("landing", "parked_by_owner"), "parked by owner");
  assert.equal(nameOf("landing", undefined), "");
});

test("time is said the way the language says it", () => {
  const now = 1_800_000_000_000;
  assert.equal(ago(now - 20_000, now), "just now");
  assert.match(ago(now - 3 * 60_000, now), /^3 min\.? ago$/);
  assert.equal(ago(0, now), "");
  speak("tr");
  assert.match(ago(now - 2 * 86_400_000, now), /^2 gün önce$/);
});

test("the herd fits the room it has, and says how many it left out", () => {
  const many = (n, calf = () => false) => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, name: `name-${i}`, calf: calf(i) }));
  for (const width of [220, 360, 700, 1200]) {
    for (const n of [0, 1, 2, 5, 12, 40]) {
      const { placed, rest } = standing(many(n, (i) => i % 3 === 1), width);
      assert.equal(placed.length + rest, n, `${n} in ${width}`);
      assert.ok(n === 0 || placed.length > 0);
      const last = placed.at(-1);
      if (last && placed.length > 1) assert.ok(last.x - 98 * last.s > (rest ? 40 : -1), `${n} in ${width}: the last tail is on the page, and so is the number behind it`);
      for (let i = 1; i < placed.length; i++) assert.ok(placed[i].x < placed[i - 1].x, "one behind the other");
    }
  }
});

test("a name that is too long for its elephant keeps its beginning and its end", () => {
  const { svg } = drawHerd(Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, name: `checkout-rewrite-part-1${i}`, calf: false })), 700, 176);
  const labels = [...svg.matchAll(/<text[^>]*>([^<]+)</g)].map((m) => m[1]);
  assert.equal(new Set(labels).size, 6, labels.join(" "));
  for (const l of labels) assert.match(l, /^check.*…t-1\d$/);
});

test("every text of the page has its Turkish, and no Turkish is left without its text", () => {
  const page = fs.readFileSync(new URL("../src/index.html", import.meta.url), "utf8").replace(/<script[\s\S]*?<\/script>/g, "");
  const words = fs.readFileSync(new URL("../src/words.js", import.meta.url), "utf8");
  const known = new Set([...words.slice(words.indexOf("const TURKISH"), words.indexOf("\n};")).matchAll(/^ {2}"((?:[^"\\]|\\.)*)": "/gm)].map((m) => JSON.parse(`"${m[1]}"`)));
  const body = page.slice(page.indexOf("<title>"));
  const said = new Set([
    ...[...body.matchAll(/>([^<]+)</g)].map((m) => m[1].trim()),
    ...[...body.matchAll(/ (?:title|placeholder|aria-label)="([^"]+)"/g)].map((m) => m[1])
  ]);
  const same = new Set(["", "Trunkmates", "v{{version}}", "TR", "Türkçe"]);
  assert.deepEqual([...said].filter((s) => !same.has(s) && !known.has(s)), [], "without Turkish");
  assert.deepEqual([...known].filter((k) => !said.has(k)), [], "not on the page");
});
