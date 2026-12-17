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

/**
 * Lightweight project scanner that detects common monorepo & single-repo layouts
 * (Expo/mobile, Next/Vite web, Supabase Edge Functions, Supabase/Prisma migrations, shared packages)
 * and builds ready-to-use AgentBrain lanes automatically.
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

  const hasPnpm = exists(cwd, "pnpm-lock.yaml") || exists(cwd, "pnpm-workspace.yaml");
  const pm = hasPnpm ? "pnpm" : "npm run";

  // 1. Mobile / Expo lane
  if (exists(cwd, "apps/mobile")) {
    lanes.push({
      id: "mobile",
      paths: ["apps/mobile/**"],
      testCommand: hasPnpm
        ? "pnpm --filter mobile typecheck && pnpm --filter mobile test"
        : "npm --prefix apps/mobile test",
      mode: "parallel",
      invalidatesAllLanes: false
    });
  } else if (exists(cwd, "mobile")) {
    lanes.push({
      id: "mobile",
      paths: ["mobile/**"],
      testCommand: hasPnpm ? "pnpm --filter mobile test" : "npm --prefix mobile test",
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
        testCommand: `${pm} test`,
        mode: "parallel",
        invalidatesAllLanes: false
      });
    }
  }

  // 2. Web / Next.js / Vite lane
  if (exists(cwd, "apps/web")) {
    lanes.push({
      id: "web",
      paths: ["apps/web/**"],
      testCommand: hasPnpm
        ? "pnpm --filter web typecheck && pnpm --filter web test"
        : "npm --prefix apps/web test",
      mode: "parallel",
      invalidatesAllLanes: false
    });
  } else if (exists(cwd, "web")) {
    lanes.push({
      id: "web",
      paths: ["web/**"],
      testCommand: hasPnpm ? "pnpm --filter web test" : "npm --prefix web test",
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
      lanes.push({
        id: "web",
        paths: ["src/**", "app/**", "pages/**", "components/**"],
        testCommand: `${pm} test`,
        mode: "parallel",
        invalidatesAllLanes: false
      });
    }
  }

  // 3. Supabase Edge Functions (parallel-per-subdir)
  if (exists(cwd, "supabase/functions")) {
    lanes.push({
      id: "functions",
      paths: ["supabase/functions/**"],
      testCommand: "deno check supabase/functions/**/*.ts",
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
  if (exists(cwd, "pnpm-lock.yaml")) corePaths.push("pnpm-lock.yaml");
  if (exists(cwd, "package-lock.json")) corePaths.push("package-lock.json");

  // Ensure at least one parallel app lane if none of mobile/web/functions matched
  if (lanes.length === 0) {
    lanes.push({
      id: "app",
      paths: ["apps/**", "src/**"],
      testCommand: `${pm} test`,
      mode: "parallel",
      invalidatesAllLanes: false
    });
  }

  lanes.push({
    id: "core",
    paths: corePaths,
    testCommand: hasPnpm ? "pnpm typecheck" : "npm run typecheck",
    mode: "serial",
    invalidatesAllLanes: true
  });

  return lanes;
}
