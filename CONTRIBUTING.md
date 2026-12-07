# Contributing an extension

Extensions in this catalogue are curated: every addition or new version is a pull request that is read before it is merged.

## What belongs here

- Small extensions for the [Nimble Newt extension API](https://github.com/Ferdinand99/Nimble-Newt/blob/main/docs/extensions.md)
  that do one useful thing and ask for as few permissions as possible. A permission needs a reason that a user would accept.
- Source that can be read: no minified or generated code, no obfuscation, no bundled third-party code that is not under a
  licence that allows redistribution (say which in the pull request, and keep the licence text in `src/`).
- No network, files or processes: the sandbox does not allow them, and an extension that tries to get around it is removed.
- An id of your own in reverse-domain style (`com.example.my-tool`, lowercase letters, digits, dots and dashes). Ids that start
  with `app.` belong to the extensions that ship inside the editor.

## How to add one

1. Make the folder `extensions/<id>/<version>/src/` with `manifest.json`, the script named by `main`, and anything else it needs.
   Use LF line endings: the bytes of the files are what the hash and the signature are made from (`.gitattributes` stops Git
   from changing them).
2. Run `npm ci`, then `node tools/catalog.mjs entry <id> <version> --license <SPDX expression>` (for example `--license MIT`; the
   licence is kept when you run it again). It writes `entry.json` from your sources: name, description, author, permissions, the licence, and
   the SHA-256 and size of the package that is built from them. Read the permissions in it: they are
   what a reviewer, and then the user, will look at first.
3. Run `npm test` and `node tools/catalog.mjs validate`. They check what CI checks: the schema of `entry.json`, that the package
   built from `src/` is the one `entry.json` describes (hash and size), that the permissions are the manifest's and are known, the
   limits of the editor's installer (5 MB, 200 files, a 1 MB script, a 16 KB manifest, no links or odd file names), that the
   id is not one of the editor's own, and **the editor's own rules for the manifest and the texts in it** (`tools/rules.mjs`, a port
   of the editor's `validate_manifest` and `check_text`, tested against the same cases as the editor): ids, command and panel ids,
   shortcuts, menus, `ui.panel` for panels, and in every name, author, description and title no control characters (a new line is
   allowed in the description only) and no invisible or direction-changing characters (zero-width characters, joiners, the
   left-to-right and right-to-left marks, embeddings, overrides and isolates, line and paragraph separators, the byte-order mark,
   language tags). A word that mixes the Latin, Cyrillic and Greek alphabets is a warning; the editor marks such an entry in its list,
   and a reviewer should look at the name.
4. Open a pull request. Say what the extension does and why it needs each permission.

## New versions

A published version never changes: a pull request that modifies a file of an existing `extensions/<id>/<version>/` is refused by
CI, and so is an id and version that was published before and comes back with other bytes after its folder was deleted (the
publish workflow keeps `published.json` on the `catalog` branch, a record of every id, version and SHA-256 that was ever published,
which only grows). Copy the folder to a new version, change `version` in `manifest.json`, edit the sources, run `node tools/catalog.mjs entry <id> <version>` (it keeps the licence).
The editor offers the newest version it can install (see `minAppVersion` in the manifest) and the index keeps the three newest.
A user updates with **Update** in the catalogue; the editor never updates an extension by itself.

Withdrawing a version is a pull request that deletes its folder; the next publish removes it from the index.

## How a pull request is checked

CI checks a pull request with the **tools of the branch it wants to join** (the base), not its own, so that a pull request cannot change
the rules it is judged by; a second job also runs the tests of the tools in the change itself. A change to `tools/`, `schema/`,
`test/` or `.github/` is a change of code and is reviewed as such (see `.github/CODEOWNERS`): keep it apart from a new extension.

## Maintainers

The signing key is made once and lives only in a password manager and in the secrets of one GitHub environment. The publish workflow
has two jobs: `build` (no secrets, `npm ci --ignore-scripts`, tests, validation) and `publish` (the secrets; it runs no Node and no
npm: a pinned, checksum-checked minisign, a check of the site with `jq` and `sha256sum` against the `entry.json` files of the commit that is
published, so the build job cannot change what is signed beyond what reviewers approved; the signature; the push). Code that came from
npm never runs where the key is.

1. Make a key with a password (on any computer; `minisign` is available as a package or a download):
   `minisign -G -p catalog.pub -s catalog.key` (with minisign 2.x add `-E`: its default SLH-DSA keys are not read by the app or
   this workflow; the second line of `catalog.pub` must start with `RW`). This key is for the catalogue only, not the one that signs
   editor updates.
2. Commit `catalog.pub` to `main`.
3. Settings, Environments, **New environment**, name **`catalog-signing`**. Under *Deployment branches and tags* choose *Selected
   branches and tags* and add `main` only. (Optionally add yourself as a required reviewer: then every publish waits for a click.)
4. In that environment add the secrets **`CATALOG_SIGNING_KEY`** (the whole contents of `catalog.key`) and
   **`CATALOG_SIGNING_KEY_PASSWORD`** (the password). They must be **environment** secrets, not repository secrets: a repository secret
   is available to every branch and every job. Never commit or paste the key anywhere else.
5. Put the second line of `catalog.pub` (starts with `RW`) into `CATALOG_PUBLIC_KEY` in `crates/core/src/catalog.rs` of the
   editor and release a version of the editor with it. Until then the editor says that the catalogue is not set up.
6. Before the first publish, set the repository **variable** `CATALOG_FIRST_PUBLISH` to `true` (Settings, Secrets and variables,
   Actions, *Variables*, not a secret). Without it the **Publish** workflow refuses to go on when there is no `catalog` branch, or when
   its `published.json` lists no version: an empty record looks the same as a first publish, and a deleted or emptied branch would
   start the record over and switch off the protections that depend on it (an id and version never comes back with other bytes; a
   publish must come after the last one). Only the value `true` counts, and the variable has no effect once a record with versions
   exists (the log says so). **Remove the variable after the first publish.**
7. Run the **Publish** workflow (or push to `main`). The workflow stops with a clear message if the secret or `catalog.pub` is
   missing, signs, checks the signature against `catalog.pub`, and replaces the `catalog` branch. The first publish creates the branch.
   The check "Validate the catalogue" reads the record too (for pull requests, with the tools of the base branch). It does not need the
   variable: with no `catalog` branch yet there is nothing to compare with and it prints a notice, so `main` is not red before the first
   publish. A `catalog` branch that exists with a missing, unreadable or empty record still fails it.

Repository settings that are not in the workflows and have to be set by hand (Settings of this repository):

- **Branch protection (or a ruleset) for `main`**: require a pull request and the check "Validate the catalogue" (and "Tests of the
  tools in this change"), no direct pushes, no force pushes. Without it a direct push to `main` skips the pull request checks (the
  Publish workflow still validates, but the review is the point).
- **Actions, General, Workflow permissions**: *Allow GitHub Actions to create and approve pull requests* off. The default token
  stays read-only; only the `publish` job asks for write access, and only to replace the `catalog` branch.
- **Protect the `catalog` branch** (a ruleset for it): restrict deletions, and let nobody but the workflow update it. The record
  of what was published lives on this branch, and the editor reads the index from it. The publish job replaces the branch with a
  force push, using the workflow's token, so the rule must allow that: do not tick "block force pushes" without adding **GitHub Actions**
  (the app) to the bypass list of the ruleset, or the next publish fails. Restricting deletions needs no bypass for the workflow, since
  it never deletes the branch. If the branch is ever deleted or its `published.json` is lost, the workflows refuse to publish (see
  `CATALOG_FIRST_PUBLISH` above) until it is restored.
- The GitHub Pages setting and its `github-pages` environment are not used by this repository and can be turned off.

Publishing from anywhere but `main` is refused twice: the `publish` job only runs for `refs/heads/main`, and the environment only
hands the secrets to `main`. A publish whose commit does not come after the commit of the last publish (re-running an old workflow
run) is refused too.

If the key is lost or must be replaced, publish a new public key in a new version of the editor; versions of the editor with the old key
cannot use the catalogue after that. Rotate only when you have to. (The editor keeps its record of the newest index it has seen per key,
so a new key starts clean.)

## Licences

The tools, schemas, workflows and documentation of this repository are under the MIT licence (`LICENSE`). **Every extension is under
its own licence**, which its author states: `license` in `entry.json` is an SPDX licence expression (https://spdx.org/licenses/), for
example `MIT`, `Apache-2.0 OR MIT`, `GPL-3.0-or-later` or `MPL-2.0`. CI refuses an entry without one, or with an id that is not on the
SPDX list or that SPDX has deprecated (`GPL-3.0` is: write `GPL-3.0-only` or `GPL-3.0-or-later`), or a custom text such as
"proprietary" or `LicenseRef-...`. The licence appears in the catalogue's list in the editor and in the index. Put the licence text in
`src/` (a file called `LICENSE`) and keep the licence of any code you bundle. A contribution to this repository is made under the
licence its `entry.json` names, and the maintainer may refuse a licence that does not allow people to read, run and share the extension.
