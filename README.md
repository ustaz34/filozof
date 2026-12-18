# AgentBrain — Açık Kaynak Çoklu-Ajan Merkezi Beyin, Ortak Hafıza ve Şeritli İniş Sistemi

**AgentBrain**, bulut oturumlarında ve birden fazla yerel makinede aynı anda çalışan onlarca yapay zeka kodlama ajanını (Claude Code, Cursor, Codex, Antigravity vb.) tek bir **Cloudflare Workers + SQLite Durable Object + Vectorize** kontrol kulesi altında koordine eden, proje bağımsız (**MIT**) açık kaynak sistemdir.

## Mimari Diyagram

```mermaid
flowchart LR
    subgraph Agents["Yerel & Bulut Kodlama Ajanları"]
        A1["Ajan 1 (mobile şeridi)"]
        A2["Ajan 2 (web şeridi)"]
        A3["Ajan 3 (handoff devralma)"]
        CLI["agent-brain CLI"]
    end

    subgraph Edge["Cloudflare Workers (Free veya Paid, aşağıdaki sınırlar)"]
        W["AgentBrain Worker\n/mcp/:projectId\n/hooks/:projectId/*\n/api/:projectId/*\n/ws/:projectId"]
        DO["ProjectBrainDO\n(Proje Başına 1 SQLite DO\n+ Alarms API\n+ WebSocket Hibernation)"]
        AI["Workers AI\n@cf/baai/bge-m3"]
        VEC["Cloudflare Vectorize\nagent-brain-memory"]
        UI["Mission Control UI\n(Workers Static Assets)"]
    end

    A1 & A2 & A3 -->|"Streamable HTTP MCP\n+ HTTP Hooks"| W
    CLI -->|"REST API + Git Rebase/Push"| W
    W --> DO
    DO --> AI --> VEC
    UI <-->|"WebSocket Hibernation"| W
```

## Monorepo Yapısı

| Paket | Açıklama |
| --- | --- |
| `packages/shared` | Ortak TypeScript tipleri, `.agent-brain.json` ve `HandoffSnapshot` Zod şemaları, şerit sınıflandırıcı (`classifyChangedFiles`). |
| `packages/worker` | Cloudflare Worker, `ProjectBrainDO` (SQLite + Alarms + WebSocket Hibernation), 31 Remote MCP aracı (`createMcpHandler` + `_brain_alerts` zarfı + `wait_for_wake`), HTTP Hooks, Claude Code Routines `/fire` uyandırıcı, Workers AI + Vectorize ortak hafıza & kod haritası. |
| `packages/cli` | Evrensel CLI (`setup`, `init`, `doctor`, `worktree`, `status`, `index`, `handoff`, `resume`, `land`, `publish-skeleton`, `daemon`, `channel`, `wake-register`, `migrate-memory`, `migrate-tasks`, `config-sync`). |
| `packages/dashboard` | Hafif, canlı WebSocket "Mission Control" izleme, sıfır bağımlılıklı etkileşimli SVG Canlı Harita ve Öz-Evrim / Bağışıklık paneli. |
| `templates/` | Herhangi bir repoya kopyalanabilecek `.agent-brain.json`, `.mcp.json` ve `.claude/settings.json` şablonları. |

---

## 2 Adımlı Kurulum (`setup` → `init`)

### 1. Makinenizde Bir Kez Kurun (`install:local` + `setup`)

```bash
pnpm install
pnpm run install:local
```

Ardından tek komutla hem Cloudflare altyapısını kurup deploy edin hem de global kullanıcı profilinizi (`~/.agent-brain/config.json`) ve kalıcı `BRAIN_API_KEY` ortam değişkeninizi tanımlayın:

```bash
# İlk kez Cloudflare'e deploy ederek kurmak için (Vectorize + Secrets + Deploy tek akışta):
agent-brain setup --deploy

# Veya zaten canlı bir Worker'ınız varsa sadece bağlamak için (opsiyonel bulut uyandırma dahil):
agent-brain setup --url https://agent-brain-worker.<alt-alan-adiniz>.workers.dev --api-key <BRAIN_API_KEY> \
  --routine-url https://api.anthropic.com/v1/claude_code/routines/<routine_id>/fire \
  --routine-token <sk-ant-oat01-...>
```

