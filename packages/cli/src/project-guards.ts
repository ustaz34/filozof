import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type AgentBrainConfig, AgentBrainConfigSchema, DEFAULT_LANE_TIMEOUT_MINUTES, type LaneConfig, classifyChangedFiles, say } from "@agent-brain/shared";
import { detectPackageManager } from "./detect.js";

/**
 * The Trunkmates checkout to deploy: the one this command is run in, else the one it was installed from.
 * Never the folder it happens to be run in: that may be a project with a Worker of its own.
 */
export function ownRepoDir(cwd: string, installed = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..")): string {
  for (const dir of [cwd, installed]) {
    try {
      if (/"name"\s*:\s*"@agent-brain\/worker"/.test(fs.readFileSync(path.join(dir, "packages", "worker", "package.json"), "utf8"))) return dir;
    } catch {
      /* not it */
    }
  }
  throw new Error(say(
    "Trunkmates'in kendi klasörü bulunamadı; hiçbir şey yayınlanmadı. 'trunkmates setup --deploy' komutunu klonladığınız Trunkmates klasöründe çalıştırın.",
    "The folder of Trunkmates itself was not found; nothing was deployed. Run 'trunkmates setup --deploy' in the Trunkmates folder you cloned."
  ));
}

/** How a lane is named among the changed tests, and how to tell such a name from a file. */
const laneName = (id: string) => `${say("şerit", "lane")} ${id}`;
export const isLaneName = (name: string) => /^(şerit|lane) /.test(name);

/** How `command` is run and judged when these lanes share it: the first lane that says something decides. */
export function laneRun(matched: LaneConfig[], command: string) {
  const lanes = matched.filter((l) => l.testCommand === command);
  return {
    report: lanes.find((l) => l.testReport)?.testReport,
    timeoutMinutes: lanes.find((l) => l.timeoutMinutes)?.timeoutMinutes ?? DEFAULT_LANE_TIMEOUT_MINUTES,
    limits: { memoryPerWorkerMb: lanes.find((l) => l.memoryPerWorkerMb)?.memoryPerWorkerMb, maxWorkers: lanes.find((l) => l.maxWorkers)?.maxWorkers }
  };
}

