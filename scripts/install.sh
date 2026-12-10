#!/bin/sh
# Orb Cut Lite installer: the `ocl` / `orb-cut-lite` CLI and the local editor (`ocl serve`).
#
#   curl -fsSL https://orb-cut-lite.apps.exowatt.com/install.sh | sh
#   curl -fsSL https://orb-cut-lite.apps.exowatt.com/install.sh | sh -s -- --uninstall
#
# macOS with Homebrew: taps exowatt-physicalai/orb and installs (or upgrades) the orb-cut-lite formula,
# which brings Node, ffmpeg, Python and Pillow. The release is private: HOMEBREW_GITHUB_API_TOKEN
# is taken from `gh auth token` when it is not set (never printed).
# Elsewhere (Linux, no Homebrew, or --no-brew): downloads the release tarball from the internal
# release feed (forca.apps.exowatt.com), else from the private GitHub release with `gh`, checks
# its sha256, unpacks it into ~/.local/share/orb-cut-lite and links ~/.local/bin/ocl, then says
# which of Node >= 22.12, ffmpeg and Python >= 3.11 are missing.
# Safe to re-run (it upgrades or re-links); --uninstall removes what it installed and keeps your
# data (~/.config/orb-cut-lite, the editor's media folder).
#
# Options: --version X.Y.Z, --no-brew, --brew, --uninstall, --help
# Environment: OCL_VERSION, OCL_INSTALL_DIR (~/.local/share/orb-cut-lite), OCL_BIN_DIR (~/.local/bin),
# OCL_TARBALL (a file:// or https:// tarball to install instead; its .sha256 must sit beside it,
# or set OCL_SHA256), OCL_FEED (https://forca.apps.exowatt.com), OCL_TAP / OCL_TAP_URL (another tap).
set -eu

REPO=couplet-physical-ai/orb-cut-lite
TAP=${OCL_TAP:-exowatt-physicalai/orb}
TAP_URL=${OCL_TAP_URL:-https://github.com/Exowatt-PhysicalAI/homebrew-orb.git}
FEED=${OCL_FEED:-https://forca.apps.exowatt.com}
FEED=${FEED%/}
PREFIX=${OCL_INSTALL_DIR:-$HOME/.local/share/orb-cut-lite}
BIN_DIR=${OCL_BIN_DIR:-$HOME/.local/bin}
VERSION=${OCL_VERSION:-}
TARBALL=${OCL_TARBALL:-}
MARK="installed by Orb Cut Lite's install.sh"

say() { printf '%s\n' "orb-cut-lite: $*"; }
warn() { printf '%s\n' "orb-cut-lite: $*" >&2; }
die() {
  warn "$*"
  exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }

mode=auto action=install
while [ "$#" -gt 0 ]; do
  case $1 in
    --version) VERSION=${2:?--version needs X.Y.Z}; shift ;;
    --version=*) VERSION=${1#--version=} ;;
    --no-brew) mode=tarball ;;
    --brew) mode=brew ;;
    --uninstall) action=uninstall ;;
    -h | --help)
      sed -n '2,23p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' || echo "see https://orb-cut-lite.apps.exowatt.com/install.sh"
      exit 0
      ;;
    *) die "unknown option $1 (--help)" ;;
  esac
  shift
done
VERSION=${VERSION#v}
case $VERSION in '' | [0-9]*.[0-9]*.[0-9]*) ;; *) die "--version is X.Y.Z, got $VERSION" ;; esac

os=$(uname -s)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/ocl-install.XXXXXX")
trap 'rm -rf "$tmp"' EXIT INT TERM

brew_installed() { have brew && brew list --formula orb-cut-lite >/dev/null 2>&1; }

# ---------------------------------------------------------------- uninstall

if [ "$action" = uninstall ]; then
  removed=no
  if brew_installed; then
    brew uninstall --formula orb-cut-lite
    removed=yes
  fi
  for b in ocl orb-cut-lite; do
    if [ -f "$BIN_DIR/$b" ] && grep -q "$MARK" "$BIN_DIR/$b" 2>/dev/null; then
      rm -f "$BIN_DIR/$b"
      removed=yes
    fi
  done
  if [ -f "$PREFIX/.installed-by-ocl" ]; then
    rm -rf "$PREFIX"
    removed=yes
  fi
  if [ "$removed" = yes ]; then say "removed."; else say "nothing to remove."; fi
  if [ "$os" = Darwin ]; then data="$HOME/Library/Application Support/Orb Cut Lite"; else data="${XDG_DATA_HOME:-$HOME/.local/share}/orb-cut-lite"; fi
  say "kept your settings and keys (~/.config/orb-cut-lite) and local editor media ($data); delete them by hand if you want."
  say "a local editor database (orb_cut_lite) stays in PostgreSQL: dropdb orb_cut_lite"
  exit 0
fi

# ---------------------------------------------------------------- what this machine has

