import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "cloudflare:workers";
import { LANG_HEADER, type Lang, asLang, speakAs } from "@agent-brain/shared";
import type { ProjectBrainDO } from "./brain-do.js";
import type { Env } from "./env.js";

/**
 * The brain answers in the language of whoever asks: hook scripts and the CLI name theirs in a header.
 * A caller that names none (an MCP client, curl) and work nobody asked for (alarms) get the language of
 * the project (`language` in .agent-brain.json), else that of the deployment (AGENT_BRAIN_LANG), else English.
 */
const spoken = new AsyncLocalStorage<Lang>();
const deployed = (): Lang => asLang((env as Env).AGENT_BRAIN_LANG) ?? "en";

speakAs(() => spoken.getStore() ?? deployed());

export const inLanguage = <T>(lang: Lang | null, run: () => T): T => spoken.run(lang ?? deployed(), run);

export const askedLanguage = (request: Request): Lang | null => asLang(request.headers.get(LANG_HEADER));

const known = new Map<string, { lang: Lang | null; at: number }>();
const KNOWN_FOR_MS = 60_000;

/** Only after the key was checked: asking creates the brain of a project that has none. */
export async function projectLanguage(projectId: string): Promise<Lang | null> {
  const had = known.get(projectId);
  if (had && Date.now() - had.at < KNOWN_FOR_MS) return had.lang;
  // An unreachable brain says so where it is needed, not here.
  const lang = await (env as Env).PROJECT_BRAIN.getByName(projectId).language().catch(() => null);
  if (known.size >= 500) known.clear();
  known.set(projectId, { lang, at: Date.now() });
  return lang;
}

/** Here at once; in the other places this Worker runs, within a minute. */
export const languageMayHaveChanged = (projectId: string): void => void known.delete(projectId);

/** The brain of a project. The language of this request does not cross to its object by itself. */
export function brainOf(from: Env, projectId: string): DurableObjectStub<ProjectBrainDO> {
  const stub = from.PROJECT_BRAIN.getByName(projectId);
  const lang = spoken.getStore() ?? deployed();
  return new Proxy(stub, {
    get(target, name) {
      if (typeof name !== "string" || name in OBJECT_KEYS) return Reflect.get(target, name, target);
      return (...args: unknown[]) => target.inLanguage(lang, name, args);
    }
  });
}

/** What a stub has of its own; everything else is a method of the brain. */
const OBJECT_KEYS = { id: 1, name: 1, fetch: 1, connect: 1, dup: 1, then: 1 };
