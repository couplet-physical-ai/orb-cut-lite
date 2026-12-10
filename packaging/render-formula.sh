#!/usr/bin/env bash
# Render the Homebrew formula for one release of Orb Cut Lite (Formula/orb-cut-lite.rb in the
# Exowatt-PhysicalAI/homebrew-orb tap):
#
#   packaging/render-formula.sh VERSION SHA256 [--url URL] > orb-cut-lite.rb
#
# The default url is the private GitHub release asset, fetched with the tap's vendored
# GitHubPrivateRepositoryReleaseDownloadStrategy (HOMEBREW_GITHUB_API_TOKEN). --url replaces it
# with a plain URL (a file:// tarball for a local test install, or the release feed) and drops the
# strategy. scripts/release.sh calls this for every release: never hand-edit the output.
set -euo pipefail

usage() {
  echo "usage: packaging/render-formula.sh VERSION SHA256 [--url URL]" >&2
  exit 2
}
[ "$#" -ge 2 ] || usage
version=$1 sha=$2
shift 2
url=''
while [ "$#" -gt 0 ]; do
  case $1 in
    --url) url=${2:?--url needs a value}; shift ;;
    *) usage ;;
  esac
  shift
done
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "render-formula: version must be X.Y.Z, got '$version'" >&2; exit 2; }
[[ $sha =~ ^[0-9a-f]{64}$ ]] || { echo "render-formula: sha256 must be 64 hex characters" >&2; exit 2; }

if [ -z "$url" ]; then
  header='# Why the require: the tarball is an asset of the PRIVATE couplet-physical-ai/orb-cut-lite GitHub
# release, so its download needs the tap'"'"'s vendored GitHub API strategy (HOMEBREW_GITHUB_API_TOKEN).
require_relative "../lib/private_strategy"
'
  url_stanza="  url \"https://github.com/couplet-physical-ai/orb-cut-lite/releases/download/v$version/orb-cut-lite-$version.tar.gz\",
      using: GitHubPrivateRepositoryReleaseDownloadStrategy"
else
  header=''
  url_stanza="  url \"$url\""
fi

cat <<EOF
# Rendered by packaging/render-formula.sh in couplet-physical-ai/orb-cut-lite (scripts/release.sh): do not hand-edit.
# Orb Cut Lite ships one platform-neutral tarball (bundled JavaScript + the Python renderer), so
# this is a formula, not a cask: Homebrew supplies Node, ffmpeg and Python, and the wrappers pin
# the renderer to them.
${header}
class OrbCutLite < Formula
  desc "Collaborative, agent-driven video editor: the ocl CLI and a local editor server"
  homepage "https://orb-cut-lite.apps.exowatt.com"
${url_stanza}
  sha256 "${sha}"
  license :cannot_represent

  # No livecheck polling: the release is private and scripts/release.sh re-renders this file for
  # every version. The explicit skip keeps \`brew audit --strict\` from guessing a GitHub livecheck.
  livecheck do
    skip "versions come from the private couplet-physical-ai/orb-cut-lite releases"
  end

  # Why node and not node@22: node@22 is deprecated in Homebrew; the bundles need Node >= 22.12.
  depends_on "ffmpeg"
  depends_on "node"
  # Why pillow: Homebrew's ffmpeg has no drawtext, so titles are drawn with Pillow. Homebrew builds
  # pillow for python@3.14, which is why the renderer runs on python@3.14 (it needs >= 3.11).
  depends_on "pillow"
  depends_on "python@3.14"

  def install
    libexec.install Dir["*"]
    env = {
      OCL_NODE:   "\${OCL_NODE:-#{formula_opt_bin("node")}/node}",
      OCL_PYTHON: "\${OCL_PYTHON:-#{formula_opt_bin("python@3.14")}/python3.14}",
      ORB_FFMPEG: "\${ORB_FFMPEG:-#{formula_opt_bin("ffmpeg")}/ffmpeg}",
    }
    (bin/"orb-cut-lite").write_env_script libexec/"bin/orb-cut-lite", env
    (bin/"ocl").write_env_script libexec/"bin/ocl", env
  end

  def caveats
    <<~EOS
      Sign in to the hosted editor (Exowatt network or VPN) with a personal key:
        ocl login

      Run the whole editor on this machine (needs PostgreSQL, natively; never Docker):
        brew install postgresql@17 && brew services start postgresql@17
        ocl serve --check
        ocl serve
      Media and scratch files go to ~/Library/Application Support/Orb Cut Lite
      (Linux: ~/.local/share/orb-cut-lite).
    EOS
  end

  test do
    assert_match "orb-cut-lite #{version}", shell_output("#{bin}/ocl --version")
    # checks the install, Node, ffmpeg (libx264) and Python; PostgreSQL is only reported
    system bin/"ocl", "serve", "--check", "--port", free_port.to_s,
           "--database-url", "postgresql://localhost:#{free_port}/orb_cut_lite_test"
  end
end
EOF
