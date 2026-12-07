#!/usr/bin/env bash
# Checks the generated site (index.json, the packages, published.json) before it is signed, with nothing but bash, jq and sha256sum:
# the job that signs does not run any code from npm or from the build step, so it looks at what the build step handed over and compares it
# with what the reviewers approved, which is in the repository at the commit that is being published.
#
#   tools/check-site.sh <site-dir> <catalog.config.json> <repository-folder>
#
# - Every entry of the index must be at the configured address, the package must be in the site with exactly the size and SHA-256 the
#   index states, and the record published.json must hold every entry.
# - Every entry of the index must say exactly what extensions/<id>/<version>/entry.json says at this commit (id, version, name,
#   description, author, license, minAppVersion, permissions, sha256, size). A build step that was tampered with cannot make the index
#   state a package, a hash, a licence or a permission list that no pull request approved.
# - The entries are the newest three versions of every extension in extensions/ (so an update cannot be left out of the index,
#   and nothing that is not in extensions/ can be added to it).
# - Nothing else may be in the site.
set -euo pipefail

site="${1:?usage: check-site.sh <site-dir> <catalog.config.json> <repository-folder>}"
config="${2:?usage: check-site.sh <site-dir> <catalog.config.json> <repository-folder>}"
repo="${3:?usage: check-site.sh <site-dir> <catalog.config.json> <repository-folder>}"
keep=3

base="$(jq -er '.baseUrl | select(type == "string" and test("^https://[^/?#]+/[^?#]*/$"))' "$config")"
jq -e '.schema == 1 and (.indexVersion | type == "number" and . > 0) and (.generated | type == "string") and (.extensions | type == "array" and length <= 300)' "$site/index.json" > /dev/null \
  || { echo "index.json is not an index of schema 1" >&2; exit 1; }
[ "$(wc -c < "$site/index.json")" -le 524288 ] || { echo "index.json is larger than the editor accepts" >&2; exit 1; }
jq -e '.schema == 1 and (.source | test("^[0-9a-f]{40}$")) and (.versions | type == "object")' "$site/published.json" > /dev/null \
  || { echo "published.json is not a record of the publish workflow" >&2; exit 1; }

# The fields that must agree between an index entry and its entry.json.
norm='def norm: {id, version, name, description: (.description // ""), author: (.author // ""), license, minAppVersion: (.minAppVersion // null), permissions: (.permissions | sort), sha256, size};'
same="$norm"' (. | norm) == ($f[0] | norm)'

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
listed="$work/listed"
: > "$listed"
n=0
while IFS= read -r entry; do
  id="$(jq -r .id <<< "$entry")"
  version="$(jq -r .version <<< "$entry")"
  url="$(jq -r .url <<< "$entry")"
  sha="$(jq -r .sha256 <<< "$entry")"
  size="$(jq -r .size <<< "$entry")"
  case "$id$version" in
    *[!A-Za-z0-9.+-]*) echo "$id $version: not a plain id and version" >&2; exit 1 ;;
  esac
  case "$url" in
    "${base}extensions/${id}/${version}/${id}-${version}.nnext") ;;
    *) echo "$id $version: the address $url is not the expected one under $base" >&2; exit 1 ;;
  esac
  ej="$repo/extensions/$id/$version/entry.json"
  [ -f "$ej" ] && [ ! -L "$ej" ] || { echo "$id $version: there is no entry.json for it at this commit" >&2; exit 1; }
  jq -e --slurpfile f "$ej" "$same" <<< "$entry" > /dev/null \
    || { echo "$id $version: the index says something else than entry.json at this commit (id, version, name, description, author, license, minAppVersion, permissions, sha256 or size)" >&2; exit 1; }
  file="$site/${url#"$base"}"
  [ -f "$file" ] && [ ! -L "$file" ] || { echo "$id $version: the package is missing from the site" >&2; exit 1; }
  [ "$(wc -c < "$file")" -eq "$size" ] || { echo "$id $version: the package has another size than the index says" >&2; exit 1; }
  [ "$(sha256sum "$file" | cut -d' ' -f1)" = "$sha" ] || { echo "$id $version: the package has another SHA-256 than the index says" >&2; exit 1; }
  jq -e --arg k "$id@$version" --arg h "$sha" '.versions[$k] == $h' "$site/published.json" > /dev/null \
    || { echo "$id $version: it is not in published.json with this hash" >&2; exit 1; }
  echo "${url#"$base"}" >> "$listed"
  n=$((n + 1))
done < <(jq -c '.extensions[]' "$site/index.json")

# The entries are the newest versions of what extensions/ holds. A version sorts as semver does: a release after its pre-releases,
# numbers before words inside a pre-release.
order='def key: (capture("^(?<core>[0-9]+[.][0-9]+[.][0-9]+)(?:-(?<pre>[^+]*))?(?:[+].*)?$")) as $m
  | [($m.core | split(".") | map(tonumber)), (if $m.pre == null then [[1]] else [[0]] + ($m.pre | split(".") | map(if test("^[0-9]+$") then [0, tonumber] else [1, .] end)) end)];'
newest="$order"' [inputs | select(length > 0) | split(" ") | {id: .[0], version: .[1]}] | group_by(.id) | map(sort_by(.version | key) | reverse | .[:$keep][] | .id + "@" + .version) | .[]'
expected="$(
  for d in "$repo"/extensions/*/*/; do
    [ -f "${d}entry.json" ] || continue
    printf '%s %s\n' "$(basename "$(dirname "$d")")" "$(basename "$d")"
  done | jq -R -n -r --argjson keep "$keep" "$newest" | sort
)"
got="$(jq -r '.extensions[] | .id + "@" + .version' "$site/index.json" | sort)"
[ "$expected" = "$got" ] || { echo "the index does not list the newest $keep versions of what extensions/ holds:" >&2; diff <(echo "$expected") <(echo "$got") >&2 || true; exit 1; }

# Nothing in the site but what the index lists, the index, the record and the note.
found="$(cd "$site" && find . -type f -o -type l | sed 's|^\./||' | sort)"
expected_files="$( { cat "$listed"; printf '%s\n' index.json published.json README.txt; } | sort)"
[ "$found" = "$expected_files" ] || { echo "the site holds files that are not in the index:" >&2; diff <(echo "$expected_files") <(echo "$found") >&2 || true; exit 1; }
echo "The site is consistent: $n packages, index version $(jq -r .indexVersion "$site/index.json")."
