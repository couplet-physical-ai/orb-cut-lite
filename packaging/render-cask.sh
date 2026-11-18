#!/usr/bin/env bash
# Render the Homebrew cask for Orb Cut Lite for Mac (Casks/orb-cut-lite-app.rb in the
# Exowatt-ExoDyne/homebrew-orb tap, next to the orb-cut-lite formula, which stays the CLI):
#
#   packaging/render-cask.sh VERSION SHA256 RELEASE_ID [--url URL] > orb-cut-lite-app.rb
#
# The default url is the release feed's immutable archive for RELEASE_ID (X.Y.Z-g<commit12>):
# https://forca.apps.exowatt.com/releases/orb-cut-lite-app/<RELEASE_ID>/downloads/orb-cut-lite-app-<VERSION>-macos-arm64.zip
# --url replaces it (a file:// zip for a local test tap). scripts/release-mac.sh calls this for
# every release: never hand-edit the output.
set -euo pipefail

usage() {
  echo "usage: packaging/render-cask.sh VERSION SHA256 RELEASE_ID [--url URL]" >&2
  exit 2
}
[ "$#" -ge 3 ] || usage
version=$1 sha=$2 release_id=$3
shift 3
url=''
while [ "$#" -gt 0 ]; do
  case $1 in
    --url) url=${2:?--url needs a value}; shift ;;
    *) usage ;;
  esac
  shift
done
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "render-cask: version must be X.Y.Z, got '$version'" >&2; exit 2; }
[[ $sha =~ ^[0-9a-f]{64}$ ]] || { echo "render-cask: sha256 must be 64 hex characters" >&2; exit 2; }
[[ $release_id =~ ^$version-g[0-9a-f]{12}$ ]] || { echo "render-cask: release id must be $version-g<12 hex>, got '$release_id'" >&2; exit 2; }
if [ -z "$url" ]; then
  url_stanza="  url \"https://forca.apps.exowatt.com/releases/orb-cut-lite-app/#{version}-g${release_id#"$version"-g}/downloads/orb-cut-lite-app-#{version}-macos-arm64.zip\""
else
  url_stanza="  url \"$url\""
fi

cat <<EOF
# Rendered by packaging/render-cask.sh in Exowatt-Labs/orb-cut-lite (scripts/release-mac.sh): do not hand-edit.
# Why a plain url: the archive lives on forca.apps.exowatt.com, the internal release feed, which is
# internal-network-only DNS and deliberately not behind SSO, so Homebrew's stock curl fetch works
# (no vendored download strategy, no GitHub token). Why the immutable release URL and not
# /downloads/orb-cut-lite-app-latest-macos-arm64.zip: the flat alias moves with every release,
# which would break this sha256 for anyone installing between a feed publish and the tap bump.
# The command line stays the orb-cut-lite formula (ocl); this cask is only the Mac app.
cask "orb-cut-lite-app" do
  version "${version}"
  sha256 "${sha}"

${url_stanza}
  name "Orb Cut Lite"
  desc "Collaborative, agent-driven video editor (Mac app)"
  homepage "https://orb-cut-lite.docs.exowatt.com/desktop/"

  # No livecheck polling: the feed is internal-only and scripts/release-mac.sh re-renders this
  # file for every version. The explicit skip stops \`brew audit --strict\` from guessing one.
  livecheck do
    skip "versions come from the internal release feed, not a public upstream"
  end

  # Why no auto_updates: the app does not update itself; \`brew upgrade --cask orb-cut-lite-app\`
  # is the update path.
  depends_on arch: :arm64
  depends_on macos: :monterey

  app "Orb Cut Lite.app"

  # Why: the bundle is ad-hoc signed (no Apple Developer ID, not notarized), so Gatekeeper refuses
  # to launch it until the download quarantine flag is cleared.
  postflight_steps do
    run "/usr/bin/xattr", args: ["-cr", "{{appdir}}/Orb Cut Lite.app"]
  end

  # Why: the app keeps its key (credentials.json, 0600) and settings in Application Support, the
  # media cache in Caches, its log in Logs and the webview's data under the bundle id. Exports
  # saved to ~/Downloads are the person's and are never zapped.
  zap trash: [
    "~/Library/Application Support/com.exowatt.orbcutlite",
    "~/Library/Caches/com.exowatt.orbcutlite",
    "~/Library/HTTPStorages/com.exowatt.orbcutlite",
    "~/Library/Logs/com.exowatt.orbcutlite",
    "~/Library/Preferences/com.exowatt.orbcutlite.plist",
    "~/Library/Saved Application State/com.exowatt.orbcutlite.savedState",
    "~/Library/WebKit/com.exowatt.orbcutlite",
  ]
end
EOF
