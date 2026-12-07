// Validates the sources of the catalogue, builds the packages and the index, and checks that published versions do not change.
//
//   node tools/catalog.mjs validate
//   node tools/catalog.mjs entry <id> <version>     writes extensions/<id>/<version>/entry.json from the sources
//   node tools/catalog.mjs build --out site [--version N]   packages, index.json and a landing page (not signed: see tools/sign.sh)
//   node tools/catalog.mjs immutable <git-ref>      fails when a file of an already published version was changed
//
// An extension is a folder extensions/<id>/<version>/ with src/ (what goes into the package) and entry.json (what the
// contributor states about it). Packages are built here, deterministically; CI compares every field of entry.json with the
// package it builds, so a reviewer sees permissions and hash in the pull request and cannot be surprised by either.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Ajv from "ajv";
import { PERMISSIONS, checkId, checkLicense, checkText, mixesScripts, SEMVER, validateManifest } from "./rules.mjs";
import { buildZip, readZip } from "./zip.mjs";

export { PERMISSIONS };

export const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** The limits of the app's installer (crates/core/src/extensions.rs) and of its index reader (crates/core/src/catalog.rs). */
export const LIMITS = {
  package: 5 * 1024 * 1024,
  files: 200,
  manifest: 16 * 1024,
  script: 1024 * 1024,
  depth: 8,
  index: 512 * 1024,
  indexEntries: 300,
  versionsPerExtension: 3,
};
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;
/** Ids of the extensions that ship inside the app: the app refuses to install anything under them. */
const RESERVED_PREFIX = "app.";

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