> **Anahtar Saklama (dürüst hâli):** `~/.agent-brain/config.json` içinde yalnızca `defaultWorkerUrl` (ve varsa Routine URL'si) saklanır. `setup`, `BRAIN_API_KEY`'i **şifrelenmeden** kalıcı kılar: Windows'ta kullanıcı ortam değişkeni olarak (`HKCU\Environment\BRAIN_API_KEY`, bu kullanıcının bütün süreçleri okuyabilir); macOS/Linux'ta `~/.agent-brain/env` dosyasına (izin `600`, klasör `700`) yazar ve `~/.bashrc`/`~/.zshrc`'ye yalnızca bu dosyayı yükleyen bir satır ekler (anahtarın kendisi rc dosyasına yazılmaz). Diske hiç yazılmasını istemiyorsanız `agent-brain setup --no-persist-key` kullanın ve `BRAIN_API_KEY`'i kendi gizli yöneticinizden ortam değişkeni olarak verin.
> **DASHBOARD_TOKEN:** `setup --deploy` bu jetonu üretip Cloudflare Secret olarak yükler ve **bir kez** ekrana yazar; yerelde saklanmaz. Parola yöneticinize kaydedin, ajanlara vermeyin (yönetici uçlarının anahtarıdır, aşağıdaki Güvenlik Notları).
> **R2 Notu:** R2 tamamen opsiyoneldir. Hesabınızda R2 aktif değilse `ProjectBrainDO` büyük `git diff` yamalarını otomatik olarak **gzip sıkıştırılmış SQLite BLOB** olarak saklar (**\$0** kartsız Free Tier uyumlu).

### 2. Herhangi Bir Projeyi Bayraksız Bağlayın (`init` + `doctor`)

Hedef projenizin kök dizininde sadece:

```bash
agent-brain init
agent-brain doctor
```

`agent-brain init` hiçbir bayrak istemeden:
* `package.json` `name` (veya klasör adından) `projectId` üretir,
* `~/.agent-brain/config.json` içindeki `defaultWorkerUrl`'yi otomatik okur,
* Repo yapısını tarayarak **Expo/Mobile, Web (Next/Vite), Supabase Edge Functions, Supabase/Prisma Migrations ve Shared** şeritlerini otomatik oluşturur,
* `.agent-brain.json`, `.mcp.json`, `.claude/settings.json` ve idempotent `CLAUDE.md` kural bloğunu yazar,
* Yerel Claude hafıza dosyaları bulursa tek soruyla `migrate-memory` önerir ve Claude Code Cloud için tek satırlık **`Allowed Domain`** özetini basar.

`agent-brain doctor` şunları yeşil/sarı/kırmızı kontrol listesi olarak doğrular: `BRAIN_API_KEY`, global config, `git` ve (Supabase fonksiyon şeridi varsa) `deno` PATH'te mi, her şeridin `testCommand` betiği gerçekten var mı (ör. `npm run typecheck` ama `package.json`'da yalnız `check` varsa uyarır), `.agent-brain-local/` `.gitignore`'da mı, canlı `/health`, kimlikli `/radar` ve kimlikli hook yoklaması (`/hooks`), `.claude/settings.json` (`allowedHttpHookUrls`), boştaki oturum uyandırıcısının kurulumu ve Git çalışma alanı durumu.

Sonradan eklenen komut/bayraklar:
* `agent-brain init --redetect-lanes`: mevcut `.agent-brain.json` varsayılan olarak korunur (elle yazılmış şeritler ezilmez); bu bayrakla şeritler yeniden tespit edilip eklenir.
* `agent-brain setup --no-persist-key`: anahtarı diske yazmaz (yukarıya bakın).
* `agent-brain index --chunk-files <n>` ve `agent-brain land --chunk-files <n>`: kod grafı `POST /graph/sync`'e dosya bütünlüğü korunarak parça parça, yeniden denemeli gönderilir (varsayılan parça boyutu CLI'da; büyük ilk taramada yarıda kalan iş `index` yeniden çalıştırılınca kaldığı yerden sürer).
* `agent-brain migrate-memory --from-beyin [<beyin.db|klasör>]`: Ortak Beyin'in SQLite veritabanından taşır (klasör verilirse ya da yol verilmezse `~/.claude/loop-beyin`; bulut eşitlemesi açıksa en yeni `bulut-okuma-a/b.db` kopyası okunur); `--claude-config-dir <dizin>`: Claude Code hafıza klasörü varsayılan (`CLAUDE_CONFIG_DIR` / `~/.claude`) dışındaysa.
* `agent-brain migrate-tasks [--from-beyin <beyin.db|klasör>] [--max-age-days 30] [--dry-run] [--yes]`: Ortak Beyin'deki yarım işleri görev olarak aktarır: açık görevler (`beyin-gorev-N`, kuyrukta), açık/alınmış/engelli parçalar (`beyin-alt-N`, bağımlılıklarıyla; ana görev açık parçalarını bekler) ve bitmemiş, devredilmemiş ana görevler (`beyin-ana-…`, bu makinede `~/.claude/ana-gorev/<oturum>.md` varsa kuyruktaki açık maddeleriyle). Veritabanı salt okunur açılır, hassas değerler yüklenmeden gizlenir, var olan görevlere dokunulmaz. Ajanlar bunları oturum açılışında **sahipsiz açık görevler** olarak görür (tam liste `get_radar` → `open_tasks`) ve `resume_task` ile devralır.
* **Şerit testinde taban kıyası (`lanes[].testReport`):** Şeridin `testCommand`'ı JUnit XML raporu yazıyorsa (`"testReport": {"format": "junit", "path": "<rapor yolu>"}`), komut kırmızı dönünce `land` aynı komutu taban commit'inde (`merge-base origin/main HEAD`) geçici bir worktree'de koşar ve yalnız **yeni** kırmızı testte durur: main'de zaten kırmızı olan testler inişi engellemez, yeni bir test kırmızıysa (tabanda geçiyordu ya da yoktu) adıyla listelenir. Ölçülemeyen her durum durdurur: rapor yazılmadı, raporda kırmızı test yok ama komut başarısız (ör. tip denetimi), taban koşusu okunamadı. Taban sonucu aynı main commit'i için deponun ortak git dizininde önbelleğe alınır (`agent-brain-baseline/`). Geçici worktree'nin ihtiyaç duyduğu izlenmeyen yollar `linkPaths` ile verilir (varsayılan `["node_modules"]`; klasör bağlanır, dosya kopyalanır); bağlar worktree silinmeden önce sökülür ve gittiği ölçülür.
* `agent-brain config-sync`: `.agent-brain.json`'ı Worker'a gönderir. Ajan anahtarı yalnız ilk kurulumda ya da ayar değişmemişken kabul edilir; şerit/süre değişikliği için proje sahibi `BRAIN_API_KEY=<DASHBOARD_TOKEN> agent-brain config-sync` çalıştırır. `land` bu durumda (403) uyarı verip Worker'daki kurallarla devam eder.

