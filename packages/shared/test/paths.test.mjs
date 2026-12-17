// #1 toRepoRelativePath / normalizeRepoPath. Runs against the built dist (pnpm build first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { toRepoRelativePath, isAbsolutePathLike, normalizeRepoPath } from "../dist/index.js";

const WIN_ROOT = "C:\\Users\\Talha\\Desktop\\hadiaiai-hadiii";
const POSIX_ROOT = "/home/user/hadiaiai-hadiii";

test("Windows absolute paths are stripped of the repo root case-insensitively", () => {
  const cases = [
    ["C:\\Users\\Talha\\Desktop\\hadiaiai-hadiii\\src\\a.ts", "src/a.ts"],
    ["c:\\users\\talha\\desktop\\HADIAIAI-HADIII\\src\\Pages\\X.tsx", "src/Pages/X.tsx"],
    ["c:/Users/Talha/Desktop/hadiaiai-hadiii/supabase/functions/_shared/cors.ts", "supabase/functions/_shared/cors.ts"],
    ["C:/Users/Talha/Desktop/hadiaiai-hadiii/src/./lib/../lib/x.ts", "src/lib/x.ts"],
    ["\\\\?\\C:\\Users\\Talha\\Desktop\\hadiaiai-hadiii\\src\\a.ts", "src/a.ts"],
    ["\\\\.\\C:\\Users\\Talha\\Desktop\\hadiaiai-hadiii\\src\\a.ts", "src/a.ts"],
    ["  C:\\Users\\Talha\\Desktop\\hadiaiai-hadiii\\src\\a.ts  ", "src/a.ts"]
  ];
  for (const [input, want] of cases) {
    assert.equal(toRepoRelativePath(input, { repoRoot: WIN_ROOT }), want, input);
  }
  // root with trailing separator and different case
  assert.equal(
    toRepoRelativePath("C:\\Users\\Talha\\Desktop\\hadiaiai-hadiii\\src\\a.ts", { repoRoot: "c:/users/talha/desktop/hadiaiai-hadiii/" }),
    "src/a.ts"
  );
});

test("UNC and \\\\?\\UNC paths", () => {
  const root = "\\\\NAS\\Projeler\\hadiaiai-hadiii";
  assert.equal(toRepoRelativePath("\\\\nas\\projeler\\hadiaiai-hadiii\\src\\a.ts", { repoRoot: root }), "src/a.ts");
  assert.equal(toRepoRelativePath("\\\\?\\UNC\\NAS\\Projeler\\hadiaiai-hadiii\\src\\a.ts", { repoRoot: root }), "src/a.ts");
  assert.equal(toRepoRelativePath("//NAS/Projeler/hadiaiai-hadiii/src/a.ts", { repoRoot: root }), "src/a.ts");
  // a different share does not match
  assert.equal(toRepoRelativePath("\\\\NAS\\Other\\hadiaiai-hadiii\\src\\a.ts", { repoRoot: root }), null);
});

test("POSIX absolute paths are stripped of the root, case-sensitively by default", () => {
  assert.equal(toRepoRelativePath("/home/user/hadiaiai-hadiii/src/a.ts", { repoRoot: POSIX_ROOT }), "src/a.ts");
  assert.equal(toRepoRelativePath("/home/user/hadiaiai-hadiii//src/../src/a.ts", { repoRoot: POSIX_ROOT + "/" }), "src/a.ts");
  assert.equal(toRepoRelativePath("/home/user/HADIAIAI-HADIII/src/a.ts", { repoRoot: POSIX_ROOT }), null);
  assert.equal(
    toRepoRelativePath("/Users/talha/HADIAIAI-HADIII/src/a.ts", { repoRoot: "/Users/talha/hadiaiai-hadiii", caseInsensitive: true }),
    "src/a.ts"
  );
  // sibling dir with the root as a name prefix is NOT inside the repo
  assert.equal(toRepoRelativePath("/home/user/hadiaiai-hadiii-old/src/a.ts", { repoRoot: POSIX_ROOT }), null);
});

