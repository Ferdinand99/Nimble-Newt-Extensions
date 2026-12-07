// The rules of the Nimble Newt editor for an extension's manifest and for the texts in it, written the same way here so that CI
// refuses what the editor would refuse. They are a port of `validate_manifest` and `check_text` in crates/core/src/extensions.rs
// of the editor; test/rules-cases.json is a file of cases with the answer of the editor (the editor's own test checks that file
// against its code, test/rules.test.mjs checks it against this one). When a rule changes, change both and the cases.

import { createRequire } from "node:module";
import parseSpdx from "spdx-expression-parse";

/**
 * Characters that draw nothing, or that reorder or hide the text around them, and that no name, author, description or title needs
 * (the editor's `is_invisible`): the soft hyphen, the Hangul and Khmer fillers, the Mongolian vowel separator, the zero-width space,
 * the line and paragraph separators, the embeddings, overrides and isolates (U+202A to U+202E, U+2066 to U+2069), the word joiner and
 * the invisible operators (U+2060 to U+206F), the byte-order mark, the annotation marks and the language tags.
 * NOT refused, because ordinary text needs them: the zero-width non-joiner and joiner (U+200C, U+200D: Persian, Indic scripts, emoji
 * sequences), the left-to-right and right-to-left marks (U+200E, U+200F), the Arabic letter mark (U+061C) and the Mongolian
 * variation selectors (U+180B to U+180D).
 */
export function isInvisible(cp) {
  return (
    cp === 0x00ad || cp === 0x115f || cp === 0x1160 || cp === 0x17b4 || cp === 0x17b5 || cp === 0x180e || cp === 0x200b ||
    (cp >= 0x2028 && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x206f) || cp === 0x3164 || cp === 0xfeff || cp === 0xffa0 ||
    (cp >= 0xfff9 && cp <= 0xfffb) || (cp >= 0xe0000 && cp <= 0xe007f)
  );
}

const isControl = (cp) => cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f);

/** The editor's `check_text`: returns a problem text or null. */
export function checkText(field, s, min, max, allowNewline = false) {
  if (typeof s !== "string") return `${field} must be text`;
  const chars = [...s];
  if (chars.length < min || chars.length > max) return min === 0 ? `${field} must be at most ${max} characters` : `${field} must be ${min}-${max} characters`;
  for (const ch of chars) {
    const cp = ch.codePointAt(0);
    if (isControl(cp) && !(allowNewline && ch === "\n")) return `${field} must not contain control characters`;
  }
  if (chars.some((ch) => isInvisible(ch.codePointAt(0)))) return `${field} must not contain invisible or direction-changing characters`;
  if (min > 0 && s.trim() === "") return `${field} must not be blank`;
  return null;
}

const require = createRequire(import.meta.url);
const SPDX_IDS = new Set(require("spdx-license-ids"));
const SPDX_DEPRECATED = new Set(require("spdx-license-ids/deprecated"));

/**
 * The editor's `is_license_text` (crates/core/src/catalog.rs): the form of a licence text on an index entry. 1 to 128 characters, no space
 * at either end, no two spaces in a row, and only ASCII letters and digits, `.`, `+`, `(`, `)`, `-` and the space. An index entry that
 * fails it makes the editor refuse the index, so no entry may carry such a licence. test/rules-cases.json (`licenseForms`)
 * holds the cases, with the answer of the editor.
 */
export function isLicenseText(s) {
  return typeof s === "string" && s.length >= 1 && Buffer.byteLength(s) <= 128 && s === s.trim() && !s.includes("  ") && /^[A-Za-z0-9.+() -]+$/.test(s);
}

/**
 * The licence of an extension, as an SPDX licence expression (https://spdx.org/licenses/): `MIT`, `Apache-2.0 OR MIT`,
 * `GPL-3.0-or-later`, `MIT AND (CC0-1.0 OR Unlicense)`, `Apache-2.0 WITH LLVM-exception`. Every id must be on the SPDX list, in its own
 * spelling, and not deprecated (`GPL-3.0` is deprecated: write `GPL-3.0-only` or `GPL-3.0-or-later`). A licence that is not on the list
 * (`LicenseRef-...`, "proprietary") is not accepted: the catalogue lists extensions that anyone may read and install, and a reviewer
 * decides anything unusual. Returns a problem text or null. The editor checks the form of the text (`is_license_text`, applied to every
 * entry of the index), and an entry it refuses is not shown at all, so the form is checked here too, before the SPDX parser (which is
 * more lenient about white space): see `isLicenseText`.
 */
