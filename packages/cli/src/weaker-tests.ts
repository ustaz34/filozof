import { say } from "@agent-brain/shared";
import path from "node:path";
import type { AgentBrainConfig } from "@agent-brain/shared";
import { commandsOf } from "./project-guards.js";

/**
 * What a landing does to its own tests. An agent that cannot get a test green could delete it, skip it or
 * empty it, or change what runs it, and land on that. Read from the text alone, in every language with
 * known test names: nothing is run, and a test whose code went with it is not one that was taken away.
 */
export interface Landing {
  /** Tracked files in the commit the branch started from, and now. */
  was: string[];
  now: string[];
  /** Files that differ. Git leaves out the old name of a renamed one: that shows in `was`. */
  changed: string[];
  before: (file: string) => string | null;
  read: (file: string) => string | null;
}

const NAMED = /(\.|-|_)(test|spec)s?\.\w+$|(Test|Tests|Spec|IT)\.(java|kt|kts|scala|cs|swift|php|groovy)$|(^|\/)test_[^/]+\.py$/;
/** Tests may stand here too, but a runner need not look at every name in such a folder. */
const PLACED = /(^|\/)(__tests__|tests?|specs?|e2e)\/.*\.\w+$|\.rs$/;
const CODE = /\.([cm]?[jt]sx?|vue|svelte|astro|dart|lua|py|go|rs|java|kts?|scala|groovy|cs|fs|swift|php|rb|exs?|cr|cpp|cc|cxx|c|h|hpp|m|sql|sh)$/;
const isTest = (f: string) => CODE.test(f) && (NAMED.test(f) || PLACED.test(f));

const withoutComments = (text: string) => text.replace(/^[ \t]*\/\*[^]*?\*\//gm, "").replace(/^[ \t]*(\/\/|#(?!\[)|--).*$/gm, "");

interface Case {
  name: string;
  group: boolean;
  skipped: boolean;
  only: boolean;
  checks: number;
  body: string;
  /** The skipped group it stands in, or "". */
  off: string;
}
type Found = Omit<Case, "checks" | "body" | "off"> & { at: number; end: number };

/** Where the bracket or template that opens at `at` ends. */
function closing(text: string, at: number): number {
  if (text[at] === "`") return text.indexOf("`", at + 1);
  let depth = 0;
  for (let i = at, quote = ""; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "{" || c === "[") depth++;
    else if ((c === ")" || c === "}" || c === "]") && --depth === 0) return i;
  }
  return -1;
}

