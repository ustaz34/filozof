/**
 * Trunkmates speaks Turkish and English. Every sentence stands in the code in both, side by side:
 * `say("Kilit açıldı.", "The lock is open.")`. A test (languages-complete) fails on one that has only one.
 *
 * Who decides: the CLI and the hook scripts ask the environment, the project and the system
 * (cli/src/lang.ts); the Worker answers in the language of the request (worker/src/language.ts).
 */
export type Lang = "tr" | "en";

/** The language a caller wants its answer in. */
export const LANG_HEADER = "X-Agent-Brain-Lang";

export const asLang = (value: unknown): Lang | null => (value === "tr" || value === "en" ? value : null);

let source: () => Lang = () => "en";

/** Asked at every sentence: a process may serve requests in both languages at once. */
export function speakAs(from: () => Lang): void {
  source = from;
}

export const lang = (): Lang => source();

/** Not for a constant of a module: that is filled in once, before anybody has said which language. */
export const say = (tr: string, en: string): string => (source() === "tr" ? tr : en);

/** English only; Turkish has no plural after a number. */
export const plural = (n: number | string, one: string, many = `${one}s`): string => `${n} ${String(n) === "1" ? one : many}`;
