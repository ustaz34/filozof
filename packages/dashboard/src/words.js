// The page is written in English; the Turkish of every text in it stands here, by its English.

const TURKISH = {
  "Trunkmates dashboard": "Trunkmates panosu",
  "Not connected": "bağlı değil",
  "Refresh": "Yenile",
  "Connection": "Bağlantı",
  "Connecting to the brain": "Beyne bağlanılıyor",
  "What every agent reads before it starts": "Her ajanın işe başlamadan okudukları",
  "Who is on what, and what others may rely on": "Kim neyin üzerinde, ötekiler neye güvenebilir",
  "Choose a box to see what the brain knows about it": "Bir kutu seçin, beynin bildiklerini görün",
  "What agents ask, and what waits for your word": "Ajanların sordukları ve sizi bekleyenler",
  "The newest commit on the trunk": "Ana daldaki en yeni commit",
  "trunk": "ana dal",
  "Connect to your brain": "Beyninize bağlanın",
  "The project id is in .agent-brain.json. The owner's key is the DASHBOARD_TOKEN you got when you set up the brain.": "Proje kimliği .agent-brain.json dosyasında yazar. Sahip anahtarı, beyni kurarken aldığınız DASHBOARD_TOKEN'dır.",
  "Project id": "Proje kimliği",
  "my-project": "projem",
  "Owner's key": "Sahip anahtarı",
  "Connect": "Bağlan",
  "Cancel": "Vazgeç",
  "Views": "Görünümler",
  "Overview": "Genel bakış",
  "Shared memory": "Ortak hafıza",
  "Tasks and contracts": "Görevler ve sözleşmeler",
  "Live map": "Canlı harita",
  "Questions and approvals": "Sorular ve onaylar",
  "Sessions": "Oturumlar",
  "Landings": "İnişler",
  "Events": "Olaylar",
  "Tell all agents something": "Bütün ajanlara bir şey söyleyin",
  "Message": "Mesaj",
  "Event type": "Olay türü",
  "Note": "Not",
  "Interface changed": "Arayüz değişti",
  "Contract updated": "Sözleşme güncellendi",
  "Dependency ready": "Bağımlılık hazır",
  "Blocked": "Takıldı",
  "Handoff": "Devir",
  "Landed": "İndi",
  "everyone": "herkes",
  "Who gets it": "Kime gitsin",
  "A lane or a session; empty for everyone": "Bir şerit ya da oturum; boşsa herkese gider",
  "Send": "Gönder",
  "Search by meaning or by word": "Anlama ya da kelimeye göre arayın",
  "Search the memory": "Hafızada ara",
  "Search": "Ara",
  "Add a memory": "Kayıt ekle",
  "What every agent should know": "Her ajan neyi bilmeli?",
  "Kind": "Tür",
  "Architecture": "Mimari",
  "Contract": "Sözleşme",
  "Pitfall": "Tuzak",
  "Convention": "Kural",
  "Where it holds": "Nerede geçerli?",
  "everywhere": "her yerde",
  "A folder such as apps/web; empty for the whole project": "apps/web gibi bir klasör; boşsa bütün proje",
  "Save": "Kaydet",
  "Tasks": "Görevler",
  "Symbols held right now": "Şu an tutulan semboller",
  "Contracts": "Sözleşmeler",
  "Nothing is chosen yet.": "Henüz bir şey seçilmedi.",
  "Extensions": "Uzantılar",
  "Upgrade proposals": "İyileştirme önerileri",
  "Questions between agents": "Ajanlar arası sorular",
  "Dead ends": "Çıkmaz yollar"
};

export const LANGUAGE_NAMES = { tr: "Türkçe", en: "English" };
const LS_LANG = "agent_brain_lang";

function firstLang() {
  let chosen = null;
  try {
    chosen = localStorage.getItem(LS_LANG);
  } catch {
    // a browser that keeps nothing, or no browser at all
  }
  if (chosen === "tr" || chosen === "en") return chosen;
  return /^tr\b/i.test(globalThis.navigator?.language ?? "") ? "tr" : "en";
}

let lang = firstLang();

export const pageLang = () => lang;
export const say = (tr, en) => (lang === "tr" ? tr : en);
export const locale = () => say("tr-TR", "en-GB");
export function speak(next) {
  lang = next;
}

/** Chosen by hand: it holds for this browser until it is changed again. */
export function keepLang(next) {
  localStorage.setItem(LS_LANG, next);
}

const ATTRIBUTES = ["title", "aria-label", "placeholder", "data-title", "data-subtitle"];

/** Every text of the page that a reader sees, with the way to write it back. */
export function* pageTexts(doc) {
  const texts = doc.createTreeWalker(doc.documentElement, 4 /* NodeFilter.SHOW_TEXT */);
  for (let n = texts.nextNode(); n; n = texts.nextNode()) {
    const text = n.data.trim();
    if (text && !["SCRIPT", "STYLE"].includes(n.parentNode.nodeName)) yield { text, write: (s) => (n.data = n.data.replace(text, () => s)) };
  }
  for (const name of ATTRIBUTES) {
    for (const node of doc.querySelectorAll(`[${name}]`)) yield { text: node.getAttribute(name), write: (s) => node.setAttribute(name, s) };
  }
}

export function translatePage(doc) {
  if (lang !== "tr") return;
  doc.documentElement.lang = "tr";
  for (const { text, write } of [...pageTexts(doc)]) if (Object.hasOwn(TURKISH, text)) write(TURKISH[text]);
}

export const hasTurkish = (text) => Object.hasOwn(TURKISH, text);
