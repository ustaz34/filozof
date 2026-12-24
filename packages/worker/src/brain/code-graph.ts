import { BrainWake } from "./wake.js";
import {
  type CodeEdgeRecord,
  type CodeEdgeType,
  type CodeMapSearchResult,
  type CodeNodeRecord,
  type CodeNodeType,
  type ImpactRadiusResult,
  flowMatchesFile,
  normalizeRepoPath,
  redactSecrets,
  say
} from "@agent-brain/shared";
import {
  type SearchMode,
  makeCodeMapVectorId,
  queryVectorsByKind
} from "../memory/vector.js";
import { SEARCH_CANDIDATE_POOL, fuseSearchLists, rankByDeclaredTerms, searchLexical, searchPhrase } from "../memory/lexical.js";
import {
  type VectorCoverage,
  VECTOR_INLINE_MAX_ITEMS,
  codeMapVectorCoverage,
  enqueueVectorDeletions,
  isLowValuePath,
  isTestPath,
  readCodeMapVectorPolicy
} from "../memory/vector-queue.js";

/**
 * Highest code-map indexer version this worker knows (bump together with the CLI's INDEXER_VERSION).
 * Versions above it are refused, so a client cannot raise the gate beyond real CLIs.
 */
export const MAX_KNOWN_INDEXER_VERSION = 5;

/**
 * Keeps only the best-ranked file among versioned copies of the same name
 * (`migrations/20261018111157_olay_ayna_is.sql`, `migrations/20261024200322_olay_ayna_is.sql`):
 * generated migrations repeat one name dozens of times and would otherwise fill every result slot
 * with near-identical files. A query naming one version still gets it, as it ranks first.
 */
export function versionedNameKey(path: string): string | null {
  const m = /^(.*\/)?\d{8,14}[_-](.+)$/.exec(path);
  return m ? `${m[1] ?? ""}${m[2]}` : null;
}