export function checkLicense(expr) {
  if (typeof expr !== "string" || expr.trim() === "" || expr !== expr.trim() || expr.length > 128) return "license must be an SPDX licence expression such as MIT or Apache-2.0 OR MIT";
  if (!isLicenseText(expr)) return `license "${expr}" must be written in plain form: letters, digits, dots, dashes, plus signs, brackets and single spaces only (no double spaces, no tabs or line breaks, no other characters)`;
  let tree;
  try {
    tree = parseSpdx(expr);
  } catch {
    return `license "${expr}" is not a valid SPDX licence expression (examples: MIT, Apache-2.0 OR MIT, GPL-3.0-or-later)`;
  }
  const bad = [];
  const walk = (n) => {
    if (n.license !== undefined) {
      if (SPDX_DEPRECATED.has(n.license)) bad.push(`${n.license} is deprecated on the SPDX list (write its -only or -or-later form)`);
      else if (!SPDX_IDS.has(n.license)) bad.push(`${n.license} is not on the SPDX licence list`);
    }
    if (n.left) walk(n.left);
    if (n.right) walk(n.right);
  };
  walk(tree);
  return bad.length ? `license "${expr}": ${bad.join("; ")}` : null;
}

/** A word that mixes the Latin, Cyrillic and Greek alphabets (the editor's `mixes_scripts`): how a name imitates another one. */
export function mixesScripts(s) {
  return s.split(/[^\p{L}]/u).some((word) => {
    const kinds = new Set();
    for (const ch of word) {
      const cp = ch.codePointAt(0);
      if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0xc0 && cp <= 0x24f) || (cp >= 0x1e00 && cp <= 0x1eff)) kinds.add("latin");
      else if (cp >= 0x400 && cp <= 0x52f) kinds.add("cyrillic");
      else if ((cp >= 0x370 && cp <= 0x3ff) || (cp >= 0x1f00 && cp <= 0x1fff)) kinds.add("greek");
    }
    return kinds.size > 1;
  });
}

export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const ID_RE = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;
const COMMAND_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
export const PERMISSIONS = ["editor.read", "editor.write", "ui", "ui.panel", "clipboard.write", "storage"];
const MANIFEST_KEYS = ["id", "name", "version", "description", "author", "minAppVersion", "main", "permissions", "contributes"];
const MAX_COMMANDS = 50;
const MAX_PANELS = 4;

function isWindowsDeviceName(name) {
  const stem = name.split(".")[0].toLowerCase().replace(/ +$/, "");
  return ["con", "prn", "aux", "nul", "conin$", "conout$"].includes(stem) || (/^(com|lpt)[1-9]$/.test(stem));
}

export function checkId(id) {
  if (typeof id !== "string" || [...id].length > 64 || !ID_RE.test(id)) {
    return 'id must look like "com.example.name" (lowercase letters, digits, dots and dashes, at most 64 characters)';
  }
  const first = id.split(".")[0];
  if (isWindowsDeviceName(first)) return `id must not start with the reserved name "${first}"`;
  return null;
}

function checkMain(main) {
  const bytes = Buffer.byteLength(main);
  if (main === "" || bytes > 64 || /[/\\:\0]/.test(main) || main === ".." || main.includes("..")) {
    return 'main must be a plain file name such as "main.js" (no folders, no "..")';
  }
  if (!main.endsWith(".js") || bytes <= 3) return "main must be a JavaScript file name ending in .js";
  return null;
}

