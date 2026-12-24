// #42 Turkish-aware search folding.
import { test } from "node:test";
import assert from "node:assert/strict";
import { foldForSearch, tokenizeForSearch } from "../dist/index.js";

test("İ/I/ı/i fold consistently", () => {
  assert.equal(foldForSearch("İade"), "iade");
  assert.equal(foldForSearch("iade"), "iade");
  assert.equal(foldForSearch("IŞIK"), "isik");
  assert.equal(foldForSearch("ışık"), "isik");
  assert.equal(foldForSearch("Işık"), "isik");
  assert.equal(foldForSearch("isik"), "isik");
  assert.equal(foldForSearch("İSTANBUL"), foldForSearch("istanbul"));
  assert.equal(foldForSearch("ID"), "id");
  assert.equal(foldForSearch("INDEX"), "index");
});

test("other Turkish and Latin diacritics fold", () => {
  assert.equal(foldForSearch("Çağrı ÖZET Üye Şube"), "cagri ozet uye sube");
  assert.equal(foldForSearch("kâr hâlâ"), "kar hala");
  assert.equal(foldForSearch("Ödeme Ağı"), "odeme agi");
  assert.equal(foldForSearch("Straße"), "strasse");
});

test("decomposed input (NFD, combining dot) and compatibility forms", () => {
  assert.equal(foldForSearch("I\u0307ade"), "iade"); // I + combining dot above
  assert.equal(foldForSearch("s\u0327"), "s"); // s + combining cedilla
  assert.equal(foldForSearch("ＩＡＤＥ"), "iade"); // fullwidth
  assert.equal(foldForSearch("ﬁyat"), "fiyat"); // ligature
});

test("idempotent; non-Latin scripts untouched; null-safe", () => {
  const samples = ["İade IŞIK ışık", "Çağrı", "がぎ", "Москва", "λόγος"];
  for (const s of samples) assert.equal(foldForSearch(foldForSearch(s)), foldForSearch(s));
  assert.equal(foldForSearch("がぎ"), "がぎ");
  assert.equal(foldForSearch(null), "");
  assert.equal(foldForSearch(undefined), "");
});

test("old toLowerCase() approach is what broke search (regression proof)", () => {
  // what vector.ts did: "İade".toLowerCase() === "i̇ade" (i + U+0307), which never equals "iade"
  assert.notEqual("İade".toLowerCase(), "iade");
  assert.notEqual("IŞIK".toLowerCase(), "ışık");
  assert.equal(foldForSearch("İade"), foldForSearch("iade"));
});

test("tokenizeForSearch", () => {
  assert.deepEqual(tokenizeForSearch("İade akışı: Shop'un IYZI_SECRET_KEY ayarı (v2)"), [
    "iade", "akisi", "shop", "un", "iyzi_secret_key", "ayari", "v2"
  ]);
  assert.deepEqual(tokenizeForSearch(""), []);
});
