// JUnit XML reader for the landing gate. Reports differ per runner (vitest, jest, pytest, node --test,
// go-junit-report, Maven), so this is a real tokenizer, not a pair of regexes: nested suites, test
// cases outside any suite, single-quoted attributes, raw '>' inside attributes, CDATA and comments.
// A report that is cut off or contradicts its own totals throws: "could not measure" is never green.
import { say } from "@agent-brain/shared";

export type FailureKind = "timeout" | "failure";

export interface JunitCase {
  key: string;
  /** Repo-relative file (or outermost suite name) the test belongs to; "" when the report has none. */
  file: string;
  status: "passed" | "failed" | "skipped";
  kind?: FailureKind;
}

export interface JunitResult {
  /** Key of every failing or erroring test case (plus file-level errors). */
  failed: Set<string>;
  total: number;
  cases: Map<string, JunitCase>;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
export const FILE_LEVEL = "(dosya düzeyinde hata)";

function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

interface Token {
  type: "open" | "close" | "text";
  name: string;
  attrs: Record<string, string>;
  selfClosing: boolean;
  text: string;
}

const NAME_END = /[\s/>]/;

function* tokenize(xml: string): Generator<Token> {
  const blank = { attrs: {}, selfClosing: false, text: "" };
  let i = 0;
  const until = (needle: string, from: number): number => {
    const at = xml.indexOf(needle, from);
    if (at < 0) throw new Error(say("JUnit raporu yarım kalmış (kapanmayan XML bölümü)", "the JUnit report is cut off (an XML section does not close)"));
    return at;
  };
  while (i < xml.length) {
    if (xml[i] !== "<") {
      const next = xml.indexOf("<", i);
      const end = next < 0 ? xml.length : next;
      yield { ...blank, type: "text", name: "", text: decodeXml(xml.slice(i, end)) };
      i = end;
    } else if (xml.startsWith("<!--", i)) {
      i = until("-->", i + 4) + 3;
    } else if (xml.startsWith("<![CDATA[", i)) {
      const end = until("]]>", i + 9);
      yield { ...blank, type: "text", name: "", text: xml.slice(i + 9, end) };
      i = end + 3;
    } else if (xml.startsWith("<?", i)) {
      i = until("?>", i + 2) + 2;
    } else if (xml.startsWith("<!", i)) {
      i = until(">", i + 2) + 1;
    } else if (xml.startsWith("</", i)) {
      const end = until(">", i + 2);
      yield { ...blank, type: "close", name: xml.slice(i + 2, end).trim() };
      i = end + 1;
    } else {
      let p = i + 1;
      while (p < xml.length && !NAME_END.test(xml[p]!)) p++;
      const name = xml.slice(i + 1, p);
      const attrs: Record<string, string> = {};
      let selfClosing = false;
      for (;;) {
        while (p < xml.length && /\s/.test(xml[p]!)) p++;
        if (p >= xml.length) throw new Error(say("JUnit raporu yarım kalmış (kapanmayan etiket)", "the JUnit report is cut off (a tag does not close)"));
        if (xml[p] === ">") {
          p++;
          break;
        }
        if (xml[p] === "/") {
          selfClosing = xml[p + 1] === ">";
          p++;
          continue;
        }
        const start = p;
        while (p < xml.length && !/[\s=/>]/.test(xml[p]!)) p++;
        const key = xml.slice(start, p);
        while (p < xml.length && /\s/.test(xml[p]!)) p++;
        if (xml[p] !== "=") {
          if (p === start) p++; // stray character: always move on
          continue;
        }
        p++;
        while (p < xml.length && /\s/.test(xml[p]!)) p++;
        const quote = xml[p];
        if (quote !== '"' && quote !== "'") throw new Error(say(
          "JUnit raporu okunamadı (tırnaksız öznitelik)",
          "the JUnit report could not be read (an attribute without quotes)"
        ));
        const end = until(quote, p + 1);
        attrs[key] = decodeXml(xml.slice(p + 1, end));
        p = end + 1;
      }
      yield { type: "open", name, attrs, selfClosing, text: "" };
      i = p;
    }
  }
}

const TIMEOUT_RE = /tim(?:ed?|e)[ -]?out|deadline exceeded|zaman aşımı/i;

/** Absolute paths differ between the checkout and the baseline worktree: keep the repo-relative part. */
function relativize(value: string, root?: string): string {
  const v = value.replace(/\\/g, "/");
  if (!root) return v;
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
  const at = v.toLowerCase().indexOf(r.toLowerCase());
  return at < 0 ? v : v.slice(0, at) + v.slice(at + r.length);
}

interface Suite {
  name: string;
  file: string;
  declared: number;
  failedCases: number;
  ownError: boolean;
  isRoot: boolean;
}

/** Parses a JUnit XML report. Throws when the text is not a complete JUnit report. */
export function parseJunitFailures(xml: string, root?: string): JunitResult {
  if (!/<testsuites?\b/.test(xml)) throw new Error(say("JUnit raporu değil (<testsuite> bulunamadı)", "not a JUnit report (there is no <testsuite>)"));
  const failed = new Set<string>();
  const cases = new Map<string, JunitCase>();
  const seen = new Map<string, number>();
  const stack: string[] = [];
  const suites: Suite[] = [];
  let total = 0;
  let current: { base: string; file: string; status: JunitCase["status"]; detail: string } | null = null;
  let inFailure = false;

  const add = (base: string, c: Omit<JunitCase, "key">) => {
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const key = n === 1 ? base : `${base} #${n}`;
    cases.set(key, { key, ...c });
    if (c.status === "failed") failed.add(key);
  };
  const close = (name: string) => {
    if (name === "failure" || name === "error") inFailure = false;
    if (name === "testcase" && current) {
      const isFailed = current.status === "failed";
      add(current.base, {
        file: current.file,
        status: current.status,
        ...(isFailed ? { kind: TIMEOUT_RE.test(current.detail) ? "timeout" : "failure" } : {})
      });
      if (isFailed) for (const s of suites) s.failedCases++;
      current = null;
    }
    if (name === "testsuite" || name === "testsuites") {
      const s = suites.pop();
      if (!s) return;
      // A file that fails to load reports failures/errors on the suite with no failing test case.
      if (s.ownError || s.declared > s.failedCases) {
        if (s.isRoot) throw new Error(say(
          "JUnit raporu kendi toplamıyla tutmuyor (kırmızı sayısı eksik)",
          "the JUnit report does not match its own totals (it lists fewer failures)"
        ));
        add(`${s.file || s.name}::${FILE_LEVEL}`, { file: s.file, status: "failed", kind: "failure" });
        const missing = Math.max(1, s.declared - s.failedCases);
        for (const parent of suites) parent.failedCases += missing;
      }
    }
  };

  for (const t of tokenize(xml)) {
    if (t.type === "text") {
      if (current && inFailure && current.detail.length < 4000) current.detail += t.text;
      continue;
    }
    if (t.type === "close") {
      if (stack.pop() !== t.name) throw new Error(say(`JUnit raporu bozuk (beklenmeyen </${t.name}>)`, `the JUnit report is broken (unexpected </${t.name}>)`));
      close(t.name);
      continue;
    }
    const a = t.attrs;
    if (t.name === "testsuite" || t.name === "testsuites") {
      const name = relativize(a.name ?? "", root);
      const outer = suites.filter((s) => !s.isRoot)[0];
      suites.push({
        name,
        file: a.file ? relativize(a.file, root) : (outer?.file ?? (t.name === "testsuite" ? name : "")),
        declared: Number(a.failures ?? 0) + Number(a.errors ?? 0) || 0,
        failedCases: 0,
        ownError: false,
        isRoot: t.name === "testsuites"
      });
    } else if (t.name === "testcase") {
      total++;
      const inner = suites[suites.length - 1];
      const file = a.file ? relativize(a.file, root) : (inner?.file ?? "");
      const parts = [
        file,
        ...suites.filter((s) => !s.isRoot).map((s) => s.name),
        relativize(a.classname ?? "", root),
        a.name ?? ""
      ].filter((p, i, all) => p !== "" && (i === all.length - 1 || all.indexOf(p) === i));
      current = { base: parts.join("::"), file, status: "passed", detail: "" };
    } else if (t.name === "failure" || t.name === "error") {
      if (current) {
        current.status = "failed";
        current.detail += `${a.message ?? ""} ${a.type ?? ""} `;
        inFailure = true;
      } else if (suites.length > 0) {
        suites[suites.length - 1]!.ownError = true;
      }
    } else if (t.name === "skipped" && current && current.status === "passed") {
      current.status = "skipped";
    }
    if (t.selfClosing) close(t.name);
    else stack.push(t.name);
  }
  if (stack.length > 0) throw new Error(say("JUnit raporu yarım kalmış (kapanmayan etiket)", "the JUnit report is cut off (a tag does not close)"));
  return { failed, total, cases };
}
