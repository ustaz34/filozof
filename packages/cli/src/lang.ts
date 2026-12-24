import fs from "node:fs";
import path from "node:path";
import { type Lang, asLang, speakAs } from "@agent-brain/shared";

// "C" and "POSIX" name no language: a bare shell on a Turkish system is still a Turkish system.
const named = (values: Array<string | undefined>): Lang | null => {
  const v = values.find((x) => x && !/^(C|POSIX)(\.|$)/.test(x));
  return v ? (/^tr([-_.]|$)/i.test(v) ? "tr" : "en") : null;
};

/** What the user chose: AGENT_BRAIN_LANG, else the project in or above `from` (`language` in .agent-brain.json). */
export function chosenLang(from = process.cwd(), env: NodeJS.ProcessEnv = process.env): Lang | null {
  const own = named([env.AGENT_BRAIN_LANG]);
  if (own) return own;
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    try {
      const text = fs.readFileSync(path.join(dir, ".agent-brain.json"), "utf8").replace(/^\uFEFF/, "");
      return asLang((JSON.parse(text) as { language?: unknown } | null)?.language);
    } catch (e) {
      // A file that is there and cannot be read is reported by the command that needs it.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(dir) === dir) return null;
    }
  }
}

/** Where nobody chose: the language of the system. */
export function userLang(env: NodeJS.ProcessEnv = process.env, locale = Intl.DateTimeFormat().resolvedOptions().locale): Lang {
  return named([env.AGENT_BRAIN_LANG, env.LC_ALL, env.LC_MESSAGES, env.LANG, locale]) ?? "en";
}

let current: Lang | null = null;
speakAs(() => (current ??= chosenLang() ?? userLang()));

/** `init --lang`: said on the command line, so it counts from the first message on. */
export function setLang(lang: Lang): void {
  current = lang;
}
