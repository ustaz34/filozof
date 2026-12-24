import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { flowSummaryAddition } from "./indexer.js";
import type { AgentBrainConfig } from "@agent-brain/shared";

const config = {
  flows: [
    {
      id: "proje-odasi",
      description: "Proje odası ve iş emri akışı",
      paths: ["src/pages/ProjectRoom.tsx", "src/components/project-room/**"],
      keywords: ["proje odası", "ProjectRoom", "iş emri"]
    },
    { id: "para", description: "Para", paths: ["shared/v3/**"] }
  ]
} as unknown as AgentBrainConfig;

describe("flowSummaryAddition (domain keywords reach every file of the domain)", () => {
  it("adds the matching flow's description and keywords", () => {
    assert.equal(
      flowSummaryAddition("src/pages/ProjectRoom.tsx", config),
      "alan(Proje odası ve iş emri akışı: proje odası, ProjectRoom, iş emri)"
    );
  });
  it("adds nothing for a flow without keywords (no needless re-embed)", () => {
    assert.equal(flowSummaryAddition("shared/v3/engine.ts", config), "");
  });
  it("adds nothing for files outside every flow or without a config", () => {
    assert.equal(flowSummaryAddition("README.md", config), "");
    assert.equal(flowSummaryAddition("src/pages/ProjectRoom.tsx", null), "");
  });
  it("caps very long keyword lists", () => {
    const long = { flows: [{ id: "x", description: "X", paths: ["a/**"], keywords: Array.from({ length: 80 }, (_, i) => `sözcük${i}`) }] } as unknown as AgentBrainConfig;
    const out = flowSummaryAddition("a/b.ts", long);
    assert.ok(out.length <= 360 + "alan()".length);
    assert.ok(out.endsWith("…)"));
  });
});
