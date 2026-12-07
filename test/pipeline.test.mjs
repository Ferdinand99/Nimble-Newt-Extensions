import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ROOT, ancestryProblems, buildIndex, indexEntryProblems, ledgerProblems, nextLedger, parseLedger, sha256, validateAll, writeEntry, writeSite } from "../tools/catalog.mjs";

const made = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "nn-pipe-"));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const SAMPLE = "com.ferdinand99.sample-hello";
const COMMIT_A = "a".repeat(40);

/** The data of the repository (the extensions), to change in a test. The tools stay the real ones. */
function dataCopy() {
  const root = tmp();
  cpSync(join(ROOT, "extensions"), join(root, "extensions"), { recursive: true });
  return root;
}
const dirOf = (root, v = "1.0.0", id = SAMPLE) => join(root, "extensions", id, v);

function change(root, { manifest = (m) => m, version = "1.0.0", id = SAMPLE }) {
  const mf = join(dirOf(root, version, id), "src", "manifest.json");
  writeFileSync(mf, JSON.stringify(manifest(JSON.parse(readFileSync(mf, "utf8"))), null, 2));
  writeEntry(root, id, version);
}

describe("the editor's rules in the validator", () => {
  it("refuses an invisible character, a control character and a blank name, with entry.json made to agree", () => {
    for (const name of ["Word\u200bCount", "Word\u202eCount", "Word\u0007Count", "   "]) {
      const root = dataCopy();
      change(root, { manifest: (m) => ({ ...m, name }) });
      const { problems } = validateAll(root);
      assert.ok(problems.some((p) => /manifest\.json: name must/.test(p)), `${JSON.stringify(name)}: ${problems.join("\n")}`);
    }
  });
  it("refuses what is wrong in contributes, which the editor would refuse at install", () => {
    const bad = {
      "a command id that is not an id": (m) => ({ ...m, contributes: { ...m.contributes, commands: [{ id: "1x", title: "x" }], menus: [] } }),
      "a shortcut without a modifier": (m) => ({ ...m, contributes: { ...m.contributes, commands: [{ id: "x", title: "x", shortcut: "H" }], menus: [] } }),
      "a menu for a command that is not there": (m) => ({ ...m, contributes: { ...m.contributes, menus: [{ command: "nope", menu: "tools" }] } }),
      "a panel without ui.panel": (m) => ({ ...m, contributes: { ...m.contributes, panels: [{ id: "p", title: "P" }] } }),
      "a title with a right-to-left override": (m) => ({ ...m, contributes: { ...m.contributes, commands: [{ id: "x", title: "a\u202eb" }], menus: [] } }),
      "an unknown field in a command": (m) => ({ ...m, contributes: { ...m.contributes, commands: [{ id: "x", title: "x", icon: "i" }], menus: [] } }),
    };
    for (const [what, f] of Object.entries(bad)) {
      const root = dataCopy();
      change(root, { manifest: f });
      assert.ok(validateAll(root).problems.length > 0, what);
    }
  });
  it("wants the licence of the extension, as an SPDX expression", () => {
    for (const license of [undefined, "", "proprietary", "GPL-3.0", "Foo-1.0", "MIT OR"]) {
      const root = dataCopy();
      const f = join(dirOf(root), "entry.json");
      const e = JSON.parse(readFileSync(f, "utf8"));
      if (license === undefined) delete e.license;
      else e.license = license;
      writeFileSync(f, JSON.stringify(e));
      assert.ok(validateAll(root).problems.length > 0, String(license));
    }
    const root = dataCopy();
    const f = join(dirOf(root), "entry.json");
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), license: "Apache-2.0 OR MIT" }));
    assert.deepEqual(validateAll(root).problems, []);
  });
  it("writes the licence into entry.json and into the index, and asks for it when there is none", () => {
    const root = dataCopy();
    rmSync(join(dirOf(root), "entry.json"));
    assert.throws(() => writeEntry(root, SAMPLE, "1.0.0"), /license/);
    assert.throws(() => writeEntry(root, SAMPLE, "1.0.0", { license: "nope" }), /license/);
    assert.equal(writeEntry(root, SAMPLE, "1.0.0", { license: "Apache-2.0 OR MIT" }).license, "Apache-2.0 OR MIT");
    // Kept when the entry is written again.
    assert.equal(writeEntry(root, SAMPLE, "1.0.0").license, "Apache-2.0 OR MIT");
    const out = tmp();
    const index = writeSite(root, out, { indexVersion: 3, generated: "g", source: COMMIT_A });
    assert.equal(index.extensions[0].license, "Apache-2.0 OR MIT");
    assert.equal(validateAll(ROOT).found[0].entry.license, "MIT");
  });
  it("warns, and does not refuse, when a word mixes alphabets", () => {
    const root = dataCopy();
    change(root, { manifest: (m) => ({ ...m, author: "Ad\u0430" }) });
    const { problems, warnings } = validateAll(root);
    assert.deepEqual(problems, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /author mixes the Latin, Cyrillic or Greek alphabet/);
  });
  it("makes an index that the editor would not skip, and refuses to make one it would", () => {
    const { found } = validateAll(ROOT);
    const base = "https://h.example/f/";
    assert.deepEqual(indexEntryProblems({ ...found[0].entry, url: `${base}extensions/x/1.0.0/x-1.0.0.nnext` }, base), []);
    for (const bad of [{ name: "a\u200bb" }, { description: "a\tb" }, { author: "a\u202eb" }, { url: "https://evil.example/x.nnext" }, { url: `${base}../x.nnext` }, { url: `${base}x.nnext?a=1` }, { sha256: "xyz" }, { size: 0 }, { permissions: ["ui", "ui"] }]) {
      const e = { ...found[0].entry, url: `${base}extensions/x/1.0.0/x-1.0.0.nnext`, ...bad };
      assert.ok(indexEntryProblems(e, base).length > 0, JSON.stringify(bad));
    }
    const tampered = [{ ...found[0], entry: { ...found[0].entry, description: "tab\there" } }];
    assert.throws(() => buildIndex(tampered, { baseUrl: base, indexVersion: 1, generated: "g" }), /leaves out|would hold entries/);
  });
  it("takes the schemas from the tools, not from the data that is checked", () => {
    const root = dataCopy();
    mkdirSync(join(root, "schema"), { recursive: true });
    writeFileSync(join(root, "schema", "entry.schema.json"), JSON.stringify({ type: "object" }));
    writeFileSync(join(root, "schema", "index.schema.json"), JSON.stringify({ type: "object" }));
    writeFileSync(join(dirOf(root), "entry.json"), JSON.stringify({ id: SAMPLE, anything: true }));
    assert.ok(validateAll(root).problems.some((p) => /does not match schema\/entry\.schema\.json/.test(p)));
  });
  it("is run on a given folder by the command line, with the tools of this repository", () => {
    const root = dataCopy();
    const ok = spawnSync(process.execPath, [join(ROOT, "tools", "catalog.mjs"), "validate", "--root", root], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    writeFileSync(join(dirOf(root), "src", "main.js"), "// changed\n");
    const bad = spawnSync(process.execPath, [join(ROOT, "tools", "catalog.mjs"), "validate", "--root", root], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /sha256: entry\.json says/);
  });
});

