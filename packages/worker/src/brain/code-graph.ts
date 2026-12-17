import { BrainWake } from "./wake.js";
import {
  type CodeEdgeRecord,
  type CodeEdgeType,
  type CodeMapSearchResult,
  type CodeNodeRecord,
  type CodeNodeType,
  type ImpactRadiusResult,
  matchGlob,
  normalizeRepoPath
} from "@agent-brain/shared";
import {
  type SearchMode,
  makeCodeMapVectorId,
  queryVectorsByKind,
  rankCodeNodesLexically
} from "../memory/vector.js";
import {
  type VectorCoverage,
  VECTOR_INLINE_MAX_ITEMS,
  codeMapVectorCoverage,
  enqueueVectorDeletions,
  readCodeMapVectorPolicy
} from "../memory/vector-queue.js";

export class BrainCodeGraph extends BrainWake {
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
    const changedFilePaths: string[] = [];
    const changedFromNodes = new Set<string>();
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
        continue;
      }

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
        n.summary ?? null,
        exportsJson,
        now,
        n.node_type === "file" ? 0 : 3
      );

      upsertedNodes++;
      changedFromNodes.add(n.node_id);

      if (n.node_type === "file") {
        changedFilePaths.push(normPath);
        changedFileNodes.push({
          node_id: n.node_id,
          node_type: n.node_type,
          path_or_name: normPath,
          content_hash: n.content_hash ?? null,
          summary: n.summary ?? null,
          exports_json: exportsJson,
          updated_at: now
        });
      }
    }

    // Replace outgoing edges for changed file nodes
    for (const fromId of changedFromNodes) {
      this.ctx.storage.sql.exec("DELETE FROM code_edges WHERE from_node = ?", fromId);
    }

    let upsertedEdges = 0;
    for (const e of input.edges) {
      this.ctx.storage.sql.exec(
        `INSERT INTO code_edges (from_node, to_node, edge_type, metadata_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(from_node, to_node, edge_type) DO UPDATE SET metadata_json = excluded.metadata_json`,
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
      [...changedFilePaths, ...deletedPaths],
      "Kod grafı güncellendi; ilişkili dosya değişti veya silindi."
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

  async getImpactRadius(input: {
    projectId: string;
    file_path: string;
    depth?: number;
  }): Promise<ImpactRadiusResult> {
    this.ensureProjectId(input.projectId);
    const normFile = normalizeRepoPath(input.file_path);
    const maxDepth = Math.min(Math.max(input.depth ?? 2, 1), 2);
    const startNodeId = `file:${normFile}`;

    const allEdges = this.ctx.storage.sql
      .exec<CodeEdgeRecord>("SELECT * FROM code_edges")
      .toArray();
    const allNodes = this.ctx.storage.sql
      .exec<CodeNodeRecord>("SELECT * FROM code_nodes")
      .toArray();
    const nodeMap = new Map(allNodes.map((n) => [n.node_id, n]));

    const visited = new Set<string>([startNodeId]);
    let frontier = new Set<string>([startNodeId]);
    const directNeighbors = new Set<string>();
    const transitiveNeighbors = new Set<string>();
    const sharedTables = new Set<string>();
    const sharedEndpoints = new Set<string>();
    const flows = new Set<string>();
    const collectedEdges: CodeEdgeRecord[] = [];

    for (let hop = 1; hop <= maxDepth; hop++) {
      const nextFrontier = new Set<string>();
      for (const edge of allEdges) {
        let neighbor: string | null = null;
        if (frontier.has(edge.from_node) && !visited.has(edge.to_node)) {
          neighbor = edge.to_node;
        } else if (frontier.has(edge.to_node) && !visited.has(edge.from_node)) {
          neighbor = edge.from_node;
        }
        if (!neighbor) continue;

        collectedEdges.push(edge);
        visited.add(neighbor);
        nextFrontier.add(neighbor);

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
      frontier = nextFrontier;
      if (frontier.size === 0) break;
    }

    // Also include matching `.agent-brain.json` configured flows
    const cfg = this.getStoredConfig();
    for (const fl of cfg?.flows ?? []) {
      if (fl.paths.some((p) => matchGlob(p, normFile))) {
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
      edges: collectedEdges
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

    const nodes = this.ctx.storage.sql
      .exec<CodeNodeRecord & { vector_indexed: number }>("SELECT * FROM code_nodes ORDER BY updated_at DESC")
      .toArray();
    const coverage = codeMapVectorCoverage(this.ctx.storage.sql);
    if (nodes.length === 0) {
      return { items: [], search_mode: "lexical_fallback", search_reason: "empty_code_map", vector_coverage: coverage };
    }

    const byVectorId = new Map<string, CodeNodeRecord>();
    for (const n of nodes) {
      if (n.vector_indexed === 1) byVectorId.set(makeCodeMapVectorId(projectId, n.node_id), n);
    }
    const outcome = await queryVectorsByKind(
      this.env,
      projectId,
      "code_map",
      input.query,
      Math.max(limit * 2, 10),
      coverage.indexed
    );
    const lexMatches = rankCodeNodesLexically(nodes, input.query, limit);

    const merged = new Map<string, { node: CodeNodeRecord; score: number }>();
    for (const vm of outcome.matches) {
      const node = byVectorId.get(vm.id);
      if (node) merged.set(node.node_id, { node, score: vm.score });
    }
    for (const lm of lexMatches) {
      const existing = merged.get(lm.node.node_id);
      if (existing) existing.score = Math.max(existing.score, lm.score);
      else merged.set(lm.node.node_id, lm);
    }

    const items = Array.from(merged.values())
      .sort((a, b) => b.score - a.score)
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
}
