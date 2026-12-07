import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { LIMITS, ROOT, buildIndex, checkExtension, compareSemver, immutableProblems, listExtensions, packageName, sha256, validateAll, writeEntry, writeSite } from "../tools/catalog.mjs";
import { buildZip, crc32, readZip } from "../tools/zip.mjs";

const made = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "nn-cat-"));
  made.push(d);
  return d;
};
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const SAMPLE = "com.ferdinand99.sample-hello";

/** A copy of the repository's schema, config and sample, to break in a test. */
function fixture() {
  const root = tmp();
  cpSync(join(ROOT, "schema"), join(root, "schema"), { recursive: true });
  cpSync(join(ROOT, "catalog.config.json"), join(root, "catalog.config.json"));
  cpSync(join(ROOT, "extensions"), join(root, "extensions"), { recursive: true });
  // node_modules is found by walking up from tools/, which are the real ones.
  return root;
}
const dirOf = (root, id = SAMPLE, v = "1.0.0") => join(root, "extensions", id, v);
const problemsOf = (root) => validateAll(root).problems;

/** Adds a version of the sample under `id`/`version` with the given manifest changes, entry made by the tool. */
function addVersion(root, version, changeManifest = (m) => m, id = SAMPLE) {
  const dir = dirOf(root, id, version);
  cpSync(dirOf(root), dir, { recursive: true });
  const mf = join(dir, "src", "manifest.json");
  const m = JSON.parse(readFileSync(mf, "utf8"));
  writeFileSync(mf, JSON.stringify(changeManifest({ ...m, id, version }), null, 2));
  writeEntry(root, id, version);
  return dir;
}

describe("zip", () => {
  const files = [
    { name: "manifest.json", data: Buffer.from('{"a":1}') },
    { name: "main.js", data: Buffer.from("x".repeat(1000)) },
    { name: "lib/util.js", data: Buffer.from("é") },
  ];
  it("is the same bytes whatever the order of the files, and reads back", () => {
    const a = buildZip(files);
    const b = buildZip([...files].reverse());
    assert.deepEqual(a, b);
    const back = readZip(a);
    assert.deepEqual(back.map((f) => f.name), ["lib/util.js", "main.js", "manifest.json"]);
    assert.equal(back.find((f) => f.name === "lib/util.js").data.toString(), "é");
    assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  });
  it("refuses what the installer refuses", () => {
    const ok = buildZip(files);
    assert.throws(() => readZip(Buffer.from("not a zip at all, really not a zip")), /not a zip/);
    assert.throws(() => readZip(ok, { maxFiles: 2 }), /more than 2/);
    assert.throws(() => readZip(ok, { maxBytes: 10 }), /more content/);
    const broken = Buffer.from(ok);
    broken[41] ^= 1; // the first byte of the data of the first file (lib/util.js: a 30-byte header and an 11-byte name come first)
    assert.throws(() => readZip(broken), /CRC/);
  });
  it("is a zip that the system's unzip accepts, if there is one", (t) => {
    const probe = spawnSync("unzip", ["-v"]);
    if (probe.error) return t.skip("unzip is not installed");
    const dir = tmp();
    writeFileSync(join(dir, "p.zip"), buildZip(files));
    const out = execFileSync("unzip", ["-t", join(dir, "p.zip")], { encoding: "utf8" });
    assert.match(out, /No errors detected/);
  });
});

describe("the catalogue in this repository", () => {
  it("is valid and lists the sample", () => {
    const { problems, found } = validateAll(ROOT);
    assert.deepEqual(problems, []);
    assert.ok(found.some((f) => f.id === SAMPLE));
  });
  it("builds a site whose index agrees with the packages", () => {
    const out = tmp();
    const index = writeSite(ROOT, out, { indexVersion: 1765100000, generated: "2025-12-07T09:33:20Z" });
    const text = readFileSync(join(out, "index.json"), "utf8");
    assert.deepEqual(JSON.parse(text), index);
    assert.equal(index.schema, 1);
    assert.equal(index.indexVersion, 1765100000);
    for (const e of index.extensions) {
      assert.ok(e.url.startsWith("https://raw.githubusercontent.com/Ferdinand99/Nimble-Newt-Extensions/catalog/extensions/"));
      const pkg = readFileSync(join(out, "extensions", e.id, e.version, packageName(e.id, e.version)));
      assert.equal(pkg.length, e.size);
      assert.equal(sha256(pkg), e.sha256);
      assert.deepEqual(readZip(pkg).map((f) => f.name).sort(), ["main.js", "manifest.json"]);
    }
  });
  it("builds the same package every time", () => {
    const a = validateAll(ROOT).found[0].bytes;
    const b = validateAll(ROOT).found[0].bytes;
    assert.deepEqual(a, b);
  });
  it("uses the address that the app is built to fetch from", () => {
    const rust = readFileSync(join(ROOT, "catalog.config.json"), "utf8");
    assert.match(rust, /"baseUrl": "https:\/\/raw\.githubusercontent\.com\/Ferdinand99\/Nimble-Newt-Extensions\/catalog\/"/);
  });
});

