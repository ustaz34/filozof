import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AgentBrainConfigSchema, classifyChangedFiles } from "@agent-brain/shared";
import { detectProjectLanes, lanesNobodyRuns } from "./detect.js";
import { hasUnknownImports } from "./languages.js";

const js = (test = "jest") => JSON.stringify({ scripts: { test } });
/** Runs `then` with what a landing would test in a repository of these files, by changed file. */
function repo(files: Record<string, string>, then: (tested: (file: string) => string[], dir: string, ids: string[]) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-parca-"));
  try {
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), text);
    }
    const config = AgentBrainConfigSchema.parse({ projectId: "p", workerUrl: "https://x.test", lanes: detectProjectLanes(dir) });
    then((file) => classifyChangedFiles(config, [file]).testCommands, dir, config.lanes.map((l) => l.id));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("a root with more than one language", () => {
  it("has the tests of each of them", () => {
    const files = { "Cargo.toml": "[package]\n", "pyproject.toml": "[project]\n", "tests/unit/test_a.py": "", "src/lib.rs": "" };
    repo(files, (tested) => {
      assert.deepEqual(tested("src/lib.rs"), ["cargo test"]);
      assert.deepEqual(tested("tests/unit/test_a.py"), ["pytest"]);
      assert.deepEqual(tested("NOTICE"), ["pytest && cargo test"], "a file of no lane: all of them");
    });
    repo({ ...files, "package.json": js() }, (tested) => assert.deepEqual(tested("package.json"), ["npm run test && pytest && cargo test"]));
  });

  it("is not a Python project because a tool of it has requirements", () => {
    repo({ "go.mod": "module x", Makefile: "test:\n\tgo test ./...\n", "requirements.txt": "mkdocs\n", "test/a_test.go": "" }, (tested) => {
      assert.deepEqual(tested("main.go"), ["go vet ./... && go test ./..."]);
      assert.deepEqual(tested("NOTICE"), ["go vet ./... && go test ./..."]);
    });
  });
});

describe("a part with a test of its own", () => {
  it("is tested by it, wherever it is and whatever it is called", () => {
    const files = {
      "package.json": js(),
      "services/api/go.mod": "module x",
      "libs/py/tools/pyproject.toml": "[tool.pytest.ini_options]\n",
      "packages/ui/package.json": js(),
      "packages/engine/Cargo.toml": "[package]\n",
      "functions/package.json": js("node test.js"),
      "core/package.json": js(),
      "docs/package.json": js("docs-test"),
      "examples/demo/package.json": js(),
      "libs/py/fixtures/x/go.mod": "module f",
      "services/api/vendor/x/go.mod": "module v"
    };
    repo(files, (tested, _, ids) => {
      assert.equal(new Set(ids).size, ids.length, ids.join(" "));
      assert.ok(!ids.includes("functions"), "that name is the lane of Supabase's functions");
      assert.deepEqual(tested("services/api/main.go"), ["cd services/api && go vet ./... && go test ./..."]);
      assert.deepEqual(tested("libs/py/tools/a.py"), ["cd libs/py/tools && pytest"]);
      assert.deepEqual(tested("packages/engine/src/lib.rs"), ["cd packages/engine && cargo test"].concat("npm run test").sort());
      assert.deepEqual(tested("functions/index.js"), ["npm --prefix functions run test"]);
      assert.deepEqual(tested("core/index.js"), ["npm --prefix core run test"]);
      assert.ok(tested("docs/plugin.js").includes("npm --prefix docs run test"));
      // The root's own test runs its packages, and an example is not part of the product.
      assert.deepEqual(tested("packages/ui/a.js"), ["npm run test"]);
      assert.deepEqual(tested("examples/demo/a.js"), ["npm run test"]);
      assert.deepEqual(tested("libs/py/fixtures/x/main.go"), ["npm run test"]);
    });
  });

  it("with two languages has both, and the next one of a chain starts in the root again", () => {
    const files = { "app/package.json": js(), "app/pyproject.toml": "[tool.pytest.ini_options]\n", "zz/go.mod": "module z" };
    repo(files, (tested) => {
      assert.deepEqual(tested("app/a.py"), ["npm --prefix app run test && cd app && pytest"]);
      assert.deepEqual(tested("NOTICE"), ["npm --prefix app run test && cd app && pytest && cd .. && cd zz && go vet ./... && go test ./..."]);
    });
  });

  it("of a build that runs its parts itself is left to that build", () => {
    const cases: Array<[Record<string, string>, string, string]> = [
      [{ "settings.gradle.kts": 'include(":data")', gradlew: "", "data/build.gradle.kts": "" }, "data/src/D.java", "./gradlew test"],
      [{ "pom.xml": "<project><modules><module>service</module></modules></project>", mvnw: "", "service/pom.xml": "<project/>" }, "service/src/S.java", "./mvnw -B test"],
      [{ "Shop.sln": "", "src/Shop/Shop.csproj": "" }, "src/Shop/A.cs", "dotnet test"],
      [{ "Cargo.toml": "[workspace]\nmembers = ['crates/*']\n", "crates/a/Cargo.toml": "" }, "crates/a/src/lib.rs", "cargo test --workspace"]
    ];
    for (const [files, changed, command] of cases) repo(files, (tested) => assert.deepEqual(tested(changed), [command]));
    // On its own beside something else: its own wrapper, in its own folder.
    repo({ "package.json": js(), "android/settings.gradle": "", "android/gradlew": "" }, (tested) => assert.deepEqual(tested("android/app/A.java"), ["cd android && ./gradlew test"]));
  });

  it("is named when the project file has no lane for it", () => {
    repo({ "package.json": js(), "services/api/go.mod": "module x", "services/api/main.go": "" }, (_, dir) => {
      const old = AgentBrainConfigSchema.parse({ projectId: "p", workerUrl: "https://x.test", lanes: [{ id: "core", paths: ["package.json"], testCommand: "npm run test", mode: "serial" }] });
      const missing = lanesNobodyRuns(old, ["services/api/main.go", "NOTICE"], dir);
      assert.deepEqual(missing.map((m) => [m.lane.testCommand, m.files]), [["cd services/api && go vet ./... && go test ./...", ["services/api/main.go"]]]);
      assert.deepEqual(lanesNobodyRuns(old, ["NOTICE", "package.json"], dir), []);
      const now = { ...old, lanes: detectProjectLanes(dir) };
      assert.deepEqual(lanesNobodyRuns(now, ["services/api/main.go"], dir), []);
    });
  });
});

describe("files whose use of other files is not known", () => {
  it("are every language without a parser, not only the ones on a list", () => {
    for (const f of ["a.py", "a.fs", "a.vb", "a.lua", "a.sol", "a.hs", "a.zig", "a.nim", "a.gd", "a.razor", "a.yeni"]) assert.equal(hasUnknownImports(`src/${f}`), true, f);
    for (const f of ["a.ts", "a.mjs", "a.sql", "a.json", "README.md", "a.css", "a.png", "a.yml", "LICENSE", ".gitignore", "a.sh", "a.proto", "b.lock"]) assert.equal(hasUnknownImports(`src/${f}`), false, f);
  });
});