sha256() {
  if have sha256sum; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# a.b.c >= x.y (numeric, two components)
at_least() {
  awk -v a="$1" -v b="$2" 'BEGIN { split(a, x, "."); split(b, y, "."); for (i = 1; i <= 3; i++) { if ((x[i] + 0) > (y[i] + 0)) exit 0; if ((x[i] + 0) < (y[i] + 0)) exit 1 } exit 0 }'
}

report() {
  missing=''
  if have node && at_least "$(node -p 'process.versions.node' 2>/dev/null || echo 0)" 22.12; then
    say "  ok   node $(node -p 'process.versions.node')"
  else
    missing="$missing node"
    warn "  need Node 22.12 or newer$(have node && printf ' (have %s)' "$(node -p 'process.versions.node' 2>/dev/null)")"
  fi
  if have ffmpeg && have ffprobe; then say "  ok   ffmpeg"; else missing="$missing ffmpeg"; warn "  need ffmpeg and ffprobe (with libx264)"; fi
  py=''
  for p in python3 python3.14 python3.13 python3.12 python3.11; do
    if have "$p" && "$p" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' 2>/dev/null; then py=$p && break; fi
  done
  if [ -n "$py" ]; then
    say "  ok   $py ($("$py" -c 'import platform; print(platform.python_version())'))"
    "$py" -c 'import PIL' 2>/dev/null || warn "  optional: Pillow for $py (titles in exports when ffmpeg has no drawtext)"
  else
    missing="$missing python"
    warn "  need Python 3.11 or newer (the export renderer)"
  fi
  if have pg_isready || have psql || have postgres; then say "  ok   PostgreSQL client"; else warn "  optional: PostgreSQL, natively (only for ocl serve; never Docker)"; fi
  if [ -n "$missing" ]; then
    if [ "$os" = Darwin ]; then
      warn "install what is missing: brew install$(printf '%s' "$missing" | sed 's/ python/ python@3.14 pillow/')"
    else
      warn "install what is missing, e.g. on Debian/Ubuntu: sudo apt install$(printf '%s' "$missing" | sed 's/ node/ nodejs/; s/ python/ python3 python3-pil/')  (Node 22+: https://nodejs.org)"
    fi
  fi
}

# ---------------------------------------------------------------- Homebrew

brew_install() {
  if [ -z "${HOMEBREW_GITHUB_API_TOKEN:-}" ] && have gh && gh auth status >/dev/null 2>&1; then
    HOMEBREW_GITHUB_API_TOKEN=$(gh auth token)
    export HOMEBREW_GITHUB_API_TOKEN
  fi
  [ -n "${HOMEBREW_GITHUB_API_TOKEN:-}" ] || {
    warn "the release is private: Homebrew needs HOMEBREW_GITHUB_API_TOKEN. Sign in with gh (gh auth login) or export it, then re-run."
    return 1
  }
  if ! brew tap | grep -qx "$TAP"; then
    case $TAP_URL in
      https://github.com/*)
        # a private tap: git needs a credential for github.com
        if ! GIT_TERMINAL_PROMPT=0 git ls-remote "$TAP_URL" HEAD >/dev/null 2>&1; then
          if have gh; then
            say "letting git use gh's GitHub credentials (gh auth setup-git), so Homebrew can clone the private tap"
            gh auth setup-git
          else
            warn "git can't read $TAP_URL (private); run gh auth setup-git or set up a GitHub credential, then re-run."
            return 1
          fi
        fi
        ;;
    esac
    brew tap "$TAP" "$TAP_URL"
  fi
  # the tap ships Ruby beyond the formula (its private download strategy)
  brew trust --tap "$TAP" >/dev/null 2>&1 || true
  if brew_installed; then
    say "upgrading the Homebrew install"
    brew upgrade --formula "$TAP/orb-cut-lite" || brew reinstall --formula "$TAP/orb-cut-lite"
  else
    brew install --formula "$TAP/orb-cut-lite"
  fi
  say "installed $(ocl --version 2>/dev/null || echo orb-cut-lite) with Homebrew: $(command -v ocl || echo "$(brew --prefix)/bin/ocl")"
}

# ---------------------------------------------------------------- tarball

fetch() { # url dest
  curl -fsSL --retry 3 --connect-timeout 15 -o "$2" "$1"
}

json_field() { # file key
  sed -n "s/.*\"$2\": *\"\\([^\"]*\\)\".*/\\1/p" "$1" | head -1
}

# sets $file and $want (sha256) and $ver
download() {
  if [ -n "$TARBALL" ]; then
    file=$tmp/$(basename "$TARBALL")
    fetch "$TARBALL" "$file" || die "can't fetch $TARBALL"
    want=${OCL_SHA256:-}
    if [ -z "$want" ]; then
      fetch "$TARBALL.sha256" "$tmp/sum" || die "no $TARBALL.sha256 beside it (or set OCL_SHA256)"
      want=$(cut -d' ' -f1 "$tmp/sum")
    fi
    ver=$(basename "$file" | sed -n 's/^orb-cut-lite-\([0-9][0-9.]*\)\.tar\.gz$/\1/p')
    return 0
  fi
  if curl -fsS -m 10 -o "$tmp/latest.json" "$FEED/downloads/orb-cut-lite-version.json" 2>/dev/null; then
    ver=$(json_field "$tmp/latest.json" version)
    if [ -z "$VERSION" ] || [ "$VERSION" = "$ver" ]; then
      url=$(json_field "$tmp/latest.json" tarballUrl)
      want=$(json_field "$tmp/latest.json" sha256)
    else
      ver=$VERSION
      fetch "$FEED/downloads/orb-cut-lite-$ver.json" "$tmp/version.json" || die "the release feed has no orb-cut-lite $ver"
      url=$(json_field "$tmp/version.json" tarballUrl)
      want=$(json_field "$tmp/version.json" sha256)
    fi
    [ -n "$url" ] && [ -n "$want" ] || die "the release feed's orb-cut-lite-version.json is incomplete"
    file=$tmp/orb-cut-lite-$ver.tar.gz
    say "downloading orb-cut-lite $ver from the release feed"
    fetch "$url" "$file" || die "can't download $url"
    return 0
  fi
  if have gh && gh auth status >/dev/null 2>&1; then
    say "downloading from the GitHub release of $REPO (the release feed is not reachable)"
    if [ -n "$VERSION" ]; then
      gh release download "v$VERSION" --repo "$REPO" --pattern 'orb-cut-lite-*.tar.gz*' --dir "$tmp" || die "no release v$VERSION of $REPO"
    else
      gh release download --repo "$REPO" --pattern 'orb-cut-lite-*.tar.gz*' --dir "$tmp" || die "can't download the latest release of $REPO"
    fi
    file=$(find "$tmp" -name 'orb-cut-lite-*.tar.gz' | head -1)
    [ -n "$file" ] && [ -f "$file.sha256" ] || die "the release lacks the tarball or its .sha256"
    want=$(cut -d' ' -f1 "$file.sha256")
    ver=$(basename "$file" | sed -n 's/^orb-cut-lite-\([0-9][0-9.]*\)\.tar\.gz$/\1/p')
    return 0
  fi
  die "can't reach the release feed ($FEED, Exowatt network or VPN) and gh is not signed in (gh auth login)."
}

tarball_install() {
  have curl || die "curl is needed"
  have tar || die "tar is needed"
  download
  [ -n "$ver" ] || die "can't tell the version of $(basename "$file")"
  got=$(sha256 "$file")
  [ "$got" = "$want" ] || die "checksum mismatch for $(basename "$file"): got $got, expected $want"
  say "verified sha256 $got"
  mkdir -p "$PREFIX/versions" "$BIN_DIR"
  rm -rf "$tmp/unpack" && mkdir -p "$tmp/unpack"
  tar -xzf "$file" -C "$tmp/unpack"
  [ -x "$tmp/unpack/orb-cut-lite-$ver/bin/ocl" ] || die "the tarball has no orb-cut-lite-$ver/bin/ocl"
  rm -rf "$PREFIX/versions/$ver"
  mv "$tmp/unpack/orb-cut-lite-$ver" "$PREFIX/versions/$ver"
  ln -sfn "versions/$ver" "$PREFIX/current"
  : >"$PREFIX/.installed-by-ocl"
  for old in "$PREFIX"/versions/*; do
    [ "$old" = "$PREFIX/versions/$ver" ] || rm -rf "$old"
  done
  for b in ocl orb-cut-lite; do
    if [ -e "$BIN_DIR/$b" ] && ! grep -q "$MARK" "$BIN_DIR/$b" 2>/dev/null; then
      warn "$BIN_DIR/$b exists and is not ours; left alone (run $PREFIX/current/bin/$b)"
      continue
    fi
    cat >"$BIN_DIR/$b" <<EOF
#!/bin/sh
# $b: $MARK (remove: curl -fsSL <app>/install.sh | sh -s -- --uninstall)
exec "$PREFIX/current/bin/$b" "\$@"
EOF
    chmod 755 "$BIN_DIR/$b"
  done
  say "installed orb-cut-lite $ver in $PREFIX (ocl and orb-cut-lite in $BIN_DIR)"
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) warn "$BIN_DIR is not on your PATH: add  export PATH=\"$BIN_DIR:\$PATH\"  to your shell profile" ;;
  esac
}

# ---------------------------------------------------------------- go

if [ "$mode" = auto ]; then
  if [ -z "$TARBALL" ] && [ "$os" = Darwin ] && have brew; then mode=brew; else mode=tarball; fi
fi
if [ "$mode" = brew ]; then
  have brew || die "--brew needs Homebrew (https://brew.sh)"
  if ! brew_install; then
    warn "the Homebrew install did not work; installing the release tarball instead"
    mode=tarball
  fi
fi
if [ "$mode" = tarball ]; then
  if brew_installed; then warn "orb-cut-lite is also installed with Homebrew; the first one on PATH wins"; fi
  tarball_install
  say "checking this machine:"
  report || true
fi
say "next: ocl login   (hosted editor, Exowatt network or VPN)  ·  ocl serve --check   (local editor)"
