# Packaging and releases

How Orb Cut Lite becomes something people install: one platform-neutral tarball, a Homebrew
formula, an installer script, the internal release feed, and a Roadrunner pipeline that publishes
all of them from a `vX.Y.Z` tag. No GitHub Actions, no Docker.

| File | What it does |
| --- | --- |
| `packaging/build.mjs` | Builds the install tree `orb-cut-lite-X.Y.Z/` (below) from a checkout with `node_modules`. |
| `scripts/release.sh` | Build → check → (dry run \| publish): the tarball, its `.sha256`, the formula, the feed manifest; then the GitHub release, the feed and the tap. `--help` for every flag. |
| `packaging/render-formula.sh` | Renders `Formula/orb-cut-lite.rb` for a version + sha256 (`--url` for a local test tap). |
| `packaging/forca-feed-upload.sh` | Publishes files to the release feed (`forca.apps.exowatt.com`): chunked upload, finalize, fetch back and compare. |
| `packaging/rr-release.sh` | The Roadrunner half: `build` (Dagger `node:22` container on the engine) and `publish` (pinned `gh`). |
| `.woodpecker/release.yaml` | Tag `v*` → build + publish. Manual run with `RELEASE_BUILD=1` → build only. |
| `scripts/install.sh` | `curl -fsSL https://orb-cut-lite.apps.exowatt.com/install.sh \| sh` (served by the app, public). |
| `web/public/pwa/` | The installable web app: manifest, icons, a network-only service worker. |

## The tarball

`orb-cut-lite-X.Y.Z.tar.gz` (≈2.4 MB, ≈8 MB unpacked) holds one directory:

```
orb-cut-lite-X.Y.Z/
  bin/ocl, bin/orb-cut-lite      sh launchers (symlink-safe; $OCL_NODE or node on PATH)
  cli/ocl.mjs                    the CLI, one ESM bundle
  dist/server/{index,migrate}.js the server, fully bundled: no node_modules anywhere
  dist/web/                      the SPA (incl. pwa/)
  renderer/cutrender/*.py        the export renderer (Python ≥ 3.11, Pillow optional)
  renderer/fonts/                Inter Display 4.1 SemiBold + Medium, the OFL (titles in exports)
  migrations/*.sql  scripts/install.sh  package.json  README.md  cli/README.md
```

Pure JavaScript and Python, so the same bytes serve macOS (arm64, x86_64) and Linux. The optional
native add-ons (`pg-native`, `bufferutil`, `utf-8-validate`) stay out; their libraries fall back to
pure JS. File times are the commit time and owners are root, so rebuilding a commit gives the same
sha256 on the same platform. `release.sh` checks every build by unpacking it into a scratch
directory: layout, `bin/ocl --version`, the bundled server starts and listens, `ocl serve --check`.

## Cutting a release

```sh
npm version 0.2.0 --no-git-tag-version      # package.json is the version source; commit + push it
scripts/release.sh --dry-run                 # build + check; says what publishing would do
git tag v0.2.0 && git push origin v0.2.0     # Roadrunner does the rest
gh rr status                                 # or watch it at https://cicd.apps.exowatt.com
```

From a laptop instead of Roadrunner: `scripts/release.sh --publish` (needs `gh` with write access,
a clean tree whose HEAD is on `origin/main`; it creates the tag on GitHub).

Publishing does, in order:

1. **GitHub release** `vX.Y.Z` of `Exowatt-Labs/orb-cut-lite` with the tarball, its `.sha256` and
   `orb-cut-lite-install.sh`. A release that already has the tarball keeps it (the formula's
   sha256 must keep matching what is downloadable), unless `--clobber`.
2. **Release feed** (when an upload token is available): product `orb-cut-lite`, release
   `X.Y.Z-g<commit12>`, status `lkg`. Immutable copies under
   `/releases/orb-cut-lite/<release>/downloads/`; `/downloads/orb-cut-lite-install.sh`,
   `/downloads/orb-cut-lite-version.json` (+ `orb-cut-lite-X.Y.Z.json`) and
   `/downloads/orb-cut-lite-latest.tar.gz` point at the newest. `install.sh` without Homebrew reads
   `orb-cut-lite-version.json` and needs no GitHub credentials. Skipped with a notice otherwise.
