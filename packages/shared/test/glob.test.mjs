// #27 matchGlob: braces, negation / exclude lists, wildcard-free directory patterns.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AgentBrainConfigSchema,
  FlowConfigSchema,
  LaneConfigSchema,
  classifyChangedFiles,
  compilePathRules,
  flowMatchesFile,
  laneMatchesFile,
  matchGlob,
  matchPathRules
} from "../dist/index.js";

test("existing syntax keeps working", () => {
  assert.equal(matchGlob("src/**", "src/a/b.ts"), true);
  assert.equal(matchGlob("src/**", "lib/a.ts"), false);
  assert.equal(matchGlob("**/*.test.ts", "src/a.test.ts"), true);
  assert.equal(matchGlob("**/*.test.ts", "a.test.ts"), true);
  assert.equal(matchGlob("src/*.ts", "src/a/b.ts"), false);
  assert.equal(matchGlob("src/?.ts", "src/a.ts"), true);
  assert.equal(matchGlob("**", "anything/x"), true);
  assert.equal(matchGlob("**", ""), false);
  assert.equal(matchGlob("./src/**", "src/a.ts"), true);
  assert.equal(matchGlob("/src/**", "src/a.ts"), true);
  assert.equal(matchGlob("src\\**", "src\\a.ts"), true);
  assert.equal(matchGlob("SRC/**", "src/a.ts"), false, "case-sensitive like Ortak Beyin");
  assert.equal(matchGlob("supabase/functions/iyzico-*/**", "supabase/functions/iyzico-pay/index.ts"), true);
  assert.equal(matchGlob("a.b", "aXb"), false, "regex specials are literal");
  assert.equal(matchGlob("a+(b)", "a+(b)"), true);
});

test("brace expansion, including nested and real Ortak Beyin patterns", () => {
  assert.equal(matchGlob("shared/{persona,eslestirme,fit}/**", "shared/persona/a.ts"), true);
  assert.equal(matchGlob("shared/{persona,eslestirme,fit}/**", "shared/fit/x/y.ts"), true);
  assert.equal(matchGlob("shared/{persona,eslestirme,fit}/**", "shared/kule/a.ts"), false);
  assert.equal(matchGlob("src/**/*.{ts,tsx}", "src/a/b.tsx"), true);
  assert.equal(matchGlob("src/**/*.{ts,tsx}", "src/a/b.css"), false);
  assert.equal(matchGlob("{src/{lib,utils},shared}/**", "src/utils/x.ts"), true);
  assert.equal(matchGlob("{src/{lib,utils},shared}/**", "shared/x.ts"), true);
  assert.equal(matchGlob("{src/{lib,utils},shared}/**", "src/pages/x.ts"), false);
  assert.equal(
    matchGlob("scripts/{check-drift,run-checks,deploy-edge-api}.{mjs,js}", "scripts/run-checks.mjs"),
    true
  );
  assert.equal(
    matchGlob("supabase/functions/_shared/{metricsRunner,metricsConfig}*.ts", "supabase/functions/_shared/metricsConfig.test.ts"),
    true
  );
  // single-alternative group (used in Loop: `__tests__/{Duyurular}*`)
  assert.equal(matchGlob("src/pages/super-admin/__tests__/{Duyurular}*", "src/pages/super-admin/__tests__/Duyurular.test.tsx"), true);
  // empty alternative
  assert.equal(matchGlob("src/a{,.test}.ts", "src/a.ts"), true);
  assert.equal(matchGlob("src/a{,.test}.ts", "src/a.test.ts"), true);
  // unbalanced braces are literal, never throw
  assert.equal(matchGlob("src/{a.ts", "src/{a.ts"), true);
  assert.equal(matchGlob("src/a}.ts", "src/a}.ts"), true);
});

test("wildcard-free pattern naming a directory means dir/** (exact file match kept)", () => {
  assert.equal(matchGlob("src", "src/a.ts"), true);
  assert.equal(matchGlob("src", "src"), true);
  assert.equal(matchGlob("src", "srcx/a.ts"), false);
  assert.equal(matchGlob("supabase/functions/_shared", "supabase/functions/_shared/cors.ts"), true);
  assert.equal(matchGlob("package.json", "package.json"), true);
  assert.equal(matchGlob("package.json", "packages/a.json"), false);
  assert.equal(matchGlob("src/", "src/a.ts"), true);
  assert.equal(matchGlob("src/", "src"), false);
  assert.equal(matchGlob("src/**/", "src/a/b.ts"), true);
  assert.equal(matchGlob("shared/{persona,fit}", "shared/fit/x.ts"), true);
});

