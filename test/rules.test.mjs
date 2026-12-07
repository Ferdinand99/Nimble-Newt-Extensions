import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkId, checkLicense, checkText, isInvisible, isLicenseText, mixesScripts, validateManifest } from "../tools/rules.mjs";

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

describe("the editor's rule for the form of a licence text", () => {
  it("has the cases of the editor", () => assert.ok(cases.licenseForms.length > 15));
  for (const c of cases.licenseForms) {
    it(`${c.ok ? "accepts" : "refuses"}: ${c.name}`, () => {
      // The form rule alone gives the answer of the editor ...
      assert.equal(isLicenseText(c.value), c.ok);
      // ... and the check of an entry applies it: a text the editor refuses is refused here, with the reason. Every text the editor
      // accepts in these cases is a valid SPDX expression, so it passes both.
      const problem = checkLicense(c.value);
      assert.equal(problem === null, c.ok, `${JSON.stringify(c.value)}: ${problem}`);
    });
  }
  it("says what is wrong with white space that the SPDX parser alone would let through", () => {
    assert.match(checkLicense("MIT  OR ISC"), /plain form/);
    assert.match(checkLicense("MIT\tOR ISC"), /plain form/);
    assert.match(checkLicense(`MIT${String.fromCharCode(0xa0)}OR ISC`), /plain form/);
  });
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
    for (const cp of [0xad, 0x115f, 0x1160, 0x17b4, 0x180e, 0x200b, 0x2028, 0x2029, 0x202a, 0x202e, 0x2060, 0x2066, 0x2067, 0x2069, 0x206f, 0x3164, 0xfeff, 0xffa0, 0xfff9, 0xe0001, 0xe007f]) {
      assert.ok(isInvisible(cp), cp.toString(16));
      assert.ok(checkText("name", `a${String.fromCodePoint(cp)}b`, 1, 60), cp.toString(16));
    }
    for (const cp of [0x200c, 0x200d, 0x200e, 0x200f, 0x61c, 0x180b, 0x180c, 0x180d, 0x20, 0x61, 0xa0, 0xe9, 0x301, 0x41f, 0x2010, 0x2013, 0x2057, 0x2070, 0x3042, 0xfe0f, 0x1f600, 0xe0000 - 1, 0xe0080]) {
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
  it("accepts SPDX licence expressions", () => {
    for (const ok of ["MIT", "Apache-2.0", "Apache-2.0 OR MIT", "MIT AND (CC0-1.0 OR Unlicense)", "GPL-3.0-or-later", "GPL-3.0-only", "GPL-2.0-or-later", "LGPL-2.1-only", "Apache-2.0 WITH LLVM-exception", "MPL-2.0", "BSD-3-Clause", "ISC", "Unlicense", "0BSD", "AGPL-3.0-or-later"]) {
      assert.equal(checkLicense(ok), null, ok);
    }
  });
  it("refuses what is not an SPDX licence expression, with the reason", () => {
    for (const bad of [undefined, null, "", "   ", " MIT", "MIT ", "mit", "Mit", "MIT OR", "OR MIT", "MIT AND AND ISC", "(MIT", "Foo-1.0", "proprietary", "LicenseRef-Mine", "MIT,ISC", "MIT/ISC", "GPL-3.0", "GPL-2.0+", "AGPL-3.0", "GPL-2.0-with-classpath-exception", "x".repeat(129), 42, "MIT\n", "MIT\u200b"]) {
      assert.ok(checkLicense(bad), JSON.stringify(bad));
    }
    assert.match(checkLicense("GPL-3.0"), /deprecated/);
    assert.match(checkLicense("Foo-1.0"), /not a valid SPDX licence expression/);
  });
});
