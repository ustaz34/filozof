import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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
      const ext = path.extname(entry.name).toLowerCase();
      if (!INDEXABLE_EXTS.has(ext)) continue;
      const rel = normalizeRepoPath(path.relative(rootDir, path.join(currentDir, entry.name)));
      out.push(rel);
    }
  }
}

function sha256Short(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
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
  const allFiles: string[] = [];
  walkIndexableFiles(cwd, cwd, allFiles);
  const allFileSet = new Set(allFiles);

  const targetFiles =
    onlyFiles && onlyFiles.length > 0
      ? onlyFiles.map(normalizeRepoPath).filter((f) => allFileSet.has(f))
      : allFiles;

  const nodesMap = new Map<string, ScannedNode>();
  const edges: ScannedEdge[] = [];
  const nextCache: Record<string, string> = { ...previousCache };
  let changedFiles = 0;

  for (const relPath of targetFiles) {
    const absPath = path.join(cwd, relPath);
    let content: string;
    try {
      const stat = fs.statSync(absPath);
      if (stat.size > 512 * 1024) continue; // skip huge generated bundles
      content = fs.readFileSync(absPath, "utf8");
    } catch {
      continue;
    }

    const hash = sha256Short(content);
    nextCache[relPath] = hash;

    if (!full && previousCache[relPath] === hash) {
      continue;
    }

    changedFiles++;
    const analyzed = analyzeFileContent(relPath, content, allFileSet, config);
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
    changed_files: changedFiles,
    next_cache: nextCache
  };
}
