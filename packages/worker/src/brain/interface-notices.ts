import { normalizeRepoPath, plural, say } from "@agent-brain/shared";
import { familyOf } from "./inbox.js";
import { DAY_MS } from "./retention.js";

/**
 * "What just landed changes something your unfinished work uses."
 *
 * Nobody has to announce anything. The hooks record which files a session edited and what those
 * files import, read from the working copy: the code map knows only the default branch, so it cannot
 * know a new file or an import added a minute ago. The CLI compares the exported interface before and
 * after a landing. Where the two meet, the session gets one message.
 */

/** [module specifier, imported names]; null = the whole module (namespace, require, bare import). */
export type FileImport = [string, string[] | null];
export interface TouchedFile {
  path: string;
  /** null: not known (an older hook script); the code map is asked instead. */
  imports: FileImport[] | null;
}
export interface InterfaceChangeReport {
  path: string;
  deleted?: boolean;
  names: Array<{ name: string; kind: "removed" | "changed"; detail: string }>;
}

/** Work not touched for this long is not told about changes any more. */
export const TOUCH_DAYS = 7;
export const MAX_TOUCHED_PER_CALL = 50;
const MAX_IMPORTS_PER_FILE = 200;
const MAX_NAMES_PER_IMPORT = 100;
/** The same change is reported once: `land` and a later `index --since-brain` both see it. */
export const CHANGE_MEMORY_DAYS = 14;
const MAX_CHANGES_IN_NOTICE = 3;
/** Below the 100 bound parameters one Durable Object query may have. */
const MAX_ALIASES = 90;
export const INTERFACE_NOTICE_KIND = "interface_notice";

const SOURCE_EXT = /\.(d\.)?([cm]?[jt]sx?|vue|svelte|astro|py|json)$/i;
const INDEX_FILE = /\/(index|__init__)$/;
const moduleKey = (p: string): string => p.replace(SOURCE_EXT, "").replace(INDEX_FILE, "");

