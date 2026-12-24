// Runs only the tests a change can reach. Imports do not tell which: tests read sources, list
// directories and start programs. So every run records what each test file took from the repository
// (trace-script.ts), and a test runs again when one of those inputs differs from the commit it last
// ran on. Nothing it used changed: it would give the same result.
//
// Every doubt means "run it": no record, an input we cannot follow, an unreachable commit. A change to
// what all tests share (runner configuration, dependencies, environment files) means a full run, and so
// does a full run older than `fullRunEveryHours`.
import { plural, say } from "@agent-brain/shared";

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { type LaneVerdict, type TestReportConfig, environmentHash, readReport } from "./baseline.js";
import { runGit, tryRunGit } from "./git.js";
import { ModuleResolver, extractModuleFacts, isIndexable, listRepoFiles } from "./indexer.js";
import { FILE_LEVEL, type JunitResult } from "./junit.js";
import { TRACE_SCRIPT } from "./trace-script.js";

/** Bump when what is recorded or how it is compared changes. */
const RECORD_FORMAT = 3;
export const DEFAULT_FULL_RUN_HOURS = 24;
/** Above this share of the suite, a full run costs about the same and renews every record. */
const FULL_RUN_SHARE = 0.7;
const MAX_COMMITS = 40;
const RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** The clocks of two machines. */
const CLOCK_SKEW_MS = 10 * 60 * 1000;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

const foldsCase = process.platform === "win32" || process.platform === "darwin";
const fold = (p: string): string => (foldsCase ? p.toLowerCase() : p);
const parentOf = (p: string): string => {
  const at = p.lastIndexOf("/");
  return at < 0 ? "." : p.slice(0, at);
};

/** What one test file took from the repository. */
export interface TestInputs {
  files: Set<string>;
  dirs: Set<string>;
  trees: Set<string>;
  /** Started something we cannot look into: runs every time. */
  opaque: boolean;
}

interface Inputs {
  f: number[];
  d: number[];
  t: number[];
}

interface StoredTest extends Inputs {
  /** Commit whose content it ran on. */
  sha: string;
}

interface Store {
  /** Paths are in lower case: written, at least in part, on a file system that ignores case. */
  fold?: boolean;
  /** Last full run. */
  fullAt: number;
  fullSha: string;
  /** Interned paths. */
  paths: string[];
  /** Inputs of all tests (read before a test file was known). */
  shared: Inputs;
  /** Every known test file; null: runs every time. */
  tests: Record<string, StoredTest | null>;
}

// --- What changed --------------------------------------------------------------------------------

export interface Changes {
  /** Paths with other content, new or gone, and directories that appeared or went away. */
  touched: Set<string>;
  /** Directories with an entry more or less. */
  listings: Set<string>;
  /** Directories with such a change anywhere below them. */
  trees: Set<string>;
  /** Changed files that exist now, as written. */
  present: string[];
  /** All changed files, as written. */
  files: string[];
}

const dirsOf = (files: Iterable<string>): Set<string> => {
  const out = new Set<string>();
  for (const f of files) {
    for (let d = parentOf(f); d !== "." && !out.has(d); d = parentOf(d)) out.add(d);
  }
  return out;
};

/** From `git diff --no-renames --name-status -z` pairs, given the files that exist now. */
export function describeChanges(entries: Array<{ status: string; path: string }>, now: string[], lower = foldsCase): Changes {
  const fold = (p: string): string => (lower ? p.toLowerCase() : p);
  const changes: Changes = { touched: new Set(), listings: new Set(), trees: new Set(), present: [], files: [] };
  const added = new Set<string>();
  const deleted: string[] = [];
  for (const e of entries) {
    changes.files.push(e.path);
    changes.touched.add(fold(e.path));
    if (e.status === "D") deleted.push(e.path);
    else changes.present.push(e.path);
    if (e.status === "A") added.add(e.path);
  }
  const dirsNow = dirsOf(now);
  const dirsBefore = dirsOf([...now.filter((f) => !added.has(f)), ...deleted]);
  const moved = [...added, ...deleted];
  for (const d of dirsNow) if (!dirsBefore.has(d)) moved.push(d);
  for (const d of dirsBefore) if (!dirsNow.has(d)) moved.push(d);
  for (const p of moved) {
    changes.touched.add(fold(p));
    changes.listings.add(fold(parentOf(p)));
    for (let d = parentOf(p); ; d = parentOf(d)) {
      changes.trees.add(fold(d));
      if (d === ".") break;
    }
  }
  return changes;
}