test("! negation and include/exclude lists", () => {
  assert.equal(matchGlob("!**/*.test.ts", "src/x.ts"), true);
  assert.equal(matchGlob("!**/*.test.ts", "src/x.test.ts"), false);
  const pats = ["src/**", "!src/**/*.test.ts"];
  assert.equal(matchPathRules(pats, [], "src/a.ts"), true);
  assert.equal(matchPathRules(pats, [], "src/a.test.ts"), false);
  assert.equal(matchPathRules(pats, [], "lib/a.ts"), false, "a negative pattern never includes on its own");
  assert.equal(matchPathRules(["!src/a.ts"], [], "lib/b.ts"), false);
  assert.equal(matchPathRules(["src/**"], ["src/legacy/**"], "src/legacy/x.ts"), false);
  assert.equal(matchPathRules(["src/**"], ["!src/legacy/**"], "src/legacy/x.ts"), false);
  // Ortak Beyin `disla` with braces (altyapi.json)
  assert.equal(
    matchPathRules(
      ["scripts/drift/**"],
      ["scripts/drift/{sahiplik-silme-kapsami,kesme-kapsami-guard}*.mjs"],
      "scripts/drift/kesme-kapsami-guard.test.mjs"
    ),
    false
  );
  assert.equal(
    matchPathRules(["scripts/drift/**"], ["scripts/drift/{sahiplik-silme-kapsami,kesme-kapsami-guard}*.mjs"], "scripts/drift/x.mjs"),
    true
  );
});

test("lanes and flows accept an optional exclude list (backward compatible)", () => {
  const oldLane = LaneConfigSchema.parse({ id: "web", paths: ["src/**"], testCommand: "t" });
  assert.equal(oldLane.exclude, undefined);
  const lane = LaneConfigSchema.parse({ id: "web", paths: ["src/**"], testCommand: "t", exclude: ["src/mobile/**"] });
  assert.equal(laneMatchesFile(lane, "src/a.ts"), true);
  assert.equal(laneMatchesFile(lane, "src/mobile/a.ts"), false);
  const flow = FlowConfigSchema.parse({ id: "odeme", paths: ["supabase/functions/iyzico-*/**", "src/lib/odeme/**"], exclude: ["**/*.md"] });
  assert.equal(flowMatchesFile(flow, "supabase/functions/iyzico-pay/index.ts"), true);
  assert.equal(flowMatchesFile(flow, "supabase/functions/iyzico-pay/README.md"), false);

  const cfg = AgentBrainConfigSchema.parse({
    projectId: "x",
    lanes: [
      { id: "web", paths: ["src/**"], testCommand: "web", exclude: ["src/mobile/**"] },
      { id: "mobile", paths: ["src/mobile/**"], testCommand: "mobile" },
      { id: "core", paths: ["shared/**"], testCommand: "core", mode: "serial", invalidatesAllLanes: true }
    ]
  });
  const c = classifyChangedFiles(cfg, ["src/mobile/a.ts"]);
  assert.deepEqual(c.matchedLanes.map((l) => l.id), ["mobile"]);
  assert.equal(classifyChangedFiles(cfg, ["src/{x}.ts"]).primaryLane.id, "web");
});

test("compilePathRules / flowMatchesFile (merged regex) match matchPathRules", () => {
  const cases = [
    { paths: ["src/pay/**", "shared/{a,b{1,2}}*.ts", "docs"], exclude: ["src/pay/legacy/**"] },
    { paths: ["src/**", "!src/**/__tests__/**"], exclude: ["!src/gen/**"] },
    { paths: ["**"], exclude: ["dist/"] },
    { paths: ["**"] },
    { paths: ["lib/*.ts"], exclude: ["**"] },
    { paths: ["!only/negative/**"] }
  ];
  const files = [
    "src/pay/a.ts", "src/pay/legacy/b.ts", "shared/a.ts", "shared/b2x.ts", "shared/b3.ts", "docs", "docs/x/y.md",
    "src/x/__tests__/t.ts", "src/gen/g.ts", "dist/out.js", "lib/a.ts", "lib/sub/a.ts", "./src/pay/c.ts", "",
    "only/negative/x.ts", "other.ts"
  ];
  {
    for (const rules of cases) {
      const fast = compilePathRules(rules.paths, rules.exclude);
      for (const f of files) {
        assert.equal(fast(f), matchPathRules(rules.paths, rules.exclude, f), `${JSON.stringify(rules)} ${f}`);
        assert.equal(flowMatchesFile({ ...rules }, f), matchPathRules(rules.paths, rules.exclude, f));
      }
    }
  }
});
