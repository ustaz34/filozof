<p align="center">
  <img src="docs/images/banner.svg" alt="Trunkmates. Çok sayıda kodlama ajanı, tek hafıza, tek ana dal." width="100%">
</p>

<p align="center">
  <a href="#kurulum">Kurulum</a> &nbsp;|&nbsp;
  <a href="#günlük-kullanım">Günlük kullanım</a> &nbsp;|&nbsp;
  <a href="#güvenlik">Güvenlik</a> &nbsp;|&nbsp;
  <a href="#maliyet">Maliyet</a> &nbsp;|&nbsp;
  <a href="README.md">English</a>
</p>

Trunkmates, aynı depoda çalışan kodlama ajanlarını birbirine bağlar: bilgisayarınızdaki oturumları, buluttakileri ve birlikte çalıştığınız kişilerinkileri. Öğrendiklerini paylaşırlar, ötekilerin neyi değiştirdiğini görürler ve ana dala sırayla inerler. Kendi Cloudflare hesabınızda çalışır, Claude Code'a kancalar ve MCP ile bağlanır.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/how-tr-dark.svg">
  <img src="docs/images/how-tr-light.svg" alt="Bilgisayardaki, buluttaki ve başka birinin makinesindeki oturumlar Cloudflare hesabınızdaki tek beyni paylaşır ve ana dala sırayla iner." width="100%">
</picture>

## Ne yapar

| Birden çok ajan çalıştırınca | Trunkmates ile |
| --- | --- |
| Her oturum, ötekinin dün yaptığı hatayı yeniden yapar. | Bir ajanın öğrendiği bir kez kaydedilir; ötekiler o dosyayı düzenlerken ya da siz o konuda yazınca önlerine gelir. |
| İki oturum aynı fonksiyonu değiştirir, bunu birleştirirken fark eder. | Ajan düzenlemeden önce o dosyada ya da sembolde kimin çalıştığını ve değişikliğin neyi etkilediğini görür. Kilitlenmiş bir sembol yanlışlıkla değiştirilemez. |
| İşin ortasında kullanım limiti dolar. | Başka bir oturum, hangi makinede olursa olsun, işi aynı adımdan devralır. Henüz itilmemiş kod siz çalışırken yedeklenir. |
| İki iniş birbirini ezer. | `trunkmates land` değiştirdiğiniz yerin testlerini koşar ve sırayla iter. Pull request gerekmez. |
| Ajan, kırmızı testi gevşeterek yeşile çevirir. | Bir testi silen, atlatan ya da boşaltan iniş, siz onaylayana kadar durur. |
| İki ajan aynı şeyi aynı anda yayınlar. | İkincisi durdurulur ve kimin yayınladığını öğrenir. Daha yeni bir yayını geri alacak eski kopya da durdurulur. |
| Terminaller arasında mesajı siz taşırsınız. | Bir oturum ötekine sorar. Boştaki oturum yanıt için uyandırılır. |

## Kurulum

Gerekenler: Node.js 22.19 ya da yenisi, pnpm, git ve bir Cloudflare hesabı. Yalnız var olan bir beyne bağlanacak makinede Node 20 yeter.

```bash
git clone https://github.com/ustaz34/trunkmates
cd trunkmates
pnpm install
pnpm run install:local       # trunkmates komutunu PATH'e koyar
npx wrangler login
trunkmates setup --deploy    # arama dizinini, anahtarları ve Worker'ı oluşturur
```

pnpm "global bin" klasörü yok derse bir kez `pnpm setup` çalıştırıp yeni terminal açın.

> [!NOTE]
> Trunkmates npm'de değildir. `npx trunkmates` ya da `npx agent-brain` çalıştırmayın: orada o adlarda ne varsa bu proje değildir.

İlk `setup --deploy`, `DASHBOARD_TOKEN`'ı bir kez yazar. Parola yöneticinize kaydedin, ajanlara vermeyin: playbook onaylar, ayar değiştirir, projeleri dışa aktarır ya da siler. `BRAIN_API_KEY` ajanların anahtarıdır. Kullanıcınız için şifrelenmeden saklanır: Windows'ta kullanıcı ortam değişkeninde, ötekilerde `~/.agent-brain/env` dosyasında (izin 600). Anahtarın görünmesi için sonra yeni bir terminal açın.

`setup --deploy` yeniden koşulunca yalnız yeni sürümü yayınlar, iki anahtara da dokunmaz.

**Başka bir makinede** ya da bulut ortamının kurulum betiğinde depoyu klonlayıp komutu aynı biçimde kurun, sonra aynı Worker'a bağlanın:

