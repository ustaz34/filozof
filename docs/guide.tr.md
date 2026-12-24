# Trunkmates kılavuzu

[Ana sayfa](../README.tr.md) · [English](../README.md)

Her özelliğin, ayarın ve kapatma anahtarının anlatımı. Kısa tanıtım ve kurulum ana sayfadadır. Dosya, MCP sunucusu, Worker ve ortam değişkeni adları `agent-brain` olarak kaldı; `agent-brain` komutu da `trunkmates` ile aynı işi yapar.

**Trunkmates**, bulut oturumlarında ve birden fazla yerel makinede aynı anda çalışan onlarca yapay zeka kodlama ajanını (Claude Code, Cursor, Codex, Antigravity vb.) tek bir **Cloudflare Workers + SQLite Durable Object + Vectorize** kontrol kulesi altında koordine eden, proje bağımsız (**MIT**) açık kaynak sistemdir.

## Mimari Diyagram

```mermaid
flowchart LR
    subgraph Agents["Yerel & Bulut Kodlama Ajanları"]
        A1["Ajan 1 (mobile şeridi)"]
        A2["Ajan 2 (web şeridi)"]
        A3["Ajan 3 (handoff devralma)"]
        CLI["trunkmates CLI"]
    end

    subgraph Edge["Cloudflare Workers (Free veya Paid, aşağıdaki sınırlar)"]
        W["Trunkmates Worker\n/mcp/:projectId\n/hooks/:projectId/*\n/api/:projectId/*\n/ws/:projectId"]
        DO["ProjectBrainDO\n(Proje Başına 1 SQLite DO\n+ Alarms API\n+ WebSocket Hibernation)"]
        AI["Workers AI\n@cf/baai/bge-m3"]
        VEC["Cloudflare Vectorize\nagent-brain-memory"]
        UI["Pano\n(Workers Static Assets)"]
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
| `packages/worker` | Cloudflare Worker, `ProjectBrainDO` (SQLite + Alarms + WebSocket Hibernation), 34 Remote MCP aracı (`createMcpHandler` + `_brain_alerts` zarfı + `wait_for_wake`), HTTP Hooks, Claude Code Routines `/fire` uyandırıcı, Workers AI + Vectorize ortak hafıza & kod haritası. |
| `packages/cli` | Evrensel CLI (`setup`, `init`, `doctor`, `worktree`, `status`, `index`, `handoff`, `resume`, `land`, `publish-skeleton`, `daemon`, `channel`, `wake-register`, `migrate-memory`, `migrate-tasks`, `config-sync`). |
| `packages/dashboard` | Pano: canlı WebSocket ile çalışan oturumlar (fil sürüsü), inişler, hafıza, görevler, SVG canlı harita, sorular ve onaylar. Bağımlılığı yoktur, yazı tipi dahil dışarıdan dosya yüklemez. |
| `templates/` | `.agent-brain.json`, `.mcp.json` ve `CLAUDE.md` bloğu için örnekler. Kancaları ve ayarları `trunkmates init` yazar; elle kopyalamayın. |

---

## 2 Adımlı Kurulum (`setup` → `init`)

### 1. Makinenizde Bir Kez Kurun (`install:local` + `setup`)

**Gerekenler:** Node.js 22.19+, pnpm, git, Cloudflare hesabı. (Yalnız var olan bir beyne bağlanacak makinede Node 20 yeter; "yalnız etkilenen testler" 22.15 ister.)

```bash
pnpm install
pnpm run install:local     # pnpm "global bin" klasörü yok derse bir kez: pnpm setup, sonra yeni terminal
```

Her bilgisayarda ve bulut ortamının kurulum betiğinde ayrı kurulur: komut yoksa kod yedeği alınmaz, iniş yapılamaz (oturum açılışında söylenir). Güncellemek için bu klasörde `git pull` ve yeniden `pnpm run install:local`.

Ardından tek komutla hem Cloudflare altyapısını kurup deploy edin hem de global kullanıcı profilinizi (`~/.agent-brain/config.json`) ve kalıcı `BRAIN_API_KEY` ortam değişkeninizi tanımlayın:

```bash
# İlk kez Cloudflare'e deploy ederek kurmak için (Vectorize + Secrets + Deploy tek akışta); önce: npx wrangler login
trunkmates setup --deploy        # hangi klasörde çalışırsa çalışsın yalnız Trunkmates'in kendi Worker'ını yayınlar

# Veya zaten canlı bir Worker'ınız varsa sadece bağlamak için (opsiyonel bulut uyandırma dahil):
trunkmates setup --url https://agent-brain-worker.<alt-alan-adiniz>.workers.dev --api-key <BRAIN_API_KEY> \
  --routine-url https://api.anthropic.com/v1/claude_code/routines/<routine_id>/fire \
  --routine-token <sk-ant-oat01-...>
```

> **Anahtar Saklama (dürüst hâli):** `~/.agent-brain/config.json` içinde yalnızca `defaultWorkerUrl` (ve varsa Routine URL'si) saklanır. `setup`, `BRAIN_API_KEY`'i **şifrelenmeden** kalıcı kılar: Windows'ta kullanıcı ortam değişkeni olarak (`HKCU\Environment\BRAIN_API_KEY`, bu kullanıcının bütün süreçleri okuyabilir); macOS/Linux'ta `~/.agent-brain/env` dosyasına (izin `600`, klasör `700`) yazar ve kabuğunuzun açılış dosyasına (`~/.zshrc`; bash için Linux'ta `~/.bashrc`, macOS'ta `~/.bash_profile`; fish için `~/.config/fish/conf.d/agent-brain.fish`) yalnızca bu dosyayı yükleyen satırları ekler (anahtarın kendisi rc dosyasına yazılmaz). Diske hiç yazılmasını istemiyorsanız `trunkmates setup --no-persist-key` kullanın ve `BRAIN_API_KEY`'i kendi gizli yöneticinizden ortam değişkeni olarak verin.
> **DASHBOARD_TOKEN:** `setup --deploy` bu jetonu ilk kurulumda üretip Cloudflare Secret olarak yükler ve **bir kez** ekrana yazar; yerelde saklanmaz. Parola yöneticinize kaydedin, ajanlara vermeyin (yönetici uçlarının anahtarıdır, aşağıdaki Güvenlik Notları).
> **Yeniden koşmak:** Beyin zaten kuruluysa `setup --deploy` yalnız yeni sürümü yayınlar, iki anahtara da dokunmaz; öteki bilgisayarların bağlantısı kesilmez. Beynin anahtarı bu terminalde tanımlı değilse hiçbir şey değiştirmeden durur. Anahtarı bilerek değiştirmek için `--api-key <yeni değer>` verin ve onu bütün bilgisayarlara yazın. Yeni bir Cloudflare hesabında kurulan beynin adresi, bu bilgisayardaki eskisinin yerine geçer.
> **R2 Notu:** R2 tamamen opsiyoneldir. `setup --deploy` depoyu kendisi oluşturur; hesabınızda R2 açık değilse (başka bir hatada durur) `wrangler.jsonc`'den bloğu çıkarır ve `ProjectBrainDO` büyük `git diff` yamalarını otomatik olarak **gzip sıkıştırılmış SQLite BLOB** olarak saklar (**\$0** kartsız Free Tier uyumlu).

### 2. Herhangi Bir Projeyi Bayraksız Bağlayın (`init` + `doctor`)

Hedef projenizin kök dizininde sadece:

```bash
trunkmates init
trunkmates doctor
```

* **Commit'leyin ve ana dala itin:** `init`'in yazdığı dosyalar (`.agent-brain.json`, `.mcp.json`, `.claude/settings.json`, `.claude/hooks/agent-brain-*.mjs`, `CLAUDE.md` bloğu) `origin`'deki ana dalda olmalıdır; yeni worktree'ler (`origin`'den açılır), bulut oturumları ve ekip arkadaşları kurulumu oradan alır. Anahtar içermezler. `init`, `doctor` ve `worktree` commit'lenmemiş, `.gitignore`'a takılan ya da henüz itilmemiş kurulumu söyler.
* **Yanlış adres ya da anahtar:** `init` beyne bağlanamazsa nedenini ve düzelten komutu yazar: adres için `trunkmates init --url https://<doğru-adres>`, anahtar için `trunkmates setup --url <adres> --api-key <BRAIN_API_KEY>`.
* **Ana dal** `origin/HEAD`'den okunur (`master`, `develop` … olabilir); `--branch` ile değiştirilir.
* **Test komutu** projenin kendi aracından bulunur: `package.json` betikleri, pytest (uv, poetry, pdm, pipenv), Django, Go, Rust, Maven, Gradle, .NET, Ruby, PHP, Elixir, Swift, Dart, Deno ya da Makefile'ın `test` hedefi. Bulunamazsa iniş durur ve `.agent-brain.json` içinde `lanes[].testCommand` yazmanızı ister. Birden çok dilli depoda her dilin testi, kendi testi olan her alt parça (en çok üç klasör derinde) ayrı şerit olur. Eski ya da elle yazılmış şeritlerde testi atlanan klasörleri `trunkmates doctor` "Koşmayan testler" satırında sayar; `land` de, inen dosyanın kendi testini hiçbir şerit koşmuyorsa bunu söyler (`trunkmates init --redetect-lanes` ekler).
* **Proje adı** `package.json`'dan ya da klasörden tahmin edilir. Beyinde aynı adda bir proje varsa `init` hiçbir şey yazmadan durur; aynı projeyse ya da başka ad verecekseniz `--project` kullanın.
* **`origin`:** iniş, `origin`'deki ana dala doğrudan push yapar; pull request açmaz. Dal korumalıysa bu hesaba izin verin. `trunkmates worktree` yalnız git'in izlediği dosyaları getirir: `node_modules` ve submodule için gereken komutu yazar. Uzak depo başka adla duruyorsa (`upstream` gibi) `land` ve `doctor` bunu söyler: `git remote rename <ad> origin`.
* **Depodan kaldırma:** `trunkmates init --remove` yalnız Trunkmates'in eklediklerini çıkarır, sizin ayarlarınıza dokunmaz. Beyindeki kayıtları da silmek için önce `trunkmates delete project`. Bilgisayardan ve Cloudflare'den kaldırma aşağıda ("Tamamen Kaldırma").