function checkShortcut(s) {
  const err = `shortcut "${s}" is not a valid accelerator (examples: CmdOrCtrl+Alt+H, Ctrl+Shift+F7, F7)`;
  if (typeof s !== "string" || Buffer.byteLength(s) > 40) return err;
  const parts = s.split("+");
  const key = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  const MODS = ["cmdorctrl", "commandorcontrol", "cmd", "command", "ctrl", "control", "alt", "option", "shift", "super", "meta"];
  const seen = new Set();
  for (const m of mods) {
    const l = m.toLowerCase();
    if (!MODS.includes(l) || seen.has(l)) return err;
    seen.add(l);
  }
  const kl = key.toLowerCase();
  const isF = kl.length >= 2 && kl.startsWith("f") && /^\d+$/.test(kl.slice(1)) && Number(kl.slice(1)) >= 1 && Number(kl.slice(1)) <= 24;
  const named = ["enter", "tab", "space", "backspace", "delete", "insert", "home", "end", "pageup", "pagedown", "up", "down", "left", "right", "escape", "esc"].includes(kl);
  const single = [...key].length === 1 && /^[A-Za-z0-9,./;'[\]\\\-=`]$/.test(key);
  if (!(isF || named || single)) return err;
  if (mods.length === 0 && !isF) return err;
  return null;
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const unknownKeys = (obj, known, what) => Object.keys(obj).filter((k) => !known.includes(k)).map((k) => `${what} has an unknown field "${k}"`);

/**
 * The editor's `validate_manifest` (without the comparison of `minAppVersion` with the running editor, which the catalogue
 * cannot know). Returns the list of problems, empty when the editor would accept the manifest.
 */
export function validateManifest(m) {
  if (!isObject(m)) return ["the manifest is not an object"];
  const problems = [];
  const add = (p) => p && problems.push(p);
  problems.push(...unknownKeys(m, MANIFEST_KEYS, "the manifest"));
  for (const k of ["id", "name", "version"]) if (typeof m[k] !== "string") problems.push(`${k} is missing or not text`);
  for (const k of ["description", "author", "minAppVersion", "main"]) if (m[k] !== undefined && typeof m[k] !== "string") problems.push(`${k} must be text`);
  if (m.permissions !== undefined && !Array.isArray(m.permissions)) problems.push("permissions must be a list");
  if (m.contributes !== undefined && !isObject(m.contributes)) problems.push("contributes must be an object");
  if (problems.length) return problems;

  add(checkId(m.id));
  if (!SEMVER.test(m.version)) problems.push(`version "${m.version}" is not a valid semantic version (like 1.2.3)`);
  add(checkText("name", m.name, 1, 60));
  add(checkText("description", m.description ?? "", 0, 280, true));
  add(checkText("author", m.author ?? "", 0, 80));
  add(checkMain(m.main ?? "main.js"));
  if (m.minAppVersion !== undefined && !SEMVER.test(m.minAppVersion)) problems.push(`minAppVersion "${m.minAppVersion}" is not a valid semantic version`);

  const perms = new Set();
  for (const p of m.permissions ?? []) {
    if (typeof p !== "string" || !PERMISSIONS.includes(p)) problems.push(`permissions: unknown permission ${JSON.stringify(p)} (known: ${PERMISSIONS.join(", ")})`);
    else if (perms.has(p)) problems.push("permissions contains a duplicate entry");
    perms.add(p);
  }

  const c = m.contributes ?? {};
  problems.push(...unknownKeys(c, ["commands", "menus", "panels"], "contributes"));
  for (const k of ["commands", "menus", "panels"]) if (c[k] !== undefined && !Array.isArray(c[k])) problems.push(`contributes.${k} must be a list`);
  if (problems.length) return problems;
  const commands = c.commands ?? [];
  const menus = c.menus ?? [];
  const panels = c.panels ?? [];
  if (commands.length > MAX_COMMANDS) problems.push(`commands: at most ${MAX_COMMANDS} commands are allowed`);
  const ids = new Set();
  for (const cmd of commands) {
    if (!isObject(cmd) || typeof cmd.id !== "string" || typeof cmd.title !== "string") {
      problems.push("a command needs an id and a title");
      continue;
    }
    problems.push(...unknownKeys(cmd, ["id", "title", "shortcut"], `command "${cmd.id}"`));
    if (!COMMAND_RE.test(cmd.id)) problems.push(`command id "${cmd.id}" is invalid (a letter, then letters, digits, _ or -, at most 40 characters)`);
    if (ids.has(cmd.id)) problems.push(`command id "${cmd.id}" is used more than once`);
    ids.add(cmd.id);
    add(checkText(`title of command "${cmd.id}"`, cmd.title, 1, 60));
    if (cmd.shortcut !== undefined && cmd.shortcut !== null) add(checkShortcut(cmd.shortcut));
  }
  if (panels.length > MAX_PANELS) problems.push(`panels: at most ${MAX_PANELS} panels are allowed`);
  const panelIds = new Set();
  for (const p of panels) {
    if (!isObject(p) || typeof p.id !== "string" || typeof p.title !== "string") {
      problems.push("a panel needs an id and a title");
      continue;
    }
    problems.push(...unknownKeys(p, ["id", "title"], `panel "${p.id}"`));
    if (!COMMAND_RE.test(p.id)) problems.push(`panel id "${p.id}" is invalid (a letter, then letters, digits, _ or -, at most 40 characters)`);
    if (panelIds.has(p.id)) problems.push(`panel id "${p.id}" is used more than once`);
    panelIds.add(p.id);
    add(checkText(`title of panel "${p.id}"`, p.title, 1, 60));
  }
  if (panels.length > 0 && !perms.has("ui.panel")) problems.push('panels: an extension with panels needs the permission "ui.panel"');
  for (const item of menus) {
    if (!isObject(item) || typeof item.command !== "string") {
      problems.push("a menu entry needs a command");
      continue;
    }
    problems.push(...unknownKeys(item, ["command", "menu"], "a menu entry"));
    if (!["tools", "edit"].includes(item.menu)) problems.push(`menus: menu ${JSON.stringify(item.menu)} must be "tools" or "edit"`);
    if (!ids.has(item.command)) problems.push(`menus: command "${item.command}" is not defined in commands`);
  }
  return problems;
}
