#!/usr/bin/env bash
# Roadrunner half of a release (.woodpecker/release.yaml), the same steps as scripts/release.sh on
# a laptop:
#
#   packaging/rr-release.sh build     host (engine VM): scripts/release.sh --build-only in a Dagger
#                                     node:22 container -> dist/release/ (tarball, .sha256, formula, …)
#   packaging/rr-release.sh publish   host, tag pipelines only: scripts/release.sh --publish
#                                     --skip-build with a pinned gh: the GitHub release (GH_TOKEN =
#                                     github_release_token, exowatt-woodpecker-bot), the release
#                                     feed when FORCA_FEED_UPLOAD_TOKEN is set, then the formula in
#                                     Exowatt-PhysicalAI/homebrew-orb through the contents API
#
# The version is the tag (vX.Y.Z); a manual run (RELEASE_BUILD=1) builds $VERSION or package.json's
# version and publishes nothing. Mirrors omega-star's client/scripts/rr-release.sh. No Docker on
# any laptop: Dagger runs on the lab's engine.
set -euo pipefail

NODE_IMAGE=public.ecr.aws/docker/library/node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb
GH_VERSION=2.103.3
NPM_REGISTRY=${NPM_REGISTRY:-https://npm.dev.exowatt.com/}

cmd=${1:-}
cd "$(dirname "$0")/.."
tools=${RELEASE_TOOLS:-$PWD/dist/tools}

die() { echo "rr-release: $*" >&2; exit 1; }
is_tag() { [ -n "${CI_COMMIT_TAG:-}" ]; }

resolve_version() {
  local v
  if is_tag; then
    [[ $CI_COMMIT_TAG == v* ]] || die "release tags look like v0.1.0, got $CI_COMMIT_TAG"
    v=${CI_COMMIT_TAG#v}
  else
    v=${VERSION:-$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json | head -1)}
  fi
  [[ $v =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "the version must be plain X.Y.Z, got '$v'"
  printf '%s\n' "$v"
}

# Host: npm ci + scripts/release.sh --build-only in a node 22 container on the engine; the commit
# and its time come from the host checkout (.git stays out of the container).
build() {
  local version sha epoch
  version=$(resolve_version)
  is_tag || echo "rr-release: manual run: build $version only, nothing is published"
  sha=${CI_COMMIT_SHA:-$(git rev-parse HEAD)}
  epoch=$(git log -1 --format=%ct "$sha" 2>/dev/null) || die "no commit time for $sha (git log failed in the checkout)"
  export DO_NOT_TRACK=1 DAGGER_NO_NAG=1 DAGGER_NO_UPDATE_CHECK=1
  export _EXPERIMENTAL_DAGGER_RUNNER_HOST=${_EXPERIMENTAL_DAGGER_RUNNER_HOST:-unix:///run/dagger-engine/engine.sock}
  rm -rf dist/release
  timeout 1800 dagger --progress=plain core container from --address="$NODE_IMAGE" \
    with-mounted-cache --path=/root/.npm --cache=orb-cut-lite-release-npm \
    with-env-variable --name=CI_COMMIT_SHA --value="$sha" \
    with-env-variable --name=SOURCE_DATE_EPOCH --value="$epoch" \
    with-env-variable --name=NPM_REGISTRY --value="$NPM_REGISTRY" \
    with-directory --path=/src --source=. --exclude=.git,node_modules,dist,storage,site \
    with-workdir --path=/src \
    with-exec --args=bash,packaging/rr-release.sh,dist,"$version" \
    directory --path=/out export --path=./dist/release
  ls -l dist/release
}

# In the container: install exactly the lockfile (Verdaccio first, npmjs as the fallback), build.
dist() {
  local version=${1:?version} i
  node --version
  for i in 1 2 3; do
    if [ "$i" -lt 3 ]; then
      timeout 600 npm ci --no-audit --no-fund --registry "$NPM_REGISTRY" && break
    else
      timeout 600 npm ci --no-audit --no-fund && break
    fi
    [ "$i" -lt 3 ] || die "npm ci failed 3 times"
    sleep 5
  done
  bash scripts/release.sh --build-only --version "$version" --out /out
}

case "$(uname -m)" in
  x86_64) gh_arch=amd64 gh_sha=4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d ;;
  aarch64) gh_arch=arm64 gh_sha=ee32df2323c8847f5fac6cb6b4b69ca75828e9329a8f22f677021f7b3306ce63 ;;
  *) gh_arch='' gh_sha='' ;;
esac

# gh on the host: pinned by version and sha256 (the same release omega-star pins)
fetch_gh() {
  [ -n "$gh_arch" ] || die "unsupported machine $(uname -m)"
  local url=https://github.com/cli/cli/releases/download/v$GH_VERSION/gh_${GH_VERSION}_linux_$gh_arch.tar.gz file
  file=$tools/${url##*/}
  mkdir -p "$tools"
  [ -f "$file" ] || curl -fsSL --retry 3 --connect-timeout 20 --max-time 600 -o "$file" "$url"
  echo "$gh_sha  $file" | sha256sum -c --quiet -
  rm -rf "$tools/gh" && mkdir -p "$tools/gh"
  tar -xzf "$file" -C "$tools/gh" --strip-components=1
  export GH="$tools/gh/bin/gh" GH_CONFIG_DIR="$tools/gh-config" GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1
}

publish() {
  local version
  is_tag || { echo "rr-release: not a tag pipeline: nothing to publish"; return 0; }
  : "${GH_TOKEN:?GH_TOKEN (the github_release_token secret) must be set}"
  version=$(resolve_version)
  [ -s "dist/release/orb-cut-lite-$version.tar.gz" ] || die "dist/release/orb-cut-lite-$version.tar.gz is missing: did build run?"
  fetch_gh
  local feed=()
  [ -n "${FORCA_FEED_UPLOAD_TOKEN:-}" ] || { feed=(--no-feed); echo "rr-release: no forca_feed_upload_token secret: the release feed is skipped"; }
  bash scripts/release.sh --publish --skip-build --version "$version" --out dist/release ${feed[@]+"${feed[@]}"}
}

case "$cmd" in
  build) build ;;
  publish) publish ;;
  dist) dist "${2:-}" ;;
  *)
    echo "usage: packaging/rr-release.sh build | publish | dist <version>" >&2
    exit 2
    ;;
esac
