#!/usr/bin/env bash
# Build and publish Orb Cut Lite for Mac (the Tauri app in desktop/) for a release that the
# Roadrunner tag pipeline already made (.woodpecker/release.yaml: the vX.Y.Z GitHub release, the
# CLI tarball on the feed, the orb-cut-lite formula). Runs on an Apple-silicon Mac, like Orb Studio.
#
#   scripts/release-mac.sh vX.Y.Z --dry-run     build + sign + notarize + check + zip + cask; publishes nothing
#   scripts/release-mac.sh vX.Y.Z               build + sign + notarize + check + publish
#
#   --unsigned     with --dry-run only: keep Tauri's ad-hoc signature, no Developer ID, no Apple
#                  (a local test build without the signing credentials)
#   --out DIR      default: dist/release-mac (gitignored)
#   --skip-build   reuse DIR's zip (re-publish exactly the same bytes)
#   --no-github    don't attach the zip to the GitHub release
#   --no-feed      don't publish to the release feed (the cask's url will 404 until it has it)
#   --no-tap       don't touch the tap
#   --tap DIR      write Casks/orb-cut-lite-app.rb into this homebrew-orb checkout (not committed)
#                  instead of committing it through the GitHub contents API
#   --clobber      replace a zip of a different build already on the GitHub release
#
# Output in DIR: orb-cut-lite-app-X.Y.Z-macos-arm64.zip (+ .sha256), orb-cut-lite-app-version.json
# (the feed's manifest), orb-cut-lite-app.rb (the cask).
#
# Signing: Tauri builds the app ad hoc (tauri.conf.json bundle.macOS.signingIdentity "-": no
# keychain), then packaging/macos/exo-macsign (rcodesign + the .p12 file, never a keychain) signs
# it with Exowatt's Developer ID (team 62D5L6T44Y) with the hardened runtime and a secure
# timestamp, notarizes it, staples the ticket and zips the stapled app. Credentials: EXO_MACSIGN_*
# in the environment, else ~/.config/exowatt-apple-signing/ (packaging/README.md). A signing or
# notary failure fails the release before anything is zipped. The app has no updater (Homebrew
# is the update path), so there is no updater signature.
#
# Publishing (needs `gh` signed in with write access, and the feed token
# $FORCA_FEED_UPLOAD_TOKEN or ~/.config/exowatt/forca-feed-upload-token, mode 0600):
#   1. GitHub: the zip and its .sha256 are attached to the existing vX.Y.Z release of
#      couplet-physical-ai/orb-cut-lite (made by the tag pipeline; this script never creates releases or
#      tags). Same bytes already there: left alone.
#   2. Release feed: product orb-cut-lite-app, release X.Y.Z-g<tag commit 12>, status lkg. A feed
#      release is immutable per product and source target, and the tag pipeline already finalized
#      product orb-cut-lite's "downloads" for this release id, so the Mac app is its own product
#      (same release id): /releases/orb-cut-lite-app/<release>/downloads/<zip> (immutable, what the
#      cask downloads) and the lkg aliases /downloads/orb-cut-lite-app-latest-macos-arm64.zip and
#      /downloads/orb-cut-lite-app-version.json. Every file is fetched back and compared.
#   3. Tap: Casks/orb-cut-lite-app.rb in Exowatt-PhysicalAI/homebrew-orb, committed through the
#      GitHub contents API as "orb-cut-lite-app X.Y.Z".
# The build is made from the tagged commit: the working tree must be clean and HEAD must be the
# tag's commit. No Docker, no GitHub Actions.
set -euo pipefail

