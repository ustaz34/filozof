import { say } from "@agent-brain/shared";
import { spawnSync } from "node:child_process";
import path from "node:path";
import ts from "typescript";
import { parseSourceFile } from "./indexer.js";
import { extractDeclaredNames, OTHER_SOURCE_EXTS } from "./languages.js";

/**
 * What a change does to the code that imports a file: exported names that are gone, and signatures
 * a caller can no longer use as before. A compatible change (an optional parameter at the end, a new
 * method, a new export, a different body) is not reported: a notice that is usually irrelevant is
 * one nobody reads.
 */
export interface InterfaceChange {
  name: string;
  kind: "removed" | "changed";
  /** Short before/after text for people; "" when the name says it all. */
  detail: string;
}

export interface FileInterfaceChange {
  path: string;
  deleted?: boolean;
  names: InterfaceChange[];
}

/** The members of a written type, each printed the same way whatever order they were written in; null: not written. */
type Written = string[] | null;

interface Param {
  type: Written;
  optional: boolean;
  rest: boolean;
}

type Shape =
  | FunctionShape
  | { kind: "members"; members: Map<string, Member>; what: "class" | "type" | "enum" | "object" }
  | { kind: "text"; text: string }
  /** Exported, but nothing about its shape is written down (an inferred const, a re-export). */
  | { kind: "opaque" };

interface FunctionShape {
  kind: "function";
  params: Param[];
  generics: string;
  returns: Written;
  async: boolean;
  text: string;
}

interface Member {
  text: string;
  /** A method that is declared once. */
  fn?: FunctionShape;
  optional: boolean;
  nested?: Map<string, Member>;
}

const TS_JS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
const DETAIL_MAX = 200;
const NAMES_MAX = 40;

const printer = ts.createPrinter({ removeComments: true, omitTrailingSemicolon: true });

