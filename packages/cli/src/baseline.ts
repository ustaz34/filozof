// Lane test baseline: when a lane test fails, compare its failing tests with the same command run on
// the base commit, so tests already red on main do not block a landing — only new failures do.
//
// The report is JUnit XML (vitest, jest, pytest, go-junit-report all write it). Anything that cannot
// be measured blocks: "could not measure" is never green. A red exit is excused only when the report
// AND the run's output explain it:
//   - a crash (killed worker, unhandled error) is often missing from the report or listed as passed,
//     so crash lines in the output are compared with base as well;
//   - a test file that had tests at base and has none now was not run;
//   - a new failure is "flaky" only if a second run contains that test AND it passed there;
//   - red at base through a timeout does not excuse a real failure of the same test.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AgentBrainConfig, classifyChangedFiles, plural, say } from "@agent-brain/shared";
import { runGit, runShellCommand, tryRunGit, type ShellCommandResult } from "./git.js";
import { type FailureKind, type JunitResult, parseJunitFailures } from "./junit.js";
import { type SharedRecords, type TestPlan, canTrace, notRun, planTests, repoFileOf, saveRecords, scopeKey, scopeTestRun, sharedKey, unpackRecords } from "./affected.js";
import { type WorkerLimits, computeWorkers, fillWorkers, onInterrupt, pidAlive, usesWorkers } from "./resources.js";

export { parseJunitFailures, type JunitResult } from "./junit.js";

export interface TestReportConfig {
  format: "junit";
  path: string;
  linkPaths?: string[];
  setupCommand?: string;
  retryCommand?: string;
  affectedOnly?: boolean;
  fullRunEveryHours?: number;
  shareRecords?: boolean;
}

export { DEFAULT_LANE_TIMEOUT_MINUTES } from "@agent-brain/shared";
const BASELINE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Bump when what is measured or how keys are built changes. */
const BASELINE_FORMAT = 4;
type Log = (msg: string) => void;
const defaultLog: Log = (m) => console.log(m);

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

// --- Crash lines in the output ---------------------------------------------------------------

const CRASH_RE =
  /unhandled (?:errors?|rejections?|exceptions?|promise)|uncaught exception|ERR_IPC_CHANNEL_CLOSED|heap out of memory|OutOfMemoryError|MemoryError|worker (?:process |thread |forks? )?(?:\S+ )?(?:exited|terminated|crashed|has failed)|segmentation fault|SIGKILL|SIGSEGV|SIGABRT|INTERNALERROR|^panic: |^fatal error: /i;
/** vitest's words around the errors, not an error: they change with the number of errors ("1 error", "8 errors"). */
const CRASH_SUMMARY_RE = /^(?:Vitest caught \d+ unhandled errors? during the test run|This might cause false positive tests)/;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/g;
const MAX_SIGNATURES = 200;
/** Stands for the crash lines that were not kept. Never excused by base: the rest was not compared. */
const crashOverflow = () => say(
  `(${MAX_SIGNATURES} farklı çökme satırından fazlası var; kalanı kıyaslanamadı)`,
  `(more than ${MAX_SIGNATURES} different crash lines; the rest could not be compared)`
);
const MAX_PARTIAL_LINE = 8000;

/**
 * Collects crash lines while the output streams by. A signature is the crash line plus the next
 * non-empty line (usually the error message), with numbers and paths removed so two runs compare.
 */
export class CrashScanner {
  readonly signatures = new Set<string>();
  private rest = "";
  private pending: string | null = null;

