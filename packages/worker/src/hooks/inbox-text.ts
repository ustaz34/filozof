import { isSessionAddressLabel, sanitizeAgentText, utf8ByteLength, say } from "@agent-brain/shared";
import { type Inbox, type InboxAck, deadEndFiles, deadEndSeenId } from "../brain/inbox.js";

/** Per-item caps (UTF-8). A cut question or answer names the tool that returns the full text. */
const MESSAGE_BYTES = 2000;
const CONTRACT_SPEC_BYTES = 1536;
const EVENT_BYTES = 1200;
const DEAD_END_FIELD_BYTES = 320;
const MAX_DEAD_ENDS = 3;
/** Session, task and contract ids are chosen by agents: an uncapped one could keep a line from ever fitting. */
const ID_BYTES = 128;

const cut = (s: string | null | undefined, maxBytes: number) => sanitizeAgentText(s, { maxBytes });
const label = (s: string | null | undefined) => cut(s, ID_BYTES);
const messageText = (s: string | null, id: string) =>
  cut(s, MESSAGE_BYTES) + (utf8ByteLength(sanitizeAgentText(s)) > MESSAGE_BYTES ? say(
    ` (kısaltıldı; tamamı: get_message message_id="${id}")`,
    ` (shortened; all of it: get_message message_id="${id}")`
  ) : "");

/**
 * Turns an inbox into the text a hook shows, and the acknowledgement for exactly what made it into
 * the text. Whatever does not fit stays unacknowledged and comes with the next step.
 */
export function renderInbox(inbox: Inbox, maxBytes: number): { text: string; ack: InboxAck | null } {
  const lines: string[] = [];
  const ack: InboxAck = {};
  let used = 0;
  let left = 0;
  const NOTE_RESERVE = 96;
  const put = (line: string, mark: () => void): boolean => {
    const size = utf8ByteLength(line) + 1;
    if (used + size > maxBytes - NOTE_RESERVE) {
      left++;
      return false;
    }
    used += size;
    lines.push(line);
    mark();
    return true;
  };

  for (const q of inbox.questions) {
    // A sender without a task is already labelled `session:<id>`; otherwise add its session id,
    // which is what ask_agent(to_session_id) needs to write back to that one session.
    const from =
      label(q.from_task_id) +
      (q.from_session_id && !isSessionAddressLabel(q.from_task_id) ? say(` (oturum: ${label(q.from_session_id)})`, ` (session: ${label(q.from_session_id)})`) : "");
    const info = q.reply_needed === 0;
    const again = (q.target_offers ?? 0) > 0 ? say(", hâlâ yanıt bekliyor", ", still waiting for an answer") : "";
    put(
      info
        ? say(
          `[BİLGİ (${q.id}) — Gönderen: ${from}] ${messageText(q.question, q.id)} (yanıt beklenmiyor)`,
          `[FYI (${q.id}) — from: ${from}] ${messageText(q.question, q.id)} (no answer expected)`
        )
        : say(
          `[GELEN SORU (${q.id}) — Gönderen: ${from}${again}] ${messageText(q.question, q.id)} (Yanıtlamak için reply_agent aracını çağır)`,
          `[QUESTION FOR YOU (${q.id}) — from: ${from}${again}] ${messageText(q.question, q.id)} (Answer with the reply_agent tool)`
        ),
      () => (ack.questions ??= []).push(q.id)
    );
  }
  for (const a of inbox.answers) {
    put(
      say(
        `[SORU YANITI (${a.id}) — Yanıtlayan: ${label(a.to_task_id)}] Soru: "${cut(a.question, 300)}" -> Yanıt: "${messageText(a.answer, a.id)}"`,
        `[ANSWER TO YOUR QUESTION (${a.id}) — from: ${label(a.to_task_id)}] Question: "${cut(a.question, 300)}" -> Answer: "${messageText(a.answer, a.id)}"`
      ),
      () => (ack.answers ??= []).push(a.id)
    );
  }
  for (const e of inbox.events) {
    // The cursor moves over events in order: stop at the first that does not fit.
    const ok = put(`[${say("OLAY", "EVENT")} ${e.event_type} — ${label(e.from_session)}] ${cut(e.summary, EVENT_BYTES)}`, () => {
      ack.events_until = e.created_at;
    });
    if (!ok) {
      // The cursor is a time: do not step over an unshown event of the same millisecond.
      if (ack.events_until === e.created_at) ack.events_until = e.created_at - 1;
      break;
    }
  }
  for (const d of inbox.dead_ends.slice(0, MAX_DEAD_ENDS)) {
    put(
      say(
        `[BAĞIŞIKLIK UYARISI (${d.id})] Dosya: ${cut(deadEndFiles(d), DEAD_END_FIELD_BYTES)} | Belirti: ${cut(d.symptom, DEAD_END_FIELD_BYTES)} | Denenen: ${cut(d.tried_approach, DEAD_END_FIELD_BYTES)} | Neden başarısız: ${cut(d.why_failed, DEAD_END_FIELD_BYTES)}`,
        `[KNOWN DEAD END (${d.id})] File: ${cut(deadEndFiles(d), DEAD_END_FIELD_BYTES)} | Symptom: ${cut(d.symptom, DEAD_END_FIELD_BYTES)} | Tried: ${cut(d.tried_approach, DEAD_END_FIELD_BYTES)} | Why it failed: ${cut(d.why_failed, DEAD_END_FIELD_BYTES)}`
      ),
      () => (ack.dead_ends ??= []).push(deadEndSeenId(d))
    );
  }
  left += Math.max(0, inbox.dead_ends.length - MAX_DEAD_ENDS);
  for (const c of inbox.contracts) {
    put(
      say(
        `[SÖZLEŞME GÜNCELLENDİ: ${label(c.contract_id)} v${c.previous_seen_version} -> v${c.current_version} (${c.status}, sahip: ${label(c.owner_task_id)})] Güncel spec_json: ${cut(c.spec_json, CONTRACT_SPEC_BYTES)}`,
        `[CONTRACT UPDATED: ${label(c.contract_id)} v${c.previous_seen_version} -> v${c.current_version} (${c.status}, owner: ${label(c.owner_task_id)})] Current spec_json: ${cut(c.spec_json, CONTRACT_SPEC_BYTES)}`
      ),
      () => (ack.contracts ??= []).push([c.contract_id, c.task_id, c.current_version])
    );
  }
  if (lines.length === 0) return { text: "", ack: null };
  if (left > 0) lines.push(say(`(${left} kayıt daha bekliyor; sonraki adımda gösterilecek)`, `(${left} more waiting; they come with the next step)`));
  return { text: lines.join("\n"), ack };
}
