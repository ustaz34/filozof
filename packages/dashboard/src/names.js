// What the brain stores as `reverify_required` or a 36-character id, said the way a person reads it.
import { locale, say } from "./words.js";

/** For text and for a quoted attribute. */
export const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const NAMES = () => ({
  session: { active: say("çalışıyor", "working"), idle: say("boşta", "idle"), handed_off: say("devretti", "handed off"), closed: say("kapandı", "closed") },
  environment: { local: say("bilgisayar", "computer"), cloud: say("bulut", "cloud") },
  landing: {
    waiting: say("sırada", "waiting"),
    waiting_dependency: say("bağımlılık bekliyor", "waiting for a dependency"),
    token_granted: say("iniyor", "landing"),
    landed: say("indi", "landed"),
    reverify_required: say("yeniden sınanmalı", "must be tested again"),
    aborted: say("vazgeçildi", "given up")
  },
  severity: { advisory: say("bilgi", "notice"), breaking_contract: say("kilitli", "locked") },
  task: {
    queued: say("başlanmadı", "not started"),
    in_progress: say("sürüyor", "in progress"),
    paused: say("ara verildi", "paused"),
    ready_to_land: say("inmeye hazır", "ready to land"),
    landed: say("indi", "landed")
  },
  phase: {
    exploration: say("Keşif", "Exploring"),
    planning: say("Plan", "Planning"),
    implementation: say("Kodlama", "Implementing"),
    testing: say("Sınama", "Testing"),
    landing: say("İniş", "Landing")
  },
  contract: { proposed: say("önerildi", "proposed"), locked: say("kilitli", "locked"), landed: say("indi", "landed") },
  category: { architecture: say("mimari", "architecture"), contract: say("sözleşme", "contract"), pitfall: say("tuzak", "pitfall"), convention: say("kural", "convention") },
  event: {
    INTERFACE_CHANGED: say("Arayüz değişti", "Interface changed"),
    CONTRACT_UPDATED: say("Sözleşme güncellendi", "Contract updated"),
    DEPENDENCY_READY: say("Bağımlılık hazır", "Dependency ready"),
    AGENT_QUESTION: say("Soru", "Question"),
    AGENT_REPLY: say("Yanıt", "Answer"),
    WAKE_TASK: say("Görev uyandırıldı", "Task woken"),
    DEAD_END_REPORTED: say("Çıkmaz yol bildirildi", "Dead end reported"),
    SKELETON_LANDED: say("İskelet indi", "Skeleton landed"),
    OVERRIDE_USED: say("Kilit aşıldı", "Lock overridden"),
    UPGRADE_PROPOSED: say("İyileştirme önerildi", "Upgrade proposed"),
    BLOCKED: say("Takıldı", "Blocked"),
    LANDED: say("İndi", "Landed"),
    HANDOFF: say("Devir", "Handoff"),
    INFO: say("Not", "Note")
  },
  who: { all: say("herkes", "everyone"), "mission-control": say("bu pano", "this dashboard"), system: say("beyin", "the brain"), mcp: say("bir ajan", "an agent"), agent: say("bir ajan", "an agent") },
  where: { global: say("her yerde", "everywhere") },
  deadEnd: { active: say("geçerli", "active"), resolved: say("çözüldü", "resolved") },
  message: { open: say("yanıt bekliyor", "waiting for an answer"), answered: say("yanıtlandı", "answered") },
  proposal: { proposed: say("önerildi", "proposed"), assigned: say("atandı", "assigned"), merged: say("birleşti", "merged"), rejected: say("reddedildi", "rejected") },
  review: { pending: say("onay bekliyor", "waiting for approval"), approved: say("onaylı", "approved"), rejected: say("reddedildi", "rejected") },
  extension: { protocol: say("protokol", "protocol"), playbook: say("yordam", "playbook"), kv_state: say("kayıtlı değer", "stored value") },
  node: {
    session: say("Oturum", "Session"),
    task: say("Görev", "Task"),
    contract: say("Sözleşme", "Contract"),
    file: say("Dosya", "File"),
    danger: say("Kilitli dosya", "Locked file"),
    table: say("Tablo", "Table"),
    endpoint: say("Uç nokta", "Endpoint"),
    event: say("Olay", "Event"),
    flow: say("Akış", "Flow")
  }
});

/** A value this page does not know (a newer brain) is shown as it is. Never escaped here. */
export const nameOf = (type, value) => NAMES()[type]?.[value] ?? String(value ?? "").replaceAll("_", " ");

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;

/** `parent~agent-x` is a subagent of the session `parent`. */
export function shortId(id) {
  const [session, agent] = String(id ?? "").split("~");
  const name = UUID.test(session) ? session.slice(0, 8) : session;
  return agent ? `${name} ${say("alt ajanı", "subagent")}` : name;
}

export const isSubagent = (s) => String(s.session_id).includes("~");

/** What a person calls a session: its branch, unless that is where everybody is; then its task, its machine. */
export function sessionName(s) {
  if (!s) return "";
  if (isSubagent(s)) return say("alt ajan", "subagent");
  if (s.branch && !["main", "master", "trunk", "HEAD"].includes(s.branch)) return s.branch.split("/").at(-1);
  return s.task_id || s.machine_label || shortId(s.session_id);
}

/** Says who an id is, the same everywhere on the page: a session by its name, a lane or a task as it is. */
export function callerIn(snap) {
  const sessions = new Map((snap.sessions ?? []).map((s) => [s.session_id, s]));
  return (id) => {
    const key = String(id ?? "").replace(/^session:/, "");
    const [mother, agent] = key.split("~");
    const name = sessions.has(mother) ? sessionName(sessions.get(mother)) : (NAMES().who[key] ?? shortId(mother));
    return agent ? `${name} ${say("alt ajanı", "subagent")}` : name;
  };
}

const STEPS = [["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000]];

/** "3 min ago"; within the last minute, "just now". */
export function ago(at, now = Date.now()) {
  if (!at) return "";
  const step = STEPS.find(([, ms]) => now - at >= ms);
  if (!step) return say("az önce", "just now");
  return new Intl.RelativeTimeFormat(locale(), { style: "short", numeric: "always" }).format(-Math.floor((now - at) / step[1]), step[0]);
}
