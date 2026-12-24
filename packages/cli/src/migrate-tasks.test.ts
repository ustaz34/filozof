import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAnaGorevFile, readBeyinTasks, resolveBeyinDbPath } from "./beyin-import.js";

// Built from parts so the repository never holds a token-shaped literal (push protection).
const FAKE_TOKEN = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
const CLI_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");

// Schema copied from Ortak Beyin's scripts/beyin/db.mjs (SEMA_V1 gorev/alt_gorev, SEMA_V2 ana_gorev).
const SCHEMA = `
CREATE TABLE gorev (
  id INTEGER PRIMARY KEY, tur TEXT NOT NULL CHECK (tur IN ('ortak','tekil')),
  baslik TEXT NOT NULL, aciklama TEXT, bitis_olcutu TEXT, koordinator TEXT NOT NULL,
  durum TEXT NOT NULL CHECK (durum IN ('taslak','acik','birlestiriliyor','bitti','iptal')),
  oncelik INTEGER NOT NULL DEFAULT 2, olusturma TEXT NOT NULL, guncelleme TEXT NOT NULL,
  kapanis TEXT, cikti TEXT);
CREATE TABLE alt_gorev (
  id INTEGER PRIMARY KEY, gorev_id INTEGER NOT NULL REFERENCES gorev(id),
  alan TEXT NOT NULL, baslik TEXT NOT NULL, ayrinti TEXT,
  bagimli TEXT NOT NULL DEFAULT '[]',
  durum TEXT NOT NULL CHECK (durum IN ('acik','alindi','engelli','inmis','iptal')),
  sahip TEXT, revizyon INTEGER NOT NULL DEFAULT 0, notu TEXT,
  olusturma TEXT NOT NULL, guncelleme TEXT NOT NULL);
CREATE TABLE ana_gorev (
  oturum_id TEXT PRIMARY KEY, alanlar TEXT NOT NULL DEFAULT '[]', gorev TEXT, durum TEXT, bitti INTEGER NOT NULL DEFAULT 0,
  dosya TEXT, kuyruk_acik INTEGER NOT NULL DEFAULT 0, kuyruk_toplam INTEGER NOT NULL DEFAULT 0,
  ilk_gorulme TEXT NOT NULL, guncelleme TEXT NOT NULL, bitis TEXT, devralan TEXT, devir_zaman TEXT);
`;

async function makeBeyin(dir: string): Promise<string> {
  const { DatabaseSync } = (await import("node:sqlite")) as unknown as {
    DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
  };
  const anaFile = path.join(dir, "ana-gorev-s-live.md");
  fs.writeFileSync(
    anaFile,
    "# Kargo eklentisi\nKullanıcı: kargo takibini panele ekle.\n\n## Kuyruk\n- Takip numarası alanı\n- ✅ Şema eklendi\n- API çağrısı → beyin #9\n  - alt satır sayılmaz\n- [not] sadece not\n- Hata mesajları\n\n## Notlar\n- bu sayılmaz\n"
  );
  const dbPath = path.join(dir, "beyin.db");
  const db = new DatabaseSync(dbPath);
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 90 * 86_400_000).toISOString();
  db.exec(SCHEMA);
  db.exec(`
INSERT INTO gorev VALUES (1,'ortak','Ödeme akışı yenileme','iyzico iade akışı','iade testleri yeşil','s0','acik',1,'${now}','${now}',NULL,NULL);
INSERT INTO gorev VALUES (2,'tekil','Bitmiş iş','x',NULL,'s0','bitti',2,'${now}','${now}','${now}','ok');
INSERT INTO gorev VALUES (3,'tekil','Taslak fikir',NULL,NULL,'s0','taslak',2,'${now}','${now}',NULL,NULL);
INSERT INTO alt_gorev VALUES (10,1,'para','İade servisi',NULL,'[]','inmis','s1',1,NULL,'${now}','${now}');
INSERT INTO alt_gorev VALUES (11,1,'para','İade webhook','anahtar: ${FAKE_TOKEN}','[10]','alindi','s2',1,NULL,'${now}','${now}');
INSERT INTO alt_gorev VALUES (12,1,'panel','İade ekranı',NULL,'[11]','engelli','s3',2,'tasarım bekleniyor','${now}','${now}');
INSERT INTO alt_gorev VALUES (20,2,'x','Bitmiş görevin parçası',NULL,'[]','acik',NULL,0,NULL,'${now}','${now}');
INSERT INTO ana_gorev VALUES ('s-live-123456789','["kargo"]','Kargo eklentisi','sürüyor',0,'${anaFile.replace(/'/g, "''")}',2,4,'${now}','${now}',NULL,NULL,NULL);
INSERT INTO ana_gorev VALUES ('s-old','[]','Çok eski iş',NULL,0,NULL,0,0,'${old}','${old}',NULL,NULL,NULL);
INSERT INTO ana_gorev VALUES ('s-done','[]','Bitti',NULL,1,NULL,0,0,'${now}','${now}',NULL,NULL,NULL);
INSERT INTO ana_gorev VALUES ('s-taken','[]','Devralındı',NULL,0,NULL,0,0,'${now}','${now}',NULL,'s9','${now}');
`);
  db.close();
  return dbPath;
}