REPO=couplet-physical-ai/orb-cut-lite
TAP_REPO=Exowatt-PhysicalAI/homebrew-orb
PRODUCT=orb-cut-lite-app
FEED=${OCL_FEED_BASE_URL:-https://forca.apps.exowatt.com}
FEED=${FEED%/}
GH=${GH:-gh}

root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$root"

die() { echo "release-mac: $*" >&2; exit 1; }
say() { echo "release-mac: $*"; }

tag='' out='' dry_run=false skip_build=false github=true feed=true tap_mode=api tap='' clobber=false signed=true
while [ "$#" -gt 0 ]; do
  case $1 in
    v[0-9]*) tag=$1 ;;
    --dry-run) dry_run=true ;;
    --out) out=${2:?--out needs a directory}; shift ;;
    --skip-build) skip_build=true ;;
    --no-github) github=false ;;
    --no-feed) feed=false ;;
    --no-tap) tap_mode=none ;;
    --tap) tap=${2:?--tap needs a directory}; tap_mode=dir; shift ;;
    --clobber) clobber=true ;;
    --unsigned) signed=false ;;
    -h | --help) sed -n '2,48p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument $1 (see --help)" ;;
  esac
  shift
done
[ -n "$tag" ] || die "say which release: scripts/release-mac.sh vX.Y.Z [--dry-run] (see --help)"
version=${tag#v}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "the tag must be vX.Y.Z, got '$tag'"
[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || die "run this on an Apple-silicon Mac"
$signed || $dry_run || die "--unsigned builds are for --dry-run only: releases are signed and notarized"
macsign=${EXO_MACSIGN:-$root/packaging/macos/exo-macsign}
team=62D5L6T44Y

sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }

# ---------------------------------------------------------------- versions and commit

pkg_version=$(node -p 'require("./package.json").version')
conf_version=$(sed -n 's/^  "version": "\([^"]*\)".*/\1/p' desktop/tauri.conf.json | head -n 1)
cargo_version=$(sed -n 's/^version = "\([^"]*\)"/\1/p' desktop/Cargo.toml | head -n 1)
min_macos=$(sed -n 's/.*"minimumSystemVersion": "\([0-9.]*\)".*/\1/p' desktop/tauri.conf.json | head -n 1)
for v in "$pkg_version" "$conf_version" "$cargo_version"; do
  [ "$v" = "$version" ] || die "versions disagree: package.json $pkg_version, desktop/tauri.conf.json $conf_version, desktop/Cargo.toml $cargo_version; the tag is $tag"
done

head_commit=$(git rev-parse HEAD)
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  commit=$(git rev-list -n 1 "$tag")
elif tag_sha=$("$GH" api "repos/$REPO/commits/$tag" --jq .sha 2>/dev/null); then
  commit=$tag_sha
elif $dry_run; then
  commit=$head_commit
  say "dry run: no tag $tag yet, using HEAD ${commit:0:12} for the release id"
else
  die "no tag $tag (locally or on $REPO): the Roadrunner tag pipeline publishes the release first"
fi
if ! $dry_run; then
  [ -z "$(git status --porcelain --untracked-files=no)" ] || die "the working tree has uncommitted changes"
  [ "$commit" = "$head_commit" ] || die "HEAD is ${head_commit:0:12}, $tag is ${commit:0:12}: git checkout $tag first (the app is built from the tagged commit)"
fi
release_id=$version-g${commit:0:12}

out=$(mkdir -p "${out:-dist/release-mac}" && cd "${out:-dist/release-mac}" && pwd -P)
zip=$PRODUCT-$version-macos-arm64.zip
app_name="Orb Cut Lite.app"

# ---------------------------------------------------------------- build and check

bundle=desktop/target/aarch64-apple-darwin/release/bundle/macos/$app_name
# a text requirement for codesign -R (the leading = marks it as text, not a file)
req="=identifier \"com.exowatt.orbcutlite\" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = \"$team\""
check_app() { # $1: path to the .app, $2: built (Tauri's ad-hoc output) or shipped (as a user gets it)
  local plist=$1/Contents/Info.plist exe sig
  [ -f "$plist" ] || die "$1 has no Info.plist"
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist")" = "$version" ] || die "$1 is not version $version"
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")" = com.exowatt.orbcutlite ] || die "$1 has the wrong bundle id"
  exe=$1/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$plist")
  [ -x "$exe" ] || die "$1 has no executable"
  [ "$(lipo -archs "$exe")" = arm64 ] || die "$exe is not arm64-only ($(lipo -archs "$exe"))"
  [ -f "$1/Contents/Resources/web/index.html" ] || die "$1 does not bundle the web app (Resources/web)"
  codesign --verify --deep --strict "$1" || die "$1 does not pass codesign --verify"
  if [ "$2" = built ] || ! $signed; then
    sig=$(codesign -dv "$1" 2>&1 | sed -n 's/^Signature=//p')
    [ "$sig" = adhoc ] || die "$1 is not Tauri's ad-hoc build (Signature=$sig)"
    say "checked $1: $version, arm64, web app bundled, ad-hoc signed"
    return 0
  fi
  # as a user's Mac judges it: Exowatt's Developer ID for this bundle id, hardened runtime,
  # notarized with the ticket stapled, accepted by Gatekeeper
  codesign --verify --deep --strict -R "$req" "$1" || die "$1 is not signed by Exowatt's Developer ID ($team)"
  # (captured, not piped into grep -q: an early grep exit fails the pipe under pipefail)
  sig=$(codesign -dv "$1" 2>&1) || true
  [[ $sig == *"flags=0x10000(runtime)"* ]] || die "$1 has no hardened runtime"
  xcrun stapler validate -q "$1" || die "$1 has no stapled notarization ticket"
  sig=$(spctl -a -t exec -vv "$1" 2>&1) || die "Gatekeeper rejects $1: $sig"
  [[ $sig == *"source=Notarized Developer ID"* ]] || die "Gatekeeper does not accept $1 as Notarized Developer ID: $sig"
  say "checked $1: $version, arm64, web app bundled, Developer ID ($team), notarized and stapled"
}

