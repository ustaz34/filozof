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
| `packages/worker` | Cloudflare Worker, `ProjectBrainDO` (SQLite + Alarms + WebSocket Hibernation), 10 Remote MCP aracı (`createMcpHandler`), HTTP Hooks, Workers AI + Vectorize ortak hafıza. |
| `packages/cli` | Evrensel CLI (`init`, `worktree`, `status`, `handoff`, `resume`, `land`, `config-sync`). |
| `packages/dashboard` | Hafif, canlı WebSocket "Mission Control" izleme ve hafıza düzenleme arayüzü. |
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

# Veya zaten canlı bir Worker'ınız varsa sadece bağlamak için:
agent-brain setup --url https://agent-brain-worker.<alt-alan-adiniz>.workers.dev --api-key <BRAIN_API_KEY>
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

# 2. Canlı aktif oturumları, sembol radarını ve iniş kuyruğunu gör
agent-brain status

# 3. Hesap limiti dolduğunda veya makine değiştirirken kesintisiz devir (handoff)
agent-brain handoff auth-refactor --goal "OAuth yenileme akışı" --next "Token testini ekle"

# 4. Başka oturum/makineden tam kaldığın satırdan devral
agent-brain resume auth-refactor --apply-patch

# 5. PR'sız paralel şerit testi + 30sn atomik Landing Token + main'e push
agent-brain land
```

---

## Güvenlik Notları

* **Cloudflare Secrets (Kod İçi Sızıntı Yok):** `BRAIN_API_KEY` ve `DASHBOARD_TOKEN` yalnızca Cloudflare Secret olarak saklanır; Worker içinde Web Crypto `SHA-256` + `timingSafeEqual` ile zamanlama saldırılarına karşı korumalı doğrulanır.
* **İzin Verilen Alan Adları (Allowed Domains / Network Policies):** Bulut kodlama ajanlarında (ör. Claude Code Cloud) egress kurallarına yalnızca kendi `https://agent-brain-worker.<alt-alan-adiniz>.workers.dev` adresinizi ekleyin.
* **Proje İzolasyonu:** Her `projectId`, `env.PROJECT_BRAIN.getByName(projectId)` üzerinden tamamen izole kendi SQLite Durable Object örneğine ve Vectorize `projectId` meta veri filtresine sahiptir.
* **Gözlemlenebilirlik:** `wrangler.jsonc` içinde `observability.enabled` ve `observability.traces.enabled` aktiftir.

## Lisans

MIT