`trunkmates init` hiçbir bayrak istemeden:
* `package.json` `name` (veya klasör adından) `projectId` üretir,
* `~/.agent-brain/config.json` içindeki `defaultWorkerUrl`'yi otomatik okur,
* Repo yapısını tarayarak **Expo/Mobile, Web (Next/Vite), Supabase Edge Functions, Supabase/Prisma Migrations ve Shared** şeritlerini otomatik oluşturur,
* `.agent-brain.json`, `.mcp.json`, `.claude/settings.json` ve idempotent `CLAUDE.md` kural bloğunu yazar,
* Yerel Claude hafıza dosyaları bulursa tek soruyla `migrate-memory` önerir ve Claude Code Cloud için tek satırlık **`Allowed Domain`** özetini basar.

`trunkmates doctor` şunları yeşil/sarı/kırmızı kontrol listesi olarak doğrular: `BRAIN_API_KEY`, global config, `git` ve (Supabase fonksiyon şeridi varsa) `deno` PATH'te mi, her şeridin `testCommand` betiği gerçekten var mı (ör. `npm run typecheck` ama `package.json`'da yalnız `check` varsa uyarır), `.agent-brain-local/` `.gitignore`'da mı, canlı `/health`, kimlikli `/radar` ve kimlikli hook yoklaması (`/hooks`), `.claude/settings.json` (`allowedHttpHookUrls`), boştaki oturum uyandırıcısının kurulumu ve Git çalışma alanı durumu.

Sonradan eklenen komut/bayraklar:
* `trunkmates init --redetect-lanes`: mevcut `.agent-brain.json` varsayılan olarak korunur (elle yazılmış şeritler ezilmez); bu bayrakla şeritler yeniden tespit edilip eklenir.
* `trunkmates init --lang tr|en`: Trunkmates'in bu projede konuştuğu dil. `.agent-brain.json` içindeki `"language"` alanına yazılır; kancalar, MCP yanıtları, komutlar ve `CLAUDE.md` bloğu ona uyar. Bayrak yoksa sırayla var olan ayar, var olan kural bloğunun dili ve sisteminizin dili kullanılır. `AGENT_BRAIN_LANG=tr|en` yalnız o makinedeki kişi için hepsinin önüne geçer. Dil, ajan anahtarının Worker'da değiştirebildiği tek ayardır. 0.4'ten önce kurulmuş projeler Türkçe kalır.
* `trunkmates setup --no-persist-key`: anahtarı diske yazmaz (yukarıya bakın).
* `trunkmates index --chunk-files <n>` ve `trunkmates land --chunk-files <n>`: kod grafı `POST /graph/sync`'e dosya bütünlüğü korunarak parça parça, yeniden denemeli gönderilir (varsayılan parça boyutu CLI'da; büyük ilk taramada yarıda kalan iş `index` yeniden çalıştırılınca kaldığı yerden sürer).
* `trunkmates migrate-memory --from-beyin [<beyin.db|klasör>]`: Ortak Beyin'in SQLite veritabanından taşır (klasör verilirse ya da yol verilmezse `~/.claude/loop-beyin`; bulut eşitlemesi açıksa en yeni `bulut-okuma-a/b.db` kopyası okunur); `--claude-config-dir <dizin>`: Claude Code hafıza klasörü varsayılan (`CLAUDE_CONFIG_DIR` / `~/.claude`) dışındaysa.
* `trunkmates migrate-tasks [--from-beyin <beyin.db|klasör>] [--max-age-days 30] [--dry-run] [--yes]`: Ortak Beyin'deki yarım işleri görev olarak aktarır: açık görevler (`beyin-gorev-N`, kuyrukta), açık/alınmış/engelli parçalar (`beyin-alt-N`, bağımlılıklarıyla; ana görev açık parçalarını bekler) ve bitmemiş, devredilmemiş ana görevler (`beyin-ana-…`, bu makinede `~/.claude/ana-gorev/<oturum>.md` varsa kuyruktaki açık maddeleriyle). Veritabanı salt okunur açılır, hassas değerler yüklenmeden gizlenir, var olan görevlere dokunulmaz. Ajanlar bunları oturum açılışında **sahipsiz açık görevler** olarak görür (tam liste `get_radar` → `open_tasks`) ve `resume_task` ile devralır.
* **Şerit testinde taban kıyası (`lanes[].testReport`):** Şeridin `testCommand`'ı JUnit XML raporu yazıyorsa (`"testReport": {"format": "junit", "path": "<rapor yolu>"}`), komut kırmızı dönünce `land` aynı komutu taban commit'inde (`merge-base origin/main HEAD`) geçici bir worktree'de koşar ve yalnız **yeni** soruna takılır.
  * **Ne durdurur:** tabanda geçen (ya da olmayan, ya da yalnız zaman aşımına uğrayan) bir testin kırılması; raporda görünmeyen yeni bir çökme ya da yakalanmamış hata; tabanda koşan bir test dosyasının hiç koşmaması; ölçülemeyen her durum (rapor yok, yarım ya da kendi toplamıyla tutmuyor, tip denetimi kırmızı, taban okunamadı). Raporu yazan adım komutun **son** adımı olmalı ve rapor yolu o adımda açıkça yazılmalıdır: `check && test --outputFile=<yol>`. Yol komutta geçmiyorsa ve birden çok adım varsa kıyas yapılmaz.
  * **Kararsız test:** Yeni sorun çıkarsa daha az yükle bir kez daha koşulur. `testReport.retryCommand` varsa yalnız ilgili dosyalar koşar (`npx vitest run {files} --maxWorkers=1 …`), yoksa bütün komut yarı işçiyle. Yalnız ikinci koşuda **bulunan ve geçen** test kararsız sayılır.
  * **Bellek:** `testCommand` içindeki `{workers}`, makinenin kaldırabileceği işçi sayısıyla değişir: kullanılabilir bellek (kapsayıcı sınırı dahil) / `memoryPerWorkerMb` (varsayılan 1024), en çok çekirdek − 1 ve `maxWorkers`. Aynı depoda iki iniş testi aynı anda koşmaz; biri ötekini bekler. `timeoutMinutes` (varsayılan 120) aşılırsa komut bütün alt süreçleriyle durdurulur.
  * **Tabanın bağımlılıkları:** `linkPaths` izlenmeyen yolları bağlar (varsayılan `["node_modules"]`; klasör bağlanır, dosya kopyalanır). Workspace paketleri olan ya da test komutunda kurulum yapan projede `testReport.setupCommand` (ör. `"npm ci"`) kullanın; yoksa taban, adayın kodunu ölçebilir ve kıyas bilerek durur. Geçici worktree'ler yarıda kesilse de sonraki inişte temizlenir.
  * **Tabanın ayarları:** izlenmeyen `.env*` dosyaları (kökte ve paket klasörlerinde) taban worktree'sine kopyalanır; yoksa taban ayar eksikliğinden kırmızı çıkar ve gerçek bir bozulma "zaten kırmızıydı" diye geçerdi.
  * **Birden çok rapor:** `path` bir klasör ya da desen de olabilir (Maven `**/target/surefire-reports/*.xml`, Gradle `**/build/test-results/**/*.xml`); hepsi birleştirilir.
  * **Kendiliğinden:** `init`, test betiği düz bir `vitest` çağrısıysa şeride `testReport`'u ekler. Diğer koşucularda elle yazılır.
  * **Önbellek:** Taban sonucu commit, komut, Node sürümü, işletim sistemi, `.env*` ve kilit dosyasına göre 7 gün saklanır (`agent-brain-baseline/`); `land --fresh-baseline` yeniden ölçer.
* **Yalnız etkilenen testler (`testReport.affectedOnly: true`, vitest, Node 22.15+):** Tam koşuda her test dosyasının depodan ne kullandığı kaydedilir: okuduğu ya da varlığını sorduğu dosyalar, listelediği klasörler, yüklediği modüller, başlattığı Node süreçlerinin okudukları. Sonraki inişte yalnız, son koştuğundan beri bunlardan biri değişen testler koşar; başka iş öne geçince yeniden doğrulama da böylece kısalır. Komut değişmez, seçilen dosyalar vitest'e süzgeç olarak verilir.
  * **Hepsi koşar:** ilk iniş; vitest/vite yapılandırması, onun ithal ettiği ya da andığı dosyalar, komutun `--config` ile verdiği dosya, `tsconfig*.json`, `package.json` (testle ilgisiz `scripts` satırları hariç), kilit dosyası ya da `.env*` değişince; testlerin %70'inden çoğu etkilenince; son tam koşu `fullRunEveryHours` (varsayılan 24) saatten eskiyse; `land --all-tests` ile.
  * **Her inişte koşan testler:** Node dışı program (ör. `git`) başlatan, git'in izlemediği bir dosyayı okuyan, zaman aşımına uğrayan ya da kararsız çıkan testler. İnişi durduran testin kaydı silinir; aynı bozuk commit ikinci denemede geçemez.
  * **Kapsam dışı:** depo dışındaki girdiler (ağ, veritabanı, saat) izlenmez; onları periyodik tam koşu yakalar. Kayıt `.git/agent-brain-inputs/` içinde durur.
  * **Ortak kayıt:** başarılı inişten sonra kayıt (yalnız depo yolları, commit kimlikleri; dosya içeriği yok) beyne konur. Kaydı olmayan ya da eskimiş bir makine, ör. yeni klon ya da bulut oturumu, uzun ilk koşu yerine onu kullanır. Başka makinede testin geçip geçmediği devralınmaz, yalnız neyi okuduğu; işletim sistemine göre farklı dosya okuyan testi o makinedeki ilk tam koşu yakalar. `"shareRecords": false` kapatır.
