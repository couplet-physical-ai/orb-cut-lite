# `ocl`: Orb Cut Lite from the terminal and from agents

`orb-cut-lite` (also installed as `ocl`) does everything the editor does, from a shell or an
agent: cuts, media (uploads, imports, downloads), every timeline edit, titles, scenes, frames and
storyboards, exports, versions and undo, sharing, the cut's own agent. It talks to the hosted
editor at `https://orb-cut-lite.apps.exowatt.com` with your personal key, and runs the whole editor
on your machine with `ocl serve`.

Agents: `ocl guide` prints the agent guide (workflow, recipes, the time grammar and refs);
`ocl --help` lists every command; `ocl <command> --help` shows its arguments, every flag with its
type and choices, examples and the JSON it prints. The full reference is
[docs/reference/cli.md](../docs/reference/cli.md).

## Install

```sh
curl -fsSL https://orb-cut-lite.apps.exowatt.com/install.sh | sh
```

On a Mac with Homebrew that taps `exowatt-physicalai/orb` and installs the `orb-cut-lite` formula
(Node, ffmpeg, Python 3.14 and Pillow come with it). Elsewhere it unpacks the release into
`~/.local/share/orb-cut-lite` and links `~/.local/bin/ocl`. By hand with Homebrew:

```sh
export HOMEBREW_GITHUB_API_TOKEN="$(gh auth token)"   # the release is private
brew tap exowatt-physicalai/orb https://github.com/Exowatt-PhysicalAI/homebrew-orb.git
brew install exowatt-physicalai/orb/orb-cut-lite
```

The hosted app and the release feed are reachable only on the Exowatt network (office or VPN).

## Sign in

Make a personal key at `<server>/settings/keys`, then either keep it in the environment (agents,
CI) or save it once:

```sh
export OCL_KEY=ocl_…          # agents and scripts: nothing else to do
ocl login                     # people: prompts for the key (not echoed) on a terminal
pbpaste | ocl login           # or pipe it; with OCL_KEY set, `ocl login` saves that one
ocl whoami
ocl logout                    # forget it here (revoke it on the keys page to kill it)
```

`ocl login` never prompts without a terminal. The key is checked (`GET /api/me`) and saved in
`~/.config/orb-cut-lite/config.json` (mode 0600 in a 0700 directory; `$XDG_CONFIG_HOME` and
`OCL_CONFIG_DIR` are honoured), never in the macOS keychain, never printed. Keys are never flags
(argv shows in `ps`).

Which server and which key, first match wins:

| | Order |
| --- | --- |
| Server | `--url` > `OCL_URL` > `ORB_CUT_LITE_URL` > `ocl login --default` > the hosted app |
| Key | `OCL_KEY` > `ORB_CUT_LITE_KEY` > the key saved for that server |
| Dev identity (local servers) | `--as EMAIL` (wins over keys) > `OCL_AS` > `ORB_CUT_LITE_AS` > the `ocl serve` user |
| Cut, when a command's CUT is left out | CUT / `--cut` > `OCL_CUT` > `ocl use` |

## The command tree

Every capability of the app is one command, generated from the registry the MCP tools come from
(`shared/capabilities`), so the CLI and MCP never drift: each command is one MCP `tools/call`
with the same input. `[CUT]` may be left out when a current cut is set (`ocl use CUT` or
`OCL_CUT`). Short aliases (v0.1 names) in parentheses.

| Group | Commands |
| --- | --- |
| You | `whoami` · `key ls` (`keys`) · `key revoke KEY` |
| Cuts | `cut ls [QUERY]` (`ls`) · `cut show [CUT]` (`show`) · `cut new NAME` (`new`) · `cut update [CUT]` (`rename`) · `cut rm CUT` |
| Timeline | `edit [CUT] <op> …` · `edit [CUT] OPS.json\|-` · `undo [CUT]` · `redo [CUT]` · `doc get [CUT]` · `doc put [CUT] FILE\|-` |
| Look | `frame [CUT] TIME` · `storyboard [CUT]` (`board`) · `who [CUT]` |
| Versions | `version ls [CUT]` (`versions`) · `version show [CUT] N` · `version save [CUT] -m TEXT` (`save`) · `version restore [CUT] N` (`restore`) · `activity [CUT]` (`log`) · `chat [CUT]` |
| Sharing | `share [CUT]` · `share add [CUT] EMAIL…` · `share access [CUT] edit\|view\|none` · `share rm [CUT] EMAIL…` · `people [QUERY]` |
| Media | `media ls [CUT]` (`media`) · `media show [CUT] MEDIA` · `media upload [CUT] FILE…` (`upload`) · `media import [CUT] URL` (`import`) · `media rename [CUT] MEDIA NAME` · `media rm [CUT] MEDIA` · `media download [CUT] MEDIA` · `media frame [CUT] MEDIA --at T…` |
| Exports | `render new [CUT]` (`export`, `render`) · `render show RENDER` · `render ls [CUT]` (`renders`) · `render cancel RENDER` · `render download RENDER` |
| The cut's agent | `ask [CUT] PROMPT\|-` · `agent ls [CUT]` (`runs`) · `agent show RUN` · `agent cancel RUN` · `agent revert RUN` |
| This CLI | `login` · `logout` · `use [CUT]` · `open [CUT]` · `redo [CUT]` · `mcp` · `tools` · `call TOOL '{…}'` · `guide` · `serve` · `help [COMMAND]` |

