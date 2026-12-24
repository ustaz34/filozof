import { type Lang, lang as spoken } from "@agent-brain/shared";

/** What the brain answers to `GET usage`. */
export interface UsageAnswer {
  since: string;
  counted_since: string | null;
  uses: Record<string, number>;
  sessions: number;
  landings: number;
  memories_saved: number;
  memories_retired: number;
  /** Every MCP tool there is. */
  tools: string[];
}

/** Turkish, English. */
const NOTES: ReadonlyArray<readonly [string, string, string]> = [
  ["note:lessons", "dosyanın eski dersi gösterildi", "an earlier lesson about the file was shown"],
  ["note:related", "işle ilgili kayıt kendiliğinden gösterildi", "records about the task came up by themselves"],
  ["note:error_solution", "yinelenen hatanın çözümü gösterildi", "the fix of a recurring error was shown"],
  ["error_again", "  çözümü görüldüğü hâlde aynı oturumda yeniden çıktı", "  came back in the same session although its fix was shown"],
  ["note:error_asked", "çözümün kaydedilmesi istendi", "a session was asked to write down a fix"],
  ["error_solved", "  çözüm kaydedildi", "  a fix was written down"],
  ["note:error_loop", "aynı hatada dönen ajan uyarıldı", "an agent going in circles was told so"],
  ["note:same_file", "aynı dosyada başka oturum olduğu söylendi", "another session in the same file was pointed out"],
  ["line_overlap", "aynı satırların değiştiği söylendi", "two sessions on the same lines were pointed out"],
  ["interface_notice", "inen değişikliğin eldeki işi etkilediği söylendi", "a landed change that touches open work was pointed out"],
  ["note:edit_held", "kilitli dosyada düzenleme durduruldu", "an edit of a locked file was stopped"],
  ["note:deploy_held", "eş zamanlı yayın durduruldu", "a second deploy at the same time was stopped"],
  ["note:dead_end", "daha önce çıkmaz olan yol söylendi", "a way that had failed before was pointed out"],
  ["broken_checks", "inişten sonra bozulan denetim haber verildi", "a check that broke after a landing was reported"],
  ["note:message", "oturumlar arası mesaj iletildi", "messages between sessions were delivered"],
  ["note:answer", "mesaj yanıtı iletildi", "answers were delivered"],
  ["note:contract", "sözleşme değişikliği bildirildi", "contract changes were reported"],
  ["work_backup", "kod yedeği alındı", "work was backed up"]
];

export function formatUsage(r: UsageAnswer, lang: Lang = spoken()): string {
  const tr = lang === "tr";
  const row = (n: number, text: string) => `  ${String(n).padStart(6)}  ${text}`;
  const out = [tr ? `Trunkmates kullanım raporu, ${r.since} gününden bugüne` : `Trunkmates usage since ${r.since}`];
  if (!r.counted_since || r.counted_since > r.since) {
    out.push(tr ? `(Sayım ${r.counted_since ?? "henüz"} ${r.counted_since ? "günü başladı" : "başlamadı"}; öncesi görünmez.)` : `(Counting ${r.counted_since ? `began on ${r.counted_since}` : "has not begun"}; nothing before that is shown.)`);
  }
  out.push("", row(r.sessions, tr ? "oturum" : "sessions"), row(r.landings, tr ? "iniş" : "landings"), row(r.memories_saved, tr ? "yeni hafıza kaydı" : "new memories"), row(r.memories_retired, tr ? "gözden geçirilip kaldırılan hafıza kaydı" : "memories reviewed and retired"));
  const at = (name: string) => r.uses[name] ?? 0;
  const seen = NOTES.filter(([k]) => at(k) > 0);
  const quiet = NOTES.filter(([k]) => at(k) === 0);
  out.push("", tr ? "Kendiliğinden yapılanlar:" : "Done without being asked:", ...(seen.length > 0 ? seen.map(([k, t, e]) => row(at(k), tr ? t : e)) : [tr ? "  yok" : "  none"]));
  if (quiet.length > 0) out.push(tr ? "Hiç gerekmeyenler:" : "Never needed:", ...quiet.map(([, t, e]) => `          ${(tr ? t : e).trim()}`));
  const called = r.tools.filter((t) => at(`mcp:${t}`) > 0).sort((a, b) => at(`mcp:${b}`) - at(`mcp:${a}`));
  out.push("", tr ? "Ajanların çağırdığı araçlar:" : "Tools agents called:", ...(called.length > 0 ? called.map((t) => row(at(`mcp:${t}`), t)) : [tr ? "  yok" : "  none"]));
  const unused = r.tools.filter((t) => at(`mcp:${t}`) === 0);
  if (unused.length > 0) out.push(tr ? "Hiç çağrılmayan araçlar:" : "Tools never called:", `          ${unused.join(", ")}`);
  return out.join("\n");
}