if $skip_build; then
  [ -s "$out/$zip" ] && [ -s "$out/$zip.sha256" ] || die "--skip-build: $out/$zip or its .sha256 is missing"
  say "using $out/$zip"
else
  [ -d node_modules ] || die "node_modules is missing: run npm ci first"
  if $signed; then
    # before the build: credentials, certificate and rcodesign (prints no secret)
    "$macsign" doctor >"$out/macsign-doctor.log" 2>&1 || {
      cat "$out/macsign-doctor.log" >&2
      die "this Mac cannot sign: fix what exo-macsign doctor says (rcodesign: $macsign install-rcodesign), or --dry-run --unsigned for a local test"
    }
  fi
  say "building $app_name $version"
  npm run --silent desktop:build
  check_app "$bundle" built
  rm -f "$out/$zip" "$out/$zip.sha256"
  if $signed; then
    # sign inside out (hardened runtime, no entitlements: the app needs none), notarize, staple,
    # then zip the stapled app (ditto); the log keeps the notary submission id
    # (Apple's notary service can take hours: OCL_NOTARY_TIMEOUT, default 3 h; a timeout prints the
    # submission id: exo-macsign notary-wait <id>, exo-macsign staple the app, ditto-zip it into
    # DIR with its .sha256 and publish with --skip-build)
    "$macsign" release "$bundle" --identifier-prefix com.exowatt.orbcutlite. --timeout "${OCL_NOTARY_TIMEOUT:-10800}" \
      --zip "$out/$zip" 2>&1 | tee "$out/macsign.log" \
      || die "Developer ID signing or notarization failed (see above; nothing was zipped)"
    grep '^submission-id:' "$out/macsign.log" | sed 's/^/release-mac: notary /' || true
  else
    say "--unsigned: Tauri's ad-hoc signature, NOT notarized (a local test build)"
    ditto -c -k --keepParent "$bundle" "$out/$zip"
  fi
  printf '%s  %s\n' "$(sha256 "$out/$zip")" "$zip" >"$out/$zip.sha256"
