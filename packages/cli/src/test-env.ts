import fs from "node:fs";
import path from "node:path";

/** For tests with a stub brain: the address of `dir`'s config, given as the user's own choice. */
export function stubBrain(dir: string): { AGENT_BRAIN_URL?: string } {
  const file = path.join(dir, ".agent-brain.json");
  const url = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as { workerUrl: string }).workerUrl : "";
  return url.startsWith("http://127.0.0.1") ? { AGENT_BRAIN_URL: url } : {};
}
