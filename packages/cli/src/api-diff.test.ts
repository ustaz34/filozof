import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { diffFileInterface, diffInterfaces, gitFileReader } from "./api-diff.js";

const names = (before: string, after: string, file = "src/a.ts") => diffFileInterface(file, before, after).map((c) => `${c.kind} ${c.name}`);

describe("what a change breaks for the files that import it", () => {
  it("reports a name that is gone and a signature a caller can no longer use", () => {
    assert.deepEqual(names("export const a = 1; export function b() {}", "export function b() {}"), ["removed a"]);
    assert.deepEqual(diffFileInterface("src/a.ts", "export function f(x: string) {}", "export function f(x: string, y: number) {}"), [
      { name: "f", kind: "changed", detail: "(x: string) → (x: string, y: number)" }
    ]);
    assert.deepEqual(names("export const f = (x: string) => x;", "export const f = (x: number) => x;"), ["changed f"]);
    assert.deepEqual(names("export function f() {}", "export async function f() {}"), ["changed f"]);
    assert.deepEqual(names("function f() {} export { f as g };", "function f() {} export { f as h };"), ["removed g"]);
    assert.deepEqual(names("export function f(): number {}", "export async function f() {}"), ["changed f"]);
    assert.deepEqual(names("export function f(x: string | null) {}", "export function f(x: string) {}"), ["changed f"]);
    assert.deepEqual(names("export function f(): string {}", "export function f(): string | null {}"), ["changed f"]);
    assert.deepEqual(names("export function f(x?: string) {}", "export function f(x: string) {}"), ["changed f"]);
  });

  it("reports fields and members of types, classes, enums and constant objects", () => {
    const d = (a: string, b: string) => diffFileInterface("src/a.ts", a, b)[0]?.detail ?? null;
    assert.equal(d("export interface T { a: string; b: number }", "export interface T { a: string }"), "b kalktı");
    assert.equal(d("export type T = { a: string }", "export type T = { a: number }"), "a: string → number");
    assert.equal(d("export interface T { a: string }", "export interface T { a: string; b: number }"), "zorunlu b eklendi");
    assert.equal(d("export interface T { a: string }", "export interface T { a?: string }"), "a artık isteğe bağlı");
    // A long signature is cut around what differs, not before it.
    const long = Array.from({ length: 12 }, (_, i) => `parametre${i}: string`).join(", ");
    assert.match(d(`export function f(${long}, son: string) {}`, `export function f(${long}, son: number) {}`)!, /^….*son: string\) → ….*son: number\)$/);
    assert.equal(d("export type T = { x: { a: string } }", "export type T = { x: { } }"), "x.a kalktı");
    assert.equal(d("export class C { m(a: string) {} }", "export class C { m() {} }"), "m değişti");
    assert.equal(d("export enum E { A, B }", "export enum E { A }"), "B kalktı");
    assert.equal(d("export const o = { a: 1, b: 2 } as const", "export const o = { a: 5 } as const"), "b kalktı");
  });

  it("stays silent about compatible changes", () => {
    const same: Array<[string, string]> = [
      ["export function f(x: string) { return 1; }", "/** doc */\nexport function f(y: string, z?: number) { return 2; }"],
      ["export interface T { a: string }", "export interface T {\n  // note\n  a: string;\n  b?: number;\n}"],
      ["export class C { m() {} private p = 1 }", "export class C { m() {} n() {} }"],
      ["export const a = 1;", "export const a = 2; export const b = 3;"],
      ["export const f = (x: string) => x;", "export function f(x: string) { return x; }"],
      ["export const a = 1;", "export * from './moved';"],
      ["export const a = make();", "export const a: Thing = make();"],
      ["const inner = 1; export const a = 1;", "export const a = 1;"],
      // Written down for the first time, wider for the caller, or only in another order.
      ["export function f(x) { return 1; }", "export function f(x: string): number { return 1; }"],
      ["export async function f() {}", "export async function f(): Promise<void> {}"],
      ["export function f(x: string): void {}", "export function f(x: string | null): void {}"],
      ["export function f(): string | undefined {}", "export function f(): string {}"],
      ["export type T = 'a' | 'b';", "export type T =\n  | 'b'\n  | 'a';"],
      ["export interface T { a: Array<string | null> }", "export interface T { a: Array<null | string> }"],
      ["export class C { m(x: string) {} }", "export class C { m(y: string | number): void {} }"]
    ];
    for (const [a, b] of same) assert.deepEqual(names(a, b), [], `${a} → ${b}`);
  });

  it("knows declared names of other languages", () => {
    assert.deepEqual(names("def pay(x):\n    pass\n\ndef refund():\n    pass\n", "def pay(x):\n    pass\n", "app/pay.py"), ["removed refund"]);
  });

  it("reads both sides from git, leaves tests out and names a deleted file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-api-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
    const put = (f: string, t: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), t);
    };
    try {
      git("init", "-q");
      git("config", "user.email", "t@t");
      git("config", "user.name", "t");
      put("src/a.ts", "export const ü = 'ğ'; export const b = 1;\n");
      put("src/gone.ts", "export const g = 1;\n");
      put("src/a.test.ts", "export const t = 1;\n");
      git("add", ".");
      git("commit", "-qm", "1");
      const before = git("rev-parse", "HEAD");
      put("src/a.ts", "export const ü = 'ğ';\n");
      put("src/new.ts", "export const n = 1;\n");
      fs.rmSync(path.join(dir, "src/gone.ts"));
      fs.rmSync(path.join(dir, "src/a.test.ts"));
      git("add", ".");
      git("commit", "-qm", "2");
      const files = ["src/a.test.ts", "src/new.ts", "src/a.ts", "src/gone.ts", "logo.png"];
      assert.deepEqual(diffInterfaces(files, gitFileReader(dir, before, "HEAD", files)), [
        { path: "src/a.ts", names: [{ name: "b", kind: "removed", detail: "" }] },
        { path: "src/gone.ts", deleted: true, names: [{ name: "g", kind: "removed", detail: "" }] }
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