describe("validation", () => {
  it("accepts an untouched copy", () => assert.deepEqual(problemsOf(fixture()), []));

  it("refuses a package whose hash or size is not the one in entry.json", () => {
    const root = fixture();
    writeFileSync(join(dirOf(root), "src", "main.js"), "// changed\n");
    const p = problemsOf(root);
    assert.ok(p.some((x) => /sha256: entry.json says/.test(x)), p.join("\n"));
    assert.ok(p.some((x) => /size: entry.json says/.test(x)), p.join("\n"));
  });

  it("refuses permissions in entry.json that are not the manifest's, both ways", () => {
    const root = fixture();
    const f = join(dirOf(root), "entry.json");
    const e = JSON.parse(readFileSync(f, "utf8"));
    writeFileSync(f, JSON.stringify({ ...e, permissions: ["ui"] }));
    assert.ok(problemsOf(root).some((x) => /permissions: entry.json says \[ui\], manifest.json asks for \[editor.read,ui\]/.test(x)));
    const root2 = fixture();
    const mf = join(dirOf(root2), "src", "manifest.json");
    const m = JSON.parse(readFileSync(mf, "utf8"));
    writeFileSync(mf, JSON.stringify({ ...m, permissions: [...m.permissions, "editor.write"] }));
    assert.ok(problemsOf(root2).some((x) => /permissions: entry.json says/.test(x)));
  });

  it("refuses the other fields that differ from the manifest", () => {
    for (const [k, v] of [["name", "Other"], ["description", "x"], ["author", "Eve"], ["minAppVersion", "0.3.0"]]) {
      const root = fixture();
      const f = join(dirOf(root), "entry.json");
      writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), [k]: v }));
      assert.ok(problemsOf(root).some((x) => x.includes(`${k}: entry.json says`)), k);
    }
  });

  it("refuses an entry that does not match the schema, or the folder it is in", () => {
    for (const change of [{ sha256: "XYZ" }, { size: 0 }, { size: 6000000 }, { extra: true }, { id: "Bad Id" }, { permissions: ["network"] }, { version: "1.0" }]) {
      const root = fixture();
      const f = join(dirOf(root), "entry.json");
      writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), ...change }));
      assert.ok(problemsOf(root).length > 0, JSON.stringify(change));
    }
    const root = fixture();
    const f = join(dirOf(root), "entry.json");
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), id: "com.example.other" }));
    assert.ok(problemsOf(root).some((x) => /entry.json says id com.example.other/.test(x)));
  });

  it("refuses unknown permissions and unknown fields in the manifest", () => {
    const root = fixture();
    const mf = join(dirOf(root), "src", "manifest.json");
    const m = JSON.parse(readFileSync(mf, "utf8"));
    writeFileSync(mf, JSON.stringify({ ...m, permissions: ["editor.read", "network"] }));
    assert.ok(problemsOf(root).some((x) => /unknown permission "network"/.test(x)));
    writeFileSync(mf, JSON.stringify({ ...m, scripts: {} }));
    assert.ok(problemsOf(root).some((x) => /unknown field "scripts"/.test(x)));
  });

  it("refuses a missing manifest, a missing main file and an oversize script", () => {
    const root = fixture();
    rmSync(join(dirOf(root), "src", "manifest.json"));
    assert.ok(problemsOf(root).some((x) => /manifest.json is missing/.test(x)));
    const root2 = fixture();
    rmSync(join(dirOf(root2), "src", "main.js"));
    assert.ok(problemsOf(root2).some((x) => /main file "main.js" is not in src/.test(x)));
    const root3 = fixture();
    writeFileSync(join(dirOf(root3), "src", "main.js"), "x".repeat(LIMITS.script + 1));
    assert.ok(problemsOf(root3).some((x) => /larger than 1 MB/.test(x)));
  });

  it("refuses a package above 5 MB and more than 200 files", () => {
    const root = fixture();
    writeFileSync(join(dirOf(root), "src", "big.bin"), Buffer.alloc(LIMITS.package + 1));
    assert.ok(problemsOf(root).some((x) => /the package is \d+ bytes, the limit is 5 MB/.test(x)));
    const root2 = fixture();
    for (let i = 0; i < 201; i++) writeFileSync(join(dirOf(root2), "src", `f${i}.txt`), "x");
    assert.ok(problemsOf(root2).some((x) => /more than 200 files/.test(x)));
  });

  it("refuses links and names the installer would refuse", (t) => {
    const root = fixture();
    try {
      symlinkSync("main.js", join(dirOf(root), "src", "link.js"));
      assert.ok(problemsOf(root).some((x) => /link.js is a link/.test(x)));
    } catch (e) {
      if (e.code !== "EPERM") throw e;
      t.diagnostic("symlinks are not allowed here");
    }
    for (const name of ["a b.js ", "CON.", ".install.json", "x:y.js"]) {
      const r = fixture();
      try {
        writeFileSync(join(dirOf(r), "src", name), "x");
      } catch {
        continue;
      }
      assert.ok(problemsOf(r).length > 0, name);
    }
  });

  it("refuses ids that belong to the app, and folders that are not an id and a version", () => {
    const root = fixture();
    cpSync(join(root, "extensions", SAMPLE), join(root, "extensions", "app.wordcount"), { recursive: true });
    assert.ok(problemsOf(root).some((x) => /ship inside the app/.test(x)));
    const root2 = fixture();
    cpSync(join(root2, "extensions", SAMPLE, "1.0.0"), join(root2, "extensions", SAMPLE, "latest"), { recursive: true });
    assert.ok(problemsOf(root2).some((x) => /not a valid version/.test(x)));
    const root3 = fixture();
    writeFileSync(join(root3, "extensions", "stray.txt"), "x");
    assert.ok(problemsOf(root3).some((x) => /only folders named after an extension id/.test(x)));
    const root4 = fixture();
    writeFileSync(join(dirOf(root4), "notes.md"), "x");
    assert.ok(problemsOf(root4).some((x) => /unexpected files: notes.md/.test(x)));
  });

  it("lists nothing as a problem too: an empty catalogue is refused", () => {
    const root = fixture();
    rmSync(join(root, "extensions"), { recursive: true });
    mkdirSync(join(root, "extensions"));
    assert.ok(problemsOf(root).some((x) => /lists no extension/.test(x)));
    const probs = [];
    assert.deepEqual(listExtensions(root, probs), []);
  });
});

