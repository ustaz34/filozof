// The snapshot of the brain as html. Everything in it was written by agents: no value goes in without esc().
import { ago, callerIn, esc, isSubagent, nameOf, sessionName, shortId } from "./names.js";
import { visible } from "./review.js";
import { say } from "./words.js";

const NOW = ["token_granted", "breaking_contract", "in_progress"];
const BAD = ["reverify_required", "aborted", "rejected", "BLOCKED", "INTERFACE_CHANGED"];
/** `now`: happening at this moment. `bad`: somebody has to look. */
const tone = (value) => (NOW.includes(value) ? " chip-now" : BAD.includes(value) ? " chip-bad" : "");
const chip = (type, value, extra = tone(value)) => `<span class="chip${extra}">${esc(nameOf(type, value))}</span>`;
const code = (s) => `<code>${esc(s)}</code>`;
const nothing = (text) => `<p class="empty">${esc(text).replace(/`([^`]+)`/g, "<code>$1</code>")}</p>`;
const list = (json) => {
  try {
    const v = JSON.parse(json || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/** Who works now: the one that lands first, then those behind it in the queue, then by who moved last; calves behind their session. */
export function herdOf(snap) {
  const working = (snap.sessions ?? []).filter((s) => s.status === "active");
  const queue = (snap.landing_queue ?? []).filter((q) => ["token_granted", "waiting", "waiting_dependency"].includes(q.status));
  const landing = queue.find((q) => q.status === "token_granted");
  const place = (s) => {
    if (landing?.session_id === s.session_id) return -Infinity;
    const q = queue.find((x) => x.session_id === s.session_id);
    return q ? q.created_at : Number.MAX_SAFE_INTEGER - (s.last_heartbeat ?? 0);
  };
  const calves = working.filter(isSubagent);
  const grown = working.filter((s) => !isSubagent(s)).sort((a, b) => place(a) - place(b));
  const mother = (c) => String(c.session_id).split("~")[0];
  const members = [...grown.flatMap((s) => [s, ...calves.filter((c) => mother(c) === s.session_id)]), ...calves.filter((c) => !grown.some((s) => s.session_id === mother(c)))];
  return {
    members: members.map((s) => ({ id: s.session_id, name: sessionName(s), calf: isSubagent(s) })),
    agents: working.length,
    landing: Boolean(landing && working.some((s) => s.session_id === landing.session_id)),
    waiting: queue.filter((q) => q !== landing).length
  };
}

/** The two sentences on top of the page. */
export function headline({ agents, landing, waiting }) {
  if (!agents) {
    return [say("Şu an çalışan ajan yok.", "No agent is working right now."), say("Bağlı bir depoda Claude Code'u açın; oturum burada görünür.", "Open Claude Code in a connected repository; the session shows up here.")];
  }
  const who = say(`${agents} ajan çalışıyor.`, agents === 1 ? "1 agent is working." : `${agents} agents are working.`);
  if (landing) return [who, waiting ? say(`Biri ana dala iniyor, ${waiting} iniş sırada.`, `One is landing on the trunk, ${waiting} ${waiting === 1 ? "waits" : "wait"} behind it.`) : say("Biri ana dala iniyor.", "One is landing on the trunk.")];
  return [who, waiting ? say(`Sırada ${waiting} iniş var.`, `${waiting} ${waiting === 1 ? "landing is" : "landings are"} waiting.`) : say("Şu an ana dala inen yok.", "Nobody is landing right now.")];
}

/** All sessions: the herd from front to back, then those that are not at work. */
export function inOrder(snap) {
  const place = new Map(herdOf(snap).members.map((m, i) => [m.id, i]));
  return [...(snap.sessions ?? [])].sort((a, b) => (place.get(a.session_id) ?? place.size) - (place.get(b.session_id) ?? place.size));
}

export function sessionsView(snap) {
  const who = callerIn(snap);
  const sessions = inOrder(snap);
  if (!sessions.length) return nothing(say("Henüz oturum yok.", "No sessions yet."));
  return `<table><thead><tr><th>${say("Oturum", "Session")}</th><th>${say("Dal", "Branch")}</th><th>${say("Görev", "Task")}</th><th>${say("Son hareket", "Last seen")}</th></tr></thead><tbody>${sessions
    .map(
      (s) => `<tr data-row="${esc(s.session_id)}" class="${s.status === "active" ? "" : "past"}">
        <td><strong>${esc(who(s.session_id))}</strong><small title="${esc(s.session_id)}">${esc([isSubagent(s) ? "" : shortId(s.session_id), s.machine_label || nameOf("environment", s.environment)].filter(Boolean).join(", "))}</small></td>
        <td>${s.branch ? code(s.branch) : ""}</td>
        <td>${esc(s.task_id || "")}</td>
        <td>${esc(s.status === "active" ? ago(s.last_heartbeat) : nameOf("session", s.status))}</td>
      </tr>`
    )
    .join("")}</tbody></table>`;
}

/** The queue as the branch it leads to: what waits stands above, what has landed is below. */
export function landingsView(snap) {
  const queue = snap.landing_queue ?? [];
  if (!queue.length) return nothing(say("Henüz iniş yok. Bir ajan `trunkmates land` çalıştırınca sırası burada görünür.", "No landings yet. When an agent runs `trunkmates land`, its turn shows up here."));
  const rank = (q) => (["waiting", "waiting_dependency"].includes(q.status) ? 0 : q.status === "token_granted" ? 1 : 2);
  const who = callerIn(snap);
  return `<ol class="track">${[...queue]
    .sort((a, b) => rank(a) - rank(b) || b.created_at - a.created_at)
    .map(
      (q) => `<li class="stop stop-${esc(q.status)}">
        <div class="line"><strong>${esc(who(q.session_id))}</strong>${chip("landing", q.status)}<time>${esc(ago(q.created_at))}</time></div>
        <small>${esc(q.lane_id)} ${code((q.base_sha || "").slice(0, 7))}${q.landed_sha ? ` → ${code(q.landed_sha.slice(0, 7))}` : ""}</small>
      </li>`
    )
    .join("")}</ol>`;
}

/** What an event is for an agent stands in brackets in front of its text; here the chip says it. */
const LABELLED = ["AGENT_QUESTION", "AGENT_REPLY", "CONTRACT_UPDATED", "DEAD_END_REPORTED", "OVERRIDE_USED", "SKELETON_LANDED", "UPGRADE_PROPOSED"];
const said = (e) => (LABELLED.includes(e.event_type) ? String(e.summary).replace(/^\[[^\]]*\]\s*(\([^)]*\):\s*)?/, "") : e.summary);

export function eventsView(snap) {
  const who = callerIn(snap);
  const events = snap.events ?? [];
  if (!events.length) return nothing(say("Henüz olay yok.", "No events yet."));
  return events
    .map(
      (e) => `<article class="item">
        <div class="line">${chip("event", e.event_type)}<small>${esc(who(e.from_session))} → ${esc(who(e.target_scope))}</small><time>${esc(ago(e.created_at))}</time></div>
        <p>${esc(said(e))}</p>
      </article>`
    )
    .join("");
}

export function memoriesView(items) {
  if (!items?.length) return nothing(say("Kayıt bulunamadı.", "No memories found."));
  return items
    .map((m) => {
      const past = m.status !== "active";
      return `<article class="item${past ? " past" : ""}">
        <p>${esc(m.content)}</p>
        <div class="line">${chip("category", m.category, "")}<small>${esc(nameOf("where", m.scope))}</small>${m.staleness_status === "stale_review_needed" ? `<span class="chip chip-bad">${say("eskimiş olabilir", "may be out of date")}</span>` : ""}${m.score ? `<small>${say("benzerlik", "match")} ${Math.round(Number(m.score) * 100)}%</small>` : ""}
          <button type="button" class="quiet" data-toggle-mem="${esc(m.id)}" data-next-status="${past ? "active" : "superseded"}">${past ? say("Yeniden geçerli yap", "Make active again") : say("Geçersiz kıl", "Retire")}</button></div>
      </article>`;
    })
    .join("");
}

export function tasksView(snap) {
  const who = callerIn(snap);
  const tasks = snap.tasks ?? [];
  if (!tasks.length) return nothing(say("Kayıtlı görev yok.", "No saved tasks."));
  return tasks
    .map((t) => {
      let handoff = null;
      try {
        handoff = JSON.parse(t.handoff_snapshot_json || "null");
      } catch {
        // an older or broken snapshot: the task is shown without it
      }
      const next = handoff?.current_cursor;
      const out = handoff?.dead_ends_do_not_repeat?.length ?? 0;
      const facts = [
        t.owner_session_id && `${say("sahibi", "owner")} ${who(t.owner_session_id)}`,
        t.wip_branch,
        out && say(`${out} yol elendi`, `${out} ${out === 1 ? "approach" : "approaches"} ruled out`),
        ...list(t.depends_on_json).map((d) => `${say("bekliyor:", "waits for")} ${d}`)
      ].filter(Boolean);
      return `<article class="item${t.status === "landed" ? " past" : ""}">
        <div class="line"><strong>${esc(t.title || t.task_id)}</strong>${chip("task", t.status)}</div>
        ${next?.next_immediate_action ? `<p>${esc(nameOf("phase", next.phase))}: ${esc(next.next_immediate_action)}</p>` : ""}
        <small>${[t.title && t.title !== t.task_id ? t.task_id : "", ...facts].filter(Boolean).map(esc).join(", ")}</small>
      </article>`;
    })
    .join("");
}

export function claimsView(snap) {
  const who = callerIn(snap);
  const claims = snap.claims ?? [];
  if (!claims.length) return nothing(say("Şu an tutulan sembol yok.", "Nobody holds a symbol right now."));
  return claims
    .map(
      (c) => `<article class="item">
        <div class="line">${code(c.symbol_name)}${chip("severity", c.severity, c.severity === "breaking_contract" ? " chip-bad" : "")}</div>
        <small>${esc(c.file_path)}, ${esc(who(c.session_id))}</small>
        <p>${esc(c.intent)}</p>
      </article>`
    )
    .join("");
}

export function contractsView(snap) {
  const contracts = snap.contracts ?? [];
  if (!contracts.length) return nothing(say("Yayınlanmış sözleşme yok.", "No published contracts."));
  const start = (s) => (s && s.length > 90 ? `${s.slice(0, 90)}…` : (s ?? ""));
  return `<table><thead><tr><th>${say("Sözleşme", "Contract")}</th><th>${say("Durum", "Status")}</th><th>${say("Sahibi", "Owner")}</th><th>${say("Aboneler", "Subscribers")}</th><th>${say("Baş kısmı", "Begins with")}</th></tr></thead><tbody>${contracts
    .map(
      (c) => `<tr>
        <td><strong>${esc(c.contract_id)}</strong><small>v${esc(c.version)}</small></td>
        <td>${chip("contract", c.status, "")}${c.skeleton_landed ? `<small>${say("iskelet", "skeleton")} ${code((c.skeleton_sha || "").slice(0, 7))}</small>` : ""}</td>
        <td>${esc(c.owner_task_id)}</td>
        <td>${esc((c.subscribers ?? []).join(", "))}</td>
        <td>${code(start(c.spec_json))}</td>
      </tr>`
    )
    .join("")}</tbody></table>`;
}

export function proposalsView(snap) {
  const proposals = snap.upgrade_proposals ?? [];
  if (!proposals.length) return nothing(say("İyileştirme önerisi yok.", "No upgrade proposals."));
  return proposals
    .map(
      (p) => `<article class="item">
        <div class="line"><strong>${esc(p.title)}</strong>${chip("proposal", p.status)}</div>
        <dl><dt>${say("Kanıt", "Evidence")}</dt><dd>${esc(p.friction_evidence)}</dd><dt>${say("Öneri", "Proposal")}</dt><dd>${esc(p.proposed_change)}</dd><dt>${say("Bitti sayılma ölçütü", "Done when")}</dt><dd>${esc(p.acceptance_criteria)}</dd></dl>
        <div class="line">
          <button type="button" class="btn" data-handoff-proposal="${esc(p.id)}">${say("Ajana verilecek metni kopyala", "Copy the task for an agent")}</button>
          ${p.status === "assigned" || p.status === "merged" ? "" : `<button type="button" class="quiet" data-proposal-status="${esc(p.id)}" data-next="assigned">${say("Atandı işaretle", "Mark as assigned")}</button>`}
          ${p.status === "rejected" || p.status === "merged" ? "" : `<button type="button" class="quiet" data-proposal-status="${esc(p.id)}" data-next="rejected">${say("Reddet", "Reject")}</button>`}
        </div>
      </article>`
    )
    .join("");
}

/** Who reads an extension, by what a person decided about it. */
const readers = (review) => {
  if (review === "approved") return say("Bütün ajanlar görür.", "All agents see it.");
  if (review === "rejected") return say("Öteki ajanlar görmez.", "Other agents do not see it.");
  return say("Siz onaylayana kadar öteki ajanlar görmez.", "Other agents do not see it until you approve it.");
};

export function extensionsView(snap) {
  const extensions = snap.dynamic_extensions ?? [];
  if (!extensions.length) return nothing(say("Uzantı yok.", "No extensions."));
  return extensions
    .map((x) => {
      const review = x.review_status || "pending";
      const needsReview = x.kind !== "kv_state";
      return `<article class="item">
        <div class="line"><strong>${esc(x.key)}</strong><small>${esc(nameOf("extension", x.kind))}</small>${needsReview ? chip("review", review, review === "pending" ? " chip-now" : tone(review)) : ""}</div>
        <pre class="ext-body">${esc(visible(x.schema_or_body))}</pre>
        ${
          needsReview
            ? `<small>${say("Yazan ajan", "Written by the agent")}: ${esc(x.created_by_task || "?")}. ${readers(review)}</small>
        <div class="line">
          ${review === "approved" ? "" : `<button type="button" class="btn" data-ext-review="${esc(x.key)}" data-next="approved">${say("Onayla", "Approve")}</button>`}
          ${review === "rejected" ? "" : `<button type="button" class="quiet" data-ext-review="${esc(x.key)}" data-next="rejected">${say("Reddet", "Reject")}</button>`}
        </div>`
            : ""
        }
      </article>`;
    })
    .join("");
}

export function messagesView(snap) {
  const messages = snap.agent_messages ?? [];
  if (!messages.length) return nothing(say("Ajanlar henüz birbirine soru sormadı.", "The agents have not asked each other anything yet."));
  const who = callerIn(snap);
  return messages
    .map(
      (m) => `<article class="item">
        <div class="line"><small>${esc(who(m.from_task_id))} → ${esc(who(m.to_task_id))}</small>${chip("message", m.status, m.status === "open" ? " chip-now" : "")}</div>
        <p>${esc(m.question)}</p>
        ${m.answer ? `<p class="reply">${esc(m.answer)}</p>` : ""}
      </article>`
    )
    .join("");
}

export function deadEndsView(snap) {
  const deadEnds = snap.dead_ends ?? [];
  if (!deadEnds.length) return nothing(say("Kayıtlı çıkmaz yol yok.", "No dead ends on record."));
  return deadEnds
    .map(
      (d) => `<article class="item${d.status === "active" ? "" : " past"}">
        <div class="line"><strong>${esc(d.symptom)}</strong>${d.status === "active" ? "" : chip("deadEnd", d.status)}</div>
        <dl><dt>${say("Denenen", "Tried")}</dt><dd>${esc(d.tried_approach)}</dd><dt>${say("Neden olmadı", "Why it failed")}</dt><dd>${esc(d.why_failed)}</dd></dl>
        <small>${esc(list(d.scope_paths_json).join(", "))}</small>
      </article>`
    )
    .join("");
}

/** What waits for a person or an agent on the last tab. */
export const waitingFor = (snap) =>
  (snap.upgrade_proposals ?? []).filter((p) => p.status === "proposed").length +
  (snap.agent_messages ?? []).filter((m) => m.status === "open").length +
  (snap.dynamic_extensions ?? []).filter((x) => x.kind !== "kv_state" && (x.review_status || "pending") === "pending").length;