test("WSL /mnt/<drive> and Git Bash /c/ paths match Windows roots and vice versa", () => {
  assert.equal(toRepoRelativePath("/mnt/c/Users/Talha/Desktop/hadiaiai-hadiii/src/a.ts", { repoRoot: WIN_ROOT }), "src/a.ts");
  assert.equal(toRepoRelativePath("/c/Users/Talha/Desktop/hadiaiai-hadiii/src/a.ts", { repoRoot: WIN_ROOT }), "src/a.ts");
  assert.equal(
    toRepoRelativePath("C:\\Users\\Talha\\Desktop\\hadiaiai-hadiii\\src\\a.ts", { repoRoot: "/mnt/c/Users/Talha/Desktop/hadiaiai-hadiii" }),
    "src/a.ts"
  );
  assert.equal(
    toRepoRelativePath("/mnt/c/Users/Talha/Desktop/hadiaiai-hadiii/src/a.ts", { repoRoot: "/mnt/c/Users/Talha/Desktop/hadiaiai-hadiii" }),
    "src/a.ts"
  );
});

test("repoRoots: second machine's root is tried after the first", () => {
  const opts = { repoRoot: POSIX_ROOT, repoRoots: [WIN_ROOT, "D:\\kod\\hadiaiai-hadiii"] };
  assert.equal(toRepoRelativePath("D:\\kod\\hadiaiai-hadiii\\shared\\x.ts", opts), "shared/x.ts");
  assert.equal(toRepoRelativePath("C:\\Users\\Talha\\Desktop\\hadiaiai-hadiii\\shared\\x.ts", opts), "shared/x.ts");
});

test("fallback: strip up to the known repo directory name when no root matches", () => {
  const opts = { repoRoot: POSIX_ROOT, repoDirName: "hadiaiai-hadiii" };
  assert.equal(toRepoRelativePath("C:\\Users\\Other\\Documents\\hadiaiai-hadiii\\src\\a.ts", opts), "src/a.ts");
  assert.equal(toRepoRelativePath("C:\\Users\\Other\\Documents\\HADIAIAI-HADIII\\src\\a.ts", opts), "src/a.ts");
  assert.equal(toRepoRelativePath("/root/hadiaiai-hadiii/src/a.ts", { repoDirName: "hadiaiai-hadiii" }), "src/a.ts");
  // the repo dir itself (no file below it) is not a file inside the repo
  assert.equal(toRepoRelativePath("/root/hadiaiai-hadiii", { repoDirName: "hadiaiai-hadiii" }), null);
  // no root, no dir name: caller decides
  assert.equal(toRepoRelativePath("/somewhere/else/src/a.ts", {}), null);
  assert.equal(toRepoRelativePath("C:\\x\\src\\a.ts"), null);
  assert.equal(toRepoRelativePath("/home/user/x/src/a.ts", { repoDirName: "hadiaiai-hadiii" }), null);
});

test("relative inputs stay repo-relative; .. never escapes", () => {
  assert.equal(toRepoRelativePath("src/a.ts"), "src/a.ts");
  assert.equal(toRepoRelativePath("./src/a.ts"), "src/a.ts");
  assert.equal(toRepoRelativePath(".\\src\\a.ts"), "src/a.ts");
  assert.equal(toRepoRelativePath("src/x/../a.ts"), "src/a.ts");
  assert.equal(toRepoRelativePath("src/./a.ts/"), "src/a.ts");
  assert.equal(toRepoRelativePath("../a.ts"), null);
  assert.equal(toRepoRelativePath("src/../../a.ts"), null);
  assert.equal(toRepoRelativePath(".."), null);
  assert.equal(toRepoRelativePath("."), null);
  assert.equal(toRepoRelativePath(""), null);
  assert.equal(toRepoRelativePath("   "), null);
  assert.equal(toRepoRelativePath("~/.claude/CLAUDE.md"), null);
  assert.equal(toRepoRelativePath("C:foo\\a.ts"), null);
  assert.equal(toRepoRelativePath("src/a\0.ts"), null);
});