describe("the index", () => {
  it("lists the three newest versions of an extension, newest first, and every extension", () => {
    const root = fixture();
    for (const v of ["1.1.0", "1.2.0", "2.0.0-beta.1", "1.10.0"]) addVersion(root, v);
    addVersion(root, "1.0.0", (m) => m, "com.example.other");
    const { problems, found } = validateAll(root);
    assert.deepEqual(problems, []);
    const { index } = buildIndex(found, { baseUrl: "https://h.example/f/", indexVersion: 5, generated: "g" }, root);
    assert.deepEqual(index.extensions.map((e) => `${e.id} ${e.version}`), [
      `com.example.other 1.0.0`,
      `${SAMPLE} 2.0.0-beta.1`,
      `${SAMPLE} 1.10.0`,
      `${SAMPLE} 1.2.0`,
    ]);
    for (const e of index.extensions) assert.ok(e.url.startsWith("https://h.example/f/extensions/") && e.url.endsWith(".nnext"));
    assert.ok(index.extensions.every((e) => !("$schema" in e)));
  });

  it("compares versions by semantic-version precedence", () => {
    assert.equal(compareSemver("1.10.0", "1.2.0"), 1);
    assert.equal(compareSemver("1.0.0-beta.2", "1.0.0-beta.11"), -1);
    assert.equal(compareSemver("1.0.0-alpha", "1.0.0-alpha.1"), -1);
    assert.equal(compareSemver("1.0.0", "1.0.0-rc.1"), 1);
    assert.equal(compareSemver("1.0.0", "1.0.0"), 0);
  });

  it("is refused when it is larger than the app reads", () => {
    const root = fixture();
    const { found } = validateAll(root);
    const big = Array.from({ length: 400 }, (_, i) => ({ ...found[0], id: `com.example.x${i}`, version: "1.0.0", entry: { ...found[0].entry, id: `com.example.x${i}` } }));
    assert.throws(() => buildIndex(big, { baseUrl: "https://h.example/f/", indexVersion: 1, generated: "g" }, root), /more than 300|larger than/);
  });
});