/** Working tree against `sha`; null when git cannot tell. */
function changesSince(cwd: string, sha: string, now: string[], lower: boolean): Changes | null {
  const raw = tryRunGit(["diff", "--no-renames", "--no-ext-diff", "--name-status", "-z", sha, "--"], cwd);
  const untracked = tryRunGit(["ls-files", "--others", "--exclude-standard", "-z"], cwd);
  if (raw === null || untracked === null) return null;
  const parts = raw.split("\0").filter(Boolean);
  const entries: Array<{ status: string; path: string }> = [];
  for (let i = 0; i + 1 < parts.length; i += 2) entries.push({ status: parts[i]![0]!, path: parts[i + 1]! });
  for (const p of untracked.split("\0").filter(Boolean)) entries.push({ status: "A", path: p });
  return describeChanges(entries, now, lower);
}

// --- What all tests share --------------------------------------------------------------------------

const RUNNER_CONFIG = /(^|\/)(vitest|vite)(\.[\w-]+)*\.(config|workspace|projects)(\.[\w-]+)*\.([cm]?[jt]s|json)$/;
/** Read by the runner, not by a test. Ones git does not know are in the store's key. */
const ENV_FILE = /(^|\/)\.env(\.[\w-]+)*$/;
/** Configurations a command names itself, by whatever name. */
const NAMED_CONFIG = /(?:^|\s)(?:--config|-c|--workspace)(?:=|\s+)\\?["']?([\w@./\\-]+)/g;
const TS_CONFIG = /(^|\/)(tsconfig[^/]*|jsconfig)\.json$/;
/** At any depth: the store's key holds only the lockfiles of the root. */
const DEPENDENCIES =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|deno\.(lock|jsonc?)|\.npmrc|\.yarnrc(\.yml)?|\.pnpmfile\.cjs|\.pnp\.[cm]?js|[^/]+\.patch)$/;

/** The runner's configuration, what it imports and the files it names (setup files). */
export function sharedFiles(cwd: string, files: string[], command = ""): Set<string> {
  const all = new Set(files);
  const resolver = new ModuleResolver(cwd, all, new Set(files.filter(isIndexable)));
  const out = new Set<string>();
  const visit = (rel: string, isConfig: boolean): void => {
    if (out.has(rel)) return;
    out.add(rel);
    if (!/\.[cm]?[jt]sx?$/.test(rel)) return;
    let text: string;
    try {
      text = fs.readFileSync(path.join(cwd, rel), "utf8");
    } catch {
      return;
    }
    for (const spec of extractModuleFacts(rel, text).specifiers) {
      const { target } = resolver.resolve(rel, spec);
      if (target) visit(target, false);
    }
    if (!isConfig) return;
    for (const m of text.matchAll(/["'`]([\w@./-]+\.\w+)["'`]/g)) {
      const named = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]!));
      if (all.has(named)) visit(named, false);
    }
  };
  for (const f of files) if (RUNNER_CONFIG.test(f)) visit(f, true);
  const named = (dir: string, text: string) => {
    for (const m of text.matchAll(NAMED_CONFIG)) {
      const f = path.posix.normalize(path.posix.join(dir, m[1]!.replace(/\\/g, "/")));
      if (all.has(f)) visit(f, true);
    }
  };
  named(".", command);
  for (const f of files.filter((f) => path.posix.basename(f) === "package.json")) {
    try {
      const { scripts } = JSON.parse(fs.readFileSync(path.join(cwd, f), "utf8")) as { scripts?: Record<string, unknown> };
      for (const s of Object.values(scripts ?? {})) if (typeof s === "string" && /vite/.test(s)) named(path.posix.dirname(f), s);
    } catch {
      /* not a package */
    }
  }
  return out;
}

