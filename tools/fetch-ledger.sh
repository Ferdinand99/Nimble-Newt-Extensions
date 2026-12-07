#!/usr/bin/env bash
# Takes the record of what was published (published.json on the `catalog` branch) out of a checkout that has fetched origin/catalog.
#
#   tools/fetch-ledger.sh <repository-folder> <output-file> [publish|validate]
#
# A `catalog` branch that exists must hold a readable published.json with at least one version in it: if it does not (the branch was
# deleted, the file was deleted, the branch was rewritten, the file is damaged or was emptied) this fails, because going on without
# the record would start it over and switch off both protections that depend on it (an id and version never comes back with other
# bytes; a publish must come after the last one). Whoever repairs the branch decides how to start over.
#
# A missing branch and an empty record look the same as the very first publish, and so does a branch that someone deleted. So the first
# publish has to be asked for: the repository variable CATALOG_FIRST_PUBLISH must be exactly "true" (Settings, Secrets and variables,
# Actions, Variables; the workflows pass it in as the environment variable of the same name). It is set before the first publish and
# removed after it; see CONTRIBUTING.md.
#
# The mode is "publish" (the default, used by the publish workflow: it writes the record, so it is the one that needs the variable) or
# "validate" (the check of pull requests and of main: it only compares with the record). In validate mode a missing catalog branch is
# fine, there is no record yet and nothing to compare against (a notice is printed), so main does not go red before the first publish.
# A branch that exists with a missing, unreadable or empty record fails in both modes.
set -euo pipefail

repo="${1:?usage: fetch-ledger.sh <repository-folder> <output-file>}"
out="${2:?usage: fetch-ledger.sh <repository-folder> <output-file> [publish|validate]}"
mode="${3:-publish}"
case "$mode" in publish | validate) ;; *) echo "unknown mode: $mode (publish or validate)" >&2; exit 2 ;; esac
rm -f "$out"

first=false
[ "${CATALOG_FIRST_PUBLISH:-}" = "true" ] && first=true

if ! git -C "$repo" rev-parse --verify --quiet refs/remotes/origin/catalog > /dev/null; then
  if [ "$mode" = validate ]; then
    echo "::notice::There is no catalog branch yet, so there is no record of published versions to compare with. Nothing has been published; the publish workflow needs CATALOG_FIRST_PUBLISH=true to make the first record."
    exit 0
  fi
  if $first; then
    echo "There is no catalog branch yet, and CATALOG_FIRST_PUBLISH is true: this is the first publish, so there is no record of earlier ones."
    exit 0
  fi
  echo "::error::There is no catalog branch. If this is the very first publish, set the repository variable CATALOG_FIRST_PUBLISH to true (and remove it again after the first publish). Otherwise the branch was deleted: nothing is published and nothing is checked, because going on would start the record of published versions over. Restore the branch (push its last commit back) before going on." >&2
  exit 1
fi

fail() {
  rm -f "$out"
  echo "::error::The catalog branch exists, but its published.json $1. Nothing is published and nothing is checked against a record that is not there: restore published.json on the catalog branch (it lists every id, version and hash that was published) before going on." >&2
  exit 1
}
git -C "$repo" show origin/catalog:published.json > "$out" 2> /dev/null || fail "is missing"
jq -e '.schema == 1 and (.source | type == "string" and test("^[0-9a-f]{40}$")) and (.versions | type == "object") and (.versions | to_entries | all(.value | type == "string" and test("^[0-9a-f]{64}$")))' "$out" > /dev/null 2>&1 || fail "cannot be read as a record"
count="$(jq -r '.versions | length' "$out")"
if [ "$count" = "0" ]; then
  if ! $first; then
    rm -f "$out"
    echo "::error::The catalog branch exists, but its published.json lists no version at all. A record that was emptied looks the same as a first publish, so nothing is published and nothing is checked against it. If nothing was ever published, set the repository variable CATALOG_FIRST_PUBLISH to true (and remove it again after the first publish); otherwise restore published.json on the catalog branch." >&2
    exit 1
  fi
  echo "The record is empty, and CATALOG_FIRST_PUBLISH is true: this is treated as the first publish."
elif $first; then
  echo "::warning::CATALOG_FIRST_PUBLISH is true, but the catalog branch has a record of $count versions. It has no effect now: remove the variable." >&2
fi
echo "Found the record of earlier publishes: $count versions, last source $(jq -r .source "$out")."
