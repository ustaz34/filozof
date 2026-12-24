import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Check, type CheckHistory, newlyBroken, parseGithubRemote, readHistory, watchChecks } from "./release-checks.js";

const at = (sha: string, checks: Record<string, Check["state"]>) => ({ sha, checks: Object.entries(checks).map(([name, state]) => ({ name, state })) });

describe("checks of a landed commit", () => {
  it("knows a GitHub remote in every spelling and nothing else", () => {
    const repo = { host: "github.com", owner: "o", name: "my.app" };
    for (const url of ["git@github.com:o/my.app.git", "https://github.com/o/my.app", "https://x:y@github.com/o/my.app.git", "ssh://git@github.com:22/o/my.app.git"])
      assert.deepEqual(parseGithubRemote(url), repo, url);
    assert.equal(parseGithubRemote("https://github.acme.com/o/n")?.host, "github.acme.com");
    for (const url of ["", "C:/repos/github.com/o/n", "https://gitlab.com/o/n.git", "https://evil.com/github.com/o"]) assert.equal(parseGithubRemote(url), null, url);
  });

  it("names only what this commit broke", () => {
    const history: CheckHistory = [
      at("new", { always: "failed", mine: "failed", skippedBefore: "failed", first: "failed", fine: "ok", running: "pending" }),
      at("b", { always: "failed", skippedBefore: "none", mine: "pending" }),
      at("c", { mine: "ok", skippedBefore: "ok", always: "ok" })
    ];
    assert.deepEqual(newlyBroken(history), [{ name: "mine", last_ok_sha: "c" }, { name: "skippedBefore", last_ok_sha: "c" }, { name: "first" }]);
  });

  it("reads check runs and commit statuses", () => {
    const run = (conclusion: string | null, status = "COMPLETED") => ({ __typename: "CheckRun", name: "build", conclusion, status, detailsUrl: "https://x/1", checkSuite: { app: { name: "CF" }, workflowRun: null } });
    const read = (c: object) => readHistory({ data: { repository: { object: { history: { nodes: [{ oid: "s", statusCheckRollup: { contexts: { nodes: [c] } } }] } } } } })![0]!.checks[0];
    assert.deepEqual(read(run("FAILURE")), { name: "CF: build", state: "failed", url: "https://x/1" });
    assert.equal(read(run(null, "IN_PROGRESS"))!.state, "pending");
    assert.equal(read(run("CANCELLED"))!.state, "none");
    assert.deepEqual(read({ __typename: "StatusContext", context: "vercel", state: "ERROR", targetUrl: null }), { name: "vercel", state: "failed" });
    assert.equal(readHistory({ data: { repository: { object: null } } }), null);
  });

  const watch = async (rounds: Array<CheckHistory | "offline">, failReports = 0) => {
    let t = 0;
    let n = 0;
    const sent: string[][] = [];
    await watchChecks({
      ask: () => {
        const r = rounds[Math.min(n++, rounds.length - 1)]!;
        return r === "offline" ? { error: "x" } : { history: r };
      },
      report: async (b) => {
        if (failReports-- > 0) throw new Error("brain away");
        sent.push(b.map((x) => x.name));
      },
      sleep: async (ms) => void (t += ms),
      now: () => t
    });
    return { sent, minutes: t / 60_000 };
  };

  it("tells each broken check once, as soon as it is known, and stops when all are done", async () => {
    const r = await watch([[at("n", {})], [at("n", { deploy: "failed", ci: "pending" }), at("o", { deploy: "ok", ci: "ok" })], [at("n", { deploy: "failed", ci: "failed" }), at("o", { deploy: "ok", ci: "ok" })]]);
    assert.deepEqual(r.sent, [["deploy"], ["ci"]]);
    assert.equal(r.minutes, 10);
  });

  it("asks again after a lost connection, sends a lost report again, and gives up in the end", async () => {
    assert.deepEqual((await watch(["offline", [at("n", { ci: "failed" })]], 2)).sent, [["ci"]]);
    assert.equal((await watch(["offline"])).minutes, 60);
    assert.equal((await watch([[at("n", { ci: "pending" })]])).minutes, 60);
    assert.equal((await watch([[at("n", { ci: "failed" })]], 1000)).minutes, 60);
  });
});