export function loadConfig(root = ROOT) {
  const cfg = readJson(join(root, "catalog.config.json"));
  if (!/^https:\/\/[^/?#]+\/[^?#]*\/$/.test(cfg.baseUrl)) throw new Error("catalog.config.json: baseUrl must be an https folder address ending in /");
  return cfg;
}

/** Semantic-version precedence (build metadata is not allowed here). */
export function compareSemver(a, b) {
  const split = (v) => {
    const [core, pre] = v.split(/-(.*)/s);
    return { nums: core.split(".").map(Number), pre: pre ?? null };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return Math.sign(x.nums[i] - y.nums[i]);
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  const xs = x.pre.split(".");
  const ys = y.pre.split(".");
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    if (xs[i] === undefined) return -1;
    if (ys[i] === undefined) return 1;
    const xn = /^\d+$/.test(xs[i]);
    const yn = /^\d+$/.test(ys[i]);
    if (xn && yn) {
      if (Number(xs[i]) !== Number(ys[i])) return Math.sign(Number(xs[i]) - Number(ys[i]));
    } else if (xn !== yn) return xn ? -1 : 1;
    else if (xs[i] !== ys[i]) return xs[i] < ys[i] ? -1 : 1;
  }
  return 0;
}

/** The files of src/, with the checks of the installer: no links, no odd names, within the limits. */
export function readSources(srcDir, problems, label) {
  const files = [];
  const walk = (dir, depth) => {
    if (depth > LIMITS.depth) return problems.push(`${label}: folders are nested more than ${LIMITS.depth} deep`);
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const rel = relative(srcDir, path).split(sep).join("/");
      const st = lstatSync(path);
      if (st.isSymbolicLink()) problems.push(`${label}: ${rel} is a link`);
      else if (st.isDirectory()) walk(path, depth + 1);
      else if (st.isFile()) {
        if (!/^[A-Za-z0-9._ -]+(\/[A-Za-z0-9._ -]+)*$/.test(rel) || rel.split("/").some((p) => p === ".." || p === "." || p.endsWith(".") || p.endsWith(" "))) {
          problems.push(`${label}: the file name "${rel}" is not allowed`);
        } else if (/^\.(storage|install)\.json$/i.test(rel.split("/")[0])) {
          problems.push(`${label}: ${rel} is a name the app keeps for itself`);
        } else files.push({ name: rel, data: readFileSync(path) });
      } else problems.push(`${label}: ${rel} is not a regular file`);
    }
  };
  walk(srcDir, 0);
  if (files.length > LIMITS.files) problems.push(`${label}: more than ${LIMITS.files} files`);
  return files;
}

export function packageName(id, version) {
  return `${id}-${version}.nnext`;
}

/** The extension folders: [{ id, version, dir }]. Anything else under extensions/ is a problem. */
export function listExtensions(root, problems) {
  const base = join(root, "extensions");
  const out = [];
  if (!existsSync(base)) return out;
  for (const id of readdirSync(base).sort()) {
    const idDir = join(base, id);
    if (id === ".gitkeep") continue;
    if (!lstatSync(idDir).isDirectory()) {
      problems.push(`extensions/${id}: only folders named after an extension id belong here`);
      continue;
    }
    for (const version of readdirSync(idDir).sort()) {
      const dir = join(idDir, version);
      if (!lstatSync(dir).isDirectory()) problems.push(`extensions/${id}/${version}: only folders named after a version belong here`);
      else out.push({ id, version, dir });
    }
  }
  return out;
}

const validators = new Map();
/** The schemas come from the tools' own folder (`toolsRoot`), never from the data that is being checked. */
function schemaValidators(toolsRoot) {
  if (!validators.has(toolsRoot)) {
    const ajv = new Ajv({ allErrors: true, strict: true });
    validators.set(toolsRoot, {
      entry: ajv.compile(readJson(join(toolsRoot, "schema", "entry.schema.json"))),
      index: ajv.compile(readJson(join(toolsRoot, "schema", "index.schema.json"))),
    });
  }
  return validators.get(toolsRoot);
}
const errorsOf = (v) => (v.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");

/**
 * Checks one extension folder against everything the app and the index rely on. Returns the entry and the package, or null.
 */
export function checkExtension(root, { id, version, dir }, problems, toolsRoot = ROOT, warnings = []) {
  const label = `extensions/${id}/${version}`;
  const fail = (m) => problems.push(`${label}: ${m}`);
  const before = problems.length;
  const badId = checkId(id);
  if (badId) fail(`the folder name is not a valid extension id: ${badId}`);
  if (id.startsWith(RESERVED_PREFIX)) fail(`ids starting with "${RESERVED_PREFIX}" belong to the extensions that ship inside the app`);
  if (!SEMVER_RE.test(version)) fail("the folder name is not a valid version (x.y.z)");

  const extra = readdirSync(dir).filter((n) => n !== "src" && n !== "entry.json");
  if (extra.length) fail(`unexpected files: ${extra.join(", ")}`);
  if (!existsSync(join(dir, "src")) || !lstatSync(join(dir, "src")).isDirectory()) return fail("there is no src folder"), null;
  if (!existsSync(join(dir, "entry.json"))) return fail("there is no entry.json (run: node tools/catalog.mjs entry <id> <version>)"), null;

  let entry;
  try {
    entry = readJson(join(dir, "entry.json"));
  } catch (e) {
    return fail(`entry.json is not valid JSON: ${e.message}`), null;
  }
  const { entry: validEntry } = schemaValidators(toolsRoot);
  if (!validEntry(entry)) return fail(`entry.json does not match schema/entry.schema.json: ${errorsOf(validEntry)}`), null;
  const badLicense = checkLicense(entry.license);
  if (badLicense) fail(`entry.json: ${badLicense}`);
  if (entry.id !== id) fail(`entry.json says id ${entry.id}, the folder is ${id}`);
  if (entry.version !== version) fail(`entry.json says version ${entry.version}, the folder is ${version}`);

  const files = readSources(join(dir, "src"), problems, label);
  const manifestFile = files.find((f) => f.name === "manifest.json");
  if (!manifestFile) return fail("src/manifest.json is missing"), null;
  if (manifestFile.data.length > LIMITS.manifest) fail("manifest.json is larger than 16 KB");
  let manifest;
  try {
    manifest = JSON.parse(manifestFile.data.toString("utf8"));
  } catch (e) {
    return fail(`manifest.json is not valid JSON: ${e.message}`), null;
  }
  // The editor's own rules for a manifest and the texts in it (tools/rules.mjs), so that nothing is merged that the editor would refuse.
  for (const p of validateManifest(manifest)) fail(`manifest.json: ${p}`);
  for (const [what, text] of [["name", manifest.name], ["author", manifest.author]]) {
    if (typeof text === "string" && mixesScripts(text)) warnings.push(`${label}: a word of the ${what} mixes the Latin, Cyrillic or Greek alphabet (can imitate another name): look at it in the review`);
  }
  for (const k of ["id", "name", "version", "description", "author"]) {
    if ((manifest[k] ?? "") !== (entry[k] ?? "")) fail(`${k}: entry.json says ${JSON.stringify(entry[k])}, manifest.json says ${JSON.stringify(manifest[k])}`);
  }
  if ((manifest.minAppVersion ?? null) !== (entry.minAppVersion ?? null)) {
    fail(`minAppVersion: entry.json says ${JSON.stringify(entry.minAppVersion ?? null)}, manifest.json says ${JSON.stringify(manifest.minAppVersion ?? null)}`);
  }
  const mp = [...(manifest.permissions ?? [])].sort().join(",");
  const ep = [...entry.permissions].sort().join(",");
  if (mp !== ep) fail(`permissions: entry.json says [${ep}], manifest.json asks for [${mp}]`);
  const main = manifest.main ?? "main.js";
  const mainFile = files.find((f) => f.name === main);
  if (!mainFile) fail(`the main file "${main}" is not in src`);
  else if (mainFile.data.length > LIMITS.script) fail(`${main} is larger than 1 MB`);

  const bytes = buildZip(files);
  if (bytes.length > LIMITS.package) fail(`the package is ${bytes.length} bytes, the limit is 5 MB`);
  // What was built must read back the same, and must be what the installer will find.
  try {
    const back = readZip(bytes);
    if (back.length !== files.length) fail("the package does not read back");
  } catch (e) {
    fail(`the package does not read back: ${e.message}`);
  }
  if (bytes.length !== entry.size) fail(`size: entry.json says ${entry.size}, the package is ${bytes.length} (run: node tools/catalog.mjs entry ${id} ${version})`);
  if (sha256(bytes) !== entry.sha256) fail(`sha256: entry.json says ${entry.sha256}, the package is ${sha256(bytes)} (run: node tools/catalog.mjs entry ${id} ${version})`);
  return problems.length === before ? { entry, bytes } : null;
}

/**
 * The rules of the editor for one entry of the index (`check_entry` in crates/core/src/catalog.rs): an entry that breaks one is left
 * out by the editor, so the build refuses to make an index that has one.
 */
export function indexEntryProblems(e, baseUrl) {
  const problems = [];
  const add = (p) => p && problems.push(`${e.id}: ${p}`);
  add(checkId(e.id));
  add(checkText("name", e.name, 1, 60));
  add(checkText("description", e.description ?? "", 0, 280, true));
  add(checkText("author", e.author ?? "", 0, 80));
  if (!SEMVER.test(e.version)) add("version is not a semantic version");
  if (e.minAppVersion !== undefined && !SEMVER.test(e.minAppVersion)) add("minAppVersion is not a semantic version");
  if (!Array.isArray(e.permissions) || e.permissions.length > 12 || new Set(e.permissions).size !== e.permissions.length || e.permissions.some((p) => typeof p !== "string" || p === "" || p.length > 40)) add("permissions are not valid");
  if (typeof e.url !== "string" || e.url.length > 512 || !e.url.startsWith(baseUrl) || e.url.length === baseUrl.length || !e.url.endsWith(".nnext") || /[?#@\\]|\/\.\.?(\/|$)|%2e/i.test(e.url.slice(baseUrl.length))) add("the package address is not a plain .nnext file under the catalogue's folder");
  else if (new URL(e.url).href !== e.url) add("the package address is not in its plain form");
  add(checkLicense(e.license));
  if (!/^[0-9a-f]{64}$/.test(e.sha256 ?? "")) add("sha256 is not 64 lowercase hex digits");
  if (!Number.isInteger(e.size) || e.size < 1 || e.size > LIMITS.package) add("size is not between 1 byte and 5 MB");
  return problems;
}

/**
 * Everything under extensions/, checked. `problems` is empty when all is well. `ledger` (see below) is the record of what was
 * published before. Tools and schemas are read from `toolsRoot`, the data from `root`.
 */
export function validateAll(root = ROOT, { toolsRoot = ROOT, ledger = null } = {}) {
  const problems = [];
  const warnings = [];
  const found = [];
  const list = listExtensions(root, problems);
  for (const ext of list) {
    const r = checkExtension(root, ext, problems, toolsRoot, warnings);
    if (r) found.push({ ...ext, ...r });
  }
  problems.push(...ledgerProblems(ledger, found));
  const ids = new Set(found.map((f) => f.id));
  if (found.length === 0 && problems.length === 0) problems.push("the catalogue lists no extension");
  return { problems, warnings, found, ids };
}

// ---- the record of what was published ----------------------------------------------------------------------------------
//
// `published.json` on the `catalog` branch (written by the publish workflow, never by hand) lists every id@version that was ever
// published with the SHA-256 of its package, and the commit of this repository it was built from. It only grows. A version that
// was withdrawn (its folder deleted) stays in it, so that the same id and version can never come back with other bytes, and a
// publish from a commit that is not a descendant of the commit of the last publish is refused (re-running an old workflow run
// would otherwise sign an old state with a new index version).

export function parseLedger(text) {
  if (text === null || text === undefined || text === "") return null;
  const v = JSON.parse(text);
  const ok = v && v.schema === 1 && typeof v.source === "string" && /^[0-9a-f]{40}$/.test(v.source) && v.versions && typeof v.versions === "object" &&
    Object.entries(v.versions).every(([k, h]) => /^[^@]+@[^@]+$/.test(k) && /^[0-9a-f]{64}$/.test(h));
  if (!ok) throw new Error("published.json is not a record this tool wrote");
  return v;
}

/** Problems: a version that is in the record with another hash than the package that is in the sources now. */
export function ledgerProblems(ledger, found) {
  if (!ledger) return [];
  const problems = [];
  for (const f of found) {
    const was = ledger.versions[`${f.id}@${f.version}`];
    if (was !== undefined && was !== f.entry.sha256) {
      problems.push(`extensions/${f.id}/${f.version}: this version was published with another package (sha256 ${was}); a published id and version never comes back with other bytes, even after it was withdrawn: publish a new version`);
    }
  }
  return problems;
}

/** The record after this publish: everything that was in it, and every version that is now in the sources. */
export function nextLedger(ledger, found, source) {
  const versions = { ...(ledger?.versions ?? {}) };
  for (const f of found) versions[`${f.id}@${f.version}`] = f.entry.sha256;
  const sorted = Object.fromEntries(Object.entries(versions).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { schema: 1, source, versions: sorted };
}

/** Refuses a publish whose commit does not come after the commit of the last publish. `isAncestor(a, b)` tells if a is an ancestor of (or is) b. */
export function ancestryProblems(ledger, head, isAncestor) {
  if (!ledger) return [];
  if (!isAncestor(ledger.source, head)) {
    return [`the commit ${head} does not come after ${ledger.source}, the commit of the last publish: an old state cannot be published again (re-run of an old workflow run, or a branch that is not main)`];
  }
  return [];
}

function gitIsAncestor(cwd) {
  return (a, b) => {
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", a, b], { cwd, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
}

/** The index of `found` (the output of validateAll): the newest versions of each extension, with their addresses. */
export function buildIndex(found, { baseUrl, indexVersion, generated }, toolsRoot = ROOT) {
  const byId = new Map();
  for (const f of found) byId.set(f.id, [...(byId.get(f.id) ?? []), f]);
  const extensions = [];
  for (const id of [...byId.keys()].sort()) {
    const versions = byId.get(id).sort((a, b) => compareSemver(b.version, a.version)).slice(0, LIMITS.versionsPerExtension);
    for (const f of versions) {
      const { $schema: _s, ...e } = f.entry;
      extensions.push({ ...e, url: `${baseUrl}extensions/${f.id}/${f.version}/${packageName(f.id, f.version)}` });
    }
  }
  const index = { schema: 1, indexVersion, generated, extensions };
  const bad = extensions.flatMap((e) => indexEntryProblems(e, baseUrl));
  if (bad.length) throw new Error(`the index would hold entries that the editor leaves out:\n- ${bad.join("\n- ")}`);
  const { index: validIndex } = schemaValidators(toolsRoot);
  if (!validIndex(index)) throw new Error(`the index does not match schema/index.schema.json: ${errorsOf(validIndex)}`);
  const text = JSON.stringify(index, null, 2) + "\n";
  if (Buffer.byteLength(text) > LIMITS.index) throw new Error("the index is larger than the app accepts (512 KB)");
  if (extensions.length > LIMITS.indexEntries) throw new Error(`the index has more than ${LIMITS.indexEntries} entries`);
  return { index, text };
}

const LANDING = `<!doctype html>
<meta charset="utf-8">
<title>Nimble Newt extension catalogue</title>
<p>This is data for the Nimble Newt editor, not a web page: a signed list of extensions (<code>index.json</code>, <code>index.json.minisig</code>) and their packages.
See <a href="https://github.com/Ferdinand99/Nimble-Newt-Extensions">the repository</a>.</p>
`;

/**
 * Writes the files that are published: the index, the packages of the indexed versions, the record of what was published, a note.
 * Returns the index.
 */
export function writeSite(root, out, { indexVersion, generated, ledger = null, source = null, toolsRoot = ROOT }) {
  const { problems, found } = validateAll(root, { toolsRoot, ledger });
  if (problems.length) throw new Error(`the catalogue is not valid:\n- ${problems.join("\n- ")}`);
  const cfg = loadConfig(toolsRoot);
  const { index, text } = buildIndex(found, { baseUrl: cfg.baseUrl, indexVersion, generated }, toolsRoot);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "index.json"), text);
  writeFileSync(join(out, "README.txt"), "Generated by tools/catalog.mjs. Do not edit: this branch is replaced on every publish.\n");
  if (source) writeFileSync(join(out, "published.json"), JSON.stringify(nextLedger(ledger, found, source), null, 2) + "\n");
  const wanted = new Set(index.extensions.map((e) => `${e.id}@${e.version}`));
  for (const f of found) {
    if (!wanted.has(`${f.id}@${f.version}`)) continue;
    const dir = join(out, "extensions", f.id, f.version);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, packageName(f.id, f.version)), f.bytes);
  }
  return index;
}

/** Writes entry.json for a folder from its sources. */
export function writeEntry(root, id, version, { license } = {}) {
  const dir = join(root, "extensions", id, version);
  const problems = [];
  const files = readSources(join(dir, "src"), problems, `${id}/${version}`);
  const mf = files.find((f) => f.name === "manifest.json");
  if (!mf) throw new Error("src/manifest.json is missing");
  const m = JSON.parse(mf.data.toString("utf8"));
  // The licence is the contributor's statement and is not in the manifest: it is given with --license, or kept from the entry.json that is there.
  let kept;
  try {
    kept = JSON.parse(readFileSync(join(dir, "entry.json"), "utf8")).license;
  } catch {
    kept = undefined;
  }
  const chosen = license ?? kept;
  const bad = checkLicense(chosen);
  if (bad) throw new Error(`${bad} (give the licence of the extension with --license <SPDX expression>)`);
  const bytes = buildZip(files);
  const entry = {
    $schema: "../../../schema/entry.schema.json",
    id: m.id,
    name: m.name,
    description: m.description ?? "",
    author: m.author ?? "",
    version: m.version,
    license: chosen,
    ...(m.minAppVersion ? { minAppVersion: m.minAppVersion } : {}),
    permissions: [...(m.permissions ?? [])].sort(),
    sha256: sha256(bytes),
    size: bytes.length,
  };
  writeFileSync(join(dir, "entry.json"), JSON.stringify(entry, null, 2) + "\n");
  if (problems.length) throw new Error(problems.join("\n"));
  return entry;
}

/**
 * A version that was published must not change: its files may not be modified or renamed (removing a version is a decision of
 * the curator and is allowed). `changes` is the output of `git diff --name-status`.
 */
export function immutableProblems(changes) {
  const problems = [];
  for (const line of changes.split("\n").filter(Boolean)) {
    const [status, ...paths] = line.split("\t");
    if (!/^extensions\/[^/]+\/[^/]+\//.test(paths[0])) continue;
    if (/^[MRTC]/.test(status)) problems.push(`${paths.join(" -> ")}: a published version must not be changed (publish a new version instead)`);
  }
  return problems;
}

function cli(argv) {
  const [cmd, ...rest] = argv;
  const flag = (name) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  // --root: the folder with the extensions to check (default: this repository). The tools, schemas and configuration are always
  // the ones next to this file, so a pull request can be checked with the tools of the branch it wants to join.
  const root = resolve(flag("--root") ?? ROOT);
  const ledgerText = () => {
    const f = flag("--ledger");
    return f && existsSync(f) ? readFileSync(f, "utf8") : null;
  };
  switch (cmd) {
    case "validate": {
      const { problems, warnings, found } = validateAll(root, { ledger: parseLedger(ledgerText()) });
      for (const w of warnings) console.log(`::warning::${w}`);
      if (problems.length) {
        console.error(`The catalogue is not valid:\n- ${problems.join("\n- ")}`);
        process.exit(1);
      }
      for (const f of found) console.log(`ok  ${f.id} ${f.version}  ${f.entry.size} bytes  sha256 ${f.entry.sha256.slice(0, 12)}…  permissions: ${f.entry.permissions.join(", ") || "none"}`);
      return;
    }
    case "entry": {
      const [id, version] = rest;
      if (!id || !version) throw new Error("usage: entry <id> <version> [--license <SPDX expression>]");
      const e = writeEntry(root, id, version, { license: flag("--license") });
      console.log(`wrote extensions/${id}/${version}/entry.json (${e.size} bytes, sha256 ${e.sha256})`);
      return;
    }
    case "build": {
      const out = flag("--out") ?? "site";
      const indexVersion = Number(flag("--version") ?? Math.floor(Date.now() / 1000));
      if (!Number.isSafeInteger(indexVersion) || indexVersion < 1) throw new Error("--version must be a positive integer");
      const generated = new Date(indexVersion * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
      const index = writeSite(root, resolve(out), { indexVersion, generated, ledger: parseLedger(ledgerText()), source: flag("--source") ?? null });
      console.log(`built ${index.extensions.length} entries, index version ${indexVersion} (${generated}) in ${out}`);
      return;
    }
    case "publish-check": {
      // The commit that is about to be published must come after the commit of the last publish (published.json).
      const head = flag("--head");
      if (!head) throw new Error("usage: publish-check --head <commit> [--ledger <published.json>] [--repo <dir>]");
      const problems = ancestryProblems(parseLedger(ledgerText()), head, gitIsAncestor(flag("--repo") ?? ROOT));
      if (problems.length) {
        console.error(problems.join("\n"));
        process.exit(1);
      }
      console.log("this commit comes after the last published one");
      return;
    }
    case "immutable": {
      const ref = rest[0];
      if (!ref || ref.startsWith("--")) throw new Error("usage: immutable <git-ref> [--repo <dir>]");
      const changes = execFileSync("git", ["diff", "--name-status", "--no-renames", `${ref}...HEAD`, "--", "extensions"], { cwd: flag("--repo") ?? ROOT, encoding: "utf8" });
      // --no-renames shows a rename as a delete and an add: what a published version must not suffer is a changed file; a file that
      // is gone from an old version and appears elsewhere is only a new version. (A withdrawn version coming back with other bytes
      // is caught by the record, see ledgerProblems.)
      const problems = immutableProblems(changes);
      if (problems.length) {
        console.error(`Published versions changed:\n- ${problems.join("\n- ")}`);
        process.exit(1);
      }
      console.log("no published version was changed");
      return;
    }
    default:
      console.error("usage: node tools/catalog.mjs validate | entry <id> <version> [--license <SPDX>] | build --out <dir> [--version N] | publish-check --head <commit> | immutable <git-ref>   (also --root <dir>, --ledger <published.json>)");
      process.exit(2);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) cli(process.argv.slice(2));