function readShapes(relPath: string, text: string): Map<string, Shape> {
  const sf = parseSourceFile(relPath, text);
  const print = (n: ts.Node | undefined): string =>
    n ? printer.printNode(ts.EmitHint.Unspecified, n, sf).replace(/\s+/g, " ").trim() : "";
  /** The order of a union says nothing: sorted, so that a formatter's change is no change. */
  const ordered = (n: ts.TypeNode): ts.TypeNode => {
    const res = ts.transform(n, [
      (ctx) => (root) => {
        const visit = (node: ts.Node): ts.Node => {
          const v = ts.visitEachChild(node, visit, ctx);
          if (!ts.isUnionTypeNode(v)) return v;
          const types = v.types.map((t) => [print(t), t] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
          return ctx.factory.updateUnionTypeNode(v, ctx.factory.createNodeArray(types.map((t) => t[1])));
        };
        return ts.visitNode(root, visit) as ts.TypeNode;
      }
    ]);
    return res.transformed[0]!;
  };
  const printType = (n: ts.TypeNode | undefined): string => (n ? print(ordered(n)) : "");
  const written = (n: ts.TypeNode | undefined): Written => {
    if (!n) return null;
    const t = ordered(n);
    return ts.isUnionTypeNode(t) ? t.types.map(print) : [print(t)];
  };
  const has = (n: ts.Node, k: ts.SyntaxKind): boolean =>
    ts.canHaveModifiers(n) && (ts.getModifiers(n)?.some((m) => m.kind === k) ?? false);

  const fn = (n: ts.SignatureDeclaration): FunctionShape => {
    const params = n.parameters.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === "this"));
    const generics = n.typeParameters ? `<${n.typeParameters.map(print).join(", ")}>` : "";
    const shown = params.map((p) => `${p.dotDotDotToken ? "..." : ""}${print(p.name)}${p.questionToken || p.initializer ? "?" : ""}${p.type ? `: ${print(p.type)}` : ""}`);
    return {
      kind: "function",
      params: params.map((p) => ({
        // Parameter names do not matter to a caller; an untyped destructuring lists what it takes.
        type: p.type ? written(p.type) : ts.isIdentifier(p.name) ? null : [print(p.name)],
        optional: Boolean(p.questionToken || p.initializer || p.dotDotDotToken),
        rest: Boolean(p.dotDotDotToken)
      })),
      generics,
      returns: written(n.type),
      async: has(n, ts.SyntaxKind.AsyncKeyword),
      text: `${generics}(${shown.join(", ")})${n.type ? `: ${print(n.type)}` : has(n, ts.SyntaxKind.AsyncKeyword) ? " async" : ""}`
    };
  };

  const typeMembers = (els: readonly ts.TypeElement[]): Map<string, Member> => {
    const out = new Map<string, Member>();
    for (const el of els) {
      const name = el.name ? print(el.name) : print(el);
      const type = ts.isPropertySignature(el) ? el.type : undefined;
      const prev = out.get(name);
      out.set(name, {
        text: (prev ? `${prev.text}; ` : "") + (ts.isPropertySignature(el) ? printType(type) : print(el)),
        optional: Boolean(el.questionToken),
        ...(type && ts.isTypeLiteralNode(type) ? { nested: typeMembers(type.members) } : {})
      });
    }
    return out;
  };

  const classMembers = (c: ts.ClassLikeDeclaration): Map<string, Member> => {
    const out = new Map<string, Member>();
    for (const m of c.members) {
      if (has(m, ts.SyntaxKind.PrivateKeyword) || (m.name && ts.isPrivateIdentifier(m.name))) continue;
      const name = ts.isConstructorDeclaration(m) ? "constructor" : m.name ? print(m.name) : "";
      if (!name) continue;
      const shape = ts.isMethodDeclaration(m) || ts.isConstructorDeclaration(m) || ts.isAccessor(m) ? fn(m) : null;
      const text = shape ? shape.text : ts.isPropertyDeclaration(m) ? printType(m.type) : "";
      const prev = out.get(name);
      out.set(name, { text: (prev ? `${prev.text}; ` : "") + text, optional: true, ...(shape && !prev ? { fn: shape } : {}) });
    }
    return out;
  };

  const value = (d: ts.VariableDeclaration): Shape => {
    if (d.type) return { kind: "text", text: printType(d.type) };
    let init = d.initializer;
    while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init))) init = init.expression;
    if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return fn(init);
    if (init && ts.isClassExpression(init)) return { kind: "members", what: "class", members: classMembers(init) };
    if (init && ts.isObjectLiteralExpression(init) && !init.properties.some(ts.isSpreadAssignment)) {
      // Which keys there are is the interface; their values are data.
      return { kind: "members", what: "object", members: new Map(init.properties.map((p) => [p.name ? print(p.name) : "", { text: "", optional: true }])) };
    }
    return { kind: "opaque" };
  };

  const decls = new Map<string, Shape[]>();
  const add = (name: string, shape: Shape) => decls.set(name, [...(decls.get(name) ?? []), shape]);
  const exported = new Map<string, string>();
  const exportsOut = new Map<string, Shape>();

  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st)) {
      const from = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
      if (!st.exportClause) exportsOut.set(`* from ${from ?? ""}`, { kind: "opaque" });
      else if (ts.isNamespaceExport(st.exportClause)) exportsOut.set(st.exportClause.name.text, { kind: "opaque" });
      else
        for (const el of st.exportClause.elements) {
          if (from === null) exported.set(el.name.text, (el.propertyName ?? el.name).text);
          else exportsOut.set(el.name.text, { kind: "opaque" });
        }
      continue;
    }
    if (ts.isExportAssignment(st)) {
      const name = st.isExportEquals ? "export=" : "default";
      const e = st.expression;
      if (ts.isIdentifier(e)) exported.set(name, e.text);
      else exportsOut.set(name, ts.isArrowFunction(e) || ts.isFunctionExpression(e) ? fn(e) : { kind: "opaque" });
      continue;
    }
    const isExport = has(st, ts.SyntaxKind.ExportKeyword);
    const isDefault = has(st, ts.SyntaxKind.DefaultKeyword);
    const declare = (name: string, shape: Shape) => {
      add(name, shape);
      if (isExport) exported.set(isDefault ? "default" : name, name);
    };
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) declare(d.name.text, value(d));
        else {
          const visit = (b: ts.BindingName): void => {
            if (ts.isIdentifier(b)) declare(b.text, { kind: "opaque" });
            else for (const el of b.elements) if (ts.isBindingElement(el)) visit(el.name);
          };
          visit(d.name);
        }
      }
    } else if (ts.isFunctionDeclaration(st)) declare(st.name?.text ?? "default", fn(st));
    else if (ts.isClassDeclaration(st)) declare(st.name?.text ?? "default", { kind: "members", what: "class", members: classMembers(st) });
    else if (ts.isInterfaceDeclaration(st)) {
      const members = typeMembers(st.members);
      if (st.heritageClauses) members.set("extends", { text: st.heritageClauses.map(print).join(" "), optional: false });
      declare(st.name.text, { kind: "members", what: "type", members });
    } else if (ts.isTypeAliasDeclaration(st))
      declare(
        st.name.text,
        ts.isTypeLiteralNode(st.type) ? { kind: "members", what: "type", members: typeMembers(st.type.members) } : { kind: "text", text: printType(st.type) }
      );
    else if (ts.isEnumDeclaration(st))
      declare(st.name.text, { kind: "members", what: "enum", members: new Map(st.members.map((m) => [print(m.name), { text: print(m.initializer), optional: true }])) });
    else if (ts.isModuleDeclaration(st)) declare(st.name.text, { kind: "opaque" });
  }
  for (const [name, local] of exported) {
    const found = decls.get(local) ?? [];
    // Overloads and merged declarations: only their presence is followed.
    exportsOut.set(name, found.length === 1 ? found[0]! : { kind: "opaque" });
  }
  return exportsOut;
}