describe("the record of what was published", () => {
  const found = () => validateAll(ROOT).found;
  const ledgerOf = (hash) => ({ schema: 1, source: COMMIT_A, versions: { [`${SAMPLE}@1.0.0`]: hash } });

  it("accepts the same package again and refuses another one for the same id and version", () => {
    const f = found();
    assert.deepEqual(ledgerProblems(ledgerOf(f[0].entry.sha256), f), []);
    const p = ledgerProblems(ledgerOf("0".repeat(64)), f);
    assert.equal(p.length, 1);
    assert.match(p[0], /published with another package/);
    assert.deepEqual(ledgerProblems(null, f), []);
  });
  it("keeps a withdrawn version in the record, so that it cannot come back with other bytes", () => {
    const root = dataCopy();
    // Version 1.0.0 was published, then its folder was deleted, then 1.0.0 is added again with other content.
    const first = nextLedger(null, validateAll(root).found, COMMIT_A);
    rmSync(dirOf(root), { recursive: true });
    addAnother(root, "1.1.0");
    const second = nextLedger(first, validateAll(root).found, "b".repeat(40));
    assert.deepEqual(Object.keys(second.versions), [`${SAMPLE}@1.0.0`, `${SAMPLE}@1.1.0`], "the withdrawn version stays in the record");
    // 1.0.0 returns with another script.
    cpSync(join(ROOT, "extensions", SAMPLE, "1.0.0"), dirOf(root), { recursive: true });
    writeFileSync(join(dirOf(root), "src", "main.js"), "// other bytes\n");
    writeEntry(root, SAMPLE, "1.0.0");
    const { problems } = validateAll(root, { ledger: second });
    assert.ok(problems.some((x) => /published with another package/.test(x)), problems.join("\n"));
    // And the same bytes may return.
    cpSync(join(ROOT, "extensions", SAMPLE, "1.0.0"), dirOf(root), { recursive: true, force: true });
    assert.deepEqual(validateAll(root, { ledger: second }).problems, []);
  });
  it("refuses to build a site from sources that contradict the record", () => {
    const root = dataCopy();
    writeFileSync(join(dirOf(root), "src", "main.js"), "// other bytes\n");
    writeEntry(root, SAMPLE, "1.0.0");
    assert.throws(() => writeSite(root, tmp(), { indexVersion: 5, generated: "g", ledger: ledgerOf(found()[0].entry.sha256), source: COMMIT_A }), /published with another package/);
  });
  it("writes the record next to the index, only ever larger", () => {
    const out = tmp();
    const index = writeSite(ROOT, out, { indexVersion: 7, generated: "g", ledger: { schema: 1, source: COMMIT_A, versions: { "gone.ext@1.0.0": "1".repeat(64) } }, source: "b".repeat(40) });
    const rec = parseLedger(readFileSync(join(out, "published.json"), "utf8"));
    assert.equal(rec.source, "b".repeat(40));
    assert.equal(rec.versions["gone.ext@1.0.0"], "1".repeat(64));
    assert.equal(rec.versions[`${SAMPLE}@1.0.0`], index.extensions[0].sha256);
    assert.throws(() => parseLedger('{"schema":1,"source":"x","versions":{}}'), /not a record/);
    assert.equal(parseLedger(null), null);
  });
  it("wants a commit that comes after the last published one", () => {
    const l = ledgerOf("0".repeat(64));
    assert.deepEqual(ancestryProblems(null, "x", () => false), []);
    assert.deepEqual(ancestryProblems(l, "head", (a, b) => a === COMMIT_A && b === "head"), []);
    assert.equal(ancestryProblems(l, "head", () => false).length, 1);
  });
  it("is checked with git: a later commit passes, the same one passes, an older or unrelated one is refused", () => {
    const repo = tmp();
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a"), "1");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    const one = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "a"), "2");
    git("commit", "-q", "-am", "two");
    const two = git("rev-parse", "HEAD");
    git("checkout", "-q", "--orphan", "other");
    writeFileSync(join(repo, "b"), "x");
    git("add", "-A");
    git("commit", "-q", "-m", "unrelated");
    const other = git("rev-parse", "HEAD");
    const ledgerFile = join(repo, "..", `ledger-${Date.now()}.json`);
    const run = (source, head) => {
      writeFileSync(ledgerFile, JSON.stringify({ schema: 1, source, versions: {} }));
      return spawnSync(process.execPath, [join(ROOT, "tools", "catalog.mjs"), "publish-check", "--head", head, "--ledger", ledgerFile, "--repo", repo], { encoding: "utf8" });
    };
    assert.equal(run(one, two).status, 0);
    assert.equal(run(two, two).status, 0);
    assert.equal(run(two, one).status, 1);
    assert.equal(run(two, other).status, 1);
    assert.match(run(two, one).stderr, /an old state cannot be published again/);
    // No record yet: the first publish.
    const none = spawnSync(process.execPath, [join(ROOT, "tools", "catalog.mjs"), "publish-check", "--head", two, "--ledger", join(repo, "nothing.json"), "--repo", repo], { encoding: "utf8" });
    assert.equal(none.status, 0);
  });

  function addAnother(root, version) {
    cpSync(join(ROOT, "extensions", SAMPLE, "1.0.0"), dirOf(root, version), { recursive: true });
    const mf = join(dirOf(root, version), "src", "manifest.json");
    writeFileSync(mf, JSON.stringify({ ...JSON.parse(readFileSync(mf, "utf8")), version }, null, 2));
    writeEntry(root, SAMPLE, version);
  }
});

