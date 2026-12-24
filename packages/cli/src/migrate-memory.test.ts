import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { memoryCandidatesFromNote, parseMemoryCandidatesFromMarkdown } from "@agent-brain/shared";
import { encodeClaudeProjectDir, memoryNoteTitle, prepareMemoryMarkdown } from "./claude-config.js";

const CLI_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");

function write(root: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

function setupRepo(): { base: string; repo: string; home: string; env: NodeJS.ProcessEnv } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ab-mig-"));
  const repo = path.join(base, "Projects", "acme web_shop");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  write(repo, ".agent-brain.json", JSON.stringify({ projectId: "shop", workerUrl: "https://brain.test", lanes: [{ id: "core", paths: ["**"], testCommand: "true", mode: "serial" }] }));
  const home = path.join(base, "home");
  fs.mkdirSync(home);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, BRAIN_API_KEY: "x" };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CLAUDE_CODE_REMOTE_MEMORY_DIR;
  return { base, repo, home, env };
}

describe("migrate-memory (#43)", () => {
  it("Claude Code klasör kodlaması: [^a-zA-Z0-9] → '-', küçük harfe çevirmez, baştaki '-' kalır", () => {
    assert.equal(encodeClaudeProjectDir("/home/user"), "-home-user");
    assert.equal(encodeClaudeProjectDir("C:\\Users\\Alice\\acme.web"), "C--Users-Alice-acme-web");
    assert.equal(encodeClaudeProjectDir("/tmp/Projects/acme web_shop"), "-tmp-Projects-acme-web-shop");
    assert.equal(encodeClaudeProjectDir("/x/sözleşme"), "-x-s-zle-me");
  });

  it("frontmatter ve MEMORY.md dizin satırları aday olmaz", () => {
    const fm = prepareMemoryMarkdown("---\nname: x\ndescription: kısa açıklama burada\n---\n- Gerçek kural: migration'lar geriye dönük olmalı\n", "a.md");
    assert.ok(!fm.includes("description"));
    assert.ok(fm.includes("Gerçek kural"));
    const idx = prepareMemoryMarkdown("# Index\n- [Ödeme akışı](odeme.md) — iyzico ayrıntıları\n- Ayrı bir not, bağlantı değil ve yeterince uzun\n", "MEMORY.md");
    assert.ok(!idx.includes("odeme.md"));
    assert.ok(idx.includes("Ayrı bir not"));
  });

  const texts = (md: string, title = "") => parseMemoryCandidatesFromMarkdown(md, "x.md", title).map((c) => c.content);

  it("bir madde devam satırları, alt maddeleri ve kod parçasıyla tek kayıttır", () => {
    assert.deepEqual(
      texts("## Yayın\n- Göçü önce uygula, sonra fonksiyonu yayınla;\n  tersinde eski şema hata verir\n  - geri alma: aynı sıranın tersi\n  ```sh\n  # yayın\n  npm run yayin\n  ```\n- İkinci kural tek başına durur\n"),
      [
        "[Yayın] Göçü önce uygula, sonra fonksiyonu yayınla; tersinde eski şema hata verir\n- geri alma: aynı sıranın tersi\n  ```sh\n  # yayın\n  npm run yayin\n  ```",
        "[Yayın] İkinci kural tek başına durur"
      ]
    );
  });

  it("giriş cümlesi listenin her maddesine, 'Neden' paragrafı anlattığı bloğa yapışır; yalnız bağlantı olan satır kayıt olmaz", () => {
    assert.deepEqual(texts("Yayından önce şunlar koşar:\n\n- tip denetimi bütün paketlerde\n- birim testleri\n\nBu listeye madde eklemek için ekipten iki kişinin onayı gerekir.\n\n**Neden:** bir kez atlandı.\n\nİlgili: [[baska-not]]\n"), [
      "Yayından önce şunlar koşar: tip denetimi bütün paketlerde",
      "Yayından önce şunlar koşar: birim testleri",
      "Bu listeye madde eklemek için ekipten iki kişinin onayı gerekir.\n**Neden:** bir kez atlandı.\nİlgili: [[baska-not]]"
    ]);
    assert.deepEqual(texts("([[baska-not]])\n\nBkz. [öteki](a.md)\n"), []);
    // nothing is lost when the odd line comes first or last
    assert.deepEqual(texts("**Neden:** önce gelen etiket\n\n- asıl kural burada yazıyor\n"), ["**Neden:** önce gelen etiket\nasıl kural burada yazıyor"]);
    assert.deepEqual(texts("Tek başına kalan giriş cümlesi:\n"), ["Tek başına kalan giriş cümlesi:"]);
  });

  it("tek konulu not bölünmez; uzunu bölünür ve her parça konusunu taşır; hassas satır notun kalanını düşürmez", () => {
    const raw = (body: string) => `---\nname: odeme\ndescription: "Webhook imzası"\n---\n${body}`;
    assert.equal(memoryNoteTitle(raw("x")), "Webhook imzası");
    assert.equal(memoryNoteTitle(`---\ndescription: "\\"düzeltme\\" yasak"\n---\n`), '"düzeltme" yasak');
    assert.equal(memoryNoteTitle("---\nname: ad\ndescription: >\n  uzun\n---\nx"), "ad");
    assert.equal(memoryNoteTitle("# Başlık\n"), "");
    const note = (body: string) => memoryCandidatesFromNote(prepareMemoryMarkdown(raw(body), "odeme.md"), "odeme.md", memoryNoteTitle(raw(body)));
    const short = "İmza her zaman doğrulanır.\n\n**Why:** sahte istek geldi.\n\n## Nasıl\n- anahtar ortamdan okunur";
    assert.deepEqual(note(short).map((c) => c.content), [`[Webhook imzası] ${short}`]);
    const long = note(`## Nasıl\n${Array.from({ length: 40 }, (_, i) => `- ${i}. adım: ${"imza doğrulama ayrıntısı ".repeat(4)}`).join("\n")}`);
    assert.equal(long.length, 40);
    assert.ok(long.every((c) => c.content.startsWith("[Webhook imzası › Nasıl] ")));
    const key = ["ghp", "a1B2".repeat(9)].join("_");
    assert.deepEqual(note(`- anahtar ${key} ile denendi\n- imza her zaman doğrulanır`).map((c) => c.rejectedReason === null), [false, true]);
  });

  it("'bugün' bir hata (bug) değildir", () => {
    const category = (text: string) => parseMemoryCandidatesFromMarkdown(`- ${text}\n`)[0]!.category;
    assert.equal(category("Bugün karar verildi, yapi böyle kalıyor"), "architecture");
    assert.equal(category("Known bug in the date parser"), "pitfall");
    assert.equal(category("Public API stays stable"), "contract");
  });

  it("CLAUDE_CONFIG_DIR + doğru kodlanmış proje klasörü + alt klasörler okunur (dry-run)", () => {
    const { base, repo, home, env } = setupRepo();
    try {
      const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: repo, encoding: "utf8" }).trim();
      const profile = path.join(base, "profil-iki");
      const mem = path.join(profile, "projects", encodeClaudeProjectDir(path.resolve(top)), "memory");
      write(mem, "MEMORY.md", "- [Ödeme](odeme.md) — iyzico dizin satırı\n");
      write(mem, "odeme.md", "---\nname: odeme\ndescription: frontmatter açıklaması\ntype: project\n---\n- İyzico webhook imzası her zaman doğrulanır\n");
      write(mem, "alt/derin.md", "- Derin klasördeki kalıcı bilgi korunmalı\n");
      // a neighbouring project's folder must never be mixed in
      write(home, `.claude/projects/${encodeClaudeProjectDir(path.resolve(top) + "-eski")}/memory/komsu.md`, "- Komşu projenin notu okunmamalı\n");
      // The old encoding (lower-cased, leading '-' stripped) must not be what we rely on. A Windows root has no
      // leading "-", so there it differs only in case: NTFS opens it as this project's own folder.
      write(home, `.claude/projects/${encodeClaudeProjectDir(path.resolve(top)).toLowerCase().replace(/^-+/, "")}/memory/eski.md`, "- Eski kodlamayla adlandırılmış klasördeki not\n");

      const res = spawnSync(process.execPath, [CLI_BIN, "migrate-memory", "--dry-run"], {
        cwd: repo,
        env: { ...env, CLAUDE_CONFIG_DIR: profile },
        encoding: "utf8"
      });
      assert.equal(res.status, 0, res.stderr + res.stdout);
      assert.match(res.stdout, /İyzico webhook imzası/);
      assert.match(res.stdout, /Derin klasördeki/);
      // the description says what the note is about: it heads the record, and is not one of its own
      assert.match(res.stdout, /\(odeme\.md\) \[frontmatter açıklaması\] - İyzico webhook/);
      assert.doesNotMatch(res.stdout, /dizin satırı/);
      assert.doesNotMatch(res.stdout, /Komşu projenin notu/);
      assert.equal(/Eski kodlamayla/.test(res.stdout), process.platform === "win32", res.stdout);
      assert.match(res.stdout, /--dry-run aktif/);

      // --from with a directory is recursive and relative to where the command was typed
      const sub = path.join(repo, "src");
      fs.mkdirSync(sub);
      write(base, "dis/a/b/c.md", "- Elle verilen klasördeki iç içe not\n");
      const fromRes = spawnSync(process.execPath, [CLI_BIN, "migrate-memory", "--dry-run", "--from", path.relative(sub, path.join(base, "dis"))], {
        cwd: sub,
        env,
        encoding: "utf8"
      });
      assert.equal(fromRes.status, 0, fromRes.stderr + fromRes.stdout);
      assert.match(fromRes.stdout, /iç içe not/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("--from-beyin: Ortak Beyin'den yalnız kalıcı bilgi (karar/uyarı/bilgi, çözülmüş takılma) alınır, veritabanı değişmez", async () => {
    const { base, repo, env } = setupRepo();
    try {
      const { DatabaseSync } = (await import("node:sqlite")) as unknown as {
        DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
      };
      const dbPath = path.join(base, "beyin.db");
      const db = new DatabaseSync(dbPath);
      // Schema copied from Ortak Beyin's scripts/beyin/db.mjs (SEMA_V1, relevant tables)
      db.exec(`
CREATE TABLE oturum (oturum_id TEXT PRIMARY KEY, ad TEXT, pid INTEGER, cwd TEXT, ilk_gorulme TEXT NOT NULL, son_gorulme TEXT NOT NULL, ana_gorev TEXT);
CREATE TABLE bulgu (
  id INTEGER PRIMARY KEY, gorev_id INTEGER, alan TEXT,
  hedef_alanlar TEXT NOT NULL DEFAULT '[]',
  tur TEXT NOT NULL CHECK (tur IN ('bilgi','uyari','karar','soru','etki','duyuru')),
  metin TEXT NOT NULL, kaynak TEXT, yazan TEXT NOT NULL, olusturma TEXT NOT NULL);
CREATE TABLE takilma (
  id INTEGER PRIMARY KEY, alan TEXT, skill TEXT, denedim TEXT NOT NULL, bekledim TEXT NOT NULL,
  oldu TEXT NOT NULL, duzeltir TEXT, yazan TEXT NOT NULL, olusturma TEXT NOT NULL,
  durum TEXT NOT NULL DEFAULT 'yeni' CHECK (durum IN ('yeni','incelendi','cozuldu','reddedildi')), grup TEXT);
INSERT INTO oturum VALUES ('s1','oturum adı',1,'/x','t','t',NULL);
INSERT INTO bulgu (alan,tur,metin,kaynak,yazan,olusturma) VALUES
  ('para','karar','Komisyon oranı yalnız komisyon_kilidi tablosundan okunur','DEVIR-x.md','s1','t'),
  ('para','uyari','iyzico sandbox webhookları tekrar gönderir; idempotent anahtar şart',NULL,'s1','t'),
  ('kimlik','soru','Bu alanı kim devralacak, bilen var mı acaba?',NULL,'s1','t'),
  ('sistem','duyuru','Yarın 10:00da bakım var, herkes dalını itsin',NULL,'s1','t');
INSERT INTO takilma (alan,skill,denedim,bekledim,oldu,duzeltir,yazan,olusturma,durum) VALUES
  ('sistem','deno','deno check','temiz','node_modules yeniden kuruldu','--node-modules-dir=none kullan','s1','t','cozuldu'),
  ('sistem',NULL,'npm test','yeşil','kırmızı',NULL,'s1','t','yeni');
`);
      db.close();
      const before = fs.readFileSync(dbPath);

      const res = spawnSync(process.execPath, [CLI_BIN, "migrate-memory", "--dry-run", "--from-beyin", dbPath], {
        cwd: repo,
        env,
        encoding: "utf8"
      });
      assert.equal(res.status, 0, res.stderr + res.stdout);
      assert.match(res.stdout, /\[architecture\].*Ortak Beyin karar · para.*komisyon_kilidi/);
      assert.match(res.stdout, /\[pitfall\].*idempotent anahtar/);
      assert.match(res.stdout, /\[pitfall\].*Çözüm: --node-modules-dir=none kullan/);
      assert.doesNotMatch(res.stdout, /devralacak/);
      assert.doesNotMatch(res.stdout, /bakım var/);
      assert.doesNotMatch(res.stdout, /npm test/);
      assert.doesNotMatch(res.stdout, /oturum adı/);
      assert.match(res.stdout, /Temiz aday {2}: 3/);
      assert.ok(before.equals(fs.readFileSync(dbPath)), "beyin.db değişmemeli");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
