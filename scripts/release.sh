#!/usr/bin/env bash
# Build, check and publish a release of Orb Cut Lite: one platform-neutral tarball (the bundled
# server + web + CLI, the Python renderer, migrations) for macOS (arm64, x86_64) and Linux.
#
#   scripts/release.sh [--version X.Y.Z] [--out DIR] --dry-run       build + check + plan; publishes nothing
#   scripts/release.sh [--version X.Y.Z] [--out DIR] --publish       build + check + publish
#   scripts/release.sh --publish --skip-build --out DIR              publish an existing build (Roadrunner)
#
#   --version X.Y.Z  default: package.json's version (the tag is vX.Y.Z)
#   --out DIR        default: dist/release (gitignored); the tarball is DIR/orb-cut-lite-X.Y.Z.tar.gz
#   --build-only     build + check, print nothing about publishing (Roadrunner's build step)
#   --tap DIR        publish the formula into this homebrew-orb checkout (Formula/orb-cut-lite.rb,
#                    not committed) instead of committing it through the GitHub API
#   --no-tap         don't touch the tap
#   --no-feed        don't publish to the release feed (https://forca.apps.exowatt.com)
#   --clobber        replace the tarball of an existing GitHub release (the formula is re-rendered)
#
# Output in DIR: orb-cut-lite-X.Y.Z.tar.gz, .tar.gz.sha256, orb-cut-lite-install.sh,
# orb-cut-lite-version.json (= orb-cut-lite-X.Y.Z.json, the feed's manifest), orb-cut-lite.rb
# (the formula for this tarball).
#
# Publishing (needs `gh` signed in with write access; GH_TOKEN works):
#   1. GitHub release vX.Y.Z of couplet-physical-ai/orb-cut-lite with the tarball, its .sha256 and
#      install.sh. A release that already has the tarball is left alone (the formula's sha256 must
#      keep matching it) unless --clobber; an existing release without it gets the files uploaded.
#      Laptop runs need a clean tree whose HEAD is on origin/main (the tag is created there).
#   2. The release feed, when its upload token is at hand ($FORCA_FEED_UPLOAD_TOKEN, else
#      ~/.config/exowatt/forca-feed-upload-token, mode 0600): product orb-cut-lite, release
#      X.Y.Z-g<commit12>, lkg, so /downloads/orb-cut-lite-install.sh and
#      /downloads/orb-cut-lite-version.json point at it. Skipped with a notice otherwise.
#   3. The tap: Formula/orb-cut-lite.rb in Exowatt-PhysicalAI/homebrew-orb, committed through the
#      GitHub contents API as "orb-cut-lite X.Y.Z" (or written into --tap DIR).
# The Roadrunner pipeline (.woodpecker/release.yaml, packaging/rr-release.sh) runs the same steps
# on a pushed vX.Y.Z tag. No Docker, no GitHub Actions.
set -euo pipefail

REPO=couplet-physical-ai/orb-cut-lite
TAP_REPO=Exowatt-PhysicalAI/homebrew-orb
FEED=${OCL_FEED_BASE_URL:-https://forca.apps.exowatt.com}
FEED=${FEED%/}
GH=${GH:-gh}

root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$root"

die() { echo "release: $*" >&2; exit 1; }
say() { echo "release: $*"; }

version='' out='' mode='' skip_build=false tap='' tap_mode=api feed=true clobber=false
while [ "$#" -gt 0 ]; do
  case $1 in
    --version) version=${2:?--version needs X.Y.Z}; shift ;;
    --out) out=${2:?--out needs a directory}; shift ;;
    --dry-run) mode=dry-run ;;
    --publish) mode=publish ;;
    --build-only) mode=build-only ;;
    --skip-build) skip_build=true ;;
    --tap) tap=${2:?--tap needs a directory}; tap_mode=dir; shift ;;
    --no-tap) tap_mode=none ;;
    --no-feed) feed=false ;;
    --clobber) clobber=true ;;
    -h | --help) sed -n '2,36p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
  shift
done
[ -n "$mode" ] || die "say what to do: --dry-run, --publish or --build-only (see --help)"