describe("the site check that runs where the key is", () => {
  const have = !spawnSync("jq", ["--version"]).error;
  const run = (name, fn) =>
    it(name, (t) => {
      if (!have) {
        assert.ok(!process.env.REQUIRE_MINISIGN, "jq is required here but not installed");
        return t.skip("jq is not installed");
      }
      fn();
    });
  const check = (site, repo = ROOT) => spawnSync("bash", [join(ROOT, "tools", "check-site.sh"), site, join(ROOT, "catalog.config.json"), repo], { encoding: "utf8" });
  const good = () => {
    const site = tmp();
    writeSite(ROOT, site, { indexVersion: 99, generated: "g", source: COMMIT_A });
    return site;
  };
  const pkg = (site) => join(site, "extensions", SAMPLE, "1.0.0", `${SAMPLE}-1.0.0.nnext`);

  run("accepts what the build makes", () => {
    const r = check(good());
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /consistent: 1 packages, index version 99/);
  });
  run("refuses a package that is not the one the index states", () => {
    const site = good();
    writeFileSync(pkg(site), readFileSync(pkg(site)).subarray(0, -1));
    assert.match(check(site).stderr, /another size/);
    const site2 = good();
    const b = readFileSync(pkg(site2));
    b[40] ^= 1;
    writeFileSync(pkg(site2), b);
    assert.match(check(site2).stderr, /another SHA-256/);
  });
  run("refuses a missing package, an address outside the configured one, a file that is not in the index, and no record", () => {
    const site = good();
    rmSync(pkg(site));
    assert.match(check(site).stderr, /missing from the site/);
    const site2 = good();
    const idx = JSON.parse(readFileSync(join(site2, "index.json"), "utf8"));
    idx.extensions[0].url = "https://evil.example/x.nnext";
    writeFileSync(join(site2, "index.json"), JSON.stringify(idx));
    assert.match(check(site2).stderr, /not the expected one/);
    const site3 = good();
    writeFileSync(join(site3, "extra.txt"), "x");
    assert.match(check(site3).stderr, /files that are not in the index/);
    const site4 = good();
    rmSync(join(site4, "published.json"));
    assert.notEqual(check(site4).status, 0);
    const site5 = good();
    const rec = JSON.parse(readFileSync(join(site5, "published.json"), "utf8"));
    rec.versions[`${SAMPLE}@1.0.0`] = "0".repeat(64);
    writeFileSync(join(site5, "published.json"), JSON.stringify(rec));
    assert.match(check(site5).stderr, /not in published\.json with this hash/);
  });
});

