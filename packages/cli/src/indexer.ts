import { HASH_COMMENT_EXTS, OTHER_SOURCE_EXTS, extractDeclaredNames, hasUnknownImports, skippedByExtension } from "./languages.js";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { glossarySummaryAddition, loadGlossary } from "./glossary.js";
import { StringDecoder } from "node:string_decoder";
import ts from "typescript";
import {
  type AgentBrainConfig,
  type CodeEdgeType,
  type CodeNodeType,
  flowMatchesFile,
  normalizeRepoPath,
  plural,
  say
} from "@agent-brain/shared";
import { noWindow } from "./git.js";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "dist-bundle",
  "build",
  ".next",
  ".wrangler",
  ".turbo",
  "coverage",
  ".agent-brain-local"
]);

const INDEXABLE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".sql", ".json", ...OTHER_SOURCE_EXTS]);
/** Extensions parsed as JS/TS modules; everything else is text without import specifiers. */
const MODULE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
/** Exported names kept per file; the first 6 also go into the embedded summary. */
const MAX_EXPORTS = 400;
/** Files the old limit of 25 cut are sent once more: their hash changes, the others' does not. */
const exportsMark = (content: string) => ((content.match(/^export\s/gm)?.length ?? 0) > 25 ? "exports>25" : "");
/**
 * JSON files are indexed as data (registries, configs, catalogues: a cron registry, a feature-flag
 * list), not parsed as modules. Lockfiles carry nothing to search for. A large JSON file is indexed
 * from its head, like any large file (hand-written registries can be hundreds of KB).
 */
const JSON_LOCKFILE_RE = /(^|\/)(package-lock|npm-shrinkwrap|composer|deno)\.json$|-lock\.json$/i;

/**
 * Bumped whenever extraction/resolution logic changes. It is part of every content_hash, so after
 * an upgrade each file is re-sent (and re-embedded) exactly once, then stays stable again.
 * It is also sent with every /graph/sync: the worker then refuses syncs from older CLIs, which
 * would otherwise rewrite summaries in their old format (v5: file description, glossary and flow
 * keywords in summaries).
 */
export const INDEXER_VERSION = "5";

/** Files larger than this are still indexed (node + hash), but only this head is analysed. */
export const ANALYZE_HEAD_BYTES = 4 * 1024 * 1024;
/** Files above this size are reported as "large" in the scan summary. */
export const LARGE_FILE_BYTES = 512 * 1024;

export interface ScannedNode {
  node_id: string;
  node_type: CodeNodeType;
  path_or_name: string;
  content_hash?: string | null;
  summary?: string | null;
  exports?: string[];
}

export interface ScannedEdge {
  from_node: string;
  to_node: string;
  edge_type: CodeEdgeType;
  metadata_json?: string | null;
}

export interface CodeGraphScanResult {
  nodes: ScannedNode[];
  edges: ScannedEdge[];
  deleted_paths: string[];
  /** Text file types in the repo that the map leaves out, with their file counts. */
  skipped_types: Array<[string, number]>;
  /** Every indexable path of this checkout. */
  known_paths: string[];
  scanned_files: number;
  changed_files: number;
  /** Files bigger than LARGE_FILE_BYTES that were indexed (they used to be skipped silently). */
  large_files: string[];
  /** Files bigger than ANALYZE_HEAD_BYTES: node + hash kept, only the head was analysed. */
  truncated_files: string[];
  file_source: "git" | "walk";
  /** Resolution statistics over every analysed or re-resolved file. */
  import_stats: ImportStats;
  next_cache: IndexCache;
}

function walkIndexableFiles(rootDir: string, currentDir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkIndexableFiles(rootDir, path.join(currentDir, entry.name), out);
    } else if (entry.isFile()) {
      const rel = normalizeRepoPath(path.relative(rootDir, path.join(currentDir, entry.name)));
      out.push(rel);
    }
  }
}

/**
 * Paths that must never be indexed even when git reports them (untracked and not ignored):
 * the local cache dir and Claude Code / trunkmates worktree copies living inside the repo.
 */
export function isExcludedRepoPath(rel: string): boolean {
  const segments = rel.split("/");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === ".agent-brain-local" || seg === ".git") return true;
    if (seg === "worktrees" && i > 0 && segments[i - 1] === ".claude") return true;
    if (seg.endsWith("-worktrees") && i < segments.length - 1) return true;
  }
  return false;
}

export interface RepoFileList {
  /** Repo-relative POSIX paths of existing regular files (every extension). */
  files: string[];
  source: "git" | "walk";
}

/**
 * Lists the files to index. Inside a git work tree this is exactly what git would consider part of
 * the project: tracked files plus untracked files that are not ignored
 * (`git ls-files --cached --others --exclude-standard -z`, see
 * https://git-scm.com/docs/git-ls-files). `.gitignore`, `.git/info/exclude` and
 * core.excludesFile are honoured, so build outputs (dist-*), and ignored worktree copies drop out.
 * -z avoids core.quotepath quoting of non-ASCII (Turkish) file names. Nested repositories and
 * worktrees are reported by git as a single "dir/" entry and skipped. Tracked files that were
 * deleted from the working tree are still listed by --cached, so existence is checked.
 * Outside a git repository (or without git) it falls back to the directory walker.
 */
export function listRepoFiles(cwd: string): RepoFileList {
  let raw: string | null = null;
  try {
    raw = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      ...noWindow,
      cwd,
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"]
    });
  } catch {
    raw = null;
  }

  if (raw === null) {
    const walked: string[] = [];
    walkIndexableFiles(cwd, cwd, walked);
    return { files: walked.filter((f) => !isExcludedRepoPath(f)).sort(), source: "walk" };
  }

  const seen = new Set<string>();
  const files: string[] = [];
  for (const entry of raw.split("\0")) {
    if (!entry || entry.endsWith("/")) continue;
    const rel = normalizeRepoPath(entry);
    if (seen.has(rel) || isExcludedRepoPath(rel)) continue;
    seen.add(rel);
    try {
      if (!fs.statSync(path.join(cwd, rel)).isFile()) continue; // deleted file or submodule dir
    } catch {
      continue;
    }
    files.push(rel);
  }
  files.sort();
  return { files, source: "git" };
}

export function isIndexable(rel: string): boolean {
  const ext = path.posix.extname(rel).toLowerCase();
  if (ext === ".json" && JSON_LOCKFILE_RE.test(rel)) return false;
  return INDEXABLE_EXTS.has(ext);
}

function sha256Short(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * Normalises text the way git's autocrlf would store it: a leading UTF-8 BOM is dropped and CRLF
 * becomes LF, so a Windows checkout (core.autocrlf=true) and a Linux checkout of the same commit
 * produce the same hash.
 */
export function normalizeSourceText(text: string): string {
  const noBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return noBom.replace(/\r\n/g, "\n");
}

/**
 * Streams a file once: hashes the whole normalised text (BOM stripped, CRLF -> LF, chunk-boundary
 * safe) and keeps at most `headBytes` of it for analysis. Memory stays bounded for huge files.
 */
export function readSourceForIndex(
  absPath: string,
  headBytes: number = ANALYZE_HEAD_BYTES
): { contentHash: string; head: string; size: number; truncated: boolean } {
  const fd = fs.openSync(absPath, "r");
  try {
    const hash = crypto.createHash("sha256");
    const decoder = new StringDecoder("utf8");
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let size = 0;
    let first = true;
    let carryCR = false;
    let head = "";
    let headLen = 0;
    let truncated = false;
    const feed = (chunkText: string) => {
      let text = chunkText;
      if (first && text.length > 0) {
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        first = false;
      }
      if (carryCR) {
        text = "\r" + text;
        carryCR = false;
      }
      if (text.endsWith("\r")) {
        carryCR = true;
        text = text.slice(0, -1);
      }
      text = text.replace(/\r\n/g, "\n");
      if (text.length === 0) return;
      hash.update(text, "utf8");
      if (!truncated) {
        const bytes = Buffer.byteLength(text, "utf8");
        if (headLen + bytes <= headBytes) {
          head += text;
          headLen += bytes;
        } else {
          // cut the head at the last complete line that fits
          const remaining = Buffer.from(text, "utf8").subarray(0, headBytes - headLen).toString("utf8");
          const lastNl = remaining.lastIndexOf("\n");
          head += lastNl >= 0 ? remaining.slice(0, lastNl + 1) : remaining;
          headLen = headBytes;
          truncated = true;
        }
      }
    };
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      size += n;
      feed(decoder.write(buf.subarray(0, n)));
    }
    feed(decoder.end());
    if (carryCR) {
      hash.update("\r", "utf8");
      if (!truncated && headLen < headBytes) head += "\r";
    }
    return { contentHash: hash.digest("hex").slice(0, 16), head, size, truncated };
  } finally {
    fs.closeSync(fd);
  }
}