ci=false
[ -n "${CI_COMMIT_SHA:-}" ] && ci=true
if [ -z "$version" ]; then
  if [ -n "${CI_COMMIT_TAG:-}" ]; then version=${CI_COMMIT_TAG#v}; else version=$(node -p 'require("./package.json").version'); fi
fi
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "the version must be plain X.Y.Z, got '$version'"
tag=v$version
[ -z "${CI_COMMIT_TAG:-}" ] || [ "$CI_COMMIT_TAG" = "$tag" ] || die "the tag $CI_COMMIT_TAG does not match the version $version"
commit=${CI_COMMIT_SHA:-$(git rev-parse HEAD 2>/dev/null || echo unknown)}
out=$(mkdir -p "${out:-dist/release}" && cd "${out:-dist/release}" && pwd -P)
name=orb-cut-lite-$version
tarball=$out/$name.tar.gz

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# ---------------------------------------------------------------- build

# commit time: the tarball's file times, so a rebuild of a commit is byte-stable on one platform
epoch=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct "$commit" 2>/dev/null || date +%s)}
[[ $epoch =~ ^[0-9]+$ ]] || die "SOURCE_DATE_EPOCH must be seconds since 1970"

build() {
  local stage=$out/stage list stamp
  rm -rf "$stage" "$tarball" "$tarball.sha256"
  [ -d node_modules ] || die "node_modules is missing: run npm ci first"
  node packaging/build.mjs --out "$stage" --version "$version" --commit "$commit" --quiet
  stamp=$(TZ=UTC date -r "$epoch" +%Y%m%d%H%M.%S 2>/dev/null || TZ=UTC date -d "@$epoch" +%Y%m%d%H%M.%S)
  find "$stage/$name" -exec touch -h -t "$stamp" {} +
  list=$out/files.txt
  (cd "$stage" && find "$name" | LC_ALL=C sort >"$list")
  # ustar, numeric root ownership, no macOS metadata, gzip without a name or time
  if tar --version 2>/dev/null | grep -q 'GNU tar'; then
    tar -C "$stage" --no-recursion --format=ustar --owner=root:0 --group=root:0 -cf - -T "$list" | gzip -9n >"$tarball"
  else
    COPYFILE_DISABLE=1 tar -C "$stage" -n --format ustar --uid 0 --gid 0 --uname root --gname root -cf - -T "$list" | gzip -9n >"$tarball"
  fi
  rm -f "$list"
  rm -rf "$stage"
  printf '%s  %s\n' "$(sha256 "$tarball")" "$name.tar.gz" >"$tarball.sha256"
  cp scripts/install.sh "$out/orb-cut-lite-install.sh"
  say "built $tarball ($(wc -c <"$tarball" | tr -d ' ') bytes, sha256 $(cut -d' ' -f1 "$tarball.sha256"))"
}

