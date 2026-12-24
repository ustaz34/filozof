// Puts the trunkmates command of this folder on the PATH (pnpm run install:local, after the build).
// `pnpm add -g` with the full path is the one form every pnpm from 9 to 12 understands: `link --global`
// is gone since 11, and 9 and 10 take `add -g .` for a folder of their own and still report success.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../packages/cli");
const win = process.platform === "win32";
const { status } = spawnSync("pnpm", ["add", "-g", win ? `"${cli}"` : cli], { stdio: "inherit", shell: win });
process.exit(status ?? 1);
