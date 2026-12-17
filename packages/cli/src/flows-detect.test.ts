import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentBrainConfigSchema, flowMatchesFile } from "@agent-brain/shared";
import { mergeAgentBrainConfig } from "./claude-config.js";
import { detectFolderFlows, detectProjectFlows, readOrtakBeyinFlows, slugifyFlowId } from "./flows-detect.js";

const CLI_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");

function write(root: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ab-flows-"));
}

const PARA = {
  id: "para",
  ad: "Para: ödeme, emanet, vergi ve fatura",
  ozet: "uzun açıklama",
  kaliplar: ["shared/v3/**", "src/components/finance/**", "supabase/functions/{parasut-auth,parasut-retry}/**"],
  disla: [],
  skill: "loop-alan-para",
  tablolar: ["payments"]
};
const KIMLIK = {
  id: "kimlik-guvenlik",
  ad: "Kimlik ve güvenlik",
  kaliplar: ["src/components/auth/**", "supabase/functions/_shared/**"],
  disla: ["supabase/functions/_shared/olay/**"],
  skill: "loop-alan-kimlik-guvenlik"
};

const BASE_INPUT = {
  projectId: "p",
  defaultBranch: "main",
  workerUrl: "https://brain.test",
  detectedLanes: [{ id: "core", paths: ["**"], testCommand: "true", mode: "parallel" as const, invalidatesAllLanes: false }]
};

