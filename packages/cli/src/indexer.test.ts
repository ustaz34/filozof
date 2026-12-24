import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import http from "node:http";
import { AgentBrainApiError, BrainClient } from "./client.js";
import {
  applySentChunk,
  buildGraphSyncChunks,
  type GraphSyncChunk,
  GraphSyncError,
  type GraphSyncResponse,
  importsOfFiles,
  initialProgressCache,
  isRetryableSyncError,
  listRepoFiles,
  type ScannedEdge,
  type ScannedNode,
  scanProjectCodeGraph,
  sendGraphSyncChunks
} from "./indexer.js";

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(root: string, rel: string, content: string | Buffer): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com"
    }
  });
}

function initRepo(dir: string): void {
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "core.autocrlf", "false"]);
}

describe("indexer — #5 dosya listesi git'ten gelir", () => {
  it("honours .gitignore, skips nested worktrees, deleted files and the local cache", () => {
    const dir = makeTmpDir("ab-idx-git-");
    try {
      initRepo(dir);
      write(dir, ".gitignore", "dist-admin\n*.local\n");
      write(dir, "src/a.ts", "export const a = 1;\n");
      write(dir, "src/gone.ts", "export const g = 1;\n");
      write(dir, "src/örnek dosya.ts", "export const o = 1;\n");
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-qm", "init"]);
      // ignored build output, untracked new file, deleted tracked file, local cache, nested worktree
      write(dir, "dist-admin/bundle.js", "console.log(1);\n");
      write(dir, "src/new.ts", "export const n = 1;\n");
      fs.rmSync(path.join(dir, "src/gone.ts"));
      write(dir, ".agent-brain-local/x.ts", "export const cache = 1;\n");
      git(dir, ["worktree", "add", "-q", ".claude/worktrees/wt1"]);

      const listed = listRepoFiles(dir);
      assert.equal(listed.source, "git");
      assert.deepEqual(listed.files, [".gitignore", "src/a.ts", "src/new.ts", "src/örnek dosya.ts"]);

      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      const fileNodes = scan.nodes.filter((n) => n.node_type === "file").map((n) => n.path_or_name);
      assert.deepEqual(fileNodes.sort(), ["src/a.ts", "src/new.ts", "src/örnek dosya.ts"]);
      assert.equal(scan.file_source, "git");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the directory walker outside a git repository", () => {
    const dir = makeTmpDir("ab-idx-walk-");
    try {
      write(dir, "src/a.ts", "export const a = 1;\n");
      write(dir, "node_modules/x/index.js", "module.exports = 1;\n");
      write(dir, ".agent-brain-local/c.ts", "export const c = 1;\n");
      const listed = listRepoFiles(dir);
      assert.equal(listed.source, "walk");
      assert.deepEqual(listed.files, ["src/a.ts"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("indexer — #14 CRLF/BOM ve sürüm özetin parçası", () => {
  it("produces the same content_hash for LF, CRLF and BOM+CRLF checkouts", () => {
    const hashes: string[] = [];
    for (const variant of ["lf", "crlf", "bom"]) {
      const dir = makeTmpDir(`ab-idx-eol-${variant}-`);
      try {
        const lf = 'import { b } from "./b";\nexport const a = b + 1;\n';
        const text = variant === "lf" ? lf : lf.replace(/\n/g, "\r\n");
        write(dir, "src/a.ts", variant === "bom" ? `\uFEFF${text}` : text);
        write(dir, "src/b.ts", "export const b = 1;\n");
        const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
        const node = scan.nodes.find((n) => n.node_id === "file:src/a.ts");
        assert.ok(node?.content_hash);
        hashes.push(node.content_hash);
        assert.ok(
          scan.edges.some((e) => e.from_node === "file:src/a.ts" && e.to_node === "file:src/b.ts")
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    assert.equal(new Set(hashes).size, 1);
  });

  it("streams CRLF split across read chunks correctly", () => {
    const dir = makeTmpDir("ab-idx-eol-chunk-");
    try {
      // 1 MiB read buffer: put a CRLF exactly on the chunk boundary
      const pad = "x".repeat(1024 * 1024 - 1);
      write(dir, "a.sql", `${pad}\r\nCREATE TABLE t1 (id int);\r\n`);
      write(dir, "b.sql", `${pad}\nCREATE TABLE t1 (id int);\n`);
      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      const a = scan.nodes.find((n) => n.node_id === "file:a.sql");
      const b = scan.nodes.find((n) => n.node_id === "file:b.sql");
      assert.ok(a?.content_hash);
      assert.equal(a.content_hash, b?.content_hash);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("indexer — #7 büyük dosyalar sessizce atlanmaz", () => {
  it("keeps nodes for files over 512 KB and analyses a bounded head of huge files", async () => {
    const { ANALYZE_HEAD_BYTES } = await import("./indexer.js");
    const dir = makeTmpDir("ab-idx-big-");
    try {
      write(dir, "src/dep.ts", "export const d = 1;\n");
      // ~1 MB generated types file: imports at the top must still be seen
      write(
        dir,
        "src/types/supabase.ts",
        `import { d } from "../dep";\nexport type Json = string;\n${"// filler line\n".repeat(70000)}`
      );
      // larger than the analysis head: DDL in the head is indexed, the tail is not
      write(
        dir,
        "supabase/migrations/1_big.sql",
        `CREATE TABLE head_table (id int);\n${"-- x\n".repeat(Math.ceil(ANALYZE_HEAD_BYTES / 5) + 10)}CREATE TABLE tail_table (id int);\n`
      );
      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      assert.ok(scan.nodes.some((n) => n.node_id === "file:src/types/supabase.ts"));
      assert.ok(
        scan.edges.some(
          (e) => e.from_node === "file:src/types/supabase.ts" && e.to_node === "file:src/dep.ts"
        )
      );
      const big = scan.nodes.find((n) => n.node_id === "file:supabase/migrations/1_big.sql");
      assert.ok(big);
      assert.match(big.summary ?? "", /büyük dosya/);
      assert.ok(scan.edges.some((e) => e.to_node === "table:head_table"));
      assert.ok(!scan.edges.some((e) => e.to_node === "table:tail_table"));
      assert.deepEqual(scan.large_files.sort(), ["src/types/supabase.ts", "supabase/migrations/1_big.sql"]);
      assert.deepEqual(scan.truncated_files, ["supabase/migrations/1_big.sql"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("indexer — #14 eski önbellekten yükseltme", () => {
  it("re-sends every file exactly once after the indexer version changes", async () => {
    const crypto = await import("node:crypto");
    const dir = makeTmpDir("ab-idx-ver-");
    try {
      const content = "export const a = 1;\n";
      write(dir, "src/a.ts", content);
      // cache written by the old indexer: plain sha256 of the raw text
      const legacy = { "src/a.ts": crypto.createHash("sha256").update(content).digest("hex").slice(0, 16) };
      const first = scanProjectCodeGraph({ cwd: dir, config: null, previousCache: legacy });
      assert.equal(first.changed_files, 1);
      const second = scanProjectCodeGraph({ cwd: dir, config: null, previousCache: first.next_cache });
      assert.equal(second.changed_files, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function edgeSet(scan: { edges: Array<{ from_node: string; to_node: string; edge_type: string }> }): Set<string> {
  return new Set(scan.edges.map((e) => `${e.from_node} -> ${e.to_node} [${e.edge_type}]`));
}

describe("indexer — #4 içe aktarma kapsamı", () => {
  it("resolves tsconfig paths (via extends), dynamic/side-effect/re-export/require/template imports", () => {
    const dir = makeTmpDir("ab-idx-imp-");
    try {
      write(
        dir,
        "tsconfig.base.json",
        `{
  // JSONC: comments and trailing commas are allowed
  "compilerOptions": { "paths": { "@/*": ["./src/*"], }, },
}`
      );
      write(dir, "tsconfig.json", `{ "extends": "./tsconfig.base", "compilerOptions": { "strict": true } }`);
      write(
        dir,
        "src/pages/Home.tsx",
        [
          'import "./side";',
          "const q = 1;",
          'import { Button } from "@/components/Button";',
          'import "@/styles/global.css";',
          'const Lazy = React.lazy(() => import("@/pages/Lazy"));',
          "const Tpl = () => import(`./Tpl`);",
          "const Dyn = (n: string) => import(`./dyn/${n}`);",
          'export { a, b } from "./ab";',
          'export * from "./star";',
          'export * as ns from "./ns";',
          'const r = require("./req");',
          "// import { ghost } from './commented-out';",
          'const s = "import x from \'./in-a-string\'";',
          "export { q };",
          "export default function () { return <div>Don't break the lexer</div>; }",
          'import type { T } from "@/types/t";',
          'import { missing } from "./does-not-exist";',
          'import { m } from "@/missing/thing";',
          'import React from "react";'
        ].join("\n")
      );
      for (const f of [
        "src/pages/side.ts",
        "src/components/Button.tsx",
        "src/pages/Lazy.tsx",
        "src/pages/Tpl.tsx",
        "src/pages/ab.ts",
        "src/pages/star.ts",
        "src/pages/ns.ts",
        "src/pages/req.js",
        "src/pages/commented-out.ts",
        "src/pages/in-a-string.ts",
        "src/types/t.ts"
      ]) {
        write(dir, f, "export const v = 1;\n");
      }
      write(dir, "src/styles/global.css", "body{}\n");

      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      const edges = edgeSet(scan);
      const from = "file:src/pages/Home.tsx";
      for (const target of [
        "src/pages/side.ts",
        "src/components/Button.tsx",
        "src/pages/Lazy.tsx",
        "src/pages/Tpl.tsx",
        "src/pages/ab.ts",
        "src/pages/star.ts",
        "src/pages/ns.ts",
        "src/pages/req.js",
        "src/types/t.ts"
      ]) {
        assert.ok(edges.has(`${from} -> file:${target} [imports]`), `missing edge to ${target}`);
      }
      assert.ok(!edges.has(`${from} -> file:src/pages/commented-out.ts [imports]`));
      assert.ok(!edges.has(`${from} -> file:src/pages/in-a-string.ts [imports]`));

      const home = scan.nodes.find((n) => n.node_id === from);
      assert.deepEqual(
        [...(home?.exports ?? [])].sort(),
        ["* from ./star", "a", "b", "default", "ns", "q"].sort()
      );

      // ./does-not-exist and @/missing/thing are the only unresolved local specifiers
      assert.equal(scan.import_stats.unresolved_local, 2);
      assert.equal(scan.import_stats.alias, 5);
      assert.equal(scan.import_stats.alias_resolved, 4);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles Deno edge functions: explicit .ts, ../_shared, npm:/jsr:/https: specifiers", () => {
    const dir = makeTmpDir("ab-idx-deno-");
    try {
      write(dir, "tsconfig.json", `{ "compilerOptions": { "baseUrl": "./", "paths": { "@/*": ["./src/*"] } } }`);
      write(
        dir,
        "supabase/functions/send-mail/index.ts",
        [
          'import { cors } from "../_shared/cors.ts";',
          'import { z } from "npm:zod@3";',
          'import { assert } from "jsr:@std/assert";',
          'import { serve } from "https://deno.land/std@0.168.0/http/server.ts";',
          'import { shared } from "../../../shared/money.ts";',
          "Deno.serve(() => new Response(cors + z + assert + serve + shared));"
        ].join("\n")
      );
      write(dir, "supabase/functions/_shared/cors.ts", "export const cors = 1;\n");
      write(dir, "shared/money.ts", "export const shared = 1;\n");
      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      const edges = edgeSet(scan);
      const from = "file:supabase/functions/send-mail/index.ts";
      assert.ok(edges.has(`${from} -> file:supabase/functions/_shared/cors.ts [imports]`));
      assert.ok(edges.has(`${from} -> file:shared/money.ts [imports]`));
      assert.equal(scan.import_stats.unresolved_local, 0);
      assert.equal(scan.import_stats.external, 3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the nearest tsconfig: mobile paths to ../src, moduleSuffixes, missing package extends", () => {
    const dir = makeTmpDir("ab-idx-mobil-");
    try {
      write(dir, "tsconfig.json", `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`);
      write(
        dir,
        "mobil/tsconfig.json",
        `{ "extends": "expo/tsconfig.base", "compilerOptions": { "moduleSuffixes": [".native", ""], "paths": { "@/*": ["../src/*"], "@shop/shared/*": ["../shared/*"] } } }`
      );
      write(
        dir,
        "mobil/app.ts",
        'import { env } from "./env";\nimport { x } from "@/lib/x";\nimport { y } from "@shop/shared/y";\n'
      );
      write(dir, "mobil/env.ts", "export const env = 'web';\n");
      write(dir, "mobil/env.native.ts", "export const env = 'native';\n");
      write(dir, "src/lib/x.ts", "export const x = 1;\n");
      write(dir, "shared/y.ts", "export const y = 1;\n");
      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      const edges = edgeSet(scan);
      assert.ok(edges.has("file:mobil/app.ts -> file:mobil/env.native.ts [imports]"));
      assert.ok(!edges.has("file:mobil/app.ts -> file:mobil/env.ts [imports]"));
      assert.ok(edges.has("file:mobil/app.ts -> file:src/lib/x.ts [imports]"));
      assert.ok(edges.has("file:mobil/app.ts -> file:shared/y.ts [imports]"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps TS ESM '.js' specifiers to .ts sources and resolves index files", () => {
    const dir = makeTmpDir("ab-idx-esm-");
    try {
      write(dir, "src/a.ts", 'import { b } from "./b.js";\nimport { c } from "./c";\n');
      write(dir, "src/b.ts", "export const b = 1;\n");
      write(dir, "src/c/index.ts", "export const c = 1;\n");
      const edges = edgeSet(scanProjectCodeGraph({ cwd: dir, config: null, full: true }));
      assert.ok(edges.has("file:src/a.ts -> file:src/b.ts [imports]"));
      assert.ok(edges.has("file:src/a.ts -> file:src/c/index.ts [imports]"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-resolves dependents when a previously missing import target appears (full and --files)", () => {
    const dir = makeTmpDir("ab-idx-dep-");
    try {
      write(dir, "src/a.ts", 'import { later } from "./later";\nexport const a = later;\n');
      write(dir, "src/other.ts", "export const o = 1;\n");
      const s1 = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      assert.equal(s1.import_stats.unresolved_local, 1);
      assert.ok(!edgeSet(s1).has("file:src/a.ts -> file:src/later.ts [imports]"));

      write(dir, "src/later.ts", "export const later = 1;\n");

      // incremental full-tree scan: a.ts text is unchanged but its edge set changed
      const s2 = scanProjectCodeGraph({ cwd: dir, config: null, previousCache: s1.next_cache });
      const sent2 = s2.nodes.filter((n) => n.node_type === "file").map((n) => n.path_or_name).sort();
      assert.deepEqual(sent2, ["src/a.ts", "src/later.ts"]);
      assert.ok(edgeSet(s2).has("file:src/a.ts -> file:src/later.ts [imports]"));
      const aHash1 = s1.nodes.find((n) => n.node_id === "file:src/a.ts")?.content_hash;
      const aHash2 = s2.nodes.find((n) => n.node_id === "file:src/a.ts")?.content_hash;
      assert.notEqual(aHash1, aHash2); // worker only replaces edges of nodes whose hash changed

      // --files mode only lists the new file; the dependent is found through the cache
      const s3 = scanProjectCodeGraph({
        cwd: dir,
        config: null,
        onlyFiles: ["src/later.ts"],
        previousCache: s1.next_cache
      });
      const sent3 = s3.nodes.filter((n) => n.node_type === "file").map((n) => n.path_or_name).sort();
      assert.deepEqual(sent3, ["src/a.ts", "src/later.ts"]);

      // and once synced, nothing is re-sent
      const s4 = scanProjectCodeGraph({ cwd: dir, config: null, previousCache: s2.next_cache });
      assert.equal(s4.changed_files, 0);

      // deleting it again re-sends the dependent (edge gone) and deletes the node
      fs.rmSync(path.join(dir, "src/later.ts"));
      const s5 = scanProjectCodeGraph({
        cwd: dir,
        config: null,
        onlyFiles: ["src/later.ts"],
        previousCache: s2.next_cache
      });
      assert.deepEqual(s5.deleted_paths, ["src/later.ts"]);
      assert.ok(s5.nodes.some((n) => n.node_id === "file:src/a.ts"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what the files of a landing use", () => {
  it("follows files that only pass exports on; null for code without import edges", () => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-imports-")));
    const put = (f: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), text);
    };
    try {
      put("src/page.ts", 'import { f } from "./lib";\nf();\n');
      put("src/lib/index.ts", 'export * from "./util";\n');
      put("src/lib/util.ts", 'import { deep } from "../deep";\nexport const f = () => deep;\n');
      put("src/deep.ts", "export const deep = 1;\n");
      put("a.py", "");
      put("notes.md", "");
      assert.deepEqual(importsOfFiles(dir, ["src/page.ts", "notes.md", "src/deleted.ts"]), ["src/lib/index.ts", "src/lib/util.ts"]);
      assert.equal(importsOfFiles(dir, ["src/page.ts", "a.py"]), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("indexer — #6 SQL tabloları ve uygulayıcı uç noktalar", () => {
  it("merges public./quoted names, handles ONLY / IF [NOT] EXISTS, ignores comments, prose and temp tables", () => {
    const dir = makeTmpDir("ab-idx-sql-");
    try {
      write(
        dir,
        "supabase/migrations/001_init.sql",
        [
          "-- Update the denormalized fields on profiles; alter table only if needed",
          "/* insert into the queue and delete from it later */",
          "CREATE TABLE IF NOT EXISTS public.profiles (id uuid primary key);",
          'ALTER TABLE ONLY "public"."profiles" ADD COLUMN x int;',
          "ALTER TABLE IF EXISTS ONLY public.orders ENABLE ROW LEVEL SECURITY;",
          'CREATE TABLE "Sema"."Tablo" (id int);',
          "CREATE TEMP TABLE _gecici AS SELECT 1;",
          "INSERT INTO _gecici VALUES (1);",
          "CREATE TABLE auth_mirror (id uuid REFERENCES auth.users ON DELETE CASCADE ON UPDATE CASCADE);",
          "UPDATE auth.users SET raw = '{}';",
          "INSERT INTO public.audit (msg) VALUES ('update the table if only');",
          "CREATE POLICY \"okur\" ON public.messages FOR SELECT USING (true);",
          "CREATE TRIGGER t1 AFTER INSERT OR UPDATE OR DELETE ON public.ledger FOR EACH ROW EXECUTE FUNCTION f();",
          "CREATE OR REPLACE FUNCTION public.get_profile(p uuid) RETURNS void AS $$",
          "BEGIN",
          "  UPDATE profiles p SET x = 1 WHERE p.id = $1; -- update the cache",
          "  DELETE FROM ONLY public.sessions WHERE true;",
          "  INSERT INTO x (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2;",
          "END $$ LANGUAGE plpgsql;",
          "CREATE FUNCTION private.ic_is() RETURNS int AS $f$ SELECT 1 $f$ LANGUAGE sql;"
        ].join("\n")
      );
      write(
        dir,
        "src/api.ts",
        [
          "// update bu davranışı; insert into the list, delete from here",
          'const a = supabase.from("profiles").select("*");',
          'const b = supabase.from("public.orders").select("*");',
          'const c = supabase.storage.from("avatars").upload("x", f);',
          'const d = Buffer.from("abc");',
          'const e = supabase.rpc("get_profile", { p });',
          'const ui = "update the profile if only you can";',
          "const q = `UPDATE public.invoices SET paid = true WHERE id = ${id}`;",
          'const r = "delete from public.carts where id = $1";',
          "const s = `INSERT INTO ${tablo} (a) VALUES (1)`;",
          'await supabase.functions.invoke("send-mail", { body });',
          "await fetch(`${SUPABASE_URL}/functions/v1/odeme-al`, { method: 'POST' });"
        ].join("\n")
      );
      write(dir, "supabase/functions/send-mail/index.ts", "Deno.serve(() => new Response('ok'));\n");
      write(dir, "supabase/functions/odeme-al/index.ts", "Deno.serve(() => new Response('ok'));\n");
      write(dir, "supabase/functions/_shared/util.ts", "export const u = 1;\n");

      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      const tables = scan.nodes
        .filter((n) => n.node_type === "table")
        .map((n) => n.path_or_name)
        .sort();
      assert.deepEqual(tables, [
        "Sema.Tablo",
        "audit",
        "auth.users",
        "auth_mirror",
        "carts",
        "invoices",
        "ledger",
        "messages",
        "orders",
        "profiles",
        "sessions",
        "x"
      ]);
      const edges = edgeSet(scan);
      assert.ok(edges.has("file:supabase/migrations/001_init.sql -> endpoint:rpc/get_profile [implements]"));
      assert.ok(edges.has("file:supabase/migrations/001_init.sql -> endpoint:rpc/private.ic_is [implements]"));
      assert.ok(edges.has("file:src/api.ts -> endpoint:rpc/get_profile [calls_endpoint]"));
      assert.ok(edges.has("file:supabase/functions/send-mail/index.ts -> endpoint:functions/send-mail [implements]"));
      assert.ok(edges.has("file:supabase/functions/odeme-al/index.ts -> endpoint:functions/odeme-al [implements]"));
      assert.ok(edges.has("file:src/api.ts -> endpoint:functions/send-mail [calls_endpoint]"));
      assert.ok(edges.has("file:src/api.ts -> endpoint:functions/odeme-al [calls_endpoint]"));
      assert.ok(
        !scan.edges.some((e) => e.from_node === "file:supabase/functions/_shared/util.ts" && e.edge_type === "implements")
      );
      // code and migrations meet on the same table node
      assert.ok(edges.has("file:src/api.ts -> table:profiles [touches_table]"));
      assert.ok(edges.has("file:supabase/migrations/001_init.sql -> table:profiles [touches_table]"));
      assert.ok(edges.has("file:src/api.ts -> table:orders [touches_table]"));
      assert.ok(edges.has("file:supabase/migrations/001_init.sql -> table:orders [touches_table]"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** In-memory model of the worker's syncCodeGraph (packages/worker/src/brain/code-graph.ts). */
class FakeGraphWorker {
  nodes = new Map<string, ScannedNode>();
  edges = new Map<string, ScannedEdge>();
  requests = 0;
  sync(body: { nodes: ScannedNode[]; edges: ScannedEdge[]; deleted_paths: string[] }): GraphSyncResponse {
    this.requests++;
    const changed = new Set<string>();
    let skipped = 0;
    for (const n of body.nodes) {
      const ex = this.nodes.get(n.node_id);
      if (ex && n.content_hash && ex.content_hash === n.content_hash) {
        skipped++;
        continue;
      }
      this.nodes.set(n.node_id, n);
      changed.add(n.node_id);
    }
    for (const [k, e] of this.edges) if (changed.has(e.from_node)) this.edges.delete(k);
    for (const e of body.edges) this.edges.set(`${e.from_node}|${e.to_node}|${e.edge_type}`, e);
    for (const d of body.deleted_paths) {
      const id = `file:${d}`;
      this.nodes.delete(id);
      for (const [k, e] of this.edges) if (e.from_node === id || e.to_node === id) this.edges.delete(k);
    }
    return {
      upserted_nodes: changed.size,
      skipped_unchanged: skipped,
      upserted_edges: body.edges.length,
      deleted_nodes: body.deleted_paths.length,
      stale_memories_marked: 0,
      vector_indexed: 0
    };
  }
  snapshot(): { nodes: string[]; edges: string[] } {
    return {
      nodes: [...this.nodes.keys()].sort(),
      edges: [...this.edges.keys()].sort()
    };
  }
}

function makeGraphRepo(dir: string, files: number): void {
  for (let i = 0; i < files; i++) {
    write(
      dir,
      `src/m${i}.ts`,
      [
        i > 0 ? `import { v${i - 1} } from "./m${i - 1}";` : "",
        `export const v${i} = 1;`,
        `const q = supabase.from("tablo${i % 3}").select("*");`,
        `const r = supabase.rpc("fn${i % 2}");`
      ].join("\n")
    );
  }
}

const noSleep = async () => {};

describe("indexer — #17 kod grafı parça parça gönderilir", () => {
  it("chunks whole files with their outgoing edges and referenced nodes; deleted_paths once", () => {
    const dir = makeTmpDir("ab-idx-chunk-");
    try {
      makeGraphRepo(dir, 23);
      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      const withDeletes = { ...scan, deleted_paths: ["src/gone.ts"] };
      const chunks = buildGraphSyncChunks(withDeletes, { maxFiles: 5 });
      assert.equal(chunks.length, 5);
      assert.deepEqual(chunks.map((c) => c.files.length), [5, 5, 5, 5, 3]);
      assert.deepEqual(chunks[0]!.deleted_paths, ["src/gone.ts"]);
      assert.ok(chunks.slice(1).every((c) => c.deleted_paths.length === 0));
      // every edge exactly once, in the chunk that carries its source file node
      assert.equal(chunks.reduce((s, c) => s + c.edges.length, 0), scan.edges.length);
      for (const c of chunks) {
        const ids = new Set(c.nodes.map((n) => n.node_id));
        for (const e of c.edges) {
          assert.ok(ids.has(e.from_node), `source ${e.from_node} in same chunk`);
          if (!e.to_node.startsWith("file:")) assert.ok(ids.has(e.to_node), `target ${e.to_node} in same chunk`);
        }
      }
      // byte cap: each chunk's JSON stays under the cap unless it holds a single file
      const small = buildGraphSyncChunks(scan, { maxFiles: 1000, maxBytes: 2048 });
      assert.ok(small.length > 1);
      for (const c of small) {
        const bytes = Buffer.byteLength(JSON.stringify({ nodes: c.nodes, edges: c.edges, deleted_paths: c.deleted_paths }));
        assert.ok(bytes <= 2048 || c.files.length === 1, `chunk ${bytes} bytes`);
      }
      // only deletions -> one chunk
      const onlyDel = buildGraphSyncChunks({ nodes: [], edges: [], deleted_paths: ["a.ts"] });
      assert.deepEqual(onlyDel.map((c) => c.deleted_paths), [["a.ts"]]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("chunked sync gives the same worker graph as one request, also when a chunk is re-sent", async () => {
    const dir = makeTmpDir("ab-idx-chunk-eq-");
    try {
      makeGraphRepo(dir, 17);
      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      const single = new FakeGraphWorker();
      single.sync({ nodes: scan.nodes, edges: scan.edges, deleted_paths: [] });

      const chunked = new FakeGraphWorker();
      const chunks = buildGraphSyncChunks(scan, { maxFiles: 4 });
      let failOnce = true;
      const totals = await sendGraphSyncChunks(
        chunks,
        async (body) => {
          const res = chunked.sync(body);
          // the worker applied chunk 2 but the response was lost (timeout): it is sent again
          if (chunked.requests === 2 && failOnce) {
            failOnce = false;
            throw new AgentBrainApiError("zaman aşımı", null);
          }
          return res;
        },
        { sleep: noSleep }
      );
      assert.equal(totals.chunks_sent, chunks.length);
      assert.equal(totals.retries, 1);
      assert.deepEqual(chunked.snapshot(), single.snapshot());

      // later edit of one file: its outgoing edges are replaced, the rest untouched
      write(dir, "src/m5.ts", 'export const v5 = 2;\nconst q = supabase.from("yeni").select("*");\n');
      const next = scanProjectCodeGraph({ cwd: dir, config: null, previousCache: scan.next_cache });
      assert.deepEqual(next.nodes.filter((n) => n.node_type === "file").map((n) => n.path_or_name), ["src/m5.ts"]);
      await sendGraphSyncChunks(buildGraphSyncChunks(next, { maxFiles: 4 }), async (b) => chunked.sync(b), {
        sleep: noSleep
      });
      const snap = chunked.snapshot();
      assert.ok(snap.edges.includes("file:src/m5.ts|table:yeni|touches_table"));
      assert.ok(!snap.edges.some((e) => e.startsWith("file:src/m5.ts|file:src/m4.ts")));
      assert.ok(snap.edges.includes("file:src/m6.ts|file:src/m5.ts|imports"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries transient errors with exponential backoff, stops on permanent ones, resumes from the cache", async () => {
    const dir = makeTmpDir("ab-idx-chunk-resume-");
    try {
      makeGraphRepo(dir, 12);
      const scan = scanProjectCodeGraph({ cwd: dir, config: null, full: true });
      const chunks = buildGraphSyncChunks(scan, { maxFiles: 3 });
      assert.equal(chunks.length, 4);

      // transient: 503 twice then OK; delays grow exponentially
      const delays: number[] = [];
      let calls = 0;
      await sendGraphSyncChunks(
        chunks.slice(0, 1),
        async (b) => {
          calls++;
          if (calls <= 2) throw new AgentBrainApiError("HTTP 503", 503);
          return new FakeGraphWorker().sync(b);
        },
        { sleep: async (ms) => void delays.push(ms), baseDelayMs: 1000 }
      );
      assert.equal(delays.length, 2);
      assert.ok(delays[0]! >= 750 && delays[0]! <= 1250, String(delays[0]));
      assert.ok(delays[1]! >= 1500 && delays[1]! <= 2500, String(delays[1]));

      assert.equal(isRetryableSyncError(new AgentBrainApiError("Unauthorized", 401)), false);
      assert.equal(isRetryableSyncError(new AgentBrainApiError('[{"code": "invalid_type"}]', 400)), false);
      assert.equal(isRetryableSyncError(new AgentBrainApiError("Workers AI hatası", 400)), true);
      assert.equal(isRetryableSyncError(new TypeError("fetch failed")), true);

      // permanent failure on chunk 3: chunks 1-2 are recorded, the rest is re-sent next run
      const worker = new FakeGraphWorker();
      const progress = initialProgressCache({}, scan);
      assert.equal(Object.keys(progress).length, 0);
      let n = 0;
      await assert.rejects(
        sendGraphSyncChunks(
          chunks,
          async (b) => {
            if (++n === 3) throw new AgentBrainApiError("Unauthorized", 401);
            return worker.sync(b);
          },
          { sleep: noSleep, onChunkDone: (c, _i, info) => applySentChunk(progress, c, scan.next_cache, info) }
        ),
        (err: unknown) => err instanceof GraphSyncError && err.totals.chunks_sent === 2
      );
      assert.equal(n, 3, "401 is not retried");
      assert.deepEqual(Object.keys(progress).sort(), [...chunks[0]!.files, ...chunks[1]!.files].sort());

      const resumed = scanProjectCodeGraph({ cwd: dir, config: null, previousCache: progress });
      assert.deepEqual(
        resumed.nodes.filter((x) => x.node_type === "file").map((x) => x.path_or_name).sort(),
        [...chunks[2]!.files, ...chunks[3]!.files].sort()
      );
      await sendGraphSyncChunks(buildGraphSyncChunks(resumed, { maxFiles: 3 }), async (b) => worker.sync(b), {
        sleep: noSleep
      });
      const full = new FakeGraphWorker();
      full.sync({ nodes: scan.nodes, edges: scan.edges, deleted_paths: [] });
      assert.deepEqual(worker.snapshot(), full.snapshot());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves out 'implements' edges for an old worker and keeps those files unsent in the cache", async () => {
    const chunk: GraphSyncChunk = {
      nodes: [
        { node_id: "file:supabase/functions/a/index.ts", node_type: "file", path_or_name: "supabase/functions/a/index.ts", content_hash: "h1" },
        { node_id: "endpoint:functions/a", node_type: "endpoint", path_or_name: "functions/a" },
        { node_id: "file:src/b.ts", node_type: "file", path_or_name: "src/b.ts", content_hash: "h2" }
      ],
      edges: [
        { from_node: "file:supabase/functions/a/index.ts", to_node: "endpoint:functions/a", edge_type: "implements" },
        { from_node: "file:src/b.ts", to_node: "endpoint:functions/a", edge_type: "calls_endpoint" }
      ],
      deleted_paths: [],
      files: ["supabase/functions/a/index.ts", "src/b.ts"]
    };
    const oldWorkerError = new AgentBrainApiError(
      'Trunkmates API hatası (POST graph/sync): [{"code": "invalid_value", "values": ["imports","touches_table","calls_endpoint","emits_event","in_flow"], "path": ["edges", 0, "edge_type"]}]',
      400
    );
    const sent: string[][] = [];
    const progress = {};
    const nextCache = {
      "supabase/functions/a/index.ts": { h: "h1", c: "c1", s: [] },
      "src/b.ts": { h: "h2", c: "c2", s: [] }
    };
    const totals = await sendGraphSyncChunks(
      [chunk],
      async (b) => {
        sent.push(b.edges.map((e) => e.edge_type));
        if (b.edges.some((e) => e.edge_type === "implements")) throw oldWorkerError;
        return new FakeGraphWorker().sync(b);
      },
      { sleep: noSleep, onChunkDone: (c, _i, info) => applySentChunk(progress, c, nextCache, info) }
    );
    assert.equal(totals.implements_dropped, true);
    assert.equal(totals.retries, 0);
    assert.deepEqual(sent, [["implements", "calls_endpoint"], ["calls_endpoint"]]);
    assert.deepEqual(Object.keys(progress), ["src/b.ts"]);
  });

  it("client: request timeout and HTTP status reach the retry logic", async () => {
    const server = http.createServer((req, res) => {
      if (req.url?.includes("slow")) return; // never answers
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "geçici" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      const busy = new BrainClient({ baseUrl: `http://127.0.0.1:${port}`, projectId: "p", apiKey: "k" });
      await assert.rejects(busy.syncCodeGraph({ nodes: [], edges: [] }, { timeoutMs: 2000 }), (err: unknown) => {
        return err instanceof AgentBrainApiError && err.status === 503 && isRetryableSyncError(err);
      });
      const slow = new BrainClient({ baseUrl: `http://127.0.0.1:${port}/slow`, projectId: "p", apiKey: "k" });
      const t0 = Date.now();
      await assert.rejects(slow.syncCodeGraph({ nodes: [], edges: [] }, { timeoutMs: 300 }), (err: unknown) => {
        return err instanceof AgentBrainApiError && err.status === null && /zaman aşımı/.test(err.message);
      });
      assert.ok(Date.now() - t0 < 5000);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
