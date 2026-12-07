# Nimble Newt extensions

The curated catalogue of extensions for [Nimble Newt](https://github.com/Ferdinand99/Nimble-Newt), a small, fast text editor.
**Browse catalogue…** in the editor's Extensions sheet lists what is published from this repository.

Extensions are small and sandboxed: they run in a worker with no network, no files and only the permissions they list. The
editor shows those permissions before anything is installed, and the extension never gets more than the user allowed. See the
[extension documentation](https://github.com/Ferdinand99/Nimble-Newt/blob/main/docs/extensions.md) for the API.

## What is in this repository

```
extensions/<id>/<version>/src/        the files of the extension (manifest.json, main.js, ...)
extensions/<id>/<version>/entry.json  what the contributor states: name, permissions, SHA-256 and size of the package
schema/                               JSON Schema of entry.json and of the published index.json
tools/                                the scripts that validate, build the packages and the index, check the site and sign it
test/                                 tests of the tools, and rules-cases.json (the editor's rules for a manifest, with its answers)
catalog.config.json                   the address the packages are published at
catalog.pub                           the public key of the signing key (added by the maintainer, see CONTRIBUTING.md)
```

`index.json` and the packages are **generated**: when something reaches `main`, the *Publish* workflow validates every extension,
builds the packages (the same sources always give the same bytes), writes `index.json` and `published.json` (a record, only ever
growing, of every id, version and hash that was published), and then, in a separate job with no code from npm, signs the index with a
minisign key that only the `catalog-signing` environment of this repository has, and publishes the result to the `catalog` branch.
Only `main` can publish. Nothing on that branch is edited by hand.

## How the editor trusts it

- It fetches `index.json` and `index.json.minisig` from the `catalog` branch only when the user opens the catalogue, and a package
  only when the user presses Install. It sends no account, identifier or list of installed extensions, and follows no redirects.
- It accepts the index only if the signature verifies with the public key built into the editor, if the version in the signed
  comment is the one in the index, and if the version is not older than one it has seen before.
- A package must be exactly the size and SHA-256 that the signed index states, and then goes through the same review screen and
  checks as an extension installed from a file.

The details are in the [documentation of the editor](https://github.com/Ferdinand99/Nimble-Newt/blob/main/docs/extensions.md#the-catalogue).

## Licences

The tools, schemas, workflows and documentation here are MIT licensed (`LICENSE`). Each extension carries its own licence, stated as an SPDX
expression in its `entry.json` and shown in the editor's list.

## Adding an extension

See [CONTRIBUTING.md](CONTRIBUTING.md).
