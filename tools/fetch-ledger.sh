#!/usr/bin/env bash
# Takes the record of what was published (published.json on the `catalog` branch) out of a checkout that has fetched origin/catalog.
#
#   tools/fetch-ledger.sh <repository-folder> <output-file>
#
# No `catalog` branch: this is the first publish, there is no record and none is written. A `catalog` branch that exists must hold a
# readable published.json: if it does not (the file was deleted, the branch was rewritten, the file is damaged) this fails, because
# going on without it would start the record over and switch off both protections that depend on it (an id and version never comes back
# with other bytes; a publish must come after the last one). Whoever repairs the branch decides how to start over.
set -euo pipefail

repo="${1:?usage: fetch-ledger.sh <repository-folder> <output-file>}"
out="${2:?usage: fetch-ledger.sh <repository-folder> <output-file>}"
rm -f "$out"

if ! git -C "$repo" rev-parse --verify --quiet refs/remotes/origin/catalog > /dev/null; then
  echo "There is no catalog branch yet: this is the first publish, so there is no record of earlier ones."
  exit 0
fi

fail() {
  rm -f "$out"
  echo "::error::The catalog branch exists, but its published.json $1. Nothing is published and nothing is checked against a record that is not there: restore published.json on the catalog branch (it lists every id, version and hash that was published) before going on." >&2
  exit 1
}
git -C "$repo" show origin/catalog:published.json > "$out" 2> /dev/null || fail "is missing"
jq -e '.schema == 1 and (.source | type == "string" and test("^[0-9a-f]{40}$")) and (.versions | type == "object") and (.versions | to_entries | all(.value | type == "string" and test("^[0-9a-f]{64}$")))' "$out" > /dev/null 2>&1 || fail "cannot be read as a record"
echo "Found the record of earlier publishes: $(jq -r '.versions | length' "$out") versions, last source $(jq -r .source "$out")."
