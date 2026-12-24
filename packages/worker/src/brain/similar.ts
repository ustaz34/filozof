import { type MemoryItem, tokenizeForSearch } from "@agent-brain/shared";

/** Share of the smaller text's three-word runs that the other must have to be shown as similar. */
export const SIMILAR_SHARE = 0.6;
/** Share of all runs (Jaccard) two records must have in common to be copies of one another. */
export const COPY_SHARE = 0.6;
/** Fewer runs than this say too little to compare. */
const MIN_RUNS = 5;

/** The three-word runs of a text, without case, punctuation or accents. */
export function wordRuns(text: string): Set<string> {
  const words = tokenizeForSearch(text);
  const runs = new Set<string>();
  for (let i = 0; i + 2 < words.length; i++) runs.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return runs;
}

/** How alike two texts are: `of_smaller` finds an extract, `of_all` a copy. 0 when either is too short. */
export function likeness(a: Set<string>, b: Set<string>): { of_smaller: number; of_all: number } {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < MIN_RUNS) return { of_smaller: 0, of_all: 0 };
  let shared = 0;
  for (const run of small) if (large.has(run)) shared++;
  return { of_smaller: shared / small.size, of_all: shared / (small.size + large.size - shared) };
}

const flat = (text: string): string => text.normalize("NFC").replace(/\s+/g, " ").trim();

/**
 * Whether `newer` says everything `older` says, word for word: its text, and the "[heading]" in front
 * of it when it has one. Only then can the older record go without anyone reading the two.
 */
export function saysAllOf(newer: string, older: string): boolean {
  return compareTo(newer)(older) === "part";
}

/** Compares one text with many: "same", "part" of it (saysAllOf), or neither. */
export function compareTo(text: string): (older: string) => "same" | "part" | null {
  const all = flat(text);
  return (older) => {
    const old = flat(older);
    return old === all ? "same" : holds(all, old) ? "part" : null;
  };
}

const DENIED_BEFORE = /(?<!\p{L})(not|don['’]t|never|avoid|instead of|rather than|no longer|asla|sakın)(\s+(ever|to|always))?[\s"'`:]*$/iu;
const DENIED_AFTER = /^["'`]?\s*(yerine|değil|instead|yanlış|is wrong|no longer|artık (geçerli değil|yok))(?!\p{L})/iu;

function holds(all: string, old: string): boolean {
  if (!old || old.length >= all.length) return false;
  const [, heading, body] = /^\[([^\]]+)\] (.+)$/.exec(old) ?? [null, "", old];
  // At a word's edge: "use port 80" is not in "use port 8080".
  const has = (part: string): boolean => {
    for (let at = all.indexOf(part); at >= 0; at = all.indexOf(part, at + 1)) {
      // "Do not <part>" and "<part> yerine …" say something else.
      if (DENIED_BEFORE.test(all.slice(0, at)) || DENIED_AFTER.test(all.slice(at + part.length))) continue;
      const edge = (outer: string | undefined, inner: string | undefined) => !/[\p{L}\p{N}]/u.test(outer ?? "") || !/[\p{L}\p{N}]/u.test(inner ?? "");
      if (edge(all[at - 1], part[0]) && edge(all[at + part.length], part[part.length - 1])) return true;
    }
    return false;
  };
  return has(body!) && (!heading || has(heading));
}

/**
 * Puts the copies of one record in one place of a ranked list: the newest is shown, at the best rank of
 * any, and names the others.
 */
export function foldCopies<T extends MemoryItem & { score: number }>(ranked: T[], limit: number): Array<T & { older_copies?: string[] }> {
  const kept: Array<{ item: T; runs: Set<string>; copies: T[] }> = [];
  for (const item of ranked) {
    const runs = wordRuns(item.content);
    const twin = kept.find((k) => k.item.scope === item.scope && likeness(k.runs, runs).of_all >= COPY_SHARE);
    if (twin) {
      const newer = item.created_at > twin.item.created_at;
      twin.copies.push(newer ? twin.item : item);
      if (newer) twin.item = { ...item, score: twin.item.score };
    } else if (kept.length < limit) kept.push({ item, runs, copies: [] });
    else break;
  }
  return kept.map((k) => (k.copies.length > 0 ? { ...k.item, older_copies: k.copies.map((c) => c.id) } : k.item));
}
