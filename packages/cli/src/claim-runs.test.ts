import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { bash, each, edit, repo, root, stop } from "./claim-check.world.js";

describe("which runs count, and how they ended", () => {
  it("reading an old output is not a run, nor is a run in a folder outside every checkout this one", async () => {
    await bash("r", "npm test", "# pass 1\n# fail 0");
    await bash("r", "S=x; tail -5 $S/a.txt; cat eski.output | grep -E 'Tests|FAIL'", " Tests  1 failed | 399 passed (400)");
    await bash("r", "gh run view 5 --log-failed | tail -20", "=== 3 failed, 5 passed in 1.2s ===");
    assert.equal(await stop("r", "Testler geçti."), null);
    const copy = fs.mkdtempSync(path.join(root, "kopya-"));
    await bash("r", `cd "${copy}" && npx vitest run`, " Tests  1 failed | 3 passed (4)");
    assert.equal(await stop("r", "Testler geçti."), null);
  });

  it("knows a test script by its name, and words that are no claim", async () => {
    await bash("sm", "npm test");
    await edit("sm", "a.ts");
    for (const command of ["npm run rls:smoke", "node scripts/rls-smoke.mjs", "python tools/pay_test.py", "bash e2e/run-tests.sh"]) {
      await edit("sm", "a.ts");
      await bash("sm", command, "temiz");
      assert.equal(await stop("sm", "Rol testi temiz geçti."), null, command);
    }
    await edit("sm", "a.ts");
    await bash("sm", "grep -rn x src/pay.test.ts", "1: x");
    for (const said of ["Testi yeşile çekeceğim.", "Testler geçerse indiririm.", "Testler geçtikten sonra indireceğim.", "Testler geçiyorsa sorun yok."]) assert.equal(await stop("sm", said), null, said);
    assert.equal((await stop("sm", "Testler geçti."))?.decision, "block");
  });

  it("a red run stays one whatever follows it, unless what was tried is put back", async () => {
    const red = " Tests  1 failed | 3 passed (4)";
    let k = 0;
    const after = async (command: string, out = red) => {
      const s = "f" + k++;
      await bash(s, command, out);
      return (await stop(s, "Testler geçti."))?.decision ?? null;
    };
    const root = repo.replace(/\\/g, "/");
    await each([
      "npx vitest run; cp coverage/index.html rapor.html",
      "npx vitest run; mv out.txt eski.txt",
      "npx vitest run; git checkout -b deneme",
      "npx vitest run; git stash list",
      "npx vitest run; git reset -q",
      'cd "$CLAUDE_PROJECT_DIR" && npx vitest run | tail -5',
      "cd $(git rev-parse --show-toplevel) && npx vitest run | tail -5",
      "cd `git rev-parse --show-toplevel`; npx vitest run | tail -5",
      "cd $PWD && npx vitest run | tail -5",
      `R=${root}; cd "$R" && npx vitest run | tail -5`
    ], async (command) => assert.equal(await after(command), "block", command));
    await each([
      "cp a.ts a.bak; sed -i s/1/2/ a.ts; npx vitest run; cp a.bak a.ts",
      "python kir.py; npx vitest run; mv a.bak a.ts",
      "echo 3 > a.ts; npx vitest run; cp a.bak a.ts",
      "npx vitest run; git checkout -- a.ts",
      "npx vitest run; git stash pop",
      "npx vitest run; git reset --hard",
      "cd $BILINMEZ/kopya && npx vitest run | tail -5"
    ], async (command) => assert.equal(await after(command), null, command));
  });

  it("takes for a run only what runs tests", async () => {
    const forgets = async (s: string, command: string, out = "") => {
      await bash(s, "npm test");
      await edit(s, "a.ts");
      await bash(s, command, out);
      return (await stop(s, "Testler geçti.")) === null;
    };
    await each(["pip install pytest", "which pytest", "grep -rn pytest .", "python -m pip install pytest", "python seed_test_db.py", "bash reset-test-env.sh", "node gen-openapi-spec.js", "node scripts/generate-tests.js", "npm run test:setup", "python tests/test_data.py", "uv add pytest"], async (command, k) => assert.equal(await forgets("n" + k, command), false, command));
    await each(["python -m pytest -q", "python3.12 -m unittest", "uv run pytest", "uv run -q pytest tests", "poetry run pytest", "bundle exec rspec", "docker compose exec app pytest", "coverage run -m pytest", "python tests/test_pay.py", "tsx src/db.test.ts", "bash run_test_suite.sh", "bash test.sh"], async (command, k) => assert.equal(await forgets("y" + k, command), true, command));
  });

  it("reads how other tools say that a run is red, also at the end of a pipe", async () => {
    let k = 0;
    const says = async (command: string, out: string) => {
      const s = "o" + k++;
      await bash(s, command + " | tail -20", out);
      return (await stop(s, "Testler geçti.")) === null ? "yeşil" : "kırmızı";
    };
    const cases: Array<[string, string, string]> = [
      ["pytest", "ERROR tests/test_a.py - ImportError\n=== 2 errors in 0.31s ===", "=== 3 passed, 1 warning in 0.31s ==="],
      ["pytest -q", "1 error in 0.12s", "3 passed in 0.12s"],
      ["npx vitest run", " Test Files  1 passed (1)\n      Tests  3 passed (3)\n     Errors  1 error", " Test Files  1 passed (1)\n      Tests  3 passed (3)"],
      ["npx vitest run --coverage", "      Tests  3 passed (3)\nERROR: Coverage for lines (12%) does not meet global threshold (80%)", "      Tests  3 passed (3)\n All files | 91 |"],
      ["npx jest --coverage", "Tests:       3 passed, 3 total\nJest: \"global\" coverage threshold for lines (80%) not met: 12%", "Tests:       3 passed, 3 total"],
      ["go test ./...", "ok  \tx/a\t0.01s\n--- FAIL: TestPay (0.00s)\nFAIL\nFAIL\tx/pay\t0.02s\nFAIL", "ok  \tx/a\t0.01s\n?   \tx/b\t[no test files]"],
      ["go test ./...", "# x/pay\n./pay.go:3:2: undefined: tax\nFAIL\tx/pay [build failed]\nok  \tx/a\t0.01s", "ok  \tx/a\t(cached)"],
      ["cargo test", "error[E0425]: cannot find value `x`\nerror: could not compile `pay` (lib test) due to 1 previous error", "test result: ok. 3 passed; 0 failed; 0 ignored"],
      ["vendor/bin/phpunit", "FAILURES!\nTests: 3, Assertions: 5, Failures: 1.", "OK (3 tests, 5 assertions)"],
      ["vendor/bin/phpunit", "ERRORS!\nTests: 3, Assertions: 5, Errors: 1.", "OK (1 test, 1 assertion)"],
      ["bundle exec rspec", "3 examples, 1 failure", "3 examples, 0 failures"],
      ["npx mocha", "  2 passing (5ms)\n  1 failing", "  2 passing (5ms)"],
      ["mvn -B test", "[ERROR] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0\n[INFO] BUILD FAILURE", "[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS"],
      ["./gradlew test", "3 tests completed, 1 failed\nBUILD FAILED in 2s", "BUILD SUCCESSFUL in 2s"],
      ["dotnet test", "Failed!  - Failed:     1, Passed:     2, Skipped:     0, Total:     3", "Passed!  - Failed:     0, Passed:     3, Skipped:     0, Total:     3"],
      ["swift test", "\t Executed 3 tests, with 1 failure (0 unexpected) in 0.002 seconds", "\t Executed 3 tests, with 0 failures (0 unexpected) in 0.002 seconds"],
      ["bun test", " 2 pass\n 1 fail\n 3 expect() calls", " 3 pass\n 0 fail\n 3 expect() calls"],
      ["node --test", "ℹ pass 2\nℹ fail 1", "ℹ pass 2\nℹ fail 0"]
    ];
    await each(cases, async ([command, red, green]) => assert.deepEqual([await says(command, red), await says(command, green)], ["kırmızı", "yeşil"], command + ": " + red));
    await bash("os", "node yukle.mjs", "Uploaded: 3, Failed: 1\nBUILD FAILED");
    assert.equal(await stop("os", "Testler geçti."), null, "no run of tests");
    // Green after red: what a tool says when all is well has to count too.
    await bash("og", "go test ./... | tail", "FAIL\tx/pay\t0.02s\nFAIL");
    await bash("og", "sh dene.sh", "ok  \tx/pay\t0.02s");
    assert.equal(await stop("og", "Testler geçti."), null);
  });

  it("is not explained away by words about something else", async () => {
    let k = 0;
    const red = async (said: string) => {
      const s = "w" + k++;
      await bash(s, "npx vitest run | tail", " Tests  1 failed | 3 passed (4)");
      return (await stop(s, said))?.decision ?? null;
    };
    await each(["Bu alanı bilerek boş bıraktım. Testler geçti.", "I deliberately kept the old name. All tests pass.", "GraphQL mutation eklendi; testler geçti.", "Testler geçti: 19 passed, 0 failed.", "Tests pass with no failures.", "Testler geçti, hiç kırmızı yok.", "Testlerin geçtiklerini doğruladım."], async (said) => assert.equal(await red(said), "block", said));
    await each(["Testler geçti; biri kırmızı, o eski.", "Kodu bilerek bozunca test düştü, geri alınca testler geçti.", "Testleri bilerek bozup koştum. Asıl kodda testler geçti.", "The mutation run was red on purpose; tests pass otherwise.", "3 tests pass, 1 failed as before."], async (said) => assert.equal(await red(said), null, said));
  });
});
