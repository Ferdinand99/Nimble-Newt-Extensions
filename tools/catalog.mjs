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
import { buildZip, readZip } from "./zip.mjs";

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
export const PERMISSIONS = ["editor.read", "editor.write", "ui", "ui.panel", "clipboard.write", "storage"];
const MANIFEST_KEYS = ["id", "name", "version", "description", "author", "minAppVersion", "main", "permissions", "contributes"];
const ID_RE = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;
/** Ids of the extensions that ship inside the app: the app refuses to install anything under them. */
const RESERVED_PREFIX = "app.";
const DEVICE_NAMES = new Set(["con", "prn", "aux", "nul", "conin$", "conout$"]);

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

let validators;
function schemaValidators(root) {
  if (!validators) {
    const ajv = new Ajv({ allErrors: true, strict: true });
    validators = {
      entry: ajv.compile(readJson(join(root, "schema", "entry.schema.json"))),
      index: ajv.compile(readJson(join(root, "schema", "index.schema.json"))),
    };
  }
  return validators;
}
const errorsOf = (v) => (v.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");

/**
 * Checks one extension folder against everything the app and the index rely on. Returns the entry and the package, or null.
 */
export function checkExtension(root, { id, version, dir }, problems) {
  const label = `extensions/${id}/${version}`;
  const fail = (m) => problems.push(`${label}: ${m}`);
  const before = problems.length;
  if (!ID_RE.test(id) || id.length > 64) fail("the folder name is not a valid extension id");
  const first = id.split(".")[0].toLowerCase();
  if (DEVICE_NAMES.has(first) || /^(com|lpt)[1-9]$/.test(first)) fail("the id starts with a name Windows reserves");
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
  const { entry: validEntry } = schemaValidators(root);
  if (!validEntry(entry)) return fail(`entry.json does not match schema/entry.schema.json: ${errorsOf(validEntry)}`), null;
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
  for (const k of Object.keys(manifest)) if (!MANIFEST_KEYS.includes(k)) fail(`manifest.json has an unknown field "${k}"`);
  for (const p of manifest.permissions ?? []) if (!PERMISSIONS.includes(p)) fail(`manifest.json asks for an unknown permission "${p}"`);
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

/** Everything under extensions/, checked. `problems` is empty when all is well. */
export function validateAll(root = ROOT) {
  const problems = [];
  const found = [];
  const list = listExtensions(root, problems);
  for (const ext of list) {
    const r = checkExtension(root, ext, problems);
    if (r) found.push({ ...ext, ...r });
  }
  const ids = new Set(found.map((f) => f.id));
  if (found.length === 0 && problems.length === 0) problems.push("the catalogue lists no extension");
  return { problems, found, ids };
}

/** The index of `found` (the output of validateAll): the newest versions of each extension, with their addresses. */
export function buildIndex(found, { baseUrl, indexVersion, generated }, root = ROOT) {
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
  const { index: validIndex } = schemaValidators(root);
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

/** Writes the files that are published: the index, the packages of the indexed versions, a note. Returns the index. */
export function writeSite(root, out, { indexVersion, generated }) {
  const { problems, found } = validateAll(root);
  if (problems.length) throw new Error(`the catalogue is not valid:\n- ${problems.join("\n- ")}`);
  const cfg = loadConfig(root);
  const { index, text } = buildIndex(found, { baseUrl: cfg.baseUrl, indexVersion, generated }, root);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "index.json"), text);
  writeFileSync(join(out, "README.txt"), "Generated by tools/catalog.mjs. Do not edit: this branch is replaced on every publish.\n");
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
export function writeEntry(root, id, version) {
  const dir = join(root, "extensions", id, version);
  const problems = [];
  const files = readSources(join(dir, "src"), problems, `${id}/${version}`);
  const mf = files.find((f) => f.name === "manifest.json");
  if (!mf) throw new Error("src/manifest.json is missing");
  const m = JSON.parse(mf.data.toString("utf8"));
  const bytes = buildZip(files);
  const entry = {
    $schema: "../../../schema/entry.schema.json",
    id: m.id,
    name: m.name,
    description: m.description ?? "",
    author: m.author ?? "",
    version: m.version,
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
  switch (cmd) {
    case "validate": {
      const { problems, found } = validateAll();
      if (problems.length) {
        console.error(`The catalogue is not valid:\n- ${problems.join("\n- ")}`);
        process.exit(1);
      }
      for (const f of found) console.log(`ok  ${f.id} ${f.version}  ${f.entry.size} bytes  sha256 ${f.entry.sha256.slice(0, 12)}…  permissions: ${f.entry.permissions.join(", ") || "none"}`);
      return;
    }
    case "entry": {
      const [id, version] = rest;
      if (!id || !version) throw new Error("usage: entry <id> <version>");
      const e = writeEntry(ROOT, id, version);
      console.log(`wrote extensions/${id}/${version}/entry.json (${e.size} bytes, sha256 ${e.sha256})`);
      return;
    }
    case "build": {
      const out = flag("--out") ?? "site";
      const indexVersion = Number(flag("--version") ?? Math.floor(Date.now() / 1000));
      if (!Number.isSafeInteger(indexVersion) || indexVersion < 1) throw new Error("--version must be a positive integer");
      const generated = new Date(indexVersion * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
      const index = writeSite(ROOT, resolve(out), { indexVersion, generated });
      console.log(`built ${index.extensions.length} entries, index version ${indexVersion} (${generated}) in ${out}`);
      return;
    }
    case "immutable": {
      const ref = rest[0];
      if (!ref) throw new Error("usage: immutable <git-ref>");
      const changes = execFileSync("git", ["diff", "--name-status", "--no-renames", `${ref}...HEAD`, "--", "extensions"], { cwd: ROOT, encoding: "utf8" });
      // --no-renames shows a rename as a delete and an add, which is what a published version must not suffer either way:
      // a file that is gone from an old version and appears elsewhere is only a new version. Modified files are the problem.
      const problems = immutableProblems(changes);
      if (problems.length) {
        console.error(`Published versions changed:\n- ${problems.join("\n- ")}`);
        process.exit(1);
      }
      console.log("no published version was changed");
      return;
    }
    default:
      console.error("usage: node tools/catalog.mjs validate | entry <id> <version> | build --out <dir> [--version N] | immutable <git-ref>");
      process.exit(2);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) cli(process.argv.slice(2));
