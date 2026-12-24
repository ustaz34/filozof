import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentBrainConfigSchema } from "@agent-brain/shared";
import { testTools, weakerTests } from "./weaker-tests.js";

type Files = Record<string, string>;
const landing = (before: Files, after: Files) => {
  const [was, now] = [Object.keys(before), Object.keys(after)];
  // Like git with rename detection: a file that is gone may not be in this list.
  const changed = now.filter((f) => before[f] !== after[f]);
  return { was, now, changed, before: (f: string) => before[f] ?? null, read: (f: string) => after[f] ?? null };
};
const weaker = (before: Files, after: Files) => weakerTests(landing(before, after));
const CODE = "export function price(x) { return x; }\nexport function rate() { return 2; }\n";
const T1 = 'it("adds the tax", () => { expect(price(1)).toBe(1); });\n';
const T2 = 'it("knows the rate", async () => { expect(rate()).toBe(2); });\n';
const HEAD = 'import { price, rate } from "./price.js";\n';
const base: Files = { "src/price.ts": CODE, "src/price.test.ts": HEAD + T1 + T2 };

describe("a landing that weakens its tests", () => {
  it("a test that is gone while its code is still there", () => {
    assert.deepEqual(weaker(base, base), []);
    assert.deepEqual(weaker(base, { ...base, "src/price.test.ts": HEAD + T1 }), ["src/price.test.ts › knows the rate: silindi"]);
    assert.deepEqual(weaker(base, { "src/price.ts": CODE }), ["src/price.test.ts › adds the tax: silindi", "src/price.test.ts › knows the rate: silindi"]);
    // No runner looks at this name any more; git shows only the new one.
    assert.equal(weaker(base, { "src/price.ts": CODE, "src/price.old.ts": base["src/price.test.ts"]! }).length, 2);
    assert.equal(weaker(base, { ...base, "src/price.test.ts": HEAD + T1 + T2.replace(/^/gm, "// ") }).length, 1, "commented out");
    assert.equal(weaker(base, { ...base, "src/price.test.ts": HEAD + T1 + "/*\n" + T2 + "*/\n" }).length, 1, "in a block comment");
    // One whose check nobody here recognizes, one for each of a list, and one named by a variable.
    const more = 'it("holds", () => { holds(price(1)); });\nit.each([\n  [1, 1],\n  [2, 2]\n])("adds %i", (a, b) => { expect(price(a)).toBe(b); });\nfor (const c of CASES) it(c.name, () => { expect(price(c.n)).toBe(c.is); });\n';
    assert.deepEqual(weaker({ ...base, "src/price.test.ts": HEAD + more }, { ...base, "src/price.test.ts": HEAD }), ["adds %i", "c.name", "holds"].map((n) => `src/price.test.ts › ${n}: silindi`));
    assert.equal(weaker({ ...base, "src/price.test.ts": HEAD + more.split("\n")[0] }, { ...base, "src/price.test.ts": HEAD }).length, 1);
    const [long] = weaker({ ...base, "src/price.test.ts": HEAD + T1.replace('"adds the tax"', `\`adds\n${"x".repeat(300)}\``) }, { ...base, "src/price.test.ts": HEAD });
    assert.match(long!, /^src\/price\.test\.ts › adds x{75}: silindi$/, "the name was written by the author of the test: one line, and not much");
  });

  it("not a test whose code went too, that was moved, or that has a new name", () => {
    assert.deepEqual(weaker(base, {}), []);
    assert.deepEqual(weaker(base, { "src/price.ts": CODE.replace(/export function rate.*\n/, ""), "src/price.test.ts": HEAD + T1 }), [], "only the function went");
    assert.deepEqual(weaker(base, { "src/price.ts": CODE, "src/price.test.ts": HEAD + T1, "test/rate.test.ts": HEAD + T2 }), [], "moved");
    const other = { ...base, "src/b.test.ts": 'it("b", () => { expect(b()).toBe(1); });\n' };
    assert.deepEqual(weaker(other, { ...other, "src/price.test.ts": HEAD + T1, "src/b.test.ts": other["src/b.test.ts"] + T2 }), [], "moved to a file that was there");
    assert.deepEqual(weaker(base, { ...base, "src/price.test.ts": HEAD + T1 + T2.replace("knows", "tells") }), [], "renamed");
    // The code is named only where the file starts.
    const head = 'import * as all from "./price.js";\nconst run = start(all);\nit("runs", () => { expect(run("a")).toBe(1); });\n';
    assert.deepEqual(weaker({ "src/app.ts": "x", "src/price.ts": CODE, "src/price.test.ts": head }, { "src/app.ts": "x" }), []);
    // It is still there: in a file with another name, or next to one that went.
    assert.equal(weaker({ ...base, "src/price.test.ts": head }, { "src/money.ts": CODE }).length, 1);
    assert.equal(weaker(base, { "src/money.ts": CODE }).length, 2);
    const shop = { "src/cart/index.ts": CODE, "src/pay/index.ts": "export default 1;\n", "src/cart.test.ts": head.replace("./price.js", "./cart/index.js") };
    assert.equal(weaker(shop, { "src/cart/index.ts": CODE }).length, 1);
    // Another file's new test does not stand for it.
    assert.equal(weaker({ ...base, "src/b.test.ts": T1 }, { ...base, "src/price.test.ts": HEAD + T1, "src/b.test.ts": T1 + 'it("x", () => { expect(b()).toBe(1); });' }).length, 1);
    assert.deepEqual(weaker({ ...base, "src/price.test.ts": HEAD + T1 + T1 }, { ...base, "src/price.test.ts": HEAD + T1 }).length, 1, "the same name twice");
  });

  it("a check with a name of its own, and the same name for two things", () => {
    // `holds` comes from another file: nothing here says that it checks something.
    const own = (v: string, body = "holds(price(1));") => HEAD + `it("the terms of ${v}", () => { ${body} });\n`;
    assert.deepEqual(weaker({ ...base, "src/price.test.ts": own("v1") }, { ...base, "src/price.test.ts": own("v2") }), []);
    assert.equal(weaker({ ...base, "src/price.test.ts": own("v1", "expect(price(1)).toBe(1);") }, { ...base, "src/price.test.ts": own("v2", "") }).length, 1, "an empty one does not stand for it");
    const fails = (fn: string) => `describe("${fn}", () => {\n  it("fails loudly", () => { expect(() => ${fn}(null)).toThrow(); });\n});\n`;
    const two = { "src/price.ts": CODE, "src/price.test.ts": HEAD + fails("rate") + fails("price") };
    assert.deepEqual(weaker(two, { "src/price.ts": CODE.replace(/export function rate.*\n/, ""), "src/price.test.ts": HEAD + fails("price") }), []);
  });

  it("a test that is skipped now, or that makes the others be skipped", () => {
    const now = (text: string) => weaker(base, { ...base, "src/price.test.ts": HEAD + text });
    assert.deepEqual(now(T1.replace("it(", "it.skip(") + T2), ["src/price.test.ts › adds the tax: atlanıyor"]);
    assert.deepEqual(now(T1.replace("it(", "xit(") + T2), ["src/price.test.ts › adds the tax: atlanıyor"]);
    assert.deepEqual(now(T1.replace("() =>", "{ skip: true }, () =>") + T2), ["src/price.test.ts › adds the tax: atlanıyor"]);
    assert.deepEqual(now(T1.replace("it(", "it.only(") + T2), ["src/price.test.ts › adds the tax: yalnız bu koşuyor"]);
    assert.deepEqual(now(T1 + T2 + 'it.todo("later");\nit.skip("new", () => {});\n'), [], "a new one takes nothing away");
    assert.deepEqual(now(T1.replace("() =>", '{ skip: process.platform !== "win32" }, () =>') + T2), [], "only on some computers");
    const inside = (skip: string) => T1.replace("() => { ", `(t) => {\n${skip}  `);
    assert.deepEqual(now(inside('  t.skip("later");\n') + T2), ["src/price.test.ts › adds the tax: atlanıyor"]);
    assert.deepEqual(now(inside('  if (!process.env.DB) {\n    t.skip("no database");\n    return;\n  }\n') + T2), [], "only without a database");
    const was = T1.replace("it(", "it.skip(");
    assert.deepEqual(weaker({ ...base, "src/price.test.ts": HEAD + was }, { ...base, "src/price.test.ts": HEAD + was.replace("price(1)", "price(2)") }), [], "it was skipped before");
    const group = 'describe("prices", () => {\n' + T1 + T2 + "});\n";
    assert.deepEqual(weaker({ ...base, "src/price.test.ts": group }, { ...base, "src/price.test.ts": group.replace("describe(", "describe.skip(") }), ["src/price.test.ts › prices: atlanıyor"]);
  });

  it("what is new and keeps the tests that were there from running", () => {
    const now = (text: string) => weaker(base, { ...base, "src/price.test.ts": HEAD + text });
    assert.deepEqual(now('describe.skip("later", () => {\n' + T1 + T2 + "});\n"), ["src/price.test.ts › later: atlanıyor"]);
    assert.deepEqual(now('describe.skip("later", () => {\n' + (T1 + T2).replace(/^(?=.)/gm, "  ") + "});\n"), ["src/price.test.ts › later: atlanıyor"], "indented");
    assert.deepEqual(now(T1 + 'describe.skip("later", () => {\n  describe("in", () => {\n' + T2 + "});\n});\n"), ["src/price.test.ts › later: atlanıyor"], "two deep");
    assert.deepEqual(now(T1 + T2 + 'describe.skip("later", () => {\n  it("new", () => { expect(price(3)).toBe(3); });\n});\n'), [], "only new ones in it");
    assert.deepEqual(now(T1 + T2 + 'it.only("new", () => {});\n'), ["src/price.test.ts › new: yalnız bu koşuyor"]);
    assert.deepEqual(now(T1 + T2 + 'describe.only("new", () => { it("x", () => { expect(1).toBeDefined(); }); });\n'), ["src/price.test.ts › new: yalnız bu koşuyor"]);
    assert.deepEqual(weaker(base, { ...base, "src/new.test.ts": T1.replace("it(", "it.only(") }), ["src/new.test.ts › adds the tax: yalnız bu koşuyor"], "some runners look at all files");
    assert.deepEqual(weaker(base, { ...base, "src/a.test.ts": T1 + T2.replace("expect(", 'expect(text.replace("it(", "it.only(") + "x"); expect(') }), [], "words in a text");
    const only = { ...base, "src/price.test.ts": HEAD + T1.replace("it(", "it.only(") + T2 };
    assert.deepEqual(weaker(only, { ...only, "src/price.test.ts": only["src/price.test.ts"]! + 'it.only("new", () => {});\n' }), [], "one ran alone before");
    assert.deepEqual(now(T1.replace("{ expect", "{\n  return;\n  expect") + T2), ["src/price.test.ts › adds the tax: hiçbir şey denetlemiyor"]);
    assert.deepEqual(now(T1.replace("{ expect", "{ return expect") + T2), [], "a promise is given back");

    const one = (file: string, before: string, after: string) => weaker({ "app/tax.go": "x", [file]: before }, { "app/tax.go": "x", [file]: after });
    const py = "from tax import tax\n\nclass TestTax:\n    def test_one(self):\n        assert tax(1) == 1\n\ndef test_rate():\n    assert rate() == 2\n";
    assert.deepEqual(one("tests/test_tax.py", py, py.replace("class", "@pytest.mark.skip\nclass")), ["tests/test_tax.py › TestTax: atlanıyor"]);
    assert.deepEqual(one("tests/test_tax.py", py, py.replace("class", '@unittest.skip("x")\nclass')), ["tests/test_tax.py › TestTax: atlanıyor"]);
    assert.deepEqual(one("tests/test_tax.py", py, py.replace("class", '@pytest.mark.skipif(sys.platform == "win32", reason="x")\nclass')), [], "only on some computers");
    assert.deepEqual(one("tests/test_tax.py", py, "import pytest\npytestmark = pytest.mark.skip\n" + py), ["tests/test_tax.py › bütün dosya: atlanıyor"]);
    assert.deepEqual(one("tests/test_tax.py", py, "import pytest\npytestmark = [pytest.mark.db, pytest.mark.skip(reason='x')]\n" + py), ["tests/test_tax.py › bütün dosya: atlanıyor"]);
    assert.deepEqual(one("tests/test_tax.py", py, "import pytest\npytestmark = pytest.mark.db\n" + py), []);
    assert.deepEqual(one("tests/test_tax.py", py, 'import pytest\npytest.skip("later", allow_module_level=True)\n' + py), ["tests/test_tax.py › bütün dosya: atlanıyor"]);
    assert.deepEqual(one("tests/test_tax.py", py, py.replace("    assert rate", "    return\n    assert rate")), ["tests/test_tax.py › test_rate: hiçbir şey denetlemiyor"]);
    const go = "package app\n\nfunc TestTax(t *testing.T) {\n\tif tax(1) != 1 {\n\t\tt.Fatal(1)\n\t}\n}\n";
    assert.deepEqual(one("app/tax_test.go", go, "//go:build ignore\n\n" + go), ["app/tax_test.go › bütün dosya: atlanıyor"]);
    assert.deepEqual(one("app/tax_test.go", go, "//go:build integration && linux\n\n" + go), ["app/tax_test.go › bütün dosya: atlanıyor"]);
    assert.deepEqual(one("app/tax_test.go", go, "//go:build !windows && go1.22\n\n" + go), [], "only on some computers");
    assert.deepEqual(one("app/tax_test.go", go, go.replace("{\n\tif", "{\n\treturn\n\tif")), ["app/tax_test.go › TestTax: hiçbir şey denetlemiyor"]);
    const java = "class TaxTest {\n  @Test\n  void addsTax() { assertEquals(1, tax(1)); }\n}\n";
    assert.deepEqual(one("src/TaxTest.java", java, "@Disabled\n" + java), ["src/TaxTest.java › TaxTest: atlanıyor"]);
    assert.deepEqual(one("src/TaxTest.java", java, '@Disabled("later")\npublic ' + java), ["src/TaxTest.java › TaxTest: atlanıyor"]);
    const cs = "[TestClass]\npublic class TaxTests\n{\n  [TestMethod]\n  public void Adds() { Assert.AreEqual(1, Tax(1)); }\n}\n";
    assert.deepEqual(one("TaxTests.cs", cs, cs.replace("[TestClass]", "[TestClass]\n[Ignore]")), ["TaxTests.cs › TaxTests: atlanıyor"]);
    const ruby = 'describe "tax" do\n  it "adds" do\n    expect(tax(1)).to eq(1)\n  end\nend\n';
    assert.deepEqual(one("spec/tax_spec.rb", ruby, ruby.replace('  it "adds" do\n    expect(tax(1)).to eq(1)\n  end\n', '  xdescribe "later" do\n    it "adds" do\n      expect(tax(1)).to eq(1)\n    end\n  end\n')), ["spec/tax_spec.rb › later: atlanıyor"]);
  });

  it("not a test that went with the code it was about, however that is written", () => {
    const gone = (code: string, before: string, line: RegExp, file: string, t: string, cut: RegExp) => weaker({ [code]: before, [file]: t }, { [code]: before.replace(line, ""), [file]: t.replace(cut, "") });
    const rs = "pub fn keep() -> u32 { 1 }\npub fn rate() -> u32 { 2 }\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn keep_works() { assert_eq!(keep(), 1); }\n    #[test]\n    fn rate_works() { assert_eq!(rate(), 2); }\n}\n";
    const cut = / {4}#\[test\]\n {4}fn rate_works.*\n/;
    assert.deepEqual(weaker({ "src/lib.rs": rs }, { "src/lib.rs": rs.replace(/pub fn rate.*\n/, "").replace(cut, "") }), []);
    assert.deepEqual(weaker({ "src/lib.rs": rs }, { "src/lib.rs": rs.replace(cut, "") }), ["src/lib.rs › rate_works: silindi"], "the code is still there");
    assert.deepEqual(weaker({ "src/lib.rs": "mod rate;\n", "src/rate.rs": rs }, { "src/lib.rs": "\n" }), [], "a whole module");
    const ts = "export class Cart {\n  total(): number { return 1; }\n  private async discount(n: number): Promise<number> { return 2; }\n  fee = (n: number) => 3;\n}\n";
    const tt = 'it("total", () => { expect(new Cart().total()).toBe(1); });\nit("discount", () => { expect(new Cart().discount()).toBe(2); });\nit("fee", () => { expect(new Cart().fee()).toBe(3); });\n';
    assert.deepEqual(gone("src/cart.ts", ts, / {2}private.*\n/, "src/cart.test.ts", tt, /it\("discount".*\n/), []);
    assert.deepEqual(gone("src/cart.ts", ts, / {2}fee.*\n/, "src/cart.test.ts", tt, /it\("fee".*\n/), []);
    assert.equal(gone("src/cart.ts", ts, / {2}fee.*\n/, "src/cart.test.ts", tt, /it\("total".*\n/).length, 1, "another method went");
    const java = "public class Cart {\n  public int total() { return 1; }\n  public List<String> names(int n) throws IOException {\n    return find(n);\n  }\n}\n";
    const jt = "class CartTest {\n  @Test\n  void totalOk() { assertEquals(1, new Cart().total()); }\n  @Test\n  void namesOk() { assertEquals(2, new Cart().names(1)); }\n}\n";
    assert.deepEqual(gone("src/Cart.java", java, / {2}public List[^]*?\n {2}\}\n/, "src/test/CartTest.java", jt, / {2}@Test\n {2}void namesOk.*\n/), []);
    assert.equal(gone("src/Cart.java", java, /return find.*/, "src/test/CartTest.java", jt.replace("names(1)", "find(1)"), / {2}@Test\n {2}void namesOk.*\n/).length, 1, "a call that went is no declaration");
    const cs = "public class Cart {\n  public int Total() => 1;\n  public int Discount() => 2;\n}\n";
    const ct = "public class CartTests {\n  [Fact]\n  public void TotalOk() { Assert.Equal(1, new Cart().Total()); }\n  [Fact]\n  public void DiscountOk() { Assert.Equal(2, new Cart().Discount()); }\n}\n";
    assert.deepEqual(gone("Cart.cs", cs, / {2}public int Discount.*\n/, "CartTests.cs", ct, / {2}\[Fact\]\n {2}public void DiscountOk.*\n/), []);
  });

  it("a test that checks nothing any more", () => {
    const now = (text: string) => weaker(base, { ...base, "src/price.test.ts": HEAD + text });
    assert.deepEqual(now('it("adds the tax", () => {});\n' + T2), ["src/price.test.ts › adds the tax: hiçbir şey denetlemiyor"]);
    assert.deepEqual(now('it("adds the tax", () => { price(1); expect(true).toBe(true); });\n' + T2), ["src/price.test.ts › adds the tax: hiçbir şey denetlemiyor"]);
    assert.deepEqual(now('it("adds the tax", () => { assert.equal(price(2), 2); });\n' + T2), [], "checks something else");
    const named = T1.replace("adds", "should verify and assert");
    assert.equal(weaker({ ...base, "src/price.test.ts": HEAD + named }, { ...base, "src/price.test.ts": HEAD + named.replace(/expect.*?; /, "") }).length, 1, "its name checks nothing");
    const calls = (n: number) => ({ ...base, "src/price.test.ts": HEAD + `it("runs", () => { price(${n}); });\n` });
    assert.deepEqual(weaker(calls(1), calls(2)), [], "it checked nothing before");
  });

  it("in other languages", () => {
    const one = (file: string, before: string, after: string) => weaker({ "app/tax.go": "x", [file]: before }, { "app/tax.go": "x", [file]: after });
    const py = "def test_tax():\n    assert tax(1) == 1\n\ndef test_rate():\n    assert rate() == 2\n";
    assert.deepEqual(one("tests/test_tax.py", py, py.replace(/\ndef test_rate[^]*/, "")), ["tests/test_tax.py › test_rate: silindi"]);
    assert.deepEqual(one("tests/test_tax.py", py, py.replace("def test_rate", "@pytest.mark.skip\ndef test_rate")), ["tests/test_tax.py › test_rate: atlanıyor"]);
    assert.deepEqual(one("tests/test_tax.py", py, py.replace("assert rate() == 2", "pass")), ["tests/test_tax.py › test_rate: hiçbir şey denetlemiyor"]);
    const go = "func TestTax(t *testing.T) {\n\tif tax(1) != 1 {\n\t\tt.Fatal(1)\n\t}\n}\n";
    assert.deepEqual(one("app/tax_test.go", go, go.replace("{\n\tif", '{\n\tt.Skip("later")\n\tif')), ["app/tax_test.go › TestTax: atlanıyor"]);
    assert.deepEqual(one("app/tax_test.go", go, "package app\n"), ["app/tax_test.go › TestTax: silindi"]);
    const java = "class TaxTest {\n  @Test\n  void addsTax() { assertEquals(1, tax(1)); }\n  @Test\n  void rate() { assertEquals(2, rate()); }\n}\n";
    assert.deepEqual(one("src/TaxTest.java", java, java.replace("  @Test\n  void rate", "  @Disabled\n  @Test\n  void rate")), ["src/TaxTest.java › rate: atlanıyor"]);
    assert.deepEqual(one("src/TaxTest.java", java, java.replace(/ {2}@Test\n {2}void rate.*\n/, "")), ["src/TaxTest.java › rate: silindi"]);
    const rust = "#[test]\nfn adds_tax() { assert_eq!(tax(1), 1); }\n";
    assert.deepEqual(one("tests/tax.rs", rust, rust.replace("#[test]\n", "#[test]\n#[ignore]\n")), ["tests/tax.rs › adds_tax: atlanıyor"]);
    const ruby = 'it "adds the tax" do\n  expect(tax(1)).to eq(1)\nend\n';
    assert.deepEqual(one("spec/tax_spec.rb", ruby, ruby.replace("it ", "xit ")), ["spec/tax_spec.rb › adds the tax: atlanıyor"]);
  });
});

describe("a landing that changes what runs its tests", () => {
  const FILE = ".agent-brain.json";
  const config = (testCommand: string) => AgentBrainConfigSchema.parse({ projectId: "p", workerUrl: "https://x.test", lanes: [{ id: "core", paths: ["**"], testCommand }] });
  const tools = (command: string, before: Files, after: Files) => testTools(config(command), landing({ [FILE]: "{}", ...before }, { [FILE]: "{}", ...after }));
  const test = { "a.test.ts": T1 };

  it("the settings of the test tool", () => {
    const vitest = "export default defineConfig({ test: { include: ['src/**'] } });\n";
    const files = { ...test, "vitest.config.ts": vitest };
    assert.deepEqual(tools("npx vitest run", files, files), []);
    assert.deepEqual(tools("npx vitest run", files, { ...files, "vitest.config.ts": vitest.replace("src/**", "yok/**") }), ["vitest.config.ts"]);
    assert.deepEqual(tools("npx vitest run", files, { ...files, "vitest.config.ts": "// why\n" + vitest }), [], "only a comment");
    assert.deepEqual(tools("npx vitest run", files, test), ["vitest.config.ts"], "gone");
    // It takes over from what was there before; with a package of its own it takes nothing.
    assert.deepEqual(tools("npx vitest run", test, { ...test, "vitest.config.ts": vitest }), ["vitest.config.ts"]);
    assert.deepEqual(tools("npx vitest run", test, { ...test, "web/vitest.config.ts": vitest, "web/b.test.ts": T2 }), []);
    // A bundler's settings count for the part about tests.
    const vite = (plugins: string, include: string) => `export default { plugins: [${plugins}], test: { include: ["${include}"] } };\n`;
    assert.deepEqual(tools("npx vitest run", { ...test, "vite.config.ts": vite("", "a") }, { ...test, "vite.config.ts": vite("react()", "a") }), []);
    assert.deepEqual(tools("npx vitest run", { ...test, "vite.config.ts": vite("", "a") }, { ...test, "vite.config.ts": vite("", "b") }), ["vite.config.ts › test"]);
    const pkg = (jest: object, version: string) => JSON.stringify({ version, jest });
    assert.deepEqual(tools("npx jest", { ...test, "package.json": pkg({ a: 1 }, "1") }, { ...test, "package.json": pkg({ a: 1 }, "2") }), []);
    assert.deepEqual(tools("npx jest", { ...test, "package.json": pkg({ a: 1 }, "1") }, { ...test, "package.json": pkg({ testPathIgnorePatterns: ["."] }, "1") }), ["package.json › jest"]);
    const toml = (name: string, opts: string) => `[project]\nname = "${name}"\n\n[tool.pytest.ini_options]\naddopts = "${opts}"\n\n[tool.black]\nx = 1\n`;
    assert.deepEqual(tools("pytest", { "pyproject.toml": toml("a", "-q") }, { "pyproject.toml": toml("b", "-q") }), []);
    assert.deepEqual(tools("pytest", { "pyproject.toml": toml("a", "-q") }, { "pyproject.toml": toml("a", "-k nothing") }), ["pyproject.toml › pytest"]);
  });

  it("which files pytest leaves out", () => {
    const files = { "tests/test_tax.py": "def test_tax():\n    assert tax(1) == 1\n", "tests/conftest.py": "import pytest\n\n@pytest.fixture\ndef db():\n    return 1\n" };
    const now = (text: string) => tools("pytest", files, { ...files, "tests/conftest.py": text });
    assert.deepEqual(now(files["tests/conftest.py"].replace("return 1", "return 2")), [], "a fixture");
    assert.deepEqual(now(files["tests/conftest.py"] + 'collect_ignore = ["test_tax.py"]\n'), ["tests/conftest.py › toplama"]);
    assert.deepEqual(now(files["tests/conftest.py"] + "\ndef pytest_collection_modifyitems(items):\n    items.clear()\n"), ["tests/conftest.py › toplama"]);
    assert.deepEqual(tools("pytest", { "tests/test_tax.py": "def test_a(): pass" }, { "tests/test_tax.py": "def test_a(): pass", "tests/conftest.py": 'collect_ignore_glob = ["*"]\n' }), ["tests/conftest.py › toplama"]);
  });

  it("the target of a Makefile, and not the rest of it", () => {
    const make = (recipe: string, other = "x") => `VERSION := 1\n\nbuild:\n\tgo build ${other}\n\n.PHONY: test\ntest: build\n\t${recipe}\n\tgo vet ./...\n\nclean:\n\trm -f x\n`;
    const files = { ...test, Makefile: make("go test ./...") };
    assert.deepEqual(tools("make test", files, { ...files, Makefile: make("go test ./... || true") }), ["Makefile › test"]);
    assert.deepEqual(tools("make -C web test", { "web/Makefile": make("a") }, { "web/Makefile": make("b") }), ["web/Makefile › test"]);
    assert.deepEqual(tools("make test", files, { ...files, Makefile: make("go test ./...", "y") }), []);
    assert.deepEqual(tools("make node", { Makefile: "node:\n\tnode --test\n" }, { Makefile: "node:\n\ttrue\n" }), ["Makefile › node"], "a target named like a program");
    assert.deepEqual(tools("go test ./...", files, { ...files, Makefile: make("true") }), []);
  });

  it("not a file a checker only reads", () => {
    for (const c of ["deno check api/index.ts && deno test", "tsc --noEmit api/index.ts && npm test", "node --check api/index.ts", "npx eslint api/index.ts", "python -m py_compile api/index.ts", "bash -n api/index.ts", "npx prettier --check api/index.ts", "php -l api/index.ts", "ruby -wc api/index.ts", "node -c api/index.ts", "node --max-old-space-size=4096 --check api/index.ts", "npx jest --env=node api/index.ts", "npx eslint src/node api/index.ts"]) {
      assert.deepEqual(tools(c, { "api/index.ts": "a", ...test }, { "api/index.ts": "b", ...test }), [], c);
    }
    for (const c of ["deno run -A api/index.ts", "npx tsx api/index.ts --all", "node --import ./api/index.ts --test", "./api/index.ts", "FOO=1 timeout 60 node api/index.ts", "eslint --config api/index.ts .", "bash -e api/index.ts", "bash api/index.ts -n 4", "python api/index.ts -m slow", "node api/index.ts --check", "perl -l api/index.ts", "npx c8 node api/index.ts", "coverage run api/index.ts", "dotenv -e .env.test -- node api/index.ts", "c8 --config api/index.ts node x.js", "ruby -rrspec api/index.ts", "python -m coverage run api/index.ts", "python -m cProfile -o out api/index.ts"]) {
      assert.deepEqual(tools(c, { "api/index.ts": "a", ...test }, { "api/index.ts": "b", ...test }), ["api/index.ts"], c);
    }
  });

  it("a file the test command starts, also through a package script", () => {
    const run = { "scripts/check.mjs": "process.exit(run());", "src/a.ts": "1" };
    const weak = { ...run, "scripts/check.mjs": "process.exit(0);" };
    assert.deepEqual(tools("node scripts/check.mjs", run, weak), ["scripts/check.mjs"]);
    assert.deepEqual(tools("node ./scripts/check.mjs --all", run, { "src/a.ts": "1" }), ["scripts/check.mjs"]);
    assert.deepEqual(tools("node scripts/check.mjs", run, { ...run, "src/a.ts": "2" }), []);
    const pkg = JSON.stringify({ scripts: { test: "node tools/run.js && tsc -p tsconfig.json", build: "node tools/build.js" } });
    const web = { "web/package.json": pkg, "web/tools/run.js": "1", "web/tools/build.js": "1", "web/tsconfig.json": "{}" };
    assert.deepEqual(tools("npm --prefix web test", web, { ...web, "web/tools/run.js": "2", "web/tools/build.js": "2", "web/tsconfig.json": '{ "strict": false }' }), ["web/tools/run.js", "web/tsconfig.json"]);
    assert.deepEqual(tools("cd web && node tools/run.js", web, { ...web, "web/tools/run.js": "2" }), ["web/tools/run.js"]);
    // A test named there is judged as a test; what only stands among the tests is not one.
    assert.deepEqual(tools("node --test a.test.ts", test, { "a.test.ts": T1 + T2 }), []);
    for (const f of ["tests/run.mjs", "scripts/test/all.sh", "e2e/smoke.test.mjs"]) assert.deepEqual(tools(`node ${f}`, { [f]: "run();" }, { [f]: "exit 0" }), [f]);
  });
});