describe("migrate-tasks (Ortak Beyin yarım işleri)", () => {
  it("ana görev dosyası: yalnız Kuyruk'taki açık üst düzey maddeler", () => {
    const p = parseAnaGorevFile("# Başlık\nmetin\n\n## Kuyruk\n- a\n- ✅ b\n- c → beyin #3\n1. d\n## Son\n- e\n");
    assert.equal(p.body, "# Başlık\nmetin");
    assert.deepEqual(p.openItems, ["a", "d"]);
  });

  it("açık görev/parça/ana görev aday olur; bitmiş, devralınmış ve eski olanlar olmaz; gizli değer gizlenir", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-tasks-"));
    try {
      const dbPath = await makeBeyin(dir);
      const before = fs.readFileSync(dbPath);
      const tasks = await readBeyinTasks(dbPath);
      const byId = new Map(tasks.map((t) => [t.task_id, t]));
      assert.deepEqual(
        [...byId.keys()].sort(),
        ["beyin-alt-11", "beyin-alt-12", "beyin-ana-s-live-12345", "beyin-gorev-1", "beyin-gorev-3"]
      );
      const g1 = byId.get("beyin-gorev-1")!;
      assert.equal(g1.status, "queued");
      assert.deepEqual(g1.depends_on, ["beyin-alt-11", "beyin-alt-12"]);
      assert.match(g1.goal, /Bitiş ölçütü: iade testleri yeşil/);
      assert.match(g1.goal, /#10 \(para\) İade servisi — inmis/);
      const a11 = byId.get("beyin-alt-11")!;
      assert.equal(a11.status, "paused");
      assert.deepEqual(a11.depends_on, []); // #10 already landed
      assert.doesNotMatch(a11.goal, /ghp_/);
      assert.ok(a11.redacted.length > 0);
      const a12 = byId.get("beyin-alt-12")!;
      assert.deepEqual(a12.depends_on, ["beyin-alt-11"]);
      assert.match(a12.next_action, /engelliydi \(tasarım bekleniyor\)/);
      assert.match(byId.get("beyin-gorev-3")!.next_action, /taslak/);
      const ana = byId.get("beyin-ana-s-live-12345")!;
      assert.equal(ana.status, "paused");
      assert.equal(ana.title, "Kargo eklentisi");
      assert.match(ana.next_action, /- Takip numarası alanı\n- Hata mesajları$/);
      assert.match(ana.goal, /kargo takibini panele ekle/);
      assert.ok(before.equals(fs.readFileSync(dbPath)), "beyin.db değişmemeli");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("klasör verilince bulut kipinin en yeni okuma kopyası seçilir", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-tasks-dir-"));
    try {
      assert.equal(resolveBeyinDbPath(dir), path.join(dir, "beyin.db"));
      fs.writeFileSync(path.join(dir, "beyin.db"), "");
      fs.writeFileSync(path.join(dir, "bulut-okuma-a.db"), "");
      fs.writeFileSync(path.join(dir, "bulut-okuma-b.db"), "");
      const later = new Date(Date.now() + 5000);
      fs.utimesSync(path.join(dir, "bulut-okuma-b.db"), later, later);
      assert.equal(resolveBeyinDbPath(dir), path.join(dir, "bulut-okuma-b.db"));
      assert.equal(resolveBeyinDbPath(path.join(dir, "beyin.db")), path.join(dir, "beyin.db"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--yes: parçalar önce, if_absent ile gönderilir; var olan görev atlanır", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ab-tasks-cli-"));
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += String(c)));
      req.on("end", () => {
        const body = JSON.parse(data || "{}") as Record<string, unknown>;
        posts.push({ url: req.url ?? "", body });
        res.setHeader("Content-Type", "application/json");
        const skipped = body.task_id === "beyin-gorev-3";
        res.end(JSON.stringify({ task: { task_id: body.task_id }, patch_ref: null, ...(skipped ? { skipped: true } : {}) }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const repo = path.join(base, "repo");
      fs.mkdirSync(repo);
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
      fs.writeFileSync(
        path.join(repo, ".agent-brain.json"),
        JSON.stringify({ projectId: "shop", workerUrl: url, lanes: [{ id: "core", paths: ["**"], testCommand: "true", mode: "serial" }] })
      );
      const beyinDir = path.join(base, "loop-beyin");
      fs.mkdirSync(beyinDir);
      await makeBeyin(beyinDir);
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: base, USERPROFILE: base, BRAIN_API_KEY: "abk_test", AGENT_BRAIN_URL: url, LOOP_BEYIN_DIR: beyinDir };
      const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [CLI_BIN, "migrate-tasks", "--yes"], { cwd: repo, env });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => (stdout += String(c)));
        child.stderr.on("data", (c) => (stderr += String(c)));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      assert.equal(out.code, 0, out.stderr + out.stdout);
      assert.match(out.stdout, /4 görev aktarıldı, 1 görev zaten vardı/);
      const ids = posts.map((p) => p.body.task_id);
      assert.equal(posts.length, 5);
      assert.ok(posts.every((p) => p.url === "/api/shop/handoff" && p.body.if_absent === true));
      assert.ok(ids.indexOf("beyin-alt-11") < ids.indexOf("beyin-alt-12"));
      assert.ok(ids.indexOf("beyin-alt-12") < ids.indexOf("beyin-gorev-1"));
      const g1 = posts.find((p) => p.body.task_id === "beyin-gorev-1")!.body;
      assert.deepEqual(g1.depends_on, ["beyin-alt-11", "beyin-alt-12"]);
      const snap = g1.snapshot as { current_cursor: { phase: string }; workspace_ref: { base_main_sha: string } };
      assert.equal(snap.current_cursor.phase, "planning");
      assert.ok(snap.workspace_ref.base_main_sha.length > 0);
      assert.ok(!JSON.stringify(posts).includes(FAKE_TOKEN));
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