fi
want=$(cut -d' ' -f1 "$out/$zip.sha256")
[ "$(sha256 "$out/$zip")" = "$want" ] || die "$zip does not match its .sha256"

# the zip unpacks to exactly the app, still signed
t=$(mktemp -d "${TMPDIR:-/tmp}/ocl-app-check.XXXXXX")
trap 'rm -rf "$t"' EXIT
ditto -x -k "$out/$zip" "$t"
[ "$(cd "$t" && ls)" = "$app_name" ] || die "$zip must hold exactly $app_name"
check_app "$t/$app_name" shipped
say "zip $out/$zip ($(wc -c <"$out/$zip" | tr -d ' ') bytes, sha256 $want)"

# ---------------------------------------------------------------- manifest and cask

published_at=$(TZ=UTC git show -s --format=%cd --date=format-local:%Y-%m-%dT%H:%M:%SZ "$commit" 2>/dev/null || TZ=UTC date +%Y-%m-%dT%H:%M:%SZ)
cat >"$out/$PRODUCT-version.json" <<EOF
{
  "schemaVersion": 1,
  "product": "$PRODUCT",
  "version": "$version",
  "releaseId": "$release_id",
  "commit": "$commit",
  "publishedAt": "$published_at",
  "arch": "arm64",
  "minimumSystemVersion": "${min_macos:-12.0}",
  "zip": "$zip",
  "sha256": "$want",
  "archiveUrl": "$FEED/releases/$PRODUCT/$release_id/downloads/$zip",
  "latestUrl": "$FEED/downloads/$PRODUCT-latest-macos-arm64.zip",
  "githubRelease": "https://github.com/$REPO/releases/tag/$tag"
}
EOF
bash packaging/render-cask.sh "$version" "$want" "$release_id" >"$out/$PRODUCT.rb"
if command -v ruby >/dev/null 2>&1; then ruby -c "$out/$PRODUCT.rb" >/dev/null || die "the rendered cask does not parse"; fi
say "cask $out/$PRODUCT.rb"

feed_token() {
  [ -z "${FORCA_FEED_UPLOAD_TOKEN:-}" ] || return 0
  local f=${FORCA_FEED_UPLOAD_TOKEN_FILE:-$HOME/.config/exowatt/forca-feed-upload-token} m
  [ -f "$f" ] || return 1
  m=$(stat -f %Lp "$f")
  case $m in 600 | 400) ;; *) die "$f is mode $m; chmod 600 it (it holds the feed's upload token)" ;; esac
  FORCA_FEED_UPLOAD_TOKEN=$(tr -d '[:space:]' <"$f")
  [ -n "$FORCA_FEED_UPLOAD_TOKEN" ] || return 1
  export FORCA_FEED_UPLOAD_TOKEN
}

if $dry_run; then
  say "dry run: nothing published. Publishing $tag would:"
  if $github; then echo "  1. GitHub: attach $zip and $zip.sha256 to the existing release $tag of $REPO"; else echo "  1. GitHub: skipped (--no-github)"; fi
  if $feed; then
    if feed_token; then tok="token found"; else tok="NO upload token: set FORCA_FEED_UPLOAD_TOKEN"; fi
    echo "  2. feed: $FEED/releases/$PRODUCT/$release_id/downloads/$zip (lkg, $tok)"
    echo "           aliases /downloads/$PRODUCT-latest-macos-arm64.zip, /downloads/$PRODUCT-version.json"
  else echo "  2. feed: skipped (--no-feed)"; fi
  case $tap_mode in
    api) echo "  3. tap: commit Casks/$PRODUCT.rb to $TAP_REPO as \"$PRODUCT $version\"" ;;
    dir) echo "  3. tap: write $tap/Casks/$PRODUCT.rb" ;;
    none) echo "  3. tap: skipped (--no-tap)" ;;
  esac
  ls -l "$out"
  exit 0
fi

# ---------------------------------------------------------------- publish

