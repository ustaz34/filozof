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

console.log(`[dashboard] Built static assets -> ${distDir}`);