3. **Tap**: `Formula/orb-cut-lite.rb` in `Exowatt-ExoDyne/homebrew-orb`, committed through the
   GitHub contents API as `orb-cut-lite X.Y.Z` (no git, no deploy key). `--tap DIR` writes it into a
   checkout instead; `--no-tap` skips it.

## Homebrew

The formula installs the tarball into `libexec` and writes `bin/ocl` and `bin/orb-cut-lite`
wrappers that pin Homebrew's Node, Python 3.14 and ffmpeg (`OCL_NODE`, `OCL_PYTHON`,
`ORB_FFMPEG`; each can still be overridden). Dependencies: `node` (`node@22` is deprecated in
Homebrew), `ffmpeg`, `python@3.14` and `pillow` (Homebrew's ffmpeg has no `drawtext`, so titles
are drawn with Pillow, which Homebrew builds for 3.14). PostgreSQL is only in the caveats: the
hosted editor doesn't need it, `ocl serve` does. The download uses the tap's
`GitHubPrivateRepositoryReleaseDownloadStrategy` (`HOMEBREW_GITHUB_API_TOKEN`), like
`orb-studio`.

Test a formula change without publishing (a throwaway local tap; untap it afterwards):

```sh
scripts/release.sh --build-only --out /tmp/ocl-rel
t=/tmp/ocl-tap; mkdir -p $t/Formula && git -C $t init -q
packaging/render-formula.sh 0.1.0 "$(cut -c1-64 /tmp/ocl-rel/orb-cut-lite-0.1.0.tar.gz.sha256)" \
  --url file:///tmp/ocl-rel/orb-cut-lite-0.1.0.tar.gz > $t/Formula/orb-cut-lite.rb
git -C $t add -A && git -C $t commit -qm test
brew tap ocltest/local $t && brew trust --tap ocltest/local
brew style ocltest/local && brew install ocltest/local/orb-cut-lite && brew test ocltest/local/orb-cut-lite
brew uninstall orb-cut-lite && brew untap ocltest/local && brew untrust --tap $t
```

## One-time setup (done once per repo, by an admin)

1. **Put the repo on Roadrunner**: make the bot an admin; the outage watcher onboards it within a
   minute (`gh rr status` then works):
   `gh api -X PUT repos/Exowatt-Labs/orb-cut-lite/collaborators/exowatt-woodpecker-bot -f permission=admin`
2. **`github_release_token`** (repo secret, tag events only): the bot's GitHub token. It creates the
   release here and commits the formula to the tap (the `woodpecker-bot` team already has push on
   `Exowatt-ExoDyne/homebrew-orb`). The token is never printed:

   ```sh
   WP=https://ci.dev.exowatt.com/api; AUTH="Authorization: Bearer $(cat ~/.config/exowatt/ci/woodpecker-api-token)"
   id=$(curl -fsS -H "$AUTH" "$WP/repos/lookup/Exowatt-Labs/orb-cut-lite" | jq .id)
   jq -n --rawfile v ~/.config/exowatt/ci/woodpecker-bot-github-token \
     '{name: "github_release_token", value: ($v | rtrimstr("\n")), events: ["tag"]}' |
     curl -fsS -X POST -H "$AUTH" -H 'Content-Type: application/json' -d @- "$WP/repos/$id/secrets" >/dev/null
   ```

3. **`forca_feed_upload_token`** (repo secret, tag events only; optional): the same command with
   `name: "forca_feed_upload_token"` and `--rawfile v ~/.config/exowatt/forca-feed-upload-token`.
   Without it the pipeline skips the feed and installs without Homebrew fall back to the GitHub
   release (they need `gh` signed in).

Change a secret with `PATCH $WP/repos/$id/secrets/<name>`. A `401` from `gh` in the publish step
means the bot token was rotated: set the secret again.