/** package.json without the scripts that have no part in a test run. */
function packageMeaning(text: string | null, command: string): string {
  try {
    const { scripts, version: _version, ...rest } = JSON.parse(text ?? "") as { scripts?: Record<string, unknown>; version?: unknown };
    const used = Object.entries(scripts ?? {}).filter(([n]) => /^(pre|post)?test$/.test(n) || command.includes(n));
    return JSON.stringify([rest, used]);
  } catch {
    return String(text);
  }
}

function sharedChange(cwd: string, changes: Changes, sha: string, files: string[], command: string): string | null {
  const shared = sharedFiles(cwd, files, command);
  for (const f of changes.files) {
    if (shared.has(f) || RUNNER_CONFIG.test(f) || TS_CONFIG.test(f) || DEPENDENCIES.test(f) || ENV_FILE.test(f)) return f;
    if (path.posix.basename(f) === "package.json") {
      let now: string | null = null;
      try {
        now = fs.readFileSync(path.join(cwd, f), "utf8");
      } catch {
        /* deleted */
      }
      if (packageMeaning(now, command) !== packageMeaning(tryRunGit(["show", `${sha}:${f}`], cwd), command)) return f;
    }
  }
  return null;
}

/** Folders whose files a module takes in through `import.meta.glob`: the runner lists them, not the test. */
function globbedFolders(cwd: string, file: string): string[] {
  if (!/\.([cm]?[jt]sx?|vue|svelte)$/.test(file)) return [];
  let text: string;
  try {
    text = fs.readFileSync(path.join(cwd, file), "utf8");
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const m of text.matchAll(/import\.meta\.glob\w*\s*(?:<[^(]*>)?\s*\(\s*(\[[^\]]*\]|[^,)]*)/g)) {
    const patterns = [...m[1]!.matchAll(/["'`]([^"'`]+)["'`]/g)].map((p) => p[1]!).filter((p) => !p.startsWith("!"));
    if (patterns.length === 0) out.push(".");
    for (const p of patterns) {
      const fixed = p.split(/[*?{[(]/)[0]!;
      const dir = path.posix.join(parentOf(file), fixed.endsWith("/") ? fixed : parentOf(fixed));
      // An alias or a path from the root of a package: anywhere.
      out.push(/^\.\.?\//.test(p) && !dir.startsWith("..") ? dir.replace(/\/$/, "") || "." : ".");
    }
  }
  return out;
}

// --- Records -------------------------------------------------------------------------------------

function storeFile(cwd: string, command: string, report: TestReportConfig): string | null {
  const common = tryRunGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  if (!common) return null;
  const key = environmentHash(cwd, [RECORD_FORMAT, command, report.path]);
  return path.join(common, "agent-brain-inputs", `${key}.json`);
}

function readStore(file: string): Store | null {
  try {
    return checkedStore(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/** The commits go to git as arguments and the numbers point into `paths`; it may come from another machine. */
function checkedStore(raw: unknown): Store | null {
  const s = raw as Store;
  const sha = (x: unknown): boolean => typeof x === "string" && /^[0-9a-f]{40,64}$/.test(x);
  const isObject = (x: unknown): boolean => typeof x === "object" && x !== null && !Array.isArray(x);
  if (!isObject(s) || !sha(s.fullSha) || typeof s.fullAt !== "number" || !Array.isArray(s.paths) || !s.paths.every((p) => typeof p === "string") || !isObject(s.tests)) return null;
  const places = (l: unknown): boolean => Array.isArray(l) && l.every((i) => Number.isInteger(i) && i >= 0 && i < s.paths.length);
  const inputs = (i: Inputs): boolean => isObject(i) && places(i.f) && places(i.d) && places(i.t);
  return inputs(s.shared) && Object.values(s.tests).every((t) => t === null || (inputs(t) && sha(t.sha))) ? s : null;
}

function writeStore(file: string, store: Store): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs > RECORD_MAX_AGE_MS) fs.rmSync(p, { force: true });
    } catch {
      /* another landing removed it */
    }
  }
  const part = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(part, JSON.stringify(store));
  fs.renameSync(part, file);
}

// --- Records of other machines ---------------------------------------------------------------------

/**
 * Which files a test reads is nearly the same on every machine; whether it passes there is not, and is
 * not taken over: the gate only asks what this change can have broken. So one full run serves the whole
 * team and every new cloud machine. A test that reads other files on another system is found by the
 * next full run there. Whoever can write them holds the key of the brain and can land anyway: this
 * guards against accidents, not against a member of the team.
 */
export interface SharedRecords {
  /** `full_at`: when the brain says the full run was; the one inside was written by a clock we do not know. */
  load(key: string): Promise<{ payload: string; full_at: number } | null>;
}

/** Without the environment: dependencies are compared through git, like every other change. */
export const sharedKey = (command: string, report: TestReportConfig): string =>
  crypto
    .createHash("sha256")
    .update(JSON.stringify([RECORD_FORMAT, process.versions.node.split(".")[0], command, report.path]))
    .digest("hex")
    .slice(0, 32);

/** This machine's records, packed; null when others could not use them (their commit did not land). */
export function packRecords(cwd: string, command: string, report: TestReportConfig, landedSha: string): { key: string; full_at: number; payload: string } | null {
  const file = storeFile(cwd, command, report);
  const store = file ? readStore(file) : null;
  if (!store || tryRunGit(["merge-base", "--is-ancestor", store.fullSha, landedSha], cwd) === null) return null;
  const text = JSON.stringify({ ...store, fold: foldsCase || store.fold === true });
  const packed = zlib.brotliCompressSync(text, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
  return { key: sharedKey(command, report), full_at: store.fullAt, payload: packed.toString("base64") };
}

/** Puts another machine's records in the place of this one's. False: unreadable, nothing was changed. */
export function unpackRecords(cwd: string, command: string, report: TestReportConfig, record: { payload: string; full_at: number }): boolean {
  const file = storeFile(cwd, command, report);
  if (!file) return false;
  try {
    const text = zlib.brotliDecompressSync(Buffer.from(record.payload, "base64"), { maxOutputLength: MAX_UNPACKED_BYTES }).toString("utf8");
    const store = checkedStore(JSON.parse(text));
    if (!store || Object.keys(store.tests).length === 0) return false;
    const fold = foldsCase || store.fold === true;
    const paths = fold ? store.paths.map((p) => p.toLowerCase()) : store.paths;
    // A test that did not even read its own file was not recorded properly: runs every time.
    const tests = Object.fromEntries(
      Object.entries(store.tests).map(([t, r]) => [t, r?.f.some((i) => paths[i] === (fold ? t.toLowerCase() : t)) ? r : null])
    );
    writeStore(file, { ...store, fold, paths, tests, fullAt: Math.min(store.fullAt, record.full_at) });
    return true;
  } catch {
    return false;
  }
}

// --- Choice --------------------------------------------------------------------------------------

export type TestPlan =
  /** `noRecord`: this machine has none that is good enough; another one may. */
  | { kind: "full"; reason: string; noRecord?: boolean }
  | {
      kind: "some";
      /** Known test files to run. */
      tests: string[];
      /** Changed files without a record: the runner takes the test files among them. */
      candidates: string[];
      known: number;
    };

/** registerHooks: without it modules Node loads itself would be missing from the record. */
export const canTrace = (version = process.versions.node): boolean => {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 23 || (major === 23 && minor >= 5) || (major === 22 && minor >= 15);
};

export interface PlanOptions {
  cwd: string;
  command: string;
  report: TestReportConfig;
  now?: number;
}

export function planTests({ cwd, command, report, now = Date.now() }: PlanOptions): TestPlan {
  const full = (reason: string): TestPlan => ({ kind: "full", reason });
  if (!canTrace()) return full(say("Node 22.15 ve üstü gerekir", "needs Node 22.15 or later"));
  const file = storeFile(cwd, command, report);
  const store = file ? readStore(file) : null;
  const noRecord = (reason: string): TestPlan => ({ kind: "full", reason, noRecord: true });
  if (!store) return noRecord(say("bu ortam için girdi kaydı yok", "there is no input record for this environment"));
  const hours = report.fullRunEveryHours ?? DEFAULT_FULL_RUN_HOURS;
  if (now - store.fullAt > hours * 3_600_000 || now < store.fullAt - CLOCK_SKEW_MS) return noRecord(say(
    `son tam koşu ${hours} saatten eski`,
    `the last full run is older than ${hours} hours`
  ));

  const files = listRepoFiles(cwd).files;
  const tracked = (tryRunGit(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], cwd) ?? "").split("\0").filter(Boolean);
  const bySha = new Map<string, Changes | null>();
  const since = (sha: string): Changes | null => {
    if (!bySha.has(sha)) bySha.set(sha, bySha.size >= MAX_COMMITS ? null : changesSince(cwd, sha, tracked, foldsCase || store.fold === true));
    return bySha.get(sha)!;
  };
  const sinceFull = since(store.fullSha);
  if (!sinceFull) return noRecord(say("son tam koşunun commit'i bulunamadı", "the commit of the last full run was not found"));
  const common = sharedChange(cwd, sinceFull, store.fullSha, files, command);
  if (common) return full(say(`bütün testleri etkileyen dosya değişti: ${common}`, `a file that affects every test changed: ${common}`));
  const at = (i: number): string => store.paths[i] ?? "";
  const hit = (r: Inputs, c: Changes): number | undefined =>
    r.f.find((i) => c.touched.has(at(i))) ?? r.d.find((i) => c.listings.has(at(i))) ?? r.t.find((i) => c.trees.has(at(i)));
  const sharedHit = hit(store.shared, sinceFull);
  if (sharedHit !== undefined) return full(say(`bütün testlerin kullandığı yol değişti: ${at(sharedHit)}`, `a path every test uses changed: ${at(sharedHit)}`));

  const exists = new Set(tracked);
  const known = Object.keys(store.tests).filter((t) => exists.has(t));
  const tests = known.filter((t) => {
    const r = store.tests[t];
    if (!r) return true;
    const c = since(r.sha);
    return !c || hit(r, c) !== undefined;
  });
  if (tests.length > known.length * FULL_RUN_SHARE) return full(say(
    `${known.length} test dosyasının ${tests.length} tanesi etkileniyor`,
    `${tests.length} of ${plural(known.length, "test file")} affected`
  ));
  const candidates = [...new Set(sinceFull.present)].filter((f) => !(f in store.tests) && /\.[cm]?[jt]sx?$/.test(f));
  return { kind: "some", tests: tests.sort(), candidates: candidates.sort(), known: known.length };
}

// --- Traced run ----------------------------------------------------------------------------------

/** npm replaces NODE_OPTIONS with the `node-options` of its own configuration. */
function npmNodeOptions(cwd: string): string | null {
  for (const [k, v] of Object.entries(process.env)) if (/^npm_config_node[-_]options$/i.test(k) && v) return v;
  for (const f of [path.join(cwd, ".npmrc"), path.join(os.homedir(), ".npmrc")]) {
    try {
      const m = /^\s*node-options\s*=\s*(.+?)\s*$/m.exec(fs.readFileSync(f, "utf8"));
      if (m) return m[1]!.replace(/^(["'])(.*)\1$/, "$2");
    } catch {
      /* no such file */
    }
  }
  return null;
}

export interface TestRunScope {
  /** For the lane command. */
  env: NodeJS.ProcessEnv;
  /** Test file -> inputs; "*": taken before a test file was known. */
  inputs(): Map<string, TestInputs>;
  dispose(): void;
}

/** Left by a landing that was killed. */
function dropOldScopes(): void {
  try {
    for (const n of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("ab-girdi-"))) {
      const p = path.join(os.tmpdir(), n);
      const st = fs.lstatSync(p);
      if (st.isDirectory() && Date.now() - st.mtimeMs > 24 * 60 * 60 * 1000) fs.rmSync(p, { recursive: true, force: true });
    }
  } catch {
    /* another landing removes them too, or they are somebody else's */
  }
}

/** Environment that limits the runner to `files` (repo-relative; undefined: all) and records inputs when asked. */
export function scopeTestRun(cwd: string, files: string[] | undefined, record: boolean): TestRunScope {
  dropOldScopes();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-girdi-"));
  const script = path.join(dir, "trace.cjs");
  fs.writeFileSync(script, TRACE_SCRIPT);
  const lines = path.join(dir, "lines");
  fs.mkdirSync(lines);
  const roots = [...new Set([fs.realpathSync.native(cwd), path.resolve(cwd)])].join("|");
  const option = `--require "${script.replace(/\\/g, "/")}"`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} ${option}`.trim(),
    AGENT_BRAIN_TRACE_ROOTS: roots
  };
  delete env.AGENT_BRAIN_TRACE_TEST;
  const fromNpm = npmNodeOptions(cwd);
  if (fromNpm !== null) {
    for (const k of Object.keys(env)) if (/^npm_config_node[-_]options$/i.test(k)) delete env[k];
    env.npm_config_node_options = `${fromNpm} ${option}`;
  }
  if (record) env.AGENT_BRAIN_TRACE_DIR = lines;
  if (files) {
    const list = path.join(dir, "files.json");
    // Never an empty list: that would mean every test. No file has this name.
    fs.writeFileSync(list, JSON.stringify(files.length > 0 ? files : [".agent-brain-no-test"]));
    env.AGENT_BRAIN_TEST_FILES = list;
  }
  return {
    env,
    inputs() {
      const out = new Map<string, TestInputs>();
      for (const name of fs.readdirSync(lines)) {
        for (const line of fs.readFileSync(path.join(lines, name), "utf8").split("\n")) {
          if (!line) continue;
          let entry: [string, string, string];
          try {
            entry = JSON.parse(line) as [string, string, string];
          } catch {
            continue; // the process was killed inside its last line
          }
          const [test, kind, value] = entry;
          let t = out.get(test);
          if (!t) out.set(test, (t = { files: new Set(), dirs: new Set(), trees: new Set(), opaque: false }));
          if (kind === "f") t.files.add(fold(value));
          else if (kind === "d") t.dirs.add(fold(value));
          else if (kind === "D") t.trees.add(fold(value));
          else if (kind === "x") t.opaque = true;
        }
      }
      return out;
    },
    dispose() {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  };
}

/** Reports of a runner in a package directory name files relative to it: back to repo-relative. */
export function repoFileOf(cwd: string, reportPath: string): (file: string) => string {
  const prefixes = [""];
  for (let d = parentOf(reportPath.replace(/\\/g, "/").replace(/^\.\//, "")); d !== "." && !d.includes("*"); d = parentOf(d)) prefixes.push(`${d}/`);
  return (file) => {
    const p = prefixes.find((x) => file !== "" && fs.existsSync(path.join(cwd, x + file)));
    return p === undefined ? file : p + file;
  };
}

/** Test files of `wanted` the report does not mention. */
export function notRun(cwd: string, report: TestReportConfig, wanted: string[]): string[] {
  let ran = new Set<string>();
  try {
    const toRepo = repoFileOf(cwd, report.path);
    ran = new Set([...readReport(cwd, report).cases.values()].map((c) => toRepo(c.file)));
  } catch {
    /* no report: nothing ran */
  }
  return wanted.filter((t) => !ran.has(t));
}

export interface SaveOptions {
  cwd: string;
  command: string;
  report: TestReportConfig;
  /** Read before the gate's second run replaces the report. */
  result: JunitResult;
  inputs: Map<string, TestInputs>;
  plan: TestPlan;
  /** Commit under test. */
  sha: string;
  verdict: LaneVerdict;
  now?: number;
}

/**
 * Keeps what this run showed. A test whose failure stopped the landing loses its record, or the same
 * broken commit would pass the next time because "nothing changed since". When something else stopped it
 * (a crash, files that did not run) no test of this run can be called good, so none keeps a record.
 */
export function saveRecords(o: SaveOptions): { tests: number; always: number } | null {
  const file = storeFile(o.cwd, o.command, o.report);
  if (!file) return null;
  const everyTest = o.inputs.get("*");
  const unexplained = !o.verdict.ok && !o.verdict.onlyRedTests;
  if (everyTest?.opaque || (unexplained && o.plan.kind === "full")) {
    fs.rmSync(file, { force: true });
    return null;
  }
  if (runGit(["rev-parse", "HEAD"], o.cwd) !== o.sha || runGit(["status", "--porcelain"], o.cwd) !== "") return null;
  const previous = o.plan.kind === "some" ? readStore(file) : null;
  if (o.plan.kind === "some" && !previous) return null;

  const lower = foldsCase || previous?.fold === true;
  const paths: string[] = [];
  const ids = new Map<string, number>();
  const intern = (raw: string): number => {
    const p = lower ? raw.toLowerCase() : raw;
    let i = ids.get(p);
    if (i === undefined) {
      ids.set(p, (i = paths.length));
      paths.push(p);
    }
    return i;
  };
  const again = (list: number[]): number[] => list.map((i) => intern(previous!.paths[i]!));
  const joined = (old: number[] | undefined, more: Set<string> | undefined): number[] => [
    ...new Set([...again(old ?? []), ...[...(more ?? [])].map(intern)])
  ];
  const shared: Inputs = {
    f: joined(previous?.shared.f, everyTest?.files),
    d: joined(previous?.shared.d, everyTest?.dirs),
    t: joined(previous?.shared.t, everyTest?.trees)
  };
  const tests: Store["tests"] = {};
  for (const [t, r] of Object.entries(previous?.tests ?? {})) {
    tests[t] = r && { sha: r.sha, f: again(r.f), d: again(r.d), t: again(r.t) };
  }

  const toRepo = repoFileOf(o.cwd, o.report.path);
  const unsure = new Set<string>();
  // Started but missing from the report: it did not pass.
  const ran = new Set([...o.inputs.keys()].filter((t) => t !== "*"));
  for (const f of o.verdict.missedFiles ?? []) ran.add(toRepo(f));
  const reported = new Set<string>();
  const flaky = new Set(o.verdict.flaky);
  for (const c of o.result.cases.values()) {
    const t = toRepo(c.file);
    if (!t) continue;
    ran.add(t);
    reported.add(t);
    // Cut short by time, by chance or by an error before the tests: it may not have reached all its inputs.
    if (c.status === "failed" && (!o.verdict.ok || c.kind === "timeout" || flaky.has(c.key) || c.key.endsWith(FILE_LEVEL))) unsure.add(t);
  }
  const versioned = new Set((tryRunGit(["ls-files", "-z"], o.cwd) ?? "").split("\0").filter(Boolean).map(fold));
  const unversioned = new Map<string, boolean>();
  /** An ignored file that exists: git will not tell when it changes. Environment files are in the store's key. */
  const isUnversioned = (p: string): boolean => {
    let u = unversioned.get(p);
    if (u === undefined) {
      u = false;
      if (!versioned.has(p) && !ENV_FILE.test(p)) {
        try {
          u = fs.statSync(path.join(o.cwd, p)).isFile();
        } catch {
          /* looked for, not there: a change that adds it is seen */
        }
      }
      unversioned.set(p, u);
    }
    return u;
  };
  const globs = new Map<string, string[]>();
  const globsOf = (f: string): string[] => {
    let g = globs.get(f);
    if (!g) globs.set(f, (g = globbedFolders(o.cwd, f)));
    return g;
  };
  for (const t of ran) {
    const i = o.inputs.get(t);
    for (const f of i?.files ?? []) for (const d of globsOf(f)) i!.trees.add(fold(d));
    tests[t] =
      unexplained || !reported.has(t) || !i || i.opaque || unsure.has(t) || !i.files.has(fold(t)) || [...i.files].some(isUnversioned)
        ? null
        : { sha: o.sha, f: [...i.files].map(intern), d: [...i.dirs].map(intern), t: [...i.trees].map(intern) };
  }
  if (ran.size > 0 || previous) {
    writeStore(file, {
      fold: lower,
      fullAt: previous ? previous.fullAt : (o.now ?? Date.now()),
      fullSha: previous ? previous.fullSha : o.sha,
      paths,
      shared,
      tests
    });
  }
  return { tests: Object.keys(tests).length, always: Object.values(tests).filter((r) => r === null).length };
}

/** Name for a set of test files in cache keys. */
export const scopeKey = (files: string[]): string => crypto.createHash("sha256").update([...files].sort().join("\0")).digest("hex");
