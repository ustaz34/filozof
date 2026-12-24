import fs from "node:fs";
import path from "node:path";
import { type FlowConfig, FlowConfigSchema, say } from "@agent-brain/shared";

/** Flow id: lower-case letters, digits, `.`, `_`, `-` (Turkish letters folded), at most 64 chars. */
export function slugifyFlowId(raw: string): string {
  const folded = raw
    .trim()
    .replace(/İ/g, "i")
    .replace(/I/g, "i")
    .toLowerCase()
    .replace(/ı/g, "i")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");
  const slug = folded.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return (slug || "flow").slice(0, 64);
}

/**
 * Flow detection for `trunkmates init` (`.agent-brain.json` `flows`).
 *
 * 1. Ortak Beyin domain files (`docs/beyin/alanlar/*.json`, an earlier local brain): each
 *    file becomes one flow: `id`, `ad` -> description, `kaliplar` -> paths, `disla` -> exclude,
 *    `skill`. These are hand-curated, so they win over folder guessing.
 * 2. Otherwise feature folders: every sub-directory with at least MIN_FLOW_FILES source files
 *    under a conventional feature parent (`src/features`, `src/modules`, `apps`, `packages`, ...).
 *
 * Nothing here reads file contents beyond the domain JSON files, and nothing is written.
 */

export const ORTAK_BEYIN_DOMAIN_DIR = "docs/beyin/alanlar";
/** Domain registry folders, first existing one wins (newer projects keep it in docs/alanlar). */
export const DOMAIN_DIRS = ["docs/alanlar", ORTAK_BEYIN_DOMAIN_DIR];
export const FEATURE_PARENTS = [
  "src/features",
  "src/modules",
  "src/domains",
  "features",
  "modules",
  "domains",
  "apps",
  "packages",
  "services"
];
export const MIN_FLOW_FILES = 3;
export const MAX_DETECTED_FLOWS = 40;

const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".sql"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "dist-bundle", "build", ".next", ".wrangler", ".turbo", "coverage", ".agent-brain-local"]);

export type FlowSource = "ortak-beyin" | "folders" | "none";

export interface DetectedFlows {
  flows: FlowConfig[];
  source: FlowSource;
  /** Domain files that could not be used, with the reason. */
  warnings: string[];
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : [];
}

/** Reads `docs/beyin/alanlar/*.json`; returns [] when the folder does not exist. */
export function readOrtakBeyinFlows(cwd: string): { flows: FlowConfig[]; warnings: string[] } {
  let domainDir = "";
  let names: string[] = [];
  for (const candidate of DOMAIN_DIRS) {
    try {
      names = fs.readdirSync(path.join(cwd, candidate)).filter((n) => n.endsWith(".json")).sort();
      domainDir = candidate;
      break;
    } catch {
      // try the next location
    }
  }
  if (!domainDir) return { flows: [], warnings: [] };
  const dir = path.join(cwd, domainDir);
  const flows: FlowConfig[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const rel = `${domainDir}/${name}`;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8").replace(/^\uFEFF/, ""));
    } catch (err) {
      warnings.push(say(
        `${rel}: JSON okunamadı (${err instanceof Error ? err.message : String(err)})`,
        `${rel}: the JSON could not be read (${err instanceof Error ? err.message : String(err)})`
      ));
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      warnings.push(say(`${rel}: nesne değil`, `${rel}: not an object`));
      continue;
    }
    const o = raw as Record<string, unknown>;
    const id = slugifyFlowId(typeof o.id === "string" && o.id.trim() ? o.id : name.replace(/\.json$/, ""));
    const paths = stringList(o.kaliplar);
    if (paths.length === 0) {
      warnings.push(say(`${rel}: kaliplar boş`, `${rel}: kaliplar is empty`));
      continue;
    }
    if (seen.has(id)) {
      warnings.push(say(`${rel}: '${id}' kimliği tekrar ediyor`, `${rel}: the id '${id}' is used twice`));
      continue;
    }
    const exclude = stringList(o.disla);
    const candidate = {
      id,
      ...(typeof o.ad === "string" && o.ad.trim() ? { description: o.ad.trim() } : {}),
      paths,
      ...(exclude.length > 0 ? { exclude } : {}),
      ...(typeof o.skill === "string" && o.skill.trim() ? { skill: o.skill.trim() } : {}),
      ...(typeof o.ozet === "string" && o.ozet.trim() ? { summary: o.ozet.trim().slice(0, 1200) } : {}),
      ...(stringList(o.anahtar_sozcukler).length > 0
        ? { keywords: stringList(o.anahtar_sozcukler).filter((k) => k.length <= 120).slice(0, 80) }
        : {})
    };
    const parsed = FlowConfigSchema.safeParse(candidate);
    if (!parsed.success) {
      warnings.push(`${rel}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
      continue;
    }
    seen.add(id);
    flows.push(parsed.data);
  }
  return { flows, warnings };
}

/** Counts source files under `dir`, stopping once `limit` is reached. */
function countSourceFiles(dir: string, limit: number): number {
  let count = 0;
  const stack = [dir];
  while (stack.length > 0 && count < limit) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(path.join(current, e.name));
      } else if (e.isFile() && SOURCE_EXTS.has(path.extname(e.name))) {
        count++;
        if (count >= limit) break;
      }
    }
  }
  return count;
}

/** One flow per feature folder (sub-directory of a FEATURE_PARENTS entry with enough source files). */
export function detectFolderFlows(cwd: string): FlowConfig[] {
  const flows: FlowConfig[] = [];
  const ids = new Set<string>();
  for (const parent of FEATURE_PARENTS) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(cwd, parent), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries.filter((d) => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
      if (countSourceFiles(path.join(cwd, parent, e.name), MIN_FLOW_FILES) < MIN_FLOW_FILES) continue;
      let id = slugifyFlowId(e.name);
      if (ids.has(id)) id = slugifyFlowId(`${parent.split("/").pop()}-${e.name}`);
      if (ids.has(id)) continue;
      ids.add(id);
      flows.push({ id, description: `${parent}/${e.name}`, paths: [`${parent}/${e.name}/**`] });
      if (flows.length >= MAX_DETECTED_FLOWS) return flows;
    }
  }
  return flows;
}

export function detectProjectFlows(cwd: string = process.cwd()): DetectedFlows {
  const beyin = readOrtakBeyinFlows(cwd);
  if (beyin.flows.length > 0) return { flows: beyin.flows, source: "ortak-beyin", warnings: beyin.warnings };
  const folders = detectFolderFlows(cwd);
  return { flows: folders, source: folders.length > 0 ? "folders" : "none", warnings: beyin.warnings };
}