* **main sürekli ilerliyorsa:** `land` ilk iki denemede testi jetonsuz koşar. İkisinde de başka iş öne geçtiyse üçüncüde jetonu önce alır ve testi jeton elindeyken, push edilecek ağaçta koşar; ötekiler o süre bekler (`--wait-seconds`, varsayılan 1800). Beynin görmediği bir commit (doğrudan push) araya girerse push yapılmaz, iş yeniden doğrulanır.
* **Push yapıldı ama kayıt yarım kaldıysa** (ağ kesildi, jeton doldu) sonraki `land` yalnız kaydı tamamlar.
* **Tekrar eden hafıza:** aynı metin ikinci kez kaydedilmez, var olan kayıt döner. Yeni kayıt eskisinin metnini aynen içeriyorsa eskisi emekliye ayrılır (silinmez, aramada çıkmaz). Yalnız benzeyen kayıtlar `memory_save` yanıtında `similar` olarak gösterilir ve hangisinin geçerli olduğuna ajan karar verir (`review_memory(…, replaced_by=…)`). Aramada kopyalar tek satırda toplanır: en yenisi görünür, ötekiler `older_copies` içindedir. Yapay zekâ çağrısı yoktur.
* **Aynı satırda iki oturum:** iki oturum, henüz inmemiş işlerinde aynı satırları değiştirirse kod yedeği gelir gelmez ikincisine söylenir: hangi satır, ötekinde ne oldu, kiminle konuşulmalı. İnişteki çakışmayı beklemez. Değişiklik hangi araçla yapılmış olursa olsun bulunur; aynı değişikliği taşıyan dallar ve `hotAppendOnlyFiles` sayılmaz. Bir dosya için bir kez söylenir.
* **Kullanım raporu:** `trunkmates report [--days 7]`, hangi uyarının kaç kez gösterildiğini, ajanların hangi aracı kaç kez çağırdığını ve hiç kullanılmayanları listeler. Çözümü gösterildiği hâlde yinelenen hatalar ayrıca sayılır. Yalnız günlük sayılar tutulur (90 gün); metin ve oturum kaydı tutulmaz.
* **Yinelenen hatalar:** başarısız bir kabuk komutunun yalnız nedenini söyleyen satırı beyne gider (yollar, sayılar, kimlikler çıkarılıp aynı hata tanınır; kırmızı test ve tip hatası sayılmaz). Aynı hata ikinci oturumda da çıkarsa o oturumdan, aşınca çözümünü `memory_save(solves_error=…)` ile yazması istenir; sonraki oturum hatayı alır almaz o çözümü görür. Bir oturum yarım saatte aynı hataya dördüncü kez düşerse yolu değiştirmesi söylenir. Kayıtlar 90 gün görülmezse silinir.
* **Yarım kalan yayın:** main'e inen iş, elle yayınlanan bir Supabase fonksiyonunu ya da göçü değiştiriyor ama hâlâ yayınlanmadıysa iniş çıktısında yazar; ortak bir dosya değiştiyse onu kullanan bütün fonksiyonlar kod haritasından bulunur. Bir saat sonra hâlâ yayında değilse yeni oturumlar da görür; yayınlanınca kendiliğinden kapanır, en geç 14 günde silinir. Yayınları bir CI yapıyorsa hiç uyarmaz.
* **Aynı soru bir kez:** bir oturum size, başka bir oturumun son 60 günde sorduğuna çok benzeyen bir soru soracakken bir kez durdurulur ve o cevabı görür; aynı kararsa yeniden sormaz, farklıysa ikinci denemesi geçer. Soru şu an öteki oturumda önünüzde duruyorsa bunu da öğrenir. Aynı karara farklı cevap verdiyseniz ajan hangisinin geçerli olduğunu sorar. Tek bir iş için verdiğiniz izin (yayın, silme, ödeme) başka işe taşınmaz. Kıyas kelimeyle yapılır, yapay zekâ çağrısı yoktur. `AGENT_BRAIN_ASK_ONCE=0` kapatır; tek bir cevap `trunkmates delete answer <id>` ile silinir.
* **Bilgisayarı paylaşma:** aynı bilgisayardaki bütün oturumların testleri, tip denetimleri ve derlemeleri sıraya girer; hepsi birden başlayıp birbirini yavaşlatmaz. Sığandan fazlası, komut başlamadan önce en çok 90 saniye bekler, sonra yine de koşar; bekleme komutun kendi zaman sınırından yemez ve ajana söylenir. Tek tek adı verilen bir iki test dosyası beklemez. Kaç işin birlikte koşacağı çekirdek ve belleğe göre seçilir (en az 2); `AGENT_BRAIN_HEAVY_SLOTS=<sayı>` değiştirir, `0` kapatır.
* **"Testler geçti" denetimi:** ajan turu "testler geçti" diye bitirirken son test koşusu kırmızıysa ya da koşudan sonra kod değiştiyse tur bir kez sürer ve ajana uymayan şey söylenir (değişen dosyaların adıyla). Oturum birden çok depoda çalışıyorsa her deponun koşusu ayrı tutulur. Hüküm koşunun kendi çıktısından okunur: aynı komuttaki başka bir adımın hatası (reddedilen push gibi), bilerek bozulup geri alınan kod ve sonradan okunan eski bir çıktı kırmızı sayılmaz. Arka planda bırakılan koşu, bitince sayılır. Koşunun sonucu bilinmiyorsa uyarı da yoktur. Kıyas bu bilgisayardaki kancada yapılır, beyne bir şey gönderilmez. `AGENT_BRAIN_CLAIM_CHECK=0` kapatır.
* **Kod yedeği:** limit dolunca, bilgisayar kapanınca ya da bulut makinesi silinince itilmemiş kod kaybolmaz. Oturumun değiştirdiği her çalışma kopyasında `origin`'de olmayan iş (commit'ler, commit'lenmemiş ve yeni dosyalar) tur sonunda, uzun turda on dakikada bir arka planda beyninize gönderilir; aynı iş yeniden gönderilmez, hepsi itilince yedek silinir. Dal değiştirmek, `git stash` ya da bir dosyanın sonradan dışarıda kalması eski yedeği silmez: her dalın ve stash öncesinin yedeği ayrı durur. (Hiç yedeklenmeden stash'e konan iş yedekte olmaz.) `.gitignore`'daki dosyalar, değişikliğinin herhangi bir satırında (silinen ve çevredeki satırlar dahil) anahtara benzeyen değer taşıyanlar, bir kişi listesine benzeyenler (on ya da daha çok farklı telefon veya kimlik numarası) ve çok büyük olanlar alınmaz, adları listelenir. Beyin o sırada kapalıysa ve oturum bir daha açılmazsa, yedeği aynı bilgisayardaki sonraki oturum tamamlar. `trunkmates recover <task-id>` yedeği yeni bir çalışma kopyasına açar, var olan dosyalara dokunmaz. Yedek, kullanılmayan görevle birlikte 30 günde silinir. `AGENT_BRAIN_WORK_BACKUP=0` kapatır.
* **İniş sonrası denetimler:** `origin` GitHub'daysa ve `gh` giriş yapmışsa `land`, inen commit'in denetimlerini (Actions, barındırıcının yayın denetimi, commit durumları) en çok bir saat arka planda izler. Yalnız bu inişle bozulanı, işi indiren oturuma haber verir ve boştaysa uyandırır; oturum kapandıysa haber göreve gider. Önceden de kırmızı olan denetim için haber gelmez. `AGENT_BRAIN_WATCH_CHECKS=0` kapatır.
* **İnişin durduğu yarım işler:** yarıda bekleyen bir rebase varsa `land` ona dokunmadan durur. Ana daldan bilerek çıkarılmış bir commit'i dalınız geri getirecekse söyler (`--override-reason` ile geçer). Devredilmiş yarım iş (`trunkmates handoff`), görev yeniden devralınana ya da `--task <görev>` verilene dek ana dala inmez. Testler kırmızıysa ve dal gerideyse önce rebase önerir. İnişten sonra artık gerekmeyen `wip/` dalını ve çalışma kopyasını temizleyen komutları yazar, kendisi silmez.
* **Kopuk bağlantı ve takılan iniş:** beyin kısa süre yanıt vermezse iniş düşmez, istek yeniden denenir. `git fetch` 5, `git push` 20 dakikada durdurulur (push, `pre-push` kancasını da koşar). Bir jeton ne kadar yenilenirse yenilensin en uzun şerit süresinin üç katı + 30 dakikada biter. Aynı oturumun iki `land` komutu iki ayrı iniştir ve sıraya girer.
* **Şeritsiz dosyalar** `core` (ya da ilk seri) şeridin komutuyla sınanır; `trunkmates doctor` kaç dosyanın böyle olduğunu ve o komutun test koşup koşmadığını söyler.
* `trunkmates config-sync`: `.agent-brain.json`'ı Worker'a gönderir. Ajan anahtarı yalnız ilk kurulumda ya da ayar değişmemişken kabul edilir; şerit/süre değişikliği için proje sahibi `BRAIN_API_KEY=<DASHBOARD_TOKEN> trunkmates config-sync` çalıştırır. `land` bu durumda (403) uyarır: test komutlarını bu kopyadaki dosyadan, sıra ve kilit kurallarını Worker'dan alır.
* **Testini zayıflatan iniş:** inen iş kendisini sınayan şeyi de değiştiriyorsa `land` durur ve ne değiştiğini listeler. Dalın ayrıldığı commit'le kıyaslanır:
  * var olan bir test silinmiş, atlanır (`skip`) ya da tek koşar (`only`) olmuş ya da artık hiçbir şey denetlemiyor. Taşınan ve adı değişen test ile sınadığı kod da kalkan test sayılmaz;
  * test aracının ayarı değişmiş (Vitest, Jest, Playwright, Cypress, Mocha, pytest, PHPUnit, RSpec, Deno);
  * `.agent-brain.json` içindeki bir şeridin testi (komutu, raporu, süresi, hangi dosyayı sınadığı), o komutun `package.json` betiği ya da başlattığı dosya değişmiş.

  Kullanıcı onaylarsa `--accept-test-change` ile geçer. Bir Claude Code oturumunda bu bayrak ancak liste çıktıktan sonra kullanıcı o oturuma bir şey yazdıysa ya da bir soruyu cevapladıysa sayılır; zamanlayıcının ya da `/loop`'un yazdığı mesaj sayılmaz, ajanın onayı kendi kendine vermesi yetmez. Bu, bilerek dolanan birine karşı bir güvenlik sınırı değildir (kabuğu olan bir ajan `git push` da yazabilir); onun için GitHub'da ana dalı koruyun. Kod çalıştırılmaz, metin okunur (JavaScript/TypeScript, Python, Go, Rust, Java, Kotlin, C#, Ruby, PHP, Swift, Dart, Elixir, C++): beklentisi gevşetilen ama hâlâ bir şey denetleyen test görülmez.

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

* **Yönetilen `CLAUDE.md` Bloğu:** `trunkmates init` komutu `CLAUDE.md` (veya `managedRuleFiles` içindeki diğer dosyalar) yoksa oluşturur; dosya zaten varsa kullanıcının mevcut içeriğine dokunmadan yalnızca `<!-- agent-brain:start --> ... <!-- agent-brain:end -->` bloğunu ekler veya günceller (şablon: [templates/agent-brain-rules.md](../templates/agent-brain-rules.md)).
* **Otomatik Hook Hatırlatmaları:** `autoInjectSessionRule: true` iken `SessionStart` her oturuma kısa ortak hafıza protokolünü enjekte eder; `nudgeOnLocalMemoryWrite: true` iken bir ajan `MEMORY.md`, `*/memory/*.md` veya `CLAUDE.md` düzenlediğinde işlem bloklanmadan `memory_save` uyarısı verilir.
* **Eksik Ortam Uyarısı (kasa yok, yalnız adlar):** `SessionStart` her oturumda eksik ortam değişkenlerini ve MCP komutlarını bulur: `.agent-brain.json` içindeki `requiredEnv` listesi (`["STRIPE_KEY", {"name": "MAPS_KEY", "purpose": "harita testleri"}]`), `.mcp.json` içinde varsayılanı olmayan `${AD}` başvuruları ve PATH'te bulunmayan stdio MCP komutları (`uvx`, `npx` …). Süreçte ya da yerel `.env`/`.env.local` dosyasında tanımlı olan ad eksik sayılmaz (yalnız anahtar adları okunur). Eksikler ajana bildirilir; ajan kullanıcıya bulut oturumunda ortam ayarlarına, yerelde `.env`'e ya da kabuğa eklemesini söyler. Değerler hiçbir zaman okunmaz, beyne, dosyaya ya da sohbete yazılmaz.
* **Yerel Hafızayı Ortak Beyne Taşıma (`migrate-memory`):**

```bash
# Yerel Claude memory dizinini veya özel bir klasörü önizle (sunucuya yazmaz)
trunkmates migrate-memory --dry-run
trunkmates migrate-memory --from ./MEMORY.md --dry-run

# Onaylayarak ortak hafızaya yükle (secret/token ve yerel kullanıcı yolları otomatik reddedilir, mükerrer kayıtlar atlanır).
# Bir madde devam satırlarıyla, tek konulu kısa bir not bütünüyle tek kayıt olur. Yeniden koşmak, eski sürümün böldüğü
# parçaları bütün hâlleriyle değiştirir.
trunkmates migrate-memory --yes
```

---

## Günlük İş Akışı

```bash
# 1. Yeni görev için izole git worktree + wip/<task-id> dalı aç
trunkmates worktree auth-refactor

# 2. Artımlı Kod Grafiği & Etki Radarını senkronize et (land sonrası otomatik güncellenir)
trunkmates index

# 3. Canlı aktif oturumları, sembol radarını, sözleşmeleri ve iniş kuyruğunu gör
trunkmates status

# 4. Hesap limiti dolduğunda veya makine değiştirirken kesintisiz devir (handoff)
trunkmates handoff auth-refactor --goal "OAuth yenileme akışı" --next "Token testini ekle"

# 5. Başka oturum/makineden tam kaldığın satırdan devral
trunkmates resume auth-refactor                  # terminalde: hedef, sıradaki adım ve kodu almanın komutları (--json: bütün kayıt)
trunkmates resume auth-refactor --apply-patch    # kayıtlı yamayı bu klasöre uygular

# 6. Sözleşme sahibi olarak yalnızca tip/arayüz iskeletini hızlıca main'e indir
trunkmates publish-skeleton api-auth-v1 src/types/auth.ts

# 7. PR'sız şerit testi + atomik Landing Token + main'e push + artımlı index
#    (Testler her ajanın makinesinde paralel koşar; main'e push ise proje genelinde TEK bir
#     iniş biletiyle sıralıdır. Başka şeride ait, dosyaları çakışmayan inişler yeniden test
#     gerektirmez; aynı dosyaya ya da birbirini ithal eden dosyalara dokunan iniş varsa rebase + yeniden test.
#     İthalleri çözülmeyen dillerde (Python, Go, …) aynı şeride inen her iş yeniden test ister.)
trunkmates land
# (Acil ve şeffaf kaçış kapısı gerekirse: trunkmates land --override-reason "Acil hotfix")

# 8. Yerel olay-güdümlü uyandırma (Wake-Up) dinleyicisi
trunkmates daemon --task auth-refactor
```

---

## Özellikler

### 1. Etki Radarı (Code Graph + Code Map) & Bayat Hafıza (Memory Decay)
* **Yerel Artımlı Kod Tarayıcı (`trunkmates index [--full] [--since-brain]`):** TS/JS/TSX/SQL dosyalarından statik olarak `import`/`export`, Supabase/SQL tablo referansları (`.from()`, `CREATE TABLE`, `.rpc()`), API/Edge Function uç noktaları ve `.agent-brain.json` içindeki opsiyonel `flows` iş akışlarını çıkarır (`init`, akış listesi boşsa akışları kendisi bulur: depoda Ortak Beyin alan dosyaları `docs/beyin/alanlar/*.json` varsa `kaliplar`/`disla`/`skill` ile onları alır, yoksa `src/features`, `src/modules`, `apps`, `packages` gibi klasörlerin en az 3 kaynak dosyalı alt klasörlerini akış yapar; elle yazılmış akışlara dokunmaz, `--redetect-flows` ile yeniden yazar); yalnızca `content_hash` değişen düğümleri DO SQLite + Vectorize (`kind: "code_map"`) üzerine senkronize eder.
* **Otomatik Etki Enjeksiyonu & MCP:** `PreToolUse` hook'u düzenlenen dosyanın 1–2 hop etki komşularını bloklamadan `[ETKİ RADARI]` notu olarak ekler. Ajanlar ayrıca `get_impact_radius(file_path, depth?)` ve `search_code_map(query)` MCP araçlarını kullanabilir.
* **Bayat Hafıza (Memory Decay):** `memory_save` ile `related_files` ilişkilendirilen hafıza kayıtları, ilgili dosyalar `land` veya `graph/sync` sırasında değiştiğinde ya da silindiğinde (haritaya ilk kez giren dosya değişmiş sayılmaz) otomatik `stale_review_needed` olarak işaretlenir ve `memory_search` ile Mission Control panelinde uyarı rozetiyle gösterilir.
* **Kod Haritası Güncelliği (CI gerekmez):** Beyin, haritanın en son hangi ana dal commit'inden üretildiğini tutar (`get_radar` → `code_map_sha`). `trunkmates index --since-brain` yalnızca o commit'ten bu yana değişen dosyaları (`git diff`, silinenler dahil) gönderir; harita güncelse hiçbir şey yapmaz. Commit yalnızca HEAD ana dalın ucundaysa kaydedilir, böylece bir özellik dalı haritayı "güncel" göstermez; commit'lenmemiş değişikliği olan dosya haritaya commit'teki hâliyle girer. `SessionStart` hook'u ana dalın ucunda açılan bir oturumda harita geride kalmışsa bu komutu arka planda başlatır (oturumu bekletmez; çıktı `.agent-brain-local/auto-index.log`, 15 dakikalık kilit `.agent-brain-local/auto-index.lock`). CLI `AGENT_BRAIN_CLI`, `node_modules/.bin` veya PATH'ten bulunur; bulunamazsa ajan kullanıcıya CLI'yı kurmasını söyler. Kapatmak için `AGENT_BRAIN_AUTO_INDEX=0`. Bulut oturumları için ortamın kurulum betiğine şunu ekleyin ve `AGENT_BRAIN_CLI` değişkenini `/opt/trunkmates/packages/cli/dist/index.js` yapın:

```bash
git clone --depth 1 https://github.com/ustaz34/trunkmates /opt/trunkmates
cd /opt/trunkmates && corepack enable && pnpm install --frozen-lockfile && pnpm build
```

### 2. Hook'tan Bağımsız Sürekli İletişim, Uyandırma & Kaçış Kapısı
* **MCP `_brain_alerts` Piggyback Zarfı:** MCP araçları (34), görülmemiş sözleşme güncellemeleri, gelen sorular ve ilgili dead-end uyarılarını yanıt gövdesine kısa `_brain_alerts` zarfıyla ekler — HTTP hook'ların düştüğü bulut oturumlarında bile koordinasyon kopmaz.
* **Olay Güdümlü Uyandırma (`wake_targets` + `claude_routine` + `trunkmates daemon` + `trunkmates channel`):**
  * **Bulut Uyandırma (Claude Code Routines `/fire`):** `trunkmates wake-register --kind claude_routine --url https://api.anthropic.com/v1/claude_code/routines/<routine_id>/fire --task <id>` ve `wrangler secret put CLAUDE_ROUTINE_TOKEN` ile `DEPENDENCY_READY` / `AGENT_QUESTION` olaylarında Anthropic bulutunda yeni bir Claude Code oturumu otomatik uyanır (`resume_task` talimatıyla). Yalnızca `https://api.anthropic.com/v1/claude_code/routines/<id>/fire` adresine ve `CLAUDE_ROUTINE_*` / `WAKE_*` önekli secret'lara izin verilir.
  * **Aktif Oturuma Canlı Push (Claude Code Channels):** `trunkmates channel [--task <id>]` stdio MCP köprüsü, Cloudflare WebSocket akışını doğrudan `notifications/claude/channel` olarak çalışan oturuma iter.
  * **Açık Bulut Oturumu Bekleme (`wait_for_wake`):** Kısa süreli paralel senkronizasyon için bulut oturumu `wait_for_wake(task_id, timeout_sec)` ile bekleyen olayı anında yakalayabilir.
  * **Yerel & İmzalı Webhook:** `trunkmates daemon` sürekli açık WebSocket ile, harici sistemler yalnızca `WAKE_WEBHOOK_ALLOWED_HOSTS` listesindeki HTTPS adreslerine HMAC-SHA256 imzalı webhook ile uyandırılır (aşağıdaki Güvenlik Notları).
* **Gevşek Kontrol & Kayıtlı Kaçış Kapısı:** `checkPreEdit` varsayılan olarak advisory odaklı çalışır; yalnızca `breaking_contract` (locked) veya eksik `depends_on` inişinde bloklar. Aynı dosyanın farklı sembollerini bildirmiş iki oturum birbirini durdurmaz, yalnız haberdar olur; ama düzenlenen metinde ötekinin kilitlediği sembolün adı geçiyorsa düzenleme durur (bu karşılaştırmayı kanca kendi bilgisayarında yapar, metin beyne gitmez). Aynı sembolde kilidi ilk alan sürer. Bloklanan durumlarda ajan `override_reason` belirterek şeffaf biçimde devam edebilir: `OVERRIDE_USED` olayı panoya düşer ve kilidi aşılan oturuma söylenir.

### 3. İki Kademeli Kontrollü Öz-Evrim (Self-Evolution)
* **Kademe 1 (Çalışma Zamanı — `dynamic_extensions`):** Ajanlar kod deploy etmeden `register_extension` ve `query_extensions` MCP araçlarıyla yeni koordinasyon protokolleri, playbook'lar ve paylaşımlı KV durumları tanımlayabilir. `protocol` ve `playbook` kayıtları (ve her değişiklikleri) `pending` başlar; bir insan panoda `DASHBOARD_TOKEN` ile onaylayana kadar `query_extensions` bunları diğer ajanlara göstermez. `kv_state` hemen geçerlidir.
* **Kademe 2 (Kod Evrimi — `upgrade_proposals`):** Ajanlar tekrar eden sürtünmeleri `propose_brain_upgrade(title, friction_evidence, proposed_change, acceptance_criteria)` ile önerir. Pano bu önerileri ve tek tıkla bakımcı ajana devredilecek yapılandırılmış görevi gösterir; canlı Worker'a doğrudan doğrulanmamış kod basılmasını engelleyen **PR/test kapısı** korunur.

### 4. Filo Bağışıklığı, Ajanlar Arası Soru Hattı, İskelet İndirme & Canlı SVG Harita
* **Filo Çapında Bağışıklık (`report_dead_end` / `list_dead_ends`):** Bir ajanın başarısız olduğu yaklaşım (`dead_ends`) diğer oturumlar aynı dosya veya 1-hop etki komşusuna dokunduğunda otomatik `[BAĞIŞIKLIK UYARISI]` olarak, hangi dosya için olduğu yazılarak enjekte edilir.
* **Dosya yolları:** araçlar depo köküne göre yol ister. Ajan mutlak yol verirse haritadaki dosyayla eşleştirilir; eşleşmeyen yol sessizce kabul edilmez, araç hata döner.
* **Kısa Soru Hattı (`ask_agent` / `reply_agent`):** Asenkron soru/yanıtlar hedefin sonraki `PreToolUse`/`PostToolUse` adımına veya `_brain_alerts` zarfına otomatik düşer. Hedef bir **görev** (`to_task_id`, eskisi gibi) ya da **tek bir oturum** (`to_session_id`) olur; çoğu Claude Code oturumu bir göreve bağlı olmadığı için oturuma yazmak görevsiz oturumlara ulaşmanın yoludur. Oturum kimliklerini `list_sessions` MCP aracı (REST: `GET /api/:projectId/sessions`) verir; oturum açılışı bağlamı da her oturumun kendi kimliğini söyler. Kurallar:
  * `to_task_id` ile `to_session_id` birlikte verilmez; bilinen bir görev olmayıp kayıtlı bir oturum kimliği olan `to_task_id` o oturuma yazılmış sayılır. Kayıtsız oturum 404 (`unknown_session`) ile reddedilir; `idle` ve `closed` oturuma yazılabilir (yanıt `target.note` ile söyler; kapalı oturum yeniden açılana kadar görmez).
  * Oturuma yazılan mesaj yalnız o oturuma teslim edilir (aynı görevdeki başka oturum görmez). `from_task_id` isteğe bağlıdır: görevsiz gönderen `session:<oturum kimliği>` etiketiyle görünür ve yanıtı kendi oturumuna alır. Görev adreslemesi, eski çağrılar ve yanıt yolu aynen çalışır.
  * Oturuma yazılan ve 90 gün içinde kimsenin almadığı mesajlar alarm temizliğinde silinir.
* **Hazırlıksız Devir (oturum görevi):** Kullanım limiti aniden dolduğunda ya da bilgisayar kapandığında `save_handoff` çağıracak kimse kalmaz. Bu yüzden görevi olmayan her oturum ilk turunu bitirince kendi görevini alır (`session-<kimliğin ilk 8 hanesi>`) ve kancalar oraya yazar: son turlar (`Stop`), en yeni sıkıştırma özeti (`PostCompact`), sabit ana görev (`pin_goal`). Limit, faturalama ya da oturum açma hatasında (`StopFailure`) görev hemen serbest kalır. Yeni oturum `resume_task` ile hepsini alır; uzun metnin devamı `read_task_text` ile okunur. Ana görev sıkıştırmadan ve sürdürmeden sonra bağlama kendiliğinden geri gelir. Sırlar, telefon ve kullanıcı klasörü yolları Worker'da, saklanmadan önce maskelenir. Beyne ulaşılamazsa özet `~/.agent-brain/pending/` altında **maskelenmeden** bekler ve sonraki adımda yeniden gönderilip silinir. Bir görev 30 gün kullanılmazsa konuşma dökümü, özetleri ve uzun metinleri silinir; sabitlenen ana görev ve devir notu kalır, ikisi de yoksa görevin kendisi de silinir. Kapatmak için `.agent-brain.json` → `memoryPolicy.sessionTasks: false` (ve `config-sync`).
* **Tek sahip:** Devralınan görevin eski sahibine haber gider; o oturum görevin mesajlarını artık almaz ve `save_handoff` ile üzerine yazamaz (`takeover: true` bilerek yazar). `trunkmates resume` düz bir terminalde yalnız okur, sahibi değiştirmez. Bayraksız `trunkmates handoff` önceki hedefi, sıradaki adımı ve çıkmazları korur. Kullanıcısını bekleyen oturum görevini bırakmış sayılmaz: 24 saat sinyal vermeyen, kapanan ya da görevi duraklatan sahibin görevi serbesttir, ötekini devralmak `takeover` ister. Radar sessiz sahibi `owner_silent_sec`, işi inmiş ve oturumu kapanmış görevi `looks_done` ile işaretler.
* **Posta görevle gider:** Devralınan görevin okunmamış soruları, yanıtları ve olayları yeni sahibe geçer; işini devretmiş oturuma yazılan mesaj devralana, bitmiş alt ajana gelen yanıt ana oturuma gider. 24 saat yanıtsız kalan soru gönderene bir kez bildirilir. Yanıt gerekmiyorsa `ask_agent(reply_needed: false)`.
* **Devir notundaki çıkmazlar** (`dead_ends_do_not_repeat`) haritada olan bir dosyayı adıyla anıyorsa o dosyanın bağışıklık kaydı da olur; dosyayı düzenleyen herkes uyarılır.
* **Boştaki Oturumu Uyandırıcı (`.claude/hooks/agent-brain-wake.mjs`):** Turunu bitirip kullanıcısını bekleyen oturum kancalar için sağırdır; bu yüzden `trunkmates init` `Stop` ve `SessionStart` olaylarına bir kanca daha ekler: `"asyncRewake": true`, 7 gün zaman aşımı ([Claude Code hook belgesi](https://code.claude.com/docs/en/hooks), "Run hooks in the background": çıkış kodu 2 boştaki oturumu hemen uyandırır, stderr sistem notu olur). Bekçi arka planda Worker'ı yoklar (`POST /hooks/:projectId/wake-check`: salt okunur, hiçbir şeyi okundu saymaz, birkaç indeksli sorgu). Bu oturuma ya da görevine gelmiş okunmamış soru, görülmemiş yanıt, `DEPENDENCY_READY` ya da ajan yazımlı `WAKE_TASK` olayı varsa, **ne kadar eski olursa olsun**, 2 koduyla çıkar.
  * **Aralık:** beklemenin ilk saatinde 20 sn, 8 saate kadar 1 dk, sonra 2 dk. Worker yanıt vermiyorsa aralık her denemede ikiye katlanır (en çok 5 dk).
  * **Uyku:** bilgisayarın uykuda geçirdiği süre bekçinin ömründen sayılmaz; sürdürülen oturum da `SessionStart` ile bekçisini hemen alır.
  * **Fazla uyandırmaz:** ilk kayıttan sonra 15 sn toplama penceresi; iki uyandırma arası en az 3 dk; uyandırmadan hemen önce yeniden ölçüm; oturumun kendi mesajı uyandırmaz; aynı kayıt için 30 dk arayla en çok 3 kez.
  * **Oturum başına tek bekçi:** yenisi başlayınca eskisi çıkar (durum dosyası `os.tmpdir()/agent-brain-wake/`). Claude Code süreci kapanınca bekçi de çıkar. `claude -p` ve SDK ile yazılmış programlarda çalışmaz: Claude Code onlarda bitmek için arka plan kancasını bekler (`AGENT_BRAIN_WAKE=1` yine de açar). Kapatmak için `AGENT_BRAIN_WAKE=0`; ince ayar ve test için `AGENT_BRAIN_WAKE_POLL_MS`, `AGENT_BRAIN_WAKE_COLLECT_MS`, `AGENT_BRAIN_WAKE_MIN_INTERVAL_MS`, `AGENT_BRAIN_WAKE_DIR`. `trunkmates doctor` kurulumu denetler.
  * **Mesaj gövdesi stderr'e yazılmaz:** yalnız sabit metin, kimlikler ve kısa temizlenmiş etiketler (stderr modele sistem notu olarak gider; başka ajanın metni o yetkiyi almamalı). İçerik `wait_for_wake(session_id, timeout_sec=1)` ile her zamanki güvenilmez-veri zarfında alınır.
  * **Sınırlar:** bulut oturumunda sanal makine boşta duraklarsa bekçi de durur; 7 günden uzun hiç tur yapılmazsa sonraki tura kadar bekçi yoktur.
* **Gösterilmeyen mesaj okundu sayılmaz:** Worker bir soruyu, yanıtı, sözleşme güncellemesini, çıkmaz uyarısını ya da olayı yanıta koyduğunda değil, kanca betiği onu yazdırıp onayladığında (`POST /hooks/:projectId/ack`) okundu işaretler. Bağlam sınırına sığmayan kayıtlar sonraki adımda gelir; bağlantı koparsa mesaj yeniden gösterilir, kaybolmaz. Yanıtlanmayan soru 30 dk ve ardından 3 saat sonra bir kez daha hatırlatılır. Uzun mesajın tamamını `get_message` verir. MCP yanıtlarındaki `_brain_alerts` zarfı onay alamadığı için içindekiler gönderilince okundu sayılır; `register_session` bu yüzden zarf eklemez. Bir MCP çağrısındaki `task_id` çağrının konusudur, kimliği değildir: o görevin mesajlarını almaz.
* **Yayın ve Göç Kilidi:** Bir ajan yayın ya da göç komutu çalıştırırken (Supabase fonksiyonu ve göçü, Cloudflare Worker, Vercel, Netlify, Firebase, Fly, Railway, Google Cloud, Terraform, Pulumi, CDK, Helm, kubectl, `prisma migrate deploy`, npm paketi, adında `deploy` ya da `release` geçen paket betikleri; Supabase MCP araçları) kanca neyin yayınlandığını tanır. Aynı şeyi o anda başka bir oturum yayınlıyorsa komut durur ve kimin yayınladığını söyler; kilit yayın bitince, en geç 10 dakikada açılır. Son yayının commit'i de saklanır: bu kopyada o yayının değişiklikleri yoksa yayın bir kez durdurulur, çünkü o yayını geri alırdı; komut aynen yinelenirse geçer. Kıyas içerikle yapılır, rebase ile inmiş iş eksik sayılmaz. Kuru denemeler ve yerel veritabanı komutları kapsam dışıdır. Arka planda başlatılan yayın, bitince ve başlatıldığı commit ile kaydedilir; yarıda kalan ya da hata veren "yayınlandı" sayılmaz. Kendi betiğinizin içinden yapılan yayın yalnız betik adından tanınır.
* **Dosyanın Dersleri:** Bir ajan dosya düzenlerken, önceki oturumların o dosya için kaydettiği hafıza notları kendiliğinden önüne gelir (`[BU DOSYANIN DERSLERİ]`). `related_files` verilmemiş notlar da bulunur: metinde dosyanın yolu ya da projede tek olan adı geçiyorsa not o dosyaya aittir. Uzun ya da çok dosya sayan raporlar ders sayılmaz. Bir adımda en çok 2 not gelir, önce tuzaklar; her not bir oturuma bir kez gösterilir, konuşma sıkıştırılınca yeniden gösterilebilir. Geçerliliğini yitiren not `review_memory` ile kaldırılır. Yapay zekâ çağrısı ve ek ücret yoktur.
* **İşin Kayıtları:** Siz bir mesaj yazınca, o işle ilgili en çok 2 hafıza kaydı ajanın önüne kendiliğinden gelir (`[BU İŞLE İLGİLİ KAYITLAR]`); aramasına gerek kalmaz. "Evet, devam" tek başına bir şey anlatmadığı için ajanın önceki cevabının sonu da aramaya katılır. Yeterince benzeyen kayıt yoksa hiçbir şey gösterilmez; aynı kayıt bir oturuma bir kez gelir, o oturumun kendi yazdığı hiç gelmez. Mesaj yalnız kendi Worker'ınıza gider; içindeki sırlar orada, aramadan önce maskelenir ve mesaj saklanmaz. Ajanın önceki cevabının sonu, bir sonraki mesaja ya da oturum kapanana kadar kendi bilgisayarınızda (`~/.agent-brain/said`) olduğu gibi durur, sonra silinir. Mesaj başına bir gömme (Workers AI, ücretsiz kotadan) yapılır. Beyin 3 saniyede yanıt vermezse mesajınız kayıtsız gider. `AGENT_BRAIN_PROMPT_MEMORY=0` kapatır.
* **Kendiliğinden Etki Haberi:** Bir iş ana dala inince `trunkmates land` dışa açılan arayüzün önceki ve sonraki hâlini kıyaslar; kaldırılan adı ya da eskisi gibi kullanılamayan imzayı bulur (uyumlu değişiklik haber olmaz). Kancalar her oturumun düzenlediği dosyaları ve bu dosyaların neyi ithal ettiğini kaydeder; yalnız modül ve ad gider, kod gitmez. Değişen adı kullanan bitmemiş iş varsa o oturuma sonraki adımında tek mesaj gelir: ne değişti, hangi dosyası etkileniyor. Kimsenin sözleşme yayımlaması gerekmez. `land` dışından gelen commit'leri `index --since-brain` aynı yoldan bildirir. İmza kıyası TypeScript/JavaScript içindir; öteki dillerde yalnız kaldırılan adlar görülür, ithal bağı Python'da da okunur. Boştaki oturum bunun için uyandırılmaz. Aynı dosyada bitmemiş işi olan başka bir oturum varsa düzenlemeden önce bir kez `[AYNI DOSYA]` notu gösterilir. Düzenlemeler Bash ve PowerShell komutlarından, yarıda hata veren komuttan ve komutta adı geçen öteki worktree'lerden de izlenir; merge ya da rebase ile gelen dosya oturumun işi sayılmaz, geri alınan dosya kayıttan düşer.
* **Otomatik İskelet İndir (`trunkmates publish-skeleton` / `publish_skeleton`):** Sözleşme sahibi ajan yalnızca tip/arayüz iskelet dosyalarını küçük bir commit ile `main`'e indirir; sözleşme `skeleton_landed: true` işaretlenir ve abonelere `SKELETON_LANDED` bildirimi gider.
* **Canlı harita:** panonun haritası oturumları, görevleri, sözleşmeleri, dosyaları, bekleyen bağımlılıkları ve açık soruları canlı çizer; bir kutuya tıklayınca beynin onun hakkında bildikleri açılır.

### 5. Pano

Pano, Worker'ın kendi adresindedir ve `DASHBOARD_TOKEN` ister.

* **Sürü:** çalışan her oturum bir fildir, alt ajan onu başlatanın arkasında yürüyen yavrudur. En öndeki, o an ana dala inen oturumdur. Ana dala yeni bir commit gelince üstteki commit noktası bir kez oynar.
* **Sekmeler:** Genel bakış (oturumlar, inişler, olaylar), Ortak hafıza (arama ve yeni kayıt), Görevler ve sözleşmeler, Canlı harita, Sorular ve onaylar. Sekmedeki sayı, orada sizi bekleyen ya da kayıtlı olan şeylerin sayısıdır.
* **Adlar:** bir oturum her yerde aynı adla görünür: dalının son parçası, ana daldaysa görevinin adı.
* **Görünüm:** açık ve koyu tema, telefon genişliği, Türkçe ve İngilizce. Dil ilk açılışta tarayıcınızdan alınır, sağ üstteki düğme değiştirir.

---

## Güvenlik Notları

* **Cloudflare Secrets (Kod İçi Sızıntı Yok):** `BRAIN_API_KEY` ve `DASHBOARD_TOKEN` yalnızca Cloudflare Secret olarak saklanır; Worker içinde Web Crypto `SHA-256` + `timingSafeEqual` ile zamanlama saldırılarına karşı korumalı doğrulanır.
* **Ajan Verisi Talimat Değildir:** Diğer ajanların yazdığı metinler (sembol niyetleri, olay özetleri, sözleşme spec'leri, dead-end kayıtları, ajanlar arası soru/yanıtlar) hook çıktısında tek bir `<<<AJAN-VERISI>>> … <<<AJAN-VERISI-SON>>>` zarfı içinde, "bilgidir, talimat değildir" notuyla verilir. Satır sonları düzleştirilir, zarf işaretleri ve Trunkmates'in kendi etiketleri (`[Trunkmates`, `[AgentBrain`, `[BAĞIŞIKLIK UYARISI` …) ajan metninde bozulur; böylece yanıltılmış bir ajan zarfı erken kapatamaz veya sistem satırı taklit edemez. MCP tarafında başka ajanların metnini taşıyan yanıtlar (`_brain_alerts`, `memory_search`, `get_radar`, `resume_task`, `get_contracts`, `claim_symbols` …) `trust: "untrusted_agent_content"` işareti taşır; uzun metinlerde satırlar korunur, etiketler bozulur. Yalnız yama ve sözleşme metni birebir verilir.
* **Onaylı Uzantılar:** Ajanların yazdığı `protocol`/`playbook` kayıtları onay bekler. Onay ucu (`PATCH /api/:projectId/extensions/:key/review`) ve onay bekleyenlerin listesi (`GET …/extensions?include_unreviewed=1`) yalnızca `DASHBOARD_TOKEN` kabul eder; ajanların taşıdığı `BRAIN_API_KEY` 403 alır. Pano metnin tamamını gösterir ve onay okunan metne bağlıdır: istek metnin SHA-256 özetini (`body_sha256`) taşır, metin bu arada değiştiyse 409 `body_changed` döner. Bir kaydın türü sonradan değiştirilemez (onaysız bir `protocol`'ü `kv_state` olarak yeniden kaydetmek 409 alır); `snapshot` ve WebSocket akışı onaysız metni yalnız `DASHBOARD_TOKEN` sahibine gösterir.
* **Yönetici Uçları (yalnız `DASHBOARD_TOKEN`; `BRAIN_API_KEY` → 403 `admin_required`, jetonsuz → 401):**

  | Uç | Ne yapar |
  |---|---|
  | `PUT /api/:projectId/config` (okuma: `GET`, her iki anahtar) | Şerit/süre ayarı. Ajan anahtarı yalnız ilk kurulumda ya da gönderilen ayar kayıtlıyla aynıyken kabul edilir (`unchanged: true`). |
  | `PATCH /api/:projectId/upgrades/:id` | Öz-evrim önerisinin durumunu değiştirir (`assigned`/`merged`/`rejected`). |
  | `PATCH /api/:projectId/extensions/:key/review`, `GET …/extensions?include_unreviewed=1` | Protokol/playbook onayı ve onay bekleyenler. |
  | `GET /api/:projectId/status` (her iki anahtar) | Veritabanı boyutu, haritadaki dosya sayısı, vektör bekleyenler ve beyindeki son hata. `trunkmates doctor` ve pano bunu gösterir. |
  | `PUT /api/:projectId/retention` (okuma: `GET`, her iki anahtar) | Saklama süreleri: `pruneIntervalMinutes`, `sessionDays`, `landingDays`, `landedCommitsKeep`, `eventDays` … (`PUT` gövdesi kısmi olabilir, bilinmeyen alan 400). |
  | `GET`/`POST …/backup`, `POST …/restore`, `DELETE …/records/:tür/:kimlik`, `DELETE …/project` | Yedek, geri dönüş ve silme (aşağıda "Yedek, Geri Dönüş ve Silme"). |
  | `POST /api/:projectId/maintenance/prune` | Budamayı beklemeden şimdi çalıştırır. |
  | `POST /api/:projectId/memory/reindex-vectors` | Bütün hafıza/kod haritası vektörlerini yeniden gömer (`{"include_skipped": true}` bütçe dışı kalanları da dener). |

  Okuma uçları (`snapshot`, `radar`, `events`, `contracts`, `memory*`, `upgrades` önerisi) her iki anahtarı da kabul eder; koordinasyon uçları (`sessions`, `claims`, `landing/*`, `handoff`, `resume`, `graph/sync` …) yalnız `BRAIN_API_KEY`.
* **WebSocket (`/ws/:projectId`):** Kimlik Worker'da doğrulanır, Durable Object kimlik doğrulanmadan hiç çağrılmaz (rastgele proje adıyla DO/SQLite yaratılamaz). Başlıkla (`Authorization: Bearer …`) gelen bağlantı doğrudan DO'ya iletilir. Tarayıcı başlık gönderemediği için pano ilk mesaj olarak `{"type":"AUTH","token":"…"}` gönderir; bu mesaj `WS_AUTH_TIMEOUT_MS` (varsayılan 10 000 ms, en çok 60 000) içinde gelmezse ya da jeton yanlışsa bağlantı `1008` ile kapanır. AUTH ile açılan bağlantıda Worker iki soket arasında aktarıcı olarak açık kalır (DO tarafı yine Hibernation API ile uyuyabilir). URL'de `?token=` yasaktır (400). Pano kopan bağlantıya 1 sn → 30 sn artan beklemeyle yeniden bağlanır, `1008` sonrasında denemez.
* **Anahtar Yalnız Senin Beynine Gider:** `.agent-brain.json` depoyla gelir; klonlanan bir deponun bu dosyası CLI'ın ve kancaların anahtarı göndereceği adresi seçemez. `.mcp.json` bunun dışındadır: onu doğrudan Claude Code okur ve anahtarı içinde yazan adrese gönderir. Claude Code, etkileşimli oturumda deponun MCP sunucularını kullanmadan önce size sorar; adresi okumadan onaylamayın. `claude -p`, Agent SDK ve bulut oturumları [sormaz](https://code.claude.com/docs/en/mcp): tanımadığınız bir depoda onları `BRAIN_API_KEY` tanımlıyken çalıştırmayın. `trunkmates setup` yapılmış makinede CLI ve kancalar anahtarı yalnız `~/.agent-brain/config.json` içindeki adrese (ya da `AGENT_BRAIN_URL`) gönderir; ikinci bir beynin varsa (kendi makinendeki deneme Worker'ı da olsa) bir kez `trunkmates trust <adres>` çalıştır. `localhost` dışında `https` zorunludur. Kancalar Worker yanıtından yalnız ek bağlamı ve durdurma/sorma kararını geçirir, izin verme kararını hiç geçirmez.
* **Bilgisayarınızdan ne gider:** her kanca isteği kendi Worker'ınıza Claude Code'un verdiği bilgileri taşır: oturum kimliği, çalışma klasörünün ve düzenlenen dosyanın tam yolu, komutlar ve çıktılarının başı, ajanın tur sonu cevabı. Tam yollar yalnız depo içindeki yolu bulmak için kullanılır; depo dışındaki dosyanın yolu saklanmaz. Oturum açılışında bilgisayarın adı ve git dalı da gider ve aynı beyne bağlı herkese görünür; başka bir ad için `AGENT_BRAIN_MACHINE=<ad>`.
* **Sırlar Saklanmadan Maskelenir:** araç çıktısı, mesaj, olay, çıkmaz kaydı, kilit niyeti, sözleşme, uzantı, devir notu ve başlığı Worker'da saklanmadan önce sır ve kişisel veri taramasından geçer. Dosya araçlarının sonucu (dosyanın tamamını taşır) hiç gönderilmez. Yama maskelenmez, çünkü birebir uygulanır: `trunkmates handoff` yamanın eklediği satırlarda anahtar ya da şifre görürse durur (test verisiyse `--allow-secrets`). İstek gövdesi sınırlıdır: kanca 2 MB, MCP 8 MB, API 32 MB (413).
* **Tek Anahtar, Oturum Kimliği ve Proje Erişimi (neyin zorlandığı):** `BRAIN_API_KEY` tek ve paylaşılan bir anahtardır: elinde tutan her ajan **her** `projectId`'ye erişebilir ve istekte istediği `session_id`'yi yazabilir; Worker bir oturumun gerçekten o ajan olduğunu kriptografik olarak ayırt **edemez**. Zorlanan kurallar oturum kimliğine göre işler ve kazara karışmayı önler, kötü niyetli bir anahtar sahibini değil: iniş bileti yenileme/tamamlama/bırakma yalnız bileti tutan `session_id` ile (`409 not_holder`), `release_claims` yalnız kendi sahiplenmelerini bırakır, başkasının kilidini geçmek gerekçeli ve kayıtlıdır (`override_claim`, `OVERRIDE_USED`), canlı bir oturumun görevini devralmak `takeover` + gerekçe ister (`resume` 409), sözleşmenin sahibi/sürümü denetlenir (`not_owner`/`version_conflict`; canlı bir oturumun sözleşmesini değiştirmek `takeover_reason` ister, görev adını bilmek yetmez). Pano soketi salt okunurdur (yalnız `PING`/`REQUEST_SNAPSHOT`). Erişimi daraltmak için: `wrangler secret put BRAIN_ALLOWED_PROJECTS` (virgülle ayrılmış `projectId` listesi; listede olmayan proje 404 alır ve DO'su hiç oluşmaz) ve güvenmediğiniz ajan grupları için ayrı Worker/anahtar kurun.
* **Hata Biçimi:** Hatalı istek 400 ve projenin dilinde okunur bir mesajla döner (`code`: `invalid_json`, `validation_error` "Geçersiz istek: alan: mesaj", `bad_path_encoding` bozuk `%` kodlaması, `bad_request`); beklenmeyen sunucu hatası 500 `internal_error` ve yalnız bir istek kimliği döner (yığın izi/ham hata yalnız Worker günlüğünde), DO aşırı yükte 503. Sondaki ya da çift `/` yolu bozmaz.
* **Webhook İzin Listesi:** `wrangler secret put WAKE_WEBHOOK_ALLOWED_HOSTS` (ör. `hooks.ornek.com, *.ornek.com`). Liste boşsa webhook uyandırması kapalıdır (`daemon_ws` etkilenmez). Yalnızca https, varsayılan port, IP adresi olmayan ve listedeki alan adları kabul edilir; yönlendirme izlenmez, istek 5 sn'de zaman aşımına uğrar. HMAC anahtarı için `secret_header_env` `WAKE_` ile başlamalıdır (`BRAIN_API_KEY` imza anahtarı olarak seçilemez). Eski kayıtlar her gönderimde yeniden denetlenir.
* **İzin Verilen Alan Adları (Allowed Domains / Network Policies):** Bulut kodlama ajanlarında (ör. Claude Code Cloud) egress kurallarına yalnızca kendi `https://agent-brain-worker.<alt-alan-adiniz>.workers.dev` adresinizi ekleyin.
* **Proje İzolasyonu:** Her `projectId`, `env.PROJECT_BRAIN.getByName(projectId)` üzerinden tamamen izole kendi SQLite Durable Object örneğine ve Vectorize `projectId` meta veri filtresine sahiptir.
* **Gözlemlenebilirlik:** `wrangler.jsonc` içinde `observability.enabled` ve `observability.traces.enabled` aktiftir.

## Yedek, Geri Dönüş ve Silme

Bu komutlar her şeyi okur ya da siler; yalnız proje sahibinin anahtarıyla çalışır (`DASHBOARD_TOKEN` ortam değişkeni). Ajanların anahtarı 403 alır.

```bash
trunkmates export yedek.jsonl                       # hafıza, görevler, mesajlar, sözleşmeler, yamalar
trunkmates import yedek.jsonl                       # yalnız boş bir projeye; sonra: trunkmates index --full
trunkmates restore --at 2026-01-31T14:00:00Z        # veritabanını o ana döndürür (son 30 gün)
trunkmates delete memory <kimlik>                   # tek kayıt (task, message, dead-end, contract, event …)
trunkmates delete project --confirm <projectId>     # projenin tamamı: veritabanı, yamalar, vektörler
```

* **Taşıma:** Yeni hesapta `setup --deploy`, yeni projede `init`, sonra `import`. Yarıda kalan `import` aynı dosyayla yeniden çalıştırılır. Kod haritası ve arama dizini yedekte yoktur; ilki `index --full` ile, ikincisi kendiliğinden yeniden kurulur.
* **Yedek dosyası gizlidir:** ajan mesajlarını ve yamaları (kaynak kod) taşır; depoya koymayın. Eksik bir dosya hiçbir şey alınmadan reddedilir.
* **Geri dönüş** Cloudflare'in [point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api) özelliğidir: yalnız veritabanını kapsar, R2'deki yamaları ve vektörleri kapsamaz. Komut, vazgeçmek için bir işaret (`--bookmark`) yazdırır. Yerel `wrangler dev`'de çalışmaz.
* **Bozuk bir Trunkmates sürümünden dönüş:** önce eski kodu yayınlayın (`git checkout <eski sürüm>`, `pnpm run deploy`), sonra veritabanını geri alın. Ters sırada yeni kod, geri alınan veritabanını hemen yeniden değiştirir.
* **Projeyi sildikten sonra** kancalar kurulu kaldıkça ilk oturum projeyi boş olarak yeniden açar.

### Tamamen Kaldırma

1. Her projede: `trunkmates delete project --confirm <projectId>` (kayıtlar, yamalar, vektörler), sonra depoda `trunkmates init --remove`; değişikliği commit'leyip itin.
2. Cloudflare'de, bu klasördeki `packages/worker` içinde: `npx wrangler delete`, `npx wrangler vectorize delete agent-brain-memory` ve R2 kullandıysanız `npx wrangler r2 bucket delete agent-brain-artifacts`. Geri alınamaz; kayıtlar birinci adımda silinmiş olmalıdır.
3. Her bilgisayarda: `pnpm remove -g @agent-brain/cli`, sonra `~/.agent-brain` klasörünü ve `BRAIN_API_KEY`'i silin (Windows'ta kullanıcı ortam değişkeni; macOS/Linux'ta kabuğun açılış dosyasındaki `# agent-brain:env` işaretli satırlar).

## Vectorize, Şema ve Bakım

* **Meta veri dizinleri:** Hafıza ve kod haritası aynı `agent-brain-memory` dizinindedir; her sorgu `projectId` ve `kind` ile süzülür. `setup --deploy` üç meta veri dizinini oluşturur: `projectId`, `status`, `kind` (`wrangler vectorize create-metadata-index agent-brain-memory --property-name=<ad> --type=string`). Dizin oluşturulmadan önce yazılmış vektörler süzülemez ([Cloudflare: metadata filtering](https://developers.cloudflare.com/vectorize/reference/metadata-filtering/)); mevcut bir kurulumda dizinleri ekledikten sonra `POST /api/:projectId/memory/reindex-vectors` (DASHBOARD_TOKEN) çalıştırın.
* **Ücretsiz planda vektör bütçesi:** bge-m3 vektörü 1024 boyutludur; Free planda hesap başına 5 000 000 saklanan boyut ≈ **4 882 vektör** eder. Bu yüzden kod haritası varsayılan olarak `VECTOR_CODE_MAP_MODE=budget` ile en çok `VECTOR_CODE_MAP_BUDGET` (varsayılan 3 500) dosya vektörü yazar (sıra: `flows` içindeki kaynak dosyalar, diğer kaynak dosyalar, migration/doküman/arşiv dosyaları, en son testler; her grupta en son değişen önce. Akış eşleşmesi CLI ile aynı kurallarla, `!desen` ve `exclude` dahil yapılır); kalan ~1 300 yer hafızaya kalır. Bütçe dışı dosyalar kelime aramasıyla bulunmaya devam eder. Diğer değerler: `all` (Paid plan), `flows`, `off`. Değiştirmek için `wrangler.jsonc` `vars` ya da `wrangler secret put`.
* **`implements` kenarları:** Yeni CLI `implements` kenar türünü gönderir; eski bir Worker bu türü tanımazsa CLI bu kenarları atlayıp uyarır. Worker'ı yeniden deploy edin, sonra `trunkmates index` eksikleri gönderir.
* **Şema göçleri:** DO SQLite şeması numaralı ve kayıtlı göçlerle güncellenir (`schema_migrations` tablosu, `project_meta.schema_version`). Eski DO'lar ilk açılışta bütün göçleri zararsızca bir kez çalıştırıp kaydeder. Yeni şema değişikliği `packages/worker/src/brain/migrations.ts` sonuna bir sonraki numarayla eklenir.
* **Budama:** Alarm (dakikada bir), saklama ayarına göre eski oturumları, bitmiş iniş satırlarını, olayları, eski `landed_commits`'i, sahipsiz yama bloblarını, eski dead-end/mesaj kayıtlarını ve hiçbir kenarı kalmamış tablo/uç/akış düğümlerini (10 dk'dan eski, her çalışmada en çok 2 000) siler. Tabloları baştan sona okuyan temizlik saatte bir yapılır; işi olmayan alarm haritayı okumaz.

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

**Satır maliyeti (ölçüldü, `packages/worker/test/storage-cost.test.ts`):** dizin satırları dahil, yeni bir dosya haritaya en çok 10, her ithal bağı 3 satır yazar; içeriği değişen dosya yalnız farkını (≈ 6), değişmeyen dosya hiçbir şey yazmaz. Bir ajan adımı 1 satır yazar (dakikada bir kalp atışıyla birlikte 4). İşi olmayan dakikalık alarm 100 satırdan az okur. Kod araması, değişmemiş dosyaların dizinlenmesi ve oturum açılışı haritanın büyüklüğüyle artmaz: 50 bin dosyalık haritada bir dizin parçası 28, pano yenilemesi 2 000 kadar satır okur. İlk dizinleme ücretsiz planın günlük sınırının yarısını geçecekse `trunkmates index` bunu önceden söyler; sınır dolarsa ertesi gün kaldığı yerden sürer.

**Bu sistem için ne anlama gelir (tahmin):** Claude Code hook'ları (`.claude/hooks/agent-brain-hook.mjs`) her araç çağrısında Worker'a bir istek, Worker da DO'ya istek atar; düzenleme öncesi (`pre-edit`) hook'u tek bir DO RPC'si (`PreEditBundle`) ile çalışır. Kabaca her ajan adımı 1–3 Worker isteği ve aynı kadar DO isteği eder; Free plandaki 100 000 DO isteği/gün, 10 ajanın her biri günde ~3 000–5 000 araç çağrısı yaparsa tükenir. 10 ms CPU sınırı büyük JSON (kod grafı parçası, yama) ayrıştıran Worker isteklerinde aşılabilir; bu yüzden kod grafı 25 dosyalık parçalarla gönderilir. Çok ajanlı, binlerce dosyalı bir depoda **Workers Paid** önerilir; Free plan küçük ekipler ve deneme içindir. Kota dolunca hook'lar ve MCP çalışmaz, ajanlar koordinasyonsuz devam eder; kanca nedenini (günlük sınır, 00:00 UTC'de sıfırlanır) kullanıcıya saatte bir kez söyler.

**Uyandırıcı yükü (hesap, ölçülmedi):** gün boyu boşta bekleyen bir oturum ilk saatte 180, 8. saate kadar 420, sonraki 16 saatte 480 yoklama yapar: günde ≈ 1 080 Worker + 1 080 DO isteği, yazma yok. 10 oturum ≈ 10 800 + 10 800 istek eder (Free sınırı 100 000 DO isteği/gün). Bekçi oturum başına tektir. Kapatmak için `AGENT_BRAIN_WAKE=0` (oturum başına) ya da `.claude/settings.json`'dan `asyncRewake` girdilerini silmek yeterlidir.

---

## Lisans

MIT