test("relative inputs with cwd (session started in a sub-directory)", () => {
  const opts = { repoRoot: POSIX_ROOT, cwd: POSIX_ROOT + "/supabase/functions" };
  assert.equal(toRepoRelativePath("_shared/cors.ts", opts), "supabase/functions/_shared/cors.ts");
  assert.equal(toRepoRelativePath("../migrations/x.sql", opts), "supabase/migrations/x.sql");
  assert.equal(toRepoRelativePath("../../../outside.txt", opts), null);
  // cwd alone acts as the root
  assert.equal(toRepoRelativePath("/home/user/hadiaiai-hadiii/src/a.ts", { cwd: POSIX_ROOT }), "src/a.ts");
  assert.equal(toRepoRelativePath("src/a.ts", { cwd: WIN_ROOT }), "src/a.ts");
});

test("absolute .. cannot climb out of the repo", () => {
  assert.equal(toRepoRelativePath("/home/user/hadiaiai-hadiii/../secret/a.ts", { repoRoot: POSIX_ROOT }), null);
  assert.equal(toRepoRelativePath("/home/user/hadiaiai-hadiii/src/../../hadiaiai-hadiii/src/a.ts", { repoRoot: POSIX_ROOT }), "src/a.ts");
  assert.equal(toRepoRelativePath("/home/user/hadiaiai-hadiii", { repoRoot: POSIX_ROOT }), null);
  assert.equal(toRepoRelativePath("/home/user/hadiaiai-hadiii/", { repoRoot: POSIX_ROOT }), null);
});

test("nested Claude Code worktrees map to the same repo path", () => {
  assert.equal(
    toRepoRelativePath("C:\\Users\\Talha\\Desktop\\hadiaiai-hadiii\\.claude\\worktrees\\agent-a1\\src\\a.ts", { repoRoot: WIN_ROOT }),
    "src/a.ts"
  );
  assert.equal(
    toRepoRelativePath("/home/user/hadiaiai-hadiii/.claude/worktrees/x/src/a.ts", { repoRoot: POSIX_ROOT, nestedWorktreeDirs: [] }),
    ".claude/worktrees/x/src/a.ts"
  );
  // a file directly in .claude/worktrees/<name> without anything below stays as-is
  assert.equal(toRepoRelativePath(".claude/worktrees/x"), ".claude/worktrees/x");
});

test("never returns an absolute path or ..", () => {
  const inputs = [
    "/etc/passwd", "C:\\Windows\\system32", "..\\..\\x", "/home/user/hadiaiai-hadiii/../../etc/passwd",
    "\\\\server\\share", "//", "/", "C:\\", "\\\\?\\", "a/../../b"
  ];
  for (const input of inputs) {
    const out = toRepoRelativePath(input, { repoRoot: POSIX_ROOT, repoDirName: "hadiaiai-hadiii" });
    if (out !== null) {
      assert.ok(!out.startsWith("/") && !/^[A-Za-z]:/.test(out) && !out.split("/").includes(".."), `${input} -> ${out}`);
    }
  }
});

test("isAbsolutePathLike", () => {
  assert.equal(isAbsolutePathLike("C:\\x"), true);
  assert.equal(isAbsolutePathLike("/x"), true);
  assert.equal(isAbsolutePathLike("\\\\srv\\share\\x"), true);
  assert.equal(isAbsolutePathLike("src/x"), false);
});

test("normalizeRepoPath keeps relative behaviour, no longer fakes relative paths from absolute ones", () => {
  assert.equal(normalizeRepoPath("src\\a.ts"), "src/a.ts");
  assert.equal(normalizeRepoPath("./src/a.ts"), "src/a.ts");
  assert.equal(normalizeRepoPath(" src/a.ts "), "src/a.ts");
  assert.equal(normalizeRepoPath("src/a.ts"), "src/a.ts");
  // previously "home/user/repo/src/a.ts" — a key that silently matched nothing
  assert.equal(normalizeRepoPath("/home/user/repo/src/a.ts"), "/home/user/repo/src/a.ts");
  assert.equal(normalizeRepoPath("C:\\Users\\x\\repo\\src\\a.ts"), "C:/Users/x/repo/src/a.ts");
});
