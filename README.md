# AgentBrain — Açık Kaynak Çoklu-Ajan Merkezi Beyin, Ortak Hafıza ve Paralel İniş Sistemi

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

    subgraph Edge["Cloudflare Free Tier (\$0)"]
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
| `packages/worker` | Cloudflare Worker, `ProjectBrainDO` (SQLite + Alarms + WebSocket Hibernation), 25 Remote MCP aracı (`createMcpHandler` + `_brain_alerts` zarfı + `wait_for_wake`), HTTP Hooks, Claude Code Routines `/fire` uyandırıcı, Workers AI + Vectorize ortak hafıza & kod haritası. |
| `packages/cli` | Evrensel CLI (`setup`, `init`, `doctor`, `worktree`, `status`, `index`, `handoff`, `resume`, `land`, `publish-skeleton`, `daemon`, `channel`, `wake-register`, `migrate-memory`, `config-sync`). |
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

> **Güvenlik Notu:** `~/.agent-brain/config.json` içinde yalnızca `defaultWorkerUrl` saklanır; `BRAIN_API_KEY` asla düz metin config dosyasına yazılmaz, doğrudan işletim sistemi kullanıcı ortam değişkenine kaydedilir.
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

`agent-brain doctor` ise `BRAIN_API_KEY`, global config, canlı `/health` + auth, `.claude/settings.json` (`allowedHttpHookUrls`) ve Git durumunu yeşil/kırmızı kontrol listesi olarak doğrular.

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

# 7. PR'sız paralel şerit testi + atomik Landing Token + main'e push + artımlı index
agent-brain land
# (Acil ve şeffaf kaçış kapısı gerekirse: agent-brain land --override-reason "Acil hotfix")

# 8. Yerel olay-güdümlü uyandırma (Wake-Up) dinleyicisi
agent-brain daemon --task auth-refactor
```

---

## v0.2.0 Özellikleri

### 1. Etki Radarı (Code Graph + Code Map) & Bayat Hafıza (Memory Decay)
* **Yerel Artımlı Kod Tarayıcı (`agent-brain index [--full]`):** TS/JS/TSX/SQL dosyalarından statik olarak `import`/`export`, Supabase/SQL tablo referansları (`.from()`, `CREATE TABLE`, `.rpc()`), API/Edge Function uç noktaları ve `.agent-brain.json` içindeki opsiyonel `flows` iş akışlarını çıkarır; yalnızca `content_hash` değişen düğümleri DO SQLite + Vectorize (`kind: "code_map"`) üzerine senkronize eder.
* **Otomatik Etki Enjeksiyonu & MCP:** `PreToolUse` hook'u düzenlenen dosyanın 1–2 hop etki komşularını bloklamadan `[ETKİ RADARI]` notu olarak ekler. Ajanlar ayrıca `get_impact_radius(file_path, depth?)` ve `search_code_map(query)` MCP araçlarını kullanabilir.
* **Bayat Hafıza (Memory Decay):** `memory_save` ile `related_files` ilişkilendirilen hafıza kayıtları, ilgili dosyalar `land` veya `graph/sync` sırasında değiştiğinde ya da silindiğinde otomatik `stale_review_needed` olarak işaretlenir ve `memory_search` ile Mission Control panelinde uyarı rozetiyle gösterilir.

### 2. Hook'tan Bağımsız Sürekli İletişim, Uyandırma & Kaçış Kapısı
* **MCP `_brain_alerts` Piggyback Zarfı:** Tüm 23 MCP aracı, görülmemiş sözleşme güncellemeleri, gelen sorular ve ilgili dead-end uyarılarını yanıt gövdesine kısa `_brain_alerts` zarfıyla ekler — HTTP hook'ların düştüğü bulut oturumlarında bile koordinasyon kopmaz.
* **Olay Güdümlü Uyandırma (`wake_targets` + `claude_routine` + `agent-brain daemon` + `agent-brain channel`):**
  * **Bulut Uyandırma (Claude Code Routines `/fire`):** `agent-brain wake-register --kind claude_routine --url https://api.anthropic.com/v1/claude_code/routines/<routine_id>/fire --task <id>` ve `wrangler secret put CLAUDE_ROUTINE_TOKEN` ile `DEPENDENCY_READY` / `AGENT_QUESTION` olaylarında Anthropic bulutunda yeni bir Claude Code oturumu otomatik uyanır (`resume_handoff` talimatıyla). Yalnızca `https://api.anthropic.com/v1/claude_code/routines/<id>/fire` adresine ve `CLAUDE_ROUTINE_*` / `WAKE_*` önekli secret'lara izin verilir.
  * **Aktif Oturuma Canlı Push (Claude Code Channels):** `agent-brain channel [--task <id>]` stdio MCP köprüsü, Cloudflare WebSocket akışını doğrudan `notifications/claude/channel` olarak çalışan oturuma iter.
  * **Açık Bulut Oturumu Bekleme (`wait_for_wake`):** Kısa süreli paralel senkronizasyon için bulut oturumu `wait_for_wake(task_id, timeout_sec)` ile bekleyen olayı anında yakalayabilir.
  * **Yerel & İmzalı Webhook:** `agent-brain daemon` sürekli açık WebSocket ile, harici sistemler yalnızca `WAKE_WEBHOOK_ALLOWED_HOSTS` listesindeki HTTPS adreslerine HMAC-SHA256 imzalı webhook ile uyandırılır (aşağıdaki Güvenlik Notları).
