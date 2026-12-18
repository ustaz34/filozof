// Komut başına izinli bayraklar. Bilinmeyen bayrak sessizce yok sayılmaz: `land --help` ya da `land --dry-rn`
// gibi bir yazım gerçek bir işlem başlatmasın diye komut hiçbir şey yapmadan durur (2026-12-18 olayı:
// `agent-brain land --help` yardım yerine gerçek iniş başlattı).

/**
 * Her komutta geçerli bayraklar: `session` oturum kimliğini ezer (defaultSessionId); `url` ve `api-key`
 * Worker istemcisini kuran createClientFromEnv'de her komut için okunur.
 */
export const ORTAK_BAYRAKLAR = ["session", "help", "url", "api-key"] as const;

export const KOMUT_BAYRAKLARI: Readonly<Record<string, readonly string[]>> = {
  setup: ["yes", "y", "deploy", "url", "api-key", "routine-url", "routine-token", "no-persist-key"],
  init: ["yes", "y", "skip-migrate", "project", "branch", "url", "redetect-lanes", "redetect-flows", "api-key", "routine-url"],
  doctor: ["api-key", "url"],
  worktree: ["base"],
  status: ["scope"],
  handoff: ["no-commit", "phase", "goal", "next", "dead-end", "no-push", "profile"],
  resume: ["apply-patch"],
  land: ["task", "dry-run", "chunk-files", "wait-seconds", "override-reason"],
  index: ["full", "files", "since-brain", "chunk-files"],
  "publish-skeleton": ["typecheck", "skip-typecheck", "no-push"],
  daemon: ["task", "url", "api-key"],
  channel: ["task", "url", "api-key"],
  "wake-register": ["kind", "url", "task", "id", "secret-env", "events"],
  "migrate-memory": ["dry-run", "yes", "y", "from", "from-beyin", "claude-config-dir"],
  "migrate-tasks": ["dry-run", "yes", "y", "from-beyin", "max-age-days", "files"],
  "config-sync": []
};

/** Yardım istendi mi: `--help`, `-h` ya da komut adı olarak `help`. */
export function yardimIstendi(command: string, positionals: readonly string[], flags: Record<string, unknown>): boolean {
  return command === "help" || command === "--help" || command === "-h" || flags.help !== undefined || positionals.includes("-h");
}

/** Komutun tanımadığı bayraklar (`--` önekiyle). Bilinmeyen komut için boş liste: o yardıma düşer. */
export function bilinmeyenBayraklar(command: string, flags: Record<string, unknown>): string[] {
  const izinli = KOMUT_BAYRAKLARI[command];
  if (!izinli) return [];
  const kume = new Set<string>([...izinli, ...ORTAK_BAYRAKLAR]);
  return Object.keys(flags).filter((k) => !kume.has(k)).map((k) => `--${k}`);
}

export function bilinmeyenBayrakMesaji(command: string, bilinmeyen: readonly string[]): string {
  const izinli = [...(KOMUT_BAYRAKLARI[command] ?? []), ...ORTAK_BAYRAKLAR].map((k) => `--${k}`).join(", ");
  return `'${command}' bu bayrakları tanımıyor: ${bilinmeyen.join(", ")}. Hiçbir işlem yapılmadı. Geçerli bayraklar: ${izinli}. Yardım: agent-brain --help`;
}