Refs are typed as you see them; the server resolves them: a cut is an id, an 8+ character id
prefix, its editor link or its exact name; clips are `c_…` ids, names, `V1@2s` (the clip on V1 at
2 s), `V1#3`; tracks `V1`, `Titles`, `#2`; scenes/markers by name, `#n`, `@<time>`; media by id or
file name. Times: frames (`90`), `3s`, `1.5s`, `45f`, `0:02` (M:SS), `0:02;15` (M:SS;FF),
`00:00:02:15`, anchors `clip:Intro:end+0.5s`, `scene:#2`, `marker:Beat`, `end`, `playhead`.

## How flags work

Every input field is a flag, derived from the field's type (`shared/capabilities/cli.ts`), so
`ocl <command> --help` always matches what is parsed:

| Field type | On the command line |
| --- | --- |
| text | `--name "Launch teaser"`; fields that allow it read files: `--prompt @brief.md`, `--description @-` (stdin); `@@x` is a literal `@x` |
| number | `--width 640` (checked) |
| time / position | `--at 2s`, `--by -1f` (digits are frames: `--at 90`; values may start with `-`) |
| choice | `--preset lower-third`, `--position top-right` (`-` stands for `_`; a typo names the nearest choice) |
| switch | `--ripple`, `--no-ripple` |
| nullable | `--no-color` sends null (clears it) |
| list | repeatable: `--tracks V1 --tracks A1`, a comma list `--tracks V1,A1` (see below), or one JSON array `--clips '["Hello, world", "c_ab12"]'` |
| object / list of objects | JSON: `--style '{"size":72}'`, `@file.json`, `-`; each scalar property is also a flag: `--style-size 72 --style-color '#FFD000'`, `--transform-x 0.85` (short: `--x 0.85 --y 0.15`) |

