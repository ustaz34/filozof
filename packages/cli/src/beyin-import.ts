// "Ortak Beyin", an earlier local brain (scripts/beyin/db.mjs, node:sqlite) → Trunkmates shared memory importer.
// Only DURABLE knowledge is imported:
//   - bulgu rows with tur 'karar' (decision), 'uyari' (warning), 'bilgi' (finding)
//   - takilma rows with durum 'cozuldu' that carry a fix (duzeltir): "tried X, expected Y, got Z; fix W"
// Transient coordination state (oturum, alan_sahip, gorev/alt_gorev, gelen, dokunus, olay, makbuz,
// bulgu tur 'soru'/'duyuru'/'etki', ana_gorev, dosya/giden sync tables) is NOT imported.
// The database is opened read-only; nothing is written to it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type MemoryCategory,
  type MemoryMigrationCandidate,
  detectSensitiveMemoryContent,
  redactSensitiveContent,
  say
} from "@agent-brain/shared";

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
}
interface SqliteDb {
  prepare(sql: string): SqliteStatement;
  close(): void;
}

const BULGU_CATEGORY: Record<string, MemoryCategory> = {
  karar: "architecture",
  uyari: "pitfall",
  bilgi: "convention"
};

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : v === null || v === undefined ? "" : String(v).trim();
}