"$GH" auth status >/dev/null 2>&1 || [ -n "${GH_TOKEN:-}" ] || die "gh is not signed in (gh auth login, or GH_TOKEN)"
if $feed; then
  feed_token || die "no upload token for the release feed (FORCA_FEED_UPLOAD_TOKEN or ~/.config/exowatt/forca-feed-upload-token), or pass --no-feed"
  curl -fsS -m 15 -o /dev/null "$FEED/api/health" || die "the release feed $FEED does not answer (Exowatt network only), or pass --no-feed"
fi

if $github; then
  names=$("$GH" release view "$tag" --repo "$REPO" --json assets --jq '.assets[].name' 2>/dev/null) \
    || die "no GitHub release $tag on $REPO yet: wait for the Roadrunner tag pipeline (gh rr status)"
  if grep -qx "$zip" <<<"$names"; then
    have=$("$GH" release download "$tag" --repo "$REPO" --pattern "$zip.sha256" --output - 2>/dev/null | cut -d' ' -f1 || true)
    if [ "$have" = "$want" ]; then
      say "release $tag already has these exact bytes"
    elif $clobber; then
      "$GH" release upload "$tag" "$out/$zip" "$out/$zip.sha256" --repo "$REPO" --clobber
      say "replaced $zip on release $tag"
    else
      die "release $tag already has a different $zip (sha256 ${have:-?}); --clobber replaces it (the feed's archive for $release_id is immutable)"
    fi
  else
    "$GH" release upload "$tag" "$out/$zip" "$out/$zip.sha256" --repo "$REPO"
    say "attached $zip to release $tag"
  fi
fi

if $feed; then
  bash packaging/forca-feed-upload.sh --base-url "$FEED" --product "$PRODUCT" --release-id "$release_id" \
    --version "$version" --commit "$commit" --status lkg --tag "$PRODUCT/$tag" --published-at "$published_at" \
    --alias "$zip=$PRODUCT-latest-macos-arm64.zip" --alias "$zip.sha256=$PRODUCT-latest-macos-arm64.zip.sha256" \
    "$out/$zip" "$out/$zip.sha256" "$out/$PRODUCT-version.json"
  # what Homebrew will download, checked against the zip
  curl -fsSL --retry 3 -o "$t/served.zip" "$FEED/downloads/$PRODUCT-latest-macos-arm64.zip" || die "could not fetch the latest alias"
  cmp -s "$t/served.zip" "$out/$zip" || die "/downloads/$PRODUCT-latest-macos-arm64.zip is not this build"
  say "feed: ok $FEED/releases/$PRODUCT/$release_id/downloads/$zip"
fi

case $tap_mode in
  dir)
    mkdir -p "$tap/Casks"
    cp "$out/$PRODUCT.rb" "$tap/Casks/$PRODUCT.rb"
    say "wrote $tap/Casks/$PRODUCT.rb (commit it as \"$PRODUCT $version\" and push)"
    ;;
  api)
    path=Casks/$PRODUCT.rb
    current=$("$GH" api "repos/$TAP_REPO/contents/$path" --jq .sha 2>/dev/null || true)
    if [ -n "$current" ] && [ "$("$GH" api "repos/$TAP_REPO/contents/$path" --jq .content | base64 -d 2>/dev/null)" = "$(cat "$out/$PRODUCT.rb")" ]; then
      say "the tap already has this cask"
    else
      args=(-X PUT "repos/$TAP_REPO/contents/$path" -f message="$PRODUCT $version" -f content="$(base64 <"$out/$PRODUCT.rb" | tr -d '\n')")
      [ -z "$current" ] || args+=(-f sha="$current")
      "$GH" api "${args[@]}" --jq .commit.html_url
      say "committed $path to $TAP_REPO"
    fi
    ;;
  none) say "tap skipped (--no-tap)" ;;
esac
say "OK: brew upgrade --cask $PRODUCT (or brew install --cask exowatt-physicalai/orb/$PRODUCT)"
