# The command line

`ocl` (also installed as `orb-cut-lite`) does from a terminal everything the editor does: cuts,
media in and out, every timeline edit, frames and storyboards, exports, versions, undo, sharing
and the in-app agent. Each command is one call to the matching [MCP tool](reference/mcp.md), so
the CLI, MCP clients and the editor share the same rules, roles, refs, times and errors. It is
built for scripts and shell agents as much as for people: `--json` output, stable exit codes, no
prompts without a terminal.

Every command, flag and exit code: [CLI reference](reference/cli.md). Recipes:
[agent guide](agents.md#recipes).

## Install

On the Exowatt network or VPN:

```sh
curl -fsSL https://orb-cut-lite.apps.exowatt.com/install.sh | sh
```

- On a Mac with Homebrew the installer taps `exowatt-physicalai/orb` and installs the
  `orb-cut-lite` formula (Node, ffmpeg, Python and Pillow come with it). The release is private,
  so `gh` must be signed in (`gh auth login`). By hand:
  `HOMEBREW_GITHUB_API_TOKEN=$(gh auth token) brew install exowatt-physicalai/orb/orb-cut-lite`.
- Elsewhere it unpacks the release into `~/.local/share/orb-cut-lite`, links `~/.local/bin/ocl`
  and tells you which of Node 22.12+, ffmpeg and Python 3.11+ to install.
- Re-run it to upgrade; `... | sh -s -- --uninstall` removes it (your settings and media stay).

## Sign in

```sh
ocl login      # opens Settings > Keys: create a key, paste it (not echoed)
ocl whoami
ocl logout     # forget it here (revoke it on the keys page to kill it)
```

The key is checked and saved in `~/.config/orb-cut-lite/config.json` (mode 0600). Keys are never
flags, so they never show in `ps`. In CI and agent shells, set the environment instead:

| Variable | What |
| --- | --- |
| `OCL_KEY` (or `ORB_CUT_LITE_KEY`) | the personal key; wins over the saved one |
| `OCL_URL` (or `ORB_CUT_LITE_URL`) | the server, such as a local `ocl serve`; `--url` wins |
| `OCL_CUT` | the cut for commands that leave it out |
| `OCL_AS` (or `ORB_CUT_LITE_AS`) | a dev identity on a local server (`--as`) |
| `OCL_NO_OPEN=1` | never open a browser |
| `NO_COLOR` | no colour |

## The shape of a command

```sh
ocl ls                                     # your cuts
ocl use "Launch teaser"                    # the current cut from now on
ocl show                                   # its timeline: tracks, clips with ids and times
ocl upload intro.mp4 logo.png --wait       # into the bin, streamed
ocl edit add-clip intro.mp4 --track V1 --at 0 --duration 8s
ocl edit title "Hello" --preset lower-third --at 0.5s
ocl storyboard -o board.jpg                # look at the result
ocl export --final -o teaser.mp4
ocl export --master -o teaser-master.mp4   # upload quality for X / YouTube
ocl undo                                   # your last batch, if you change your mind
```

- Commands are `ocl <resource> <verb>`, with short forms for the common ones: `ocl ls`,
  `ocl show`, `ocl new`, `ocl upload`, `ocl import`, `ocl export`, `ocl frame`, `ocl versions`.
- CUT is a cut id, a unique id prefix, an editor URL or the cut's exact name. Leave it out and
  the CLI takes `--cut`, then `OCL_CUT`, then `ocl use`.
- Every tool field is a flag (`fade_in` is `--fade-in`); lists repeat the flag or take commas
  (`--tracks V1,A1`, `--at 1s,3s`; an exact clip, scene or marker name with a comma stays whole);
  objects are JSON; `@file` reads a value from a file and `@-` from stdin.
- Times are frames or strings: `2s`, `0:02;15`, `clip:Intro:end`
  ([the grammar](reference/errors.md#times)).

## Editing

`ocl edit` sends [edit ops](reference/ops.md) through `cut_edit`. One op from flags, or a batch
from a file or stdin:

```sh
ocl edit trim Intro --duration 8s --ripple
ocl edit ripple-delete c_ab12 V1@0:12
ocl edit set-clip Intro --fade-out 0.5s --volume 0.8
ocl edit nudge Intro --by=-1f
ocl edit --ops @ops.json --dry-run
echo '[{"op": "split", "at": "4s"}]' | ocl edit -
```

A batch is atomic and lands as one change everyone sees. `--dry-run` checks it and describes the
result without writing; `--idempotency-key` makes a retry safe; `ocl undo` reverts your last
batch (or `--batch ID`). When `add-clip` names a local file that is not in the bin yet, the CLI
uploads it first.

## Output and exit codes

- Human output is one line, or a table for lists.
- `--json` prints exactly the tool's result (`structuredContent`), one JSON document on stdout;
  an error prints `{"error": {…}}` on stdout and the message on stderr.
- Commands that delete or replace (`cut rm`, `media rm`, `share rm`, `version restore`,
  `agent revert`, `key revoke`) ask on a terminal and need `--yes` in scripts.
- Exit codes: 0 ok, 1 unexpected, 2 bad input, 3 not found or ambiguous, 4 not signed in or
  role too low, 5 refused by the state (stale version, invalid edit), 6 a limit, 7 busy or
  unreachable (retry), 8 `--wait` gave up while the job goes on, 130 Ctrl-C.

## Anything else

```sh
ocl tools                                                   # every tool on the server
ocl call cut_get '{"cut": "Launch teaser", "detail": "summary"}'
ocl mcp                                                     # MCP config for phi / Claude Code
ocl guide                                                   # the agent guide, in the terminal
```

`ocl call` reaches any tool by name, including ones newer than your `ocl`.

## The editor on your machine

`ocl serve` runs the whole editor locally against native PostgreSQL (never Docker):

```sh
brew install postgresql@17 && brew services start postgresql@17   # once
ocl serve --check     # what this machine has and lacks
ocl serve             # http://127.0.0.1:8790
```

The CLI talks to it without a key: `ocl --url http://127.0.0.1:8790 ls`. Details (database,
data folder, `--lan`, the agent's model settings) are in the
[CLI README](https://github.com/couplet-physical-ai/orb-cut-lite/blob/main/cli/README.md).
