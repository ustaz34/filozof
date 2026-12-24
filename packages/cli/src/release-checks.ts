import { say } from "@agent-brain/shared";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findOnPath } from "./detect.js";
import { tryRunGit } from "./git.js";

/**
 * What happens to a landed commit afterwards (CI, the deploy of the hosting provider) is written on
 * GitHub minutes later, when the session that landed it is already on something else. A detached
 * process reads those results and tells that session what it broke.
 */

export interface GithubRepo {
  host: string;
  owner: string;
  name: string;
}

export type CheckState = "ok" | "failed" | "pending" | "none";
export interface Check {
  name: string;
  state: CheckState;
  url?: string;
}
/** Newest first; the landed commit is the first one. */
export type CheckHistory = Array<{ sha: string; checks: Check[] }>;

export interface BrokenCheck {
  name: string;
  url?: string;
  /** The last older commit on which this check passed; absent when it has not been seen before. */
  last_ok_sha?: string;
}

/** `git@github.com:o/n.git`, `https://github.com/o/n`, `ssh://git@host/o/n`. */
export function parseGithubRemote(url: string): GithubRepo | null {
  const m = /^(?:https?:\/\/(?:[^@/]*@)?|ssh:\/\/(?:[^@/]*@)?|git@)([a-z0-9.-]+)(?::\d+)?[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m && /(^|\.)github\./i.test(m[1]!) ? { host: m[1]!.toLowerCase(), owner: m[2]!, name: m[3]! } : null;
}

const QUERY = `query($owner:String!,$name:String!,$oid:GitObjectID!){repository(owner:$owner,name:$name){object(oid:$oid){... on Commit{history(first:50){nodes{oid statusCheckRollup{contexts(first:100){nodes{__typename ... on CheckRun{name conclusion status detailsUrl checkSuite{app{name} workflowRun{workflow{name}}}} ... on StatusContext{context state targetUrl}}}}}}}}}}`;

const FAILED = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR"]);

interface ApiContext {
  name?: string;
  conclusion?: string | null;
  status?: string;
  detailsUrl?: string | null;
  checkSuite?: { app?: { name?: string } | null; workflowRun?: { workflow?: { name?: string } } | null } | null;
  context?: string;
  state?: string;
  targetUrl?: string | null;
}

/** null: the answer does not have the commit (yet). */
export function readHistory(answer: unknown): CheckHistory | null {
  const nodes = (answer as { data?: { repository?: { object?: { history?: { nodes?: unknown[] } } | null } | null } })?.data?.repository?.object?.history?.nodes;
  if (!Array.isArray(nodes)) return null;
  return nodes.map((n) => {
    const node = n as { oid: string; statusCheckRollup?: { contexts?: { nodes?: ApiContext[] } } | null };
    return {
      sha: node.oid,
      checks: (node.statusCheckRollup?.contexts?.nodes ?? []).map((c): Check => {
        const from = c.checkSuite?.workflowRun?.workflow?.name ?? c.checkSuite?.app?.name;
        const result = c.context !== undefined ? c.state : c.status === "COMPLETED" ? c.conclusion : "PENDING";
        const url = c.detailsUrl ?? c.targetUrl;
        return {
          name: c.context ?? (from ? `${from}: ${c.name}` : (c.name ?? "?")),
          // Cancelled, skipped, neutral, waiting for approval: says nothing about the code.
          state: result === "SUCCESS" ? "ok" : FAILED.has(result ?? "") ? "failed" : result === "PENDING" || result === "EXPECTED" ? "pending" : "none",
          ...(url ? { url } : {})
        };
      })
    };
  });
}

/** Two checks of one name on one commit: one red one makes it red. */
const stateOf = (checks: Check[], name: string): CheckState => {
  const states = checks.filter((c) => c.name === name).map((c) => c.state);
  return (["failed", "pending", "ok"] as const).find((s) => states.includes(s)) ?? "none";
};

/** The checks this commit turned red. One that was red before it is somebody else's news. */
export function newlyBroken(history: CheckHistory): BrokenCheck[] {
  const [landed, ...older] = history;
  const out: BrokenCheck[] = [];
  for (const check of landed?.checks ?? []) {
    if (check.state !== "failed" || out.some((b) => b.name === check.name)) continue;
    const before = older.find((c) => ["ok", "failed"].includes(stateOf(c.checks, check.name)));
    if (before && stateOf(before.checks, check.name) === "failed") continue;
    out.push({ name: check.name, ...(check.url ? { url: check.url } : {}), ...(before ? { last_ok_sha: before.sha } : {}) });
  }
  return out;
}

/** `error` says why GitHub could not be asked. */
export function askGithub(repo: GithubRepo, sha: string): { history: CheckHistory | null } | { error: string } {
  // By its full path: a bare name is also looked up in the current folder on Windows.
  const gh = findOnPath(process.platform === "win32" ? "gh.exe" : "gh");
  if (!gh || !path.isAbsolute(gh)) return { error: say("GitHub CLI (gh) kurulu değil", "the GitHub CLI (gh) is not installed") };
  const { BRAIN_API_KEY: _key, AGENT_BRAIN_WATCH_JOB: _job, ...env } = process.env;
  const res = spawnSync(
    gh,
    ["api", "graphql", "--hostname", repo.host, "-f", `query=${QUERY}`, "-f", `owner=${repo.owner}`, "-f", `name=${repo.name}`, "-f", `oid=${sha}`],
    { encoding: "utf8", timeout: 30_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, cwd: os.tmpdir(), env: { ...env, GH_PROMPT_DISABLED: "1" } }
  );
  if (res.error) return { error: res.error.message };
  if (res.status !== 0) return { error: (res.stderr || say("gh hata verdi", "gh reported an error")).trim().split("\n")[0]!.slice(0, 200) };
  try {
    return { history: readHistory(JSON.parse(res.stdout)) };
  } catch {
    return { error: say("gh yanıtı okunamadı", "the answer of gh could not be read") };
  }
}

const POLL_MS = 60_000;
/** Providers add their check some time after the push; a commit without any by then has none. */
const SETTLE_MS = 10 * 60_000;
const MAX_MS = 60 * 60_000;

export async function watchChecks(deps: {
  ask: () => { history: CheckHistory | null } | { error: string };
  report: (broken: BrokenCheck[]) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}): Promise<void> {
  const start = deps.now();
  const told = new Set<string>();
  for (;;) {
    await deps.sleep(POLL_MS);
    const waited = deps.now() - start;
    const answer = deps.ask();
    // A dropped connection is asked again until the time is up.
    if ("history" in answer && answer.history) {
      const fresh = newlyBroken(answer.history).filter((b) => !told.has(b.name));
      if (fresh.length > 0) {
        try {
          await deps.report(fresh);
          fresh.forEach((b) => told.add(b.name));
        } catch {
          // the next round sends it again
          if (waited < MAX_MS) continue;
        }
      }
      if (waited >= SETTLE_MS && !answer.history[0]?.checks.some((c) => c.state === "pending")) return;
    }
    if (waited >= MAX_MS) return;
  }
}

export interface WatchJob {
  repo: GithubRepo;
  sha: string;
  sessionId: string;
  taskId?: string;
  baseUrl: string;
  projectId: string;
}

/** Starts the watch and says so; without GitHub or `gh` there is nothing to watch. */
export function startCheckWatch(cwd: string, job: Omit<WatchJob, "repo">, apiKey: string): string | null {
  if (process.env.AGENT_BRAIN_WATCH_CHECKS === "0") return null;
  const repo = parseGithubRemote(tryRunGit(["remote", "get-url", "origin"], cwd) ?? "");
  if (!repo) return null;
  const first = askGithub(repo, job.sha);
  if ("error" in first) return say(`GitHub denetimleri (CI, yayın) izlenemiyor: ${first.error}.`, `The GitHub checks (CI, deploys) cannot be watched: ${first.error}.`);
  const child = spawn(process.execPath, [fileURLToPath(new URL("./release-checks-main.js", import.meta.url))], {
    // Not in the work tree: Windows does not delete a folder a process stands in.
    cwd: os.tmpdir(),
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    // The key goes through the environment, never on a command line others can list.
    env: { ...process.env, BRAIN_API_KEY: apiKey, AGENT_BRAIN_WATCH_JOB: JSON.stringify({ ...job, repo } satisfies WatchJob) }
  });
  child.on("error", () => {});
  child.unref();
  return say(
    "GitHub denetimleri (CI, yayın) arka planda izleniyor; bu inişle bozulan olursa oturuma haber verilir.",
    "The GitHub checks (CI, deploys) are watched in the background; if this landing breaks one, the session is told."
  );
}