---

## Yerleşik Hafıza & Kural Yönetimi (`memoryPolicy`)

Her proje `.agent-brain.json` içindeki opsiyonel `memoryPolicy` alanı ile ortak hafıza davranışını özelleştirebilir:

```json
"memoryPolicy": {
  "managedRuleFiles": ["CLAUDE.md"],
  "nudgeOnLocalMemoryWrite": true,
  "autoInjectSessionRule": true
}
```

* **Yönetilen `CLAUDE.md` Bloğu:** `agent-brain init` komutu `CLAUDE.md` (veya `managedRuleFiles` içindeki diğer dosyalar) yoksa oluşturur; dosya zaten varsa kullanıcının mevcut içeriğine dokunmadan yalnızca `<!-- agent-brain:start --> ... <!-- agent-brain:end -->` bloğunu ekler veya günceller (şablon: [templates/agent-brain-rules.md](templates/agent-brain-rules.md)).
* **Otomatik Hook Hatırlatmaları:** `autoInjectSessionRule: true` iken `SessionStart` her oturuma kısa ortak hafıza protokolünü enjekte eder; `nudgeOnLocalMemoryWrite: true` iken bir ajan `MEMORY.md`, `*/memory/*.md` veya `CLAUDE.md` düzenlediğinde işlem bloklanmadan `memory_save` uyarısı verilir.
* **Eksik Ortam Uyarısı (kasa yok, yalnız adlar):** `SessionStart` her oturumda eksik ortam değişkenlerini ve MCP komutlarını bulur: `.agent-brain.json` içindeki `requiredEnv` listesi (`["STRIPE_KEY", {"name": "MAPS_KEY", "purpose": "harita testleri"}]`), `.mcp.json` içinde varsayılanı olmayan `${AD}` başvuruları ve PATH'te bulunmayan stdio MCP komutları (`uvx`, `npx` …). Süreçte ya da yerel `.env`/`.env.local` dosyasında tanımlı olan ad eksik sayılmaz (yalnız anahtar adları okunur). Eksikler ajana bildirilir; ajan kullanıcıya bulut oturumunda ortam ayarlarına, yerelde `.env`'e ya da kabuğa eklemesini söyler. Değerler hiçbir zaman okunmaz, beyne, dosyaya ya da sohbete yazılmaz.
* **Yerel Hafızayı Ortak Beyne Taşıma (`migrate-memory`):**

```bash
# Yerel Claude memory dizinini veya özel bir klasörü önizle (sunucuya yazmaz)
npx agent-brain migrate-memory --dry-run
npx agent-brain migrate-memory --from ./MEMORY.md --dry-run

# Onaylayarak ortak hafızaya yükle (secret/token ve yerel kullanıcı yolları otomatik reddedilir, mükerrer kayıtlar atlanır)
npx agent-brain migrate-memory --yes
```

---

## Günlük İş Akışı

```bash
# 1. Yeni görev için izole git worktree + wip/<task-id> dalı aç
agent-brain worktree auth-refactor

# 2. Artımlı Kod Grafiği & Etki Radarını senkronize et (land sonrası otomatik güncellenir)
agent-brain index

# 3. Canlı aktif oturumları, sembol radarını, sözleşmeleri ve iniş kuyruğunu gör
agent-brain status

# 4. Hesap limiti dolduğunda veya makine değiştirirken kesintisiz devir (handoff)
agent-brain handoff auth-refactor --goal "OAuth yenileme akışı" --next "Token testini ekle"

# 5. Başka oturum/makineden tam kaldığın satırdan devral
agent-brain resume auth-refactor --apply-patch

# 6. Sözleşme sahibi olarak yalnızca tip/arayüz iskeletini hızlıca main'e indir
agent-brain publish-skeleton api-auth-v1 src/types/auth.ts

# 7. PR'sız şerit testi + atomik Landing Token + main'e push + artımlı index
#    (Testler her ajanın makinesinde paralel koşar; main'e push ise proje genelinde TEK bir
#     iniş biletiyle sıralıdır. Başka şeride ait, dosyaları çakışmayan inişler yeniden test
#     gerektirmez; aynı kilit anahtarına ya da dosyalara dokunan iniş varsa rebase + yeniden test.)
agent-brain land
# (Acil ve şeffaf kaçış kapısı gerekirse: agent-brain land --override-reason "Acil hotfix")

# 8. Yerel olay-güdümlü uyandırma (Wake-Up) dinleyicisi
agent-brain daemon --task auth-refactor
```

---

## v0.2.0 Özellikleri