Comma lists work in every list value, flag or positional word (`--tracks A1,V1`,
`ocl edit ripple-delete c_ab12,c_cd34`, `ocl share add ada@exowatt.com,bo@exowatt.com`). What a
comma means is decided per field from its item type (`CommaRule` in
`shared/capabilities/cli.ts`; each list flag's `--help` says which):

| List of | A comma |
| --- | --- |
| track refs, emails, ids, numbers, choices | always separates: `--tracks A1,V1`, `--emails ada@exowatt.com,bo@exowatt.com` |
| times and positions | separates (`--at 1s,3s,0:04;15`; times never hold a comma), except inside an anchor's name: a piece that is not a time stays with the one before, so `--at "clip:Hello, world,5s"` is the anchor `clip:Hello, world` and `5s` |
| clip, scene, chapter and marker refs | separates (`--clips c_ab12,V1@2s`, `--markers Beat,Drop`), unless the whole value is the exact name of one in the cut: names and title texts may hold commas, so `--clips "Hello, world"` still names the title “Hello, world”. The CLI reads the cut once to tell, and only when a piece is not an id or a ref pattern (`c_…`, `#2`, `@0:12`, `V1@2s`, `V1#3`). To mix such a name with other refs in one flag, repeat the flag or use the JSON array. |
| free text (none today) | never separates: one value per flag |

So `ocl edit set-clip "Hello, world" --volume 0.5` is one clip when the cut has a clip or title
of that name, and `ocl edit delete Intro,Outro` is two clips (no clip is called “Intro,Outro”).

Positionals are another way to give fields; words are matched by what they look like (an
existing file, an email, a URL, a time, a choice), so an optional CUT can be left out:
`ocl frame 2s`, `ocl upload a.mp4 b.png`, `ocl share add ada@exowatt.com`. A trailing free-text
argument takes the remaining words (`ocl new Q4 recap`, `ocl ask CUT tighten the intro`); quote
to be sure. Global flags go anywhere: `--json`, `--url`, `--as`, `--yes/-y`, `--quiet/-q`,
`--help/-h`, `--version/-v`. Commands that can wait take `--wait` and `--timeout SECONDS`; list
commands take `--full` (`--wide`: no cell cut short on a terminal; pipes always get every character).

Flags and JSON ops are the same fields: `--fade-in` is `fade_in`, `--at` is `start`,
`--style-color` is `style.color`. `ocl edit <op> --help` marks each flag's `[JSON name]` and shows
its first example as the JSON op it sends, ready for an `--ops` file.

## Editing

One op from flags (`ocl edit --help` lists all of them; `ocl edit <op> --help` shows one):

```sh
ocl use "Launch teaser"
ocl edit add-clip ./logo.png --position top-right --scale 0.15 --at 2s --duration 3s --track V2   # uploaded first
ocl edit add-clip music.wav --track A1 --at 0 --end end --target-lufs -16   # a music bed at -16 LUFS
ocl edit title "Hello" --preset lower-third --subtitle "Exowatt" --at 0.5s
ocl edit trim Intro --duration 8s --ripple
ocl edit ripple-delete c_ab12 V1@0:12
ocl edit set-clip Intro --fade-out 0.5s --gain-db -6
ocl edit set-clip Logo --x 0.85 --y 0.15 --scale 0.2    # or --position bottom-right --margin 0.06
ocl edit transition c_cd34 --kind crossfade --duration 0.5s
ocl edit split 4s                      # every track
ocl edit add-scene 0s 8s --name "Cold open"
ocl undo                               # your last batch (--batch ID for another); again: the one before
ocl redo                               # undo your newest undo
```

Op names are the `cut_edit` ops in kebab case (`add-clip`, `set-clip`, `split-scene`, …) plus
editor verbs, each an op with some fields set (`ocl edit --help` lists them under Shortcuts with
what they set): `ripple-delete` (= delete ripple:true), `lift` (= delete ripple:false), `insert`
(= add_clip mode:insert, pushes later clips right), `overwrite` (= add_clip mode:overwrite),
`append` (= add_clip start:append), `blade` (= split), `nudge` (= move), `crossfade` and
`dip-black` (= transition kind:…). A media argument that is a local file (`./a.mp4`, `/x/y.png`, `~/z.mov`,
or a file here when the bin has no media of that name) is uploaded, processed and placed by id.

A batch (atomic: all or nothing, one change under your name, one undo):

```sh
cat > ops.json <<'EOF'
[{"op": "add_clip", "media": "clip.mp4", "start": 0},
 {"op": "title", "text": "Hello", "start": "0s", "duration": "2s"},
 {"op": "trim", "clip": "clip.mp4", "duration": "8s", "ripple": true}]
EOF
ocl edit --ops @ops.json --dry-run    # describe the result, write nothing
ocl edit ops.json                     # (v0.1 form; also: ocl edit CUT ops.json, … | ocl edit -)
```

The whole document: `ocl doc get -o cut.json`, edit it, `ocl doc put cut.json --base-version N`
(refused with `conflict`, exit 5, when someone changed the cut meanwhile: the cut as it is now is
saved as `cut.vM.json` and the error prints the exact `ocl doc put cut.vM.json --base-version M`
to run once your change is redone in it). `ocl doc get --json` prints the doc and writes no file
unless `-o` says where.

## Bytes: uploads, downloads, images

Bytes never go through MCP: commands get a short-lived signed URL from the server and move the
bytes directly.

- `ocl upload [CUT] FILE…` checks every file first, then streams each one to its signed URL with
  the exact `content-length` (never read into memory; a progress bar on a terminal), retries
  `busy` after its Retry-After, and with `--wait` waits until each is processed.
  `--url-only --name N --size BYTES` prints the signed URL for an upload you do yourself.
- `ocl export`, `ocl render download RENDER`, `ocl media download MEDIA [--part proxy|poster]`
  save the file (`-o FILE`, a directory, or `-o -` for stdout; existing files need `--force`);
  `--url-only` prints the signed URL instead (it needs no key; keep it private).
- `ocl frame`, `ocl storyboard`, `ocl media frame`, `ocl media show --poster` write images to
  `-o` (default names like `frame-60.jpg`, `storyboard-<cut>.jpg`, numbered when several).
- `ocl import [CUT] URL` has the server fetch a public https URL; `--data @logo.b64` sends small
  files inline.

`ocl export` queues the render, follows its progress, downloads the MP4 and prints its path;
`--no-wait` only queues it. Ctrl-C while it waits cancels the render (and `ocl ask --wait`
cancels the run).

## Output, errors and exit codes

- Results go to stdout; progress, notes and errors to stderr. Progress, spinners and colour only
  on a terminal (`NO_COLOR` turns colour off), never with `--json` or `--quiet`.
- `--json` prints exactly the tool's structured output: ONE JSON document on stdout for every
  outcome, failures included (a failed export is `{"error": {…, "details": {"render": {…}}}}`;
  fields are only ever added). Lists are keyed by resource: `{"cuts": […], "next_cursor": …}`. The CLI adds `file` /
  `files` where it saved something; `ocl upload --json` prints `{"uploads": [{"file", "media"}]}`;
  `ocl export --json` prints `{"render", "file", "name", "size"}`. Every command's `--help` ends
  with the keys its `--json` prints; the render commands (`export`, `render show|new|ls|cancel|download`)
  also list the render's fields from the registry: `id`, `status`, `preset`, `chapter`, `start`/`end`
  (the range, frames), `duration_frames`, `size`, `audio_levels {lufs, peak_db, mean_db}` (the mix's
  measured loudness), `watch_url`, `by`, `created_at`, `finished_at`, …
- Errors: `ocl: <message>` and `Hint: <what to do next>` on stderr, then what the error's details
  list (each problem of a batch, candidates, the clips that use media, …); with `--json` also
  `{"error": {"code", "message", "hint", "status", "details", "retry_after"}}` on stdout. The
  server speaks MCP; the CLI says it in commands and flags (`share_get` -> `ocl share`,
  `force: true` -> `--force`, `base_version` -> `--base-version`), generated from the registry.
  `ocl call` shows the server's own words.
- The exit code follows the innermost error code: a batch refused for one reason exits like that
  reason (`ocl edit split 1.5` and `ocl frame 1.5` both exit 2, `bad_time`).
- Nothing is interactive without a terminal: destructive commands (`cut rm`, `share rm`,
  `media rm`, `version restore`, `agent revert`, `key revoke`) ask on a terminal and need `--yes`
  otherwise. Browsers open only on a terminal (`OCL_NO_OPEN=1` never).

| Exit | Meaning |
| --- | --- |
| 0 | ok |
| 1 | unexpected (a server error or a bug): report it |
| 2 | usage or input: fix the command (unknown flag, bad JSON, bad time, missing argument, `--yes` needed) |
| 3 | not found, or a name matches several (`details.candidates`) |
| 4 | not signed in, or your role is too low |
| 5 | the state refuses it: stale version, invalid edit, media in use |
| 6 | a size, type or storage limit |
| 7 | busy or unreachable: retry later (also: off the network/VPN, the sign-in page answered) |
| 8 | `--wait` gave up (`--timeout`) while the job goes on |
| 130 | cancelled (Ctrl-C) |

## Anything else: `ocl tools`, `ocl call`

`ocl tools` lists the server's MCP tools and marks the ones this `ocl` has no command for (a
newer server). `ocl call TOOL '<json>'` (or `@file`, or `-`) calls any of them with raw
arguments and prints its output, with the same errors and exit codes. On a terminal `ocl` says
once when the server's registry is newer than its own.