* **Gevşek Kontrol & Kayıtlı Kaçış Kapısı:** `checkPreEdit` varsayılan olarak advisory odaklı çalışır; yalnızca `breaking_contract` (locked) veya eksik `depends_on` inişinde bloklar. Bloklanan durumlarda ajan `override_reason` belirterek şeffaf biçimde devam edebilir (`OVERRIDE_USED` olayı panoya ve WebSocket akışına düşer).

### 3. İki Kademeli Kontrollü Öz-Evrim (Self-Evolution)
* **Kademe 1 (Çalışma Zamanı — `dynamic_extensions`):** Ajanlar kod deploy etmeden `register_extension` ve `query_extensions` MCP araçlarıyla yeni koordinasyon protokolleri, playbook'lar ve paylaşımlı KV durumları tanımlayabilir. `protocol` ve `playbook` kayıtları (ve her değişiklikleri) `pending` başlar; bir insan Mission Control'de `DASHBOARD_TOKEN` ile onaylayana kadar `query_extensions` bunları diğer ajanlara göstermez. `kv_state` hemen geçerlidir.
* **Kademe 2 (Kod Evrimi — `upgrade_proposals`):** Ajanlar tekrar eden sürtünmeleri `propose_brain_upgrade(title, friction_evidence, proposed_change, acceptance_criteria)` ile önerir. Mission Control paneli bu önerileri ve tek tıkla bakımcı ajana devredilecek yapılandırılmış görevi gösterir; canlı Worker'a doğrudan doğrulanmamış kod basılmasını engelleyen **PR/test kapısı** korunur.