/** Whether `spec`, written in `fromFile`, can mean the file with this module key. */
export function specifierMeans(fromFile: string, spec: string, targetKey: string): boolean {
  let s = spec.replace(/[?#].*$/, "");
  const from = fromFile.split("/").slice(0, -1);
  if (/\.py$/i.test(fromFile)) {
    const dots = /^\.*/.exec(s)![0].length;
    s = s.slice(dots).replace(/\./g, "/");
    if (dots > 0) return moduleKey([...from.slice(0, from.length - (dots - 1)), s].filter(Boolean).join("/")) === targetKey;
  } else if (/^\.\.?(\/|$)/.test(s)) {
    const out = [...from];
    for (const part of s.split("/")) {
      if (part === "..") out.pop();
      else if (part !== "." && part !== "") out.push(part);
    }
    return moduleKey(out.join("/")) === targetKey;
  }
  // An alias or a root-relative path: which directory it stands for is not known here, the rest is.
  const scoped = /^@[^/]+\/([^/]+)(?:\/(.+))?$/.exec(s);
  if (scoped) {
    // A workspace package ("@acme/ui"): its folder usually has the package's name, its code often a folder of its own.
    const rest = scoped[2] ? `/${moduleKey(scoped[2])}` : "";
    if (["/src", "/lib"].some((d) => `/${targetKey}`.endsWith(`/${scoped[1]}${d}${rest}`))) return true;
  }
  const bare = moduleKey(s.replace(/^([@~#$][^/]*)?\//, "").replace(/^\/+/, ""));
  if (!bare) return false;
  // A single word is a package name more often than a file ("react", "path").
  if (!bare.includes("/") && bare === s) return targetKey === bare;
  return targetKey === bare || targetKey.endsWith(`/${bare}`);
}

function parseImports(json: string | null): FileImport[] | null {
  if (json === null) return null;
  try {
    return JSON.parse(json) as FileImport[];
  } catch {
    return null;
  }
}

/** Reads what a hook sent; anything malformed is dropped. */
export function readTouched(raw: unknown, toRepoPath: (p: string) => string | null): TouchedFile[] {
  if (!Array.isArray(raw)) return [];
  const out: TouchedFile[] = [];
  for (const t of raw.slice(0, MAX_TOUCHED_PER_CALL) as Array<{ path?: unknown; imports?: unknown } | null>) {
    const path = typeof t?.path === "string" ? toRepoPath(t.path) : null;
    if (!path) continue;
    const imports = Array.isArray(t!.imports)
      ? (t!.imports as unknown[]).slice(0, MAX_IMPORTS_PER_FILE).flatMap((i): FileImport[] => {
          if (!Array.isArray(i) || typeof i[0] !== "string" || !i[0]) return [];
          const names = Array.isArray(i[1])
            ? i[1].filter((n): n is string => typeof n === "string").slice(0, MAX_NAMES_PER_IMPORT).map((n) => n.slice(0, 120))
            : null;
          return [[i[0].slice(0, 300), names]];
        })
      : null;
    out.push({ path, imports });
  }
  return out;
}

export function recordTouched(sql: SqlStorage, sessionId: string, files: TouchedFile[], now: number): void {
  const family = familyOf(sessionId);
  for (const f of files.slice(0, MAX_TOUCHED_PER_CALL)) {
    sql.exec(
      `INSERT INTO session_files (session_id, file_path, imports_json, touched_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id, file_path) DO UPDATE SET imports_json = excluded.imports_json, touched_at = excluded.touched_at`,
      family,
      normalizeRepoPath(f.path),
      f.imports ? JSON.stringify(f.imports) : null,
      now
    );
  }
}

/** What a session landed is on the default branch: its next change there is somebody else's to check. */
export function forgetLanded(sql: SqlStorage, sessionId: string, files: string[]): void {
  for (const f of files) sql.exec("DELETE FROM session_files WHERE session_id = ? AND file_path = ?", familyOf(sessionId), f);
}

/** The work moved to another session, and so do the notices about it. */
export function moveTouched(sql: SqlStorage, from: string, to: string): void {
  if (familyOf(from) === familyOf(to)) return;
  sql.exec("UPDATE OR REPLACE session_files SET session_id = ? WHERE session_id = ?", familyOf(to), familyOf(from));
}

export interface Peer {
  session_id: string;
  touched_at: number;
  branch: string | null;
  machine_label: string | null;
}

/** Other sessions with open work in this file that this session was not told about yet. */
export function newPeers(sql: SqlStorage, sessionId: string, filePath: string, now: number): Peer[] {
  const me = familyOf(sessionId);
  const peers = sql
    .exec<Record<keyof Peer, SqlStorageValue>>(
      `SELECT f.session_id, f.touched_at, s.branch, s.machine_label FROM session_files f
       JOIN sessions s ON s.session_id = f.session_id
       WHERE f.file_path = ? AND f.session_id <> ? AND f.touched_at > ?
         AND NOT EXISTS (SELECT 1 FROM peer_notes p WHERE p.session_id = ? AND p.file_path = f.file_path AND p.other_session = f.session_id)
       ORDER BY f.touched_at DESC LIMIT 3`,
      filePath,
      me,
      now - TOUCH_DAYS * DAY_MS,
      me
    )
    .toArray() as unknown as Peer[];
  for (const p of peers) sql.exec("INSERT OR REPLACE INTO peer_notes (session_id, file_path, other_session, created_at) VALUES (?, ?, ?, ?)", me, filePath, p.session_id, now);
  return peers;
}

/**
 * "@/lib/pay" in a repository of several packages names a file in each of them: the one nearest to the
 * importing file is meant. False when the map has a nearer one than `target`.
 */
function isNearest(sql: SqlStorage, fromFile: string, spec: string, target: string): boolean {
  if (/^\.\.?(\/|$)/.test(spec) || (/\.py$/i.test(fromFile) && spec.startsWith("."))) return true;
  const shared = (p: string): number => {
    const a = p.split("/");
    const b = fromFile.split("/");
    let n = 0;
    while (n < a.length - 1 && n < b.length - 1 && a[n] === b[n]) n++;
    return n;
  };
  const last = moduleKey(spec).split(/[/.]/).filter(Boolean).pop();
  if (!last) return true;
  const mine = shared(target);
  return !sql
    .exec<{ path_or_name: string }>("SELECT path_or_name FROM code_nodes WHERE node_type = 'file' AND instr(path_or_name, ?) > 0 LIMIT 2000", `/${last}`)
    .toArray()
    .some((f) => shared(f.path_or_name) > mine && specifierMeans(fromFile, spec, moduleKey(f.path_or_name)));
}

export interface InterfaceNotice {
  session_id: string;
  summary: string;
  files: string[];
}

/** Files that hand the changed names on (`export … from`), so an import of them is an import of the change. */
function aliasesOf(sql: SqlStorage, change: InterfaceChangeReport): string[] {
  const names = new Set(change.names.map((n) => n.name));
  const out = [change.path];
  for (let i = 0; i < out.length && out.length < MAX_ALIASES; i++) {
    const importers = sql
      .exec<{ path_or_name: string; exports_json: string | null }>(
        `SELECT n.path_or_name, n.exports_json FROM code_edges e JOIN code_nodes n ON n.node_id = e.from_node
         WHERE e.to_node = ? AND e.edge_type = 'imports' AND n.node_type = 'file' LIMIT 1000`,
        `file:${out[i]}`
      )
      .toArray();
    for (const f of importers) {
      if (!f.exports_json || out.includes(f.path_or_name)) continue;
      const exported = JSON.parse(f.exports_json) as string[];
      if (exported.some((x) => names.has(x) || (x.startsWith("* from ") && specifierMeans(f.path_or_name, x.slice(7), moduleKey(out[i]!))))) out.push(f.path_or_name);
    }
  }
  return out;
}

/**
 * Who has to hear about these changes, one notice per session. `landedBy` null: the commits came to
 * the default branch around `trunkmates land`, so their author is worked out from who edited them.
 */
export function interfaceNotices(
  sql: SqlStorage,
  input: { changes: InterfaceChangeReport[]; landedBy: string | null; changedFiles: string[]; shas?: string[]; now: number }
): InterfaceNotice[] {
  const { now } = input;
  const changedFiles = [...new Set(input.changedFiles.map(normalizeRepoPath))];
  const authors = new Set<string>();
  if (input.landedBy) {
    authors.add(familyOf(input.landedBy));
    forgetLanded(sql, input.landedBy, changedFiles);
  } else {
    const inRange = new Set(changedFiles);
    const shas = input.shas ? new Set(input.shas) : null;
    for (const c of sql
      .exec<{ sha: string; session_id: string | null; changed_files_json: string }>(
        "SELECT sha, session_id, changed_files_json FROM landed_commits WHERE created_at > ? ORDER BY seq DESC LIMIT 500",
        now - CHANGE_MEMORY_DAYS * DAY_MS
      )
      .toArray()) {
      // Another landing of the same file, before these commits, does not make its session their author.
      if (!c.session_id || (shas && !shas.has(c.sha))) continue;
      const files = JSON.parse(c.changed_files_json) as string[];
      if (input.changes.some((x) => files.includes(x.path))) authors.add(familyOf(c.session_id));
    }
    const editors = new Map<string, string[]>();
    for (const t of sql.exec<{ session_id: string; file_path: string }>("SELECT session_id, file_path FROM session_files").toArray()) {
      if (inRange.has(t.file_path)) editors.set(t.file_path, [...(editors.get(t.file_path) ?? []), t.session_id]);
    }
    // Several sessions work on it: nobody knows whose commit this is, and for the others it is news.
    for (const c of input.changes) if (editors.get(c.path)?.length === 1) authors.add(editors.get(c.path)![0]!);
    // A file one session was working on and that is now on the default branch: that work has arrived.
    for (const [file, sessions] of editors) if (sessions.length === 1) forgetLanded(sql, sessions[0]!, [file]);
  }

  const fresh: InterfaceChangeReport[] = [];
  for (const c of input.changes) {
    const change = { ...c, path: normalizeRepoPath(c.path) };
    const isNew = (name: string, detail: string): boolean => {
      const seen = sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM interface_changes WHERE file_path = ? AND name = ? AND detail = ? AND created_at > ?",
          change.path,
          name,
          detail,
          now - CHANGE_MEMORY_DAYS * DAY_MS
        )
        .one().n;
      if (seen === 0) {
        // Only the latest change of a name is remembered: undone and made again, it is news again.
        sql.exec("DELETE FROM interface_changes WHERE file_path = ? AND name = ?", change.path, name);
        sql.exec(
          "INSERT OR REPLACE INTO interface_changes (file_path, name, detail, created_at) VALUES (?, ?, ?, ?)",
          change.path,
          name,
          detail,
          now
        );
      }
      return seen === 0;
    };
    const names = change.names.filter((n) => isNew(n.name, `${n.kind} ${n.detail}`));
    const deleted = Boolean(change.deleted) && isNew("", "deleted");
    if (names.length > 0 || deleted) fresh.push({ path: change.path, deleted, names: deleted ? change.names : names });
  }
  if (fresh.length === 0) return [];

  const touched = sql
    .exec<{ session_id: string; file_path: string; imports_json: string | null }>(
      `SELECT f.session_id, f.file_path, f.imports_json FROM session_files f
       JOIN sessions s ON s.session_id = f.session_id WHERE f.touched_at > ? ORDER BY f.touched_at DESC LIMIT 5000`,
      now - TOUCH_DAYS * DAY_MS
    )
    .toArray()
    .filter((t) => !authors.has(t.session_id))
    .map((t) => ({ ...t, imports: parseImports(t.imports_json) }));
  if (touched.length === 0) return [];

  const hits = new Map<string, { lines: string[]; files: Set<string> }>();
  for (const change of fresh) {
    const aliases = aliasesOf(sql, change);
    const keys = aliases.map(moduleKey);
    const marks = aliases.map(() => "?").join(",");
    const mapped = new Set(
      sql
        .exec<{ from_node: string }>(
          `SELECT DISTINCT from_node FROM code_edges WHERE edge_type = 'imports' AND to_node IN (${marks})`,
          ...aliases.map((a) => `file:${a}`)
        )
        .toArray()
        .map((r) => r.from_node)
    );
    const perSession = new Map<string, { names: Set<string>; files: string[] }>();
    for (const t of touched) {
      const all = change.names.map((n) => n.name);
      let used: string[] | null = null;
      if (t.file_path === change.path) used = all;
      else if (t.imports === null) {
        if (mapped.has(`file:${t.file_path}`)) used = all;
      } else {
        const direct = t.imports.filter(([spec]) => keys.some((k, i) => specifierMeans(t.file_path, spec, k) && isNearest(sql, t.file_path, spec, aliases[i]!)));
        if (direct.length > 0) {
          used = direct.some(([, names]) => names === null) ? all : all.filter((n) => direct.some(([, names]) => names!.includes(n)));
          if (used.length === 0 && !change.deleted) used = null;
        } else if (mapped.has(`file:${t.file_path}`)) {
          // Reached through a path mapping this side cannot read: only a name it does import counts.
          const names = new Set(t.imports.flatMap(([, n]) => n ?? []));
          const some = all.filter((n) => names.has(n));
          used = some.length > 0 ? some : null;
        }
      }
      if (!used) continue;
      const s = perSession.get(t.session_id) ?? { names: new Set<string>(), files: [] };
      used.forEach((n) => s.names.add(n));
      s.files.push(t.file_path);
      perSession.set(t.session_id, s);
    }
    for (const [session, s] of perSession) {
      const what = change.names
        .filter((n) => s.names.has(n.name))
        .slice(0, 3)
        .map((n) => `${n.name} ${n.kind === "removed" ? say("kaldırıldı", "removed") : say(`değişti (${n.detail.slice(0, 110)})`, `changed (${n.detail.slice(0, 110)})`)}`);
      const more = s.names.size - what.length;
      const mine = s.files.slice(0, 2).join(", ") + (s.files.length > 2 ? ` +${s.files.length - 2}` : "");
      const text = [change.deleted ? say("dosya silindi", "file deleted") : "", ...(change.deleted ? [] : what), !change.deleted && more > 0 ? `+${more} ad` : ""].filter(Boolean).join(", ");
      const h = hits.get(session) ?? { lines: [], files: new Set<string>() };
      h.lines.push(say(`${change.path} (senin dosyan: ${mine}): ${text}`, `${change.path} (your file: ${mine}): ${text}`));
      s.files.forEach((f) => h.files.add(f));
      hits.set(session, h);
    }
  }
  return [...hits].map(([session_id, h]) => ({
    session_id,
    files: [...h.files].slice(0, 20),
    summary: say(
      `Ana dala inen değişiklik elindeki işe dokunuyor; dalını güncelleyip uyarla. ${h.lines.slice(0, MAX_CHANGES_IN_NOTICE).join(" | ")}${
      h.lines.length > MAX_CHANGES_IN_NOTICE ? ` | +${h.lines.length - MAX_CHANGES_IN_NOTICE} dosya daha` : ""
    }`,
      `A change that landed on the main branch touches your open work; update your branch and adapt. ${h.lines.slice(0, MAX_CHANGES_IN_NOTICE).join(" | ")}${h.lines.length > MAX_CHANGES_IN_NOTICE ? ` | +${plural(h.lines.length - MAX_CHANGES_IN_NOTICE, "more file")}` : ""}`
    )
  }));
}
