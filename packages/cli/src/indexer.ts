import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  type AgentBrainConfig,
  type CodeEdgeType,
  type CodeNodeType,
  matchGlob,
  normalizeRepoPath
} from "@agent-brain/shared";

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

const INDEXABLE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".sql"]);

/**
 * Bumped whenever extraction/resolution logic changes. It is part of every content_hash, so after
 * an upgrade each file is re-sent (and re-embedded) exactly once, then stays stable again.
 */
export const INDEXER_VERSION = "2";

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
  scanned_files: number;
  changed_files: number;
  /** Files bigger than LARGE_FILE_BYTES that were indexed (they used to be skipped silently). */
  large_files: string[];
  /** Files bigger than ANALYZE_HEAD_BYTES: node + hash kept, only the head was analysed. */
  truncated_files: string[];
  file_source: "git" | "walk";
  next_cache: Record<string, string>;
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
 * the local cache dir and Claude Code / agent-brain worktree copies living inside the repo.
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

function isIndexable(rel: string): boolean {
  return INDEXABLE_EXTS.has(path.posix.extname(rel).toLowerCase());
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

function finalNodeHash(contentHash: string): string {
  return sha256Short(`agent-brain-indexer/v${INDEXER_VERSION}\0${contentHash}`);
}

function resolveRelativeImport(
  fromRelFile: string,
  specifier: string,
  allFileSet: Set<string>
): string | null {
  if (!specifier.startsWith(".")) return null;
  const fromDir = path.posix.dirname(fromRelFile);
  const rawJoined = normalizeRepoPath(path.posix.join(fromDir, specifier));
  const strippedJs = rawJoined.replace(/\.(?:js|mjs|cjs)$/, "");

  const candidates = [
    rawJoined,
    `${strippedJs}.ts`,
    `${strippedJs}.tsx`,
    `${strippedJs}.js`,
    `${strippedJs}.jsx`,
    `${strippedJs}/index.ts`,
    `${strippedJs}/index.tsx`,
    `${strippedJs}/index.js`
  ];
  for (const c of candidates) {
    if (allFileSet.has(c)) return c;
  }
  return null;
}

function analyzeFileContent(
  relPath: string,
  content: string,
  allFileSet: Set<string>,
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

  // 1. Exports (TS/JS)
  if (ext !== ".sql") {
    const exportRegex =
      /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
    let m: RegExpExecArray | null;
    while ((m = exportRegex.exec(content)) !== null) {
      if (m[1]) exportsSet.add(m[1]);
    }

    // 2. Relative imports
    const importRegex =
      /(?:import\s+[\s\S]*?\s+from\s+|export\s+[\s\S]*?\s+from\s+|require\s*\()\s*["']([^"']+)["']/g;
    while ((m = importRegex.exec(content)) !== null) {
      const spec = m[1];
      if (!spec) continue;
      const target = resolveRelativeImport(relPath, spec, allFileSet);
      if (target && target !== relPath) {
        addEdge(`file:${target}`, "imports");
      }
    }

    // 3. Supabase / ORM table references: .from('table'), .rpc('fn')
    const supabaseFromRegex = /\.from\s*\(\s*["'`]([a-zA-Z0-9_.-]+)["'`]\s*\)/g;
    while ((m = supabaseFromRegex.exec(content)) !== null) {
      const tbl = m[1]!;
      const tid = `table:${tbl}`;
      extraNodes.set(tid, { node_id: tid, node_type: "table", path_or_name: tbl });
      addEdge(tid, "touches_table");
    }

    const rpcRegex = /\.rpc\s*\(\s*["'`]([a-zA-Z0-9_.-]+)["'`]/g;
    while ((m = rpcRegex.exec(content)) !== null) {
      const fn = m[1]!;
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

    const fetchApiRegex = /fetch\s*\(\s*["'`](\/api\/[a-zA-Z0-9_/${}:-]+)["'`]/g;
    while ((m = fetchApiRegex.exec(content)) !== null) {
      const ep = m[1]!;
      const eid = `endpoint:${ep}`;
      extraNodes.set(eid, { node_id: eid, node_type: "endpoint", path_or_name: ep });
      addEdge(eid, "calls_endpoint");
    }
  }

  // 5. SQL DDL / DML table references (works for both .sql migrations and inline SQL in TS)
  const sqlTableRegex =
    /\b(?:CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?|ALTER\s+TABLE\s+|INSERT\s+INTO\s+|UPDATE\s+|DELETE\s+FROM\s+)["'`]?([a-zA-Z_][a-zA-Z0-9_.]*)["'`]?/gi;
  let sm: RegExpExecArray | null;
  while ((sm = sqlTableRegex.exec(content)) !== null) {
    const tbl = sm[1]!.toLowerCase();
    if (["select", "where", "values", "set", "table"].includes(tbl)) continue;
    const tid = `table:${tbl}`;
    extraNodes.set(tid, { node_id: tid, node_type: "table", path_or_name: tbl });
    addEdge(tid, "touches_table");
  }

  // 6. Configured flows from .agent-brain.json
  for (const flow of config?.flows ?? []) {
    if (flow.paths.some((p) => matchGlob(p, relPath))) {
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

  const exportsArr = Array.from(exportsSet).slice(0, 25);
  const tablesList = Array.from(extraNodes.values())
    .filter((n) => n.node_type === "table")
    .map((n) => n.path_or_name);
  const endpointsList = Array.from(extraNodes.values())
    .filter((n) => n.node_type === "endpoint")
    .map((n) => n.path_or_name);

  const summaryParts: string[] = [];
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

export function scanProjectCodeGraph(options: {
  cwd: string;
  config: AgentBrainConfig | null;
  full?: boolean;
  onlyFiles?: string[];
  previousCache?: Record<string, string>;
}): CodeGraphScanResult {
  const { cwd, config, full = false, onlyFiles, previousCache = {} } = options;
  const listed = listRepoFiles(cwd);
  const allFiles = listed.files.filter(isIndexable);
  const allFileSet = new Set(allFiles);

  const targetFiles =
    onlyFiles && onlyFiles.length > 0
      ? onlyFiles.map(normalizeRepoPath).filter((f) => allFileSet.has(f))
      : allFiles;

  const nodesMap = new Map<string, ScannedNode>();
  const edges: ScannedEdge[] = [];
  const nextCache: Record<string, string> = { ...previousCache };
  let changedFiles = 0;

  const largeFiles: string[] = [];
  const truncatedFiles: string[] = [];

  for (const relPath of targetFiles) {
    const absPath = path.join(cwd, relPath);
    let read: ReturnType<typeof readSourceForIndex>;
    try {
      read = readSourceForIndex(absPath);
    } catch {
      continue;
    }
    if (read.size > LARGE_FILE_BYTES) largeFiles.push(relPath);
    if (read.truncated) truncatedFiles.push(relPath);
    const content = read.head;

    const hash = finalNodeHash(read.contentHash);
    nextCache[relPath] = hash;

    if (!full && previousCache[relPath] === hash) {
      continue;
    }

    changedFiles++;
    const analyzed = analyzeFileContent(relPath, content, allFileSet, config);
    if (read.truncated) {
      analyzed.summary = `${analyzed.summary} | büyük dosya: yalnız ilk ${Math.round(
        ANALYZE_HEAD_BYTES / (1024 * 1024)
      )} MB işlendi`;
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
      if (!nodesMap.has(extra.node_id)) {
        nodesMap.set(extra.node_id, extra);
      }
    }
    edges.push(...analyzed.edges);
  }

  const deletedPaths: string[] = [];
  if (!onlyFiles) {
    for (const prevPath of Object.keys(previousCache)) {
      if (!allFileSet.has(prevPath)) {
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
    file_source: listed.source,
    large_files: largeFiles,
    truncated_files: truncatedFiles,
    changed_files: changedFiles,
    next_cache: nextCache
  };
}
