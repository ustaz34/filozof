import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { listRepoFiles, scanProjectCodeGraph } from "./indexer.js";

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
        `{ "extends": "expo/tsconfig.base", "compilerOptions": { "moduleSuffixes": [".native", ""], "paths": { "@/*": ["../src/*"], "@loop/shared/*": ["../shared/*"] } } }`
      );
      write(
        dir,
        "mobil/app.ts",
        'import { env } from "./env";\nimport { x } from "@/lib/x";\nimport { y } from "@loop/shared/y";\n'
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
