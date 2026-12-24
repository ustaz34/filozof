/**
 * What both hook scripts need to speak two languages (the same choice as lang.ts and shared/lang.ts make).
 * They are single files that import nothing of ours, so this text is put into each of them.
 */
export const SCRIPT_LANG = String.raw`// Turkish or English: AGENT_BRAIN_LANG, else "language" in .agent-brain.json, else the system's.
const LANGUAGE = { asked: false, chosen: null, lang: "en" };
function speaks() {
  if (LANGUAGE.asked) return LANGUAGE;
  LANGUAGE.asked = true;
  const named = (values) => {
    const v = values.find((x) => x && !/^(C|POSIX)(\.|$)/.test(x));
    return v ? (/^tr([-_.]|$)/i.test(v) ? "tr" : "en") : null;
  };
  const env = process.env;
  LANGUAGE.chosen = named([env.AGENT_BRAIN_LANG]);
  let dir = path.resolve(env.CLAUDE_PROJECT_DIR || process.cwd());
  while (!LANGUAGE.chosen) {
    try {
      const own = JSON.parse(fs.readFileSync(path.join(dir, ".agent-brain.json"), "utf8").replace(/^\uFEFF/, ""));
      if (own && (own.language === "tr" || own.language === "en")) LANGUAGE.chosen = own.language;
      break;
    } catch (err) {
      if (!err || err.code !== "ENOENT" || path.dirname(dir) === dir) break;
      dir = path.dirname(dir);
    }
  }
  LANGUAGE.lang = LANGUAGE.chosen || named([env.LC_ALL, env.LC_MESSAGES, env.LANG, Intl.DateTimeFormat().resolvedOptions().locale]) || "en";
  return LANGUAGE;
}
function say(tr, en) {
  return speaks().lang === "tr" ? tr : en;
}
function plural(n, one, many) {
  return n + " " + (String(n) === "1" ? one : many || one + "s");
}
/** The brain answers in the project's own language when nobody chose another. */
function langHeader() {
  return speaks().chosen ? { "X-Agent-Brain-Lang": LANGUAGE.chosen } : {};
}
`;