/** The same for a text that is not on the disk. */
function sourceForIndex(text: string): ReturnType<typeof readSourceForIndex> {
  const all = normalizeSourceText(text);
  const bytes = Buffer.from(all, "utf8");
  const truncated = bytes.length > ANALYZE_HEAD_BYTES;
  const cut = truncated ? bytes.subarray(0, ANALYZE_HEAD_BYTES).toString("utf8") : all;
  return { contentHash: sha256Short(all), head: truncated ? cut.slice(0, cut.lastIndexOf("\n") + 1) : cut, size: bytes.length, truncated };
}

function finalNodeHash(contentHash: string, importTargets: string[], addition = ""): string {
  // Tables/endpoints/exports derive from the content (+ indexer version). Import edges also depend
  // on which files exist and on tsconfig: the resolved targets are hashed too, so a dependent whose
  // resolution changed (e.g. a missing import target appeared) is re-sent and the worker replaces
  // its outgoing edges. (Flow membership is not hashed: the worker re-evaluates configured flows
  // from the stored .agent-brain.json when answering impact queries.)
  return sha256Short(
    `agent-brain-indexer/v${INDEXER_VERSION}\0${contentHash}\0${importTargets.join("\n")}` +
      (addition ? `\0${addition}` : "")
  );
}

// ---------------------------------------------------------------------------------------------
// Module facts (imports / exports) from the TypeScript parser.
//
// Why the TypeScript parser and not a regex or es-module-lexer: on a large repo (12.5k JS/TS
// files) es-module-lexer 1.7 threw parse errors on 1,838 files (TSX/JSX), the old regex ran
// `[\s\S]*?` past side-effect imports to the next `from`. ts.createSourceFile is error tolerant
// (8 files with diagnostics, all still yielded their imports) and understands TS, JSX, comments,
// strings and template literals exactly. Only changed files are parsed (~0.7 ms/file).
// ---------------------------------------------------------------------------------------------

export interface ModuleFacts {
  /** Module specifiers in source order, de-duplicated (static, side-effect, re-export, dynamic, require). */
  specifiers: string[];
  /** Exported names: declarations, `export { a, b }`, `export * as ns`, `* from <spec>`, `default`. */
  exports: string[];
  /** String / template literals that read as SQL (for table references, #6). `${...}` -> `$1`. */
  sqlStrings: string[];
}

function scriptKindFor(relPath: string): ts.ScriptKind {
  const ext = path.posix.extname(relPath).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return ts.ScriptKind.TS;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

function literalText(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);
}

function bindingNames(name: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) bindingNames(el.name, out);
  }
}

export function parseSourceFile(relPath: string, text: string): ts.SourceFile {
  return ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, false, scriptKindFor(relPath));
}

export function extractModuleFacts(relPath: string, text: string, sf?: ts.SourceFile): ModuleFacts {
  const source = sf ?? parseSourceFile(relPath, text);
  const specifiers: string[] = [];
  const seenSpecs = new Set<string>();
  const exports: string[] = [];
  const seenExports = new Set<string>();
  const addSpec = (spec: string | null) => {
    if (spec === null || spec.length === 0 || seenSpecs.has(spec)) return;
    seenSpecs.add(spec);
    specifiers.push(spec);
  };
  const addExport = (name: string) => {
    if (!name || seenExports.has(name)) return;
    seenExports.add(name);
    exports.push(name);
  };
  const sqlStrings: string[] = [];
  const addSql = (text: string) => {
    if (text.length >= 10 && looksLikeSqlString(text)) sqlStrings.push(text);
  };

  // Top-level export declarations
  for (const st of source.statements) {
    if (ts.isExportDeclaration(st)) {
      const spec = literalText(st.moduleSpecifier);
      if (!st.exportClause) {
        if (spec) addExport(`* from ${spec}`);
      } else if (ts.isNamespaceExport(st.exportClause)) {
        addExport(st.exportClause.name.text);
      } else {
        for (const el of st.exportClause.elements) addExport(el.name.text);
      }
      continue;
    }
    if (ts.isExportAssignment(st)) {
      addExport(st.isExportEquals ? "export=" : "default");
      continue;
    }
    if (!hasModifier(st, ts.SyntaxKind.ExportKeyword)) continue;
    const isDefault = hasModifier(st, ts.SyntaxKind.DefaultKeyword);
    if (ts.isVariableStatement(st)) {
      const names: string[] = [];
      for (const d of st.declarationList.declarations) bindingNames(d.name, names);
      names.forEach(addExport);
    } else if (
      ts.isFunctionDeclaration(st) ||
      ts.isClassDeclaration(st) ||
      ts.isInterfaceDeclaration(st) ||
      ts.isTypeAliasDeclaration(st) ||
      ts.isEnumDeclaration(st) ||
      ts.isModuleDeclaration(st)
    ) {
      const name = st.name && (ts.isIdentifier(st.name) || ts.isStringLiteral(st.name)) ? st.name.text : null;
      if (name) addExport(name);
      else if (isDefault) addExport("default");
    }
  }

  // Every module reference anywhere in the file (dynamic import()/require can be nested)
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      addSpec(literalText(node.moduleSpecifier));
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      addSpec(literalText(node.moduleReference.expression));
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        addSpec(literalText(node.arguments[0])); // import("./x"), import(`./x`), React.lazy(() => import(...))
      } else if (ts.isIdentifier(callee) && callee.text === "require" && node.arguments.length >= 1) {
        addSpec(literalText(node.arguments[0]));
      }
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ts.isLiteralTypeNode(arg)) addSpec(literalText(arg.literal));
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      addSql(node.text);
    } else if (ts.isTemplateExpression(node)) {
      // Interpolations become `$1`, which never matches a table-name position.
      addSql(node.head.text + node.templateSpans.map((sp) => ` $1 ${sp.literal.text}`).join(""));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  return { specifiers, exports, sqlStrings };
}

// ---------------------------------------------------------------------------------------------
// Module resolution: relative paths, tsconfig/jsconfig `paths` + `baseUrl` (with `extends`),
// `moduleSuffixes`, TS ESM `.js` -> `.ts` mapping, index files, Deno explicit `.ts` extensions.
// URL-like specifiers (npm:, jsr:, node:, https:, ...) and bare packages are external.
// ---------------------------------------------------------------------------------------------

export type SpecifierCategory = "relative" | "alias" | "baseUrl" | "bare" | "url";

export interface ResolveOutcome {
  category: SpecifierCategory;
  /** Indexed source file the specifier resolves to. */
  target: string | null;
  /** Resolved to an existing non-source file (css, json, md?raw, svg ...). */
  asset: boolean;
}

interface PathMapping {
  pattern: string;
  prefix: string;
  suffix: string;
  hasStar: boolean;
  /** Repo-relative target patterns (may contain one `*`). */
  targets: string[];
}

interface TsResolutionConfig {
  configPath: string;
  baseUrl: string | null;
  mappings: PathMapping[];
  moduleSuffixes: string[];
}

interface RawCompilerBits {
  baseUrl?: { value: string; dir: string };
  paths?: { value: Record<string, unknown>; dir: string };
  moduleSuffixes?: string[];
}

const TS_EXTENSIONS = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const JS_TO_TS: Record<string, string[]> = {
  ".js": [".ts", ".tsx", ".d.ts"],
  ".jsx": [".tsx"],
  ".mjs": [".mts", ".d.mts"],
  ".cjs": [".cts", ".d.cts"]
};

function readJsonc(absPath: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = fs.readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
  const parsed = ts.parseConfigFileTextToJson(absPath, text);
  if (parsed.error || typeof parsed.config !== "object" || parsed.config === null) return null;
  return parsed.config as Record<string, unknown>;
}

