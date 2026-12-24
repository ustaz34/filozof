import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BrainClient } from "./client.js";
import { RebaseConflictError, wipBranchName } from "./git.js";
import { LandingTokenLostError, attemptLanding, deriveTaskIdFromBranch, flushPushedLandings } from "./land.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

type Handler = (call: Call) => { status?: number; body: unknown } | undefined;

let calls: Call[] = [];
const realFetch = globalThis.fetch;

function mockFetch(handler: Handler): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const sub = url.pathname.replace(/^\/api\/[^/]+\//, "");
    const call: Call = {
      method: init?.method ?? "GET",
      path: sub,
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
    };
    calls.push(call);
    const res = handler(call) ?? { status: 404, body: { ok: false, error: `Unknown API route: ${sub}` } };
    return new Response(JSON.stringify(res.body), {
      status: res.status ?? 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof fetch;
}

const client = () => new BrainClient({ baseUrl: "https://brain.test", projectId: "demo", apiKey: "abk_test" });

function entry(status: string) {
  return {
    id: "q1",
    session_id: "s1",
    task_id: "task-42",
    lane_id: "web",
    base_sha: "b",
    changed_files_json: "[]",
    status,
    token_expires_at: status === "token_granted" ? Date.now() + 60_000 : null,
    landed_sha: null,
    created_at: Date.now()
  };
}

function acquireResult(status: string) {
  return {
    queue_id: "q1",
    status,
    lane_id: "web",
    effective_lock_key: "web",
    token_expires_at: status === "token_granted" ? Date.now() + 60_000 : null,
    reverify_required: false,
    latest_main_sha: null
  };
}

/** origin (bare) + a clone on branch wip/task-42 with one commit ahead of main. */
function setupRepos(): { root: string; origin: string; work: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ab-land-"));
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const work = path.join(root, "work");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main", seed);
  for (const d of [seed]) {
    git(d, "config", "user.email", "t@example.com");
    git(d, "config", "user.name", "T");
  }
  fs.writeFileSync(path.join(seed, "shared.txt"), "line 1\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "base");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "main");
  git(root, "clone", "-q", origin, work);
  git(work, "config", "user.email", "t@example.com");
  git(work, "config", "user.name", "T");
  git(work, "checkout", "-q", "-b", "wip/task-42");
  fs.writeFileSync(path.join(work, "feature.txt"), "yeni özellik\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "feature");
  return { root, origin, work };
}

const base = {
  defaultBranch: "main",
  sessionId: "s1",
  taskId: "task-42",
  laneId: "web",
  baseSha: "b",
  changedFiles: ["feature.txt"],
  tokenTtlSeconds: 60,
  pollMs: 1,
  log: () => {},
  sleep: async () => {}
};

describe("land istemcisi (#8 #20 #21 #24)", () => {
  beforeEach(() => {
    calls = [];
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("görev kimliği wip/<görev> dalından türetilir ve acquire'a gönderilir", async () => {
    assert.equal(deriveTaskIdFromBranch("wip/task-42"), "task-42");
    assert.equal(deriveTaskIdFromBranch("main"), undefined);
    assert.equal(deriveTaskIdFromBranch("HEAD"), undefined);
    // Every machine reads the same task back, and two names never share a branch.
    for (const task of ["ödeme-düzeltmesi", "odeme duzeltmesi", "a/b", "100%", "v1..2", ".gizli", "x.lock", "görev 🚀"]) {
      assert.equal(deriveTaskIdFromBranch(wipBranchName(task)), task);
      execFileSync("git", ["check-ref-format", "--branch", wipBranchName(task)], { stdio: "ignore" });
    }
    assert.notEqual(wipBranchName("ödeme"), wipBranchName("üdeme"));
    assert.equal(deriveTaskIdFromBranch("wip/%elle"), "%elle");
    mockFetch((c) => (c.path === "landing/acquire" ? { body: acquireResult("waiting_dependency") } : { body: { ok: true } }));
    await assert.rejects(
      attemptLanding({ ...base, api: client(), cwd: os.tmpdir(), taskId: deriveTaskIdFromBranch("wip/task-42") }),
      /waiting_dependency/
    );
    const acquire = calls.find((c) => c.path === "landing/acquire")!;
    assert.equal(acquire.body?.task_id, "task-42");
  });

  it("kuyrukta beklemekten vazgeçince kayıt abort edilir (finally)", async () => {
    mockFetch((c) => {
      if (c.path === "landing/acquire") return { body: acquireResult("waiting") };
      if (c.path === "landing/q1") return { body: { ok: true, entry: entry("waiting") } };
      if (c.path === "landing/abort") return { body: { ok: true } };
      return undefined;
    });
    await assert.rejects(attemptLanding({ ...base, api: client(), cwd: os.tmpdir(), maxWaitMs: 0 }), /sıra gelmedi/);
    const abort = calls.find((c) => c.path === "landing/abort");
    assert.ok(abort, "abort çağrılmadı");
    assert.equal(abort!.body?.queue_id, "q1");
    assert.equal(abort!.body?.session_id, "s1");
  });

  it("abort rotası olmayan eski Worker'da complete(status=aborted)'a düşer", async () => {
    mockFetch((c) => {
      if (c.path === "landing/acquire") return { body: acquireResult("waiting") };
      if (c.path === "landing/q1") return { body: { ok: true, entry: entry("waiting") } };
      if (c.path === "landing/complete") return { body: { entry: entry("aborted"), promoted_next: null } };
      return undefined; // landing/abort -> 404 Unknown API route
    });
    await assert.rejects(attemptLanding({ ...base, api: client(), cwd: os.tmpdir(), maxWaitMs: 0 }));
    const complete = calls.find((c) => c.path === "landing/complete");
    assert.equal(complete?.body?.status, "aborted");
  });

  it("git çalışırken jeton yenilenir, push'tan hemen önce doğrulanır, sonra landed bildirilir", async () => {
    const { root, origin, work } = setupRepos();
    try {
      // slow pre-push hook (a network check): longer than one renew interval
      const hook = path.join(work, ".git", "hooks", "pre-push");
      fs.writeFileSync(hook, "#!/bin/sh\nsleep 5\nexit 0\n");
      fs.chmodSync(hook, 0o755);
      let renews = 0;
      mockFetch((c) => {
        if (c.path === "landing/acquire") return { body: acquireResult("token_granted") };
        if (c.path === "landing/renew") {
          renews++;
          return { body: { ok: true, expires_at: Date.now() + 6_000 } };
        }
        if (c.path === "landing/complete") return { body: { entry: entry("landed"), promoted_next: null } };
        return undefined;
      });
      const res = await attemptLanding({ ...base, baseSha: git(work, "merge-base", "origin/main", "HEAD"), api: client(), cwd: work, tokenTtlSeconds: 6 });
      assert.equal(res.kind, "landed");
      const headOnOrigin = git(origin, "rev-parse", "main");
      assert.equal(res.kind === "landed" && res.landedSha, headOnOrigin);
      // >= 1 check right before push + >= 1 timer renew during the 5 s hook (interval 2 s)
      assert.ok(renews >= 2, `yenileme sayısı ${renews}`);
      const renewIdx = calls.findIndex((c) => c.path === "landing/renew");
      const completeIdx = calls.findIndex((c) => c.path === "landing/complete");
      assert.ok(renewIdx >= 0 && renewIdx < completeIdx);
      assert.equal(calls.find((c) => c.path === "landing/complete")?.body?.status, "landed");
      assert.equal(calls.some((c) => c.path === "landing/abort"), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("push öncesi jeton 409 ise push yapılmaz ve kayıt bırakılır", async () => {
    const { root, origin, work } = setupRepos();
    try {
      const before = git(origin, "rev-parse", "main");
      mockFetch((c) => {
        if (c.path === "landing/acquire") return { body: acquireResult("token_granted") };
        if (c.path === "landing/renew") return { status: 409, body: { ok: false, error: "not holder" } };
        if (c.path === "landing/abort") return { body: { ok: true } };
        return undefined;
      });
      await assert.rejects(attemptLanding({ ...base, baseSha: git(work, "merge-base", "origin/main", "HEAD"), api: client(), cwd: work }), LandingTokenLostError);
      assert.equal(git(origin, "rev-parse", "main"), before);
      assert.ok(calls.some((c) => c.path === "landing/abort"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rebase çakışmasında rebase --abort yapılır, dal eski hâlinde kalır, kayıt bırakılır", async () => {
    const { root, origin, work } = setupRepos();
    try {
      // conflicting change on main (through a second clone)
      const other = path.join(root, "other");
      git(root, "clone", "-q", origin, other);
      git(other, "config", "user.email", "o@example.com");
      git(other, "config", "user.name", "O");
      fs.writeFileSync(path.join(other, "shared.txt"), "main tarafı\n");
      git(other, "commit", "-qam", "main change");
      git(other, "push", "-q", "origin", "main");
      fs.writeFileSync(path.join(work, "shared.txt"), "wip tarafı\n");
      git(work, "commit", "-qam", "conflicting wip change");
      const headBefore = git(work, "rev-parse", "HEAD");

      mockFetch((c) => {
        if (c.path === "landing/acquire") return { body: acquireResult("token_granted") };
        if (c.path === "landing/renew") return { body: { ok: true, expires_at: Date.now() + 60_000 } };
        if (c.path === "landing/abort") return { body: { ok: true } };
        return undefined;
      });
      const err = await attemptLanding({ ...base, baseSha: git(work, "merge-base", "origin/main", "HEAD"), api: client(), cwd: work }).then(
        () => null,
        (e: unknown) => e
      );
      assert.ok(err instanceof RebaseConflictError, String(err));
      assert.deepEqual((err as RebaseConflictError).conflictedFiles, ["shared.txt"]);
      assert.equal(git(work, "rev-parse", "HEAD"), headBefore);
      assert.equal(git(work, "rev-parse", "--abbrev-ref", "HEAD"), "wip/task-42");
      assert.equal(fs.existsSync(path.join(work, ".git", "rebase-merge")), false);
      assert.equal(fs.existsSync(path.join(work, ".git", "rebase-apply")), false);
      assert.ok(calls.some((c) => c.path === "landing/abort"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("push yapıldıktan sonra complete başarısız olursa kayıt 'aborted' yapılmaz", async () => {
    const { root, work } = setupRepos();
    try {
      mockFetch((c) => {
        if (c.path === "landing/acquire") return { body: acquireResult("token_granted") };
        if (c.path === "landing/renew") return { body: { ok: true, expires_at: Date.now() + 60_000 } };
        if (c.path === "landing/complete") return { status: 500, body: { ok: false, error: "boom" } };
        if (c.path === "landing/abort") return { body: { ok: true } };
        return undefined;
      });
      await assert.rejects(attemptLanding({ ...base, baseSha: git(work, "merge-base", "origin/main", "HEAD"), api: client(), cwd: work }), /Push yapıldı/);
      assert.equal(calls.some((c) => c.path === "landing/abort"), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("main testten sonra ilerlerse ve kayıt yarım kalırsa", () => {
  beforeEach(() => {
    calls = [];
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const pushOther = (root: string, origin: string, file = "other.txt") => {
    const other = path.join(root, `other-${file}`);
    git(root, "clone", "-q", origin, other);
    git(other, "config", "user.email", "o@example.com");
    git(other, "config", "user.name", "O");
    fs.writeFileSync(path.join(other, file), "x\n");
    git(other, "add", "-A");
    git(other, "commit", "-qm", "other");
    git(other, "push", "-q", "origin", "main");
    return git(other, "rev-parse", "HEAD");
  };
  const brain = (known: () => string | null, complete: (c: Call) => { status?: number; body: unknown }) =>
    mockFetch((c) => {
      if (c.path === "landing/acquire") return { body: acquireResult("token_granted") };
      if (c.path === "landing/renew") return { body: { ok: true, expires_at: Date.now() + 60_000 } };
      if (c.path === "landing/check") return { body: { ok: true, reverify_required: c.body?.onto_sha !== known() } };
      if (c.path === "landing/complete") return complete(c);
      if (c.path === "landing/abort") return { body: { ok: true } };
      return undefined;
    });
  const done = () => ({ body: { entry: entry("landed"), promoted_next: null } });

  it("beynin görmediği commit üzerine push yapmaz; beynin kaydettiği iniş üzerine yapar", async () => {
    const { root, origin, work } = setupRepos();
    try {
      const baseSha = git(work, "rev-parse", "origin/main");
      const outside = pushOther(root, origin);
      brain(() => baseSha, done);
      const res = await attemptLanding({ ...base, baseSha, originMainSha: baseSha, api: client(), cwd: work });
      assert.equal(res.kind, "reverify");
      assert.equal(git(origin, "rev-parse", "main"), outside);
      assert.ok(calls.some((c) => c.path === "landing/abort"));

      brain(() => outside, done);
      const landed = await attemptLanding({ ...base, baseSha, originMainSha: baseSha, api: client(), cwd: work });
      assert.equal(landed.kind, "landed");
      assert.equal(calls.find((c) => c.path === "landing/complete")!.body?.onto_sha, outside);
      assert.equal(calls.find((c) => c.path === "landing/check")!.body?.base_sha, baseSha);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("jeton elde iken test, push edilecek ağaçta koşar; kırmızıysa push yok, araya push girerse yeniden denenir", async () => {
    const { root, origin, work } = setupRepos();
    try {
      const baseSha = git(work, "rev-parse", "origin/main");
      const outside = pushOther(root, origin);
      brain(() => baseSha, done);
      const input = { ...base, baseSha, api: client(), cwd: work };
      await assert.rejects(attemptLanding({ ...input, verifyWhileHolding: async () => Promise.reject(new Error("kırmızı")) }), /kırmızı/);
      assert.equal(git(origin, "rev-parse", "main"), outside);

      await assert.rejects(attemptLanding({ ...input, expectedHead: "0".repeat(40), verifyWhileHolding: async () => {} }), /Sıra beklenirken dal değişti/);
      assert.equal(git(origin, "rev-parse", "main"), outside);

      const raced = await attemptLanding({
        ...input,
        verifyWhileHolding: async () => {
          pushOther(root, origin, "race.txt");
        }
      });
      assert.equal(raced.kind, "reverify");

      // A commit made while the tests run was not tested: neither it nor the tested one goes out.
      const before = git(origin, "rev-parse", "main");
      await assert.rejects(
        attemptLanding({
          ...input,
          verifyWhileHolding: async () => {
            git(work, "commit", "-q", "--allow-empty", "-m", "araya giren");
          }
        }),
        /dal değişti/
      );
      assert.equal(git(origin, "rev-parse", "main"), before);

      let tested = "";
      const res = await attemptLanding({
        ...input,
        verifyWhileHolding: async (onto) => {
          assert.equal(onto, git(work, "rev-parse", "origin/main"));
          tested = git(work, "rev-parse", "HEAD");
        }
      });
      assert.equal(res.kind === "landed" && res.landedSha, tested);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("push'tan hemen sonra öldürülen iniş iz bırakır: not push'tan önce yazılır, push olmadıysa silinir", async () => {
    const { root, origin, work } = setupRepos();
    const pending = path.join(work, ".git", "agent-brain-pushed.json");
    const hook = path.join(work, ".git", "hooks", "pre-push");
    const seen = path.join(work, ".git", "seen.json");
    const before = git(origin, "rev-parse", "main");
    const head = git(work, "rev-parse", "HEAD");
    const input = { ...base, baseSha: before, api: client(), cwd: work };
    try {
      brain(() => before, done);
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      fs.writeFileSync(hook, "#!/bin/sh\ncp .git/agent-brain-pushed.json .git/seen.json\nexit 1\n", { mode: 0o755 });
      await assert.rejects(attemptLanding(input), /push/);
      assert.equal((JSON.parse(fs.readFileSync(seen, "utf8")) as { landed_sha: string }[])[0]!.landed_sha, head);
      assert.equal(git(origin, "rev-parse", "main"), before);
      assert.equal(fs.existsSync(pending), false);
      assert.ok(calls.some((c) => c.path === "landing/abort"));

      // The server took the push, then the connection dropped.
      fs.rmSync(hook);
      calls = [];
      await assert.rejects(
        attemptLanding({
          ...input,
          push: async (hooks) => {
            await hooks.beforePush!(before, head);
            git(work, "push", "-q", "origin", "HEAD:main");
            throw new Error("bağlantı koptu");
          }
        }),
        /commit main'de/
      );
      assert.equal(calls.some((c) => c.path === "landing/abort"), false);
      await flushPushedLandings(client(), work, "main", () => {});
      assert.equal(calls.at(-1)!.body?.landed_sha, head);
      assert.equal(fs.existsSync(pending), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("kayıt başka bir commit'le kapanmışsa BAŞARILI demez", async () => {
    const { root, work } = setupRepos();
    try {
      const baseSha = git(work, "rev-parse", "origin/main");
      brain(() => baseSha, () => ({ status: 409, body: { ok: false, code: "already_landed", error: "zaten indi" } }));
      await assert.rejects(attemptLanding({ ...base, baseSha, api: client(), cwd: work }), /Push yapıldı.*zaten indi/);
      // Nothing more can be recorded; the note must not stop every later landing.
      await flushPushedLandings(client(), work, "main", () => {});
      assert.equal(fs.existsSync(path.join(work, ".git", "agent-brain-pushed.json")), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("beyin arada yanıt vermezse iniş düşmez; aynı koşu hep aynı deneme kimliğini gönderir", async () => {
    const { root, origin, work } = setupRepos();
    try {
      const baseSha = git(work, "rev-parse", "origin/main");
      const failed = new Set<string>();
      let polls = 0;
      mockFetch((c) => {
        if (!failed.has(c.path)) {
          failed.add(c.path);
          if (c.path === "landing/renew") throw new TypeError("fetch failed");
          return { status: 503, body: { ok: false, error: "overloaded" } };
        }
        if (c.path === "landing/acquire") return { body: acquireResult(polls === 0 ? "waiting" : "token_granted") };
        // The place in the queue ran out meanwhile: queue again instead of throwing the tests away.
        if (c.path === "landing/q1") return ++polls, { body: { ok: true, entry: entry("aborted") } };
        if (c.path === "landing/renew") return { body: { ok: true, expires_at: Date.now() + 60_000 } };
        if (c.path === "landing/complete") return done();
        return undefined;
      });
      const res = await attemptLanding({ ...base, baseSha, api: client(), cwd: work });
      assert.equal(res.kind === "landed" && res.landedSha, git(origin, "rev-parse", "main"));
      const ids = calls.filter((c) => c.path === "landing/acquire").map((c) => c.body?.attempt_id);
      assert.equal(ids.length, 3);
      assert.equal(new Set(ids).size, 1);
      assert.ok(ids[0]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("push'tan sonra jeton dolduysa kayıt gerekçeyle tamamlanır; sunucu yoksa sonraki iniş tamamlar", async () => {
    const { root, work } = setupRepos();
    const pending = path.join(work, ".git", "agent-brain-pushed.json");
    try {
      const baseSha = git(work, "rev-parse", "origin/main");
      const expired = (c: Call) => (c.body?.override_reason ? done() : { status: 409, body: { ok: false, code: "expired", error: "süre" } });
      brain(() => baseSha, () => ({ status: 500, body: { ok: false, error: "boom" } }));
      await assert.rejects(attemptLanding({ ...base, baseSha, api: client(), cwd: work }), /Yeniden push gerekmez/);
      assert.equal((JSON.parse(fs.readFileSync(pending, "utf8")) as unknown[]).length, 1);

      await assert.rejects(flushPushedLandings(client(), work, "main", () => {}), /kaydedilemiyor/);
      brain(() => baseSha, expired);
      await flushPushedLandings(client(), work, "main", () => {});
      assert.equal(calls.at(-1)!.body?.landed_sha, git(work, "rev-parse", "HEAD"));
      assert.equal(fs.existsSync(pending), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
