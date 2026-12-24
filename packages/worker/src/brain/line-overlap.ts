import { plural, say } from "@agent-brain/shared";
import { familyOf } from "./inbox.js";
import { TOUCH_DAYS } from "./interface-notices.js";
import { DAY_MS } from "./retention.js";

/**
 * "Somebody else has already changed the line you are changing", while both are still at it. The work
 * backups hold what each session has not landed; two of them that touch the same lines will conflict
 * when the second one lands. Read from the patches, so it covers edits made by any tool.
 */

/** One run of changed lines. `at`/`len`: which lines of the base it takes the place of (len 0: added before `at`). */
export interface LineChange {
  at: number;
  len: number;
  old: string[];
  new: string[];
  /** The unchanged lines around it. */
  near: [string, string];
  /** Of every line, the ones not kept here too: the same change has the same one. */
  sum: number;
}
export interface FileChanges {
  path: string;
  created: boolean;
  changes: LineChange[];
}

const MAX_FILES = 300;
const MAX_CHANGES = 200;
const MAX_LINES = 40;
const MAX_LINE_CHARS = 160;
const cut = (s: string): string => s.replace(/\s+$/, "").slice(0, MAX_LINE_CHARS);
/** A brace or a blank is on many lines and says nothing about which one is meant. */
const telling = (s: string): boolean => (s.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 6;

/** FNV-1a, carried on from line to line. */
function add(sum: number, line: string): number {
  let h = sum;
  for (let i = 0; i < line.length; i++) h = Math.imul(h ^ line.charCodeAt(i), 0x01000193);
  return Math.imul(h ^ 10, 0x01000193) >>> 0;
}

/** The text changes of a git patch, file by file. Binary parts and renames have none. */
export function readLineChanges(patch: string): FileChanges[] {
  const files: FileChanges[] = [];
  let file: FileChanges | null = null;
  let created = false;
  let from = "";
  let line = 0;
  let [oldLeft, newLeft] = [0, 0];
  let run: LineChange | null = null;
  let before = "";
  const close = (after: string) => {
    if (run && file && file.changes.length < MAX_CHANGES) file.changes.push({ ...run, near: [run.near[0], after] });
    run = null;
  };
  for (const raw of patch.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const text = cut(raw.slice(1));
      if (raw[0] === "-" || raw[0] === "+") {
        run ??= { at: line, len: 0, old: [], new: [], near: [before, ""], sum: 0x811c9dc5 };
        run.sum = add(run.sum, raw);
        const side = raw[0] === "-" ? run.old : run.new;
        if (side.length < MAX_LINES) side.push(text);
        if (raw[0] === "-") {
          run.len++;
          line++;
          oldLeft--;
        } else newLeft--;
      } else if (raw[0] !== "\\") {
        close(text);
        before = text;
        line++;
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    if (raw[0] === "\\") continue;
    close("");
    if (raw.startsWith("diff --git ")) {
      file = null;
      created = false;
      from = "";
      if (files.length >= MAX_FILES) break;
    } else if (raw.startsWith("new file mode ")) created = true;
    else if (raw.startsWith("--- ")) from = raw.slice(4).replace(/\t$/, "");
    else if (raw.startsWith("+++ ")) {
      const to = raw.slice(4).replace(/\t$/, "");
      const name = to === "/dev/null" ? from : to;
      // A quoted name has a control character or a quote in it; not worth reading its escapes.
      if (/^[ab]\//.test(name)) files.push((file = { path: name.slice(2), created, changes: [] }));
    } else {
      const h = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(raw);
      if (!h || !file) continue;
      oldLeft = Number(h[2] ?? 1);
      newLeft = Number(h[3] ?? 1);
      // "-5,0": added after line 5.
      line = Number(h[1]) + (oldLeft === 0 ? 1 : 0);
      before = "";
    }
  }
  close("");
  return files.filter((f) => f.changes.length > 0);
}

/** The first change of `mine` that cannot be merged with one of `theirs` by itself. */
export function overlapOf(mine: FileChanges, theirs: FileChanges, sameBase: boolean): { mine: LineChange; theirs: LineChange } | null {
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  for (const a of mine.changes) {
    for (const b of theirs.changes) {
      // The same change twice (one branch on top of the other, a cherry-pick) merges.
      if (a.sum === b.sum && (a.len > 0 || same(a.near, b.near))) break;
      const touches =
        sameBase || (mine.created && theirs.created)
          ? a.at <= b.at + b.len && b.at <= a.at + a.len
          : // Line numbers of two bases do not compare; what the lines say does.
            a.old.some((x) => telling(x) && b.old.includes(x)) || (a.len + b.len === 0 && a.near.some(telling) && same(a.near, b.near));
      if (touches) return { mine: a, theirs: b };
    }
  }
  return null;
}

/** Replaces what is known about the lines of one work tree. */
export function saveLineChanges(sql: SqlStorage, taskId: string, place: string, files: FileChanges[]): void {
  forgetLineChanges(sql, taskId, place);
  for (const f of files) {
    sql.exec(
      "INSERT OR REPLACE INTO work_lines (file_path, task_id, place, created, changes_json) VALUES (?, ?, ?, ?, ?)",
      f.path,
      taskId,
      place,
      f.created ? 1 : 0,
      JSON.stringify(f.changes)
    );
  }
}
export function forgetLineChanges(sql: SqlStorage, taskId: string, place: string): void {
  sql.exec("DELETE FROM work_lines WHERE task_id = ? AND place = ?", taskId, place);
}

export interface LineNotice {
  from_session: string;
  summary: string;
  files: string[];
}

const MAX_TOLD = 3;
const quote = (lines: string[]): string => {
  const first = lines.find(telling) ?? lines[0] ?? "";
  return first.trim() ? `"${first.trim().slice(0, 100)}"${lines.length > 1 ? say(` (+${lines.length - 1} satır)`, ` (+${plural(lines.length - 1, "line")})`) : ""}` : "";
};

/** What `sessionId` has to hear about its own unlanded lines, one notice per other task; each file once. */
export function lineNotices(
  sql: SqlStorage,
  input: { sessionId: string; taskId: string; baseSha: string; files: FileChanges[]; now: number }
): LineNotice[] {
  const me = familyOf(input.sessionId);
  const perTask = new Map<string, { owner: string | null; branch: string | null; lines: string[]; files: string[] }>();
  for (const f of input.files) {
    const others = sql
      .exec<{ task_id: string; created: number; changes_json: string; base_sha: string; branch: string | null; owner: string | null; closed: number }>(
        `SELECT l.task_id, l.created, l.changes_json, b.base_sha, b.branch, t.owner_session_id AS owner,
           (SELECT s.status = 'closed' FROM sessions s WHERE s.session_id = t.owner_session_id) AS closed FROM work_lines l
         JOIN work_backups b ON b.task_id = l.task_id AND b.place = l.place
         JOIN tasks t ON t.task_id = l.task_id
         WHERE l.file_path = ? AND l.task_id <> ? AND b.updated_at > ?
           AND NOT EXISTS (SELECT 1 FROM peer_notes p WHERE p.session_id = ? AND p.file_path = l.file_path AND p.other_session = 'lines:' || l.task_id)
         ORDER BY b.updated_at DESC LIMIT 20`,
        f.path,
        input.taskId,
        input.now - TOUCH_DAYS * DAY_MS,
        me
      )
      .toArray();
    for (const o of others) {
      if (o.owner && familyOf(o.owner) === me) continue;
      const hit = overlapOf(f, { path: f.path, created: o.created === 1, changes: JSON.parse(o.changes_json) as LineChange[] }, o.base_sha === input.baseSha);
      if (!hit) continue;
      const known = perTask.get(o.task_id) ?? { owner: o.closed ? null : o.owner, branch: o.branch, lines: [], files: [] };
      if (known.files.includes(f.path)) continue;
      const theirs = quote(hit.theirs.new);
      const place = quote(hit.mine.old) || quote(hit.theirs.old) || quote(hit.mine.near.filter(Boolean));
      known.files.push(f.path);
      known.lines.push(say(
        `${f.path}${place ? ` ${place}` : ""}: onda ${theirs ? `${theirs} oldu` : "silindi"}`,
        `${f.path}${place ? ` ${place}` : ""}: ${theirs ? `now ${theirs} there` : "deleted there"}`
      ));
      perTask.set(o.task_id, known);
      sql.exec("INSERT OR REPLACE INTO peer_notes (session_id, file_path, other_session, created_at) VALUES (?, ?, ?, ?)", me, f.path, `lines:${o.task_id}`, input.now);
    }
  }
  return [...perTask].map(([task, k]) => {
    const who = k.owner ? say(`'${k.owner}' oturumu`, `session '${k.owner}'`) : say(`'${task}' görevi (şu an sahipsiz)`, `task '${task}' (nobody has it now)`);
    const more = k.lines.length > MAX_TOLD ? say(` | +${k.lines.length - MAX_TOLD} dosya daha`, ` | +${plural(k.lines.length - MAX_TOLD, "more file")}`) : "";
    return {
      from_session: k.owner ?? "brain",
      files: k.files.slice(0, 20),
      summary:
        say(
          `Senin değiştirdiğin satırları ${who}${k.branch ? ` (${k.branch.slice(0, 80)})` : ""} da değiştirdi ve ikiniz de henüz indirmediniz; ikinci inen çakışır. ` +
        `${k.lines.slice(0, MAX_TOLD).join(" | ")}${more}. ${k.owner ? "Devam etmeden ask_agent ile anlaşın." : `Onun kodunu görmek için: trunkmates recover ${task}`}`,
          `${who}${k.branch ? ` (${k.branch.slice(0, 80)})` : ""} changed the lines you changed too, and neither of you has landed; whoever lands second gets a conflict. ${k.lines.slice(0, MAX_TOLD).join(" | ")}${more}. ${k.owner ? "Agree with ask_agent before you go on." : `To see that code: trunkmates recover ${task}`}`
        )
    };
  });
}
