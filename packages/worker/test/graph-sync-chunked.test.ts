// #17: the CLI sends the code graph in chunks of whole files (packages/cli/src/indexer.ts
// buildGraphSyncChunks). This checks, against the real Durable Object and HTTP route, the worker
// semantics the chunking relies on: chunked == one request, re-sending a chunk is idempotent,
// deleted_paths once is enough, and the "implements" edge type (#6) is accepted.
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ProjectBrainDO } from "../src/brain-do.js";

const API_HEADERS = {
  Authorization: "Bearer test-brain-secret-key",
  "Content-Type": "application/json"
};

type Node = { node_id: string; node_type: string; path_or_name: string; content_hash?: string };
type Edge = { from_node: string; to_node: string; edge_type: string };

function fileGraph(): { files: Array<{ node: Node; extra: Node[]; edges: Edge[] }> } {
  const files = [];
  for (let i = 0; i < 9; i++) {
    const id = `file:src/m${i}.ts`;
    const extra: Node[] = [{ node_id: `table:t${i % 2}`, node_type: "table", path_or_name: `t${i % 2}` }];
    const edges: Edge[] = [{ from_node: id, to_node: `table:t${i % 2}`, edge_type: "touches_table" }];
    if (i > 0) edges.push({ from_node: id, to_node: `file:src/m${i - 1}.ts`, edge_type: "imports" });
    files.push({ node: { node_id: id, node_type: "file", path_or_name: `src/m${i}.ts`, content_hash: `h${i}` }, extra, edges });
  }
  const fnId = "file:supabase/functions/odeme/index.ts";
  files.push({
    node: { node_id: fnId, node_type: "file", path_or_name: "supabase/functions/odeme/index.ts", content_hash: "hf" },
    extra: [{ node_id: "endpoint:functions/odeme", node_type: "endpoint", path_or_name: "functions/odeme" }],
    edges: [{ from_node: fnId, to_node: "endpoint:functions/odeme", edge_type: "implements" }]
  });
  return { files };
}

async function post(project: string, body: unknown): Promise<Response> {
  return exports.default.fetch(`http://example.com/api/${project}/graph/sync`, {
    method: "POST",
    headers: API_HEADERS,
    body: JSON.stringify(body)
  });
}

async function snapshot(project: string): Promise<{ nodes: string[]; edges: string[] }> {
  const stub = env.PROJECT_BRAIN.getByName(project);
  let out = { nodes: [] as string[], edges: [] as string[] };
  await runInDurableObject(stub, async (_i: ProjectBrainDO, state) => {
    out = {
      nodes: state.storage.sql
        .exec<{ node_id: string; content_hash: string | null }>("SELECT node_id, content_hash FROM code_nodes")
        .toArray()
        .map((r) => `${r.node_id}@${r.content_hash ?? ""}`)
        .sort(),
      edges: state.storage.sql
        .exec<Edge>("SELECT from_node, to_node, edge_type FROM code_edges")
        .toArray()
        .map((r) => `${r.from_node}|${r.to_node}|${r.edge_type}`)
        .sort()
    };
  });
  return out;
}

describe("graph/sync in chunks (#17)", () => {
  it("chunked whole-file requests (with a re-sent chunk) equal one request; implements accepted", async () => {
    const { files } = fileGraph();
    const all = {
      nodes: files.flatMap((f) => [f.node, ...f.extra]),
      edges: files.flatMap((f) => f.edges),
      deleted_paths: [] as string[]
    };
    const one = await post("chunk-single", all);
    expect(one.status).toBe(200);

    const chunks = [files.slice(0, 4), files.slice(4, 8), files.slice(8)].map((part, i) => ({
      nodes: part.flatMap((f) => [f.node, ...f.extra]),
      edges: part.flatMap((f) => f.edges),
      deleted_paths: i === 0 ? ["src/hic-yoktu.ts"] : []
    }));
    for (const c of chunks) expect((await post("chunk-multi", c)).status).toBe(200);
    const again = await post("chunk-multi", chunks[1]); // response lost -> CLI re-sends
    expect(again.status).toBe(200);
    const againJson = await again.json<{ skipped_unchanged: number }>();
    expect(againJson.skipped_unchanged).toBe(4);

    const a = await snapshot("chunk-single");
    const b = await snapshot("chunk-multi");
    expect(b).toEqual(a);
    expect(b.edges).toContain("file:supabase/functions/odeme/index.ts|endpoint:functions/odeme|implements");

    // one changed file later: only its outgoing edges are replaced; deletion sent once
    const changed = {
      nodes: [{ ...files[3]!.node, content_hash: "h3b" }],
      edges: [{ from_node: "file:src/m3.ts", to_node: "file:src/m0.ts", edge_type: "imports" }],
      deleted_paths: ["src/m8.ts"]
    };
    expect((await post("chunk-multi", changed)).status).toBe(200);
    const c = await snapshot("chunk-multi");
    expect(c.edges).toContain("file:src/m3.ts|file:src/m0.ts|imports");
    expect(c.edges).not.toContain("file:src/m3.ts|file:src/m2.ts|imports");
    expect(c.edges).not.toContain("file:src/m3.ts|table:t1|touches_table");
    expect(c.edges).toContain("file:src/m4.ts|file:src/m3.ts|imports");
    expect(c.nodes.some((n) => n.startsWith("file:src/m8.ts@"))).toBe(false);
    expect(c.edges.some((e) => e.includes("src/m8.ts"))).toBe(false);
  });
});
