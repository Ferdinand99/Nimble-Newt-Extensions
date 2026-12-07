import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkId, checkText, isInvisible, mixesScripts, validateManifest } from "../tools/rules.mjs";

// The cases are the file of the editor's own test (crates/core/tests/data/catalogue-rules.json in Ferdinand99/Nimble-Newt), with the answer
// of its code. Keep the two copies equal.
const cases = JSON.parse(readFileSync(new URL("./rules-cases.json", import.meta.url), "utf8"));

describe("the editor's rules for a manifest", () => {
  it("has the cases of the editor", () => assert.ok(cases.cases.length > 150));
  for (const c of cases.cases) {
    it(`${c.ok ? "accepts" : "refuses"}: ${c.name}`, () => {
      const problems = validateManifest(c.manifest);
      assert.equal(problems.length === 0, c.ok, problems.join("; "));
    });
  }
});

describe("texts", () => {
  it("refuses control characters except a new line where one is allowed", () => {
    assert.ok(checkText("name", "a\u0007b", 1, 60));
    assert.ok(checkText("name", "a\nb", 1, 60));
    assert.equal(checkText("description", "a\nb", 0, 280, true), null);
    assert.ok(checkText("description", "a\r\nb", 0, 280, true));
    assert.ok(checkText("description", "a\tb", 0, 280, true));
    assert.ok(checkText("name", "a\u0085b", 1, 60));
  });
  it("refuses blank texts only where a text is required", () => {
    assert.ok(checkText("name", "   ", 1, 60));
    assert.ok(checkText("name", "", 1, 60));
    assert.equal(checkText("author", "", 0, 80), null);
    assert.equal(checkText("author", "   ", 0, 80), null);
  });
  it("counts characters, not bytes or UTF-16 units", () => {
    assert.equal(checkText("name", "\u{1F600}".repeat(60), 1, 60), null);
    assert.ok(checkText("name", "\u{1F600}".repeat(61), 1, 60));
  });
  it("refuses the invisible and direction-changing characters, and only those", () => {
    for (const cp of [0xad, 0x61c, 0x115f, 0x1160, 0x17b4, 0x180e, 0x200b, 0x200d, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2060, 0x2066, 0x206f, 0x3164, 0xfeff, 0xffa0, 0xfff9, 0xe0001, 0xe007f]) {
      assert.ok(isInvisible(cp), cp.toString(16));
      assert.ok(checkText("name", `a${String.fromCodePoint(cp)}b`, 1, 60), cp.toString(16));
    }
    for (const cp of [0x20, 0x61, 0xa0, 0xe9, 0x301, 0x41f, 0x2010, 0x2013, 0x2057, 0x2070, 0x3042, 0xfe0f, 0x1f600, 0xe0000 - 1, 0xe0080]) {
      assert.ok(!isInvisible(cp), cp.toString(16));
    }
  });
  it("flags a word that mixes alphabets", () => {
    assert.ok(mixesScripts("W\u043ErdCount"));
    assert.ok(mixesScripts("Hello \u03b1lpha"));
    for (const ok of ["Word Count", "\u041f\u0440\u0438\u0432\u0435\u0442", "Word \u041f\u0440\u0438\u0432\u0435\u0442", "caf\u00e9", "\u65e5\u672c\u8a9e", ""]) assert.ok(!mixesScripts(ok), ok);
  });
  it("checks ids like the editor", () => {
    assert.equal(checkId("com.example.hello"), null);
    for (const id of ["Hello", "nodots", "con.x", "com1.x", "a..b", `a.${"b".repeat(70)}`]) assert.ok(checkId(id), id);
  });
});