  push(chunk: Buffer | string): void {
    const lines = (this.rest + chunk.toString()).split(/\r?\n/);
    this.rest = lines.pop() ?? "";
    // An endless line: keep both ends, the crash word can be at either.
    if (this.rest.length > MAX_PARTIAL_LINE) {
      this.rest = `${this.rest.slice(0, MAX_PARTIAL_LINE / 2)} ${this.rest.slice(-MAX_PARTIAL_LINE / 2)}`;
    }
    for (const l of lines) this.line(l);
  }
  end(): Set<string> {
    this.line(this.rest);
    this.rest = "";
    if (this.pending) this.add(this.pending);
    this.pending = null;
    return this.signatures;
  }
  private add(sig: string): void {
    if (this.signatures.has(sig)) return;
    this.signatures.add(this.signatures.size < MAX_SIGNATURES ? sig : crashOverflow());
  }
  private line(raw: string): void {
    const text = raw
      .replace(ANSI_RE, "")
      .replace(/(?:[A-Za-z]:)?(?:[\\/][^\\/\s:'"]+)+[\\/]/g, "")
      .replace(/\d+/g, "#")
      .replace(/[⎯─═=\s]+/g, " ")
      .trim()
      .slice(0, 200);
    if (!text) return;
    const plain = raw.replace(ANSI_RE, "").trim();
    if (CRASH_SUMMARY_RE.test(plain)) {
      if (this.pending === "Unhandled Errors") this.pending = null; // the heading of that summary
      return;
    }
    if (this.pending) {
      this.add(`${this.pending} | ${text}`);
      this.pending = null;
    } else if (CRASH_RE.test(plain)) {
      this.pending = text;
    }
  }
}

export interface LaneRun {
  result: ShellCommandResult;
  crashes: Set<string>;
}

export async function runLaneCommand(
  command: string,
  cwd: string,
  opts: { echo?: boolean; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<LaneRun> {
  const scanner = new CrashScanner();
  const result = await runShellCommand(command, cwd, {
    echo: opts.echo,
    timeoutMs: opts.timeoutMs,
    env: opts.env,
    onOutput: (c) => scanner.push(c)
  });
  return { result, crashes: scanner.end() };
}

// --- Report ----------------------------------------------------------------------------------

/**
 * The report files `report.path` names: one file, a directory (every *.xml in it) or a pattern with
 * `*` / `**` for runners that write one file per class or module (Maven surefire, Gradle).
 */
export function reportFiles(cwd: string, reportPath: string): string[] {
  const rel = reportPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const full = path.join(cwd, rel);
  let start = rel;
  let match = (f: string) => f.toLowerCase().endsWith(".xml");
  if (rel.includes("*")) {
    start = rel.slice(0, rel.indexOf("*")).replace(/[^/]*$/, "");
    const re = new RegExp(
      `^${rel.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/|\*\*|\*/g, (m) => (m === "**/" ? "(?:.*/)?" : m === "**" ? ".*" : "[^/]*"))}$`
    );
    match = (f) => re.test(f);
  } else if (!fs.existsSync(full)) {
    return [];
  } else if (!fs.statSync(full).isDirectory()) {
    return [full];
  }
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(cwd, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const child = path.posix.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== ".git") walk(child);
      } else if (e.isFile() && match(child)) out.push(path.join(cwd, child));
    }
  };
  walk(start.replace(/\/$/, "") || ".");
  return out.sort();
}

export function readReport(cwd: string, report: TestReportConfig): JunitResult {
  const files = reportFiles(cwd, report.path);
  if (files.length === 0) throw new Error(say(`test raporu yazılmadı: ${path.join(cwd, report.path)}`, `no test report was written: ${path.join(cwd, report.path)}`));
  const root = fs.realpathSync.native(cwd);
  const single = files.length === 1 && files[0] === path.join(cwd, report.path);
  const merged: JunitResult = { failed: new Set(), total: 0, cases: new Map() };
  for (const file of files) {
    let one: JunitResult;
    try {
      one = parseJunitFailures(fs.readFileSync(file, "utf8"), root);
    } catch (err) {
      throw new Error(`${path.relative(cwd, file)}: ${err instanceof Error ? err.message : String(err)}`);
    }
    merged.total += one.total;
    // Two modules can hold a test of the same name: the report's own path keeps them apart, or a red
    // one at base would excuse the other. By configuration, not by count, so both runs use the same keys.
    const prefix = single ? "" : `${path.relative(cwd, file).replace(/\\/g, "/")}::`;
    for (const c of one.cases.values()) merged.cases.set(prefix + c.key, { ...c, key: prefix + c.key });
    for (const key of one.failed) merged.failed.add(prefix + key);
  }
  return merged;
}

export function removeStaleReport(cwd: string, report: TestReportConfig): void {
  for (const f of reportFiles(cwd, report.path)) fs.rmSync(f, { force: true });
}

/** A report git does not ignore would make the tree dirty and the landing refuse itself. */
export function dropUnignoredReport(cwd: string, report: TestReportConfig): void {
  for (const f of reportFiles(cwd, report.path)) {
    if (tryRunGit(["check-ignore", "-q", "--", path.relative(cwd, f)], cwd) === null) fs.rmSync(f, { force: true });
  }
}

/**
 * Untracked env files next to the repository's manifests. Without them base would be red for lack of a
 * setting, and a real break in the same tests would pass as "already red".
 */
export function untrackedEnvFiles(repoRoot: string): string[] {
  const tracked = (tryRunGit(["ls-files", "-z"], repoRoot) ?? "").split("\0").filter(Boolean);
  const isTracked = new Set(tracked);
  const dirs = new Set<string>([""]);
  for (const f of tracked) {
    if (/(^|\/)(package\.json|pyproject\.toml|go\.mod|Cargo\.toml|composer\.json|Gemfile|deno\.jsonc?)$/.test(f)) dirs.add(f.slice(0, f.lastIndexOf("/") + 1));
  }
  const out: string[] = [];
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(repoRoot, dir));
    } catch {
      continue;
    }
    for (const n of names) {
      if (/^\.env(\.[\w-]+)*$/.test(n) && !isTracked.has(dir + n) && fs.statSync(path.join(repoRoot, dir, n)).isFile()) out.push(dir + n);
    }
  }
  return out.sort();
}

// --- Baseline --------------------------------------------------------------------------------

export interface Baseline {
  failed: Map<string, FailureKind>;
  /** Test files that ran at base. */
  files: Set<string>;
  crashes: Set<string>;
}

const LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "poetry.lock", "uv.lock", "requirements.txt", "go.sum", "Cargo.lock"];

/** What a test result depends on besides the commit: `parts`, the runtime, lockfiles and env files. */
export function environmentHash(cwd: string, parts: unknown[]): string {
  const hash = crypto.createHash("sha256");
  hash.update(JSON.stringify([...parts, process.version, process.platform, process.arch]));
  // The dependencies come from this checkout (they are linked), so its lockfile is part of the key.
  for (const f of [...LOCKFILES, ...untrackedEnvFiles(cwd)]) {
    try {
      hash.update(f).update(fs.readFileSync(path.join(cwd, f)));
    } catch {
      /* not this package manager */
    }
  }
  return hash.digest("hex").slice(0, 20);
}

function cacheFile(cwd: string, baseSha: string, command: string, report: TestReportConfig, only?: string[]): string | null {
  const common = tryRunGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  if (!common) return null;
  const parts = [BASELINE_FORMAT, baseSha, command, report.path, report.linkPaths ?? null, report.setupCommand ?? null];
  return path.join(common, "agent-brain-baseline", `${environmentHash(cwd, only ? [...parts, scopeKey(only)] : parts)}.json`);
}

function readCache(file: string): Baseline | null {
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > BASELINE_MAX_AGE_MS) return null;
    const d = JSON.parse(fs.readFileSync(file, "utf8")) as {
      failed: Array<[string, FailureKind]>;
      files: string[];
      crashes: string[];
    };
    return { failed: new Map(d.failed), files: new Set(d.files), crashes: new Set(d.crashes) };
  } catch {
    return null; // missing or unreadable: measure again
  }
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

const TMP_PREFIX = "ab-taban-";

/**
 * The links recorded for a baseline worktree. The file lives in the shared temp directory, so it is
 * believed only when the directory is ours and every entry is inside its worktree: otherwise another
 * user could have this process delete any file. Null: do not touch anything.
 */