function resolveExtendsPath(spec: string, fromDir: string): string | null {
  const isFile = (p: string) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (spec.startsWith(".") || path.isAbsolute(spec)) {
    const abs = path.resolve(fromDir, spec);
    for (const c of [abs, `${abs}.json`]) if (isFile(c)) return c;
    return null;
  }
  // package specifier, e.g. "expo/tsconfig.base" or "@tsconfig/node20/tsconfig.json"
  let dir = fromDir;
  for (;;) {
    const base = path.join(dir, "node_modules", spec);
    for (const c of [base, `${base}.json`, path.join(base, "tsconfig.json")]) if (isFile(c)) return c;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function loadCompilerBits(absConfig: string, seen: Set<string>): RawCompilerBits {
  if (seen.has(absConfig) || seen.size > 16) return {};
  seen.add(absConfig);
  const json = readJsonc(absConfig);
  if (!json) return {};
  const dir = path.dirname(absConfig);
  const result: RawCompilerBits = {};
  const ext = json.extends;
  const extList = typeof ext === "string" ? [ext] : Array.isArray(ext) ? ext : [];
  for (const e of extList) {
    if (typeof e !== "string") continue;
    const basePath = resolveExtendsPath(e, dir);
    if (!basePath) continue; // e.g. a package base that is not installed: ignore, keep own options
    Object.assign(result, loadCompilerBits(basePath, seen));
  }
  const co = json.compilerOptions;
  if (co && typeof co === "object") {
    const opts = co as Record<string, unknown>;
    if (typeof opts.baseUrl === "string") result.baseUrl = { value: opts.baseUrl, dir };
    if (opts.paths && typeof opts.paths === "object") {
      result.paths = { value: opts.paths as Record<string, unknown>, dir };
    }
    if (Array.isArray(opts.moduleSuffixes)) {
      result.moduleSuffixes = opts.moduleSuffixes.filter((x): x is string => typeof x === "string");
    }
  }
  return result;
}

export class ModuleResolver {
  private readonly configByDir = new Map<string, TsResolutionConfig | null>();

  constructor(
    private readonly cwd: string,
    private readonly allFiles: Set<string>,
    private readonly indexedFiles: Set<string>
  ) {}

  private toRepoRel(abs: string): string | null {
    const rel = path.relative(this.cwd, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return normalizeRepoPath(rel);
  }

  private loadConfig(absConfig: string): TsResolutionConfig {
    const bits = loadCompilerBits(absConfig, new Set());
    const baseUrlAbs = bits.baseUrl ? path.resolve(bits.baseUrl.dir, bits.baseUrl.value) : null;
    // TS: `paths` are relative to baseUrl when set, else to the config file that declared them.
    const pathsBase = baseUrlAbs ?? bits.paths?.dir ?? path.dirname(absConfig);
    const mappings: PathMapping[] = [];
    for (const [pattern, rawTargets] of Object.entries(bits.paths?.value ?? {})) {
      if (!Array.isArray(rawTargets)) continue;
      const starIdx = pattern.indexOf("*");
      const targets: string[] = [];
      for (const t of rawTargets) {
        if (typeof t !== "string") continue;
        const rel = this.toRepoRel(path.resolve(pathsBase, t));
        if (rel !== null) targets.push(rel);
      }
      mappings.push({
        pattern,
        hasStar: starIdx >= 0,
        prefix: starIdx >= 0 ? pattern.slice(0, starIdx) : pattern,
        suffix: starIdx >= 0 ? pattern.slice(starIdx + 1) : "",
        targets
      });
    }
    return {
      configPath: absConfig,
      baseUrl: baseUrlAbs ? this.toRepoRel(baseUrlAbs) : null,
      mappings,
      moduleSuffixes: bits.moduleSuffixes && bits.moduleSuffixes.length > 0 ? bits.moduleSuffixes : [""]
    };
  }

  /** Nearest tsconfig.json / jsconfig.json walking up from the file's directory (repo-bounded). */
  configFor(relFile: string): TsResolutionConfig | null {
    let dir = path.posix.dirname(relFile);
    const visited: string[] = [];
    let found: TsResolutionConfig | null = null;
    for (;;) {
      const cached = this.configByDir.get(dir);
      if (cached !== undefined) {
        found = cached;
        break;
      }
      visited.push(dir);
      const absDir = dir === "." ? this.cwd : path.join(this.cwd, dir);
      const candidate = ["tsconfig.json", "jsconfig.json"]
        .map((n) => path.join(absDir, n))
        .find((p) => fs.existsSync(p));
      if (candidate) {
        found = this.loadConfig(candidate);
        break;
      }
      if (dir === "." || dir === "") break;
      dir = path.posix.dirname(dir);
    }
    for (const d of visited) this.configByDir.set(d, found);
    return found;
  }

  private tryBase(base: string, suffixes: string[]): { target: string | null; asset: boolean } | null {
    const norm = path.posix.normalize(base);
    if (norm.startsWith("../") || norm === "..") return null;
    if (this.allFiles.has(norm)) {
      return this.indexedFiles.has(norm) ? { target: norm, asset: false } : { target: null, asset: true };
    }
    const extMatch = /\.(?:js|jsx|mjs|cjs)$/.exec(norm);
    if (extMatch) {
      const stem = norm.slice(0, -extMatch[0].length);
      for (const ext of JS_TO_TS[extMatch[0]] ?? []) {
        if (this.indexedFiles.has(stem + ext)) return { target: stem + ext, asset: false };
      }
    }
    const stripped = norm.replace(/\/$/, "");
    for (const prefix of [stripped, `${stripped}/index`]) {
      for (const suffix of suffixes) {
        for (const ext of TS_EXTENSIONS) {
          const c = `${prefix}${suffix}${ext}`;
          if (this.indexedFiles.has(c)) return { target: c, asset: false };
        }
      }
    }
    return null;
  }

  resolve(fromRel: string, rawSpec: string): ResolveOutcome {
    const spec = rawSpec.trim();
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec)) {
      return { category: "url", target: null, asset: false }; // npm:, jsr:, node:, https:, file:, data:
    }
    // Vite query suffixes (?raw, ?url, ?worker) do not change the file
    const clean = spec.replace(/\?.*$/, "");
    const cfg = this.configFor(fromRel);
    const suffixes = cfg?.moduleSuffixes ?? [""];

    if (clean.startsWith("./") || clean.startsWith("../") || clean === "." || clean === "..") {
      const hit = this.tryBase(path.posix.join(path.posix.dirname(fromRel), clean), suffixes);
      return { category: "relative", target: hit?.target ?? null, asset: hit?.asset ?? false };
    }
    if (clean.startsWith("/")) {
      // Vite/Deno root-relative path
      const hit = this.tryBase(clean.slice(1), suffixes);
      return { category: "relative", target: hit?.target ?? null, asset: hit?.asset ?? false };
    }

    if (cfg) {
      // exact pattern first, then the matching `*` pattern with the longest prefix (TS rule)
      let best: PathMapping | null = null;
      for (const m of cfg.mappings) {
        if (!m.hasStar) {
          if (m.pattern === clean) {
            best = m;
            break;
          }
          continue;
        }
        if (
          clean.length >= m.prefix.length + m.suffix.length &&
          clean.startsWith(m.prefix) &&
          clean.endsWith(m.suffix) &&
          (!best || (best.hasStar && m.prefix.length > best.prefix.length))
        ) {
          best = m;
        }
      }
      if (best) {
        const star = best.hasStar
          ? clean.slice(best.prefix.length, clean.length - best.suffix.length)
          : "";
        for (const t of best.targets) {
          const hit = this.tryBase(best.hasStar ? t.replace("*", star) : t, suffixes);
          if (hit) return { category: "alias", target: hit.target, asset: hit.asset };
        }
        return { category: "alias", target: null, asset: false };
      }
      if (cfg.baseUrl !== null) {
        const hit = this.tryBase(path.posix.join(cfg.baseUrl, clean), suffixes);
        if (hit) return { category: "baseUrl", target: hit.target, asset: hit.asset };
      }
    }
    return { category: "bare", target: null, asset: false };
  }
}

export interface ImportStats {
  /** All specifiers seen in analysed files. */
  total: number;
  relative: number;
  alias: number;
  alias_resolved: number;
  base_url_resolved: number;
  resolved_to_source: number;
  resolved_to_asset: number;
  /** Relative or alias specifiers that point at no existing file. */
  unresolved_local: number;
  external: number;
  unresolved_samples: string[];
}

function emptyImportStats(): ImportStats {
  return {
    total: 0,
    relative: 0,
    alias: 0,
    alias_resolved: 0,
    base_url_resolved: 0,
    resolved_to_source: 0,
    resolved_to_asset: 0,
    unresolved_local: 0,
    external: 0,
    unresolved_samples: []
  };
}

function resolveSpecifiers(
  resolver: ModuleResolver,
  relPath: string,
  specs: string[],
  stats: ImportStats | null
): string[] {
  const targets = new Set<string>();
  for (const spec of specs) {
    const r = resolver.resolve(relPath, spec);
    if (r.target && r.target !== relPath) targets.add(r.target);
    if (!stats) continue;
    stats.total++;
    if (r.category === "relative") stats.relative++;
    if (r.category === "alias") stats.alias++;
    if (r.category === "alias" && (r.target || r.asset)) stats.alias_resolved++;
    if (r.category === "baseUrl") stats.base_url_resolved++;
    if (r.target) stats.resolved_to_source++;
    else if (r.asset) stats.resolved_to_asset++;
    else if (r.category === "relative" || r.category === "alias") {
      stats.unresolved_local++;
      if (stats.unresolved_samples.length < 20) stats.unresolved_samples.push(`${relPath} -> ${spec}`);
    } else stats.external++;
  }
  return Array.from(targets).sort();
}

// ---------------------------------------------------------------------------------------------
// SQL table / function references (#6). Postgres folds unquoted identifiers to lower case and
// resolves unqualified names through search_path (public by default), so `public.x`, `"public"."x"`
// and `x` are the same table: the `public` schema is stripped, other schemas (auth., storage.,
// private., ...) stay qualified because `auth.users` is not `public.users`.
// https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-IDENTIFIERS
// https://www.postgresql.org/docs/current/ddl-schemas.html#DDL-SCHEMAS-PATH
// Comments and '...' string literals are removed before matching (they produced tables such as
// `only`, `if`, `the`, `to`, `bu`), and every statement pattern needs the grammar that follows the
// table name (UPDATE x SET, INSERT INTO x (/VALUES/SELECT, ...), so prose never matches.
// ---------------------------------------------------------------------------------------------

/** Removes `--` / `/* *\/` comments and the contents of '...' / E'...' literals. Dollar-quoted
 *  bodies ($$ ... $$, $fn$ ... $fn$) stay: they hold PL/pgSQL code with real table references. */
export function stripSqlCommentsAndStrings(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      const eol = sql.indexOf("\n", i);
      i = eol === -1 ? n : eol;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      out += " ";
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < n) {
        if (sql[i] === "\\" && i + 1 < n) {
          i += 2; // E'..\'..' escapes; harmless for standard strings (backslash is then literal)
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      i++;
      out += "''";
      continue;
    }
    if (ch === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end === -1 ? n : end + 1;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const SQL_IDENT = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const SQL_QNAME = String.raw`(${SQL_IDENT}(?:\s*\.\s*${SQL_IDENT})?)`;

// Words that can never be an unquoted table name in these positions (reserved / clause words).
const SQL_NAME_STOPWORDS = new Set([
  "only", "if", "not", "exists", "select", "set", "values", "where", "table", "from", "into",
  "on", "or", "and", "of", "for", "as", "to", "the", "a", "an", "with", "each", "row", "default",
  "cascade", "restrict", "returning", "using", "do", "nothing", "update", "delete", "insert", "lateral"
]);

const SQL_TABLE_PATTERNS: RegExp[] = [
  // CREATE [GLOBAL|LOCAL] [TEMP|TEMPORARY|UNLOGGED] TABLE [IF NOT EXISTS] name
  new RegExp(
    String.raw`\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${SQL_QNAME}`,
    "gi"
  ),
  // ALTER TABLE [IF EXISTS] [ONLY] name ; DROP TABLE [IF EXISTS] name ; TRUNCATE [TABLE] [ONLY] name
  new RegExp(String.raw`\bALTER\s+TABLE\s+()(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${SQL_QNAME}`, "gi"),
  new RegExp(String.raw`\bDROP\s+TABLE\s+()(?:IF\s+EXISTS\s+)?${SQL_QNAME}`, "gi"),
  new RegExp(String.raw`\bTRUNCATE\s+()(?:TABLE\s+)?(?:ONLY\s+)?${SQL_QNAME}`, "gi"),
  // INSERT INTO name [AS alias] ( | VALUES | SELECT | DEFAULT VALUES | OVERRIDING | WITH
  new RegExp(
    String.raw`\bINSERT\s+INTO\s+()${SQL_QNAME}(?=\s*(?:AS\s+${SQL_IDENT}\s*)?(?:\(|VALUES\b|SELECT\b|DEFAULT\b|OVERRIDING\b|WITH\b))`,
    "gi"
  ),
  // UPDATE [ONLY] name [*] [[AS] alias] SET
  new RegExp(
    String.raw`\bUPDATE\s+()(?:ONLY\s+)?${SQL_QNAME}(?=\s*\*?\s+(?:(?:AS\s+)?${SQL_IDENT}\s+)?SET\b)`,
    "gi"
  ),
  // DELETE FROM [ONLY] name [[AS] alias] (WHERE | USING | RETURNING | ; | ) | end)
  new RegExp(
    String.raw`\bDELETE\s+FROM\s+()(?:ONLY\s+)?${SQL_QNAME}(?=\s*\*?\s*(?:(?:AS\s+)?${SQL_IDENT}\s*)?(?:WHERE\b|USING\b|RETURNING\b|;|\)|$))`,
    "gi"
  ),
  // CREATE POLICY name ON name ; CREATE [UNIQUE] INDEX ... ON [ONLY] name ; CREATE TRIGGER ... ON name
  new RegExp(String.raw`\bCREATE\s+POLICY\s+${SQL_IDENT}\s+ON\s+()${SQL_QNAME}`, "gi"),
  new RegExp(
    String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:${SQL_IDENT}\s+)?ON\s+()(?:ONLY\s+)?${SQL_QNAME}`,
    "gi"
  ),
  new RegExp(
    String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+${SQL_IDENT}\s+(?:BEFORE|AFTER|INSTEAD\s+OF)\s+[A-Za-z_,\s]{1,120}?\bON\s+()${SQL_QNAME}`,
    "gi"
  )
];

const SQL_FUNCTION_PATTERN = new RegExp(
  String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+${SQL_QNAME}\s*\(`,
  "gi"
);

function sqlIdentPart(raw: string): { name: string; quoted: boolean } {
  const t = raw.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return { name: t.slice(1, -1).replace(/""/g, '"'), quoted: true };
  }
  return { name: t.toLowerCase(), quoted: false };
}

/**
 * Canonical name of a table/function reference: unquoted parts lower-cased, quotes removed, the
 * `public.` schema dropped. Returns null for names that cannot be a real relation here
 * (stop words, temp schema, empty).
 */
function splitSqlQName(raw: string): Array<{ name: string; quoted: boolean }> {
  return Array.from(raw.matchAll(new RegExp(SQL_IDENT, "g")), (m) => sqlIdentPart(m[0]));
}

export function normalizeSqlName(raw: string): string | null {
  const parts = splitSqlQName(raw);
  if (parts.length === 0 || parts.length > 2) return null;
  const rel = parts[parts.length - 1]!;
  if (!rel.name) return null;
  if (!rel.quoted && SQL_NAME_STOPWORDS.has(rel.name)) return null;
  if (parts.length === 2) {
    const schema = parts[0]!.name;
    if (schema === "public") return rel.name;
    if (schema === "pg_temp" || schema.startsWith("pg_temp_")) return null;
    return `${schema}.${rel.name}`;
  }
  return rel.name;
}

/** Tables referenced by SQL text (a .sql file or a SQL string literal), temp tables excluded. */
export function extractSqlTables(sql: string): string[] {
  const clean = stripSqlCommentsAndStrings(sql);
  const temp = new Set<string>();
  const found = new Set<string>();
  for (const re of SQL_TABLE_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(clean)) !== null) {
      const name = normalizeSqlName(m[2]!);
      if (!name) continue;
      const kind = (m[1] ?? "").toLowerCase();
      if (kind === "temp" || kind === "temporary") temp.add(name);
      else found.add(name);
    }
  }
  for (const t of temp) found.delete(t);
  return Array.from(found).sort();
}

/** Functions defined by `CREATE [OR REPLACE] FUNCTION [schema.]name(` (callable as .rpc(name)). */
export function extractSqlFunctions(sql: string): string[] {
  const clean = stripSqlCommentsAndStrings(sql);
  const found = new Set<string>();
  SQL_FUNCTION_PATTERN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SQL_FUNCTION_PATTERN.exec(clean)) !== null) {
    const parts = splitSqlQName(m[1]!);
    if (parts.length > 2) continue;
    const fn = parts[parts.length - 1]!.name;
    if (!fn) continue;
    const schema = parts.length === 2 ? parts[0]!.name : "public";
    if (schema === "pg_temp" || schema.startsWith("pg_temp_")) continue;
    found.add(schema === "public" ? fn : `${schema}.${fn}`);
  }
  return Array.from(found).sort();
}

const SQL_START =
  /^\s*(?:WITH|SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|BEGIN|GRANT|REVOKE|COMMENT|DO|SET|EXPLAIN|MERGE)\b/i;

/** True when a JS/TS string literal is SQL (only such strings are searched for table DML). */
export function looksLikeSqlString(text: string): boolean {
  return SQL_START.test(stripSqlCommentsAndStrings(text));
}

/** `supabase/functions/<name>/index.ts` -> `<name>` (shared folders starting with `_` excluded). */
export function edgeFunctionNameForPath(relPath: string): string | null {
  const m = /(?:^|\/)supabase\/functions\/([^/]+)\/index\.(?:ts|tsx|js|jsx|mjs|mts)$/.exec(relPath);
  if (!m || m[1]!.startsWith("_") || m[1]!.startsWith(".")) return null;
  return m[1]!;
}

/** Most characters of flow words added to one file. */
export const FLOW_ADDITION_MAX_CHARS = 360;

/**
 * The domain words of every configured flow the file belongs to ("alan(Proje odası ve iş emri
 * akışı: proje odası, iş emri, teslim, ...)"). Flows come from the team's domain registry, so this
 * keeps every file reachable in the team's own vocabulary without a hand-written glossary entry
 * per file. Part of the content hash: editing a flow re-sends only that flow's files.
 */
export function flowSummaryAddition(relPath: string, config: AgentBrainConfig | null): string {
  const parts: string[] = [];
  for (const flow of config?.flows ?? []) {
    if (!flowMatchesFile(flow, relPath)) continue;
    // Only flows that carry keywords add text: a flow without them would change every file hash of
    // the domain (a paid full re-embed) while adding nothing a search could match.
    const words = (flow.keywords ?? []).join(", ");
    if (!words) continue;
    const head = flow.description ?? flow.id;
    let text = `${head}: ${words}`;
    if (text.length > FLOW_ADDITION_MAX_CHARS) text = `${text.slice(0, FLOW_ADDITION_MAX_CHARS - 1)}…`;
    parts.push(`alan(${text})`);
  }
  return parts.join(" | ");
}

/** Longest file description kept in a code node summary (it is embedded and lexically indexed). */
export const DESCRIPTION_MAX_CHARS = 400;

const DIRECTIVE = /^(eslint|@ts-|ts-|prettier|jshint|istanbul|c8 |biome-|deno-|@vitest|@jest|#region|#endregion|global |copyright|license|spdx)/i;

/**
 * What the file is for, in its author's words: the first real comment block near the top
 * (JSDoc / block / line comments for TS-JS, `--` for SQL, `#` for shell/Python/YAML/TOML) or, for
 * Markdown, the first heading and paragraph. Without it a code node is only a path and a list of
 * export names, so a question asked in plain language ("the gate that changes escrow status")
 * has nothing to match in either the vector or the lexical index.
 * Directives (eslint, @ts-, license headers) are skipped. Returns "" when nothing useful exists.
 */
export function extractFileDescription(relPath: string, content: string): string {
  const ext = path.extname(relPath).toLowerCase();
  const head = content.slice(0, 16_000).replace(/\r\n?/g, "\n").split("\n").slice(0, 120);
  const clean = (text: string) => {
    const t = text.replace(/\s+/g, " ").trim();
    return t.length > DESCRIPTION_MAX_CHARS ? `${t.slice(0, DESCRIPTION_MAX_CHARS - 1)}…` : t;
  };
  // Separator rules (─── X ───, ═══, ----) carry no meaning; drop them before judging.
  const strip = (text: string) => text.replace(/[─═━▬~=*#-]{2,}/g, " ");
  const blocks: string[] = [];
  const take = (text: string) => {
    const t = strip(text).replace(/\s+/g, " ").trim();
    if (useful(t) && !blocks.includes(t)) blocks.push(t);
  };
  // Up to three blocks, so a file without a header still says something about itself.
  const enough = () => blocks.length >= 3 || blocks.join(" ").length >= DESCRIPTION_MAX_CHARS;
  const useful = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, "").length >= 12 && !DIRECTIVE.test(text.trim());

  if (ext === ".json") {
    // Data has no comments: use its own description field, if it has one.
    const m = /"(?:description|_aciklama|aciklama|\$comment|_comment|title)"\s*:\s*"((?:[^"\\]|\\.){12,})"/.exec(content.slice(0, 16_000));
    if (!m) return "";
    let text = m[1]!;
    try {
      text = JSON.parse(`"${m[1]}"`) as string;
    } catch {
      // keep the raw escaped text
    }
    return clean(text);
  }

  if (ext === ".md" || ext === ".mdx") {
    let title = "";
    const para: string[] = [];
    let inFront = head[0]?.trim() === "---";
    for (let i = inFront ? 1 : 0; i < head.length; i++) {
      const line = head[i]!.trim();
      if (inFront) {
        if (line === "---") inFront = false;
        continue;
      }
      if (!title && /^#{1,3}\s+/.test(line)) {
        title = line.replace(/^#+\s+/, "");
        continue;
      }
      if (line === "" || line.startsWith("```") || line.startsWith("|")) {
        if (para.length > 0) break;
        continue;
      }
      if (!line.startsWith("#")) para.push(line.replace(/^[>*-]\s+/, ""));
    }
    return clean([title, para.join(" ")].filter(Boolean).join(" — "));
  }

  if (ext === ".py") {
    // A module docstring is Python's file header.
    const doc = /^(?:[ \t]*(?:#[^\n]*)?\r?\n)*[ \t]*[rRuU]?("{3}|'{3})([\s\S]*?)\1/.exec(head.join("\n"));
    if (doc) take(doc[2]!);
  }
  const hash = HASH_COMMENT_EXTS.includes(ext);
  const lineMarker = ext === ".sql" ? "--" : hash ? "#" : "//";
  const blockComments = ext !== ".sql" && !hash;
  let i = 0;
  while (i < head.length) {
    const line = head[i]!.trim();
    if (i === 0 && line.startsWith("#!")) {
      i++;
      continue;
    }
    if (blockComments && line.startsWith("/*")) {
      const parts: string[] = [];
      let j = i;
      for (; j < head.length; j++) {
        const raw = head[j]!;
        const done = raw.includes("*/");
        parts.push(raw.replace(/^\s*\/\*\*?/, "").replace(/\*\/.*$/, "").replace(/^\s*\*\s?/, ""));
        if (done) break;
      }
      take(parts.filter((p) => !/^\s*@\w+/.test(p)).join(" "));
      if (enough()) break;
      i = j + 1;
      continue;
    }
    if (line.startsWith(lineMarker)) {
      const parts: string[] = [];
      let j = i;
      for (; j < head.length && head[j]!.trim().startsWith(lineMarker); j++) {
        parts.push(head[j]!.trim().slice(lineMarker.length).replace(/^[-=*#\s]+$/, ""));
      }
      take(parts.filter((p) => !DIRECTIVE.test(p.trim())).join(" "));
      if (enough()) break;
      i = j;
      continue;
    }
    i++;
  }
  return clean(blocks.join(" · "));
}

function analyzeFileContent(
  relPath: string,
  content: string,
  facts: ModuleFacts | null,
  importTargets: string[],
  config: AgentBrainConfig | null
): {
  exports: string[];
  summary: string;
  extraNodes: ScannedNode[];
  edges: ScannedEdge[];
} {
  const fromNode = `file:${relPath}`;
  const exportsSet = new Set<string>();
  const extraNodes = new Map<string, ScannedNode>();
  const edges: ScannedEdge[] = [];
  const edgeDedup = new Set<string>();

  const addEdge = (toNode: string, edgeType: CodeEdgeType) => {
    const key = `${fromNode}|${toNode}|${edgeType}`;
    if (edgeDedup.has(key)) return;
    edgeDedup.add(key);
    edges.push({ from_node: fromNode, to_node: toNode, edge_type: edgeType });
  };

  const ext = path.extname(relPath).toLowerCase();

  // 1. Exports and 2. imports (TS/JS) come from the TypeScript AST (extractModuleFacts) and the
  // module resolver; here only the edges are materialised.
  for (const name of facts?.exports ?? extractDeclaredNames(relPath, content)) exportsSet.add(name);
  for (const target of importTargets) {
    if (target !== relPath) addEdge(`file:${target}`, "imports");
  }

  const addTable = (tbl: string) => {
    const tid = `table:${tbl}`;
    extraNodes.set(tid, { node_id: tid, node_type: "table", path_or_name: tbl });
    addEdge(tid, "touches_table");
  };
  const addEndpoint = (ep: string, edgeType: CodeEdgeType) => {
    const eid = `endpoint:${ep}`;
    extraNodes.set(eid, { node_id: eid, node_type: "endpoint", path_or_name: ep });
    addEdge(eid, edgeType);
  };

  // An Edge Function's entry file implements endpoint:functions/<name> (what .functions.invoke() calls).
  const edgeFn = edgeFunctionNameForPath(relPath);
  if (edgeFn) addEndpoint(`functions/${edgeFn}`, "implements");

  if (ext !== ".sql" && ext !== ".json") {
    let m: RegExpExecArray | null;
    // 3. Supabase / ORM table references: .from('table'), .rpc('fn')
    //    (storage.from('bucket') is a Storage bucket; Array/Buffer.from are not tables)
    const supabaseFromRegex =
      /(?<!\b(?:storage|Array|Buffer|Uint8Array|Object)\s*)\.from\s*\(\s*["'`]([a-zA-Z0-9_."-]+)["'`]\s*\)/g;
    while ((m = supabaseFromRegex.exec(content)) !== null) {
      const tbl = normalizeSqlName(m[1]!);
      if (tbl) addTable(tbl);
    }

    const rpcRegex = /\.rpc\s*\(\s*["'`]([a-zA-Z0-9_.-]+)["'`]/g;
    while ((m = rpcRegex.exec(content)) !== null) {
      const fn = m[1]!.replace(/^public\./i, "");
      const eid = `endpoint:rpc/${fn}`;
      extraNodes.set(eid, { node_id: eid, node_type: "endpoint", path_or_name: `rpc/${fn}` });
      addEdge(eid, "calls_endpoint");
    }

    // 4. Edge Function / API endpoint calls
    const fnInvokeRegex = /\.functions\.invoke\s*\(\s*["'`]([a-zA-Z0-9_/-]+)["'`]/g;
    while ((m = fnInvokeRegex.exec(content)) !== null) {
      const ep = `functions/${m[1]!}`;
      const eid = `endpoint:${ep}`;
      extraNodes.set(eid, { node_id: eid, node_type: "endpoint", path_or_name: ep });
      addEdge(eid, "calls_endpoint");
    }
    // Direct HTTP calls: `${SUPABASE_URL}/functions/v1/<name>` (Supabase Edge Function URL form)
    const fnUrlRegex = /\/functions\/v1\/([a-zA-Z0-9][a-zA-Z0-9_-]*)(?![a-zA-Z0-9_$-])/g;
    while ((m = fnUrlRegex.exec(content)) !== null) {
      if (m[1] !== edgeFn) addEndpoint(`functions/${m[1]!}`, "calls_endpoint");
    }

    const fetchApiRegex = /fetch\s*\(\s*["'`](\/api\/[a-zA-Z0-9_/${}:-]+)["'`]/g;
    while ((m = fetchApiRegex.exec(content)) !== null) {
      const ep = m[1]!;
      const eid = `endpoint:${ep}`;
      extraNodes.set(eid, { node_id: eid, node_type: "endpoint", path_or_name: ep });
      addEdge(eid, "calls_endpoint");
    }
  }

  // 5. SQL DDL / DML table references: whole .sql files, and in JS/TS only string / template
  //    literals that read as SQL (never comments or prose). CREATE FUNCTION in a .sql file
  //    implements endpoint:rpc/<name> (what .rpc('<name>') calls).
  if (ext === ".sql") {
    for (const tbl of extractSqlTables(content)) addTable(tbl);
    for (const fn of extractSqlFunctions(content)) addEndpoint(`rpc/${fn}`, "implements");
  } else {
    for (const sqlText of facts?.sqlStrings ?? []) {
      for (const tbl of extractSqlTables(sqlText)) addTable(tbl);
    }
  }

  // 6. Configured flows from .agent-brain.json
  for (const flow of config?.flows ?? []) {
    if (flowMatchesFile(flow, relPath)) {
      const fid = `flow:${flow.id}`;
      extraNodes.set(fid, {
        node_id: fid,
        node_type: "flow",
        path_or_name: flow.id,
        summary: flow.description ?? null
      });
      addEdge(fid, "in_flow");
    }
  }

  const exportsArr = Array.from(exportsSet).slice(0, MAX_EXPORTS);
  const tablesList = Array.from(extraNodes.values())
    .filter((n) => n.node_type === "table")
    .map((n) => n.path_or_name);
  const endpointsList = Array.from(extraNodes.values())
    .filter((n) => n.node_type === "endpoint")
    .map((n) => n.path_or_name);

  const summaryParts: string[] = [];
  // The author's own description first: it is what a plain-language question matches (v4).
  const description = extractFileDescription(relPath, content);
  if (description) summaryParts.push(description);
  if (exportsArr.length > 0) summaryParts.push(`exports(${exportsArr.slice(0, 6).join(", ")})`);
  if (tablesList.length > 0) summaryParts.push(`tables(${tablesList.slice(0, 5).join(", ")})`);
  if (endpointsList.length > 0) {
    summaryParts.push(`endpoints(${endpointsList.slice(0, 4).join(", ")})`);
  }
  const summary =
    summaryParts.length > 0 ? summaryParts.join(" | ") : `${ext.slice(1).toUpperCase()} source file`;

  return {
    exports: exportsArr,
    summary,
    extraNodes: Array.from(extraNodes.values()),
    edges
  };
}

/** One entry of `.agent-brain-local/index-cache.json`. */
export interface IndexCacheEntry {
  /** content_hash last sent to (and accepted by) the server. */
  h: string;
  /** Hash of the normalised file text. */
  c: string;
  /** Raw module specifiers of the file, so resolution can be redone without re-parsing. */
  s: string[];
}

export type IndexCache = Record<string, IndexCacheEntry>;

/** Accepts the current format and silently drops legacy `path -> hash` string entries. */
export function normalizeIndexCache(raw: unknown): IndexCache {
  const out: IndexCache = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (
      v &&
      typeof v === "object" &&
      typeof (v as IndexCacheEntry).h === "string" &&
      typeof (v as IndexCacheEntry).c === "string" &&
      Array.isArray((v as IndexCacheEntry).s)
    ) {
      out[k] = v as IndexCacheEntry;
    }
  }
  return out;
}

/**
 * The repository files these files import, also through files that only pass exports on. null when one
 * of them is code without import edges here, or there are too many to be worth sending.
 */
export function importsOfFiles(cwd: string, files: string[]): string[] | null {
  if (files.some(hasUnknownImports)) return null;
  const listed = listRepoFiles(cwd).files;
  const resolver = new ModuleResolver(cwd, new Set(listed), new Set(listed.filter(isIndexable)));
  const found = new Set<string>();
  const visit = (rel: string, depth: number): void => {
    if (!MODULE_EXTS.has(path.posix.extname(rel).toLowerCase())) return;
    let text: string;
    try {
      text = readSourceForIndex(path.join(cwd, rel)).head;
    } catch {
      return; // deleted by this work
    }
    if (depth > 0 && (depth > 5 || !/^\s*export\s[^;]*?\sfrom\s/m.test(text))) return;
    for (const target of resolveSpecifiers(resolver, rel, extractModuleFacts(rel, text).specifiers, null)) {
      if (found.has(target)) continue;
      found.add(target);
      visit(target, depth + 1);
    }
  };
  for (const f of files) visit(normalizeRepoPath(f), 0);
  return found.size > 5000 ? null : [...found].sort();
}

export function scanProjectCodeGraph(options: {
  cwd: string;
  config: AgentBrainConfig | null;
  full?: boolean;
  onlyFiles?: string[];
  previousCache?: Record<string, IndexCacheEntry | string>;
  /** Files to take from here instead of the disk; null: as if it were not there. */
  instead?: Map<string, string | null>;
}): CodeGraphScanResult {
  const { cwd, config, full = false, onlyFiles, instead = new Map<string, string | null>() } = options;
  const previousCache = normalizeIndexCache(options.previousCache ?? {});
  const listed = listRepoFiles(cwd);
  if (instead.size > 0) {
    const files = new Set(listed.files);
    for (const [f, text] of instead) {
      if (text === null) files.delete(f);
      else if (!isExcludedRepoPath(f)) files.add(f);
    }
    listed.files = [...files].sort();
  }
  const allFileSet = new Set(listed.files);
  const indexedFiles = listed.files.filter(isIndexable);
  const indexedSet = new Set(indexedFiles);
  const resolver = new ModuleResolver(cwd, allFileSet, indexedSet);
  const glossaryLoad = loadGlossary(cwd);
  if (!glossaryLoad.ok) console.error(say(
    `[trunkmates] UYARI: ${glossaryLoad.error} (sözlüksüz dizinleniyor)`,
    `[trunkmates] WARNING: ${glossaryLoad.error} (indexing without the glossary)`
  ));
  const glossary = glossaryLoad.ok ? glossaryLoad.glossary : null;

  const onlyMode = Boolean(onlyFiles && onlyFiles.length > 0);
  const requested = onlyMode ? Array.from(new Set(onlyFiles!.map(normalizeRepoPath))) : [];
  const targetFiles = onlyMode ? requested.filter((f) => indexedSet.has(f)) : indexedFiles;

  const nodesMap = new Map<string, ScannedNode>();
  const edges: ScannedEdge[] = [];
  const nextCache: IndexCache = { ...previousCache };
  const importStats = emptyImportStats();
  const largeFiles: string[] = [];
  const truncatedFiles: string[] = [];
  const processed = new Set<string>();
  let changedFiles = 0;

  const processFile = (relPath: string): void => {
    if (processed.has(relPath)) return;
    processed.add(relPath);
    let read: ReturnType<typeof readSourceForIndex>;
    try {
      const text = instead.get(relPath);
      read = typeof text === "string" ? sourceForIndex(text) : readSourceForIndex(path.join(cwd, relPath));
    } catch {
      return;
    }
    if (read.size > LARGE_FILE_BYTES) largeFiles.push(relPath);
    if (read.truncated) truncatedFiles.push(relPath);
    const content = read.head;
    // Only JS/TS has an AST here; SQL, JSON and other languages have no import specifiers.
    const isSql = !MODULE_EXTS.has(path.posix.extname(relPath).toLowerCase());
    const cached = previousCache[relPath];

    let facts: ModuleFacts | null = null;
    let specs: string[];
    if (isSql) {
      specs = [];
    } else if (!full && cached && cached.c === read.contentHash) {
      specs = cached.s; // unchanged text: re-resolve without re-parsing
    } else {
      facts = extractModuleFacts(relPath, content);
      specs = facts.specifiers;
    }

    const importTargets = resolveSpecifiers(resolver, relPath, specs, importStats);
    const addition = [glossarySummaryAddition(relPath, glossary), flowSummaryAddition(relPath, config)]
      .filter(Boolean)
      .join(" | ");
    const hash = finalNodeHash(read.contentHash, importTargets, [addition, isSql ? "" : exportsMark(content)].filter(Boolean).join("|"));
    nextCache[relPath] = { h: hash, c: read.contentHash, s: specs };

    if (!full && cached && cached.h === hash) return;

    if (!isSql && !facts) facts = extractModuleFacts(relPath, content);
    changedFiles++;
    const analyzed = analyzeFileContent(relPath, content, facts, importTargets, config);
    if (addition) analyzed.summary = `${analyzed.summary} | ${addition}`;
    if (read.truncated) {
      const mb = Math.round(ANALYZE_HEAD_BYTES / (1024 * 1024));
      analyzed.summary = `${analyzed.summary} | ${say(`büyük dosya: yalnız ilk ${mb} MB işlendi`, `large file: only its first ${mb} MB were read`)}`;
    }
    const fileNodeId = `file:${relPath}`;
    nodesMap.set(fileNodeId, {
      node_id: fileNodeId,
      node_type: "file",
      path_or_name: relPath,
      content_hash: hash,
      summary: analyzed.summary,
      exports: analyzed.exports
    });
    for (const extra of analyzed.extraNodes) {
      if (!nodesMap.has(extra.node_id)) nodesMap.set(extra.node_id, extra);
    }
    edges.push(...analyzed.edges);
  };

  for (const relPath of targetFiles) processFile(relPath);

  const deletedPaths: string[] = [];
  if (onlyMode) {
    // Explicitly listed files that no longer exist are deletions.
    for (const rel of requested) {
      if (!allFileSet.has(rel) && isIndexable(rel)) {
        deletedPaths.push(rel);
        delete nextCache[rel];
      }
    }
    // Dependents: a cached file whose imports now resolve differently (a target appeared,
    // disappeared or moved) is re-analysed and re-sent, even though its own text is unchanged.
    for (const rel of indexedFiles) {
      if (processed.has(rel)) continue;
      const cached = previousCache[rel];
      if (!cached) continue;
      const targets = resolveSpecifiers(resolver, rel, cached.s, null);
      const add = [glossarySummaryAddition(rel, glossary), flowSummaryAddition(rel, config)].filter(Boolean).join(" | ");
      if (finalNodeHash(cached.c, targets, add) !== cached.h) processFile(rel);
    }
  } else {
    for (const prevPath of Object.keys(previousCache)) {
      if (!indexedSet.has(prevPath)) {
        deletedPaths.push(prevPath);
        delete nextCache[prevPath];
      }
    }
  }

  return {
    nodes: Array.from(nodesMap.values()),
    edges,
    deleted_paths: deletedPaths,
    scanned_files: targetFiles.length,
    changed_files: changedFiles,
    file_source: listed.source,
    large_files: largeFiles,
    truncated_files: truncatedFiles,
    skipped_types: onlyMode ? [] : skippedByExtension(listed.files),
    known_paths: indexedFiles,
    import_stats: importStats,
    next_cache: nextCache
  };
}

// ---------------------------------------------------------------------------------------------
// #17 Chunked graph sync. A full scan of a large repo (measured: ~17k files, ~61k edges, ~15 MB of
// JSON) used to go out as one POST /graph/sync, which the worker parses (128 MB isolate memory),
// re-serialises to the Durable Object over RPC (32 MiB serialized limit) and then embeds file by
// file. Limits (checked 2026-12-17):
//   https://developers.cloudflare.com/workers/platform/limits/  request body 100 MB (Free/Pro),
//     128 MB memory per isolate, subrequests 50/invocation (Free) or 10,000 (Paid)
//   https://developers.cloudflare.com/workers/runtime-apis/rpc/  "maximum serialized RPC limit is
//     32 MiB"
//   https://developers.cloudflare.com/durable-objects/platform/limits/  30 s CPU per incoming
//     request (reset per request), no wall-clock limit while the caller stays connected
// Chunks are capped at 1 MiB of JSON (1% of the body limit, 3% of the RPC limit, a few MB of
// parsed objects) and 25 changed files: the worker makes two binding calls per changed file
// (Workers AI embedding + Vectorize upsert); the limits page does not say whether binding calls
// count as subrequests, so 25 x 2 = 50 stays inside the Free plan's 50 even if they do.
// `--chunk-files` raises the file cap on Paid plans.
//
// Worker semantics this relies on (packages/worker/src/brain/code-graph.ts syncCodeGraph): nodes
// whose content_hash is unchanged are skipped; outgoing edges are replaced only for nodes changed
// in that request; every edge in the request is upserted; deleted_paths removes file nodes and
// their edges. So each chunk carries whole files (file node + every outgoing edge + the
// table/endpoint/flow nodes those edges point to), deleted_paths goes once (first chunk), and a
// chunk that is re-sent after a timeout or a crash is idempotent.
// ---------------------------------------------------------------------------------------------

export const GRAPH_SYNC_MAX_FILES = 25;
export const GRAPH_SYNC_MAX_BYTES = 1024 * 1024;
export const GRAPH_SYNC_TIMEOUT_MS = 120_000;

export interface GraphSyncChunk {
  nodes: ScannedNode[];
  edges: ScannedEdge[];
  deleted_paths: string[];
  /** Repo paths of the file nodes in this chunk. */
  files: string[];
}

export function buildGraphSyncChunks(
  scan: Pick<CodeGraphScanResult, "nodes" | "edges" | "deleted_paths">,
  options: { maxFiles?: number; maxBytes?: number } = {}
): GraphSyncChunk[] {
  const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? GRAPH_SYNC_MAX_FILES));
  const maxBytes = Math.max(1024, Math.floor(options.maxBytes ?? GRAPH_SYNC_MAX_BYTES));
  const nodeById = new Map(scan.nodes.map((n) => [n.node_id, n]));
  const edgesFrom = new Map<string, ScannedEdge[]>();
  for (const e of scan.edges) {
    const list = edgesFrom.get(e.from_node);
    if (list) list.push(e);
    else edgesFrom.set(e.from_node, [e]);
  }

  const chunks: GraphSyncChunk[] = [];
  const placedNodes = new Set<string>();
  const placedEdgeSources = new Set<string>();
  let cur: GraphSyncChunk | null = null;
  let curBytes = 0;
  let curNodeIds = new Set<string>();
  const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8") + 1;
  const startChunk = () => {
    cur = { nodes: [], edges: [], deleted_paths: [], files: [] };
    curBytes = 64;
    curNodeIds = new Set();
    chunks.push(cur);
    return cur;
  };

  for (const fileNode of scan.nodes) {
    if (fileNode.node_type !== "file") continue;
    const outgoing = edgesFrom.get(fileNode.node_id) ?? [];
    const referenced: ScannedNode[] = [];
    const seen = new Set<string>();
    for (const e of outgoing) {
      const target = nodeById.get(e.to_node);
      if (target && target.node_type !== "file" && !seen.has(target.node_id)) {
        seen.add(target.node_id);
        referenced.push(target);
      }
    }
    const fixedBytes = jsonBytes(fileNode) + outgoing.reduce((s, e) => s + jsonBytes(e), 0);
    const extraBytes = (c: Set<string>) =>
      referenced.reduce((s, n) => s + (c.has(n.node_id) ? 0 : jsonBytes(n)), 0);

    let chunk: GraphSyncChunk = cur ?? startChunk();
    if (
      chunk.files.length > 0 &&
      (chunk.files.length >= maxFiles || curBytes + fixedBytes + extraBytes(curNodeIds) > maxBytes)
    ) {
      chunk = startChunk();
    }
    curBytes += fixedBytes + extraBytes(curNodeIds);
    chunk.nodes.push(fileNode);
    for (const n of referenced) {
      if (curNodeIds.has(n.node_id)) continue;
      curNodeIds.add(n.node_id);
      chunk.nodes.push(n);
      placedNodes.add(n.node_id);
    }
    chunk.edges.push(...outgoing);
    chunk.files.push(fileNode.path_or_name);
    placedNodes.add(fileNode.node_id);
    placedEdgeSources.add(fileNode.node_id);
  }

  // Leftovers (not produced by the scanner today): unreferenced non-file nodes, edges whose
  // source is not a file node of this scan. They ride along with the first chunk.
  const leftoverNodes = scan.nodes.filter((n) => !placedNodes.has(n.node_id));
  const leftoverEdges = scan.edges.filter((e) => !placedEdgeSources.has(e.from_node));
  if (chunks.length === 0 && (leftoverNodes.length > 0 || leftoverEdges.length > 0 || scan.deleted_paths.length > 0)) {
    startChunk();
  }
  if (chunks.length > 0) {
    const first = chunks[0]!;
    first.nodes.push(...leftoverNodes);
    first.edges.push(...leftoverEdges);
    first.deleted_paths = [...scan.deleted_paths];
  }
  return chunks;
}

export interface GraphSyncResponse {
  upserted_nodes: number;
  skipped_unchanged: number;
  upserted_edges: number;
  deleted_nodes: number;
  stale_memories_marked: number;
  vector_indexed: number;
}

export interface GraphSyncTotals extends GraphSyncResponse {
  chunks_sent: number;
  chunks_total: number;
  retries: number;
  /** True when the worker rejected the "implements" edge type (deployed before #6) and those edges were left out. */
  implements_dropped: boolean;
}

/** Thrown by sendGraphSyncChunks; `totals` holds what the chunks before the failing one achieved. */
export class GraphSyncError extends Error {
  constructor(
    message: string,
    readonly totals: GraphSyncTotals,
    readonly cause?: unknown
  ) {
    super(message);
    this.name = "GraphSyncError";
  }
}

function errorStatus(err: unknown): number | null {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : null;
}

function isSchemaRejection(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /"code":\s*"invalid_/.test(msg) || /"code":\s*"too_/.test(msg);
}

/** Old worker (before #6): its CodeEdgeTypeSchema has no "implements". */
function isImplementsRejection(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return isSchemaRejection(err) && msg.includes('"edge_type"') && !msg.includes('"implements"');
}

/** Network errors, timeouts, 408/429/5xx and worker-side failures (the worker answers 400 for
 *  any thrown error, e.g. a Workers AI hiccup) are retried; auth/not-found/schema errors are not. */
export function isRetryableSyncError(err: unknown): boolean {
  const status = errorStatus(err);
  if (status === 401 || status === 403 || status === 404 || status === 413) return false;
  if (isSchemaRejection(err)) return false;
  return true;
}

export async function sendGraphSyncChunks(
  chunks: GraphSyncChunk[],
  send: (body: { nodes: ScannedNode[]; edges: ScannedEdge[]; deleted_paths: string[] }) => Promise<GraphSyncResponse>,
  options: {
    /** Attempts per chunk (first try included). */
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    onChunkDone?: (chunk: GraphSyncChunk, index: number, info: { implementsDropped: boolean }) => void;
    onRetry?: (index: number, attempt: number, delayMs: number, err: unknown) => void;
  } = {}
): Promise<GraphSyncTotals> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 6);
  const baseDelay = options.baseDelayMs ?? 1000;
  const maxDelay = options.maxDelayMs ?? 30_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const totals: GraphSyncTotals = {
    upserted_nodes: 0,
    skipped_unchanged: 0,
    upserted_edges: 0,
    deleted_nodes: 0,
    stale_memories_marked: 0,
    vector_indexed: 0,
    chunks_sent: 0,
    chunks_total: chunks.length,
    retries: 0,
    implements_dropped: false
  };

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    let attempt = 0;
    for (;;) {
      attempt++;
      const dropImplements = totals.implements_dropped && chunk.edges.some((e) => e.edge_type === "implements");
      const edges = dropImplements ? chunk.edges.filter((e) => e.edge_type !== "implements") : chunk.edges;
      try {
        const res = await send({ nodes: chunk.nodes, edges, deleted_paths: chunk.deleted_paths });
        totals.upserted_nodes += res.upserted_nodes ?? 0;
        totals.skipped_unchanged += res.skipped_unchanged ?? 0;
        totals.upserted_edges += res.upserted_edges ?? 0;
        totals.deleted_nodes += res.deleted_nodes ?? 0;
        totals.stale_memories_marked += res.stale_memories_marked ?? 0;
        totals.vector_indexed += res.vector_indexed ?? 0;
        totals.chunks_sent++;
        options.onChunkDone?.(chunk, i, { implementsDropped: dropImplements });
        break;
      } catch (err) {
        if (!totals.implements_dropped && !dropImplements && isImplementsRejection(err) &&
            chunk.edges.some((e) => e.edge_type === "implements")) {
          totals.implements_dropped = true;
          attempt--; // not a transient failure; resend at once without those edges
          continue;
        }
        if (attempt >= maxAttempts || !isRetryableSyncError(err)) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new GraphSyncError(
            say(
              `Kod grafı parçası ${i + 1}/${chunks.length} ${attempt} denemede gönderilemedi: ${msg}`,
              `Code graph part ${i + 1}/${chunks.length} could not be sent in ${plural(attempt, "attempt")}: ${msg}`
            ),
            totals,
            err
          );
        }
        const delay = Math.min(maxDelay, baseDelay * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5);
        totals.retries++;
        options.onRetry?.(i, attempt, Math.round(delay), err);
        await sleep(delay);
      }
    }
  }
  return totals;
}

/**
 * Cache to persist while chunks are still in flight: unchanged files keep their new entry, files
 * waiting to be sent keep their previous entry (or none), deleted files stay until the chunk that
 * deletes them succeeds. A run that stops half way therefore re-sends exactly the unsent files.
 */
export function initialProgressCache(
  previous: Record<string, IndexCacheEntry | string>,
  scan: Pick<CodeGraphScanResult, "nodes" | "deleted_paths" | "next_cache">
): IndexCache {
  const prev = normalizeIndexCache(previous);
  const progress: IndexCache = { ...scan.next_cache };
  for (const n of scan.nodes) {
    if (n.node_type !== "file") continue;
    if (prev[n.path_or_name]) progress[n.path_or_name] = prev[n.path_or_name]!;
    else delete progress[n.path_or_name];
  }
  for (const d of scan.deleted_paths) {
    if (prev[d]) progress[d] = prev[d]!;
  }
  return progress;
}

/** Marks a successfully sent chunk in the progress cache. Files whose "implements" edges had to be
 *  left out (old worker) are not marked, so they are sent again once the worker is updated. */
export function applySentChunk(
  progress: IndexCache,
  chunk: GraphSyncChunk,
  nextCache: IndexCache,
  info: { implementsDropped: boolean } = { implementsDropped: false }
): void {
  const skip = new Set<string>();
  if (info.implementsDropped) {
    for (const e of chunk.edges) {
      if (e.edge_type === "implements") skip.add(e.from_node.replace(/^file:/, ""));
    }
  }
  for (const f of chunk.files) {
    if (skip.has(f)) continue;
    const entry = nextCache[f];
    if (entry) progress[f] = entry;
  }
  for (const d of chunk.deleted_paths) delete progress[d];
}