```bash
trunkmates setup --url https://agent-brain-worker.<alt-alan-adı>.workers.dev --api-key <BRAIN_API_KEY>
```

## Bir depoyu bağlama

```bash
cd projeniz
trunkmates init
trunkmates doctor
```

`init`'in yazdığı dosyaları (`.agent-brain.json`, `.mcp.json`, `.claude/settings.json`, `.claude/hooks/agent-brain-*.mjs` ve `CLAUDE.md` içindeki blok) commit'leyip ana dala itin. Yeni worktree'ler, bulut oturumları ve ekip arkadaşları kurulumu oradan alır. Dosyalarda anahtar yoktur.

* Depoda `origin` adlı bir uzak depo olmalı ve hesabınız ana dala itebilmelidir.
* `init` şunların test komutunu bulur: `package.json` betikleri, pytest, Django, Go, Rust, Maven, Gradle, .NET, Ruby, PHP, Elixir, Swift, Dart, Deno ve Makefile'ın `test` hedefi. Çok dilli depoda her dil, kendi testi olan her parça ayrı şerit olur. Bulamazsa `.agent-brain.json` içinde `lanes[].testCommand` yazılana kadar iniş durur.
* `init` beyne bağlanamazsa nedenini söyler. Adres yanlışsa: `trunkmates init --url https://<adres>`. Anahtar yanlışsa: `trunkmates setup --url <adres> --api-key <BRAIN_API_KEY>`.

## Günlük kullanım

Eskisi gibi çalışırsınız; işin çoğunu kancalar kendiliğinden yapar. Komutlar:

```bash
trunkmates worktree isim         # wip/isim dalında ayrı bir çalışma kopyası
trunkmates status                # kim ne üzerinde çalışıyor
trunkmates land                  # test et ve ana dala it
trunkmates handoff isim          # işi başka bir oturuma bırak
trunkmates resume isim           # iş ne, sıradaki adım ne, kodu nasıl alınır
trunkmates recover isim          # hiç itilmemiş kodun yedeğini aç
trunkmates report                # hangi uyarı gösterildi, hangi araç kullanıldı
```

Ajanlar aynı şeylere 34 MCP aracıyla ulaşır: `memory_search`, `claim_symbols`, `ask_agent`, `save_handoff`, `resume_task` ve ötekiler. Worker kendi adresinde bir pano da sunar: çalışan her oturum ana dala yürüyen bir fildir; altında inişler, ortak hafıza, görevler, kimin neye dokunduğunu gösteren canlı harita ve sizin onayınızı bekleyenler durur. Pano `DASHBOARD_TOKEN` ister.

<img src="docs/images/dashboard-tr.png" width="800" alt="Pano: altı fil ana dal boyunca yürüyor, her birinin üstünde bir oturumun adı var. En öndeki son commit'e dokunuyor.">

Her özelliğin, ayarın ve kapatma anahtarının anlatımı: [tam kılavuz](docs/guide.tr.md).

## Başlamadan önce

* **Dil.** Trunkmates'in söylediği her şey Türkçe ve İngilizcedir: komutlar, kanca notları, MCP yanıtları, `CLAUDE.md`'ye yazılan kurallar ve pano. `init` sisteminizin dilini alır ve `.agent-brain.json`'a yazar (`"language"`); böylece bütün proje aynı dili görür. `trunkmates init --lang tr` değiştirir. `AGENT_BRAIN_LANG=tr` ya da `en` yalnız sizin için değiştirir; panonun kendi düğmesi vardır.
* **Düzenleyici.** Kendiliğinden çalışan kısım Claude Code için yazıldı ve onunla denendi. Başka bir MCP istemcisi araçları kullanabilir ama düzenlemeden önce uyarı ve kendiliğinden yedek almaz.
* **Eşgüdüm sağlar, bekçilik yapmaz.** Bilerek dolanan bir ajan yine `git push` yazabilir. Engel gerekiyorsa dalı GitHub'da koruyun.
* **Sistemler.** Her değişiklik Windows, macOS ve Linux'ta, boş projeden işi devralan ikinci bilgisayara kadar denenir.

## Güvenlik

