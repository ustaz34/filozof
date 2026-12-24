import { test } from "node:test";
import assert from "node:assert/strict";
import { LANG_HEADER, asLang, lang, plural, say, speakAs } from "../dist/index.js";

test("English unless somebody decides otherwise", async () => {
  const { say, lang } = await import("../dist/lang.js?fresh"); // turkish.mjs has decided for the other one
  assert.equal(lang(), "en");
  assert.equal(say("kilitli", "locked"), "locked");
});

test("the source decides at the moment of speaking, not once", () => {
  let now = "tr";
  speakAs(() => now);
  assert.equal(say("kilitli", "locked"), "kilitli");
  now = "en";
  assert.equal(say("kilitli", "locked"), "locked");
  speakAs(() => "en");
});

test("only the two languages count as one", () => {
  assert.deepEqual(["tr", "en", "TR", "de", "", null, 1, { tr: 1 }].map(asLang), ["tr", "en", null, null, null, null, null, null]);
  assert.match(LANG_HEADER, /^[A-Za-z-]+$/);
});

test("a count of one is not plural", () => {
  assert.equal(plural(1, "file"), "1 file");
  assert.equal(plural("1", "file"), "1 file");
  assert.equal(plural(0, "file"), "0 files");
  assert.equal(plural(12, "search entry", "search entries"), "12 search entries");
});
