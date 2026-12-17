// Loop "Ortak Beyin" (scripts/beyin/db.mjs, node:sqlite) → AgentBrain shared memory importer.
// Only DURABLE knowledge is imported:
//   - bulgu rows with tur 'karar' (decision), 'uyari' (warning), 'bilgi' (finding)
//   - takilma rows with durum 'cozuldu' that carry a fix (duzeltir): "tried X, expected Y, got Z; fix W"
// Transient coordination state (oturum, alan_sahip, gorev/alt_gorev, gelen, dokunus, olay, makbuz,
// bulgu tur 'soru'/'duyuru'/'etki', ana_gorev, dosya/giden sync tables) is NOT imported.
// The database is opened read-only; nothing is written to it.

import fs from "node:fs";
import { type MemoryCategory, type MemoryMigrationCandidate, detectSensitiveMemoryContent } from "@agent-brain/shared";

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
  if (!fs.existsSync(dbPath)) throw new Error(`Ortak Beyin veritabanı bulunamadı: ${dbPath}`);
  let mod: { DatabaseSync: new (p: string, o?: { readOnly?: boolean }) => SqliteDb };
  try {
    mod = (await import("node:sqlite")) as unknown as typeof mod;
  } catch (err) {
    throw new Error(
      `node:sqlite yüklenemedi (Node 22.5+ gerekir; 22.13 öncesinde --experimental-sqlite): ${err instanceof Error ? err.message : String(err)}`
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
