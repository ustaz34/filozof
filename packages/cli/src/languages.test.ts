import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AgentBrainConfigSchema } from "@agent-brain/shared";
import { extractFileDescription, scanProjectCodeGraph } from "./indexer.js";
import { extractDeclaredNames, skippedByExtension } from "./languages.js";

describe("source languages without a parser", () => {
  it("finds the declared names", () => {
    const cases: Array<[string, string, string[]]> = [
      ["a.py", "class Cart:\n    def total(self): pass\n\nasync def refund(x):\n    pass\nMAX_ITEMS: int = 3\ndef _hidden(): pass\n", ["Cart", "refund", "MAX_ITEMS"]],
      ["a.go", "func (s *Server) Start() error {\nfunc helper() {\ntype Config struct {\n", ["Start", "Config"]],
      ["a.rs", "pub async fn run() {}\npub(crate) struct Job;\nfn hidden() {}\n", ["run", "Job"]],
      ["A.java", "public final class Order {\n  public List<Item> items() {\n    return new X();\n", ["Order", "items"]],
      ["a.kt", "data class User(val id: Int)\nsuspend fun load(): User {\n", ["User", "load"]],
      ["a.rb", "module Pay\n  def charge!\n", ["Pay", "charge!"]],
      ["a.php", "final class Mailer {\n  public function send($x) {\n", ["Mailer", "send"]],
      ["a.sh", "deploy() {\n", ["deploy"]],
      ["a.prisma", "model Invoice {\n", ["Invoice"]],
      ["a.ts", "class X {}", []]
    ];
    for (const [file, src, want] of cases) assert.deepEqual(extractDeclaredNames(file, src), want, file);
  });

  it("reads a Python docstring as the description, quickly even in a file of blank lines", () => {
    assert.equal(extractFileDescription("a.py", '#!/usr/bin/env python\n\n"""Charges the card once.\n"""\nimport os\n'), "Charges the card once.");
    const t0 = Date.now();
    extractFileDescription("a.py", "\n".repeat(20_000) + "x = 1\n");
    assert.ok(Date.now() - t0 < 1000);
  });

  it("names the types that stay out", () => {
    assert.deepEqual(skippedByExtension(["a.md", "b.md", "c.css", "d.ts"]), [[".md", 2], [".css", 1]]);
  });

  it("indexes such files, keeps every export, and lists all paths", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ab-lang-"));
    fs.writeFileSync(path.join(repo, "pay.py"), '"""Charges the card."""\ndef charge(): pass\n');
    fs.writeFileSync(path.join(repo, "many.ts"), Array.from({ length: 40 }, (_, i) => `export const v${i} = ${i};`).join("\n"));
    fs.writeFileSync(path.join(repo, "notes.md"), "# x\n");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    const config = AgentBrainConfigSchema.parse({ projectId: "demo", workerUrl: "http://127.0.0.1:1", lanes: [{ id: "core", paths: ["**"], testCommand: "true", mode: "serial" }] });
    const scan = scanProjectCodeGraph({ cwd: repo, config, full: true });
    const node = (p: string) => scan.nodes.find((n) => n.node_type === "file" && n.path_or_name === p)!;
    assert.deepEqual(node("pay.py").exports, ["charge"]);
    assert.match(node("pay.py").summary ?? "", /Charges the card/);
    assert.ok(node("many.ts").exports!.includes("v39"));
    assert.deepEqual([...scan.known_paths].sort(), ["many.ts", "pay.py"]);
    assert.deepEqual(scan.skipped_types, [[".md", 1]]);
  });
});