describe("flow detection (init)", () => {
  it("slugifies ids, folding Turkish letters", () => {
    assert.equal(slugifyFlowId("Kimlik Güvenliği"), "kimlik-guvenligi");
    assert.equal(slugifyFlowId("İŞ Akışı"), "is-akisi");
    assert.equal(slugifyFlowId("  "), "flow");
  });

  it("imports Ortak Beyin domain files as flows (kaliplar, disla, ad, skill)", () => {
    const repo = tmp();
    try {
      write(repo, "docs/beyin/alanlar/para.json", JSON.stringify(PARA));
      write(repo, "docs/beyin/alanlar/kimlik-guvenlik.json", JSON.stringify(KIMLIK));
      write(repo, "docs/beyin/alanlar/bozuk.json", "{ bozuk");
      write(repo, "docs/beyin/alanlar/bos.json", JSON.stringify({ id: "bos", kaliplar: [] }));
      write(repo, "docs/beyin/alanlar/notlar.md", "# json değil");
      const { flows, warnings } = readOrtakBeyinFlows(repo);
      assert.deepEqual(flows.map((f) => f.id), ["kimlik-guvenlik", "para"]);
      const para = flows.find((f) => f.id === "para")!;
      assert.equal(para.description, "Para: ödeme, emanet, vergi ve fatura");
      assert.equal(para.skill, "loop-alan-para");
      assert.equal(para.exclude, undefined); // empty disla is dropped
      assert.deepEqual(para.paths, PARA.kaliplar);
      const kimlik = flows.find((f) => f.id === "kimlik-guvenlik")!;
      assert.deepEqual(kimlik.exclude, ["supabase/functions/_shared/olay/**"]);
      // the flow matches with the same include/exclude semantics as Ortak Beyin
      assert.ok(flowMatchesFile(kimlik, "supabase/functions/_shared/cors.ts"));
      assert.ok(!flowMatchesFile(kimlik, "supabase/functions/_shared/olay/isci.ts"));
      assert.ok(flowMatchesFile(para, "supabase/functions/parasut-retry/index.ts"));
      assert.equal(warnings.length, 2);
      assert.ok(warnings.some((w) => w.includes("bozuk.json")));
      assert.ok(warnings.some((w) => w.includes("bos.json") && w.includes("kaliplar boş")));
      // the result passes the config schema (skill is kept, unknown keys like tablolar are not)
      const cfg = AgentBrainConfigSchema.parse({ projectId: "p", lanes: BASE_INPUT.detectedLanes, flows });
      assert.equal(cfg.flows.find((f) => f.id === "para")?.skill, "loop-alan-para");
      assert.equal((cfg.flows[0] as Record<string, unknown>).tablolar, undefined);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("finds feature folders with enough source files when there are no domain files", () => {
    const repo = tmp();
    try {
      for (let i = 0; i < 3; i++) write(repo, `src/features/billing/f${i}.ts`, "export {}");
      for (let i = 0; i < 2; i++) write(repo, `src/features/tiny/f${i}.ts`, "export {}");
      for (let i = 0; i < 5; i++) write(repo, `src/features/docs-only/f${i}.md`, "#");
      for (let i = 0; i < 4; i++) write(repo, `packages/api/src/f${i}.ts`, "export {}");
      for (let i = 0; i < 4; i++) write(repo, `apps/billing/f${i}.tsx`, "export {}");
      for (let i = 0; i < 4; i++) write(repo, `packages/node_modules/x/f${i}.js`, "");
      const flows = detectFolderFlows(repo);
      assert.deepEqual(
        flows.map((f) => [f.id, f.paths[0]]),
        [
          ["billing", "src/features/billing/**"],
          ["apps-billing", "apps/billing/**"],
          ["api", "packages/api/**"]
        ]
      );
      const d = detectProjectFlows(repo);
      assert.equal(d.source, "folders");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("domain files win over folders; nothing found gives source none", () => {
    const repo = tmp();
    try {
      for (let i = 0; i < 4; i++) write(repo, `packages/api/f${i}.ts`, "");
      write(repo, "docs/beyin/alanlar/para.json", JSON.stringify(PARA));
      const d = detectProjectFlows(repo);
      assert.equal(d.source, "ortak-beyin");
      assert.deepEqual(d.flows.map((f) => f.id), ["para"]);
      const empty = tmp();
      try {
        assert.deepEqual(detectProjectFlows(empty), { flows: [], source: "none", warnings: [] });
      } finally {
        fs.rmSync(empty, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("merge: fills empty flows, keeps hand-written ones (reporting new ids), replaces on --redetect-flows", () => {
    const detected = [
      { id: "para", paths: ["shared/v3/**"], skill: "loop-alan-para" },
      { id: "kimlik", paths: ["src/auth/**"] }
    ];
    const fresh = mergeAgentBrainConfig(null, { ...BASE_INPUT, detectedFlows: detected });
    assert.deepEqual(fresh.config.flows.map((f) => f.id), ["para", "kimlik"]);
    assert.deepEqual(fresh.addedFlows, ["para", "kimlik"]);

    const existing = { projectId: "p", lanes: BASE_INPUT.detectedLanes, flows: [{ id: "para", paths: ["elle/**"] }] };
    const kept = mergeAgentBrainConfig(existing, { ...BASE_INPUT, detectedFlows: detected });
    assert.deepEqual(kept.config.flows, [{ id: "para", paths: ["elle/**"] }]);
    assert.deepEqual(kept.suggestedFlows, ["kimlik"]);
    assert.deepEqual(kept.addedFlows, []);

    const replaced = mergeAgentBrainConfig(existing, { ...BASE_INPUT, detectedFlows: detected, redetectFlows: true });
    assert.deepEqual(replaced.config.flows.map((f) => f.paths[0]), ["shared/v3/**", "src/auth/**"]);

    // an empty `flows: []` counts as none
    const emptyList = mergeAgentBrainConfig({ ...existing, flows: [] }, { ...BASE_INPUT, detectedFlows: detected });
    assert.deepEqual(emptyList.addedFlows, ["para", "kimlik"]);
  });

  it("init writes the imported flows into .agent-brain.json", () => {
    const repo = tmp();
    const home = tmp();
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
      write(repo, "package.json", JSON.stringify({ name: "demo" }));
      write(repo, "docs/beyin/alanlar/para.json", JSON.stringify(PARA));
      write(repo, "docs/beyin/alanlar/kimlik-guvenlik.json", JSON.stringify(KIMLIK));
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      delete (env as Record<string, string | undefined>).BRAIN_API_KEY;
      delete (env as Record<string, string | undefined>).AGENT_BRAIN_URL;
      const out = execFileSync(
        process.execPath,
        [CLI_BIN, "init", "--yes", "--skip-migrate", "--project", "loop", "--url", "https://brain.test"],
        { cwd: repo, env, stdio: "pipe" }
      ).toString();
      assert.match(out, /2 akış Ortak Beyin alan dosyalarından/);
      const cfg = JSON.parse(fs.readFileSync(path.join(repo, ".agent-brain.json"), "utf8"));
      assert.deepEqual(cfg.flows.map((f: { id: string }) => f.id), ["kimlik-guvenlik", "para"]);
      assert.equal(cfg.flows[1].skill, "loop-alan-para");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