function firstOfVersionedName(): (x: { node: CodeNodeRecord }) => boolean {
  const seen = new Set<string>();
  return ({ node }) => {
    const key = versionedNameKey(node.path_or_name);
    if (key === null) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}

/**
 * Ranking prior for code search: when nobody asked for tests or migrations/docs, the source file
 * should come before its test and before the migration that mentions the same words (the test
 * for "shopify webhook" otherwise beat the handler itself). A soft multiplier, not a filter: a test
 * that is the only match still comes back.
 */
export function pathPrior(node: Pick<CodeNodeRecord, "node_type" | "path_or_name">, query: string): number {
  if (node.node_type !== "file") return 1;
  const q = query.toLowerCase();
  if (isTestPath(node.path_or_name)) return /test|spec|sınama|sinama/.test(q) ? 1 : 0.8;
  if (isLowValuePath(node.path_or_name)) return /migration|göç|goc|sql|doc|belge|arşiv|arsiv/.test(q) ? 1 : 0.9;
  return 1;
}

/** Defaults for getImpactRadius (#28); callers may override per call. */
export const IMPACT_HUB_DEGREE_THRESHOLD = 30;
export const IMPACT_MAX_NODES = 200;
export const IMPACT_MAX_EDGES = 50;
/** Orphan non-file code nodes deleted per alarm run (#48). */
export const ORPHAN_NODE_PRUNE_BATCH = 2000;
/** Orphans younger than this are kept: a graph sync may still be writing their edges (#48). */
export const ORPHAN_NODE_GRACE_MS = 10 * 60 * 1000;
const IMPACT_SQL_IN_CHUNK = 90; // DO SQLite: at most 100 bound parameters per statement

export type ImpactRadiusResultBounded = ImpactRadiusResult & {
  /** Edges actually traversed; `edges` holds at most max_edges of them. */
  edge_count: number;
  edges_truncated: boolean;
  /** True when max_nodes stopped the walk early. */
  truncated: boolean;
  /** High-degree nodes that were reported but not expanded through. */
  hubs_not_expanded: string[];
};

export class BrainCodeGraph extends BrainWake {
  /** Records the default-branch commit the code map now matches (see RadarSummary.code_map_sha). */
  async setCodeMapHead(input: { projectId: string; sha: string; branch?: string }): Promise<{ ok: true; code_map_sha: string }> {
    this.ensureProjectId(input.projectId);
    const now = Date.now();
    this.setMeta("code_map_sha", input.sha, now);
    if (input.branch) this.setMeta("code_map_branch", input.branch, now);
    return { ok: true, code_map_sha: input.sha };
  }

  /**
   * Indexer version gate. The CLI sends its INDEXER_VERSION with every code-graph sync; the highest
   * version seen is remembered and syncs from an older indexer are refused, because an outdated
   * CLI (a cloud VM built from an old clone, another machine that has not pulled) rewrites every
   * summary in its old format and re-queues every file embedding. A sync without a version counts
   * as version 0 (CLIs older than the gate).
   */
  async acceptIndexerVersion(input: { projectId: string; version?: string }): Promise<
    { ok: true; version: number } | { ok: false; code: "stale_indexer"; required: number; got: number; message: string }
  > {
    this.ensureProjectId(input.projectId);
    const raw = input.version ?? "0";
    // The high-water mark is never taken from an unchecked client number: a version above what this
    // worker knows would lock every real CLI out. Unknown versions are refused and not stored.
    if (!/^\d{1,3}$/.test(raw) || Number(raw) > MAX_KNOWN_INDEXER_VERSION) {
      return {
        ok: false,
        code: "stale_indexer",
        required: MAX_KNOWN_INDEXER_VERSION,
        got: Number.parseInt(raw, 10) || 0,
        message: say(
          `Bilinmeyen dizinleyici sürümü (${raw.slice(0, 16)}); bu Worker en çok ${MAX_KNOWN_INDEXER_VERSION} tanıyor. Worker güncel mi?`,
          `Unknown indexer version (${raw.slice(0, 16)}); this Worker knows at most ${MAX_KNOWN_INDEXER_VERSION}. Is the Worker up to date?`
        )
      };
    }
    const got = Number(raw);
    // Capped too, so a value stored by an earlier worker build can never exceed what is known now.
    const seen = Math.min(Number.parseInt(this.getMeta("code_indexer_version") ?? "0", 10) || 0, MAX_KNOWN_INDEXER_VERSION);
    if (got < seen) {
      return {
        ok: false,
        code: "stale_indexer",
        required: seen,
        got,
        message: say(
          `Kod haritası dizinleyici sürümü ${got}, projede en az ${seen} kullanılıyor. trunkmates CLI eski; güncelleyin (git pull + pnpm build) ve yeniden deneyin. Bu eşitleme yazılmadı.`,
          `This code map comes from indexer version ${got}, and the project already uses ${seen} or later. The trunkmates CLI is old: update it (git pull + pnpm build) and try again. Nothing of this sync was written.`
        )
      };
    }
    if (got > seen) this.setMeta("code_indexer_version", String(got));
    return { ok: true, version: got };
  }

  async syncCodeGraph(input: {
    projectId: string;
    nodes: Array<{
      node_id: string;
      node_type: CodeNodeType;
      path_or_name: string;
      content_hash?: string | null;
      summary?: string | null;
      exports?: string[];
    }>;
    edges: Array<{
      from_node: string;
      to_node: string;
      edge_type: CodeEdgeType;
      metadata_json?: string | null;
    }>;
    deleted_paths?: string[];
    /** When the indexed changes happened (ms). Memories created after it stay fresh (#39). */
    changed_at?: number;
    /** Session/task that made the changes; their own memories stay fresh (#39). */
    session_id?: string;
    task_id?: string;
  }): Promise<{
    upserted_nodes: number;
    skipped_unchanged: number;
    upserted_edges: number;
    deleted_nodes: number;
    stale_memories_marked: number;
    vector_indexed: number;
    /** File nodes still waiting for an embedding (processed by the DO alarm in batches). */
    vector_pending: number;
    /** File nodes the code-map vector policy/budget leaves to lexical search only (#17). */
    vector_skipped: number;
    vector_policy: { mode: string; budget: number };
    vector_errors?: string[];
  }> {
    const projectId = this.ensureProjectId(input.projectId);
    const now = Date.now();

    const changedFileNodes: CodeNodeRecord[] = [];
    /** Files the map did not have yet are news to the map, not a change of what somebody wrote down about them. */
    const known = new Set<string>();
    const changedFilePaths: string[] = [];
    const changedFromNodes = new Set<string>();
    const unchangedNodes = new Set<string>();
    let upsertedNodes = 0;
    let skippedUnchanged = 0;

    for (const n of input.nodes) {
      const normPath =
        n.node_type === "file" ? normalizeRepoPath(n.path_or_name) : n.path_or_name.trim();
      const existing = this.ctx.storage.sql
        .exec<CodeNodeRecord>("SELECT * FROM code_nodes WHERE node_id = ?", n.node_id)
        .toArray()[0];

      if (
        existing &&
        n.content_hash &&
        existing.content_hash &&
        existing.content_hash === n.content_hash
      ) {
        skippedUnchanged++;
        unchangedNodes.add(n.node_id);
        continue;
      }

      // Summaries come from comments and docs in the code, and a key can sit there too.
      const summary = n.summary ? redactSecrets(n.summary) : null;
      const exportsJson = n.exports ? JSON.stringify(n.exports) : null;
      // A changed node always goes back to "pending" so its vector is (re)built, independent of
      // content_hash; a failed embedding is retried by the alarm queue (#16).
      this.ctx.storage.sql.exec(
        `INSERT INTO code_nodes (node_id, node_type, path_or_name, content_hash, summary, exports_json, updated_at,
                                 vector_indexed, vector_attempts, vector_next_retry_at, vector_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL)
         ON CONFLICT(node_id) DO UPDATE SET
           node_type = excluded.node_type,
           path_or_name = excluded.path_or_name,
           content_hash = excluded.content_hash,
           summary = excluded.summary,
           exports_json = excluded.exports_json,
           updated_at = excluded.updated_at,
           vector_indexed = excluded.vector_indexed,
           vector_attempts = 0,
           vector_next_retry_at = 0,
           vector_error = NULL`,
        n.node_id,
        n.node_type,
        normPath,
        n.content_hash ?? null,
        summary,
        exportsJson,
        now,
        n.node_type === "file" ? 0 : 3
      );

      upsertedNodes++;
      if (existing) known.add(normPath);
      changedFromNodes.add(n.node_id);

      if (n.node_type === "file") {
        changedFilePaths.push(normPath);
        changedFileNodes.push({
          node_id: n.node_id,
          node_type: n.node_type,
          path_or_name: normPath,
          content_hash: n.content_hash ?? null,
          summary,
          exports_json: exportsJson,
          updated_at: now
        });
      }
    }

    // Outgoing edges of changed files become the ones sent; only the difference is written (each row
    // costs three with its indexes, and an edited file mostly keeps its imports).
    const edgeKey = (e: { from_node: string; to_node: string; edge_type: string }) => JSON.stringify([e.from_node, e.to_node, e.edge_type]);
    const sent = new Set(input.edges.map(edgeKey));
    for (const fromId of changedFromNodes) {
      const old = this.ctx.storage.sql
        .exec<{ from_node: string; to_node: string; edge_type: string }>("SELECT from_node, to_node, edge_type FROM code_edges WHERE from_node = ?", fromId)
        .toArray();
      for (const e of old) {
        if (sent.has(edgeKey(e))) continue;
        this.ctx.storage.sql.exec("DELETE FROM code_edges WHERE from_node = ? AND to_node = ? AND edge_type = ?", e.from_node, e.to_node, e.edge_type);
      }
    }

    let upsertedEdges = 0;
    for (const e of input.edges) {
      if (unchangedNodes.has(e.from_node)) continue; // same content, same edges
      this.ctx.storage.sql.exec(
        `INSERT INTO code_edges (from_node, to_node, edge_type, metadata_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(from_node, to_node, edge_type) DO UPDATE SET metadata_json = excluded.metadata_json
         WHERE metadata_json IS NOT excluded.metadata_json`,
        e.from_node,
        e.to_node,
        e.edge_type,
        e.metadata_json ?? null
      );
      upsertedEdges++;
    }

    const deletedNodeIds: string[] = [];
    const deletedPaths = (input.deleted_paths ?? []).map(normalizeRepoPath).filter(Boolean);
    for (const delPath of deletedPaths) {
      const nodeId = `file:${delPath}`;
      this.ctx.storage.sql.exec(
        "DELETE FROM code_edges WHERE from_node = ? OR to_node = ?",
        nodeId,
        nodeId
      );
      this.ctx.storage.sql.exec("DELETE FROM code_nodes WHERE node_id = ?", nodeId);
      deletedNodeIds.push(nodeId);
    }

    const staleMarked = this.markStaleMemoriesForFiles(
      [...changedFilePaths.filter((f) => known.has(f)), ...deletedPaths],
      say("Kod grafı güncellendi; ilişkili dosya değişti veya silindi.", "The code graph was updated; a related file changed or was deleted."),
      { changed_at: input.changed_at, actor_ids: [input.session_id, input.task_id] }
    );

    if (deletedNodeIds.length > 0) {
      enqueueVectorDeletions(
        this.ctx.storage.sql,
        deletedNodeIds.map((nid) => makeCodeMapVectorId(projectId, nid)),
        now
      );
    }

    // Small syncs (hook / post-land incremental) embed inline in one batched AI call; big ones
    // (initial index) only write SQLite here and leave embedding to the alarm queue, so one
    // request never does hundreds of AI calls (#17).
    const inline = changedFileNodes.length <= VECTOR_INLINE_MAX_ITEMS;
    const q = await this.runVectorQueue(
      inline
        ? { nodeIds: changedFileNodes.map((n) => n.node_id), maxItems: VECTOR_INLINE_MAX_ITEMS }
        : { maxItems: 0 }
    );
    await this.scheduleVectorWork();
    const coverage = codeMapVectorCoverage(this.ctx.storage.sql);
    const policy = readCodeMapVectorPolicy(this.env);

    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "code_graph_synced",
      timestamp: now
    });

    return {
      upserted_nodes: upsertedNodes,
      skipped_unchanged: skippedUnchanged,
      upserted_edges: upsertedEdges,
      deleted_nodes: deletedNodeIds.length,
      stale_memories_marked: staleMarked,
      vector_indexed: q.indexed_node_ids.length,
      vector_pending: coverage.pending,
      vector_skipped: coverage.skipped,
      vector_policy: policy,
      ...(q.errors.length > 0 ? { vector_errors: q.errors.slice(0, 5) } : {})
    };
  }

  /**
   * Impact radius by an indexed SQL BFS (#28): each hop reads only the edges of the current
   * frontier through idx_code_edges_from / idx_code_edges_to, never the whole graph.
   * - Hub nodes (degree > hub_degree_threshold, e.g. a `users` table or a utils file imported
   *   everywhere) are reported but not expanded, so hop 2 doesn't explode.
   * - At most max_nodes neighbours are collected; only max_edges edges are returned
   *   (edge_count gives the real number).
   */
  /** The first of these that is a file of the code map. */
  async knownFile(input: { projectId: string; paths: string[] }): Promise<string | null> {
    this.ensureProjectId(input.projectId);
    return input.paths.find((p) => this.ctx.storage.sql.exec("SELECT 1 FROM code_nodes WHERE node_id = ?", `file:${p}`).toArray().length > 0) ?? null;
  }

  async getImpactRadius(input: {
    projectId: string;
    file_path: string;
    depth?: number;
    hub_degree_threshold?: number;
    max_nodes?: number;
    max_edges?: number;
  }): Promise<ImpactRadiusResultBounded> {
    this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    const normFile = normalizeRepoPath(input.file_path);
    const maxDepth = Math.min(Math.max(input.depth ?? 2, 1), 2);
    const hubThreshold = Math.max(input.hub_degree_threshold ?? IMPACT_HUB_DEGREE_THRESHOLD, 1);
    const maxNodes = Math.min(Math.max(input.max_nodes ?? IMPACT_MAX_NODES, 1), 1000);
    const maxEdges = Math.min(Math.max(input.max_edges ?? IMPACT_MAX_EDGES, 0), 500);
    const startNodeId = `file:${normFile}`;

    const visited = new Set<string>([startNodeId]);
    let frontier: string[] = [startNodeId];
    const hopOf = new Map<string, number>();
    const collectedEdges: CodeEdgeRecord[] = [];
    let edgeCount = 0;
    let truncated = false;
    const hubsNotExpanded: string[] = [];
    const perQueryLimit = maxNodes * 4;

    const degreeAbove = (nodeId: string): boolean => {
      const row = sql
        .exec<{ deg: number }>(
          `SELECT
             (SELECT COUNT(*) FROM (SELECT 1 FROM code_edges WHERE from_node = ? LIMIT ?)) +
             (SELECT COUNT(*) FROM (SELECT 1 FROM code_edges WHERE to_node = ? LIMIT ?)) AS deg`,
          nodeId,
          hubThreshold + 1,
          nodeId,
          hubThreshold + 1
        )
        .one();
      return row.deg > hubThreshold;
    };

    for (let hop = 1; hop <= maxDepth && frontier.length > 0 && !truncated; hop++) {
      const nextFrontier: string[] = [];
      for (let i = 0; i < frontier.length && !truncated; i += IMPACT_SQL_IN_CHUNK) {
        const part = frontier.slice(i, i + IMPACT_SQL_IN_CHUNK);
        const marks = part.map(() => "?").join(", ");
        const edges = [
          ...sql
            .exec<CodeEdgeRecord>(`SELECT * FROM code_edges WHERE from_node IN (${marks}) LIMIT ?`, ...part, perQueryLimit)
            .toArray(),
          ...sql
            .exec<CodeEdgeRecord>(`SELECT * FROM code_edges WHERE to_node IN (${marks}) LIMIT ?`, ...part, perQueryLimit)
            .toArray()
        ];
        const frontierSet = new Set(part);
        for (const edge of edges) {
          let neighbor: string | null = null;
          if (frontierSet.has(edge.from_node) && !visited.has(edge.to_node)) neighbor = edge.to_node;
          else if (frontierSet.has(edge.to_node) && !visited.has(edge.from_node)) neighbor = edge.from_node;
          if (!neighbor) continue;
          if (visited.size - 1 >= maxNodes) {
            truncated = true;
            break;
          }
          edgeCount++;
          if (collectedEdges.length < maxEdges) collectedEdges.push(edge);
          visited.add(neighbor);
          hopOf.set(neighbor, hop);
          if (hop < maxDepth) {
            if (degreeAbove(neighbor)) hubsNotExpanded.push(neighbor);
            else nextFrontier.push(neighbor);
          }
        }
      }
      frontier = nextFrontier;
    }

    // Labels for the (bounded) set of discovered nodes only.
    const discovered = Array.from(hopOf.keys());
    const nodeMap = new Map<string, { node_type: string; path_or_name: string }>();
    for (let i = 0; i < discovered.length; i += IMPACT_SQL_IN_CHUNK) {
      const part = discovered.slice(i, i + IMPACT_SQL_IN_CHUNK);
      for (const n of sql
        .exec<{ node_id: string; node_type: string; path_or_name: string }>(
          `SELECT node_id, node_type, path_or_name FROM code_nodes WHERE node_id IN (${part.map(() => "?").join(", ")})`,
          ...part
        )
        .toArray()) {
        nodeMap.set(n.node_id, n);
      }
    }

    const directNeighbors = new Set<string>();
    const transitiveNeighbors = new Set<string>();
    const sharedTables = new Set<string>();
    const sharedEndpoints = new Set<string>();
    const flows = new Set<string>();
    for (const [neighbor, hop] of hopOf) {
      const nodeRec = nodeMap.get(neighbor);
      const label = nodeRec?.path_or_name ?? neighbor.replace(/^[a-z]+:/, "");
      if (neighbor.startsWith("table:") || nodeRec?.node_type === "table") {
        sharedTables.add(label);
      } else if (neighbor.startsWith("endpoint:") || nodeRec?.node_type === "endpoint") {
        sharedEndpoints.add(label);
      } else if (neighbor.startsWith("flow:") || nodeRec?.node_type === "flow") {
        flows.add(label);
      } else if (neighbor.startsWith("file:") || nodeRec?.node_type === "file") {
        if (hop === 1) directNeighbors.add(label);
        else transitiveNeighbors.add(label);
      }
    }

    // Also include matching `.agent-brain.json` configured flows
    const cfg = this.getStoredConfig();
    for (const fl of cfg?.flows ?? []) {
      if (flowMatchesFile(fl, normFile)) {
        flows.add(fl.id);
      }
    }

    return {
      file_path: normFile,
      depth: maxDepth,
      direct_neighbors: Array.from(directNeighbors).sort(),
      transitive_neighbors: Array.from(transitiveNeighbors).sort(),
      shared_tables: Array.from(sharedTables).sort(),
      shared_endpoints: Array.from(sharedEndpoints).sort(),
      flows: Array.from(flows).sort(),
      edges: collectedEdges,
      edge_count: edgeCount,
      edges_truncated: edgeCount > collectedEdges.length,
      truncated,
      hubs_not_expanded: hubsNotExpanded.map((id) => nodeMap.get(id)?.path_or_name ?? id).sort()
    };
  }

  async searchCodeMapWithMode(input: {
    projectId: string;
    query: string;
    limit?: number;
  }): Promise<{
    items: CodeMapSearchResult[];
    search_mode: SearchMode;
    search_reason?: string;
    vector_coverage: VectorCoverage;
  }> {
    const projectId = this.ensureProjectId(input.projectId);
    const limit = Math.min(Math.max(input.limit ?? 8, 1), 25);
    const sql = this.ctx.storage.sql;

    const coverage = codeMapVectorCoverage(sql);
    if (sql.exec("SELECT 1 FROM code_nodes LIMIT 1").toArray().length === 0) {
      return { items: [], search_mode: "lexical_fallback", search_reason: "empty_code_map", vector_coverage: coverage };
    }

    // Fixed candidate depth: the ranking of the top results must not depend on how many the
    // caller asked for (limit 10 and limit 25 used to fuse different lists and disagree).
    const pool = SEARCH_CANDIDATE_POOL;
    const lexHits = input.query.trim() ? searchLexical(sql, "code_fts", input.query, pool) : [];
    const phraseHits = input.query.trim() ? searchPhrase(sql, "code_fts", input.query, pool) : [];
    const outcome = input.query.trim()
      // Pending files keep the vector of their previous version until re-embedded (an upsert
      // replaces it, nothing deletes it first), so a big re-index does not switch search to
      // lexical-only for days while the daily embed budget works through the queue.
      ? await queryVectorsByKind(this.env, projectId, "code_map", input.query, pool, coverage.indexed + coverage.pending)
      : { matches: [], search_mode: "lexical_fallback" as SearchMode, search_reason: "empty_query" };
    const vectorIds = outcome.matches
      .map((m) => (typeof m.metadata?.nodeId === "string" ? m.metadata.nodeId : null))
      .filter((id): id is string => id !== null);

    const rows = new Map<string, CodeNodeRecord>();
    const byRowid = new Map<number, string>();
    const lexRowids = [...new Set([...lexHits, ...phraseHits].map((h) => h.rowid))];
    for (let i = 0; i < lexRowids.length; i += 90) {
      const part = lexRowids.slice(i, i + 90);
      for (const row of sql
        .exec<CodeNodeRecord & { _rowid: number }>(
          `SELECT rowid AS _rowid, * FROM code_nodes WHERE rowid IN (${part.map(() => "?").join(",")})`,
          ...part
        )
        .toArray()) {
        const { _rowid, ...node } = row;
        byRowid.set(Number(_rowid), node.node_id);
        rows.set(node.node_id, node as CodeNodeRecord);
      }
    }
    const missing = vectorIds.filter((id) => !rows.has(id));
    for (let i = 0; i < missing.length; i += 90) {
      const part = missing.slice(i, i + 90);
      for (const row of sql
        .exec<CodeNodeRecord>(`SELECT * FROM code_nodes WHERE node_id IN (${part.map(() => "?").join(",")})`, ...part)
        .toArray()) {
        rows.set(row.node_id, row);
      }
    }

    const lexicalList = lexHits.map((h) => byRowid.get(h.rowid)).filter((id): id is string => !!id && rows.has(id));
    const vectorList = vectorIds.filter((id) => rows.has(id));
    const phraseList = phraseHits.map((h) => byRowid.get(h.rowid)).filter((id): id is string => !!id && rows.has(id));
    const found = fuseSearchLists([vectorList, lexicalList], [phraseList]).scores;
    const declared = rankByDeclaredTerms(
      input.query,
      Array.from(found.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([id]) => ({ id, summary: rows.get(id)!.summary }))
    );
    const { scores: fused, best } = fuseSearchLists([vectorList, lexicalList], [phraseList, declared]);

    const items = Array.from(fused.entries())
      .map(([id, s]) => {
        const node = rows.get(id)!;
        return { node, score: Math.round((s / best) * pathPrior(node, input.query) * 1000) / 1000 };
      })
      .sort((a, b) => b.score - a.score || b.node.updated_at - a.node.updated_at)
      .filter(firstOfVersionedName())
      .slice(0, limit)
      .map(({ node, score }) => {
        let exportsList: string[] = [];
        if (node.exports_json) {
          try {
            exportsList = JSON.parse(node.exports_json) as string[];
          } catch {
            exportsList = [];
          }
        }
        return {
          node_id: node.node_id,
          node_type: node.node_type,
          path_or_name: node.path_or_name,
          summary: node.summary,
          exports: exportsList,
          score
        };
      });
    return {
      items,
      search_mode: outcome.search_mode,
      ...(outcome.search_reason ? { search_reason: outcome.search_reason } : {}),
      vector_coverage: coverage
    };
  }

  async listCodeMapFiles(input: { projectId: string }): Promise<string[]> {
    this.ensureProjectId(input.projectId);
    return this.ctx.storage.sql
      .exec<{ p: string }>("SELECT path_or_name AS p FROM code_nodes WHERE node_type = 'file'")
      .toArray()
      .map((r) => r.p);
  }

  /** Backward-compatible array form; every item carries search_mode / search_reason. */
  async searchCodeMap(input: {
    projectId: string;
    query: string;
    limit?: number;
  }): Promise<Array<CodeMapSearchResult & { search_mode: SearchMode; search_reason?: string }>> {
    const res = await this.searchCodeMapWithMode(input);
    return res.items.map((item) => ({
      ...item,
      search_mode: res.search_mode,
      ...(res.search_reason ? { search_reason: res.search_reason } : {})
    }));
  }

  /**
   * #48: non-file nodes (table, endpoint, flow, ...) exist only through their edges. When the
   * files that referenced them are deleted or re-synced without the reference, they are left with
   * no edge at all; the alarm removes them in bounded batches. Nodes touched within
   * ORPHAN_NODE_GRACE_MS are kept so an in-flight chunked sync is never raced.
   */
  protected pruneOrphanCodeNodes(
    now: number = Date.now(),
    limit: number = ORPHAN_NODE_PRUNE_BATCH
  ): number {
    const orphans = this.ctx.storage.sql
      .exec<{ node_id: string; vector_indexed: number }>(
        `SELECT n.node_id, n.vector_indexed FROM code_nodes n
         WHERE n.node_type != 'file' AND n.updated_at < ?
           AND NOT EXISTS (SELECT 1 FROM code_edges e WHERE e.from_node = n.node_id)
           AND NOT EXISTS (SELECT 1 FROM code_edges e WHERE e.to_node = n.node_id)
         LIMIT ?`,
        now - ORPHAN_NODE_GRACE_MS,
        limit
      )
      .toArray();
    if (orphans.length === 0) return 0;
    for (const o of orphans) {
      this.ctx.storage.sql.exec("DELETE FROM code_nodes WHERE node_id = ?", o.node_id);
    }
    // Non-file nodes normally have no vector (state 3); delete any a legacy deployment made.
    const withVector = orphans.filter((o) => Number(o.vector_indexed) === 1);
    if (withVector.length > 0) {
      const projectId = this.getMeta("project_id") ?? "default";
      enqueueVectorDeletions(
        this.ctx.storage.sql,
        withVector.map((o) => makeCodeMapVectorId(projectId, o.node_id)),
        now
      );
    }
    return orphans.length;
  }
}