async function openReadOnly(dbPath: string): Promise<SqliteDb> {
  if (!fs.existsSync(dbPath)) throw new Error(say(`Ortak Beyin veritabanı bulunamadı: ${dbPath}`, `The Ortak Beyin database was not found: ${dbPath}`));
  let mod: { DatabaseSync: new (p: string, o?: { readOnly?: boolean }) => SqliteDb };
  try {
    mod = (await import("node:sqlite")) as unknown as typeof mod;
  } catch (err) {
    throw new Error(
      say(
        `node:sqlite yüklenemedi (Node 22.5+ gerekir; 22.13 öncesinde --experimental-sqlite): ${err instanceof Error ? err.message : String(err)}`,
        `node:sqlite could not be loaded (needs Node 22.5+; before 22.13 with --experimental-sqlite): ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }
  return new mod.DatabaseSync(dbPath, { readOnly: true });
}

function tableColumns(db: SqliteDb, table: string): Set<string> {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => str(r.name)));
  } catch {
    return new Set();
  }
}

export async function readBeyinCandidates(dbPath: string): Promise<MemoryMigrationCandidate[]> {
  const db = await openReadOnly(dbPath);
  const out: MemoryMigrationCandidate[] = [];
  const push = (category: MemoryCategory, content: string, source: string) => {
    if (content.length < 12) return;
    out.push({ category, scope: "global", content, source, rejectedReason: detectSensitiveMemoryContent(content) });
  };
  try {
    const bulguCols = tableColumns(db, "bulgu");
    if (bulguCols.has("tur") && bulguCols.has("metin")) {
      const rows = db
        .prepare(`SELECT * FROM bulgu WHERE tur IN ('karar','uyari','bilgi') ORDER BY id`)
        .all();
      for (const r of rows) {
        const tur = str(r.tur);
        const alan = str(r.alan);
        const kaynak = str(r.kaynak);
        const tag = `[Ortak Beyin ${tur}${alan ? ` · ${alan}` : ""}]`;
        push(BULGU_CATEGORY[tur] ?? "convention", `${tag} ${str(r.metin)}${kaynak ? ` (kaynak: ${kaynak})` : ""}`, `beyin:bulgu#${str(r.id)}`);
      }
    }
    const takCols = tableColumns(db, "takilma");
    if (takCols.has("duzeltir") && takCols.has("durum")) {
      const rows = db
        .prepare(`SELECT * FROM takilma WHERE durum = 'cozuldu' AND duzeltir IS NOT NULL AND trim(duzeltir) <> '' ORDER BY id`)
        .all();
      for (const r of rows) {
        const alan = str(r.alan);
        const skill = str(r.skill);
        const tag = `[Ortak Beyin takılma${alan ? ` · ${alan}` : ""}${skill ? ` · ${skill}` : ""}]`;
        push(
          "pitfall",
          `${tag} Denenen: ${str(r.denedim)}. Beklenen: ${str(r.bekledim)}. Olan: ${str(r.oldu)}. Çözüm: ${str(r.duzeltir)}`,
          `beyin:takilma#${str(r.id)}`
        );
      }
    }
  } finally {
    db.close();
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Unfinished work (`trunkmates migrate-tasks --from-beyin`). Ortak Beyin keeps work in three
// tables; every unfinished row becomes one Trunkmates task that an agent continues with
// resume_task (it shows up as an open task in SessionStart and get_radar):
//   - gorev (durum taslak/acik/birlestiriliyor)        → beyin-gorev-<id>, status queued
//   - alt_gorev (durum acik/alindi/engelli)            → beyin-alt-<id>, queued (acik) or paused
//     (its bagimli list becomes depends_on; the parent gorev depends on its open parts)
//   - ana_gorev (bitti = 0, not taken over, recent)    → beyin-ana-<session>, paused; the text
//     of ~/.claude/ana-gorev/<session>.md is read when it exists on this machine
// Every text field passes the sensitive-content redaction before it leaves the machine.

export type BeyinTaskStatus = "queued" | "paused";

export interface BeyinTaskCandidate {
  task_id: string;
  title: string;
  status: BeyinTaskStatus;
  depends_on: string[];
  goal: string;
  next_action: string;
  /** e.g. beyin:gorev#12 */
  source: string;
  /** Sensitive-content rule ids that were redacted (values replaced, not uploaded). */
  redacted: string[];
}

export interface BeyinTaskReadOptions {
  /** ana_gorev rows older than this are skipped (default 30 days). */
  maxAgeDays?: number;
  now?: number;
}

const GOAL_MAX = 3800;
const ACTION_MAX = 1900;
const TASKS_OPEN_GOREV = ["taslak", "acik", "birlestiriliyor"];
const TASKS_OPEN_ALT = ["acik", "alindi", "engelli"];

/**
 * Ortak Beyin keeps its database in a folder (default ~/.claude/loop-beyin). With cloud sync on,
 * the shared tables live remotely and the freshest local copy is the newer of the two read
 * copies (bulut-okuma-a/b.db); beyin.db then only holds machine-local tables.
 */
export function resolveBeyinDbPath(input: string): string {
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(input);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isDirectory()) return input;
  const readCopies = ["bulut-okuma-a.db", "bulut-okuma-b.db"]
    .map((f) => path.join(input, f))
    .filter((f) => fs.existsSync(f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return readCopies[0] ?? path.join(input, "beyin.db");
}

export function defaultBeyinDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.LOOP_BEYIN_DIR || path.join(os.homedir(), ".claude", "loop-beyin");
}

function utf8Cap(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = text.slice(0, maxBytes);
  while (Buffer.byteLength(out, "utf8") > maxBytes - 3) out = out.slice(0, -16);
  return `${out}…`;
}

function safeTaskId(prefix: string, raw: string): string {
  const s = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return `${prefix}${s || "x"}`;
}

function parseJsonArray(v: unknown): unknown[] {
  try {
    const parsed: unknown = JSON.parse(str(v) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const KUYRUK_DONE_RE = /✅|\[x\]|^~~|(?:^|[\s(])(BİTTİ|KAPANDI|İNDİ|ÇÖZÜLDÜ|YAPILDI)(?![\p{L}\p{N}])/u;
const KUYRUK_MOVED_RE = /→\s*beyin\s*#\d+/u;

/** Splits an ana-gorev Markdown file into its text (before "## Kuyruk") and open queue items. */
export function parseAnaGorevFile(text: string): { body: string; openItems: string[] } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Kuyruk\b/i.test(l.trim()));
  if (start < 0) return { body: text.trim(), openItems: [] };
  const openItems: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^##\s/.test(line)) break;
    const m = /^([-*]|\d+[.)])\s+(.*)$/.exec(line);
    if (!m) continue;
    const item = m[2]!.trim();
    if (!item || KUYRUK_DONE_RE.test(item) || KUYRUK_MOVED_RE.test(item) || /^\[not\]/i.test(item)) continue;
    openItems.push(item);
  }
  return { body: lines.slice(0, start).join("\n").trim(), openItems };
}

export async function readBeyinTasks(dbPath: string, opts: BeyinTaskReadOptions = {}): Promise<BeyinTaskCandidate[]> {
  const db = await openReadOnly(dbPath);
  const now = opts.now ?? Date.now();
  const maxAgeMs = (opts.maxAgeDays ?? 30) * 86_400_000;
  const out: BeyinTaskCandidate[] = [];
  const add = (c: Omit<BeyinTaskCandidate, "redacted">) => {
    const redacted = new Set<string>();
    const clean = (t: string) => {
      const r = redactSensitiveContent(t);
      for (const f of r.findings) redacted.add(f.ruleId);
      return r.text;
    };
    out.push({
      ...c,
      title: utf8Cap(clean(c.title).replace(/\s+/g, " ").trim(), 200) || c.task_id,
      goal: utf8Cap(clean(c.goal), GOAL_MAX),
      next_action: utf8Cap(clean(c.next_action), ACTION_MAX),
      redacted: [...redacted]
    });
  };
  try {
    const gorevCols = tableColumns(db, "gorev");
    const altCols = tableColumns(db, "alt_gorev");
    const openAlt = new Map<number, Record<string, unknown>>();
    const altByGorev = new Map<number, Array<Record<string, unknown>>>();
    const openGorevIds = new Set<number>();
    const gorevRows: Array<Record<string, unknown>> = [];
    if (gorevCols.has("durum")) {
      for (const g of db.prepare(`SELECT * FROM gorev WHERE durum IN ('taslak','acik','birlestiriliyor') ORDER BY id`).all()) {
        gorevRows.push(g);
        openGorevIds.add(Number(g.id));
      }
    }
    if (altCols.has("durum") && altCols.has("gorev_id")) {
      for (const a of db.prepare(`SELECT * FROM alt_gorev ORDER BY id`).all()) {
        const gid = Number(a.gorev_id);
        if (!altByGorev.has(gid)) altByGorev.set(gid, []);
        altByGorev.get(gid)!.push(a);
        if (openGorevIds.has(gid) && TASKS_OPEN_ALT.includes(str(a.durum))) openAlt.set(Number(a.id), a);
      }
    }
    const gorevById = new Map(gorevRows.map((g) => [Number(g.id), g]));

    for (const [id, a] of openAlt) {
      const g = gorevById.get(Number(a.gorev_id))!;
      const durum = str(a.durum);
      const alan = str(a.alan);
      const deps = parseJsonArray(a.bagimli)
        .map((d) => Number(d))
        .filter((d) => openAlt.has(d))
        .map((d) => `beyin-alt-${d}`);
      const owner = str(a.sahip);
      const note = str(a.notu);
      add({
        task_id: `beyin-alt-${id}`,
        title: str(a.baslik),
        status: durum === "acik" ? "queued" : "paused",
        depends_on: deps,
        goal: [
          `[Ortak Beyin parça #${id} · görev #${str(g.id)} «${str(g.baslik)}»${alan ? ` · alan ${alan}` : ""}] ${str(a.baslik)}`,
          str(a.ayrinti),
          note ? `Not: ${note}` : ""
        ]
          .filter(Boolean)
          .join("\n\n"),
        next_action:
          durum === "engelli"
            ? `Bu parça engelliydi${note ? ` (${note})` : ""}; önce engeli çöz, sonra devam et.`
            : durum === "alindi"
              ? `Önceki oturum${owner ? ` (${owner})` : ""} bu parça üzerinde çalışıyordu; dalı ve yarım değişiklikleri kontrol edip sürdür.`
              : "Parçaya başla.",
        source: `beyin:alt_gorev#${id}`
      });
    }

    for (const g of gorevRows) {
      const id = Number(g.id);
      const durum = str(g.durum);
      const parts = altByGorev.get(id) ?? [];
      const openParts = parts.filter((a) => openAlt.has(Number(a.id))).map((a) => `beyin-alt-${str(a.id)}`);
      const partLines = parts
        .slice(0, 30)
        .map((a) => `- #${str(a.id)}${str(a.alan) ? ` (${str(a.alan)})` : ""} ${str(a.baslik)} — ${str(a.durum)}`);
      const criterion = str(g.bitis_olcutu);
      add({
        task_id: `beyin-gorev-${id}`,
        title: str(g.baslik),
        status: "queued",
        depends_on: openParts,
        goal: [
          `[Ortak Beyin görevi #${id} · ${str(g.tur) || "görev"} · ${durum}] ${str(g.baslik)}`,
          str(g.aciklama),
          criterion ? `Bitiş ölçütü: ${criterion}` : "",
          partLines.length ? `Parçalar:\n${partLines.join("\n")}` : ""
        ]
          .filter(Boolean)
          .join("\n\n"),
        next_action:
          durum === "taslak"
            ? "Görev taslaktı; kapsamı kullanıcıyla netleştir, gerekirse parçalara böl."
            : openParts.length > 0
              ? `Önce açık parçalar bitmeli (${openParts.join(", ")}); sonra bitiş ölçütünü doğrula ve görevi kapat.`
              : "Bütün parçalar bitmiş; bitiş ölçütünü doğrula, birleşik çıktıyı yaz ve görevi kapat.",
        source: `beyin:gorev#${id}`
      });
    }

    const anaCols = tableColumns(db, "ana_gorev");
    if (anaCols.has("oturum_id") && anaCols.has("bitti")) {
      const rows = db.prepare(`SELECT * FROM ana_gorev WHERE bitti = 0 ORDER BY guncelleme DESC`).all();
      for (const r of rows) {
        if (str(r.devralan)) continue;
        const updated = Date.parse(str(r.guncelleme));
        if (Number.isFinite(updated) && now - updated > maxAgeMs) continue;
        const sessionId = str(r.oturum_id);
        let fileText = "";
        const file = str(r.dosya);
        if (file) {
          try {
            fileText = fs.readFileSync(file, "utf8");
          } catch {
            fileText = "";
          }
        }
        const parsed = fileText ? parseAnaGorevFile(fileText) : { body: "", openItems: [] as string[] };
        const gorevText = str(r.gorev);
        const firstLine =
          gorevText.split(/\r?\n/).find((l) => l.trim()) ??
          parsed.body.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#")) ??
          "";
        const alanlar = parseJsonArray(r.alanlar).map(str).filter(Boolean);
        add({
          task_id: safeTaskId("beyin-ana-", sessionId.slice(0, 12)),
          title: firstLine.replace(/^#+\s*/, "") || `Ana görev (oturum ${sessionId.slice(0, 8)})`,
          status: "paused",
          depends_on: [],
          goal: [
            `[Ortak Beyin ana görevi · oturum ${sessionId.slice(0, 8)}${alanlar.length ? ` · alanlar ${alanlar.join(", ")}` : ""}${str(r.durum) ? ` · durum ${str(r.durum)}` : ""}]`,
            gorevText,
            parsed.body && parsed.body !== gorevText ? parsed.body : ""
          ]
            .filter(Boolean)
            .join("\n\n"),
          next_action: parsed.openItems.length
            ? `Önceki oturumun ana görevi yarım kaldı. Kuyruktaki açık maddeler:\n${parsed.openItems
                .slice(0, 15)
                .map((i) => `- ${i}`)
                .join("\n")}`
            : `Önceki oturumun ana görevi yarım kaldı${Number(r.kuyruk_acik) > 0 ? ` (${Number(r.kuyruk_acik)} açık kuyruk maddesi; dosya bu makinede yok)` : ""}; kullanıcıyla nereden devam edileceğini netleştir.`,
          source: `beyin:ana_gorev#${sessionId.slice(0, 8)}`
        });
      }
    }
  } finally {
    db.close();
  }
  return out;
}