/** The package scripts a command can call, as a test on their name: `npm t`, `npm:unit`, `test:*`, `/^test:/`. */
function callsOf(command: string): (name: string) => boolean {
  const names = new Set<string>();
  const patterns: RegExp[] = [];
  // A selector like /^(a|b)$/ holds characters a shell would split at: taken out first.
  const selectors: string[] = [];
  const rest = command.replace(/(^|[\s"'])(?:[a-z]+:)?(\/\S+\/)(?=$|[\s"'])/g, (_all, before: string, s: string) => (selectors.push(s), `${before} `));
  const words = rest.split(/[\s;&|"'()]+/);
  // `npm:unit` calls "unit" (concurrently), and may also be a script's whole name.
  for (const word of [...selectors, ...words, ...words.map((w) => w.replace(/^(npm|pnpm|yarn|bun|node):/, ""))]) {
    names.add(word);
    if (word === "t" || word === "tst") names.add("test");
    const regex = /^\/(.+)\/$/.exec(word)?.[1];
    // `{workers}` or a lone `*` names no script.
    if (regex === undefined && !(/[*{]/.test(word) && /\w/.test(word.replace(/\{[^}]*\}/g, "")))) continue;
    try {
      patterns.push(new RegExp(regex ?? `^${word.split(/\*+|\{[^}]*\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`));
    } catch {
      /* not a pattern */
    }
  }
  return (name) => names.has(name) || patterns.some((p) => p.test(name));
}

const isPackage = (f: string) => path.posix.basename(f) === "package.json";
const scripts = (json: string | null): Record<string, unknown> => {
  try {
    return (JSON.parse(json ?? "") as { scripts?: Record<string, unknown> }).scripts ?? {};
  } catch {
    return {};
  }
};
/**
 * The commands behind the lanes' tests, with the folder each runs in. A script may only call another one,
 * also of another package: followed as far as names go.
 */
export function commandsOf(config: AgentBrainConfig, files: string[], read: (file: string) => string | null) {
  const packages = files.filter(isPackage).map((file) => ({ file, was: scripts(read(file)), used: new Set<string>() }));
  const commands = config.lanes.map((l) => ({ command: l.testCommand, dir: "" }));
  for (let i = 0; i < commands.length; i++) {
    const calls = callsOf(commands[i]!.command);
    for (const { file, was, used } of packages) {
      for (const n of Object.keys(was)) {
        if (used.has(n) || !(calls(n) || (/^(pre|post)./.test(n) && calls(n.replace(/^(pre|post)/, ""))))) continue;
        used.add(n);
        commands.push({ command: String(was[n]), dir: path.posix.dirname(file).replace(/^\.$/, "") });
      }
    }
  }
  return { commands, packages };
}

/**
 * What this landing changes about its own test: the command a file is tested with, how its result is
 * judged, or the package script behind the command. An agent that cannot get a test green could otherwise
 * change what "green" means and land on that. `before`: a file as it is in the base commit.
 */
export function changedTests(before: (file: string) => string | null, now: AgentBrainConfig, changed: string[], tracked: string[], read: (file: string) => string | null): string[] {
  const text = before(".agent-brain.json");
  let old: AgentBrainConfig;
  try {
    old = AgentBrainConfigSchema.parse(JSON.parse((text ?? "").replace(/^\uFEFF/, "")));
  } catch {
    return []; // not in the base commit: there is nothing it could weaken
  }
  const out = new Set<string>();
  if (changed.includes(".agent-brain.json")) {
    // Lanes that share a command also share how it is judged, and which one decides depends on the files of
    // a landing, also of a later one. One rule for all of them: it has to stay. More than one, an unset one
    // included: then every lane, its files and their order have to stay.
    const said = (c: AgentBrainConfig, cmd: string) => {
      const lanes = c.lanes.filter((l) => l.testCommand === cmd).map((l) => ({ rule: [l.testReport ?? null, l.timeoutMinutes ?? DEFAULT_LANE_TIMEOUT_MINUTES], files: [l.paths, l.exclude ?? []] }));
      const rules = new Set(lanes.map((l) => JSON.stringify(l.rule)));
      return rules.size === 1 ? [...rules][0] : JSON.stringify(lanes);
    };
    for (const l of old.lanes) if (now.lanes.some((n) => n.testCommand === l.testCommand) && said(old, l.testCommand) !== said(now, l.testCommand)) out.add(laneName(l.id));
    // The same reading as the run itself, file by file.
    const runs = (c: AgentBrainConfig, file: string) => {
      const { matchedLanes, testCommands } = classifyChangedFiles(c, [file]);
      return testCommands.map((cmd) => {
        const { report, timeoutMinutes } = laneRun(matchedLanes, cmd);
        return [matchedLanes.find((l) => l.testCommand === cmd)!.id, JSON.stringify([cmd, report ?? null, timeoutMinutes])] as const;
      });
    };
    for (const file of new Set([...tracked, ...changed])) {
      const has = new Set(runs(now, file).map(([, j]) => j));
      for (const [id, j] of runs(old, file)) if (!has.has(j)) out.add(laneName(id));
    }
  }
  const touched = changed.filter(isPackage);
  if (touched.length === 0) return [...out].sort();
  // A file this landing does not change is the same on disk as in the base commit.
  const { packages } = commandsOf(old, [...new Set([...tracked, ...changed])], (f) => (touched.includes(f) ? before(f) : read(f)));
  for (const { file, was, used } of packages.filter((p) => touched.includes(p.file))) {
    const is = scripts(read(file));
    for (const n of used) for (const m of [n, `pre${n}`, `post${n}`]) if (is[m] !== was[m]) out.add(`${file} › ${m}`);
  }
  return [...out].sort();
}

/** What a new worktree lacks: git only brings the tracked files. */
export function worktreeSteps(dir: string): string[] {
  const has = (f: string) => fs.existsSync(path.join(dir, f));
  const steps: string[] = [];
  if (has("package.json") && !has("node_modules")) steps.push(say(
    `${detectPackageManager(dir)} install (yeni kopyada node_modules yok)`,
    `${detectPackageManager(dir)} install (the new work tree has no node_modules)`
  ));
  if (has(".gitmodules")) steps.push("git submodule update --init --recursive");
  return steps;
}