function recordedLinks(tmp: string): string[] | null {
  let raw: string;
  try {
    const st = fs.lstatSync(tmp);
    if (!st.isDirectory()) return null;
    if (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o022) !== 0)) return null;
    raw = fs.readFileSync(path.join(tmp, "links.json"), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  try {
    const made: unknown = JSON.parse(raw);
    if (!Array.isArray(made)) return null;
    const wt = path.join(tmp, "wt");
    if (!fs.existsSync(wt)) return [];
    const root = fs.realpathSync.native(wt);
    const out: string[] = [];
    for (const p of made) {
      if (typeof p !== "string" || !path.isAbsolute(p)) return null;
      const parent = path.dirname(p);
      if (!fs.existsSync(parent)) continue; // never got made
      const rel = path.relative(root, path.join(fs.realpathSync.native(parent), path.basename(p)));
      if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
      out.push(p);
    }
    return out;
  } catch {
    return null;
  }
}

/** Links go first and are verified gone: removing a worktree that still holds a junction would
 * empty the junction's target (the real node_modules). */
function removeBaselineTree(cwd: string, tmp: string): boolean {
  const wt = path.join(tmp, "wt");
  const made = recordedLinks(tmp);
  if (!made || !unlinkAll(made)) return false;
  if (fs.existsSync(wt) && tryRunGit(["worktree", "remove", "--force", wt], cwd) === null) return false;
  fs.rmSync(tmp, { recursive: true, force: true });
  tryRunGit(["worktree", "prune"], cwd);
  return true;
}

/** No run takes that long: another program has the number by now. */
function olderThan(p: string, ms: number): boolean {
  try {
    return Date.now() - fs.statSync(p).mtimeMs > ms;
  } catch {
    return false;
  }
}

/** Cleans baseline worktrees of this repository whose process died (killed terminal, power loss). */
export function sweepDeadBaselines(cwd: string): number {
  const list = tryRunGit(["worktree", "list", "--porcelain"], cwd) ?? "";
  let removed = 0;
  for (const m of list.matchAll(/^worktree (.+)$/gm)) {
    const tmp = path.dirname(m[1]!.trim());
    const pid = new RegExp(`^${TMP_PREFIX}(\\d+)-`).exec(path.basename(tmp))?.[1];
    if (pid && (!pidAlive(Number(pid)) || olderThan(tmp, 24 * 60 * 60 * 1000)) && removeBaselineTree(cwd, tmp)) removed++;
  }
  return removed;
}

const INSTALL_RE = /\b(?:npm (?:ci|i|install)|pnpm (?:i|install)|bun (?:i|install)|yarn(?: install)?(?=\s*(?:$|&|;|\|)))/;

/**
 * A linked dependency directory can point back into the repository (npm/pnpm/yarn workspaces). The
 * baseline would then load the candidate's version of that package and call a real break "old".
 */
export function changedWorkspaceLinks(repoRoot: string, linkPaths: string[], changedFiles: string[]): string[] {
  const hits = new Set<string>();
  const root = fs.realpathSync.native(repoRoot);
  const check = (entry: string) => {
    let target: string;
    try {
      if (!fs.lstatSync(entry).isSymbolicLink()) return;
      target = fs.realpathSync.native(entry);
    } catch {
      return; // broken link: nothing is loaded through it
    }
    const rel = path.relative(root, target).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.split("/").includes("node_modules")) return;
    if (changedFiles.some((f) => f.startsWith(`${rel}/`))) hits.add(rel);
  };
  for (const link of linkPaths) {
    if (path.basename(link) !== "node_modules") continue;
    const dir = path.join(root, link);
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (name.startsWith("@")) for (const sub of fs.readdirSync(path.join(dir, name))) check(path.join(dir, name, sub));
      else check(path.join(dir, name));
    }
  }
  return [...hits].sort();
}

export interface BaselineOptions {
  cwd: string;
  baseSha: string;
  /** As configured; `{workers}` is filled in for this machine. */
  command: string;
  report: TestReportConfig;
  limits?: WorkerLimits;
  timeoutMs?: number;
  /** Ignore a cached result and measure base again. */
  fresh?: boolean;
  /** Only these test files (repo-relative). */
  only?: string[];
  log?: Log;
}

/**
 * Runs `command` on `baseSha` in a throwaway detached worktree. Cached per base commit, command and
 * environment in the repository's common git dir, so every worktree landing on the same main reuses one run.
 */