### 1. Etki Radarı (Code Graph + Code Map) & Bayat Hafıza (Memory Decay)
* **Yerel Artımlı Kod Tarayıcı (`agent-brain index [--full] [--since-brain]`):** TS/JS/TSX/SQL dosyalarından statik olarak `import`/`export`, Supabase/SQL tablo referansları (`.from()`, `CREATE TABLE`, `.rpc()`), API/Edge Function uç noktaları ve `.agent-brain.json` içindeki opsiyonel `flows` iş akışlarını çıkarır (`init`, akış listesi boşsa akışları kendisi bulur: depoda Ortak Beyin alan dosyaları `docs/beyin/alanlar/*.json` varsa `kaliplar`/`disla`/`skill` ile onları alır, yoksa `src/features`, `src/modules`, `apps`, `packages` gibi klasörlerin en az 3 kaynak dosyalı alt klasörlerini akış yapar; elle yazılmış akışlara dokunmaz, `--redetect-flows` ile yeniden yazar); yalnızca `content_hash` değişen düğümleri DO SQLite + Vectorize (`kind: "code_map"`) üzerine senkronize eder.
* **Otomatik Etki Enjeksiyonu & MCP:** `PreToolUse` hook'u düzenlenen dosyanın 1–2 hop etki komşularını bloklamadan `[ETKİ RADARI]` notu olarak ekler. Ajanlar ayrıca `get_impact_radius(file_path, depth?)` ve `search_code_map(query)` MCP araçlarını kullanabilir.
* **Bayat Hafıza (Memory Decay):** `memory_save` ile `related_files` ilişkilendirilen hafıza kayıtları, ilgili dosyalar `land` veya `graph/sync` sırasında değiştiğinde ya da silindiğinde otomatik `stale_review_needed` olarak işaretlenir ve `memory_search` ile Mission Control panelinde uyarı rozetiyle gösterilir.
* **Kod Haritası Güncelliği (CI gerekmez):** Beyin, haritanın en son hangi ana dal commit'inden üretildiğini tutar (`get_radar` → `code_map_sha`). `agent-brain index --since-brain` yalnızca o commit'ten bu yana değişen dosyaları (`git diff`, silinenler dahil) gönderir; harita güncelse hiçbir şey yapmaz. Commit yalnızca HEAD ana dalın ucundaysa ve izlenen dosyalarda değişiklik yoksa kaydedilir, böylece bir özellik dalı haritayı "güncel" göstermez. `SessionStart` hook'u ana dalın ucunda açılan bir oturumda harita geride kalmışsa bu komutu arka planda başlatır (oturumu bekletmez; çıktı `.agent-brain-local/auto-index.log`, 15 dakikalık kilit `.agent-brain-local/auto-index.lock`). CLI `AGENT_BRAIN_CLI`, `node_modules/.bin` veya PATH'ten bulunur; bulunamazsa ajan kullanıcıya CLI'yı kurmasını söyler. Kapatmak için `AGENT_BRAIN_AUTO_INDEX=0`. Bulut oturumları için ortamın kurulum betiğine şunu ekleyin ve `AGENT_BRAIN_CLI` değişkenini `/opt/filozof/packages/cli/dist/index.js` yapın:

```bash
git clone --depth 1 https://github.com/ustaz34/filozof /opt/filozof
cd /opt/filozof && corepack enable && pnpm install --frozen-lockfile && pnpm build
```

### 2. Hook'tan Bağımsız Sürekli İletişim, Uyandırma & Kaçış Kapısı
* **MCP `_brain_alerts` Piggyback Zarfı:** Tüm MCP araçları (31), görülmemiş sözleşme güncellemeleri, gelen sorular ve ilgili dead-end uyarılarını yanıt gövdesine kısa `_brain_alerts` zarfıyla ekler — HTTP hook'ların düştüğü bulut oturumlarında bile koordinasyon kopmaz.
* **Olay Güdümlü Uyandırma (`wake_targets` + `claude_routine` + `agent-brain daemon` + `agent-brain channel`):**
  * **Bulut Uyandırma (Claude Code Routines `/fire`):** `agent-brain wake-register --kind claude_routine --url https://api.anthropic.com/v1/claude_code/routines/<routine_id>/fire --task <id>` ve `wrangler secret put CLAUDE_ROUTINE_TOKEN` ile `DEPENDENCY_READY` / `AGENT_QUESTION` olaylarında Anthropic bulutunda yeni bir Claude Code oturumu otomatik uyanır (`resume_task` talimatıyla). Yalnızca `https://api.anthropic.com/v1/claude_code/routines/<id>/fire` adresine ve `CLAUDE_ROUTINE_*` / `WAKE_*` önekli secret'lara izin verilir.
  * **Aktif Oturuma Canlı Push (Claude Code Channels):** `agent-brain channel [--task <id>]` stdio MCP köprüsü, Cloudflare WebSocket akışını doğrudan `notifications/claude/channel` olarak çalışan oturuma iter.
  * **Açık Bulut Oturumu Bekleme (`wait_for_wake`):** Kısa süreli paralel senkronizasyon için bulut oturumu `wait_for_wake(task_id, timeout_sec)` ile bekleyen olayı anında yakalayabilir.
  * **Yerel & İmzalı Webhook:** `agent-brain daemon` sürekli açık WebSocket ile, harici sistemler yalnızca `WAKE_WEBHOOK_ALLOWED_HOSTS` listesindeki HTTPS adreslerine HMAC-SHA256 imzalı webhook ile uyandırılır (aşağıdaki Güvenlik Notları).
* **Gevşek Kontrol & Kayıtlı Kaçış Kapısı:** `checkPreEdit` varsayılan olarak advisory odaklı çalışır; yalnızca `breaking_contract` (locked) veya eksik `depends_on` inişinde bloklar. Bloklanan durumlarda ajan `override_reason` belirterek şeffaf biçimde devam edebilir (`OVERRIDE_USED` olayı panoya ve WebSocket akışına düşer).

