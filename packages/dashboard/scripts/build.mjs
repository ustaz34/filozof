import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const srcDir = path.join(root, "src");
const distDir = path.join(root, "dist");

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

for (const file of fs.readdirSync(srcDir)) {
  const from = path.join(srcDir, file);
  const to = path.join(distDir, file);
  if (fs.statSync(from).isFile()) {
    fs.copyFileSync(from, to);
  }
}

// The version shown in the corner is the package's own, so that a release cannot forget it.
const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const page = path.join(distDir, "index.html");
fs.writeFileSync(page, fs.readFileSync(page, "utf8").replace("{{version}}", version));

console.log(`[dashboard] Built static assets -> ${distDir}`);