const clip = (s: string, max = DETAIL_MAX): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** "before → after", cut so that the difference itself stays visible. */
function arrow(a: string, b: string, max: number): string {
  let from = 0;
  if (a.length > max || b.length > max) {
    while (from < a.length && a[from] === b[from]) from++;
    from = Math.max(0, from - 20);
  }
  const side = (s: string) => clip(from > 0 ? `…${s.slice(from)}` : s, max);
  return `${side(a)} → ${side(b)}`;
}

const PROMISE = /^Promise(Like)?</;

/** What is written on one side only may have been true before: that is not a change. */
function sameReturn(a: FunctionShape, b: FunctionShape): boolean {
  if (a.returns && b.returns) return b.returns.every((t) => a.returns!.includes(t));
  if (!a.returns && !b.returns) return a.async === b.async;
  const [known, other] = a.returns ? [a.returns, b] : [b.returns!, a];
  return !other.async || known.every((t) => PROMISE.test(t));
}

/** Everything that could be passed before still can. */
const accepts = (now: Written, before: Written): boolean =>
  !now || !before || now[0] === "any" || now[0] === "unknown" || before.every((t) => now.includes(t));

function compareFunctions(a: FunctionShape, b: FunctionShape): boolean {
  if (a.generics !== b.generics || !sameReturn(a, b)) return false;
  if (b.params.length < a.params.length) return false;
  return b.params.every((p, i) => {
    const old = a.params[i];
    if (!old) return p.optional;
    return accepts(p.type, old.type) && old.rest === p.rest && (p.optional || !old.optional);
  });
}

function compareMembers(a: Map<string, Member>, b: Map<string, Member>, what: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const [name, old] of a) {
    const now = b.get(name);
    if (!now) out.push(say(`${prefix}${name} kalktı`, `${prefix}${name} was removed`));
    else if (old.nested && now.nested) out.push(...compareMembers(old.nested, now.nested, what, `${prefix}${name}.`));
    else if (old.fn && now.fn ? !compareFunctions(old.fn, now.fn) : old.text !== now.text || (old.optional !== now.optional && what === "type")) {
      out.push(what === "type" ? `${prefix}${name}${old.optional === now.optional ? "" : now.optional ? say(" artık isteğe bağlı", " is now optional") : say(" artık zorunlu", " is now required")}${old.text === now.text ? "" : `: ${arrow(old.text, now.text, 60)}`}` : say(
        `${prefix}${name} değişti`,
        `${prefix}${name} changed`
      ));
    }
  }
  // Only at the top level: a generated schema type grows a column in every other change.
  if (what === "type" && prefix === "") for (const [name, now] of b) if (!a.has(name) && !now.optional) out.push(say(
    `zorunlu ${name} eklendi`,
    `required ${name} was added`
  ));
  return out;
}

function compareShapes(a: Shape, b: Shape): string | null {
  if (a.kind === "opaque" || b.kind === "opaque") return null;
  if (a.kind === "function" && b.kind === "function") return compareFunctions(a, b) ? null : arrow(a.text, b.text, 95);
  if (a.kind === "members" && b.kind === "members") {
    const diff = compareMembers(a.members, b.members, a.what);
    return diff.length > 0 ? clip(diff.join("; ")) : null;
  }
  if (a.kind === "text" && b.kind === "text") return a.text === b.text ? null : arrow(a.text, b.text, 95);
  // Annotated on one side only: the same thing may just be written differently.
  return a.kind === "text" || b.kind === "text" ? null : say("türü değişti", "its kind changed");
}