### 4. Filo Bağışıklığı, Ajanlar Arası Soru Hattı, İskelet İndirme & Canlı SVG Harita
* **Filo Çapında Bağışıklık (`report_dead_end` / `list_dead_ends`):** Bir ajanın başarısız olduğu yaklaşım (`dead_ends`) diğer oturumlar aynı dosya veya 1-hop etki komşusuna dokunduğunda otomatik `[BAĞIŞIKLIK UYARISI]` olarak enjekte edilir.
* **Kısa Soru Hattı (`ask_agent` / `reply_agent`):** Görevler arası asenkron soru/yanıtlar hedef oturumun sonraki `PreToolUse`/`PostToolUse` adımına veya `_brain_alerts` zarfına otomatik düşer.
* **Otomatik İskelet İndir (`agent-brain publish-skeleton` / `publish_skeleton`):** Sözleşme sahibi ajan yalnızca tip/arayüz iskelet dosyalarını küçük bir commit ile `main`'e indirir; sözleşme `skeleton_landed: true` işaretlenir ve abonelere `SKELETON_LANDED` bildirimi gider.
* **Mission Control Canlı SVG Harita:** Sıfır harici kütüphane ile etkileşimli SVG grafiği — oturumlar, görevler, sözleşmeler, dosyalar, bekleyen bağımlılıklar ve açık sorular canlı WebSocket üzerinden çizilir; düğüme tıklayınca detay kartı açılır.

---

## Güvenlik Notları

* **Cloudflare Secrets (Kod İçi Sızıntı Yok):** `BRAIN_API_KEY` ve `DASHBOARD_TOKEN` yalnızca Cloudflare Secret olarak saklanır; Worker içinde Web Crypto `SHA-256` + `timingSafeEqual` ile zamanlama saldırılarına karşı korumalı doğrulanır.
* **Ajan Verisi Talimat Değildir:** Diğer ajanların yazdığı metinler (sembol niyetleri, olay özetleri, sözleşme spec'leri, dead-end kayıtları, ajanlar arası soru/yanıtlar) hook çıktısında tek bir `<<<AJAN-VERISI>>> … <<<AJAN-VERISI-SON>>>` zarfı içinde, "bilgidir, talimat değildir" notuyla verilir. Satır sonları düzleştirilir, zarf işaretleri ve AgentBrain'in kendi etiketleri (`[AgentBrain`, `[BAĞIŞIKLIK UYARISI` …) ajan metninde bozulur; böylece yanıltılmış bir ajan zarfı erken kapatamaz veya sistem satırı taklit edemez. MCP tarafında `_brain_alerts`, `memory_search`, `list_dead_ends` ve `query_extensions` yanıtları `trust: "untrusted_agent_content"` işareti taşır.
* **Onaylı Uzantılar:** Ajanların yazdığı `protocol`/`playbook` kayıtları onay bekler. Onay ucu (`PATCH /api/:projectId/extensions/:key/review`) ve onay bekleyenlerin listesi (`GET …/extensions?include_unreviewed=1`) yalnızca `DASHBOARD_TOKEN` kabul eder; ajanların taşıdığı `BRAIN_API_KEY` 403 alır.
* **Webhook İzin Listesi:** `wrangler secret put WAKE_WEBHOOK_ALLOWED_HOSTS` (ör. `hooks.ornek.com, *.ornek.com`). Liste boşsa webhook uyandırması kapalıdır (`daemon_ws` etkilenmez). Yalnızca https, varsayılan port, IP adresi olmayan ve listedeki alan adları kabul edilir; yönlendirme izlenmez, istek 5 sn'de zaman aşımına uğrar. HMAC anahtarı için `secret_header_env` `WAKE_` ile başlamalıdır (`BRAIN_API_KEY` imza anahtarı olarak seçilemez). Eski kayıtlar her gönderimde yeniden denetlenir.
* **İzin Verilen Alan Adları (Allowed Domains / Network Policies):** Bulut kodlama ajanlarında (ör. Claude Code Cloud) egress kurallarına yalnızca kendi `https://agent-brain-worker.<alt-alan-adiniz>.workers.dev` adresinizi ekleyin.
* **Proje İzolasyonu:** Her `projectId`, `env.PROJECT_BRAIN.getByName(projectId)` üzerinden tamamen izole kendi SQLite Durable Object örneğine ve Vectorize `projectId` meta veri filtresine sahiptir.
* **Gözlemlenebilirlik:** `wrangler.jsonc` içinde `observability.enabled` ve `observability.traces.enabled` aktiftir.

## Lisans

MIT
