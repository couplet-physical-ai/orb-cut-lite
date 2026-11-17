# `ocl`: Orb Cut Lite from the terminal

`orb-cut-lite` (also installed as `ocl`) talks to the hosted editor at
`https://orb-cut-lite.apps.exowatt.com` with your personal key, and runs the whole editor on your
machine with `ocl serve`.

## Install

```sh
curl -fsSL https://orb-cut-lite.apps.exowatt.com/install.sh | sh
```

On a Mac with Homebrew that taps `exowatt-exodyne/orb` and installs the `orb-cut-lite` formula
(Node, ffmpeg, Python 3.14 and Pillow come with it). Elsewhere it unpacks the release into
`~/.local/share/orb-cut-lite` and links `~/.local/bin/ocl`. By hand with Homebrew:

```sh
export HOMEBREW_GITHUB_API_TOKEN="$(gh auth token)"   # the release is private
brew tap exowatt-exodyne/orb https://github.com/Exowatt-ExoDyne/homebrew-orb.git
brew install exowatt-exodyne/orb/orb-cut-lite
```

The hosted app and the release feed are reachable only on the Exowatt network (office or VPN).

## Sign in

```sh
ocl login        # opens <server>/settings/keys: create a key, paste it (not echoed)
ocl whoami
ocl logout       # forget it here (revoke it on the keys page to kill it)
```

The key is checked with `GET /api/me` and saved in `~/.config/orb-cut-lite/config.json` (mode
0600; `$XDG_CONFIG_HOME` is honoured). Never the macOS keychain. `ORB_CUT_LITE_KEY` in the
environment wins over the saved key (CI, scripts).

## Commands

| Command | What it does |
| --- | --- |
| `ocl open [CUT]` | Open the editor, or a cut, in the browser |
| `ocl ls [--scope all\|mine\|shared]` | The cuts you can open: name, your role, length, last change, id |
| `ocl show CUT` | A cut's timeline as the agent sees it: tracks, clips with ids and frames, scenes, chapters, markers |
| `ocl new NAME [-d TEXT] [--open]` | Make an empty cut |
| `ocl upload CUT FILE... [--wait]` | Stream video, audio or images into the cut's bin (progress bar; `--wait` until processed) |
| `ocl edit CUT OPS.json\|- [--dry-run]` | Apply a batch of edit ops to the live timeline, atomically, as you |
| `ocl ask CUT "PROMPT"\|- [--opus] [--wait]` | Give the cut's agent a task; `--wait` streams its reply and tool calls (Ctrl-C cancels the run) |
| `ocl export CUT [--final] [--chapter C] [--start T --end T] [-o FILE] [--no-wait]` | Render a frame-exact MP4, show progress, download it (Ctrl-C cancels) |
| `ocl frame CUT FRAME [-o x.jpg] [-w PX]` | One composited timeline frame as a JPEG |
| `ocl mcp` | The exact MCP config for phi and Claude Code, with your key |
| `ocl serve [...]` | Run the editor locally (below) |

`CUT` is a cut id, a unique id prefix (`3d31b3c1`), a cut URL, or the cut's exact name. Times
are frames (`120`) or strings (`2s`, `2.5s`, `48f`, `00:00:02:00`). Read commands take `--json`.
`--url URL` (or `ORB_CUT_LITE_URL`) points at another server, e.g. a local `ocl serve`;
`ocl login --url URL --default` makes it the default.

### Edit ops

`ocl edit` sends the same ops the in-app agent and MCP `cut_edit` use: a JSON array or
`{"ops": [...]}`, applied in order, all or nothing, validated by the editor's own rules, shown live
to everyone as one change under your name.

```sh
cat > ops.json <<'EOF'
[{"op": "add_clip", "media": "clip.mp4", "start": 0},
 {"op": "title", "text": "Hello", "start": "0s", "duration": "2s"},
 {"op": "trim", "clip": "clip.mp4", "duration": "8s", "ripple": true}]
EOF
ocl edit "Launch teaser" ops.json --dry-run   # describe the result, write nothing
ocl edit "Launch teaser" ops.json
```

Ops: `add_clip`, `title`, `trim`, `move`, `split`, `delete`, `delete_range`, `set_clip`,
`transition`, `remove_transition`, `add_track`, `set_track`, `remove_track`, `add_scene`,
`set_scene`, `delete_scenes`, `scenes_from_clips`, `group_chapter`, `set_chapter`,
`ungroup_chapter`, `add_marker`, `set_marker`, `delete_markers`, `set_sequence`. Their fields are
the `cut_edit` tool's input schema (see `docs/mcp.md`).

## `ocl serve`: the editor on your machine

```sh
brew install postgresql@17 && brew services start postgresql@17   # once; native, never Docker
ocl serve --check     # what this machine has and lacks, with the fix for each
ocl serve             # http://127.0.0.1:8790, opens the browser
```

- Runs the installed server, web app, renderer and migrations; nothing is downloaded.
- Database: `postgresql://localhost:5432/orb_cut_lite` (created on first run), or
  `--database-url URL` / `ORB_CUT_LITE_DATABASE_URL`. `DATABASE_URL` is deliberately ignored.
- Media and scratch files: `~/Library/Application Support/Orb Cut Lite` on macOS,
  `$XDG_DATA_HOME/orb-cut-lite` (`~/.local/share/orb-cut-lite`) on Linux; `--data-dir` moves them.
- You are `--user EMAIL` (default `git config user.email`). The CLI talks to it without a key:
  `ocl --url http://127.0.0.1:8790 ls`.
- `--lan` listens on every interface; people on your network open
  `http://<your-ip>:8790/?as=their@email` and edit with you live. Anyone who can reach the port
  can claim any name: use it on networks you trust.
- The agent works when `LLM_GATEWAY_URL` + `LLM_API_KEY` (or `ANTHROPIC_API_KEY`) are set in the
  environment you start it from.
- Needs Node 22.12+, ffmpeg + ffprobe with libx264, Python 3.11+ (Pillow for titles when ffmpeg
  has no `drawtext`, as with Homebrew's) and PostgreSQL. `--check` names the fix for each.
- Ctrl-C (or `kill <pid of ocl>`) stops it cleanly.

## Files and environment

| What | Where |
| --- | --- |
| Settings and keys | `~/.config/orb-cut-lite/config.json` (`OCL_CONFIG_DIR` overrides) |
| Local editor data | see `ocl serve` above |
| Server | `--url`, `ORB_CUT_LITE_URL` |
| Key | `ORB_CUT_LITE_KEY` |
| Dev identity (local servers) | `--as EMAIL`, `ORB_CUT_LITE_AS` |
| Browser | `$BROWSER`; `OCL_NO_OPEN=1` never opens one |
| Renderer tools | `OCL_PYTHON`, `ORB_FFMPEG` (the Homebrew wrappers pin both) |

## Development

```sh
npx tsx cli/bin.ts --help                 # run from source
npx vitest run tests/cli                  # tests (a mock server; no network)
npx tsc --noEmit -p cli/tsconfig.json
node packaging/build.mjs --out /tmp/ocl   # the installable tree (see packaging/README.md)
```
