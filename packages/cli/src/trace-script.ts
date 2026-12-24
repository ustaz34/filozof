/**
 * Loaded with `--require` into every Node process of a traced lane test. Writes what each test file
 * takes from the repository: files opened or looked for, directories listed, modules loaded, programs
 * started. One JSON line per new fact: [test file, kind, value].
 *   f file (also one that was not there)   d directory listed   D directory listed recursively
 *   n Node child (traced like its parent)   x a program we cannot look into
 * Lines are written at once: a test worker is killed, not ended.
 * In the main process of vitest it also adds the chosen test files as filters, so no command line gets
 * too long and the lane's own command is used unchanged. Filters the command has itself are replaced:
 * vitest runs what any of them matches.
 */
export const TRACE_SCRIPT = String.raw`"use strict";
(() => {
  const env = process.env;
  const roots = (env.AGENT_BRAIN_TRACE_ROOTS || "").split("|").filter(Boolean).map((r) => r.replace(/\\/g, "/").replace(/\/$/, ""));
  if (roots.length === 0) return;
  const fs = require("node:fs");
  const path = require("node:path");
  // Set by the test that started this process; the test files of a nested runner are not the lane's.
  const parentTest = env.AGENT_BRAIN_TRACE_TEST || null;
  const slash = (p) => String(p).replace(/\\/g, "/");

  const list = env.AGENT_BRAIN_TEST_FILES;
  if (list && !parentTest && require("node:worker_threads").isMainThread && /\/vitest\/(vitest|dist\/cli)\.m?js$/.test(slash(process.argv[1] || ""))) {
    const files = JSON.parse(fs.readFileSync(list, "utf8"));
    // A word after an option may be its value: that one stays, and more runs than has to.
    const isFilter = (x, i) => i > 1 && !x.startsWith("-") && !/^-[^=]*$/.test(process.argv[i - 1]) && !(i === 2 && /^(run|watch|dev|related|bench|list)$/.test(x));
    const own = process.argv.filter(isFilter).map((x) => slash(x).replace(/^(\.\/)+/, "").replace(/:\d+$/, ""));
    const chosen = files.map((f) => roots[0] + "/" + f).filter((f) => own.length === 0 || own.some((x) => f.toLowerCase().includes(x.toLowerCase())));
    process.argv = [...process.argv.filter((x, i) => !isFilter(x, i)), ...(chosen.length ? chosen : [roots[0] + "/.agent-brain-no-test"]), "--passWithNoTests"];
  }

  const dir = env.AGENT_BRAIN_TRACE_DIR;
  if (!dir) return;
  const cp = require("node:child_process");
  const mod = require("node:module");
  const url = require("node:url");
  const { threadId, isMainThread } = require("node:worker_threads");
  const { openSync, writeSync } = fs;
  const fold = process.platform === "win32" || process.platform === "darwin" ? (s) => s.toLowerCase() : (s) => s;
  const bases = roots.map((r) => ({ raw: r, key: fold(r) }));
  const rel = (p) => {
    try {
      if (typeof p === "number" || p === undefined || p === null) return null;
      if (Buffer.isBuffer(p)) p = p.toString();
      else if (typeof p === "object" && p.href) p = url.fileURLToPath(p);
      if (typeof p !== "string") return null;
      if (/^file:/.test(p)) p = url.fileURLToPath(p);
      const abs = slash(path.resolve(p)).replace(/^\/\/\?\//, "");
      const key = fold(abs);
      for (const b of bases) {
        if (key === b.key) return ".";
        if (!key.startsWith(b.key + "/")) continue;
        const r = abs.slice(b.raw.length + 1);
        return /(^|\/)(node_modules|\.git)(\/|$)/.test(r) ? null : r;
      }
    } catch {}
    return null;
  };

  let fd = null;
  const seen = new Set();
  const write = (test, kind, value) => {
    const line = JSON.stringify([test, kind, value]) + "\n";
    if (seen.has(line)) return;
    seen.add(line);
    if (fd === null) fd = openSync(path.join(dir, process.pid + "-" + threadId + ".jsonl"), "a");
    writeSync(fd, line);
  };

  let watched = null;
  let first = null;
  // Modules reach a vitest worker through its server, not through the file system.
  const watchModules = (w, test) => {
    const add = (id) => {
      const r = rel(String(id).replace(/^\/@fs\//, "/").replace(/^\/([A-Za-z]:)/, "$1").replace(/[?#].*$/, ""));
      if (r !== null) write(test, "f", r);
    };
    const nodes = w.evaluatedModules;
    if (nodes && typeof nodes.ensureModule === "function") {
      for (const id of nodes.idToModuleMap ? nodes.idToModuleMap.keys() : []) add(id);
      const ensure = nodes.ensureModule;
      nodes.ensureModule = function (id, u) { add(id); return ensure.call(this, id, u); };
    }
    const cache = w.moduleCache;
    if (cache && typeof cache.set === "function") {
      if (typeof cache.keys === "function") for (const id of cache.keys()) add(id);
      const set = cache.set;
      cache.set = function (id, m) { add(id); return set.call(this, id, m); };
      if (typeof cache.setByModuleId === "function") {
        const byId = cache.setByModuleId;
        cache.setByModuleId = function (id, m) { add(id); return byId.call(this, id, m); };
      }
    }
  };
  const currentTest = () => {
    if (parentTest) return parentTest;
    const w = globalThis.__vitest_worker__;
    if (!w) return null; // the runner itself
    const file = w.filepath;
    const test = file ? rel(file) : "*"; // "*": before the first test file, so it concerns all of them
    if (test === null) return null;
    if (file && env.AGENT_BRAIN_TRACE_TEST !== test) env.AGENT_BRAIN_TRACE_TEST = test;
    if (file && watched !== w) { watched = w; watchModules(w, test); }
    if (file && !first) first = test;
    // Without isolation a later file finds modules already loaded and its record would be too short.
    if (file && test !== first) write(test, "x", "shared worker");
    return test;
  };
  const put = (kind, value) => {
    const t = currentTest();
    if (t !== null) write(t, kind, value);
  };
  const touch = (kind, p) => {
    const r = rel(p);
    if (r !== null) put(kind, r);
  };

  const replace = (o, name, make) => {
    const f = o[name];
    if (typeof f !== "function") return;
    const w = make(f);
    try {
      Object.defineProperties(w, Object.getOwnPropertyDescriptors(f)); // name, length, promisify.custom
      o[name] = w;
    } catch {}
  };
  const reads = ["readFile", "open", "createReadStream", "stat", "lstat", "access", "exists", "realpath", "readlink", "copyFile", "openAsBlob", "watch", "watchFile"];
  const one = (o, n) => replace(o, n, (f) => function (...a) { touch("f", a[0]); return new.target ? Reflect.construct(f, a) : Reflect.apply(f, this, a); });
  // A copied directory is read without passing here file by file.
  const isDirectory = (p) => { try { return fs.lstatSync(p).isDirectory(); } catch { return false; } };
  const copies = (o, n) => replace(o, n, (f) => function (...a) {
    if (rel(a[0]) !== null && isDirectory(a[0])) put("x", "cp " + rel(a[0]));
    else touch("f", a[0]);
    return Reflect.apply(f, this, a);
  });
  copies(fs, "cp"); copies(fs, "cpSync"); copies(fs.promises, "cp");
  const dirs = (o, n) => replace(o, n, (f) => function (...a) { touch(a[1] && typeof a[1] === "object" && a[1].recursive ? "D" : "d", a[0]); return Reflect.apply(f, this, a); });
  for (const n of reads) { one(fs, n); one(fs, n + "Sync"); one(fs.promises, n); }
  for (const n of ["readdir", "opendir"]) { dirs(fs, n); dirs(fs, n + "Sync"); dirs(fs.promises, n); }
  for (const n of ["glob", "globSync"]) {
    for (const o of [fs, fs.promises]) replace(o, n, (f) => function (...a) { touch("D", (a[1] && a[1].cwd) || process.cwd()); return Reflect.apply(f, this, a); });
  }

  const optionsOf = (a) => a.find((x) => x && typeof x === "object" && !Array.isArray(x));
  const isNode = (c) => c === process.execPath || /(^|[\\/])node(\.exe)?$/i.test(c);
  for (const n of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) {
    replace(cp, n, (f) => function (...a) {
      const t = currentTest();
      if (t !== null) {
        const o = optionsOf(a.slice(1));
        const given = o && o.env;
        const traced = (n === "fork" || isNode(String(a[0]))) && !(o && o.shell) && (!given || given.NODE_OPTIONS === env.NODE_OPTIONS);
        if (traced && given && given.AGENT_BRAIN_TRACE_TEST !== t) {
          a = a.map((x) => (x === o ? { ...o, env: { ...given, AGENT_BRAIN_TRACE_TEST: t } } : x));
        }
        write(t, traced ? "n" : "x", [String(a[0]).split(/[\\/]/).pop(), ...(Array.isArray(a[1]) ? a[1].slice(0, 2) : [])].join(" ").slice(0, 80));
      }
      return Reflect.apply(f, this, a);
    });
  }
  for (const n of ["exec", "execSync"]) {
    replace(cp, n, (f) => function (...a) { put("x", String(a[0]).slice(0, 80)); return Reflect.apply(f, this, a); });
  }
  // Modules a plain Node child loads by itself. Not in the runner or its workers: they hand their modules
  // to watchModules, and there these hooks break packages that are imported side by side ("request for x is
  // from a module not been linked", Node 22). A loader thread (module.register: tsx, ts-node) breaks with them
  // too, so they are taken off when one starts, and the test counts as one we cannot look into.
  const inRunner = !isMainThread || /\/(vitest|tinypool)\//.test(slash(process.argv[1] || ""));
  if (!inRunner) {
    const hooks = mod.registerHooks({
      load(u, context, next) {
        if (u.startsWith("file:")) touch("f", u.replace(/[?#].*$/, ""));
        return next(u, context);
      }
    });
    replace(mod, "register", (f) => function (...a) {
      hooks.deregister();
      put("x", "module.register");
      return Reflect.apply(f, this, a);
    });
  }
  mod.syncBuiltinESMExports();
})();
`;
