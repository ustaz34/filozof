import fs from "node:fs";
import path from "node:path";
import { type AgentBrainConfig, type LaneConfig, classifyChangedFiles, say } from "@agent-brain/shared";
import { NO_TEST_COMMAND, detectOtherTests, hasManifest } from "./test-commands.js";

function exists(cwd: string, relPath: string): boolean {
  return fs.existsSync(path.join(cwd, relPath));
}

function readPackageJson(cwd: string): Record<string, unknown> | null {
  const pkgPath = path.join(cwd, "package.json");
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const raw = fs.readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export type PackageManager = "pnpm" | "yarn" | "bun" | "npm";

/** Package manager from the lockfile in `dir` (pnpm > yarn > bun > npm; npm when none). */
export function detectPackageManager(dir: string): PackageManager {
  if (exists(dir, "pnpm-lock.yaml") || exists(dir, "pnpm-workspace.yaml")) return "pnpm";
  if (exists(dir, "yarn.lock")) return "yarn";
  if (exists(dir, "bun.lockb") || exists(dir, "bun.lock")) return "bun";
  return "npm";
}

export function readScripts(dir: string): Record<string, string> {
  const pkg = readPackageJson(dir);
  const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts !== null ? (pkg.scripts as Record<string, unknown>) : {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(scripts)) if (typeof v === "string") out[k] = v;
  return out;
}

/** Quotes do not make these harmless: sh and cmd.exe still act on them inside "…". */
const UNQUOTABLE = /["$`\\%!\r\n]/;

/** A folder name as one word of a command, in sh and in cmd.exe. Only for a name without UNQUOTABLE characters. */
export function quoteDir(dir: string): string {
  return /[^\w./@+-]/.test(dir) ? `"${dir}"` : dir;
}

/** Script names tried, in order, for a type-check step. */
export const TYPECHECK_SCRIPT_NAMES = ["typecheck", "type-check", "check:types", "types:check", "tsc", "check", "tip", "types"];

export function pickScript(scripts: Record<string, string>, names: readonly string[]): string | null {
  for (const n of names) if (typeof scripts[n] === "string") return n;
  return null;
}

/**
 * Command that runs `script` from package.json in `subdir` (repo-relative, "" = root).
 * npm: `npm run` / `npm --prefix <dir> run`; pnpm: `pnpm run` / `pnpm --dir <dir> run`;
 * yarn: `yarn run` / `yarn --cwd <dir> run`; bun: `bun run` / `bun --cwd <dir> run`.
 */
export function scriptCommand(pm: PackageManager, script: string, subdir = ""): string {
  const quoted = /[\s"'&|<>^]/.test(script) ? `"${script}"` : script;
  if (!subdir) return `${pm} run ${quoted}`;
  subdir = quoteDir(subdir);
  switch (pm) {
    case "npm":
      return `npm --prefix ${subdir} run ${quoted}`;
    case "pnpm":
      return `pnpm --dir ${subdir} run ${quoted}`;
    case "yarn":
      return `yarn --cwd ${subdir} run ${quoted}`;
    case "bun":
      return `bun --cwd ${subdir} run ${quoted}`;
  }
}

/** Typecheck command for the repo root: a real package.json script if one exists, else local tsc. */
/** null: nothing in this project says how to check types. */
export function detectTypecheckCommand(cwd: string): string | null {
  const pm = detectPackageManager(cwd);
  const script = pickScript(readScripts(cwd), TYPECHECK_SCRIPT_NAMES);
  if (script) return scriptCommand(pm, script);
  return fs.existsSync(path.join(cwd, "tsconfig.json")) ? "npx --no-install tsc --noEmit" : null;
}

export function slugifyProjectId(raw: string): string {
  const stripped = raw.replace(/^@[^/]+\//, "").trim().toLowerCase();
  const slug = stripped
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "agent-brain-project";
}

/**
 * Infers a clean `projectId` slug from `package.json` `name` or falls back to directory basename.
 */
export function inferProjectSlug(cwd: string = process.cwd()): string {
  const pkg = readPackageJson(cwd);
  if (pkg && typeof pkg.name === "string" && pkg.name.trim()) {
    return slugifyProjectId(pkg.name);
  }
  return slugifyProjectId(path.basename(path.resolve(cwd)));
}

/** True when `dir` has its own lockfile (so its package manager is known). */
function hasLockfile(dir: string): boolean {
  return ["pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "package-lock.json", "npm-shrinkwrap.json"].some((f) =>
    exists(dir, f)
  );
}

/** Script names tried, in order, for the Supabase/Deno functions lane (a project's own deno check wins). */
export const DENO_CHECK_SCRIPT_NAMES = [
  "check:deno-types",
  "check:deno",
  "deno:check",
  "typecheck:deno",
  "check:functions",
  "typecheck:functions",
  "functions:check"
];

/** `npm init` writes a placeholder test script that always fails; it is not a real test. */
function hasRealTestScript(scripts: Record<string, string>): boolean {
  return typeof scripts.test === "string" && !/no test specified/i.test(scripts.test);
}

/** `<pm> run a && <pm> run b` for the scripts that exist, or null when none does. */
function scriptChain(pm: PackageManager, scripts: Record<string, string>, names: Array<string | null>, subdir = ""): string | null {
  const cmds = names
    .filter((n): n is string => typeof n === "string" && typeof scripts[n] === "string")
    .map((n) => scriptCommand(pm, n, subdir));
  return cmds.length > 0 ? Array.from(new Set(cmds)).join(" && ") : null;
}

const VITEST_REPORT = ".agent-brain-local/junit.xml";

/**
 * The baseline comparison for a detected command, so a test that is already red on the default branch
 * does not stop every landing. Only vitest: it writes JUnit without another package. The script must be
 * a plain vitest call, because the flags are appended to it.
 */
export function withVitestReport(root: string, rel: string, rootPm: PackageManager, command: string): Pick<LaneConfig, "testCommand" | "testReport"> {
  const dir = rel ? path.join(root, rel) : root;
  const scripts = readScripts(dir);
  const pm = rel && hasLockfile(dir) ? detectPackageManager(dir) : rootPm;
  const isTest = command.endsWith(scriptCommand(pm, "test", rel));
  if (!isTest || scripts.posttest || !/^vitest( run)?( --?[\w.-]+(=[\w./-]+)?)*$/.test((scripts.test ?? "").trim()) || /--(reporter|outputFile|watch)/.test(scripts.test!)) {
    return { testCommand: command };
  }
  const flags = `--run --reporter=default --reporter=junit --outputFile.junit=${VITEST_REPORT}`;
  // npm and yarn 1 need `--` to pass flags on; pnpm and bun pass them as they are (pnpm would pass the `--` too).
  return {
    testCommand: `${command}${pm === "npm" ? " --" : ""} ${flags}`,
    testReport: { format: "junit", path: rel ? `${rel}/${VITEST_REPORT}` : VITEST_REPORT }
  };
}

/**
 * Tests of a subdirectory in every language it has: its package.json scripts, and its other languages'
 * tools. `covered`: what the root's own command runs in here already ("package.json" and tool names).
 */
function dirTestCommand(root: string, rel: string, rootPm: PackageManager, covered: ReadonlySet<string> = new Set()): string | null {
  if (UNQUOTABLE.test(rel)) return null; // no lane of its own: `doctor` lists its files
  const js = packageTestCommand(root, rel, rootPm);
  const own = covered.has("package.json") ? null : js;
  const other = detectOtherTests(path.join(root, rel))
    .filter((o) => !covered.has(o.id) && !(js && o.id === "make"))
    .map((o) => o.command);
  if (other.length > 0) other.unshift(`cd ${quoteDir(rel)}`);
  return [...(own ? [own] : []), ...other].join(" && ") || null;
}

/** Typecheck + test scripts of a package directory (repo-relative `rel`, "" = root). */
function packageTestCommand(root: string, rel: string, rootPm: PackageManager): string | null {
  const dir = rel ? path.join(root, rel) : root;
  if (!exists(dir, "package.json")) return null;
  const scripts = readScripts(dir);
  const pm = rel && hasLockfile(dir) ? detectPackageManager(dir) : rootPm;
  return scriptChain(pm, scripts, [pickScript(scripts, TYPECHECK_SCRIPT_NAMES), hasRealTestScript(scripts) ? "test" : null], rel);
}

const DOC_DIRS = ["docs", "doc", "wiki"];
/** Folders that hold somebody else's code, build output or material for tests: not parts of the project. */
const NOT_PARTS = /^([._].*|node_modules|vendor|third_party|archived?|dist|build|out|target|venv|env|testdata|fixtures?|examples?|samples?|templates?)$/i;

/**
 * Lightweight project scanner that detects common monorepo & single-repo layouts
 * (Expo/mobile, Next/Vite web, Supabase Edge Functions, Supabase/Prisma migrations, shared packages)
 * and builds ready-to-use Trunkmates lanes automatically.
 *
 * #10: test commands come from the project's REAL package.json scripts (typecheck + test) run with
 * the package manager of its lockfile; the functions lane prefers the project's own Deno check
 * script; sub-directories with their own package.json get their own lane; docs get a `docs` lane so
 * a documentation change does not take the global serial lock.
 */
export function detectProjectLanes(cwd: string = process.cwd()): LaneConfig[] {
  const lanes: LaneConfig[] = [];
  const rootPkg = readPackageJson(cwd);
  const deps = {
    ...(typeof rootPkg?.dependencies === "object" && rootPkg.dependencies !== null
      ? (rootPkg.dependencies as Record<string, unknown>)
      : {}),
    ...(typeof rootPkg?.devDependencies === "object" && rootPkg.devDependencies !== null
      ? (rootPkg.devDependencies as Record<string, unknown>)
      : {})
  };

  const rootPm = detectPackageManager(cwd);
  const hasPnpm = rootPm === "pnpm";
  const rootScripts = readScripts(cwd);
  const others = detectOtherTests(cwd);
  const otherTest = others.map((o) => o.command).join(" && ") || null;
  const jsTest = packageTestCommand(cwd, "", rootPm);
  // No script and no other tool: a TypeScript project can still be type-checked, anything else is said.
  const rootTest =
    jsTest ??
    (rootPkg ? null : otherTest) ??
    (exists(cwd, "tsconfig.json") && "typescript" in deps ? "npx --no-install tsc --noEmit" : null) ??
    otherTest ??
    NO_TEST_COMMAND;
  const usedDirs = new Set<string>();

  // 1. Mobile / Expo lane
  if (exists(cwd, "apps/mobile")) {
    usedDirs.add("apps/mobile");
    lanes.push({
      id: "mobile",
      paths: ["apps/mobile/**"],
      testCommand:
        packageTestCommand(cwd, "apps/mobile", rootPm) ??
        (hasPnpm ? "pnpm --filter mobile typecheck && pnpm --filter mobile test" : "npm --prefix apps/mobile test"),
      mode: "parallel",
      invalidatesAllLanes: false
    });
  } else if (exists(cwd, "mobile")) {
    usedDirs.add("mobile");
    lanes.push({
      id: "mobile",
      paths: ["mobile/**"],
      testCommand:
        dirTestCommand(cwd, "mobile", rootPm) ?? (hasPnpm ? "pnpm --filter mobile test" : "npm --prefix mobile test"),
      mode: "parallel",
      invalidatesAllLanes: false
    });
  } else if ("expo" in deps || exists(cwd, "app.json")) {
    const appJsonHasExpo = (() => {
      if (!exists(cwd, "app.json")) return false;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(cwd, "app.json"), "utf8")) as Record<
          string,
          unknown
        >;
        return "expo" in parsed;
      } catch {
        return false;
      }
    })();
    if ("expo" in deps || appJsonHasExpo) {
      lanes.push({
        id: "mobile",
        paths: ["app/**", "src/**", "components/**"],
        testCommand: rootTest,
        mode: "parallel",
        invalidatesAllLanes: false
      });
    }
  }

  // 2. Web / Next.js / Vite lane
  if (exists(cwd, "apps/web")) {
    usedDirs.add("apps/web");
    lanes.push({
      id: "web",
      paths: ["apps/web/**"],
      testCommand:
        packageTestCommand(cwd, "apps/web", rootPm) ??
        (hasPnpm ? "pnpm --filter web typecheck && pnpm --filter web test" : "npm --prefix apps/web test"),
      mode: "parallel",
      invalidatesAllLanes: false
    });
  } else if (exists(cwd, "web")) {
    usedDirs.add("web");
    lanes.push({
      id: "web",
      paths: ["web/**"],
      testCommand: dirTestCommand(cwd, "web", rootPm) ?? (hasPnpm ? "pnpm --filter web test" : "npm --prefix web test"),
      mode: "parallel",
      invalidatesAllLanes: false
    });
  } else if (
    exists(cwd, "next.config.js") ||
    exists(cwd, "next.config.mjs") ||
    exists(cwd, "next.config.ts") ||
    exists(cwd, "vite.config.ts") ||
    exists(cwd, "vite.config.js") ||
    "next" in deps ||
    "vite" in deps
  ) {
    if (!lanes.some((l) => l.id === "mobile")) {
      const webPaths = ["src/**", "app/**", "pages/**", "components/**"];
      if (exists(cwd, "public")) webPaths.push("public/**");
      lanes.push({
        id: "web",
        paths: webPaths,
        testCommand: rootTest,
        mode: "parallel",
        invalidatesAllLanes: false
      });
    }
  }

  // 2b. Every part of the project that has tests of its own, whatever its language, name or depth
  const names = (dir: string): string[] => {
    try {
      return fs.readdirSync(path.join(cwd, dir), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
    } catch {
      return [];
    }
  };
  const manifestIn = (dir: string): boolean => {
    try {
      return hasManifest(fs.readdirSync(path.join(cwd, dir)));
    } catch {
      return false;
    }
  };
  // What the root's own command runs in its parts already. Go never does: a folder with a go.mod is another module.
  const covered = new Set(others.filter((o) => o.runsParts).map((o) => o.id));
  const rootTests = hasRealTestScript(rootScripts);
  const workspaceRoot = Boolean(rootPkg?.workspaces) || ["pnpm-workspace.yaml", "nx.json", "turbo.json", "lerna.json"].some((f) => exists(cwd, f));
  const parts: Array<{ dir: string; command: string }> = [];
  const look = (dir: string, depth: number): void => {
    if (usedDirs.has(dir)) return;
    const top = dir.split("/")[0]!;
    const byRoot = rootTests && (top === "packages" || (workspaceRoot && top !== "apps" && dir.includes("/")));
    const command = manifestIn(dir) ? dirTestCommand(cwd, dir, rootPm, byRoot ? new Set([...covered, "package.json"]) : covered) : null;
    if (command) parts.push({ dir, command });
    else if (depth > 0) for (const name of names(dir)) if (!NOT_PARTS.test(name)) look(`${dir}/${name}`, depth - 1);
  };
  for (const name of names("")) {
    if (name.startsWith(".") || ["node_modules", "supabase", "prisma"].includes(name)) continue;
    look(name, NOT_PARTS.test(name) || DOC_DIRS.includes(name) ? 0 : 3);
  }
  const freeId = (dir: string): string => {
    const ids = [path.posix.basename(dir), dir.replaceAll("/", "-"), `${dir.replaceAll("/", "-")}-package`].map((n) => slugifyProjectId(n).slice(0, 64));
    return ids.find((id) => !["core", "docs", "functions"].includes(id) && !lanes.some((l) => l.id === id)) ?? `${ids[2]!.slice(0, 58)}-${lanes.length}`;
  };
  for (const { dir, command } of parts) {
    lanes.push({ id: freeId(dir), paths: [`${dir}/**`], testCommand: command, mode: "parallel", invalidatesAllLanes: false });
  }

  // 3. Supabase Edge Functions (parallel-per-subdir)
  if (exists(cwd, "supabase/functions")) {
    const denoScript =
      pickScript(rootScripts, DENO_CHECK_SCRIPT_NAMES) ??
      Object.keys(rootScripts).find((name) => /\bdeno\s+check\b/.test(rootScripts[name] ?? "")) ??
      null;
    lanes.push({
      id: "functions",
      paths: ["supabase/functions/**"],
      testCommand: denoScript ? scriptCommand(rootPm, denoScript) : "deno check supabase/functions/**/*.ts",
      mode: "parallel-per-subdir",
      invalidatesAllLanes: false
    });
  }

  // 4. Core / Serial lane (migrations, shared packages, root manifests)
  const corePaths: string[] = [];
  if (exists(cwd, "supabase/migrations")) corePaths.push("supabase/migrations/**");
  if (exists(cwd, "prisma/migrations") || exists(cwd, "prisma/schema.prisma")) {
    corePaths.push("prisma/**");
  }
  if (exists(cwd, "packages/shared")) {
    corePaths.push("packages/shared/**");
  } else if (exists(cwd, "shared")) {
    corePaths.push("shared/**");
  } else if (exists(cwd, "packages")) {
    corePaths.push("packages/**");
  }
  corePaths.push("package.json");
  for (const lock of ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"]) {
    if (exists(cwd, lock)) corePaths.push(lock);
  }

  for (const o of others) {
    corePaths.push(...o.manifests);
    lanes.push({ id: o.id, paths: o.sources, testCommand: o.command, mode: "parallel", invalidatesAllLanes: false });
  }

  // Ensure at least one parallel app lane if none of mobile/web/functions matched
  if (lanes.length === 0) {
    lanes.push({
      id: "app",
      paths: ["apps/**", "src/**"],
      testCommand: rootTest,
      mode: "parallel",
      invalidatesAllLanes: false
    });
  }

  // 5. Docs lane: documentation needs no build/test and must not take the global serial lock.
  const docDirs = DOC_DIRS.filter((d) => exists(cwd, d));
  let hasRootDocs = false;
  try {
    hasRootDocs = fs.readdirSync(cwd).some((f) => /\.mdx?$/i.test(f));
  } catch {
    hasRootDocs = false;
  }
  if (docDirs.length > 0 || hasRootDocs) {
    lanes.push({
      id: "docs",
      paths: ["**/*.md", "**/*.mdx", ...docDirs.map((d) => `${d}/**`)],
      // Nothing to verify for prose; `node --version` is a portable no-op (works in sh and cmd.exe).
      testCommand: "node --version",
      mode: "parallel",
      invalidatesAllLanes: false
    });
  }

  // A monorepo without a test of its own is tested by what its packages have.
  const ofLanes = [...new Set(lanes.filter((l) => l.id !== "docs").map((l) => l.testCommand))].filter((c) => c !== NO_TEST_COMMAND).map(andBack);
  lanes.push({
    id: "core",
    paths: corePaths,
    // Also what a file of no lane is tested with.
    testCommand: jsTest && otherTest ? `${jsTest} && ${otherTest}` : rootTest === NO_TEST_COMMAND && ofLanes.length > 0 ? ofLanes.join(" && ") : rootTest,
    mode: "serial",
    invalidatesAllLanes: true
  });

  const testDirs = ["", ...usedDirs, ...parts.map((p) => p.dir)];
  return lanes.map((lane) => {
    for (const dir of testDirs) {
      const measured = withVitestReport(cwd, dir, rootPm, lane.testCommand);
      if (measured.testReport) return { ...lane, ...measured };
    }
    return lane;
  });
}

/**
 * Tests of the project that no lane of its file runs, with the files among these that they are for: such a
 * file lands "tested" by the command of another part.
 */
export function lanesNobodyRuns(config: AgentBrainConfig, files: string[], cwd: string): Array<{ lane: LaneConfig; files: string[] }> {
  let left = classifyChangedFiles(config, files).unmatchedFiles;
  if (left.length === 0) return [];
  const known = new Set(config.lanes.map((l) => l.testCommand));
  const missing: Array<{ lane: LaneConfig; files: string[] }> = [];
  for (const lane of detectProjectLanes(cwd)) {
    if (lane.id === "core" || lane.id === "docs" || known.has(lane.testCommand)) continue;
    const rest = new Set(classifyChangedFiles({ ...config, lanes: [lane] }, left).unmatchedFiles);
    const own = left.filter((f) => !rest.has(f));
    if (own.length > 0) missing.push({ lane, files: own });
    left = [...rest];
  }
  return missing;
}

/** "cd api && x" leaves the shell in "api": the next command of a chain starts where this one did. */
function andBack(command: string, i: number, all: string[]): string {
  const dir = /(?:^|&& )cd (?:"([^"]+)"|(\S+)) &&/.exec(command);
  if (!dir || i === all.length - 1) return command;
  return `${command} && cd ${(dir[1] ?? dir[2]!).split("/").map(() => "..").join("/")}`;
}

/** Absolute path of `bin` on PATH (PATHEXT on Windows), or null. */
export function findOnPath(bin: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32" ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, bin + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

const PM_BINS = new Set(["npm", "pnpm", "yarn", "bun"]);
const DIR_FLAGS = new Set(["--prefix", "--dir", "-C", "--cwd"]);

/**
 * Problems with the lanes' test commands that would only show up at landing time: a package.json
 * script that does not exist, or a binary that is not on PATH (deno for the functions lane).
 */
export function checkLaneCommands(cwd: string, lanes: LaneConfig[], env: NodeJS.ProcessEnv = process.env): string[] {
  const warnings: string[] = [];
  const seenBins = new Map<string, boolean>();
  const onPath = (bin: string) => {
    if (!seenBins.has(bin)) seenBins.set(bin, findOnPath(bin, env) !== null);
    return seenBins.get(bin)!;
  };
  if (lanes.some((l) => l.testCommand === NO_TEST_COMMAND)) {
    warnings.push(say(
      "bu projede bir test komutu bulunamadı; .agent-brain.json içinde lanes[].testCommand yazılana kadar iniş durur (ör. 'pytest', 'make test')",
      "no test command was found in this project; landing stops until lanes[].testCommand is set in .agent-brain.json (e.g. 'pytest', 'make test')"
    ));
    lanes = lanes.filter((l) => l.testCommand !== NO_TEST_COMMAND);
  }
  for (const lane of lanes) {
    for (const segment of lane.testCommand.split(/&&|\|\||;/)) {
      const tokens = segment.trim().split(/\s+/).filter(Boolean);
      const bin = tokens[0];
      if (!bin || bin === "cd" || !/^[\w.@+-]+$/.test(bin)) continue;
      if (!onPath(bin)) {
        warnings.push(say(
          `şerit '${lane.id}': '${bin}' PATH üzerinde bulunamadı (${segment.trim()})`,
          `lane '${lane.id}': '${bin}' was not found on PATH (${segment.trim()})`
        ));
        continue;
      }
      if (PM_BINS.has(bin)) {
        let dir = "";
        let script: string | null = null;
        for (let i = 1; i < tokens.length; i++) {
          const t = tokens[i]!;
          if (DIR_FLAGS.has(t) && tokens[i + 1]) {
            dir = tokens[++i]!;
          } else if (t === "run" && tokens[i + 1]) {
            script = tokens[i + 1]!.replace(/^["']|["']$/g, "");
            break;
          }
        }
        if (script !== null) {
          const pkgDir = path.join(cwd, dir);
          if (!exists(pkgDir, "package.json")) {
            warnings.push(say(
              `şerit '${lane.id}': ${dir || "kök"}/package.json yok ('${script}' betiği çalıştırılamaz)`,
              `lane '${lane.id}': there is no ${dir || "root"}/package.json (the script '${script}' cannot run)`
            ));
          } else if (typeof readScripts(pkgDir)[script] !== "string") {
            warnings.push(say(
              `şerit '${lane.id}': '${script}' betiği ${dir ? dir + "/" : ""}package.json içinde yok`,
              `lane '${lane.id}': there is no script '${script}' in ${dir ? dir + "/" : ""}package.json`
            ));
          }
        }
      } else if (bin === "npx" && tokens.includes("--no-install")) {
        const tool = tokens.find((t, i) => i > 0 && !t.startsWith("-"));
        if (tool && !exists(cwd, path.join("node_modules", ".bin", tool))) {
          warnings.push(say(
            `şerit '${lane.id}': '${tool}' node_modules/.bin içinde yok (önce bağımlılıkları kurun)`,
            `lane '${lane.id}': '${tool}' is not in node_modules/.bin (install the dependencies first)`
          ));
        }
      }
    }
    if (lane.paths.some((p) => p.startsWith("supabase/functions")) && !onPath("deno")) {
      const msg = say(
        `şerit '${lane.id}': 'deno' PATH üzerinde bulunamadı (Supabase fonksiyon tip kontrolü için gerekli)`,
        `lane '${lane.id}': 'deno' was not found on PATH (needed to type-check Supabase functions)`
      );
      if (!warnings.includes(msg)) warnings.push(msg);
    }
  }
  return Array.from(new Set(warnings));
}