```sh
ocl call cut_get '{"cut": "Launch teaser", "detail": "summary"}' --json
ocl call cut_storyboard '{"cut": "Launch teaser", "per": "scene"}' -o board.jpg
```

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
| Settings, keys, the current cut per server | `~/.config/orb-cut-lite/config.json` (`OCL_CONFIG_DIR` overrides) |
| Server | `--url`, `OCL_URL`, `ORB_CUT_LITE_URL` |
| Key | `OCL_KEY`, `ORB_CUT_LITE_KEY` |
| Current cut | `OCL_CUT`, `ocl use` |
| Dev identity (local servers) | `--as EMAIL`, `OCL_AS`, `ORB_CUT_LITE_AS` |
| Browser | `$BROWSER`; `OCL_NO_OPEN=1` never opens one |
| Agent guide | `<install>/docs/agents.md` (`ocl guide`, `ocl guide --path`) |
| Local editor data | see `ocl serve` above |
| Renderer tools | `OCL_PYTHON`, `ORB_FFMPEG` (the Homebrew wrappers pin both) |

Every request carries `x-ocl-client: ocl/<version>`: the server records CLI changes as
"(via CLI)" in the activity feed.

## Development

```sh
npx tsx cli/bin.ts --help                 # run from source
npx vitest run tests/cli                  # tests: a mock server generated from the registry (no network)
npx tsc --noEmit -p cli/tsconfig.json
node packaging/build.mjs --out /tmp/ocl   # the installable tree (see packaging/README.md)
```

Layout: `main.ts` finds the command (generated ones from `shared/capabilities/cli.ts`
`commandSpecs` / `opCommandSpecs`, local ones from `local-commands.ts` + `commands/`), `argv.ts`
parses, `positionals.ts` matches words to arguments, `values.ts` types values, `run.ts` builds the
input and runs it (transfers, waiting, images), `edit.ts` is the `ocl edit` sugar, `mcp.ts` the MCP
client, `transfer.ts` the signed-URL byte movers, `help.ts` the generated help, `present.ts` the
human output. Tests: `tests/cli/mock-mcp.ts` answers every registry tool, validating inputs and
outputs with the registry's schemas; `tests/cli/examples.test.ts` runs every CLI example in the
registry against it.
