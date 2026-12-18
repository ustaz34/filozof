// Lane test baseline: when a lane test fails, compare its failing tests with the same command run on
// the base commit, so tests already red on main do not block a landing — only new failures do.
//
// The report is JUnit XML (vitest, jest, pytest, go-junit-report all write it). Anything that cannot
// be measured (no report, unparseable report, a failure that is not a test, base run unreadable)
// blocks: "could not measure" is never green.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit, runShellCommand, tryRunGit } from "./git.js";

export interface TestReportConfig {
  format: "junit";
  path: string;
  linkPaths?: string[];
}

export interface JunitResult {
  /** `<classname>::<name>` of every failing or erroring test case (plus file-level errors). */
  failed: Set<string>;
  total: number;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    }
    return ENTITIES[e.toLowerCase()] ?? _m;
  });
}

function attrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) out[m[1]!] = decodeXml(m[2]!);
  return out;
}

/** Parses a JUnit XML report. Throws when the text is not a JUnit report. */
export function parseJunitFailures(xml: string): JunitResult {
  if (!/<testsuites?\b/.test(xml)) throw new Error("JUnit raporu değil (<testsuite> bulunamadı)");
  const failed = new Set<string>();
  let total = 0;
  const suiteRe = /<testsuite\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testsuite>)/g;
  for (const suite of xml.matchAll(suiteRe)) {
    const sa = attrs(suite[1] ?? "");
    const body = suite[2] ?? "";
    let failedInSuite = 0;
    for (const tc of body.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      total++;
      const ta = attrs(tc[1] ?? "");
      const inner = tc[2] ?? "";
      if (/<(failure|error)\b/.test(inner)) {
        failed.add(`${ta.classname ?? sa.name ?? ""}::${ta.name ?? ""}`);
        failedInSuite++;
      }
    }
    // A file that fails to load reports failures/errors on the suite with no failing test case.
    const declared = Number(sa.failures ?? 0) + Number(sa.errors ?? 0);
    const outsideCases = body.replace(/<testcase\b[^>]*?(?:\/>|>[\s\S]*?<\/testcase>)/g, "");
    if (declared > failedInSuite || /<(failure|error)\b/.test(outsideCases)) {
      failed.add(`${sa.name ?? ""}::(dosya düzeyinde hata)`);
    }
  }
  return { failed, total };
}

export interface FailureComparison {
  newFailures: string[];
  preexisting: string[];
  fixed: string[];
}

export function compareFailures(candidate: Set<string>, base: Set<string>): FailureComparison {
  return {
    newFailures: [...candidate].filter((k) => !base.has(k)).sort(),
    preexisting: [...candidate].filter((k) => base.has(k)).sort(),
    fixed: [...base].filter((k) => !candidate.has(k)).sort()
  };
}

function readReport(file: string): JunitResult {
  if (!fs.existsSync(file)) throw new Error(`test raporu yazılmadı: ${file}`);
  return parseJunitFailures(fs.readFileSync(file, "utf8"));
}

export function removeStaleReport(cwd: string, report: TestReportConfig): void {
  fs.rmSync(path.join(cwd, report.path), { force: true });
}

function cacheFile(cwd: string, baseSha: string, command: string, report: TestReportConfig): string | null {
  const common = tryRunGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  if (!common) return null;
  const key = crypto.createHash("sha256").update(`${baseSha}\0${command}\0${report.path}`).digest("hex").slice(0, 20);
  return path.join(common, "agent-brain-baseline", `${key}.json`);
}

/** Removes the links/copies made into a throwaway worktree. Returns false if any is still there. */
function unlinkAll(made: string[]): boolean {
  let ok = true;
  for (const p of made) {
    try {
      fs.unlinkSync(p); // a junction/symlink or a copied file: never follows the link
    } catch {
      /* checked below */
    }
    try {
      fs.lstatSync(p);
      ok = false;
    } catch {
      /* gone */
    }
  }
  return ok;
}

/**
 * Runs `command` on `baseSha` in a throwaway detached worktree and returns its failing tests.
 * Cached per (baseSha, command, report path) in the repository's common git dir, so every worktree
 * landing on the same main reuses one run.
 */