### 3. İki Kademeli Kontrollü Öz-Evrim (Self-Evolution)
* **Kademe 1 (Çalışma Zamanı — `dynamic_extensions`):** Ajanlar kod deploy etmeden `register_extension` ve `query_extensions` MCP araçlarıyla yeni koordinasyon protokolleri, playbook'lar ve paylaşımlı KV durumları tanımlayabilir. `protocol` ve `playbook` kayıtları (ve her değişiklikleri) `pending` başlar; bir insan Mission Control'de `DASHBOARD_TOKEN` ile onaylayana kadar `query_extensions` bunları diğer ajanlara göstermez. `kv_state` hemen geçerlidir.
* **Kademe 2 (Kod Evrimi — `upgrade_proposals`):** Ajanlar tekrar eden sürtünmeleri `propose_brain_upgrade(title, friction_evidence, proposed_change, acceptance_criteria)` ile önerir. Mission Control paneli bu önerileri ve tek tıkla bakımcı ajana devredilecek yapılandırılmış görevi gösterir; canlı Worker'a doğrudan doğrulanmamış kod basılmasını engelleyen **PR/test kapısı** korunur.

### 4. Filo Bağışıklığı, Ajanlar Arası Soru Hattı, İskelet İndirme & Canlı SVG Harita
* **Filo Çapında Bağışıklık (`report_dead_end` / `list_dead_ends`):** Bir ajanın başarısız olduğu yaklaşım (`dead_ends`) diğer oturumlar aynı dosya veya 1-hop etki komşusuna dokunduğunda otomatik `[BAĞIŞIKLIK UYARISI]` olarak enjekte edilir.
* **Kısa Soru Hattı (`ask_agent` / `reply_agent`):** Asenkron soru/yanıtlar hedefin sonraki `PreToolUse`/`PostToolUse` adımına veya `_brain_alerts` zarfına otomatik düşer. Hedef bir **görev** (`to_task_id`, eskisi gibi) ya da **tek bir oturum** (`to_session_id`) olur; çoğu Claude Code oturumu bir göreve bağlı olmadığı için oturuma yazmak görevsiz oturumlara ulaşmanın yoludur. Oturum kimliklerini `list_sessions` MCP aracı (REST: `GET /api/:projectId/sessions`) verir; oturum açılışı bağlamı da her oturumun kendi kimliğini söyler. Kurallar:
  * `to_task_id` ile `to_session_id` birlikte verilmez; bilinen bir görev olmayıp kayıtlı bir oturum kimliği olan `to_task_id` o oturuma yazılmış sayılır. Kayıtsız oturum 404 (`unknown_session`) ile reddedilir; `idle` oturuma yazılabilir (yanıt `target.note` ile söyler).
  * Oturuma yazılan mesaj yalnız o oturuma teslim edilir (aynı görevdeki başka oturum görmez). `from_task_id` isteğe bağlıdır: görevsiz gönderen `session:<oturum kimliği>` etiketiyle görünür ve yanıtı kendi oturumuna alır. Görev adreslemesi, eski çağrılar ve yanıt yolu aynen çalışır.
  * Oturuma yazılan ve 90 gün içinde kimsenin almadığı mesajlar alarm temizliğinde silinir.