/** Breaking differences between two versions of one file. */
export function diffFileInterface(relPath: string, before: string, after: string): InterfaceChange[] {
  const ext = path.extname(relPath).toLowerCase();
  const out: InterfaceChange[] = [];
  if (TS_JS.has(ext)) {
    const a = readShapes(relPath, before);
    const b = readShapes(relPath, after);
    // A name may now come through "export * from": it is not known to be gone.
    const newStar = [...b.keys()].some((n) => n.startsWith("* from ") && !a.has(n));
    for (const [name, shape] of a) {
      const now = b.get(name);
      if (!now) {
        if (!newStar) out.push({ name, kind: "removed", detail: "" });
        continue;
      }
      const detail = compareShapes(shape, now);
      if (detail) out.push({ name, kind: "changed", detail });
    }
  } else if (OTHER_SOURCE_EXTS.includes(ext)) {
    const now = new Set(extractDeclaredNames(relPath, after));
    for (const name of extractDeclaredNames(relPath, before)) if (!now.has(name)) out.push({ name, kind: "removed", detail: "" });
  }
  return out.filter((c) => c.name.length <= 200).slice(0, NAMES_MAX);
}

/** Files whose interface other files can use. */
const comparable = (file: string): boolean => {
  const ext = path.extname(file).toLowerCase();
  return (TS_JS.has(ext) || OTHER_SOURCE_EXTS.includes(ext)) && !NOT_AN_INTERFACE.test(file);
};

/** Reads both versions of the files with one `git cat-file --batch` instead of two processes per file. */
export function gitFileReader(
  cwd: string,
  before: string,
  after: string,
  files: string[]
): (side: "before" | "after", relPath: string) => string | null {
  const wanted = files.filter((f) => comparable(f) && !f.includes("\n")).slice(0, MAX_FILES);
  const keys = wanted.flatMap((f) => [`${before}:${f}`, `${after}:${f}`]);
  const found = new Map<string, string>();
  if (keys.length > 0) {
    const res = spawnSync("git", ["cat-file", "--batch"], { cwd, input: keys.join("\n") + "\n", maxBuffer: 512 * 1024 * 1024, windowsHide: true });
    if (res.status !== 0) throw new Error(`git cat-file: ${res.error?.message ?? res.stderr?.toString().trim()}`);
    const out = res.stdout;
    let at = 0;
    for (const key of keys) {
      const eol = out.indexOf(10, at);
      if (eol < 0) break;
      const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(out.toString("utf8", at, eol));
      at = eol + 1;
      if (!m) continue; // "<object> missing"
      const size = Number(m[2]);
      if (m[1] === "blob") found.set(key, out.toString("utf8", at, at + size));
      at += size + 1;
    }
  }
  return (side, relPath) => found.get(`${side === "before" ? before : after}:${relPath}`) ?? null;
}

const MAX_FILES = 200;
const MAX_FILE_CHARS = 2_000_000;
const NOT_AN_INTERFACE = /(^|\/)(__tests__|__mocks__|tests?|e2e|fixtures?)\/|[.-](test|spec|e2e|stories)\.[cm]?[jt]sx?$/;

/**
 * Breaking changes of a set of files between two commits. `read(ref, path)` returns null when the
 * file is not there at that commit.
 */
export function diffInterfaces(
  files: string[],
  read: (side: "before" | "after", relPath: string) => string | null
): FileInterfaceChange[] {
  const out: FileInterfaceChange[] = [];
  for (const file of files.filter(comparable).slice(0, MAX_FILES)) {
    const before = read("before", file);
    if (before === null || before.length > MAX_FILE_CHARS) continue;
    const after = read("after", file);
    if (after !== null && after.length > MAX_FILE_CHARS) continue;
    try {
      const names = diffFileInterface(file, before, after ?? "");
      if (after === null) out.push({ path: file, deleted: true, names });
      else if (names.length > 0) out.push({ path: file, names });
    } catch {
      // A file this parser cannot read has no known interface.
    }
  }
  return out;
}
