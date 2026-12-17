import fs from "node:fs";
import path from "node:path";
import type { LaneConfig } from "@agent-brain/shared";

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
export function detectTypecheckCommand(cwd: string): string {
  const pm = detectPackageManager(cwd);
  const script = pickScript(readScripts(cwd), TYPECHECK_SCRIPT_NAMES);
  if (script) return scriptCommand(pm, script);
  return "npx --no-install tsc --noEmit";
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

/** Typecheck + test scripts of a package directory (repo-relative `rel`, "" = root). */
function packageTestCommand(root: string, rel: string, rootPm: PackageManager): string | null {
  const dir = rel ? path.join(root, rel) : root;
  if (!exists(dir, "package.json")) return null;
  const scripts = readScripts(dir);
  const pm = rel && hasLockfile(dir) ? detectPackageManager(dir) : rootPm;
  return scriptChain(pm, scripts, [pickScript(scripts, TYPECHECK_SCRIPT_NAMES), hasRealTestScript(scripts) ? "test" : null], rel);
}

const DOC_DIRS = ["docs", "doc", "wiki"];
/** Top-level directories never turned into their own lane by the sub-package scan. */
const NON_LANE_DIRS = new Set(["node_modules", "packages", "shared", "supabase", "prisma", "apps", "src", "app", "pages", "components", "public", ...DOC_DIRS]);

/**
 * Lightweight project scanner that detects common monorepo & single-repo layouts
 * (Expo/mobile, Next/Vite web, Supabase Edge Functions, Supabase/Prisma migrations, shared packages)
 * and builds ready-to-use AgentBrain lanes automatically.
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
  const pm = hasPnpm ? "pnpm" : "npm run";
  const rootScripts = readScripts(cwd);
  const rootTest = packageTestCommand(cwd, "", rootPm);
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
        packageTestCommand(cwd, "mobile", rootPm) ?? (hasPnpm ? "pnpm --filter mobile test" : "npm --prefix mobile test"),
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
        testCommand: rootTest ?? `${pm} test`,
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
      testCommand: packageTestCommand(cwd, "web", rootPm) ?? (hasPnpm ? "pnpm --filter web test" : "npm --prefix web test"),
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
        testCommand: rootTest ?? `${pm} test`,
        mode: "parallel",
        invalidatesAllLanes: false
      });
    }
  }

  // 2b. Other top-level sub-packages with their own package.json and real scripts (e.g. Loop's `mobil/`)
  let topDirs: string[] = [];
  try {
    topDirs = fs
      .readdirSync(cwd, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !NON_LANE_DIRS.has(d.name) && !usedDirs.has(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    topDirs = [];
  }
  for (const dir of topDirs) {
    const cmd = packageTestCommand(cwd, dir, rootPm);
    if (!cmd) continue;
    const id = slugifyProjectId(dir).slice(0, 64);
    if (lanes.some((l) => l.id === id) || ["core", "docs", "functions"].includes(id)) continue;
    lanes.push({ id, paths: [`${dir}/**`], testCommand: cmd, mode: "parallel", invalidatesAllLanes: false });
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

  // Ensure at least one parallel app lane if none of mobile/web/functions matched
  if (lanes.length === 0) {
    lanes.push({
      id: "app",
      paths: ["apps/**", "src/**"],
      testCommand: rootTest ?? `${pm} test`,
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

  lanes.push({
    id: "core",
    paths: corePaths,
    testCommand: pickScript(rootScripts, TYPECHECK_SCRIPT_NAMES)
      ? detectTypecheckCommand(cwd)
      : hasPnpm
        ? "pnpm typecheck"
        : "npm run typecheck",
    mode: "serial",
    invalidatesAllLanes: true
  });

  return lanes;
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
  for (const lane of lanes) {
    for (const segment of lane.testCommand.split(/&&|\|\||;/)) {
      const tokens = segment.trim().split(/\s+/).filter(Boolean);
      const bin = tokens[0];
      if (!bin || !/^[\w.@+-]+$/.test(bin)) continue;
      if (!onPath(bin)) {
        warnings.push(`şerit '${lane.id}': '${bin}' PATH üzerinde bulunamadı (${segment.trim()})`);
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
            warnings.push(`şerit '${lane.id}': ${dir || "kök"}/package.json yok ('${script}' betiği çalıştırılamaz)`);
          } else if (typeof readScripts(pkgDir)[script] !== "string") {
            warnings.push(`şerit '${lane.id}': '${script}' betiği ${dir ? dir + "/" : ""}package.json içinde yok`);
          }
        }
      } else if (bin === "npx" && tokens.includes("--no-install")) {
        const tool = tokens.find((t, i) => i > 0 && !t.startsWith("-"));
        if (tool && !exists(cwd, path.join("node_modules", ".bin", tool))) {
          warnings.push(`şerit '${lane.id}': '${tool}' node_modules/.bin içinde yok (önce bağımlılıkları kurun)`);
        }
      }
    }
    if (lane.paths.some((p) => p.startsWith("supabase/functions")) && !onPath("deno")) {
      const msg = `şerit '${lane.id}': 'deno' PATH üzerinde bulunamadı (Supabase fonksiyon tip kontrolü için gerekli)`;
      if (!warnings.includes(msg)) warnings.push(msg);
    }
  }
  return Array.from(new Set(warnings));
}