export async function baselineFailures(opts: {
  cwd: string;
  baseSha: string;
  command: string;
  report: TestReportConfig;
  log?: (msg: string) => void;
}): Promise<Set<string>> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const cache = cacheFile(opts.cwd, opts.baseSha, opts.command, opts.report);
  if (cache && fs.existsSync(cache)) {
    try {
      const data = JSON.parse(fs.readFileSync(cache, "utf8")) as { failed: string[] };
      log(`[agent-brain] Taban sonucu önbellekten (${opts.baseSha.slice(0, 8)}): ${data.failed.length} kırmızı test.`);
      return new Set(data.failed);
    } catch {
      /* recompute */
    }
  }

  const repoRoot = runGit(["rev-parse", "--show-toplevel"], opts.cwd);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-taban-"));
  const wt = path.join(tmp, "wt");
  const made: string[] = [];
  log(`[agent-brain] Taban koşusu: ${opts.baseSha.slice(0, 8)} üzerinde aynı test (geçici worktree)...`);
  runGit(["worktree", "add", "--detach", wt, opts.baseSha], opts.cwd);
  let cleaned = false;
  try {
    for (const rel of opts.report.linkPaths ?? ["node_modules"]) {
      const src = path.join(repoRoot, rel);
      const dst = path.join(wt, rel);
      let st: fs.Stats;
      try {
        st = fs.statSync(src);
      } catch {
        continue;
      }
      if (fs.existsSync(dst)) continue; // tracked in git at base: leave it
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (st.isDirectory()) fs.symlinkSync(src, dst, "junction");
      else fs.copyFileSync(src, dst);
      made.push(dst);
    }
    const res = await runShellCommand(opts.command, wt, { echo: false });
    let result: JunitResult;
    try {
      result = readReport(path.join(wt, opts.report.path));
    } catch (err) {
      throw new Error(
        `ÖLÇEMEDİM: taban koşusunun raporu okunamadı (exit=${res.exitCode}): ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!res.ok && result.failed.size === 0) {
      throw new Error(`ÖLÇEMEDİM: taban koşusu başarısız (exit=${res.exitCode}) ama raporda kırmızı test yok.`);
    }
    if (cache) {
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.writeFileSync(cache, JSON.stringify({ baseSha: opts.baseSha, command: opts.command, failed: [...result.failed].sort() }));
    }
    log(`[agent-brain] Taban: ${result.total} testte ${result.failed.size} kırmızı.`);
    return result.failed;
  } finally {
    // Links go first and are verified gone: removing a worktree that still holds a junction would
    // empty the junction's target (the real node_modules).
    if (unlinkAll(made)) {
      if (tryRunGit(["worktree", "remove", "--force", wt], opts.cwd) !== null) {
        fs.rmSync(tmp, { recursive: true, force: true });
        cleaned = true;
      }
    }
    if (!cleaned) {
      console.warn(`[agent-brain] Uyarı: geçici taban worktree'si temizlenemedi, elle bakın: ${wt}`);
    }
    tryRunGit(["worktree", "prune"], opts.cwd);
  }
}

export interface LaneVerdict {
  ok: boolean;
  message: string;
}

/**
 * Decides a failed lane test: passes when every failing test was already failing at base.
 * Never throws; measurement problems come back as a blocking verdict.
 */
export async function judgeFailedLane(opts: {
  cwd: string;
  baseSha: string;
  command: string;
  exitCode: number;
  report: TestReportConfig;
  log?: (msg: string) => void;
  /** Re-run once and block only on tests new in both runs (default true). */
  retryNewFailures?: boolean;
}): Promise<LaneVerdict> {
  let candidate: JunitResult;
  try {
    candidate = readReport(path.join(opts.cwd, opts.report.path));
  } catch (err) {
    return {
      ok: false,
      message: `Şerit testi başarısız (exit=${opts.exitCode}) ve kıyas yapılamadı: ${err instanceof Error ? err.message : String(err)}: ${opts.command}`
    };
  }
  if (candidate.failed.size === 0) {
    return {
      ok: false,
      message: `Şerit testi başarısız (exit=${opts.exitCode}) ama raporda kırmızı test yok (ör. tip denetimi ya da derleme hatası); taban kıyası yalnız test kırmızısını affeder: ${opts.command}`
    };
  }
  let base: Set<string>;
  try {
    base = await baselineFailures({ cwd: opts.cwd, baseSha: opts.baseSha, command: opts.command, report: opts.report, log: opts.log });
  } catch (err) {
    return { ok: false, message: `Şerit testi başarısız; ${err instanceof Error ? err.message : String(err)}` };
  }
  let cmp = compareFailures(candidate.failed, base);
  // A test that only fails under load (timeouts) can pass at base and fail now. Before blocking, run the
  // command once more: only tests new in BOTH runs block. Off with retryNewFailures: false.
  let flaky: string[] = [];
  if (cmp.newFailures.length > 0 && opts.retryNewFailures !== false) {
    (opts.log ?? ((m: string) => console.log(m)))(
      `[agent-brain] ${cmp.newFailures.length} yeni kırmızı; kararsız test olabilir diye komut bir kez daha koşuluyor...`
    );
    removeStaleReport(opts.cwd, opts.report);
    await runShellCommand(opts.command, opts.cwd, { echo: false });
    try {
      const again = readReport(path.join(opts.cwd, opts.report.path));
      const persistent = new Set(cmp.newFailures.filter((k) => again.failed.has(k)));
      flaky = cmp.newFailures.filter((k) => !persistent.has(k));
      cmp = { ...cmp, newFailures: [...persistent].sort() };
    } catch {
      /* second report unreadable: keep the first verdict (blocking) */
    }
  }
  const flakyNote = flaky.length ? ` ${flaky.length} test ikinci koşuda geçti (kararsız): ${flaky.slice(0, 5).join(", ")}${flaky.length > 5 ? " …" : ""}.` : "";
  if (cmp.newFailures.length > 0) {
    const list = cmp.newFailures.slice(0, 20).map((k) => `  - ${k}`).join("\n");
    const more = cmp.newFailures.length > 20 ? `\n  … ve ${cmp.newFailures.length - 20} tane daha` : "";
    return {
      ok: false,
      message: `Şerit testi: bu işle ${cmp.newFailures.length} YENİ kırmızı test (tabanda geçiyordu ya da yoktu, iki koşuda da kırmızı); ${cmp.preexisting.length} tanesi main'de zaten kırmızı.${flakyNote}\n${list}${more}`
    };
  }
  return {
    ok: true,
    message: `[agent-brain] Şerit testi kırmızı ama hepsi main'de zaten kırmızı (${cmp.preexisting.length} test, ${opts.baseSha.slice(0, 8)}); yeni kırmızı yok${cmp.fixed.length ? `, ${cmp.fixed.length} eski kırmızı düzelmiş` : ""}.${flakyNote} İniş sürüyor.`
  };
}