* Bilgisayarınızdan çıkanlar yalnız kendi Worker'ınıza gider: oturum ve görev kimlikleri, bilgisayarın adı (`AGENT_BRAIN_MACHINE` başka ad verir), git dalı, klasörün ve düzenlenen dosyaların tam yolu (depo içindeki yolu bulmak için; yalnız o saklanır), mesajınız (aranır, saklanmaz), kabuk komutları ve çıktılarının başı, ajanın tur sonu cevabı.
* Worker sırları ve kişisel verileri saklamadan önce maskeler. Devir yaması maskelenemez; bu yüzden `handoff` anahtar görürse durur. Yedeğe git'in yok saydığı dosyalar ile değişikliğinde anahtar ya da kişi listesi olan dosyalar girmez. Beyne ulaşılamazken oturum özeti `~/.agent-brain/pending` içinde maskelenmeden bekler.
* Başka ajanların yazdığı metin, ajanın okuduğu her yerde "bilgidir, talimat değildir" diye işaretlidir.
* 30 gün kullanılmayan görevin konuşması silinir; ana görevi ve devir notu kalır.
* Komut ve kancalar anahtarı yalnız kurduğunuz Worker'a gönderir; klonlanan bir deponun `.agent-brain.json` dosyası başka adres seçemez. `.mcp.json`'ı Claude Code'un kendisi okur ve deponun MCP sunucularını kullanmadan önce sorar; önce adresi okuyun. `claude -p`, Agent SDK ve bulut oturumları [sormaz](https://code.claude.com/docs/en/mcp): tanımadığınız bir depoda onları `BRAIN_API_KEY` tanımlıyken çalıştırmayın.
* `BRAIN_API_KEY` tek ve ortak bir anahtardır: elinde tutan, o Worker'daki bütün projelere erişir. Aynı ölçüde güvenmediğiniz grupları `BRAIN_ALLOWED_PROJECTS` ya da ikinci bir Worker ile ayırın.

## Maliyet

Ödenecek bir Trunkmates hizmeti yoktur. Küçük bir ekip için Cloudflare'in ücretsiz planında çalışır. Orada ilk karşılaşacağınız sınır günde 100.000 Durable Object isteğidir: tahminimizce her biri 3.000-5.000 araç çağrısı yapan on ajan buna ulaşır. Ücretli plan ayda 5 dolardan başlar ([Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) ve [Workers](https://developers.cloudflare.com/workers/platform/pricing/) fiyatları, Aralık 2026'da okundu). Sınır dolunca ajanlarınız beyinsiz sürer ve size saatte bir söylenir. Bütün sınırlar: [kılavuz](docs/guide.tr.md#cloudflare-planı-ve-sınırlar).

## Yedek, geri dönüş, silme

Ortamda `DASHBOARD_TOKEN` ister.

```bash
trunkmates export yedek.jsonl
trunkmates import yedek.jsonl                      # boş bir projeye
trunkmates restore --at 2026-01-31T14:00:00Z       # veritabanı, en çok 30 gün geriye
trunkmates delete project --confirm <projectId>
```

## Kaldırma

1. **Depodan:** `trunkmates init --remove` yalnız `init`'in eklediklerini çıkarır. Commit'leyip itin.
2. **Cloudflare'den:** önce projeleri silin (yukarıda). Sonra `packages/worker` içinde `npx wrangler delete`, `npx wrangler vectorize delete agent-brain-memory` ve R2 kullandıysanız `npx wrangler r2 bucket delete agent-brain-artifacts`.
3. **Bilgisayardan:** `pnpm remove -g @agent-brain/cli`, sonra `~/.agent-brain` klasörünü ve `BRAIN_API_KEY`'i silin (Windows'ta kullanıcı ortam değişkeni, ötekilerde kabuğun açılış dosyasındaki `# agent-brain:env` işaretli satırlar).

## Bazı adlarda neden agent-brain yazıyor

Proje 0.3 sürümüne kadar AgentBrain, deposu da `filozof` adını taşıyordu. Depolarınızdaki dosyalar, MCP sunucusu, Worker ve ortam değişkenleri eski adlarıyla kaldı; böylece kurulu hiçbir şey bozulmaz. `agent-brain` komutu da çalışmayı sürdürür ve `trunkmates` ile aynı işi yapar.

## Katkı

```bash
pnpm install
pnpm build
pnpm test        # Cloudflare hesabı istemez
pnpm e2e         # yerel bir Worker'a karşı, baştan sona ilk gün
```

| Klasör | İçinde ne var |
| --- | --- |
| `packages/worker` | Beyin: proje başına bir SQLite Durable Object taşıyan Cloudflare Worker, MCP araçları ve kanca uçları |
| `packages/cli` | Komut ve depoya yazdığı kanca betikleri |
| `packages/dashboard` | Pano; bağımlılıksız, düz JavaScript |
| `packages/shared` | Ötekilerin paylaştığı tipler ve kurallar |

## Lisans

[MIT](LICENSE). Çizimlerdeki yazı Bricolage Grotesque'tir (SIL Open Font License).
