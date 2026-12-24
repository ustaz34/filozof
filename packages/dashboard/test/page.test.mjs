import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the built page shows the version of the package and has every file it asks for", () => {
  execFileSync(process.execPath, [path.join(root, "scripts/build.mjs")]);
  const page = fs.readFileSync(path.join(root, "dist/index.html"), "utf8");
  const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.ok(page.includes(`v${version}</div>`), "version");
  assert.doesNotMatch(page, /\{\{/);
  const asked = [...page.matchAll(/(?:src|href)="\/([^"#?]+)"/g)].map((m) => m[1]);
  assert.ok(asked.includes("mark.svg"));
  for (const f of asked) assert.ok(fs.existsSync(path.join(root, "dist", f)), f);
});
