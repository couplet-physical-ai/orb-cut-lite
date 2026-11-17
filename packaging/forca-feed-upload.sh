#!/usr/bin/env bash
# Publish files to Exowatt's internal release feed (https://forca.apps.exowatt.com, the
# forca-updates app; internal DNS, no SSO) as one immutable release of a product:
#
#   FORCA_FEED_UPLOAD_TOKEN=… packaging/forca-feed-upload.sh --product P --release-id R --version V \
#       --commit SHA [--status lkg|candidate] [--tag T] [--published-at ISO] [--base-url URL] \
#       [--alias FILE=NAME]... FILE...
#
# Protocol (forca-updates src/app/feed.py): each file goes up in sequential 16 MiB chunks
# (PUT /api/upload/downloads/<name>?offset=N&total=M), then one metadata-bearing finalize (POST
# /api/upload/downloads/finalize {files: [{name, sha256}], product, release_id, …, aliases})
# archives them under /releases/<product>/<release-id>/downloads/<name> (immutable) and, for
# status lkg, projects them (and the aliases) into /downloads/. A retry of the same release with
# the same bytes is idempotent; different bytes under the same release id are refused (409).
# Every archived file is fetched back and checked against its sha256.
#
# The token travels in a 0600 header file, never on a command line or in the output.
set -euo pipefail

base=https://forca.apps.exowatt.com product='' release_id='' version='' commit='' status=lkg tag='' published_at=''
aliases=() files=()
die() { echo "feed-upload: $*" >&2; exit 1; }
while [ "$#" -gt 0 ]; do
  case $1 in
    --base-url) base=${2:?}; shift ;;
    --product) product=${2:?}; shift ;;
    --release-id) release_id=${2:?}; shift ;;
    --version) version=${2:?}; shift ;;
    --commit) commit=${2:?}; shift ;;
    --status) status=${2:?}; shift ;;
    --tag) tag=${2:?}; shift ;;
    --published-at) published_at=${2:?}; shift ;;
    --alias) aliases+=("${2:?}"); shift ;;
    -h | --help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) files+=("$1") ;;
  esac
  shift
done
base=${base%/}
: "${FORCA_FEED_UPLOAD_TOKEN:?FORCA_FEED_UPLOAD_TOKEN must be set: the UPLOAD_TOKEN of the forca-updates app}"
[ "${#files[@]}" -gt 0 ] || die "no files"
ident='^[A-Za-z0-9][A-Za-z0-9._+-]*$'
for v in "$product" "$release_id" "$version" "$commit"; do [[ $v =~ $ident ]] || die "product, release id, version and commit must be plain identifiers (got '$v')"; done
case $status in lkg | candidate) ;; *) die "--status is lkg or candidate" ;; esac
[ -z "$tag" ] || [[ $tag =~ ^[A-Za-z0-9][A-Za-z0-9._+/-]*$ ]] || die "bad tag '$tag'"
[ -z "$published_at" ] || [[ $published_at =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$ ]] || die "--published-at is an ISO UTC time"

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
hdr=$scratch/token.hdr
(umask 077 && printf 'X-Upload-Token: %s\n' "$FORCA_FEED_UPLOAD_TOKEN" >"$hdr")

curl_feed() { curl -sS --retry 3 --retry-all-errors --connect-timeout 15 --max-time 600 -H @"$hdr" "$@"; }

curl -fsS -m 15 -o /dev/null "$base/api/health" 2>/dev/null \
  || die "the release feed $base does not answer (it resolves only on the Exowatt network)"

MIB=1048576 CHUNK_MIB=16
upload_file() { # $1 path
  local f=$1 name total offset code
  name=$(basename "$f")
  [[ $name =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]] || die "unsafe file name $name"
  total=$(wc -c <"$f" | tr -d ' ')
  [ "$total" -gt 0 ] || die "$f is empty"
  for attempt in 1 2; do
    offset=0
    while [ "$offset" -lt "$total" ]; do
      dd if="$f" bs=$MIB skip=$((offset / MIB)) count=$CHUNK_MIB 2>/dev/null >"$scratch/chunk"
      code=$(curl_feed -o "$scratch/answer" -w '%{http_code}' -X PUT -H 'content-type: application/octet-stream' \
        --data-binary @"$scratch/chunk" "$base/api/upload/downloads/$name?offset=$offset&total=$total") || code=000
      if [ "$code" = 409 ] && [ "$attempt" = 1 ]; then
        # a stale part from an earlier, interrupted upload: clear the staging area and start over
        curl_feed -o /dev/null -X DELETE "$base/api/upload/downloads/staging" || true
        continue 2
      fi
      [ "$code" = 200 ] || die "chunk at $offset of $name: HTTP $code $(head -c 300 "$scratch/answer" 2>/dev/null)"
      offset=$((offset + $(wc -c <"$scratch/chunk" | tr -d ' ')))
    done
    echo "feed-upload: sent $name ($total bytes)"
    return 0
  done
  die "could not upload $name"
}

json_files='' sep=''
for f in "${files[@]}"; do
  [ -f "$f" ] || die "$f: no such file"
  upload_file "$f"
  json_files+="$sep{\"name\":\"$(basename "$f")\",\"sha256\":\"$(sha256 "$f")\"}"
  sep=,
done
json_aliases='' sep=''
for a in ${aliases[@]+"${aliases[@]}"}; do
  src=${a%%=*} dst=${a#*=}
  [[ $src =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ && $dst =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]] || die "bad alias $a"
  json_aliases+="$sep\"$src\":\"$dst\""
  sep=,
done
body="{\"files\":[${json_files}],\"product\":\"$product\",\"release_id\":\"$release_id\",\"version\":\"$version\",\"commit\":\"$commit\",\"status\":\"$status\""
[ -z "$tag" ] || body+=",\"tag\":\"$tag\""
[ -z "$published_at" ] || body+=",\"published_at\":\"$published_at\""
body+=",\"aliases\":{${json_aliases}}}"
code=$(curl_feed -o "$scratch/answer" -w '%{http_code}' -X POST -H 'content-type: application/json' --data-binary "$body" "$base/api/upload/downloads/finalize") || code=000
[ "$code" = 200 ] || die "finalize: HTTP $code $(head -c 500 "$scratch/answer" 2>/dev/null)"
echo "feed-upload: finalized $product $release_id ($status)"

# what people and Homebrew will download, checked against what was uploaded
for f in "${files[@]}"; do
  url="$base/releases/$product/$release_id/downloads/$(basename "$f")"
  curl -fsSL --retry 3 -o "$scratch/served" "$url" || die "could not fetch $url"
  [ "$(sha256 "$scratch/served")" = "$(sha256 "$f")" ] || die "$url is not the bytes uploaded"
  echo "feed-upload: ok $url"
done