export async function measureBaseline(opts: BaselineOptions): Promise<Baseline> {
  const log = opts.log ?? defaultLog;
  const { cwd, baseSha, report } = opts;
  const only = opts.only?.filter((f) => tryRunGit(["cat-file", "-e", `${baseSha}:${f}`], cwd) !== null);
  // All of them are new in this work: nothing to compare with.
  if (only?.length === 0) return { failed: new Map(), files: new Set(), crashes: new Set() };
  const cache = cacheFile(cwd, baseSha, opts.command, report, only);
  // A full run of the same commit answers for any part of it.
  const whole = only && cacheFile(cwd, baseSha, opts.command, report);
  const cached = opts.fresh ? null : ((whole && readCache(whole)) ?? (cache && readCache(cache)));
  if (cached) {
    log(say(
      `[trunkmates] Taban sonucu önbellekten (${baseSha.slice(0, 8)}): ${cached.failed.size} kırmızı test.`,
      `[trunkmates] Baseline from the cache (${baseSha.slice(0, 8)}): ${plural(cached.failed.size, "failing test")}.`
    ));
    return cached;
  }

  const repoRoot = runGit(["rev-parse", "--show-toplevel"], cwd);
  const linkPaths = report.linkPaths ?? (report.setupCommand ? [] : ["node_modules"]);
  const linksDeps = linkPaths.some((l) => path.basename(l) === "node_modules");
  if (linksDeps && INSTALL_RE.test(`${report.setupCommand ?? ""} ; ${opts.command}`)) {
    throw new Error(
      say(
        "ÖLÇEMEDİM: test komutu paket kuruyor ama node_modules taban worktree'sine bağlanıyor; kurulum gerçek klasörü silerdi. testReport.setupCommand kullanın ve linkPaths'i boş bırakın.",
        "COULD NOT MEASURE: the test command installs packages, but node_modules is linked into the baseline work tree; the install would delete the real folder. Use testReport.setupCommand and leave linkPaths empty."
      )
    );
  }
  const changed = (tryRunGit(["diff", "--name-only", "-z", baseSha, "HEAD"], cwd) ?? "").split("\0").filter(Boolean);
  const shared = changedWorkspaceLinks(repoRoot, linkPaths, changed);
  if (shared.length > 0) {
    throw new Error(
      say(
        `ÖLÇEMEDİM: ${shared.join(", ")} node_modules üzerinden depoya geri bağlı ve bu işte değişti; taban, adayın kodunu kullanırdı. testReport.setupCommand ile tabanda ayrı kurulum tanımlayın (ör. "npm ci").`,
        `COULD NOT MEASURE: ${shared.join(", ")} is linked back into the repository through node_modules and changed in this work; the baseline would run the candidate's code. Give the baseline its own install with testReport.setupCommand (e.g. "npm ci").`
      )
    );
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}${process.pid}-`));
  const wt = path.join(tmp, "wt");
  const cleanup = () => {
    if (!removeBaselineTree(cwd, tmp)) {
      console.warn(say(
        `[trunkmates] Uyarı: geçici taban worktree'si temizlenemedi, elle bakın: ${wt}`,
        `[trunkmates] Warning: the temporary baseline work tree could not be cleaned up, look at it yourself: ${wt}`
      ));
    }
  };
  const unregister = onInterrupt(cleanup);
  log(
    say(
      `[trunkmates] Taban koşusu: ${baseSha.slice(0, 8)} üzerinde ${only ? `${only.length} test dosyası` : "aynı test"} (geçici worktree)...`,
      `[trunkmates] Baseline run: ${only ? `${plural(only.length, "test file")}` : "the same test"} on ${baseSha.slice(0, 8)} (temporary work tree)...`
    )
  );
  let scope: ReturnType<typeof scopeTestRun> | undefined;
  try {
    runGit(["worktree", "add", "--detach", wt, baseSha], cwd);
    // The worktree is in a directory only this user can open, and goes away after the run.
    const links = [...new Set([...linkPaths, ...untrackedEnvFiles(repoRoot)])]
      .map((rel) => ({ src: path.join(repoRoot, rel), dst: path.join(wt, rel) }))
      .filter(({ src, dst }) => fs.existsSync(src) && !fs.existsSync(dst)); // tracked in git at base: leave it
    // Written before the first link exists, so an interrupted run can always be cleaned safely.
    fs.writeFileSync(path.join(tmp, "links.json"), JSON.stringify(links.map((l) => l.dst)));
    for (const { src, dst } of links) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (fs.statSync(src).isDirectory()) fs.symlinkSync(src, dst, "junction");
      else fs.copyFileSync(src, dst);
    }
    if (report.setupCommand) {
      const setup = await runShellCommand(report.setupCommand, wt, { echo: false, timeoutMs: opts.timeoutMs });
      if (!setup.ok) {
        throw new Error(say(
          `ÖLÇEMEDİM: taban kurulumu başarısız (exit=${setup.exitCode}): ${report.setupCommand}\n${setup.output.slice(-2000)}`,
          `COULD NOT MEASURE: the baseline install failed (exit=${setup.exitCode}): ${report.setupCommand}\n${setup.output.slice(-2000)}`
        ));
      }
    }
    if (only) scope = scopeTestRun(wt, only, false);
    const { result: res, crashes } = await runLaneCommand(fillWorkers(opts.command, computeWorkers(opts.limits)), wt, {
      echo: false,
      env: scope?.env,
      timeoutMs: opts.timeoutMs
    });
    if (res.timedOut) throw new Error(say("ÖLÇEMEDİM: taban koşusu süre sınırını aştı.", "COULD NOT MEASURE: the baseline run went over the time limit."));
    let parsed: JunitResult;
    try {
      parsed = readReport(wt, report);
    } catch (err) {
      throw new Error(
        say(
          `ÖLÇEMEDİM: taban koşusunun raporu okunamadı (exit=${res.exitCode}): ${err instanceof Error ? err.message : String(err)}`,
          `COULD NOT MEASURE: the report of the baseline run could not be read (exit=${res.exitCode}): ${err instanceof Error ? err.message : String(err)}`
        )
      );
    }
    if (!res.ok && parsed.failed.size === 0 && crashes.size === 0) {
      throw new Error(say(
        `ÖLÇEMEDİM: taban koşusu başarısız (exit=${res.exitCode}) ama raporda kırmızı test yok.`,
        `COULD NOT MEASURE: the baseline run failed (exit=${res.exitCode}) but the report has no failing test.`
      ));
    }
    const base: Baseline = {
      failed: new Map([...parsed.failed].map((k) => [k, parsed.cases.get(k)?.kind ?? "failure"])),
      files: new Set([...parsed.cases.values()].map((c) => c.file).filter(Boolean)),
      crashes
    };
    if (cache) {
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      for (const n of fs.readdirSync(path.dirname(cache))) {
        const old = path.join(path.dirname(cache), n);
        if (olderThan(old, BASELINE_MAX_AGE_MS)) fs.rmSync(old, { force: true });
      }
      const part = `${cache}.${process.pid}.tmp`; // renamed into place: a reader never sees half a file
      fs.writeFileSync(
        part,
        JSON.stringify({ baseSha, command: opts.command, failed: [...base.failed], files: [...base.files], crashes: [...crashes] })
      );
      fs.renameSync(part, cache);
    }
    log(say(
      `[trunkmates] Taban: ${parsed.total} testte ${parsed.failed.size} kırmızı.`,
      `[trunkmates] Baseline: ${parsed.failed.size} of ${plural(parsed.total, "test")} failing.`
    ));
    return base;
  } finally {
    unregister();
    scope?.dispose();
    cleanup();
  }
}

// --- One lane test at a time per repository ------------------------------------------------------

/**
 * Two landings testing at once on one machine share its memory: both get slower, time out and call
 * the timeouts "new failures". The lock lives in the common git dir. Its holder touches it: a process id
 * alone proves nothing, because the system gives the number of a dead holder to another program.
 */