describe("the site is compared with what was approved (entry.json at the commit)", () => {
  const have = !spawnSync("jq", ["--version"]).error;
  const run = (name, fn) =>
    it(name, (t) => {
      if (!have) {
        assert.ok(!process.env.REQUIRE_MINISIGN, "jq is required here but not installed");
        return t.skip("jq is not installed");
      }
      fn();
    });
  const check = (site, repo) => spawnSync("bash", [join(ROOT, "tools", "check-site.sh"), site, join(ROOT, "catalog.config.json"), repo], { encoding: "utf8" });
  const site = (repo) => {
    const out = tmp();
    writeSite(repo, out, { indexVersion: 99, generated: "g", source: COMMIT_A });
    return out;
  };
  const pkg = (out) => join(out, "extensions", SAMPLE, "1.0.0", `${SAMPLE}-1.0.0.nnext`);
  const sha = (b) => sha256(b);

  run("accepts the site of the sources it is compared with", () => {
    const repo = dataCopy();
    const r = check(site(repo), repo);
    assert.equal(r.status, 0, r.stderr);
  });
  run("refuses a changed package whose index entry and record were changed to match (the build step cannot change what is signed)", () => {
    const repo = dataCopy();
    const out = site(repo);
    // What a tampered build step could do: another package, the index and the record say so too.
    const evil = Buffer.concat([readFileSync(pkg(out)), Buffer.from("x")]);
    writeFileSync(pkg(out), evil);
    const idx = JSON.parse(readFileSync(join(out, "index.json"), "utf8"));
    idx.extensions[0].sha256 = sha(evil);
    idx.extensions[0].size = evil.length;
    writeFileSync(join(out, "index.json"), JSON.stringify(idx));
    const rec = JSON.parse(readFileSync(join(out, "published.json"), "utf8"));
    rec.versions[`${SAMPLE}@1.0.0`] = sha(evil);
    writeFileSync(join(out, "published.json"), JSON.stringify(rec));
    const r = check(out, repo);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /says something else than entry\.json at this commit/);
  });
  run("refuses another licence, permission, description or name than entry.json", () => {
    for (const [k, v] of [["license", "GPL-3.0-only"], ["permissions", ["ui", "editor.write"]], ["description", "other"], ["name", "Other"], ["author", "Eve"], ["minAppVersion", "0.1.0"]]) {
      const repo = dataCopy();
      const out = site(repo);
      const idx = JSON.parse(readFileSync(join(out, "index.json"), "utf8"));
      idx.extensions[0][k] = v;
      writeFileSync(join(out, "index.json"), JSON.stringify(idx));
      assert.match(check(out, repo).stderr, /says something else than entry\.json/, k);
    }
  });
  run("refuses an entry that is not in extensions/, and an index that leaves out a newer version", () => {
    const repo = dataCopy();
    const out = site(repo);
    const idx = JSON.parse(readFileSync(join(out, "index.json"), "utf8"));
    writeFileSync(join(out, "index.json"), JSON.stringify({ ...idx, extensions: [{ ...idx.extensions[0], id: "com.example.new", url: idx.extensions[0].url.split(SAMPLE).join("com.example.new") }] }));
    assert.notEqual(check(out, repo).status, 0);
    // 1.1.0 is in extensions/, but the site (built before it was added) lists only 1.0.0.
    const repo2 = dataCopy();
    const out2 = site(repo2);
    cpSync(dirOf(repo2), dirOf(repo2, "1.1.0"), { recursive: true });
    change(repo2, { version: "1.1.0", manifest: (m) => ({ ...m, version: "1.1.0" }) });
    const r = check(out2, repo2);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /does not list the newest 3 versions/);
  });
  run("wants the newest three versions, in the order of semantic versions", () => {
    const repo = dataCopy();
    for (const v of ["1.0.1", "1.10.0", "1.2.0", "2.0.0-rc.1", "2.0.0-rc.10", "2.0.0-rc.2"]) {
      cpSync(dirOf(repo), dirOf(repo, v), { recursive: true });
      change(repo, { version: v, manifest: (m) => ({ ...m, version: v }) });
    }
    const out = site(repo);
    const r = check(out, repo);
    assert.equal(r.status, 0, r.stderr);
    const listed = JSON.parse(readFileSync(join(out, "index.json"), "utf8")).extensions.map((e) => e.version);
    assert.deepEqual(listed.sort(), ["2.0.0-rc.1", "2.0.0-rc.10", "2.0.0-rc.2"].sort());
  });
});