/** `it("…", …)`, `describe.skip(…)`, `test.each(…)("…", …)`, `Deno.test("…", …)` */
function called(text: string): Found[] {
  const out: Found[] = [];
  for (const m of text.matchAll(/(?<![.\w$"'`])(?:Deno\.)?([xf]?)(it|test|specify|describe|context|suite)((?:\.\w+)*)\s*(?=[(`])/g)) {
    const [all, letter = "", word = "", more = ""] = m;
    let at = m.index + all.length;
    if (/\.(each|for|skipIf|runIf)$/.test(more)) {
      at = closing(text, at) + 1;
      if (at === 0) continue;
      at += /^\s*/.exec(text.slice(at, at + 200))![0].length;
    }
    if (text[at] !== "(") continue;
    const rest = text.slice(at + 1, at + 600);
    const literal = /^\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/.exec(rest);
    // A name from a variable, as in a loop over cases: only when a function follows it.
    const name = literal?.[2] ?? /^\s*([^,()'"`]{1,80}),\s*(?:async\b|function\b|\(|\{|\w+\s*=>)/.exec(rest)?.[1]?.trim();
    if (name === undefined) continue;
    const head = rest.slice(literal?.[0].length ?? 0).split(/=>|\bfunction\b/)[0]!;
    const says = (what: string) => new RegExp(`\\b(${what})\\s*:\\s*(true\\b|["'\`])`).test(head);
    const end = closing(text, at);
    out.push({ at: m.index, end: end < 0 ? text.length : end, name, group: /^(describe|context|suite)$/.test(word), skipped: letter === "x" || /\.(skip|todo|fixme)\b/.test(more) || says("skip|todo|ignore"), only: letter === "f" || /\.only\b/.test(more) || says("only") });
  }
  return out;
}

/** The end of what stands deeper than the line at `at`. */
function deeper(text: string, at: number): number {
  const lines = text.slice(at).split("\n");
  const depth = lines[0]!.search(/\S/);
  let end = at + lines[0]!.length + 1;
  for (const l of lines.slice(1)) {
    if (l.trim() && l.search(/\S/) <= depth) break;
    end += l.length + 1;
  }
  return Math.min(end, text.length);
}

/** `it "…" do` */
function spoken(text: string): Found[] {
  return [...text.matchAll(/^[ \t]*([xf]?)(it|test|specify|scenario|describe|context|feature)[ (]+(["'])((?:\\.|(?!\3)[^\\\n])*)\3([^\n]*)/gm)].map((m) => {
    const [, letter, word = "", , name = "", rest = ""] = m;
    return { at: m.index, end: deeper(text, m.index), name, group: /^(describe|context|feature)$/.test(word), skipped: letter === "x" || /\bskip\b|\bpending\b/.test(rest), only: letter === "f" || /\bfocus\b/.test(rest) };
  });
}

/** `def test_x`, `func TestX`, what stands under `@Test`, `[Fact]` or `#[test]`, and the classes they are in */
function declared(text: string, byDepth: boolean): Found[] {
  const out: Found[] = [];
  let marks = "";
  let from = -1;
  let at = 0;
  for (const line of text.split("\n")) {
    const start = at;
    at += line.length + 1;
    const own = /^\s*(?:@[\w.:]+(?:\((?:[^()]|\([^()]*\))*\))?\s*|#\[[^\n]*?\]\s*|\[[A-Z]\w*[^\n]*?\]\s*)*/.exec(line)![0];
    if (own.trim()) {
      marks += own + "\n";
      if (from < 0) from = start;
    }
    const rest = line.slice(own.length);
    if (!rest.trim()) continue;
    const macro = /^\s*TEST(?:_F|_P|_CASE)?\s*\(([^)]*)\)/.exec(rest);
    const name = macro?.[1]?.trim() ?? /^\s*(?:[\w.<>[\]?]+\s+)*?(?:def|func|fun|function|fn|void|[\w.<>[\]?]+)\s+(?:\([^)]*\)\s*)?(`[^`]+`|\w+)\s*[(<]/.exec(rest)?.[1];
    const skipped = /\b(skip|xfail|ignored?|disabled|expectedFailure)\b/i.test(marks);
    const type = /^\s*(?:(?:public|private|internal|abstract|final|sealed|open|static|partial|data)\s+)*class\s+([A-Za-z_]\w*)/.exec(rest)?.[1];
    if (type) {
      const brace = byDepth ? -1 : closing(text, text.indexOf("{", start));
      out.push({ at: from < 0 ? start : from, end: byDepth ? deeper(text, start) : brace < 0 ? text.length : brace, name: type, group: true, skipped, only: false });
    } else if (name && (macro || /@(\w+\.)*(\w*Test|Theory)\b|@Test|\[(Fact|Theory|Test\w*|DataTestMethod)\b|#\[([\w:]+::)?(test|rstest|test_case|Test)\b/.test(marks) || (/^\s*(async\s+)?(def|func|function|public|static)\b/.test(rest) && /^[Tt]est/.test(name)))) {
      out.push({ at: from < 0 ? start : from, end: at, name, group: false, skipped, only: false });
    }
    marks = "";
    from = -1;
  }
  return out;
}

const CHECK = /\b(expect\w*|assert\w*|should\w*|verify\w*|ensure\w*|check\w*|rejects|throws|require\.\w+|t\.(Error|Fatal|Fail)\w*|XCT\w+)\b/gi;
/** `expect(true).toBe(true)` checks nothing. */
const TRIVIAL = /\b(expect|assert\w*(\.\w+)?!?)\s*\(?\s*(true|1|!0)\s*(\)\s*(\.\s*\w+)*\s*(\([^()]*\))?|$)|\bassert\w*(\.\w+)?!?\(\s*([^\s,()]+)\s*,\s*\8\s*\)/gim;
/** A skip in the test's own code, but not one that depends on something. */
const SKIPS = /(^|\n)(?![^\n]*\bif\b)[^\n]*\b(?:this|ctx|context|t|self|pytest|test|it)\.(?:skip|skipTest|todo|Skip|Skipf|SkipNow)\s*\(\s*(["'`][^\n]*)?\)|\bmarkTest(Skipped|Incomplete)\(/;

/** Whether the first thing a test does is to leave. */
function leaves(file: string, body: string): boolean {
  if (/\.py$/.test(file)) return /\bdef\s+\w+\s*\([^]*?\)[^:\n]*:[ \t]*\n(\s*("""[^]*?"""|\'\'\'[^]*?\'\'\')[ \t]*\n)?\s*return[ \t]*(\n|$)/.test(body);
  const open = (/\.([cm]?[jt]sx?|vue|svelte|astro)$/.test(file) ? /=>\s*\{|\bfunction\b[^{]*\{/ : /\{/).exec(body);
  return open !== null && /^\s*return[ \t]*(;|\r?\n|\}|$)/.test(body.slice(open.index + open[0].length));
}

const GO_KNOWS = /^(aix|android|darwin|dragonfly|freebsd|illumos|ios|js|linux|netbsd|openbsd|plan9|solaris|unix|wasip1|windows|386|amd64|arm|arm64|loong64|mips\w*|ppc64\w*|riscv64|s390x|wasm|cgo|gc|gccgo|race|msan|asan|go1(\.\d+)?)$/;
/** Whether no test of the file runs unless somebody asks for it, on any computer. */
function wholeFileOff(file: string, source: string | null): boolean {
  const text = (source ?? "").replace(/\r\n/g, "\n");
  if (/\.py$/.test(file)) return /^pytestmark\s*=\s*(\[[^\]]*|[^\n]*)\bmark\.skip\b/m.test(text) || /^(pytest\.skip|raise\s+(unittest\.)?SkipTest)\b/m.test(text);
  const build = /\.go$/.test(file) ? /^\/\/go:build (.+)$/m.exec(text)?.[1] : undefined;
  if (!build) return false;
  // A tag nobody sets is false; a platform may be the one it runs on.
  let is = build.replace(/\s+/g, "").replace(/(!?)([\w.]+)/g, (_, not: string, tag: string) => (GO_KNOWS.test(tag) || not ? "T" : "F"));
  for (let was = ""; was !== is; ) {
    was = is;
    is = is.replace(/\(([TF])\)/g, "$1").replace(/!([TF])/g, (_, v) => (v === "T" ? "F" : "T")).replace(/([TF])&&([TF])/, (_, a, b) => (a + b === "TT" ? "T" : "F")).replace(/(?<!&&)([TF])\|\|([TF])(?!&&)/, (_, a, b) => (a + b === "FF" ? "F" : "T"));
  }
  return is === "F";
}

function casesOf(file: string, source: string | null): Case[] {
  if (!source) return [];
  const text = withoutComments(source.replace(/\r\n/g, "\n"));
  const inWords = /\.(rb|exs?|cr)$/.test(file);
  const inCalls = /\.([cm]?[jt]sx?|vue|svelte|astro|dart|lua|php|groovy)$/.test(file);
  const found = [...(inCalls ? called(text) : []), ...(inWords ? spoken(text) : []), ...(!inCalls || /\.(php|groovy)$/.test(file) ? declared(text, /\.py$/.test(file)) : [])].sort((a, b) => a.at - b.at);
  const closed = found.filter((g) => g.group && g.skipped);
  return found.map(({ at, end: _, ...c }, i) => {
    const body = text.slice(at, found[i + 1]?.at ?? text.length);
    const after = body.slice(body.indexOf("\n") + 1);
    const conditional = (m: RegExpExecArray | null) => m !== null && /\bif\b[^\n]*$/.test(after.slice(0, m.index).trimEnd().split("\n").pop() ?? "");
    const skip = c.group ? null : SKIPS.exec(after);
    return { ...c, skipped: c.skipped || (skip !== null && !conditional(skip)), checks: !c.group && leaves(file, body) ? 0 : (body.replace(c.name, "").replace(TRIVIAL, "").match(CHECK)?.length ?? 0), body, off: closed.find((g) => g.at < at && at < g.end)?.name ?? "" };
  });
}

const DECLARED = /(?:^|[\s;(])(?:function\*?|const|let|var|class|interface|type|enum|def|func|fun|fn|struct|trait|object|module|void)\s+(?:\([^)\n]*\)\s*)?([A-Za-z_$][\w$]{2,})/g;
/** Methods, which most languages declare without a word of their own. */
const METHOD = /^[ \t]+(?:(?:public|private|protected|static|async|override|readonly|abstract|get|set)\s+|\*\s*|#)*([A-Za-z_$][\w$]{2,})\s*(?:(?:<[^<>]*>)?\([^;]*\)\s*(?::[^;=]+)?\{|(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)[^=]*|\w+)\s*=>|:\s*(?:async\s*)?(?:function\b|(?:\([^)]*\)|\w+)\s*=>))/;
const TYPED = /^[ \t]*(?:[\w.$]+(?:<[^;{}()]*>)?(?:\[\])*[*&?]?[ \t]+)+[*&]?([A-Za-z_]\w{2,})\s*(?:\([^;{}]*(?:\)[^;{}]*(?:\{|=>|$)|$)|\{\s*(?:get|set|init)\b)/;
const NO_METHOD = /^\s*(if|for|foreach|while|switch|catch|function|return|constructor|with|else|new|throw|await|yield|case|assert|using|package|import)\b/;

/** Rust keeps the tests of a file at its end. */
const inline = (f: string) => f.endsWith(".rs") && !/(^|\/)(tests?|benches)\//.test(f);
const isCode = (f: string) => !isTest(f) || inline(f);

/** What a file of code declares. */
function names(file: string, source: string | null): Set<string> {
  const text = inline(file) ? (source ?? "").split(/^\s*#\[cfg\(test\)\]/m)[0]! : (source ?? "");
  const out = new Set([...text.matchAll(DECLARED)].map((m) => m[1]!));
  const method = /\.([cm]?[jt]sx?|vue|svelte|astro)$/.test(file) ? METHOD : /\.(java|cs|cpp|cc|cxx|c|h|hpp|dart|groovy|m)$/.test(file) ? TYPED : null;
  for (const l of method ? text.split(/\r?\n/) : []) {
    const name = l.length > 400 || NO_METHOD.test(l) ? undefined : method!.exec(l)?.[1];
    if (name) out.add(name);
  }
  if (inline(file)) for (const c of casesOf(file, text)) out.delete(c.name);
  return out;
}

/** The part of a landing's code that is gone: names nobody declares any more, and files. */
function goneCode({ was, now, changed, before, read }: Landing): (text: string) => boolean {
  const here = new Set(now);
  const left = was.filter((f) => !here.has(f) && isCode(f));
  const known = new Set(was);
  const still = new Set(changed.filter((f) => CODE.test(f) && isCode(f)).flatMap((f) => [...names(f, read(f))]));
  const lost = new Set<string>();
  const files: RegExp[] = [];
  for (const f of [...changed.filter((f) => known.has(f) && isCode(f)), ...left]) {
    const had = CODE.test(f) ? [...names(f, before(f))] : [];
    const out = had.filter((n) => !still.has(n));
    for (const n of out) lost.add(n);
    // Most of it is declared elsewhere now: the file only has a new name.
    if (here.has(f) || (had.length > 0 && out.length * 2 <= had.length)) continue;
    const parts = f.replace(/(\.d)?\.\w+$/, "").split("/");
    const common = /^(index|main|mod|lib|utils?|types?|__init__|README)$/i.test(parts.at(-1)!) || parts.at(-1)!.length < 3;
    files.push(new RegExp(`(^|[/"'\`.\\s])${parts.slice(common ? -2 : -1).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[/.]")}(?![\\w-])`));
  }
  return (text) => files.some((r) => r.test(text)) || (lost.size > 0 && (text.match(/[A-Za-z_$][\w$]{2,}/g) ?? []).some((w) => lost.has(w)));
}

/** Tests this landing takes away, skips or empties, with what became of each. */
export function weakerTests(l: Landing): string[] {
  const here = new Set(l.now);
  const known = new Set(l.was);
  const touched = [...new Set([...l.changed, ...l.was.filter((f) => !here.has(f))])].filter(isTest).sort();
  const before = new Map(touched.filter((f) => known.has(f)).map((f) => [f, casesOf(f, l.before(f))]));
  // What is new, by file: tests that were moved or renamed are found among these.
  const fresh = new Map(touched.filter((f) => here.has(f)).map((f) => [f, casesOf(f, l.read(f))]));
  const out: string[] = [];
  // One that runs alone keeps all others from running, new or not; there is no good reason to land it.
  if (l.was.some(isTest)) for (const [f, all] of fresh) if (!before.get(f)?.some((c) => c.only)) for (const c of all) if (c.only) out.push(line(f, c.name, say(
    "yalnız bu koşuyor",
    "only this one runs"
  )));
  if (before.size === 0) return out.sort();
  for (const [f, all] of before) if (all.length > 0 && here.has(f) && wholeFileOff(f, l.read(f)) && !wholeFileOff(f, l.before(f))) out.push(line(f, say(
    "bütün dosya",
    "the whole file"
  ), say(
    "atlanıyor",
    "skipped"
  )));
  const compare = (f: string, was: Case, is: Case) => {
    if (is.off && !was.off && !was.skipped) out.push(line(f, is.off, say("atlanıyor", "skipped")));
    const what = is.skipped && !was.skipped ? say("atlanıyor", "skipped") : is.only && !was.only ? say("yalnız bu koşuyor", "only this one runs") : !was.group && was.checks > 0 && is.checks === 0 ? say(
      "hiçbir şey denetlemiyor",
      "checks nothing"
    ) : "";
    if (what) out.push(line(f, was.name, what));
  };
  const take = (f: string, c: Case, same = false) => {
    const list = fresh.get(f) ?? [];
    const i = list.findIndex((n) => n.name === c.name && n.group === c.group && (!same || (n.body.trim() === c.body.trim() && n.skipped === c.skipped && n.only === c.only && !n.off === !c.off)));
    return i < 0 ? undefined : list.splice(i, 1)[0];
  };
  // One name may stand for several tests: those that did not change are not up for the others.
  const missing = [...before].map(([f, all]) => ({
    f,
    cases: all.filter((c) => !take(f, c, true)).filter((c) => {
      const is = take(f, c);
      if (is) compare(f, c, is);
      return !is;
    })
  }));
  let isGone: ((text: string) => boolean) | undefined;
  for (const { f, cases } of missing) {
    const others = [...fresh.keys()].filter((g) => g !== f && (NAMED.test(g) || !NAMED.test(f)));
    let lost = cases.filter((c) => {
      for (const g of others) {
        const is = take(g, c);
        if (is) compare(f, c, is);
        if (is) return false;
      }
      return !c.group;
    });
    if (lost.length === 0) continue;
    isGone ??= goneCode(l);
    const source = withoutComments(l.before(f) ?? "");
    const start = source.search(/^[ \t]*(?:Deno\.)?[xf]?(it|test|describe|context|suite|specify)\b/m);
    if (!here.has(f) && isGone(start < 0 ? source : source.slice(0, start))) continue;
    lost = lost.filter((c) => !isGone!(c.body));
    // A new test in the same file, or in a file that is new, may be the old one with another name.
    const renamed = [f, ...others.filter((g) => !known.has(g))].flatMap((g) => (fresh.get(g) ?? []).filter((c) => !c.group && !c.skipped && !c.off));
    const checking = (list: Case[]) => list.filter((c) => c.checks > 0).length;
    if (lost.length > renamed.length || checking(lost) > checking(renamed)) for (const c of lost) out.push(line(f, c.name, say("silindi", "deleted")));
  }
  return [...new Set(out)].sort();
}

// The name was written by whoever wrote the test: one line of it, and not much.
const line = (file: string, name: string, what: string) => `${file} › ${name.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 80)}: ${what}`;

const plain = (text: string) => withoutComments(text).replace(/\s+/g, " ").trim();
const key = (names: string[]) => (text: string) => {
  try {
    const json = JSON.parse(withoutComments(text)) as Record<string, unknown>;
    const has = names.filter((n) => json[n] !== undefined).map((n) => [n, json[n]]);
    return has.length > 0 ? JSON.stringify(has) : null;
  } catch {
    return plain(text);
  }
};
const section = (name: RegExp) => (text: string) => {
  const parts = text.replace(/\r\n/g, "\n").split(/^(?=\[)/m).filter((p) => name.test(p));
  return parts.length > 0 ? plain(parts.join("\n")) : null;
};
/** What a conftest.py says about which tests are run. */
const collected = (text: string) => {
  const parts = text.replace(/\r\n/g, "\n").split(/^(?=[^\s)\]}#])/m).filter((p) => /^(collect_ignore(_glob)?\b|(async\s+)?def\s+pytest_(collection_modifyitems|ignore_collect|collect_file|pycollect_makeitem|generate_tests|runtest_\w+|pyfunc_call)\b)/.test(p));
  return parts.length > 0 ? plain(parts.join("\n")) : null;
};
/** Where the test tools read what to run, and the part of the file that says it. */
const SETTINGS: Array<{ file: RegExp; part?: string | (() => string); read: (text: string) => string | null }> = [
  { file: /(^|\/)((vitest|jest|playwright|cypress|karma|wdio|ava|web-test-runner)[\w.-]*\.(config|conf|workspace|projects)\.\w+|vitest\.(workspace|projects)\.\w+|\.mocharc[\w.]*|pytest\.ini|phpunit\.xml(\.dist)?|\.rspec)$/, read: plain },
  {
    file: /(^|\/)vite\.config\.\w+$/,
    part: "test",
    read: (text) => {
      const clean = withoutComments(text);
      const at = /\btest\s*:\s*\{/.exec(clean);
      return at ? plain(clean.slice(at.index, closing(clean, at.index + at[0].length - 1) + 1)) : null;
    }
  },
  { file: /(^|\/)package\.json$/, part: "jest", read: key(["jest", "vitest", "mocha", "ava"]) },
  { file: /(^|\/)deno\.jsonc?$/, part: "test", read: key(["test", "exclude"]) },
  { file: /(^|\/)pyproject\.toml$/, part: "pytest", read: section(/^\[tool\.pytest\b/) },
  { file: /(^|\/)(tox\.ini|setup\.cfg)$/, part: "pytest", read: section(/^\[(tool:)?pytest\]/) },
  { file: /(^|\/)conftest\.py$/, part: () => say("toplama", "collection"), read: collected }
];

const RUNNER = /^(node|bun|deno|tsx|ts-node|python[\d.]*|py|ruby|perl|php|lua|pwsh|powershell|(ba|z|da|k)?sh)$/;
/** The value of such an option decides what a program does; any other file named to a checker is what it reads. */
const TAKES_FILE = /^(-p|-c|-f|-r|--(config|conf|configuration|project|tsconfig|file|import|require|preload|loader|experimental-loader|setup[\w-]*|rcfile|settings|env-file))$/;
/** Told so before it names a script, a runner reads it instead of running it. */
const ONLY_READS: Array<[RegExp, RegExp]> = [
  [/^node$/, /^(-c|--check)$/],
  [/sh$/, /^-[a-z]*n[a-z]*$/],
  [/^php$/, /^(-l|--syntax-check)$/],
  // Not `-rrspec`: what is joined to such an option is its value.
  [/^(ruby|perl)$/, /^-[wWvT]*c$/],
  [/^py/, /^-m$/]
];
/** The files a command line starts, or takes its settings from, and the targets of `make` it asks for. */
function startedBy(command: string, dir: string): { files: string[]; targets: Array<{ dir: string; file?: string; target: string }> } {
  const files: string[] = [];
  const targets: Array<{ dir: string; file?: string; target: string }> = [];
  let at = dir;
  const steps = command.split(/&&|\|\||[;|&\n]/).map((step) => step.split(/[\s"'()]+/).flatMap((x) => (/^-[^=]*=./.test(x) ? [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)] : [x])).filter(Boolean));
  while (steps.length > 0) {
    let w = steps.shift()!;
    for (let n = -1; n !== w.length; ) {
      n = w.length;
      if (/^\w+=/.test(w[0] ?? "") || /^(time|sudo|env|nice|command|exec|npx|bunx|corepack|cross-env|-y|--yes|--|\$)$/.test(w[0] ?? "")) w = w.slice(1);
      else if (w[0] === "timeout" || (/^(npm|pnpm|yarn|bun)$/.test(w[0] ?? "") && /^(exec|dlx|x)$/.test(w[1] ?? "")) || (/^(poetry|uv|pipenv|pdm|hatch|rye|bundle|coverage)$/.test(w[0] ?? "") && /^(run|exec)$/.test(w[1] ?? ""))) w = w.slice(2);
      else if (/^(ba|z|da|k)?sh$/.test(path.posix.basename(w[0] ?? "")) && /^-\w*c$/.test(w[1] ?? "")) w = w.slice(2);
      // Modules that run the script they are given.
      else if (/^(python[\d.]*|py)$/.test(w[0] ?? "") && w[1] === "-m" && /^(coverage|cProfile|profile|trace|pdb)$/.test(w[2] ?? "")) w = w[2] === "coverage" ? w.slice(2) : [w[0]!, ...w.slice(3)];
    }
    const file = (x: string) => path.posix.join(at, x);
    const named = (x = "") => path.posix.basename(x).replace(/\.(exe|cmd)$/, "");
    // `c8 node x`, `dotenv -- node x`: a program that starts another one; `jest --env node` names none.
    const inner = w.findIndex((x, i) => RUNNER.test(x.replace(/\.(exe|cmd)$/, "")) && (w[i - 1] === "--" || !w[i - 1]?.startsWith("-")));
    const program = named(w[0]);
    if (inner > 0 && !/^(cd|pushd|(g|mingw32-)?make)$/.test(program)) {
      steps.unshift(w.slice(0, inner), w.slice(inner));
      continue;
    }
    if (/^(cd|pushd)$/.test(program)) {
      at = file(w[1] ?? "");
      continue;
    }
    if (/^(g|mingw32-)?make$/.test(program)) {
      const value = (o: RegExp) => w[w.findIndex((x) => o.test(x)) + 1];
      const inside = w.some((x) => /^(-C|--directory)$/.test(x)) ? file(value(/^(-C|--directory)$/)!) : at;
      const own = w.some((x) => /^(-f|--file|--makefile)$/.test(x)) ? value(/^(-f|--file|--makefile)$/) : undefined;
      const asked = w.slice(1).filter((x, i) => !x.startsWith("-") && !x.includes("=") && !/^(-C|-f|--directory|--file|--makefile)$/.test(w[i]!));
      for (const target of asked.length > 0 ? asked : [""]) targets.push({ dir: inside, file: own, target });
      continue;
    }
    if (w[0]) files.push(file(w[0]));
    const runs = RUNNER.test(program);
    const first = w.findIndex((x, i) => i > 0 && !x.startsWith("-") && !/^\d+$/.test(x) && !TAKES_FILE.test(w[i - 1]!));
    const told = w.slice(1, first < 0 ? w.length : first);
    // `node --check x`, `bash -n x`, `python -m tool x`, `deno lint x`: read, not run.
    let script = runs && !ONLY_READS.some(([who, how]) => who.test(program) && told.some((x) => how.test(x))) && !(/^(deno|bun)$/.test(program) && /^(check|lint|fmt|doc|info|cache|compile|bundle|build|install|add)$/.test(w[1] ?? ""));
    for (let i = 1; i < w.length; i++) {
      const x = w[i]!;
      if (TAKES_FILE.test(w[i - 1]!) && !(runs && /^-[cp]$/.test(w[i - 1]!))) files.push(file(x));
      else if (runs && !x.startsWith("-") && (script || !CODE.test(x))) {
        files.push(file(x));
        // What follows the script is what it works on; a list of tests, say, is still part of the check.
        if (CODE.test(x) && !w.includes("--test")) script = false;
      }
    }
  }
  return { files, targets };
}

/** A target of a Makefile with those it needs that are about tests as well. */
function recipe(text: string | null, target: string): string {
  const rules = new Map([...(text ?? "").replace(/\r\n/g, "\n").matchAll(/^([\w./-]+(?:[ \t]+[\w./-]+)*)[ \t]*::?(?!=)([^\n]*)\n((?:\t[^\n]*(?:\n|$)|[ \t]*\n)*)/gm)].flatMap((m) => m[1]!.split(/\s+/).map((name) => [name, { needs: m[2]!, does: m[3]! }] as const)));
  const seen = new Set<string>();
  const take = (name: string): string => {
    const r = rules.get(name);
    if (!r || seen.has(name)) return "";
    seen.add(name);
    return `${name}:${r.needs}\n${r.does.trim()}\n${(r.needs.match(/[\w./-]+/g) ?? []).filter((n) => /test|check|lint|spec|e2e|verify|\bci\b/i.test(n)).map(take).join("")}`;
  };
  return take(target || ([...rules.keys()].find((n) => !n.startsWith(".")) ?? ""));
}

/** Settings of the test tools, and the files the lanes' commands start, that this landing changes. */
export function testTools(old: AgentBrainConfig, l: Landing): string[] {
  const here = new Set(l.now);
  const known = new Set(l.was);
  const touched = [...new Set([...l.changed, ...l.was.filter((f) => !here.has(f))])];
  const out = new Set<string>();
  for (const f of touched) {
    const s = SETTINGS.find((s) => s.file.test(f));
    if (!s) continue;
    const [was, is] = [known.has(f) ? l.before(f) : null, here.has(f) ? l.read(f) : null].map((t) => (t === null ? null : s.read(t)));
    if (was === is) continue;
    // New settings say something else only where there were tests already.
    const dir = path.posix.dirname(f);
    if (!known.has(f) && !l.was.some((t) => isTest(t) && (dir === "." || t.startsWith(`${dir}/`)))) continue;
    out.add(s.part ? `${f} › ${typeof s.part === "string" ? s.part : s.part()}` : f);
  }
  const differs = new Set(touched);
  for (const { command, dir } of commandsOf(old, l.was, (f) => (differs.has(f) ? l.before(f) : l.read(f))).commands) {
    // Judged as a test only when there are tests in it: a runner may stand in the same folder.
    const judged = (f: string) => isTest(f) && casesOf(f, l.before(f)).length > 0;
    const started = startedBy(command, dir);
    for (const f of started.files) {
      if (known.has(f) && differs.has(f) && !judged(f) && path.posix.basename(f) !== "package.json" && !SETTINGS.some((s) => s.file.test(f))) out.add(f);
    }
    for (const { dir, file, target } of started.targets) {
      const f = (file ? [file] : ["GNUmakefile", "makefile", "Makefile"]).map((n) => path.posix.join(dir, n)).find((n) => known.has(n));
      if (f && differs.has(f) && plain(recipe(l.before(f), target)) !== plain(recipe(here.has(f) ? l.read(f) : null, target))) out.add(target ? `${f} › ${target}` : f);
    }
  }
  return [...out].sort();
}
