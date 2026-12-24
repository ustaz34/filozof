// Loaded before every test file (see "test" in package.json): most of them read the Turkish half of the
// messages, whatever the computer speaks. new-project.test.ts and speaks.test.ts read the English one.
import "./lang.js";

process.env.AGENT_BRAIN_LANG ??= "tr";
