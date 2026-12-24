import { foldForSearch, redactSecrets, tokenizeForSearch } from "@agent-brain/shared";
import { familyOf } from "./inbox.js";
import { DAY_MS } from "./retention.js";

/**
 * Sessions that work side by side run into the same decision and each ask the person at the keyboard,
 * who then answers the same thing twice, or differently. Every question asked is kept here with its
 * answer. Before a session asks one that another session has asked, it is stopped once and given that
 * answer; asking again goes through.
 */

export const ANSWER_DAYS = 60;
/** Not answered after this long: nobody is looking at it any more. */
const OPEN_MS = 30 * 60_000;
/** Share of the words of the smaller question (with its options) that the other one must have. */
const ALIKE = 0.6;
const MIN_WORDS = 6;
const MAX_TEXT = 1000;

export interface Question {
  question: string;
  options: string[];
}
export interface AskedBefore {
  /** The question that was about to be asked. */
  now: string;
  question: string;
  /** null: another session is asking it at this moment. */
  answer: string | null;
  session_id: string;
  at: number;
}
type Row = { id: string; session_id: string; question: string; options: string; answer: string | null; at: number };

const text = (raw: unknown): string => (typeof raw === "string" ? redactSecrets(raw.replace(/\s+/g, " ").trim()).slice(0, MAX_TEXT) : "");

/** What a hook sent as questions; anything malformed is dropped. */
export function readQuestions(raw: unknown): Question[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 8)
    .map((q: { question?: unknown; options?: unknown } | null) => ({
      question: text(q?.question),
      options: Array.isArray(q?.options) ? q.options.slice(0, 8).map(text).filter(Boolean) : []
    }))
    .filter((q) => q.question);
}

/** Endings differ from one wording to the next, most of all in Turkish: the beginnings are compared. */
const words = (s: string): Set<string> => new Set(tokenizeForSearch(s).filter((w) => w.length > 3).map((w) => w.slice(0, 6)));
function alike(a: Set<string>, b: Set<string>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < MIN_WORDS) return 0;
  let shared = 0;
  for (const w of small) if (large.has(w)) shared++;
  return shared / small.size;
}
const wordsOf = (q: { question: string; options: string | string[] }): Set<string> => words(`${q.question} ${Array.isArray(q.options) ? q.options.join(" ") : q.options}`);

/** The closest question of another session: the latest of those that are about as close. */
function closest(rows: Row[], me: string, q: Question): Row | undefined {
  const mine = wordsOf(q);
  return rows
    .filter((r) => r.session_id !== me)
    .map((r) => ({ r, share: alike(mine, wordsOf(r)) }))
    .filter((x) => x.share >= ALIKE)
    .sort((a, b) => Number(b.r.answer !== null) - Number(a.r.answer !== null) || b.r.at - a.r.at)[0]?.r;
}
const kept = (sql: SqlStorage, now: number): Row[] =>
  sql.exec<Row>("SELECT id, session_id, question, options, answer, at FROM asked WHERE (answer IS NOT NULL AND at > ?) OR (answer IS NULL AND at > ?) ORDER BY at DESC LIMIT 2000", now - ANSWER_DAYS * DAY_MS, now - OPEN_MS).toArray().filter((r) => !asksPermission(r));

const idOf = (me: string, question: string): string => `${me}|${question}`;

/**
 * A permission belongs to the one piece of work it was given for: such a question is always put again.
 * Yes-or-no questions count as one whatever they are about, and so does one too long to be read whole;
 * an answer in the person's own words can turn any question into one.
 */
const PERMISSION =
  /(?<!\p{L})(push|deploy|merge|commit|onay|izin|izn|yayinla|yayina|canliya|approv|permission|publish|release|go live|allow|proceed|ode(yelim|yeyim|nsin|me yap)|satin al|sil(eyim|elim|iyorum)?(?!\p{L})|sil(insin|inecek) m[iu]|kaldir(ayim|alim|ilsin m[iu])|temizle(yeyim|yelim|nsin m[iu])|sifirla(yayim|yalim|nsin m[iu])|reset(?!\p{L})|delete|drop|remove|destroy|wipe|purchase|pay(?!\p{L}))/u;