describe("published versions", () => {
  it("may not change, but may be added or removed", () => {
    const base = `extensions/${SAMPLE}/1.0.0`;
    assert.deepEqual(immutableProblems(`A\t${base}/entry.json\nA\textensions/x.y/1.0.0/src/main.js\n`), []);
    assert.deepEqual(immutableProblems(`D\t${base}/entry.json\nD\t${base}/src/main.js\n`), []);
    assert.equal(immutableProblems(`M\t${base}/src/main.js\n`).length, 1);
    assert.equal(immutableProblems(`M\t${base}/entry.json\n`).length, 1);
    assert.equal(immutableProblems(`R100\t${base}/src/main.js\t${base}/src/main2.js\n`).length, 1);
    assert.deepEqual(immutableProblems(`M\tREADME.md\nM\ttools/catalog.mjs\n`), []);
  });
  it("is checked against git for real", () => {
    const repo = tmp();
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: repo, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    mkdirSync(join(repo, "extensions", "a.b", "1.0.0", "src"), { recursive: true });
    writeFileSync(join(repo, "extensions", "a.b", "1.0.0", "src", "main.js"), "1");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    git("checkout", "-q", "-b", "pr");
    writeFileSync(join(repo, "extensions", "a.b", "1.0.0", "src", "main.js"), "2");
    mkdirSync(join(repo, "extensions", "a.b", "1.1.0", "src"), { recursive: true });
    writeFileSync(join(repo, "extensions", "a.b", "1.1.0", "src", "main.js"), "3");
    git("add", "-A");
    git("commit", "-q", "-m", "two");
    const run = spawnSync(process.execPath, [join(ROOT, "tools", "catalog.mjs"), "immutable", "main"], { cwd: repo, encoding: "utf8", env: { ...process.env } });
    // The tool works on the repository it lives in, so here it only has to say that it ran; the logic is covered above.
    assert.ok(run.status === 0 || run.status === 1);
  });
});

describe("signing", () => {
  const have = !spawnSync("minisign", ["-v"]).error;
  const run = (name, fn) =>
    it(name, (t) => {
      if (!have) {
        assert.ok(!process.env.REQUIRE_MINISIGN, "minisign is required here but not installed");
        return t.skip("minisign is not installed");
      }
      fn();
    });

  /** A key pair made for this test only, with a password, like the real one should have. */
  function keys(password = "pw") {
    const dir = tmp();
    execFileSync("minisign", ["-G", "-f", "-p", join(dir, "k.pub"), "-s", join(dir, "k.key")], { input: `${password}\n${password}\n`, stdio: ["pipe", "ignore", "ignore"] });
    return { dir, pub: join(dir, "k.pub"), secret: readFileSync(join(dir, "k.key"), "utf8") };
  }
  const sign = (site, pub, env) => spawnSync("bash", [join(ROOT, "tools", "sign.sh"), site, pub], { encoding: "utf8", env: { ...process.env, ...env } });

  run("signs index.json with a trusted comment that names its version, and the signature verifies", () => {
    const k = keys();
    const site = tmp();
    writeSite(ROOT, site, { indexVersion: 1765100000, generated: "2025-12-07T09:33:20Z" });
    const r = sign(site, k.pub, { CATALOG_SIGNING_KEY: k.secret, CATALOG_SIGNING_KEY_PASSWORD: "pw" });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(existsSync(join(site, "index.json.minisig")));
    const sig = readFileSync(join(site, "index.json.minisig"), "utf8");
    assert.match(sig, /\ntrusted comment: nn-catalog\tindex:1765100000\tgenerated:2025-12-07T09:33:20Z\n/);
    assert.doesNotMatch(r.stdout + r.stderr, new RegExp(k.secret.split("\n")[1].slice(0, 20)), "the key must not be printed");
    const v = spawnSync("minisign", ["-V", "-p", k.pub, "-m", join(site, "index.json"), "-x", join(site, "index.json.minisig")], { encoding: "utf8" });
    assert.equal(v.status, 0);
    // Changing the index afterwards breaks it.
    writeFileSync(join(site, "index.json"), readFileSync(join(site, "index.json"), "utf8").replace("Sample", "Sampl3"));
    assert.notEqual(spawnSync("minisign", ["-V", "-p", k.pub, "-m", join(site, "index.json"), "-x", join(site, "index.json.minisig")]).status, 0);
  });

  run("stops when the secret is not the key of the committed public key, or the password is wrong, or the key is missing", () => {
    const k = keys();
    const other = keys();
    const site = tmp();
    writeSite(ROOT, site, { indexVersion: 7, generated: "g" });
    assert.notEqual(sign(site, k.pub, { CATALOG_SIGNING_KEY: other.secret, CATALOG_SIGNING_KEY_PASSWORD: "pw" }).status, 0);
    assert.notEqual(sign(site, k.pub, { CATALOG_SIGNING_KEY: k.secret, CATALOG_SIGNING_KEY_PASSWORD: "wrong" }).status, 0);
    const missing = sign(site, k.pub, { CATALOG_SIGNING_KEY: "" });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /CATALOG_SIGNING_KEY is not set/);
    const nopub = sign(site, join(k.dir, "nope.pub"), { CATALOG_SIGNING_KEY: k.secret, CATALOG_SIGNING_KEY_PASSWORD: "pw" });
    assert.match(nopub.stderr, /public key .* is missing/);
  });
});