describe("the record is not started over by accident", () => {
  const have = !spawnSync("jq", ["--version"]).error;
  const run = (name, fn) =>
    it(name, (t) => {
      if (!have) {
        assert.ok(!process.env.REQUIRE_MINISIGN, "jq is required here but not installed");
        return t.skip("jq is not installed");
      }
      fn();
    });
  function repoWith(published) {
    const repo = tmp();
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a"), "1");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    const src = git("rev-parse", "HEAD");
    if (published !== null) {
      // The catalog branch as the publish workflow makes it, as the remote-tracking ref a full fetch gives.
      git("checkout", "-q", "--orphan", "catalog");
      git("rm", "-rfq", ".");
      if (published !== "missing") writeFileSync(join(repo, "published.json"), published === "good" ? JSON.stringify({ schema: 1, source: src, versions: { "a.b@1.0.0": "0".repeat(64) } }) : published);
      writeFileSync(join(repo, "index.json"), "{}");
      git("add", "-A");
      git("commit", "-q", "-m", "publish");
      git("update-ref", "refs/remotes/origin/catalog", git("rev-parse", "HEAD"));
      git("checkout", "-q", "main");
    }
    return repo;
  }
  // `first` is the value of the repository variable CATALOG_FIRST_PUBLISH (undefined: not set).
  // `mode` is the third argument of the script: "publish" (the default) or "validate".
  const fetch = (repo, first, mode) => {
    const out = join(tmp(), "published.json");
    const env = { ...process.env };
    delete env.CATALOG_FIRST_PUBLISH;
    if (first !== undefined) env.CATALOG_FIRST_PUBLISH = first;
    const r = spawnSync("bash", [join(ROOT, "tools", "fetch-ledger.sh"), repo, out, ...(mode ? [mode] : [])], { encoding: "utf8", env });
    return { ...r, out, has: existsSync(out) };
  };
  const emptyRecord = JSON.stringify({ schema: 1, source: "a".repeat(40), versions: {} });

  run("no catalog branch and the first publish asked for: no record", () => {
    const r = fetch(repoWith(null), "true");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.has, false);
  });
  run("no catalog branch and the first publish not asked for fails, however the variable is set", () => {
    for (const first of [undefined, "", "false", "1", "TRUE", "yes", " true"]) {
      const r = fetch(repoWith(null), first);
      assert.equal(r.status, 1, `${JSON.stringify(first)}: ${r.stdout}${r.stderr}`);
      assert.equal(r.has, false);
      assert.match(r.stderr, /There is no catalog branch/);
      assert.match(r.stderr, /CATALOG_FIRST_PUBLISH/);
    }
  });
  run("validate: no catalog branch yet is fine (nothing to compare with), with or without the variable", () => {
    for (const first of [undefined, "false", "true"]) {
      const r = fetch(repoWith(null), first, "validate");
      assert.equal(r.status, 0, `${JSON.stringify(first)}: ${r.stdout}${r.stderr}`);
      assert.equal(r.has, false);
      assert.match(r.stdout, /no record of published versions/);
    }
  });
  run("validate: a catalog branch that exists still needs a readable record with versions in it", () => {
    for (const how of ["missing", "not json", JSON.stringify({ schema: 2 }), emptyRecord]) {
      const r = fetch(repoWith(how), undefined, "validate");
      assert.equal(r.status, 1, `${how}: ${r.stdout}${r.stderr}`);
      assert.equal(r.has, false, "no half record is left behind");
    }
    const good = fetch(repoWith("good"), undefined, "validate");
    assert.equal(good.status, 0, good.stderr);
    assert.ok(good.has);
  });
  run("an unknown mode is refused", () => {
    const r = fetch(repoWith(null), "true", "sloppy");
    assert.equal(r.status, 2);
  });
  run("a catalog branch with its record: the record is handed on", () => {
    const r = fetch(repoWith("good"));
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.has);
    assert.ok(parseLedger(readFileSync(r.out, "utf8")));
    assert.doesNotMatch(r.stderr, /CATALOG_FIRST_PUBLISH/);
  });
  run("the variable does not change a record that is there, and says it is not needed any more", () => {
    const r = fetch(repoWith("good"), "true");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.has);
    assert.match(r.stderr, /remove the variable/);
  });
  run("a catalog branch without published.json, or with one that cannot be read, fails", () => {
    for (const how of ["missing", "not json", JSON.stringify({ schema: 2 }), JSON.stringify({ schema: 1, source: "x", versions: {} }), JSON.stringify({ schema: 1, source: "a".repeat(40), versions: { "a@b": "short" } })]) {
      // The variable does not make an unreadable record acceptable either.
      for (const first of [undefined, "true"]) {
        const r = fetch(repoWith(how), first);
        assert.equal(r.status, 1, `${how}: ${r.stdout}${r.stderr}`);
        assert.equal(r.has, false, "no half record is left behind");
        assert.match(r.stderr, /catalog branch exists/);
      }
    }
  });
  run("an empty record is a first publish: it fails unless that was asked for", () => {
    for (const first of [undefined, "false"]) {
      const r = fetch(repoWith(emptyRecord), first);
      assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
      assert.equal(r.has, false, "no empty record is left behind");
      assert.match(r.stderr, /lists no version/);
    }
    const asked = fetch(repoWith(emptyRecord), "true");
    assert.equal(asked.status, 0, asked.stderr);
    assert.ok(asked.has);
    assert.deepEqual(parseLedger(readFileSync(asked.out, "utf8")).versions, {});
  });
});

