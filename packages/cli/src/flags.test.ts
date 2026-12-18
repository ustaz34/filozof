import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { KOMUT_BAYRAKLARI, bilinmeyenBayraklar, yardimIstendi } from "./flags.js";

const CLI_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "index.js");

describe("bayrak denetimi (land --help gerçek iniş başlatmasın)", () => {
  it("--help, -h ve help komutu yardım sayılır", () => {
    assert.equal(yardimIstendi("land", [], { help: true }), true);
    assert.equal(yardimIstendi("land", ["-h"], {}), true);
    assert.equal(yardimIstendi("help", [], {}), true);
    assert.equal(yardimIstendi("land", [], { "dry-run": true }), false);
  });

  it("yanlış yazılmış bayrak bilinmeyen sayılır, doğru olanlar ve --session geçer", () => {
    assert.deepEqual(bilinmeyenBayraklar("land", { "dry-rn": true }), ["--dry-rn"]);
    assert.deepEqual(bilinmeyenBayraklar("land", { "dry-run": true, session: "s1", task: "t" }), []);
    assert.deepEqual(bilinmeyenBayraklar("bilinmeyen-komut", { x: true }), []);
  });

  it("her komutun listesi tekrarsız", () => {
    for (const [komut, liste] of Object.entries(KOMUT_BAYRAKLARI)) {
      assert.equal(new Set(liste).size, liste.length, komut);
    }
  });

  it("gerçek CLI: land --help yardım basar, land --dry-rn hiçbir şey yapmadan hata verir", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-flags-"));
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, BRAIN_API_KEY: "test", GIT_CEILING_DIRECTORIES: path.dirname(dir) };
    try {
      const yardim = spawnSync(process.execPath, [CLI_BIN, "land", "--help"], { cwd: dir, env, encoding: "utf8" });
      assert.equal(yardim.status, 0);
      assert.match(yardim.stdout, /agent-brain land/);
      assert.doesNotMatch(yardim.stdout + yardim.stderr, /Şerit|Deneme 1\//);

      const yanlis = spawnSync(process.execPath, [CLI_BIN, "land", "--dry-rn"], { cwd: dir, env, encoding: "utf8" });
      assert.equal(yanlis.status, 1);
      assert.match(yanlis.stderr, /--dry-rn/);
      assert.match(yanlis.stderr, /Hiçbir işlem yapılmadı/);
      assert.doesNotMatch(yanlis.stdout + yanlis.stderr, /Şerit|Deneme 1\//);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
