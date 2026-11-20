# Orb Cut Lite for Mac

Orb Cut Lite for Mac is the same editor in its own window: the same cuts, the same live editing
with everyone else and the agent, with two differences that matter for video. Media you play is
kept on your Mac's disk, so the second time a clip plays it comes from the disk, not the network.
Exports you download land in your Downloads folder, with **Reveal in Finder**.

The web app at <https://orb-cut-lite.apps.exowatt.com> keeps working as before. Use whichever you
like; both edit the same cuts.

- Apple-silicon Macs, macOS 12 or newer.
- Installed and updated with Homebrew, from Exowatt's internal release feed (on the Exowatt
  network or VPN).
- Ad-hoc signed like Orb Studio: no Apple Developer ID, not notarized (see
  [Unsigned, like Orb Studio](#unsigned-like-orb-studio)).

## Install

The app is a cask in the Exowatt-PhysicalAI/homebrew-orb tap, next to the `orb-cut-lite` formula (the
`ocl` command line). The tap is a private GitHub repo, so git needs a GitHub credential once:

```sh
gh auth setup-git     # once per machine
brew tap exowatt-physicalai/orb https://github.com/Exowatt-PhysicalAI/homebrew-orb.git
brew install --cask orb-cut-lite-app
```

That puts **Orb Cut Lite** in `/Applications`. The download comes from
`forca.apps.exowatt.com`, which only resolves on the Exowatt network: connect to the VPN first if
you are away from the office.

Without Homebrew: download `orb-cut-lite-app-latest-macos-arm64.zip` from
<https://forca.apps.exowatt.com/downloads/orb-cut-lite-app-latest-macos-arm64.zip>, unzip it, move
**Orb Cut Lite** to Applications and clear the quarantine flag once:

```sh
xattr -cr "/Applications/Orb Cut Lite.app"
```

### Unsigned, like Orb Studio

The app is ad-hoc signed: Exowatt has no Apple Developer ID for it, so it is not notarized. macOS
refuses to open a downloaded app like that ("Apple could not verify…") until the download's
quarantine flag is cleared. The Homebrew cask does that for you after every install and upgrade
(`xattr -cr`); with the zip, run the `xattr` line above. Nothing else is different: the app does
not ask for any permission beyond the ones a browser would (your Downloads folder when you
download an export).

## First sign-in

1. Open **Orb Cut Lite**. The first time, it shows **Sign in with Exowatt**.
2. Click it. Your browser opens Orb Cut Lite's **Connect Orb Cut Lite for Mac** page, signed in
   with Exowatt SSO as usual. It says which Mac is asking and who you are.
3. Click **Connect**. The browser goes back to the app (a page says **Signed in as …**; close the
   tab) and the app shows your cuts.

Connecting makes a personal key named **Orb Cut Lite for Mac (your Mac's name)**. It is how the
app acts as you, exactly like the keys agents use, and it is listed with your other keys at
**Settings > Keys** in the browser. The key never appears in a URL, in the browser, or in the
app's window: the browser only carries a one-time code that is valid for two minutes and useless
without a secret the app keeps.

- Signing in again on the same Mac replaces that Mac's key (the old one is revoked).
- **Revoking the key** in the browser's Keys page signs that Mac out the next time it talks to
  the server.
- Keys are created and revoked in the browser. Inside the app, the Keys page shows your keys and
  opens the browser to manage them.

## Using it

Everything works as in the [user guide](guide.md): Home, the editor, sharing, the agent, versions,
export. A few things are native:

- **Window title** follows the page (the cut's name in the editor).
- **Watch** links and other Orb Cut Lite links you open in a new window open as another app
  window; links to anywhere else open in your browser.
- **Dropping files** on the media bin or the timeline uploads them, as in the browser.
- **Downloading an export** (Export, or a watch page) saves the MP4 into `~/Downloads`, with
  progress; when it is done, **Reveal in Finder** shows it. A file with the same name is never
  overwritten (`My cut (2).mp4`).
- Menus: **Orb Cut Lite** (About, Sign Out, Hide, Quit), **Edit** (undo, redo, cut, copy, paste,
  select all), **View** (Reload, Full Screen), **Window**, **Help** (this page).

## What is kept on your Mac, and where

| What | Where |
| --- | --- |
| The app's key (and your email and name) | `~/Library/Application Support/com.exowatt.orbcutlite/credentials.json`, readable only by you (mode 0600). Not the macOS keychain. |
| Settings (optional, see below) | `~/Library/Application Support/com.exowatt.orbcutlite/settings.json` |
| Media cache | `~/Library/Caches/com.exowatt.orbcutlite/media/` |
| Log (no keys, no codes) | `~/Library/Logs/com.exowatt.orbcutlite/desktop.log` |
| The window's web data | `~/Library/WebKit/com.exowatt.orbcutlite/` |
| Downloaded exports | `~/Downloads` (yours: never removed by the app) |

**The media cache.** The first time a media file (its edit proxy or original), a waveform or an
export plays, it streams from the server as in the browser while the app copies the whole file to
disk in the background. From then on it plays from the disk. Before serving a cached file the app
checks with the server, at most once a minute per file, that you can still open it: media that
was deleted, or a cut you no longer have access to, is removed from the cache, never shown. The
cache is kept under 5 GB; the least recently played files go first. Signing out deletes your
cached files.

**Settings.** Create `settings.json` only to change a default:

```json
{ "cache_max_gb": 20 }
```

`cache_max_gb` is the cache limit (default 5). `server` points the app at another Orb Cut Lite
server, e.g. `"server": "http://127.0.0.1:8000"` for a local one; the app keeps one key per server.
Quit and reopen the app after changing it.

## Sign out

**Orb Cut Lite > Sign Out** (or **Sign out** at the top right of Home). The app revokes its key on
the server, deletes `credentials.json` and your cached media, and shows the sign-in page again.
If the server cannot be reached, the app still forgets the key; revoke it in the browser's Keys
page to be sure.

## Update

```sh
brew upgrade --cask orb-cut-lite-app
```

The app does not update itself; Homebrew is the update path.

## Uninstall

```sh
brew uninstall --cask orb-cut-lite-app          # the app
brew uninstall --zap --cask orb-cut-lite-app    # the app and everything in the table above (not Downloads)
```

Revoke **Orb Cut Lite for Mac (your Mac's name)** in the browser's Keys page too.

## How it works

The window shows the same web app, served by a small local server inside the app on
`127.0.0.1` (a random port). That server passes the web app's requests (the API, the live
editing connection, MCP) to `orb-cut-lite.apps.exowatt.com` with the Mac's key, and keeps the
media cache. It only answers the app's own window: it listens on `127.0.0.1` only, checks that
each request is addressed to exactly that address, requires a random secret the window gets when
the app starts (a cookie that changes at every launch), and refuses requests from any other web
page. Other web pages in your browser and other programs on the Mac cannot use it to act as you.

## Troubleshooting

| You see | Do this |
| --- | --- |
| "Orb Cut Lite can't be opened" / "Apple could not verify…" | Installed from the zip: `xattr -cr "/Applications/Orb Cut Lite.app"`. With Homebrew: `brew reinstall --cask orb-cut-lite-app`. |
| `brew install` fails to download from `forca.apps.exowatt.com` | You are off the Exowatt network: connect to the VPN and retry. |
| The app shows the sign-in page again | Its key was revoked (in the Keys page, or by signing in again on this Mac elsewhere). Sign in again. |
| "Orb Cut Lite can't reach …" | The server is unreachable (VPN, Wi-Fi). Cached media still plays for a few minutes; editing resumes when the connection is back. |
| Sign-in waits forever | Finish (or cancel) the Connect page in the browser. **Open the browser again** on the sign-in page starts over. |
| Anything else | Quit and reopen; the log is `~/Library/Logs/com.exowatt.orbcutlite/desktop.log`. |

## For developers

The app is `desktop/` in the repo (Tauri 2, Rust): `npm run desktop:build` builds
`desktop/target/aarch64-apple-darwin/release/bundle/macos/Orb Cut Lite.app`; `npm run desktop:test`
runs its tests and clippy. Releases: `scripts/release-mac.sh vX.Y.Z` on a Mac after the release tag
pipeline ran (see `packaging/README.md`). The browser sign-in's server side is documented in
[REST API](api.md).
