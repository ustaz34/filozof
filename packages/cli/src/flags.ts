// Komut başına izinli bayraklar. Bilinmeyen bayrak sessizce yok sayılmaz: `land --help` ya da `land --dry-rn`
// gibi bir yazım gerçek bir işlem başlatmasın diye komut hiçbir şey yapmadan durur (2026-12-18 olayı:
// `trunkmates land --help` yardım yerine gerçek iniş başlattı).
import { say } from "@agent-brain/shared";

/**
 * Her komutta geçerli bayraklar: `session` oturum kimliğini ezer (defaultSessionId); `url` ve `api-key`
 * Worker istemcisini kuran createClientFromEnv'de her komut için okunur.
 */
export const ORTAK_BAYRAKLAR = ["session", "help", "url", "api-key"] as const;

export const KOMUT_BAYRAKLARI: Readonly<Record<string, readonly string[]>> = {
  setup: ["yes", "y", "deploy", "url", "api-key", "routine-url", "routine-token", "no-persist-key"],
  init: ["yes", "y", "skip-migrate", "project", "branch", "url", "redetect-lanes", "redetect-flows", "open-http-hooks", "api-key", "routine-url", "remove", "lang"],
  trust: [],
  doctor: ["api-key", "url"],
  worktree: ["base"],
  status: ["scope"],
  report: ["days", "json"],
  handoff: ["no-commit", "phase", "goal", "next", "dead-end", "no-push", "profile", "clear-patch", "takeover", "allow-secrets"],
  resume: ["apply-patch", "takeover", "json"],
  recover: [],
  "backup-work": [],
  land: ["task", "dry-run", "chunk-files", "wait-seconds", "override-reason", "fresh-baseline", "all-tests", "accept-test-change"],
  index: ["full", "files", "since-brain", "chunk-files"],
  "publish-skeleton": ["typecheck", "skip-typecheck", "no-push"],
  daemon: ["task", "url", "api-key"],
  channel: ["task", "url", "api-key"],
  "wake-register": ["kind", "url", "task", "id", "secret-env", "events"],
  "migrate-memory": ["dry-run", "yes", "y", "from", "from-beyin", "claude-config-dir"],
  "migrate-tasks": ["dry-run", "yes", "y", "from-beyin", "max-age-days", "files"],
  "config-sync": [],
  export: [],
  import: [],
  restore: ["at", "bookmark", "confirm"],
  delete: ["confirm"]
};

/** Flags without a value: the word after one is an argument of its own (`publish-skeleton --skip-typecheck id a.ts`). */
const NO_VALUE = new Set([
  "yes", "y", "help", "json", "version", "deploy", "no-persist-key", "skip-migrate", "redetect-lanes", "redetect-flows", "open-http-hooks", "remove",
  "no-commit", "no-push", "clear-patch", "takeover", "allow-secrets", "apply-patch", "dry-run", "fresh-baseline", "all-tests", "accept-test-change", "full", "since-brain", "skip-typecheck"
]);
/** `--from-beyin` alone means the default folder. */
const VALUE_OPTIONAL = new Set(["from-beyin"]);
/** How many arguments a command takes; one more is a slip of the pen, not something to skip. */
const MAX_ARGS: Readonly<Record<string, number>> = { trust: 1, worktree: 1, handoff: 1, resume: 1, recover: 2, "publish-skeleton": Infinity, export: 1, import: 1, delete: 2 };

export interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
  /** What could not be read as meant. The command must not run: `land -dry-run` once landed for real. */
  problems: string[];
}

export function parseArgs(argv: string[]): ParsedArgs {
  const command = argv[0] ?? "help";
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const problems: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "-h") flags.help = true;
    else if (token === "-y") flags.yes = true;
    else if (token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      const key = token.slice(2, eq > 2 ? eq : undefined);
      const next = argv[i + 1];
      if (NO_VALUE.has(key)) {
        const value = eq > 2 ? token.slice(eq + 1) : "true";
        if (value === "true") flags[key] = true;
        else if (value !== "false") problems.push(say(`--${key} değer almaz ('${value}')`, `--${key} takes no value ('${value}')`));
      } else if (eq > 2) flags[key] = token.slice(eq + 1);
      else if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
        if (!VALUE_OPTIONAL.has(key) && KOMUT_BAYRAKLARI[command] && bilinmeyenBayraklar(command, { [key]: true }).length === 0) problems.push(say(
          `--${key} bir değer ister`,
          `--${key} needs a value`
        ));
      }
    } else if (token.startsWith("-")) {
      const word = token.replace(/^-+/, "");
      problems.push(say(
        `'${token}' anlaşılmadı${word ? `; '--${word}' mi demek istediniz?` : ""}`,
        `'${token}' was not understood${word ? `; did you mean '--${word}'?` : ""}`
      ));
    } else positionals.push(token);
  }
  if (KOMUT_BAYRAKLARI[command]) for (const extra of positionals.slice(MAX_ARGS[command] ?? 0)) problems.push(say(
    `'${command}' şu fazladan sözcüğü almaz: '${extra}'`,
    `'${command}' does not take this extra word: '${extra}'`
  ));
  return { command, positionals, flags, problems };
}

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
  return say(
    `'${command}' bu bayrakları tanımıyor: ${bilinmeyen.join(", ")}. Hiçbir işlem yapılmadı. Geçerli bayraklar: ${izinli}. Yardım: trunkmates --help`,
    `'${command}' does not know these flags: ${bilinmeyen.join(", ")}. Nothing was done. Valid flags: ${izinli}. Help: trunkmates --help`
  );
}