export async function acquireTestLock(
  cwd: string,
  log: Log = defaultLog,
  pollMs = 3000,
  times = { refreshMs: 30_000, staleMs: 180_000 }
): Promise<() => void> {
  const common = tryRunGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  if (!common) return () => {};
  const file = path.join(common, "agent-brain-test.lock");
  let told = false;
  let staleMtime = 0;
  let staleSince = 0;
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let holder = NaN;
    let mtimeMs = 0;
    try {
      holder = Number(fs.readFileSync(file, "utf8"));
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      continue; // released between the two calls
    }
    const age = Date.now() - mtimeMs;
    // Watched for a while before it counts: after the computer slept, a living holder's lock looks old, too.
    if (staleMtime !== mtimeMs) {
      staleMtime = mtimeMs;
      staleSince = Date.now();
    }
    const untouched = age > times.staleMs && Date.now() - staleSince > times.refreshMs * 2;
    // An empty file is a holder between create and write; give it a moment before calling it dead.
    if (untouched || (holder > 0 ? !pidAlive(holder) : age > 10_000)) {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (!told) log(say(
      `[trunkmates] Bu depoda başka bir iniş testi koşuyor (pid ${holder}); bitmesi bekleniyor...`,
      `[trunkmates] Another landing test is running in this repository (pid ${holder}); waiting for it...`
    ));
    told = true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  const touch = setInterval(() => {
    try {
      if (Number(fs.readFileSync(file, "utf8")) === process.pid) fs.utimesSync(file, new Date(), new Date());
    } catch {
      /* released */
    }
  }, times.refreshMs);
  touch.unref();
  const release = () => {
    unregister();
    clearInterval(touch);
    try {
      if (Number(fs.readFileSync(file, "utf8")) === process.pid) fs.rmSync(file, { force: true });
    } catch {
      /* already gone */
    }
  };
  const unregister = onInterrupt(() => release());
  return release;
}

// --- Verdict -----------------------------------------------------------------------------------

export interface LaneVerdict {
  ok: boolean;
  message: string;
  /** Tests that failed once and passed when run again. */
  flaky?: string[];
  /** Not ok, and the red tests in the report are the whole reason: the other tests did pass. */
  onlyRedTests?: boolean;
  /** Test files (as reported) that ran at base but not in the first run here, even if a second run had them. */
  missedFiles?: string[];
}

const STEP_RE = /&&|;|\n/;

/**
 * What a step that calls a package manager runs: its package.json script (`post`: npm then runs a
 * post-script), "unknown" when it runs a script we cannot find, null when it runs no script.
 */
function packageScript(step: string, cwd: string): { script: string; post: string | undefined; dir: string } | "unknown" | null {
  // `npm --prefix web run test`: the script of another directory.
  const elsewhere = /^\s*(npm|pnpm|yarn|bun)\s+(?:--prefix|--dir|--cwd|-C)\s+([\w./@-]+)\s+(.+)$/.exec(step);
  if (elsewhere) return packageScript(`${elsewhere[1]} ${elsewhere[3]}`, path.join(cwd, elsewhere[2]!));
  const m = /^\s*(npm|pnpm|yarn|bun)\s+(\S+)(?:\s+(\S+))?/.exec(step);
  if (!m) return null;
  const [, tool, first, second] = m as unknown as [string, string, string, string | undefined];
  if (first.startsWith("-")) return "unknown";
  const explicit = /^run(-script)?$/.test(first);
  if (tool === "bun" && first === "test") return null; // bun's own runner
  const raw = explicit ? second : first;
  const name = !explicit && /^p?npm$/.test(tool) && (raw === "t" || raw === "tst") ? "test" : raw;
  if (!name) return "unknown";
  let scripts: Record<string, unknown> = {};
  try {
    scripts = (JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
  } catch {
    /* no readable package.json: same as a missing script */
  }
  const script = scripts[name];
  // `pnpm vitest` / `npm exec …` run a program, not a script.
  if (typeof script !== "string") return explicit || name === "test" ? "unknown" : null;
  // Flags before a bare `--` can select another package's scripts (--prefix, --filter, -w …).
  // pnpm, yarn and bun hand everything after the script name to the script; npm keeps it.
  if (tool === "npm" && /\s-/.test(step.split(/\s--(?:\s|$)/)[0]!)) return "unknown";
  const post = scripts[`post${name}`];
  return { script, post: typeof post === "string" ? post : undefined, dir: cwd };
}

/**
 * True when a red step can have skipped a later one, so the red tests alone do not explain the exit.
 * With the report path in the command, what follows it counts, and the post-scripts of the scripts
 * the path is forwarded to. Without it the report-writing step is unknown and any second step
 * counts, also inside the package.json script the command runs. What cannot be resolved counts too.
 * A check of the project's own configuration, not a shell parser: steps inside make, tox or a
 * script file are not seen.
 */
export function hidesLaterSteps(command: string, reportPath: string, cwd: string, depth = 0): boolean {
  const lastStep = (c: string) => c.split(/&&|\|\||;|\n/).pop()!;
  const forwarded = (step: string, d: number, dir = cwd): boolean => {
    const s = packageScript(step, dir);
    if (s === null) return false;
    return s === "unknown" || s.post !== undefined || d >= 5 || forwarded(lastStep(s.script), d + 1, s.dir);
  };
  const text = command.replace(/\\/g, "/");
  const wanted = reportPath.replace(/\\/g, "/");
  let at = text.indexOf(wanted);
  if (at < 0) {
    // A command run in another directory names the report relative to that one.
    const dirs = [...text.matchAll(/\s(?:--prefix|--dir|--cwd|-C)\s+([\w./@-]+)/g)].map((m) => `${m[1]!.replace(/\/$/, "")}/`);
    const dir = dirs.find((d) => wanted.startsWith(d));
    if (dir) at = text.indexOf(wanted.slice(dir.length));
  }
  if (at >= 0) {
    if (STEP_RE.test(command.slice(at))) return true;
    return forwarded(lastStep(command.slice(0, at)), depth);
  }
  if (STEP_RE.test(command.trim())) return true;
  const s = packageScript(command, cwd);
  if (s === null) return false;
  return s === "unknown" || s.post !== undefined || depth >= 5 || hidesLaterSteps(s.script, reportPath, s.dir, depth + 1);
}

const TEST_WORD = /(^|[^a-z])(tests?|vitest|jest|mocha|pytest|tox|nox|rspec|phpunit|playwright|cypress|karma|ctest)([^a-z]|$)/i;

/**
 * True when a command runs tests as far as its own text and the package.json scripts behind it show.
 * A script file or a make target that runs tests under another name is not recognized.
 */
export function runsTests(command: string, cwd: string, depth = 0): boolean {
  if (TEST_WORD.test(command)) return true;
  if (depth >= 5) return false;
  return command.split(/&&|\|\||;|\n/).some((step) => {
    const s = packageScript(step, cwd);
    return s !== null && s !== "unknown" && (runsTests(s.script, s.dir, depth + 1) || (s.post !== undefined && runsTests(s.post, s.dir, depth + 1)));
  });
}

const TEST_FILE = /(\.(test|spec)\.[cm]?[jt]sx?|_test\.(go|py|exs|rb|dart|[jt]s)|_spec\.rb|(Test|Tests|Spec)\.(java|kt|cs|php|swift|scala))$|(^|\/)test_[^/]+\.py$/;

/**
 * Test files whose own lanes only run commands without tests: a change next to them lands untested, even
 * when another lane happens to run them. Lane ids with their files.
 */
export function untestedLaneFiles(config: AgentBrainConfig, tracked: string[], cwd: string): Map<string, string[]> {
  const tests = new Map(config.lanes.map((l) => [l, runsTests(l.testCommand, cwd)]));
  const missed = new Map<string, string[]>();
  for (const file of tracked) {
    if (!TEST_FILE.test(file)) continue;
    const { matchedLanes } = classifyChangedFiles(config, [file]);
    if (matchedLanes.some((l) => tests.get(l))) continue;
    const id = matchedLanes.map((l) => l.id).join("+");
    const files = missed.get(id);
    if (files) files.push(file);
    else missed.set(id, [file]);
  }
  return missed;
}

const list = (items: string[], max = 20): string =>
  items.slice(0, max).map((k) => `  - ${k}`).join("\n") + (items.length > max ? say(`\n  … ve ${items.length - max} tane daha`, `\n  … and ${items.length - max} more`) : "");

export interface JudgeOptions extends BaselineOptions {
  exitCode: number;
  /** Crash lines of the failed run (see CrashScanner). */
  crashes?: Set<string>;
  /** Those of `only` known to be test files: they have to appear in the report. */
  mustRun?: string[];
}

interface Suspicion {
  newFailures: string[];
  crashes: string[];
  missingFiles: string[];
}

const newCrashes = (crashes: Set<string>, base: Baseline): string[] =>
  [...crashes].filter((c) => c === crashOverflow() || !base.crashes.has(c)).sort();

function suspicions(cwd: string, run: JunitResult, crashes: Set<string>, base: Baseline, inScope: (file: string) => boolean): Suspicion {
  const newFailures = [...run.failed]
    .filter((k) => {
      const before = base.failed.get(k);
      if (!before) return true;
      return before === "timeout" && run.cases.get(k)?.kind !== "timeout"; // was only slow at base
    })
    .sort();
  const files = new Set([...run.cases.values()].map((c) => c.file));
  return {
    newFailures,
    crashes: newCrashes(crashes, base),
    missingFiles: [...base.files].filter((f) => inScope(f) && !files.has(f) && fs.existsSync(path.join(cwd, f))).sort()
  };
}

/** cmd.exe takes 8191 characters. */
const MAX_COMMAND = 7500;

/** The retry command for these files, or null when only a full run can answer. */
export function focusedRetry(opts: Pick<JudgeOptions, "report">, run: Pick<JunitResult, "cases">, s: Suspicion): string | null {
  if (!opts.report.retryCommand) return null;
  const files = new Set([...s.newFailures.map((k) => run.cases.get(k)?.file ?? ""), ...s.missingFiles]);
  // File names come from the report and go into a shell: anything unusual falls back to a full run.
  if (s.crashes.length > 0 || files.size === 0 || [...files].some((f) => !/^[\p{L}\p{N}_@+=.,()[\] /-]+$/u.test(f) || f.startsWith("-"))) {
    return null;
  }
  const command = opts.report.retryCommand.replaceAll("{files}", [...files].sort().map((f) => `"${f}"`).join(" "));
  return command.length > MAX_COMMAND ? null : command;
}

/**
 * Decides a failed lane test: passes when everything red was already red at base.
 * Never throws; measurement problems come back as a blocking verdict.
 */
export async function judgeFailedLane(opts: JudgeOptions): Promise<LaneVerdict> {
  const log = opts.log ?? defaultLog;
  const fail = (message: string): LaneVerdict => ({ ok: false, message });
  if (hidesLaterSteps(opts.command, opts.report.path, opts.cwd)) {
    return fail(
      say(
        `Şerit testi başarısız ve kıyas yapılamadı: raporu yazan adımdan sonra başka adım olabilir, test kırmızıyken o adım hiç koşmaz. Raporu yazan adımı komutun sonuna alın ve rapor yolunu (${opts.report.path}) o adımda açıkça yazın (paket betiği çözülemiyorsa test aracını doğrudan çağırın, ör. npx vitest run …): ${opts.command}`,
        `The lane test failed and could not be compared: there may be another step after the one that writes the report, and that step never runs while tests fail. Put the step that writes the report at the end of the command and name the report path (${opts.report.path}) in it (if a package script cannot be resolved, call the test tool directly, e.g. npx vitest run …): ${opts.command}`
      )
    );
  }
  let candidate: JunitResult;
  try {
    candidate = readReport(opts.cwd, opts.report);
  } catch (err) {
    return fail(
      say(
        `Şerit testi başarısız (exit=${opts.exitCode}) ve kıyas yapılamadı: ${err instanceof Error ? err.message : String(err)}: ${opts.command}`,
        `The lane test failed (exit=${opts.exitCode}) and could not be compared: ${err instanceof Error ? err.message : String(err)}: ${opts.command}`
      )
    );
  }
  const crashes = opts.crashes ?? new Set<string>();
  if (candidate.failed.size === 0 && crashes.size === 0) {
    return fail(
      say(
        `Şerit testi başarısız (exit=${opts.exitCode}) ama raporda kırmızı test yok (ör. tip denetimi ya da derleme hatası); taban kıyası yalnız test kırmızısını affeder: ${opts.command}`,
        `The lane test failed (exit=${opts.exitCode}) but the report has no failing test (e.g. a type check or build error); the baseline comparison only forgives failing tests: ${opts.command}`
      )
    );
  }
  const { only } = opts;
  const toRepo = repoFileOf(opts.cwd, opts.report.path);
  const scoped = only && new Set(only);
  const inScope = (file: string): boolean => !scoped || scoped.has(toRepo(file));
  let base: Baseline;
  try {
    // At base only what is in question has to run; a crash line does not say which file it came from.
    const inQuestion =
      only &&
      (crashes.size > 0
        ? only
        : [...new Set([...[...candidate.failed].map((k) => toRepo(candidate.cases.get(k)?.file ?? "")), ...notRun(opts.cwd, opts.report, opts.mustRun ?? [])])].filter(Boolean));
    base = await measureBaseline({ ...opts, only: inQuestion });
  } catch (err) {
    return fail(say(
      `Şerit testi başarısız; ${err instanceof Error ? err.message : String(err)}`,
      `The lane test failed; ${err instanceof Error ? err.message : String(err)}`
    ));
  }

  let s = suspicions(opts.cwd, candidate, crashes, base, inScope);
  // What is kept for later landings comes from this run, not from the second one.
  const first = s;
  const count = () => s.newFailures.length + s.crashes.length + s.missingFiles.length;
  let flaky: string[] = [];
  if (count() > 0) {
    // Load makes tests time out and workers die. Look again with less load before blocking.
    const workers = Math.max(1, Math.floor(computeWorkers(opts.limits) / 2));
    const focused = focusedRetry(opts, candidate, s);
    const command = focused ?? fillWorkers(opts.command, workers);
    log(
      say(
        `[trunkmates] ${count()} yeni sorun; yük kaynaklı olabilir diye ${focused ? "yalnız ilgili dosyalar" : usesWorkers(opts.command) ? `komut ${workers} işçiyle` : "komut"} yeniden koşuluyor...`,
        `[trunkmates] ${plural(count(), "new problem")}; load may be the cause, so ${focused ? "only the files involved" : usesWorkers(opts.command) ? `the command, with ${plural(workers, "worker")},` : "the command"} runs again...`
      )
    );
    removeStaleReport(opts.cwd, opts.report);
    const scope = only && !focused ? scopeTestRun(opts.cwd, only, false) : undefined;
    const again = await runLaneCommand(command, opts.cwd, { echo: false, timeoutMs: opts.timeoutMs, env: scope?.env }).finally(() => scope?.dispose());
    try {
      if (again.result.timedOut || again.result.signal) throw new Error(say("ikinci koşu yarıda kesildi", "the second run was cut off"));
      const second = readReport(opts.cwd, opts.report);
      const secondFiles = new Set([...second.cases.values()].map((c) => c.file));
      flaky = s.newFailures.filter((k) => second.cases.get(k)?.status === "passed");
      const cleared = new Set(flaky);
      const secondNew = suspicions(opts.cwd, second, new Set(), base, inScope).newFailures;
      const passedFirst = (k: string) => candidate.cases.get(k)?.status === "passed";
      s = {
        // Red now and never seen passing: still red, not measured in the second run, or in a file
        // that did not run the first time.
        newFailures: [...new Set([...s.newFailures.filter((k) => !cleared.has(k)), ...secondNew.filter((k) => !passedFirst(k))])].sort(),
        crashes: newCrashes(again.crashes, base),
        missingFiles: s.missingFiles.filter((f) => !secondFiles.has(f))
      };
      flaky.push(...secondNew.filter(passedFirst));
    } catch (err) {
      log(say(
        `[trunkmates] İkinci koşu ölçülemedi (${err instanceof Error ? err.message : String(err)}); ilk sonuç geçerli.`,
        `[trunkmates] The second run could not be measured (${err instanceof Error ? err.message : String(err)}); the first result stands.`
      ));
    }
  }

  const cmp = compareFailures(candidate.failed, new Set(base.failed.keys()));
  const flakyNote = flaky.length
    ? say(
      ` ${flaky.length} test ikinci koşuda geçti (kararsız): ${flaky.slice(0, 5).join(", ")}${flaky.length > 5 ? " …" : ""}.`,
      ` ${plural(flaky.length, "test")} passed in the second run (unstable): ${flaky.slice(0, 5).join(", ")}${flaky.length > 5 ? " …" : ""}.`
    )
    : "";
  if (count() > 0) {
    const parts: string[] = [];
    if (s.newFailures.length > 0) {
      parts.push(say(
        `${s.newFailures.length} YENİ kırmızı test (tabanda geçiyordu, yoktu ya da yalnız zaman aşımına uğruyordu; ikinci koşuda da geçmedi):\n${list(s.newFailures)}`,
        `${plural(s.newFailures.length, "NEW failing test")} (at the baseline they passed, did not exist or only timed out; they failed in the second run too):\n${list(s.newFailures)}`
      ));
    }
    if (s.crashes.length > 0) {
      parts.push(say(
        `Raporda görünmeyen ${s.crashes.length} yeni çökme/yakalanmamış hata:\n${list(s.crashes, 10)}`,
        `New crashes or unhandled errors that are not in the report: ${s.crashes.length}\n${list(s.crashes, 10)}`
      ));
    }
    if (s.missingFiles.length > 0) {
      parts.push(say(
        `Tabanda koşan ${s.missingFiles.length} test dosyası bu koşuda hiç koşmadı:\n${list(s.missingFiles, 10)}`,
        `Ran at the baseline but not at all this time: ${plural(s.missingFiles.length, "test file")}\n${list(s.missingFiles, 10)}`
      ));
    }
    return {
      ...fail(say(
        `Şerit testi inişi durdurdu. ${cmp.preexisting.length} test main'de zaten kırmızı.${flakyNote}\n${parts.join("\n")}`,
        `The lane test stopped the landing. Already failing on main: ${plural(cmp.preexisting.length, "test")}.${flakyNote}\n${parts.join("\n")}`
      )),
      onlyRedTests: [first, s].every((x) => x.crashes.length === 0 && x.missingFiles.length === 0),
      missedFiles: first.missingFiles
    };
  }
  return {
    ok: true,
    flaky,
    missedFiles: first.missingFiles,
    message: say(
      `[trunkmates] Şerit testi kırmızı ama hepsi main'de zaten kırmızı (${cmp.preexisting.length} test, ${opts.baseSha.slice(0, 8)}); yeni kırmızı yok${!only && cmp.fixed.length ? `, ${cmp.fixed.length} eski kırmızı düzelmiş` : ""}.${flakyNote} İniş sürüyor.`,
      `[trunkmates] The lane test fails, but all of it already fails on main (${plural(cmp.preexisting.length, "test")}, ${opts.baseSha.slice(0, 8)}); nothing new${!only && cmp.fixed.length ? `, ${cmp.fixed.length} that used to fail now pass` : ""}.${flakyNote} The landing goes on.`
    )
  };
}

// --- One lane with a report ------------------------------------------------------------------------

export interface ReportedLaneOptions extends BaselineOptions {
  /** Run every test, whatever the records say. */
  allTests?: boolean;
  /** Where the records of other machines are, for a machine that has none. */
  records?: SharedRecords;
}

/** Runs a lane that writes a report, only the affected tests when it asks for that, and judges it. */
export async function runReportedLane(opts: ReportedLaneOptions): Promise<LaneVerdict> {
  const log = opts.log ?? defaultLog;
  const { cwd, command, report } = opts;
  const partial = report.affectedOnly === true;
  const sha = partial ? runGit(["rev-parse", "HEAD"], cwd) : "";
  let plan: TestPlan = !partial || opts.allTests ? { kind: "full", reason: say("istendi", "you asked for it") } : planTests({ cwd, command, report });
  if (plan.kind === "full" && plan.noRecord && opts.records && report.shareRecords !== false) {
    // Not reaching the brain only means a longer run.
    const shared = await opts.records.load(sharedKey(command, report)).catch(() => null);
    if (shared && unpackRecords(cwd, command, report, shared)) {
      const theirs = planTests({ cwd, command, report });
      if (theirs.kind === "some") log(say(
        "[trunkmates] Bu makinede kullanılır test kaydı yok; ortak kayıt kullanılıyor (başka bir inişin tam koşusu).",
        "[trunkmates] This machine has no usable test record; using the shared one (the full run of another landing)."
      ));
      plan = theirs;
    }
  }

  for (;;) {
    const only = plan.kind === "some" ? [...plan.tests, ...plan.candidates] : undefined;
    if (partial) {
      log(
        plan.kind === "some"
          ? say(
            `[trunkmates] Etkilenen testler: ${plan.known} test dosyasının ${plan.tests.length} tanesi${plan.candidates.length ? " ve yeni dosyalardaki testler" : ""}.`,
            `[trunkmates] Affected tests: ${plan.tests.length} of ${plural(plan.known, "test file")}${plan.candidates.length ? " and the tests in new files" : ""}.`
          )
          : say(`[trunkmates] Bütün testler koşuyor: ${plan.reason}.`, `[trunkmates] Running every test: ${plan.reason}.`)
      );
    }
    removeStaleReport(cwd, report);
    const filled = fillWorkers(command, computeWorkers(opts.limits));
    log(say(`[trunkmates] Şerit testi çalıştırılıyor: ${filled}`, `[trunkmates] Running the lane test: ${filled}`));
    const scope = partial && canTrace() ? scopeTestRun(cwd, only, true) : undefined;
    try {
      const { result: res, crashes } = await runLaneCommand(filled, cwd, { timeoutMs: opts.timeoutMs, env: scope?.env });
      if (!res.ok && (res.signal || res.timedOut)) {
        return {
          ok: false,
          message: say(
            `Şerit testi başarısız oldu (exit=${res.exitCode}${res.signal ? `, sinyal=${res.signal}` : ""}${res.timedOut ? `, süre sınırı ${(opts.timeoutMs ?? 0) / 60_000} dk aşıldı` : ""}): ${filled}`,
            `The lane test failed (exit=${res.exitCode}${res.signal ? `, signal=${res.signal}` : ""}${res.timedOut ? `, over the time limit of ${(opts.timeoutMs ?? 0) / 60_000} min` : ""}): ${filled}`
          )
        };
      }
      if (res.ok && plan.kind === "some") {
        const missing = notRun(cwd, report, plan.tests);
        if (missing.length > 0) {
          plan = { kind: "full", reason: say(
            `seçilen ${missing.length} test dosyası koşmadı (ör. ${missing[0]})`,
            `no run of ${plural(missing.length, "selected test file")} (e.g. ${missing[0]})`
          ) };
          continue;
        }
      }
      let result: JunitResult | null = null;
      if (scope) {
        try {
          result = readReport(cwd, report);
        } catch {
          /* the test step did not run or had nothing to run: nothing to record */
        }
      }
      const verdict: LaneVerdict = res.ok
        ? { ok: true, message: say(`[trunkmates] Şerit testi geçti: ${filled}`, `[trunkmates] The lane test passed: ${filled}`) }
        : await judgeFailedLane({ ...opts, only, mustRun: plan.kind === "some" ? plan.tests : undefined, exitCode: res.exitCode, crashes });
      if (scope && result) {
        dropUnignoredReport(cwd, report);
        const saved = saveRecords({ cwd, command, report, result, inputs: scope.inputs(), plan, sha, verdict });
        if (saved && plan.kind === "full") {
          log(say(
            `[trunkmates] ${saved.tests} test dosyasının girdileri kaydedildi; ${saved.always} tanesi her inişte koşar.`,
            `[trunkmates] Recorded the inputs of ${plural(saved.tests, "test file")}; ${saved.always} of them run with every landing.`
          ));
        }
      }
      return verdict;
    } finally {
      scope?.dispose();
    }
  }
}