describe("the workflows", () => {
  const read = (f) => readFileSync(join(ROOT, ".github", "workflows", f), "utf8");
  const publish = read("publish.yml");
  const validate = read("validate.yml");
  const code = (text) => text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  const job = (text, name) => {
    const start = text.indexOf(`\n  ${name}:\n`);
    assert.ok(start >= 0, name);
    const rest = text.slice(start + 1);
    const next = rest.slice(1).search(/\n  [a-z-]+:\n/);
    return next < 0 ? rest : rest.slice(0, next + 1);
  };

  it("pin every action by a full commit hash", () => {
    for (const text of [publish, validate]) {
      for (const m of text.matchAll(/uses:\s*(\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, m[1]);
    }
  });
  it("never keep the token in a checkout and never use pull_request_target", () => {
    for (const text of [publish, validate]) {
      const checkouts = [...text.matchAll(/actions\/checkout@/g)].length;
      const off = [...text.matchAll(/persist-credentials: false/g)].length;
      assert.equal(off, checkouts);
      assert.doesNotMatch(code(text), /pull_request_target/);
      assert.match(code(text), /^permissions:\n  contents: read$/m);
    }
  });
  it("publish only from main, with the secrets of an environment, and write only where the key is", () => {
    const j = job(publish, "publish");
    assert.match(j, /if: github\.ref == 'refs\/heads\/main'/);
    assert.match(j, /environment: catalog-signing/);
    assert.match(j, /permissions:\n      contents: write/);
    assert.doesNotMatch(job(publish, "build"), /secrets\.|contents: write|environment:/);
    assert.equal([...code(publish).matchAll(/secrets\./g)].length, 3, "the two secrets, and the first of them once more for the check that it is there");
    assert.doesNotMatch(code(publish).split("\n  publish:\n")[0], /secrets\./, "no secret outside the publish job");
  });
  it("sign without Node and npm, with a checked minisign and a checked archive", () => {
    const j = code(job(publish, "publish"));
    assert.doesNotMatch(j, /\bnode\b|\bnpm\b|\bnpx\b|setup-node|node_modules/);
    assert.match(j, /sha256sum -c -/);
    assert.match(j, /MINISIGN_SHA256: [0-9a-f]{64}/);
    assert.match(j, /site_sha256/);
    assert.match(j, /sparse-checkout:/);
    assert.doesNotMatch(j, /apt-get/);
    const sign = readFileSync(join(ROOT, "tools", "sign.sh"), "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
    assert.doesNotMatch(sign, /\bnode\b|\bnpm\b/);
  });
  it("build without install scripts", () => {
    assert.match(code(job(publish, "build")), /npm ci --ignore-scripts/);
    assert.doesNotMatch(code(validate), /npm ci(?! --ignore-scripts)/);
    assert.match(code(publish), /npm ci --ignore-scripts/);
  });
  it("check a pull request with the tools of the base branch", () => {
    const c = code(validate);
    assert.match(c, /pull_request\.base\.sha/);
    assert.match(c, /TOOLS=base/);
    assert.match(c, /--root pr/);
    assert.doesNotMatch(c, /working-directory: pr\b/);
  });
  it("name the publish ledger and the ancestor check", () => {
    const c = code(publish);
    assert.match(c, /publish-check --head "\$GITHUB_SHA"/);
    assert.match(c, /fetch-depth: 0/);
    assert.match(c, /fetch-ledger\.sh/);
    assert.doesNotMatch(c, /\|\| rm -f/, "a missing record is not silently dropped");
  });
  it("only the publish workflow needs the first publish to be asked for: validation reads the record in validate mode", () => {
    assert.match(code(validate), /fetch-ledger\.sh" pr "\$RUNNER_TEMP\/published\.json" validate/);
    assert.doesNotMatch(code(publish), /fetch-ledger\.sh.* validate/);
  });
  it("ask for the first publish with a repository variable, in both workflows that read the record", () => {
    for (const text of [publish, validate]) {
      assert.match(code(text), /CATALOG_FIRST_PUBLISH: \$\{\{ vars\.CATALOG_FIRST_PUBLISH \}\}/);
      assert.doesNotMatch(code(text), /CATALOG_FIRST_PUBLISH: ["']?true/, "the workflow never sets it itself");
    }
  });
});
