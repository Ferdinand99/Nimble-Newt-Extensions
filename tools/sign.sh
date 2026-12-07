#!/usr/bin/env bash
# Signs <site>/index.json with minisign and checks the result against the public key kept in this repository.
#
#   CATALOG_SIGNING_KEY=<contents of the .key file> CATALOG_SIGNING_KEY_PASSWORD=<password> tools/sign.sh site catalog.pub
#
# The trusted comment names the index version and date (nn-catalog<TAB>index:N<TAB>generated:DATE); the app compares it with
# index.json, so a signature cannot be paired with another index. This script needs minisign and jq and nothing else (no Node, no npm: it
# runs in the job that holds the key, see .github/workflows/publish.yml). The key never touches the repository or the log: it goes
# into a private temporary file that is removed on exit, and the password is given on standard input.
set -euo pipefail

site="${1:?usage: sign.sh <site-dir> <public-key-file>}"
pub="${2:?usage: sign.sh <site-dir> <public-key-file>}"
: "${CATALOG_SIGNING_KEY:?the secret CATALOG_SIGNING_KEY is not set}"
password="${CATALOG_SIGNING_KEY_PASSWORD-}"

[ -f "$pub" ] || { echo "The public key $pub is missing: add the .pub file of the signing key to the repository." >&2; exit 1; }
[ -f "$site/index.json" ] || { echo "$site/index.json is missing" >&2; exit 1; }

umask 077
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
printf '%s\n' "$CATALOG_SIGNING_KEY" > "$tmp/key"

version="$(jq -er '.indexVersion | select(type == "number" and . > 0 and . == floor)' "$site/index.json")"
generated="$(jq -er '.generated | select(type == "string")' "$site/index.json")"
comment="$(printf 'nn-catalog\tindex:%s\tgenerated:%s' "$version" "$generated")"

rm -f "$site/index.json.minisig"
printf '%s\n' "$password" | minisign -S -s "$tmp/key" -m "$site/index.json" -x "$site/index.json.minisig" -t "$comment" > /dev/null

# The signature must verify with the public key of the repository (a wrong secret is caught here, not by every user).
minisign -V -p "$pub" -m "$site/index.json" -x "$site/index.json.minisig" > "$tmp/verify.txt"
grep -q "^Trusted comment: ${comment}\$" "$tmp/verify.txt" || { echo "the trusted comment is not the expected one" >&2; exit 1; }
echo "Signed index version $version ($generated)."