# unpack into a scratch dir with no node_modules anywhere above it and run the CLI from there
check() {
  local t sha
  [ -s "$tarball" ] && [ -s "$tarball.sha256" ] || die "$tarball or its .sha256 is missing: build first"
  sha=$(sha256 "$tarball")
  [ "$sha" = "$(cut -d' ' -f1 "$tarball.sha256")" ] || die "$tarball does not match its .sha256"
  t=$(mktemp -d "${TMPDIR:-/tmp}/ocl-release-check.XXXXXX")
  tar -xzf "$tarball" -C "$t"
  [ "$(cd "$t" && ls)" = "$name" ] || die "the tarball must hold exactly one top-level directory $name"
  for f in bin/ocl bin/orb-cut-lite cli/ocl.mjs dist/server/index.js dist/server/migrate.js dist/web/index.html renderer/cutrender/__main__.py renderer/fonts/InterDisplay-SemiBold.ttf renderer/fonts/InterDisplay-Medium.ttf renderer/fonts/Inter-LICENSE.txt docs/agents.md migrations/0001_init.sql scripts/install.sh package.json; do
    [ -e "$t/$name/$f" ] || die "the tarball lacks $f"
  done
  [ ! -e "$t/$name/node_modules" ] || die "the tarball must not carry node_modules"
  if ! command -v node >/dev/null 2>&1; then
    # Roadrunner's publish host has no node; the build container ran the full check
    rm -rf "$t"
    say "checked $name.tar.gz: checksum and layout (no node here to run it)"
    return 0
  fi
  [ "$("$t/$name/bin/ocl" --version)" = "orb-cut-lite $version" ] || die "bin/ocl --version is not orb-cut-lite $version"
  # the bundled server must load without node_modules: --check imports nothing, so load it for real
  (cd "$t" && MIGRATE_ON_START=0 DATABASE_URL='' PORT=0 HOST=127.0.0.1 WORK_DIR="$t/work" STORAGE_DIR="$t/storage" node -e '
    setTimeout(() => { console.error("the server did not load within 20 s"); process.exit(1); }, 20000).unref();
    import(process.argv[1]).then(() => setTimeout(() => process.exit(0), 1500), (e) => { console.error(e); process.exit(1); });
  ' "$t/$name/dist/server/index.js" >"$t/server.log" 2>&1) || { cat "$t/server.log" >&2; die "the bundled server does not start"; }
  grep -q "listening on" "$t/server.log" || { cat "$t/server.log" >&2; die "the bundled server did not listen"; }
  if command -v ffmpeg >/dev/null 2>&1; then
    "$t/$name/bin/ocl" serve --check --port 18791 --database-url "postgresql://127.0.0.1:1/ocl_release_check" >"$t/check.txt" 2>&1 || true
    sed 's/^/  /' "$t/check.txt"
  fi
  rm -rf "$t"
  say "checked $name.tar.gz: layout, ocl --version, the bundled server loads"
}

render_formula() {
  bash packaging/render-formula.sh "$version" "$(cut -d' ' -f1 "$tarball.sha256")" >"$out/orb-cut-lite.rb"
}

release_id() { echo "$version-g${commit:0:12}"; }

write_manifest() {
  local sha published
  sha=$(cut -d' ' -f1 "$tarball.sha256")
  published=$(TZ=UTC date -r "$epoch" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || TZ=UTC date -d "@$epoch" +%Y-%m-%dT%H:%M:%SZ)
  cat >"$out/orb-cut-lite-version.json" <<EOF
{
  "schemaVersion": 1,
  "product": "orb-cut-lite",
  "version": "$version",
  "releaseId": "$(release_id)",
  "commit": "$commit",
  "publishedAt": "$published",
  "tarball": "$name.tar.gz",
  "sha256": "$sha",
  "tarballUrl": "$FEED/releases/orb-cut-lite/$(release_id)/downloads/$name.tar.gz",
  "githubRelease": "https://github.com/$REPO/releases/tag/$tag",
  "installUrl": "$FEED/downloads/orb-cut-lite-install.sh"
}
EOF
  # the same manifest under a versioned name stays on the feed's /downloads (install.sh --version)
  cp "$out/orb-cut-lite-version.json" "$out/orb-cut-lite-$version.json"
}

if $skip_build; then
  say "using the build in $out"
else
  build
fi
check
render_formula
write_manifest

if [ "$mode" = build-only ]; then
  ls -l "$out"
  exit 0
fi

feed_token() {
  [ -z "${FORCA_FEED_UPLOAD_TOKEN:-}" ] || return 0
  local f=${FORCA_FEED_UPLOAD_TOKEN_FILE:-$HOME/.config/exowatt/forca-feed-upload-token} m
  [ -f "$f" ] || return 1
  m=$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")
  case $m in 600 | 400) ;; *) die "$f is mode $m; chmod 600 it (it holds the feed's upload token)" ;; esac
  FORCA_FEED_UPLOAD_TOKEN=$(tr -d '[:space:]' <"$f")
  [ -n "$FORCA_FEED_UPLOAD_TOKEN" ] || return 1
  export FORCA_FEED_UPLOAD_TOKEN
}

if [ "$mode" = dry-run ]; then
  say "dry run: nothing published. Publishing $tag would:"
  echo "  1. GitHub: create release $tag of $REPO at ${commit:0:12} (or add to it) with $name.tar.gz, .sha256, orb-cut-lite-install.sh"
  if $feed; then
    if feed_token; then echo "  2. feed: $FEED/releases/orb-cut-lite/$(release_id)/downloads/ (lkg; /downloads/orb-cut-lite-install.sh)"; else echo "  2. feed: skipped (no upload token; see --help)"; fi
  else echo "  2. feed: skipped (--no-feed)"; fi
  case $tap_mode in
    api) echo "  3. tap: commit Formula/orb-cut-lite.rb to $TAP_REPO as \"orb-cut-lite $version\"" ;;
    dir) echo "  3. tap: write $tap/Formula/orb-cut-lite.rb" ;;
    none) echo "  3. tap: skipped (--no-tap)" ;;
  esac
  echo "  formula: $out/orb-cut-lite.rb"
  exit 0
fi

# ---------------------------------------------------------------- publish