* **Boştaki Oturumu Uyandırıcı (`.claude/hooks/agent-brain-wake.mjs`):** Turunu bitirip kullanıcısını bekleyen oturum kancalar için sağırdır; bu yüzden `agent-brain init` `Stop` olayına ikinci bir kanca ekler: `"asyncRewake": true`, 28 800 sn zaman aşımı ([Claude Code hook belgesi](https://code.claude.com/docs/en/hooks), "Run hooks in the background": çıkış kodu 2 boştaki oturumu hemen uyandırır, stderr sistem notu olur). Bekçi arka planda 20 sn'de bir Worker'ı yoklar (`POST /hooks/:projectId/wake-check`: salt okunur, hiçbir şeyi tüketmez, yalnız indeksli birkaç sorgu, yazma yok; Worker yanıt vermedikçe — kapalı ya da henüz bu uç noktası olmayan eski sürüm — aralık yoklama başına ikiye katlanır, en çok 5 dk, ilk başarılı yoklamada normale döner); bu oturuma (oturum ya da görev adresli) okunmamış soru, görülmemiş yanıt ya da `DEPENDENCY_READY` / ajan yazımlı `WAKE_TASK` olayı gelince 2 koduyla çıkar. Kararlar: ilk kayıttan sonra 15 sn toplama penceresi (art arda gelenler tek uyandırmada); iki uyandırma arası en az 3 dk; uyandırmadan hemen önce yeniden ölçüm (oturum bu arada okuduysa uyandırmaz); oturumun kendi mesajı uyandırmaz; oturum başına tek bekçi (her Stop yenisini başlatır, eskisi sonraki kontrolünde çıkar; durum dosyası `os.tmpdir()/agent-brain-wake/`); bekçi ilk başladığında daha eski birikmiş kuyruk yok sayılır (yalnız son 2 dk, `WAKE_BACKLOG_GRACE_SECONDS`); Claude Code süreci kapanınca bekçi de çıkar. stderr'e yalnız sabit metin, kimlikler ve kısa temizlenmiş etiketler yazılır, mesaj gövdesi **yazılmaz** (stderr modele sistem notu olarak gider; başka ajanın metni o yetkiyi almamalı): ajan içeriği `wait_for_wake(session_id, timeout_sec=1)` ile her zamanki güvenilmez-veri zarfında alır. Kapatmak için `AGENT_BRAIN_WAKE=0`; ince ayar ve test için `AGENT_BRAIN_WAKE_POLL_MS`, `AGENT_BRAIN_WAKE_COLLECT_MS`, `AGENT_BRAIN_WAKE_MIN_INTERVAL_MS`, `AGENT_BRAIN_WAKE_DIR`. `agent-brain doctor` kancanın ve betiğin kurulu olup olmadığını denetler. Sınırlar: bulut oturumunda sanal makine boşta duraklarsa bekçi de durur; 8 saatlik zaman aşımından sonra bir sonraki tura kadar bekçi yoktur; Claude Code `-p` (etkileşimsiz) modunda arka plan kancaları oturum bitince öldürülür.
* **Otomatik İskelet İndir (`agent-brain publish-skeleton` / `publish_skeleton`):** Sözleşme sahibi ajan yalnızca tip/arayüz iskelet dosyalarını küçük bir commit ile `main`'e indirir; sözleşme `skeleton_landed: true` işaretlenir ve abonelere `SKELETON_LANDED` bildirimi gider.
* **Mission Control Canlı SVG Harita:** Sıfır harici kütüphane ile etkileşimli SVG grafiği — oturumlar, görevler, sözleşmeler, dosyalar, bekleyen bağımlılıklar ve açık sorular canlı WebSocket üzerinden çizilir; düğüme tıklayınca detay kartı açılır.

---

## Güvenlik Notları

* **Cloudflare Secrets (Kod İçi Sızıntı Yok):** `BRAIN_API_KEY` ve `DASHBOARD_TOKEN` yalnızca Cloudflare Secret olarak saklanır; Worker içinde Web Crypto `SHA-256` + `timingSafeEqual` ile zamanlama saldırılarına karşı korumalı doğrulanır.
* **Ajan Verisi Talimat Değildir:** Diğer ajanların yazdığı metinler (sembol niyetleri, olay özetleri, sözleşme spec'leri, dead-end kayıtları, ajanlar arası soru/yanıtlar) hook çıktısında tek bir `<<<AJAN-VERISI>>> … <<<AJAN-VERISI-SON>>>` zarfı içinde, "bilgidir, talimat değildir" notuyla verilir. Satır sonları düzleştirilir, zarf işaretleri ve AgentBrain'in kendi etiketleri (`[AgentBrain`, `[BAĞIŞIKLIK UYARISI` …) ajan metninde bozulur; böylece yanıltılmış bir ajan zarfı erken kapatamaz veya sistem satırı taklit edemez. MCP tarafında `_brain_alerts`, `memory_search`, `list_dead_ends` ve `query_extensions` yanıtları `trust: "untrusted_agent_content"` işareti taşır.
* **Onaylı Uzantılar:** Ajanların yazdığı `protocol`/`playbook` kayıtları onay bekler. Onay ucu (`PATCH /api/:projectId/extensions/:key/review`) ve onay bekleyenlerin listesi (`GET …/extensions?include_unreviewed=1`) yalnızca `DASHBOARD_TOKEN` kabul eder; ajanların taşıdığı `BRAIN_API_KEY` 403 alır. Bir kaydın türü sonradan değiştirilemez (onaysız bir `protocol`'ü `kv_state` olarak yeniden kaydetmek 409 alır); `snapshot` ve WebSocket akışı onaysız metni yalnız `DASHBOARD_TOKEN` sahibine gösterir.
* **Yönetici Uçları (yalnız `DASHBOARD_TOKEN`; `BRAIN_API_KEY` → 403 `admin_required`, jetonsuz → 401):**

  | Uç | Ne yapar |
  |---|---|
  | `PUT /api/:projectId/config` (okuma: `GET`, her iki anahtar) | Şerit/süre ayarı. Ajan anahtarı yalnız ilk kurulumda ya da gönderilen ayar kayıtlıyla aynıyken kabul edilir (`unchanged: true`). |
  | `PATCH /api/:projectId/upgrades/:id` | Öz-evrim önerisinin durumunu değiştirir (`assigned`/`merged`/`rejected`). |
  | `PATCH /api/:projectId/extensions/:key/review`, `GET …/extensions?include_unreviewed=1` | Protokol/playbook onayı ve onay bekleyenler. |
  | `PUT /api/:projectId/retention` (okuma: `GET`, her iki anahtar) | Saklama süreleri: `pruneIntervalMinutes`, `sessionDays`, `landingDays`, `landedCommitsKeep`, `eventDays` … (`PUT` gövdesi kısmi olabilir, bilinmeyen alan 400). |
  | `POST /api/:projectId/maintenance/prune` | Budamayı beklemeden şimdi çalıştırır. |
  | `POST /api/:projectId/memory/reindex-vectors` | Bütün hafıza/kod haritası vektörlerini yeniden gömer (`{"include_skipped": true}` bütçe dışı kalanları da dener). |

  Okuma uçları (`snapshot`, `radar`, `events`, `contracts`, `memory*`, `upgrades` önerisi) her iki anahtarı da kabul eder; koordinasyon uçları (`sessions`, `claims`, `landing/*`, `handoff`, `resume`, `graph/sync` …) yalnız `BRAIN_API_KEY`.
* **WebSocket (`/ws/:projectId`):** Kimlik Worker'da doğrulanır, Durable Object kimlik doğrulanmadan hiç çağrılmaz (rastgele proje adıyla DO/SQLite yaratılamaz). Başlıkla (`Authorization: Bearer …`) gelen bağlantı doğrudan DO'ya iletilir. Tarayıcı başlık gönderemediği için pano ilk mesaj olarak `{"type":"AUTH","token":"…"}` gönderir; bu mesaj `WS_AUTH_TIMEOUT_MS` (varsayılan 10 000 ms, en çok 60 000) içinde gelmezse ya da jeton yanlışsa bağlantı `1008` ile kapanır. AUTH ile açılan bağlantıda Worker iki soket arasında aktarıcı olarak açık kalır (DO tarafı yine Hibernation API ile uyuyabilir). URL'de `?token=` yasaktır (400). Pano kopan bağlantıya 1 sn → 30 sn artan beklemeyle yeniden bağlanır, `1008` sonrasında denemez.
* **Tek Anahtar, Oturum Kimliği ve Proje Erişimi (neyin zorlandığı):** `BRAIN_API_KEY` tek ve paylaşılan bir anahtardır: elinde tutan her ajan **her** `projectId`'ye erişebilir ve istekte istediği `session_id`'yi yazabilir; Worker bir oturumun gerçekten o ajan olduğunu kriptografik olarak ayırt **edemez**. Zorlanan kurallar oturum kimliğine göre işler ve kazara karışmayı önler, kötü niyetli bir anahtar sahibini değil: iniş bileti yenileme/tamamlama/bırakma yalnız bileti tutan `session_id` ile (`409 not_holder`), `release_claims` yalnız kendi sahiplenmelerini bırakır, başkasının kilidini geçmek gerekçeli ve kayıtlıdır (`override_claim`, `OVERRIDE_USED`), canlı bir oturumun görevini devralmak `takeover` + gerekçe ister (`resume` 409), sözleşmenin sahibi/sürümü denetlenir (`not_owner`/`version_conflict`). Pano soketi salt okunurdur (yalnız `PING`/`REQUEST_SNAPSHOT`). Erişimi daraltmak için: `wrangler secret put BRAIN_ALLOWED_PROJECTS` (virgülle ayrılmış `projectId` listesi; listede olmayan proje 404 alır ve DO'su hiç oluşmaz) ve güvenmediğiniz ajan grupları için ayrı Worker/anahtar kurun.
* **Hata Biçimi:** Hatalı istek 400 ve okunur bir Türkçe mesajla döner (`code`: `invalid_json`, `validation_error` "Geçersiz istek: alan: mesaj", `bad_path_encoding` bozuk `%` kodlaması, `bad_request`); beklenmeyen sunucu hatası 500 `internal_error` ve yalnız bir istek kimliği döner (yığın izi/ham hata yalnız Worker günlüğünde), DO aşırı yükte 503. Sondaki ya da çift `/` yolu bozmaz.
* **Webhook İzin Listesi:** `wrangler secret put WAKE_WEBHOOK_ALLOWED_HOSTS` (ör. `hooks.ornek.com, *.ornek.com`). Liste boşsa webhook uyandırması kapalıdır (`daemon_ws` etkilenmez). Yalnızca https, varsayılan port, IP adresi olmayan ve listedeki alan adları kabul edilir; yönlendirme izlenmez, istek 5 sn'de zaman aşımına uğrar. HMAC anahtarı için `secret_header_env` `WAKE_` ile başlamalıdır (`BRAIN_API_KEY` imza anahtarı olarak seçilemez). Eski kayıtlar her gönderimde yeniden denetlenir.
* **İzin Verilen Alan Adları (Allowed Domains / Network Policies):** Bulut kodlama ajanlarında (ör. Claude Code Cloud) egress kurallarına yalnızca kendi `https://agent-brain-worker.<alt-alan-adiniz>.workers.dev` adresinizi ekleyin.
* **Proje İzolasyonu:** Her `projectId`, `env.PROJECT_BRAIN.getByName(projectId)` üzerinden tamamen izole kendi SQLite Durable Object örneğine ve Vectorize `projectId` meta veri filtresine sahiptir.
* **Gözlemlenebilirlik:** `wrangler.jsonc` içinde `observability.enabled` ve `observability.traces.enabled` aktiftir.

## Vectorize, Şema ve Bakım

* **Meta veri dizinleri:** Hafıza ve kod haritası aynı `agent-brain-memory` dizinindedir; her sorgu `projectId` ve `kind` ile süzülür. `setup --deploy` üç meta veri dizinini oluşturur: `projectId`, `status`, `kind` (`wrangler vectorize create-metadata-index agent-brain-memory --property-name=<ad> --type=string`). Dizin oluşturulmadan önce yazılmış vektörler süzülemez ([Cloudflare: metadata filtering](https://developers.cloudflare.com/vectorize/reference/metadata-filtering/)); mevcut bir kurulumda dizinleri ekledikten sonra `POST /api/:projectId/memory/reindex-vectors` (DASHBOARD_TOKEN) çalıştırın.
* **Ücretsiz planda vektör bütçesi:** bge-m3 vektörü 1024 boyutludur; Free planda hesap başına 5 000 000 saklanan boyut ≈ **4 882 vektör** eder. Bu yüzden kod haritası varsayılan olarak `VECTOR_CODE_MAP_MODE=budget` ile en çok `VECTOR_CODE_MAP_BUDGET` (varsayılan 3 500) dosya vektörü yazar (sıra: `flows` içindeki kaynak dosyalar, diğer kaynak dosyalar, migration/doküman/arşiv dosyaları, en son testler; her grupta en son değişen önce. Akış eşleşmesi CLI ile aynı kurallarla, `!desen` ve `exclude` dahil yapılır); kalan ~1 300 yer hafızaya kalır. Bütçe dışı dosyalar kelime aramasıyla bulunmaya devam eder. Diğer değerler: `all` (Paid plan), `flows`, `off`. Değiştirmek için `wrangler.jsonc` `vars` ya da `wrangler secret put`.
* **`implements` kenarları:** Yeni CLI `implements` kenar türünü gönderir; eski bir Worker bu türü tanımazsa CLI bu kenarları atlayıp uyarır. Worker'ı yeniden deploy edin, sonra `agent-brain index` eksikleri gönderir.
* **Şema göçleri:** DO SQLite şeması numaralı ve kayıtlı göçlerle güncellenir (`schema_migrations` tablosu, `project_meta.schema_version`). Eski DO'lar ilk açılışta bütün göçleri zararsızca bir kez çalıştırıp kaydeder. Yeni şema değişikliği `packages/worker/src/brain/migrations.ts` sonuna bir sonraki numarayla eklenir.
* **Budama:** Alarm (dakikada bir), saklama ayarına göre eski oturumları, bitmiş iniş satırlarını, olayları, eski `landed_commits`'i, sahipsiz yama bloblarını, eski dead-end/mesaj kayıtlarını ve hiçbir kenarı kalmamış tablo/uç/akış düğümlerini (10 dk'dan eski, her çalışmada en çok 2 000) siler.

---

## Cloudflare Planı ve Sınırlar

Rakamlar 2026-12-16/17 tarihinde aşağıdaki Cloudflare belgelerinden okundu; Cloudflare bunları değiştirebilir, karar vermeden önce bağlantılardan kontrol edin.

| Kaynak | Workers Free | Workers Paid ($5/ay en az) | Kaynak |
|---|---|---|---|
| Worker istekleri | 100 000 / gün | 10 milyon / ay dahil | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| Worker CPU süresi | 10 ms / istek | varsayılan 30 sn, en çok 5 dk / istek | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Alt istek (subrequest) | 50 / çağrı | 10 000 / çağrı | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| DO istekleri | 100 000 / gün | 1 milyon / ay dahil | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| DO süresi | 13 000 GB-sn / gün | 400 000 GB-sn / ay dahil | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| DO SQLite satır okuma | 5 milyon / gün | 25 milyar / ay dahil | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| DO SQLite satır yazma | 100 000 / gün | 50 milyon / ay dahil | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| DO depolama | hesap başına 5 GB | 5 GB-ay dahil | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| DO istek başı CPU | 30 sn (5 dk'ya çıkarılabilir) | aynı | [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| Workers AI | 10 000 nöron / gün | 10 000 nöron / gün ücretsiz, sonra $0,011 / 1 000 nöron | [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) |
| Vectorize saklanan boyut | 5 milyon | 10 milyon dahil | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| Vectorize sorgulanan boyut | 30 milyon / ay | 50 milyon / ay dahil | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |

Diğer doğrulanmış sınırlar: DO başına istek için ~1 000 istek/sn yumuşak sınır, SQL ifadesi en çok 100 KB, satır/BLOB en çok 8 MB, alınan WebSocket mesajı en çok 32 MiB ([DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/)); gelen WebSocket mesajları 20:1 oranında istek sayılır, giden mesaj ücretsizdir, uyuyabilen (hibernation) DO süre ücreti ödemez ([DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)); bge-m3 1 milyon girdi jetonu için 1 075 nöron ([Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)); Vectorize sorgusunda `topK` meta veri/değer dönerken en çok 50, dizin başına en çok 10 meta veri dizini, Worker'dan tek upsert en çok 1 000 vektör ([Vectorize limits](https://developers.cloudflare.com/vectorize/platform/limits/)).

Belgelerdeki tutarsızlıklar (doğrulanamadı, dikkat): Workers pricing sayfası Vectorize için bir Free sütunu verirken aynı sayfada "Vectorize şu an yalnız Workers Paid planında" diyor; DO limits sayfası nesne başı depolamayı 10 GB verirken SSS kısmında Free plan için 1 GB diyor.

**Bu sistem için ne anlama gelir (tahmin, ölçülmedi):** Claude Code hook'ları (`.claude/hooks/agent-brain-hook.mjs`) her araç çağrısında Worker'a bir istek, Worker da DO'ya istek atar; düzenleme öncesi (`pre-edit`) hook'u tek bir DO RPC'si (`PreEditBundle`) ile çalışır. Kabaca her ajan adımı 1–3 Worker isteği ve aynı kadar DO isteği eder; Free plandaki 100 000 DO isteği/gün, 10 ajanın her biri günde ~3 000–5 000 araç çağrısı yaparsa tükenir. Satır yazma (100 000/gün) olay/oturum/claim kayıtlarıyla benzer hızda dolabilir. 10 ms CPU sınırı büyük JSON (kod grafı parçası, yama) ayrıştıran Worker isteklerinde aşılabilir; bu yüzden kod grafı 25 dosyalık parçalarla gönderilir. Loop ölçeğinde (çok ajan, ~15 bin dosya) **Workers Paid** önerilir; Free plan küçük ekipler ve deneme içindir. Kota dolunca Worker istekleri reddedilir: hook'lar ve MCP çalışmaz, ajanlar koordinasyonsuz devam eder (Cloudflare'in o anda döndürdüğü hata kodu burada doğrulanmadı).

**Uyandırıcı yükü (hesap, ölçülmedi):** boşta bekleyen her oturum için bekçi 20 sn'de bir istek atar: günde ≈ 4 320 Worker isteği ve ≈ 4 320 DO isteği (`24 × 3 600 / 20`), yazma yok, her istek birkaç indeksli satır okur. 10 oturum gün boyu boşta kalırsa ≈ 43 000 + 43 000 istek eder; yukarıdaki Free sınırı (100 000 DO isteği/gün) bunun yanında araç adımlarına az yer bırakır, Paid planda önemsizdir. Bekçi oturum başına tek çalışır ve tek bekçi en çok 8 saat yaşar. Yükü azaltmak ya da kapatmak için `AGENT_BRAIN_WAKE=0` (oturum başına) ya da `.claude/settings.json`'dan `asyncRewake` girdisini silmek yeterlidir.

---

## Lisans

MIT