const YES_NO = /(^| \/ )(evet|hayir|yes|no|tamam|ok)(?!\p{L})/u;
const asksPermission = (q: { question: string; options: string | string[]; answer?: string | null }): boolean => {
  const options = Array.isArray(q.options) ? q.options.join(" / ") : q.options;
  return q.question.length >= MAX_TEXT || PERMISSION.test(foldForSearch(`${q.question} / ${options} / ${q.answer ?? ""}`)) || YES_NO.test(foldForSearch(`${options} / ${q.answer ?? ""}`));
};

/** Questions that need not be asked, each told to a session once; empty: they are being asked now. */
export function beforeAsking(sql: SqlStorage, sessionId: string, questions: Question[], now: number): AskedBefore[] {
  const me = familyOf(sessionId);
  const rows = kept(sql, now);
  const found: AskedBefore[] = [];
  for (const q of questions) {
    if (asksPermission(q)) continue;
    // Asked by itself before: it knows why it asks again.
    if (rows.some((r) => r.id === idOf(me, q.question))) continue;
    const before = closest(rows, me, q);
    // Told while it was open is not told the answer.
    const what = before && `${before.id}${before.answer === null ? "|open" : ""}`;
    if (!before || !what || sql.exec("SELECT 1 FROM asked_told WHERE session_id = ? AND asked_id = ?", me, what).toArray().length > 0) continue;
    sql.exec("INSERT INTO asked_told (session_id, asked_id, at) VALUES (?, ?, ?)", me, what, now);
    found.push({ now: q.question, question: before.question, answer: before.answer, session_id: before.session_id, at: before.at });
  }
  if (found.length > 0) return found;
  for (const q of questions) {
    if (asksPermission(q)) continue;
    sql.exec("INSERT INTO asked (id, session_id, question, options, answer, at) VALUES (?1, ?2, ?3, ?4, NULL, ?5) ON CONFLICT(id) DO UPDATE SET options = ?4, answer = NULL, at = ?5", idOf(me, q.question), me, q.question, q.options.join(" / "), now);
  }
  return [];
}

/** Keeps the answers; returns those of other sessions to the same question that say something else. */
export function afterAsking(sql: SqlStorage, sessionId: string, questions: Array<Question & { answer: string }>, now: number): AskedBefore[] {
  const me = familyOf(sessionId);
  const rows = kept(sql, now).filter((r) => r.answer !== null);
  const other: AskedBefore[] = [];
  for (const q of questions) {
    const id = idOf(me, q.question);
    if (!q.answer || asksPermission(q)) {
      sql.exec("DELETE FROM asked WHERE id = ? AND answer IS NULL", id);
      continue;
    }
    // Only the answer to a question this session was seen asking.
    if (sql.exec("UPDATE asked SET answer = ?, at = ? WHERE id = ? AND answer IS NULL RETURNING id", q.answer, now, id).toArray().length === 0) continue;
    const before = closest(rows, me, q);
    if (before && !sameAnswer(before.answer!, q.answer)) other.push({ now: q.question, question: before.question, answer: before.answer, session_id: before.session_id, at: before.at });
  }
  return other;
}

/** "Evet, 180 gün (Önerilen)" and "evet 180 gün" are one answer; "180 gün" and "90 gün" are not. */
function sameAnswer(a: string, b: string): boolean {
  const flat = (s: string) => new Set(tokenizeForSearch(s.replace(/\((recommended|önerilen|önerim)\)/giu, "")));
  const [x, y] = [flat(a), flat(b)];
  const [small, large] = x.size <= y.size ? [x, y] : [y, x];
  return [...small].every((w) => large.has(w));
}

export const readAnswers = (questions: Question[], raw: unknown): Array<Question & { answer: string }> => {
  const answers = raw && typeof raw === "object" ? Object.entries(raw).map(([q, a]) => [text(q), text(Array.isArray(a) ? a.join(", ") : a)] as const) : [];
  return questions.map((q) => ({ ...q, answer: answers.find(([k]) => k === q.question)?.[1] ?? "" }));
};
export const answerCutoff = (now: number): number => now - ANSWER_DAYS * DAY_MS;
