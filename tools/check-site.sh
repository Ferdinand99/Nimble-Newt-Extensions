#!/usr/bin/env bash
# Checks the generated site (index.json, the packages, published.json) before it is signed, with nothing but bash, jq and sha256sum:
# the job that signs does not run any code from npm or from the build step, so it looks at what the build step handed over.
#
#   tools/check-site.sh <site-dir> <catalog.config.json>
#
# Every entry of the index must be at the configured address, the package must be in the site with exactly the size and SHA-256 the
# index states, and the record published.json must hold every entry. Nothing else may be in the packages folder.
set -euo pipefail

site="${1:?usage: check-site.sh <site-dir> <catalog.config.json>}"
config="${2:?usage: check-site.sh <site-dir> <catalog.config.json>}"

base="$(jq -er '.baseUrl | select(type == "string" and test("^https://[^/?#]+/[^?#]*/$"))' "$config")"
jq -e '.schema == 1 and (.indexVersion | type == "number" and . > 0) and (.generated | type == "string") and (.extensions | type == "array" and length <= 300)' "$site/index.json" > /dev/null \
  || { echo "index.json is not an index of schema 1" >&2; exit 1; }
[ "$(wc -c < "$site/index.json")" -le 524288 ] || { echo "index.json is larger than the editor accepts" >&2; exit 1; }
jq -e '.schema == 1 and (.source | test("^[0-9a-f]{40}$")) and (.versions | type == "object")' "$site/published.json" > /dev/null \
  || { echo "published.json is not a record of the publish workflow" >&2; exit 1; }

listed="$(mktemp)"
trap 'rm -f "$listed"' EXIT
n=0
while IFS=$'\t' read -r id version url sha size; do
  case "$url" in
    "${base}extensions/${id}/${version}/${id}-${version}.nnext") ;;
    *) echo "$id $version: the address $url is not the expected one under $base" >&2; exit 1 ;;
  esac
  file="$site/${url#"$base"}"
  [ -f "$file" ] && [ ! -L "$file" ] || { echo "$id $version: the package is missing from the site" >&2; exit 1; }
  [ "$(wc -c < "$file")" -eq "$size" ] || { echo "$id $version: the package has another size than the index says" >&2; exit 1; }
  [ "$(sha256sum "$file" | cut -d' ' -f1)" = "$sha" ] || { echo "$id $version: the package has another SHA-256 than the index says" >&2; exit 1; }
  jq -e --arg k "$id@$version" --arg h "$sha" '.versions[$k] == $h' "$site/published.json" > /dev/null \
    || { echo "$id $version: it is not in published.json with this hash" >&2; exit 1; }
  echo "${url#"$base"}" >> "$listed"
  n=$((n + 1))
done < <(jq -r '.extensions[] | [.id, .version, .url, .sha256, .size] | @tsv' "$site/index.json")

# Nothing in the site but what the index lists, the index, the record and the note.
found="$(cd "$site" && find . -type f -o -type l | sed 's|^\./||' | sort)"
expected="$( { cat "$listed" 2>/dev/null; printf '%s\n' index.json published.json README.txt; } | sort)"
[ "$found" = "$expected" ] || { echo "the site holds files that are not in the index:" >&2; diff <(echo "$expected") <(echo "$found") >&2 || true; exit 1; }
echo "The site is consistent: $n packages, index version $(jq -r .indexVersion "$site/index.json")."
