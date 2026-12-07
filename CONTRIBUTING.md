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
2. Run `npm ci`, then `node tools/catalog.mjs entry <id> <version>`. It writes `entry.json` from your sources: name, description,
   author, permissions, and the SHA-256 and size of the package that is built from them. Read the permissions in it: they are
   what a reviewer, and then the user, will look at first.
3. Run `npm test` and `node tools/catalog.mjs validate`. They check what CI checks: the schema of `entry.json`, that the package
   built from `src/` is the one `entry.json` describes (hash and size), that the permissions are the manifest's and are known, the
   limits of the editor's installer (5 MB, 200 files, a 1 MB script, a 16 KB manifest, no links or odd file names), and that the
   id is not one of the editor's own.
4. Open a pull request. Say what the extension does and why it needs each permission.

## New versions

A published version never changes: a pull request that modifies a file of an existing `extensions/<id>/<version>/` is refused by
CI. Copy the folder to a new version, change `version` in `manifest.json`, edit the sources, run `node tools/catalog.mjs entry <id> <version>`.
The editor offers the newest version it can install (see `minAppVersion` in the manifest) and the index keeps the three newest.
A user updates with **Update** in the catalogue; the editor never updates an extension by itself.

Withdrawing a version is a pull request that deletes its folder; the next publish removes it from the index.

## Maintainers

The signing key is made once and lives only in a password manager and in two repository secrets.

1. Make a key with a password (on any computer; `minisign` is available as a package or a download):
   `minisign -G -p catalog.pub -s catalog.key`. This key is for the catalogue only, not the one that signs editor updates.
2. Commit `catalog.pub` to `main`.
3. Settings, Secrets and variables, Actions: add the secrets **`CATALOG_SIGNING_KEY`** (the whole contents of `catalog.key`) and
   **`CATALOG_SIGNING_KEY_PASSWORD`** (the password). Never commit or paste the key anywhere else.
4. Put the second line of `catalog.pub` (starts with `RW`) into `CATALOG_PUBLIC_KEY` in `crates/core/src/catalog.rs` of the
   editor and release a version of the editor with it. Until then the editor says that the catalogue is not set up.
5. Run the **Publish** workflow (or push to `main`). The workflow stops with a clear message if a secret or `catalog.pub` is
   missing, signs, checks the signature against `catalog.pub`, and replaces the `catalog` branch.

Publishing needs "Read and write permissions" for the workflow token only for that job (it is declared in the workflow). If a
branch protection rule covers `catalog`, exempt the workflow: the branch is rewritten on every publish.

If the key is lost or must be replaced, publish a new public key in a new version of the editor; versions of the editor with the old key
cannot use the catalogue after that. Rotate only when you have to.