"$GH" auth status >/dev/null 2>&1 || [ -n "${GH_TOKEN:-}" ] || die "gh is not signed in (gh auth login, or GH_TOKEN)"
if ! $ci; then
  [ -z "$(git status --porcelain --untracked-files=no)" ] || die "the working tree has uncommitted changes"
  git fetch -q origin main || die "git fetch origin main failed"
  git merge-base --is-ancestor "$commit" origin/main || die "$commit is not on origin/main: push it first, the tag $tag points at it"
fi

assets=("$tarball" "$tarball.sha256" "$out/orb-cut-lite-install.sh")
if names=$("$GH" release view "$tag" --repo "$REPO" --json assets --jq '.assets[].name' 2>/dev/null); then
  if grep -qx "$name.tar.gz" <<<"$names" && ! $clobber; then
    published=$("$GH" release download "$tag" --repo "$REPO" --pattern "$name.tar.gz.sha256" --output - 2>/dev/null | cut -d' ' -f1 || true)
    if [ "$published" = "$(cut -d' ' -f1 "$tarball.sha256")" ]; then
      say "release $tag already has these exact bytes"
    else
      say "release $tag already has $name.tar.gz (sha256 ${published:-?}); keeping it, so the formula stays valid (--clobber replaces it)"
      # publish the formula and feed entries for the bytes that are on the release
      "$GH" release download "$tag" --repo "$REPO" --pattern "$name.tar.gz" --pattern "$name.tar.gz.sha256" --dir "$out" --clobber
      [ "$(sha256 "$tarball")" = "$(cut -d' ' -f1 "$tarball.sha256")" ] || die "the release's $name.tar.gz does not match its own .sha256"
      render_formula
      write_manifest
    fi
  else
    "$GH" release upload "$tag" "${assets[@]}" --repo "$REPO" --clobber
    say "uploaded the assets to the existing release $tag"
  fi
else
  if $ci; then
    "$GH" release create "$tag" "${assets[@]}" --repo "$REPO" --title "Orb Cut Lite $version" --generate-notes --verify-tag
  else
    "$GH" release create "$tag" "${assets[@]}" --repo "$REPO" --title "Orb Cut Lite $version" --generate-notes --target "$commit"
  fi
  say "created release $tag"
fi

if $feed; then
  if feed_token; then
    bash packaging/forca-feed-upload.sh --base-url "$FEED" --product orb-cut-lite --release-id "$(release_id)" \
      --version "$version" --commit "$commit" --status lkg --tag "orb-cut-lite/$tag" \
      --alias "$name.tar.gz=orb-cut-lite-latest.tar.gz" --alias "$name.tar.gz.sha256=orb-cut-lite-latest.tar.gz.sha256" \
      "$tarball" "$tarball.sha256" "$out/orb-cut-lite-install.sh" "$out/orb-cut-lite-version.json" "$out/orb-cut-lite-$version.json"
  else
    say "feed skipped: no upload token (FORCA_FEED_UPLOAD_TOKEN or ~/.config/exowatt/forca-feed-upload-token); install.sh falls back to the GitHub release"
  fi
fi

case $tap_mode in
  dir)
    mkdir -p "$tap/Formula"
    cp "$out/orb-cut-lite.rb" "$tap/Formula/orb-cut-lite.rb"
    say "wrote $tap/Formula/orb-cut-lite.rb (commit it as \"orb-cut-lite $version\" and push)"
    ;;
  api)
    path=Formula/orb-cut-lite.rb
    current=$("$GH" api "repos/$TAP_REPO/contents/$path" --jq .sha 2>/dev/null || true)
    if [ -n "$current" ] && [ "$("$GH" api "repos/$TAP_REPO/contents/$path" --jq .content | base64 -d 2>/dev/null)" = "$(cat "$out/orb-cut-lite.rb")" ]; then
      say "the tap already has this formula"
    else
      args=(-X PUT "repos/$TAP_REPO/contents/$path" -f message="orb-cut-lite $version" -f content="$(base64 <"$out/orb-cut-lite.rb" | tr -d '\n')")
      [ -z "$current" ] || args+=(-f sha="$current")
      "$GH" api "${args[@]}" --jq .commit.html_url
      say "committed $path to $TAP_REPO"
    fi
    ;;
  none) say "tap skipped (--no-tap)" ;;
esac
say "OK https://github.com/$REPO/releases/tag/$tag"
