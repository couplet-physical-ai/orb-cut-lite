# Use Orb Cut Lite from your agent

This guide is for people who point an agent at Orb Cut Lite: phi, Claude Code, any MCP client,
or a shell agent that runs `ocl`. `ocl guide` prints it. The exact inputs, outputs and flags of
every tool and command are in the reference: [MCP tools](reference/mcp.md),
[Edit ops](reference/ops.md), [CLI](reference/cli.md),
[Errors, times and refs](reference/errors.md).

## What Orb Cut Lite is

Orb Cut Lite is Exowatt's collaborative video editor. A cut is one timeline (tracks of clips,
titles, scenes, chapters and markers, at a whole number of frames per second) that people in
the browser and agents edit at the same time. Everything an agent can do in the editor it can
do through MCP or `ocl`: create cuts, upload and import media, place clips and titles, trim,
move, split, fade, add transitions, mark scenes and chapters, look at frames, export MP4s,
download files, share, restore versions and undo. Edits land live in everyone's editor, under
the name of the person whose key the agent uses.

## Connect

### Get a personal key

1. Open <https://orb-cut-lite.apps.exowatt.com/settings/keys> in a browser (Exowatt SSO).
2. Under New key, name it after what will use it ("phi on my laptop") and click Create key.
3. Copy the key (`ocl_…`). It is shown once.

A key acts as you, with your role on each cut. Keep it in an environment variable (the examples
use `OCL_KEY`), never in a file you share, a command line or a chat. Revoke it on the same page
when you no longer need it. A key cannot create or revoke keys, and you can have 25 at once.

### MCP

The server is `https://orb-cut-lite.apps.exowatt.com/mcp`: stateless Streamable HTTP, one
`POST` per call, with the header `Authorization: Bearer <your key>`. It works from the Exowatt
network or VPN.

phi: add it to `~/.pi/agent/mcp.json` (the key comes from the environment), then run `/reload`
in an open session.

```json
{
  "mcpServers": {
    "orb-cut-lite": {
      "url": "https://orb-cut-lite.apps.exowatt.com/mcp",
      "headers": { "Authorization": "Bearer ${OCL_KEY}" },
      "description": "Edit Orb Cut Lite video cuts: timeline, media, frames, exports"
    }
  }
}
```

The same from a shell:

```sh
export OCL_KEY=ocl_your_key
phi mcp add orb-cut-lite --url https://orb-cut-lite.apps.exowatt.com/mcp \
  --bearer-token-env-var OCL_KEY
phi mcp list
```

phi reaches MCP tools through codemode by default; add `"exposure": "deferred"` (tools load on
search) or `"exposure": "direct"` (all 43 tools declared to the model) to the entry if you want
the model to call them as tools.

Claude Code (`--scope user` makes it available in every project):

```sh
claude mcp add --transport http orb-cut-lite https://orb-cut-lite.apps.exowatt.com/mcp \
  --header "Authorization: Bearer $OCL_KEY" --scope user
```

That stores the key in Claude Code's config. To keep it in the environment instead, put the
JSON above (without `description`) in the project's `.mcp.json`; Claude Code expands
`${OCL_KEY}` when it starts.

Any other MCP client: an HTTP (Streamable HTTP) server at that URL with that header. There is
no OAuth and no session. Check the connection with the `whoami` tool, then ask your agent to
"list my Orb Cut Lite cuts".

### The command line

```sh
# macOS with Homebrew (the release is private: gh must be signed in)
HOMEBREW_GITHUB_API_TOKEN=$(gh auth token) brew install exowatt-physicalai/orb/orb-cut-lite
# anywhere (macOS, Linux); re-run to upgrade
curl -fsSL https://orb-cut-lite.apps.exowatt.com/install.sh | sh
ocl login           # paste the key when asked; it is saved for this server
ocl whoami
```

For an agent, set the environment instead of logging in: `OCL_KEY` (the key, wins over the
saved one), `OCL_URL` (another server, such as a local `ocl serve`), and optionally `OCL_CUT`
(the cut when a command leaves it out). Keys are never flags, so they never show in `ps`.

`ocl use "Launch teaser"` sets the current cut for later commands. `--json` prints the result
as JSON; nothing prompts when there is no terminal. See [The command line](cli.md).

## The mental model

- **Cut**: one video edit with a name, an owner, members and a timeline. You reach it by id,
  unique id prefix, editor URL or exact name (`"Launch teaser"`). Its editor link is
  `https://orb-cut-lite.apps.exowatt.com/c/<id>`.
- **Timeline document** (`orb-cut/1`): the cut's format (fps, width, height, background),
  tracks, clips, scenes, chapters and markers. `cut_get` shows it as text plus data;
  `cut_doc_get` gives the raw JSON.
- **Tracks** are `video` (V1, V2), `overlay` (Titles) or `audio` (A1). A new cut has V1, V2,
  Titles and A1. In `cut_get` order, track 1 is the bottom of the picture: V2 draws over V1 and
  Titles over both. Tracks can be muted, hidden or locked; locked tracks are never edited.
- **Clips** sit on a track over `[start, end)`: the end frame is not part of the clip. A media
  clip plays its source from `in` to `out` at `speed`; it has `volume` (or say `gain_db` /
  `target_lufs`), `opacity`, `fit` (`cover`, `contain`, `fill`), `fade_in`, `fade_out` and a
  transition into it (`crossfade` or `dip_black`) from the clip before it. Other clips are
  titles and solid colours.
- **Placement**: every visual clip (video, image, solid, title) may have a `transform`
  `{x, y, scale}`: `x`/`y` is where the layer's centre sits as a fraction of the frame (0..1,
  default 0.5/0.5) and `scale` multiplies its fitted size (0.05..4, default 1). Easier: say
  `position` (`top_left`, `top`, `top_right`, `left`, `center`, `right`, `bottom_left`,
  `bottom`, `bottom_right`), optionally `margin` (a fraction of the frame's short side, default
  0.04) and `scale`, and the server works out x/y. The editor preview and the export draw it
  the same way. No transform = the full frame, as before.
- **Titles** are clips with `text`, an optional `subtitle`, a look (`align`: `center`,
  `lower_third`, `top`) and a `style` (`color`, `bg` box, `size` in px at 1080 lines). The
  `preset` field gives the editor's presets: `title`, `lower_third`, `caption`. `position` /
  `scale` move the title's block anywhere. A new title never replaces another one: when its
  track is busy then it goes on the next free overlay track (`placement: "overwrite"` replaces).
- **Scenes** are named ranges of the timeline; **chapters** group consecutive scenes;
  **markers** are named frames. Exports can be one chapter.
- **Frames and fps**: every position is a whole number of frames at the cut's fps (30, 24, 25
  or 60; fixed once the cut has clips). You may write times as strings and the server turns
  them into frames.
- **Times**: `90` (frames), `"45f"`, `"3s"`, `"1.5s"`, `"1m30s"`, `"0:02"` (M:SS, what the
  server prints), `"0:02;15"` (2 s 15 f), `"00:00:02:15"` (timecode). `"1.5"` is refused: write
  `"1.5s"`. Offsets (`by`) may be negative: `"-6f"`. Positions also take `"start"`, `"end"`
  (the cut's end), `"append"`, `"playhead"`, and anchors such as `"clip:Intro:end"`,
  `"scene:#2"`, `"marker:Beat + 12f"`. Everything the server answers comes as frames and as one
  label format, `M:SS;FF` (`"0:19;07"` = 19 s 7 f, `"0:02"` on whole seconds, `H:MM:SS;FF` past
  an hour), which you can send back as is; lengths read like `"26.5 s"`.
- **Refs**: clips by id (`c_…`), name, title text, media name, `"V1@2s"` (the clip on V1 at
  2 s) or `"V1#3"` (the third clip on V1); tracks by id or name (`"V1"`, `"Titles"`); scenes,
  chapters and markers by id, name, `"#2"` or `"@0:12"`. A name that matches several things is
  `ambiguous_ref` with the candidates.
- **Who can open a new cut**: everyone at Exowatt with the link can edit it (general access
  `edit`, the default). Pass `general_access: "view"` or `"none"` to `cut_create`, or change it
  later with `share_set`.
- **Roles**: owner, editor, viewer. Viewers read, look and ask the in-app agent questions;
  editors edit, upload, export and add people; the owner also removes people, sets general
  access, hands the cut over and archives it. Your agent has your role, never more.
- **Live collaboration**: there is no save. Every write lands in the live timeline at once and
  everyone in the cut sees it, with your name and "(via MCP)" or "(via CLI)" in the activity
  feed. `cut_presence` shows who is in the cut and where their playheads are.
- **You show up in the cut**: every call you make on an existing cut (except `cut_delete`) puts
  your agent in it for the people watching, as "Felipe's agent · phi on my laptop" (your key's
  name; "via MCP" / "via CLI" without one) with your face and an agent badge, in its own colour.
  Its playhead sits where you last worked: the first frame your last edit changed, or the frame
  you looked at with `cut_frame` / `cut_storyboard`; the clips your last edit touched are
  outlined. It leaves about 25 s after your last call, and at once when you revoke the key. Name
  your keys after the agent or machine (`POST /api/keys` `name`) so people can tell them apart.

## Look before you edit

1. `cut_list` (`ocl ls`) to find the cut; `media_list` (`ocl media ls`) for its bin.
2. `cut_get` (`ocl show`) for the timeline with ids and times. `detail: "summary"` is cheap;
   `from`, `to` and `tracks` narrow it.
3. `cut_storyboard` (`ocl storyboard`) for one image with a labelled grid of frames: evenly
   spaced (`count`), at given times (`at`), or one per clip, scene, chapter or marker (`per`).
   It is the cheapest way to see a whole edit.
4. `cut_frame` (`ocl frame`) for one frame exactly as an export draws it.
5. `media_frame` (`ocl media frame`) for frames of a source file, to choose `in` points before
   you place it.

After an edit, look again: a storyboard or a frame shows what changed far better than the text.

## Editing

`cut_edit` (`ocl edit`) takes a batch of 1 to 50 ops. They apply in order (each sees what the
earlier ones did) and atomically: if one fails, nothing is written and
`error.details.errors[].index` says which op and what to fix. A batch is one change in the
activity feed. The ops are in [Edit ops](reference/ops.md); the common ones are `add_clip`,
`title`, `trim`, `move`, `split`, `delete`, `set_clip`, `duplicate`, `transition`,
`add_scene`, `group_chapter`, `add_marker` and `set_sequence`.

- Give a new clip an `id` (`"c_intro"`) to refer to it later in the same batch.
- `dry_run: true` (`--dry-run`) validates the batch on the live timeline and describes the
  result without writing. Use it for anything big. The write with the same ops makes the same
  new ids as the dry run (tracks, clips, scenes, chapters, markers); if the cut may change in
  between, pass the dry run's `plan_id` to the write to keep them.
- `idempotency_key` makes a retry safe: the same key with the same arguments answers the first
  result instead of editing twice. Use a new UUID per intended change.
- Every write answers `changes`: each clip, track, scene, chapter and marker it touched, with
  its id and before -> after (`moved “hive-set.mp4” (c_hive) 0:14–0:21 -> 0:13;15–0:20;15`).
  Dry runs, `cut_undo`, `version_restore` and `version_get` (`since`) answer the same list, so
  you never have to diff `cut_get` yourself.
- Every write answers a `batch_id`. `cut_undo` (`ocl undo`) reverts one batch field by field,
  keeping what other people changed since; `batch: "last"` is your newest edit (undo it twice
  to step back two edits) and `batch: "redo"` redoes your last undo (`ocl redo`).
- When a batch fails for one reason the error's code is that reason (`bad_time`, `not_found`,
  `ambiguous_ref`, `not_in_cut`), with "Did you mean …" in the message; a mistake in an op's
  fields answers that op's whole field list.
- `version_save` (`ocl version save -m TEXT`) makes a named checkpoint before a risky change
  (always: even when nothing changed since the last version, your name is saved);
  `version_restore` goes back to any version.
- `sync_lock: true` makes ripple edits also shift scenes, markers and the other tracks.
- `ocl edit [CUT] <op> …` builds one op from flags (`ocl edit trim Intro --duration 8s
  --ripple`); `ocl edit --ops @batch.json` sends a batch.

## Media in and out

- **Upload a file**: `media_upload` declares it (`name`, `size`, `mime`; or several at once
  with `files`) and answers a signed URL per file. `PUT` the raw bytes to it with the returned
  `content-type` header and nothing else (the answer's `upload.curl` is a ready command). The
  URL is for this one file, expires in an hour and needs no key. Declaring the same name and
  size again before the bytes arrive answers the same pending item. Then `media_get` with
  `wait_seconds` until the status is `ready`. `ocl upload FILE…` does all of it, streamed.
- **Loudness**: media with sound carry `audio_levels` (integrated `lufs`, `peak_db`,
  `mean_db`). `add_clip` / `set_clip` take `target_lufs` (the server sets the volume that
  reaches it) or `gain_db` instead of a linear `volume` (0..16). Renders report their mix's
  `audio_levels` too (with `true_peak_db`, dBTP).
- **Master loudness** (the whole mix, for delivery): `set_sequence` with `loudness_lufs`
  (-30..-8; -14 for streaming and social, -16 podcasts, -23 broadcast) and `true_peak_db` (the
  ceiling, -9..0, default -1); `loudness_lufs: null` turns it off. Every export then masters the
  mix of what it exports (the whole cut, a range or a chapter) to that integrated loudness, with
  a true-peak limiter only when gain alone would peak over the ceiling, and checks it on the
  encoded file: the render's `audio_levels` shows what the MP4 measures. Off by default: the mix
  is exported as it is. `ocl edit set-sequence --loudness -14 --true-peak -1`
  (`--no-loudness` turns it off); `ocl show` says the target.
- **Import**: `media_import` with `url` (a public https URL; the server fetches it) or with
  `data` (base64, up to 6 MiB, with a `name`): logos, stills, short sounds you made.
- **Download**: `media_download` and `render_download` answer a signed GET URL that works for
  15 minutes without a key (Range requests work). `ocl media download` and
  `ocl render download` save the file.
- Signed URLs are credentials while they last: do not log, print or share them.

## Export

`render_create` (`ocl export`) queues an MP4 of the timeline as it is now: `preset` `preview`
(fast), `final` or `master` (an upload master for X or YouTube: full size and fps, the most bits,
the slowest; `ocl export --master`), the whole cut, a range (`start`, `end`) or one `chapter`
(only the media inside the range has to be ready). `wait_seconds` (up to 120 per call) waits;
call `render_get` to keep waiting. When it is `ready`, `render_download` gives the file and
`audio_levels` the mix's loudness. `ocl export` waits, shows progress and saves the file.

**Re-exports are cheap.** The server keeps each export's picture in short chunks and a later export
of the same cut renders only the chunks a change touched: after retiming a title, swapping one clip
or recolouring a lower third, export again without worrying about the cost. `reused_frames` on the
render (and "re-rendered 210 of 1891 frames" in its message) says how much came from earlier
exports. The audio is always mixed whole; a first export, or one after changing the cut's size,
fps or preset, renders everything.

## The in-app agent or direct edits

Every cut has its own agent, the Orb Agent, in the cut's shared chat. `agent_ask`
(`ocl ask`) hands it a task in plain words; it looks at frames and edits with your role, and
everyone in the cut sees the request, its steps and its reply. Use it for open-ended work
("tighten the intro and add a lower third for Ada"). For edits you can already describe
exactly, `cut_edit` is faster and predictable. Follow a run with `agent_run_get`, stop it with
`agent_run_cancel`, and undo all of its edits with `agent_run_revert`. One run per cut works at
a time (others queue); each person can have 3 queued or running.

## Working alongside people

- Read before you write: people may have changed the timeline since your last `cut_get`. Refs
  by name or `"V1@2s"` are resolved when your batch runs.
- `cut_presence` (`ocl who`) lists who is in the cut: people, the in-app agent and other people's
  agents (`via`, `client`, `doing`; yours has `this_key: true`). Avoid editing the clips someone
  has selected or is working on; leave them a version (`version_save`) instead of fighting.
- `"playhead"` and `"@selection"` mean your own (same email) editor in a browser, for a person
  who drives an agent next to the editor. Without an open editor they are `not_in_cut`.
- `cut_activity` (`ocl activity`) shows who changed what; your batches carry their `batch_id`.
- `cut_doc_put` replaces the whole timeline: always pass `base_version` from `cut_doc_get`.
  When the cut moved on, nothing is written and `conflict` hands you the current document.

## Errors

A failed call has `isError: true` and `structuredContent.error` with a `code`, a `message`,
a `hint` (the fix), `details` (field paths, valid values, nearest names, candidates) and
sometimes `retry_after`. `ocl` prints the message on stderr, the error JSON with `--json`, and
exits with a code you can branch on. All codes: [Errors](reference/errors.md).

| Code | What to do |
| --- | --- |
| `invalid_input` | fix the named field (`details.errors[].nearest` names the field you meant) |
| `bad_time` | write a time the grammar reads: `"1.5s"`, `"0:02;15"`, frames |
| `not_found` | use `details.nearest`, or list (`cut_list`, `media_list`, `cut_get`) |
| `ambiguous_ref` | pick an id from `details.candidates` |
| `invalid_edit` | fix op `details.errors[].index` and send the batch again |
| `forbidden` | your role is too low: `share_get` shows who can give you more |
| `conflict` | rebase on `details.doc` / `details.version` and retry |
| `media_not_ready` | `media_get` with `wait_seconds`, then retry |
| `busy`, `too_many_runs` | wait `retry_after` seconds, then retry |
| `unauthenticated` | the key is missing, mistyped or revoked |

Exit codes: 0 ok, 1 unexpected, 2 bad input, 3 not found, 4 denied, 5 refused by the state,
6 a limit, 7 retry later or unreachable, 8 `--wait` gave up while the job goes on, 130
cancelled with Ctrl-C.

## Limits

| Limit | Value |
| --- | --- |
| ops per batch | 50 |
| upload | 8 GiB per file; signed upload URL 1 hour |
| inline base64 import | 6 MiB decoded |
| URL import | 2 GiB, 10 minutes, public https only |
| download URL | 15 minutes |
| storyboard | 48 frames per image |
| waiting (`wait_seconds`) | 120 s per call; call again to keep waiting |
| in-app agent | 3 queued or running runs per person; 4,000-character prompts |
| request body | 9 MB |

## Recipes

Each recipe is shown as MCP calls (the `tools/call` name and arguments) and as `ocl` commands.
The cut is "Launch teaser" unless the recipe makes one; with `ocl use "Launch teaser"` the
commands leave it out.

### A 30-second highlight reel from four clips

Make the cut and upload the clips.

```json
{"name": "cut_create", "arguments": {"name": "Q3 highlights", "format": "1920x1080", "fps": 30}}
```

```json
{
  "name": "media_upload",
  "arguments": {
    "cut": "Q3 highlights",
    "name": "drone.mp4",
    "size": 48213302,
    "mime": "video/mp4"
  }
}
```

Run the answer's `upload.curl` (a `PUT` of the file to the signed URL), do the same for
`factory.mp4`, `team.mp4` and `sunset.mp4`, then wait for each to be ready:

```json
{
  "name": "media_get",
  "arguments": {"cut": "Q3 highlights", "media": "drone.mp4", "wait_seconds": 120}
}
```

Look into a file to pick where to start it:

```json
{
  "name": "media_frame",
  "arguments": {"cut": "Q3 highlights", "media": "drone.mp4", "at": ["2s", "4s", "8s"]}
}
```

Place four 7.5-second clips on V1 with half-second crossfades, a title and an end card, fades
at both ends. Each clip starts a few seconds into its file, so the crossfades use those frames
and the total stays 30 s. Check it with `dry_run`, then send it again without.

```json
{
  "name": "cut_edit",
  "arguments": {
    "cut": "Q3 highlights",
    "dry_run": true,
    "ops": [
      {"op": "add_clip", "media": "drone.mp4", "track": "V1", "start": 0, "in": "4s",
       "duration": "7.5s", "id": "c_1"},
      {"op": "add_clip", "media": "factory.mp4", "track": "V1", "start": "append", "in": "2s",
       "duration": "7.5s", "id": "c_2"},
      {"op": "add_clip", "media": "team.mp4", "track": "V1", "start": "append", "in": "3s",
       "duration": "7.5s", "id": "c_3"},
      {"op": "add_clip", "media": "sunset.mp4", "track": "V1", "start": "append", "in": "1s",
       "duration": "7.5s", "id": "c_4"},
      {"op": "transition", "clip": "c_2", "kind": "crossfade", "duration": "0.5s"},
      {"op": "transition", "clip": "c_3", "kind": "crossfade", "duration": "0.5s"},
      {"op": "transition", "clip": "c_4", "kind": "crossfade", "duration": "0.5s"},
      {"op": "title", "text": "Q3 at Exowatt", "preset": "title", "start": "0.5s",
       "duration": "3s"},
      {"op": "title", "text": "exowatt.com", "preset": "caption", "start": "end - 3s",
       "duration": "3s"},
      {"op": "set_clip", "clips": ["c_1"], "fade_in": "0.5s"},
      {"op": "set_clip", "clips": ["c_4"], "fade_out": "1s"}
    ]
  }
}
```

Look at it, then export it:

```json
{"name": "cut_storyboard", "arguments": {"cut": "Q3 highlights", "count": 12, "columns": 4}}
```

```json
{
  "name": "render_create",
  "arguments": {"cut": "Q3 highlights", "preset": "final", "wait_seconds": 120}
}
```

With `ocl`, save the `ops` array above as `reel.json`:

```sh
ocl new "Q3 highlights" --format 1920x1080 --fps 30 --use
ocl upload drone.mp4 factory.mp4 team.mp4 sunset.mp4 --wait
ocl media frame drone.mp4 --at 2s --at 4s --at 8s -o drone.jpg
ocl edit --ops @reel.json --dry-run
ocl edit --ops @reel.json
ocl storyboard -c 12 --columns 4 -o reel.jpg
ocl export --final -o q3-highlights.mp4
```

### A lower third at 0:12

A name and a role, boxed, at the bottom of the frame for 4 seconds, then a look at it.

```json
{
  "name": "cut_edit",
  "arguments": {
    "cut": "Launch teaser",
    "ops": [
      {"op": "title", "text": "Ada Lovelace", "subtitle": "Head of Software",
       "preset": "lower_third", "start": "0:12", "duration": "4s"}
    ]
  }
}
```

```json
{"name": "cut_frame", "arguments": {"cut": "Launch teaser", "at": "0:13", "width": 960}}
```

```sh
ocl edit title "Ada Lovelace" --subtitle "Head of Software" --preset lower-third \
  --at 0:12 --duration 4s
ocl frame 0:13 -w 960 -o lower-third.jpg
```

A second title over the same frames does not replace the first: it goes on the next free
overlay track (a new "Titles 2" when needed) and the answer says so. Send
`"placement": "overwrite"` to replace instead. When the box would sit on the black bars of a
letterboxed picture under it (a 16:9 clip in a square cut), the answer says that too.

### A logo in the top-right corner from 2 s to 5 s

Upload the logo once (media_upload, or let `ocl` do it), then place it on V2, over the picture
on V1, at 15 % of its fitted size in the top-right corner. `position` keeps a margin of 4 % of
the frame's short side; `margin` changes it.

```json
{
  "name": "cut_edit",
  "arguments": {
    "cut": "Launch teaser",
    "ops": [
      {"op": "add_clip", "media": "logo.png", "track": "V2", "start": "2s", "duration": "3s",
       "position": "top_right", "scale": 0.15}
    ]
  }
}
```

The answer says where it went ("top right, 15 %") and the clip's `transform` (`{x, y, scale}`)
is in `cut_get`. Move it later with `set_clip` (`position`, `scale`, or an exact `transform`;
`transform: null` puts it back to the full frame). `ocl` uploads a local file named in
`add-clip` by itself:

```sh
ocl edit add-clip ./logo.png --track V2 --at 2s --duration 3s --position top-right --scale 0.15
ocl frame 3s -o logo.jpg
```

A title moves the same way: `{"op": "title", "text": "Week one", "position": "top_left"}`
puts its block in the top-left corner (its `align` still picks the look).

### Trim every clip to 4 seconds and close the gaps

Read the clips on V1, then trim each one that is longer than 4 s, rippling so the next clip
follows. Clips are named by id, so the order of the trims does not matter.

```json
{"name": "cut_get", "arguments": {"cut": "Launch teaser", "tracks": ["V1"]}}
```

```json
{
  "name": "cut_edit",
  "arguments": {
    "cut": "Launch teaser",
    "ops": [
      {"op": "trim", "clip": "c_k3d9", "duration": "4s", "ripple": true},
      {"op": "trim", "clip": "c_p01x", "duration": "4s", "ripple": true},
      {"op": "trim", "clip": "c_q7ve", "duration": "4s", "ripple": true}
    ]
  }
}
```

The same in one pipe (120 frames is 4 s at 30 fps; use the cut's fps):

```sh
ocl show --tracks V1 --json \
  | jq '[.clips[] | select(.duration > 120)
         | {op: "trim", clip: .id, duration: "4s", ripple: true}]' \
  | ocl edit --dry-run -
```

Drop `--dry-run` to apply it.

### A chapter per scene

Make one scene per clip of V1, then one chapter per scene, named after it.

```json
{
  "name": "cut_edit",
  "arguments": {
    "cut": "Launch teaser",
    "ops": [{"op": "scenes_from_clips", "track": "V1", "replace": true}]
  }
}
```

```json
{"name": "cut_get", "arguments": {"cut": "Launch teaser", "detail": "summary"}}
```

```json
{
  "name": "cut_edit",
  "arguments": {
    "cut": "Launch teaser",
    "ops": [
      {"op": "group_chapter", "scenes": ["#1"], "name": "Opening"},
      {"op": "group_chapter", "scenes": ["#2"], "name": "Product"},
      {"op": "group_chapter", "scenes": ["#3"], "name": "Close"}
    ]
  }
}
```

```sh
ocl edit scenes-from-clips --track V1 --replace
ocl show --json | jq '[.scenes[] | {op: "group_chapter", scenes: [.id], name: .name}]' | ocl edit -
```

Where clips meet in a crossfade, a scene boundary sits where the incoming clip starts, so the
chapter before it ends on the blend. `"boundary": "end"` puts it where the outgoing clip ends
instead, so a chapter export opens on its own shot; `"middle"` splits the blend.

```sh
ocl edit scenes-from-clips --track V1 --replace --boundary end
```

### Replace a clip's media

`set_clip` with `media` swaps the file under a clip and keeps its place, length, in point,
speed, fades and transition; when the new file is shorter the clip is clamped and the answer
says so (`is now 1.5 s (was 7 s)`). A clip shown by its file name keeps that name, so refs by
it still work; give `name` to rename it.

```json
{
  "name": "cut_edit",
  "arguments": {
    "cut": "Launch teaser",
    "ops": [{"op": "set_clip", "clips": ["Intro"], "media": "intro-take-2.mp4"}]
  }
}
```

```sh
ocl upload intro-take-2.mp4 --wait
ocl edit set-clip Intro --media intro-take-2.mp4
```

### Music under the whole cut at -16 LUFS

`end: "end"` makes the clip run to the cut's end; `target_lufs` sets the volume from the
music's measured loudness (`media_get` shows `audio_levels`), and a fade closes it.

```json
{
  "name": "cut_edit",
  "arguments": {
    "cut": "Launch teaser",
    "ops": [
      {"op": "add_clip", "media": "music.wav", "track": "A1", "start": 0, "end": "end",
       "target_lufs": -16, "id": "c_music"},
      {"op": "set_clip", "clips": ["c_music"], "fade_out": "2s"}
    ]
  }
}
```

```sh
ocl edit add-clip music.wav --track A1 --at 0 --end end --target-lufs -16
```

### Deliver at -14 LUFS, true peak -1 dBTP

`target_lufs` levels one clip; the finished mix (music, voice and effects together) is set on the
sequence. Every export then masters its mix to the target: gain, plus a true-peak limiter when
the gain alone would peak over the ceiling. The render's `audio_levels` are measured on the MP4.

```json
{
  "name": "cut_edit",
  "arguments": {
    "cut": "Launch teaser",
    "ops": [{"op": "set_sequence", "loudness_lufs": -14, "true_peak_db": -1}]
  }
}
```

```sh
ocl edit set-sequence --loudness -14 --true-peak -1
ocl export --preset final        # audio_levels: about -14.0 LUFS, true peak <= -1 dBTP
ocl edit set-sequence --no-loudness   # back to the mix as it is
```

If you later trim the picture with `sync_lock`, the answer says when the music now runs past
the end, and how to trim it.

### Crossfades: which clips move

A `transition` needs frames from both sides of the cut. Without `mode` it does what the
editor does: it uses the incoming clip's head handle first (that clip starts earlier), then
the outgoing clip's tail (it runs longer), and only what is still missing moves the incoming
and later clips earlier. Say which you want:

- `"mode": "overlap"`: no handles; the incoming clip and everything after it on the track move
  earlier by the duration (the cut gets shorter, clip lengths stay).
- `"mode": "extend"`: nothing moves; half the overlap comes from each clip's handle (the error
  says how much each has when it is not enough).

```json
{
  "name": "cut_edit",
  "arguments": {
    "cut": "Launch teaser",
    "ops": [{"op": "transition", "clip": "V1#2", "kind": "crossfade", "duration": "1s",
             "mode": "extend"}]
  }
}
```

```sh
ocl edit crossfade "V1#2" --duration 1s --mode extend
```

The answer's `changes` lists every clip that moved or got longer, with before -> after, and
the summary names every clip whose length changed: `“sunrise.mp4” (c_sun) is now 7.5 s (was
7 s)`. Use `"mode": "overlap"` when clip lengths must stay exactly as you set them.

`remove_transition` undoes the transition the way it was made: an overlap slides the incoming
and later clips back later (every clip keeps its length), a borrowed handle goes back to its
clip. `"mode": "overlap"` or `"extend"` overrides that.

```sh
ocl edit remove-transition c_robot --dry-run
```

### Export the Intro chapter and download it

```json
{
  "name": "render_create",
  "arguments": {
    "cut": "Launch teaser",
    "chapter": "Intro",
    "preset": "final",
    "wait_seconds": 120
  }
}
```

If `render.done` is still false, keep waiting with the render's id, then get the file:

```json
{"name": "render_get", "arguments": {"render": "5c0e2a91", "wait_seconds": 120}}
```

```json
{"name": "render_download", "arguments": {"render": "5c0e2a91"}}
```

`download.url` needs no key for 15 minutes: `curl -fo intro.mp4 "$URL"` (the answer's
`download.curl`).

```sh
ocl export --chapter Intro --final -o intro.mp4
```

### Storyboard the cut and check every title

One image with a frame per title clip, then a close look at any title that seems wrong.

```json
{
  "name": "cut_storyboard",
  "arguments": {"cut": "Launch teaser", "per": "clip", "track": "Titles"}
}
```

```json
{"name": "cut_frame", "arguments": {"cut": "Launch teaser", "at": "clip:Ada Lovelace + 0.5s"}}
```

Fix a typo in place (the clip is named by its title text):

```json
{
  "name": "cut_edit",
  "arguments": {
    "cut": "Launch teaser",
    "ops": [{"op": "set_clip", "clips": ["Ada Lovelce"], "text": "Ada Lovelace"}]
  }
}
```

```sh
ocl storyboard --per clip --track Titles -o titles.jpg
ocl frame "clip:Ada Lovelace + 0.5s" -o ada.jpg
ocl edit set-clip "Ada Lovelce" --text "Ada Lovelace"
```

### Restore yesterday's version

List versions, pick the newest one from yesterday (`created_at`), see what restoring it would
undo, then restore it. The restore is a new version, so it can be undone too.

```json
{"name": "version_list", "arguments": {"cut": "Launch teaser", "limit": 50}}
```

```json
{"name": "version_get", "arguments": {"cut": "Launch teaser", "version": 41}}
```

```json
{
  "name": "version_restore",
  "arguments": {"cut": "Launch teaser", "version": 41, "dry_run": true}
}
```

```json
{"name": "version_restore", "arguments": {"cut": "Launch teaser", "version": 41}}
```

```sh
ocl versions --limit 50
ocl version show 41
ocl version restore 41 --dry-run
ocl version restore 41 --yes
```

### Undo my last batch

`"last"` is your newest edit on the cut that is not undone, so undoing `"last"` twice steps back
two edits; `"redo"` redoes your newest undo (until you edit again). Changes other people made
since stay. The answer lists the `changes` it made.

```json
{"name": "cut_undo", "arguments": {"cut": "Launch teaser", "batch": "last", "dry_run": true}}
```

```json
{"name": "cut_undo", "arguments": {"cut": "Launch teaser", "batch": "last"}}
```

An older batch: find its `batch_id` in the activity feed.

```json
{"name": "cut_activity", "arguments": {"cut": "Launch teaser", "limit": 20}}
```

```json
{"name": "cut_undo", "arguments": {"cut": "Launch teaser", "batch": "redo"}}
```

```sh
ocl undo --dry-run
ocl undo
ocl redo
ocl activity --limit 20
ocl undo --batch 9a1c0e44-3b7f-4c1d-9e0a-5f2b8d6c1a70
```

### Share a cut with a teammate as an editor

```json
{"name": "people_search", "arguments": {"query": "ada"}}
```

```json
{
  "name": "share_set",
  "arguments": {
    "cut": "Launch teaser",
    "people": [{"email": "ada@exowatt.com", "role": "editor"}]
  }
}
```

```sh
ocl people ada
ocl share add ada@exowatt.com --role editor
ocl share
```

Everyone at Exowatt may view: `share_set` with `general_access: "view"`, or
`ocl share access view` (owner only).

### Script a batch from a JSON file

Write the ops once, check them, apply them with a key that makes a retry safe.

```json
[
  {"op": "split", "at": "0:20"},
  {"op": "add_marker", "at": "0:20", "name": "Act 2"},
  {"op": "set_track", "track": "A1", "muted": true}
]
```

```json
{
  "name": "cut_edit",
  "arguments": {
    "cut": "Launch teaser",
    "ops": [
      {"op": "split", "at": "0:20"},
      {"op": "add_marker", "at": "0:20", "name": "Act 2"},
      {"op": "set_track", "track": "A1", "muted": true}
    ],
    "idempotency_key": "act-2-split-2026-11-18"
  }
}
```

```sh
ocl edit --ops @batch.json --dry-run
ocl edit --ops @batch.json --idempotency-key act-2-split-2026-11-18 --json
cat batch.json | ocl edit -
```

### Hand a task to the in-app agent and follow it

```json
{
  "name": "agent_ask",
  "arguments": {
    "cut": "Launch teaser",
    "prompt": "Tighten the intro to 8 seconds",
    "wait_seconds": 120
  }
}
```

```json
{
  "name": "agent_run_get",
  "arguments": {"run": "b71d03c2", "wait_seconds": 120, "include_steps": true}
}
```

Not what you wanted:

```json
{"name": "agent_run_revert", "arguments": {"run": "b71d03c2"}}
```

```sh
ocl ask "Tighten the intro to 8 seconds" --wait
ocl agent ls --mine
ocl agent revert b71d03c2 --yes
```

### Retime the whole document in code

For transforms that ops do not cover, edit the raw document and write it back against the
version you read.

```json
{"name": "cut_doc_get", "arguments": {"cut": "Launch teaser"}}
```

```json
{
  "name": "cut_doc_put",
  "arguments": {
    "cut": "Launch teaser",
    "doc": {"schema": "orb-cut/1"},
    "base_version": 42,
    "summary": "moved every title 6 frames later"
  }
}
```

(`doc` is the whole document you changed.) On `conflict`, take `details.doc` and
`details.version`, apply your change again and retry.

```sh
ocl doc get -o teaser.cut.json
# change teaser.cut.json, then:
ocl doc put teaser.cut.json --base-version 42 --summary "moved every title 6 frames later"
```

### Bring in a clip from the web

```json
{
  "name": "media_import",
  "arguments": {
    "cut": "Launch teaser",
    "url": "https://example.com/b-roll.mp4",
    "wait_seconds": 120
  }
}
```

```sh
ocl import https://example.com/b-roll.mp4 --wait
```

## Scripts and CI

- Use `--json`: stdout is exactly the result (or `{"error": {…}}`), nothing else.
- Branch on exit codes, not on text: 3 not found, 4 denied, 5 refused, 7 retry later.
- Set `OCL_KEY` and `OCL_CUT` in the environment; destructive commands need `--yes`.
- `ocl call TOOL '{…}'` calls any tool, also ones newer than your `ocl`; `ocl tools` lists them.

```sh
export OCL_CUT="Launch teaser"
render=$(ocl export --final --no-wait --json | jq -r .render.id)
ocl render show "$render" --wait --json > render.json || echo "exit $?"
ocl render download "$render" -o teaser.mp4
ocl call cut_get '{"cut": "Launch teaser", "detail": "summary"}' --json
```

## All tools

| Tool | CLI | What |
| --- | --- | --- |
| `whoami` | `ocl whoami` | who you are, the server, limits |
| `cut_list` | `ocl ls` | your cuts |
| `cut_get` | `ocl show` | a cut and its timeline |
| `cut_create` | `ocl new` | a new cut |
| `cut_update` | `ocl cut update` | rename, describe |
| `cut_delete` | `ocl cut rm` | archive a cut (owner) |
| `cut_edit` | `ocl edit` | a batch of edit ops |
| `cut_undo` | `ocl undo` | undo a batch |
| `cut_doc_get` | `ocl doc get` | the raw document |
| `cut_doc_put` | `ocl doc put` | replace the document |
| `cut_frame` | `ocl frame` | one frame, as an image |
| `cut_storyboard` | `ocl storyboard` | a grid of frames, as one image |
| `cut_presence` | `ocl who` | who is in the cut |
| `version_list` | `ocl versions` | saved versions |
| `version_get` | `ocl version show` | one version, what differs |
| `version_save` | `ocl version save` | a named checkpoint |
| `version_restore` | `ocl version restore` | go back to a version |
| `cut_activity` | `ocl activity` | who changed what |
| `chat_list` | `ocl chat` | the cut's agent thread |
| `share_get` | `ocl share` | members and access |
| `share_set` | `ocl share add` | add people, roles, access |
| `share_remove` | `ocl share rm` | remove people |
| `people_search` | `ocl people` | find people by name or email |
| `media_list` | `ocl media ls` | the media bin |
| `media_get` | `ocl media show` | one media item; wait for it |
| `media_upload` | `ocl upload` | upload through a signed URL |
| `media_import` | `ocl import` | from a URL or base64 |
| `media_update` | `ocl media rename` | rename media |
| `media_delete` | `ocl media rm` | delete media |
| `media_download` | `ocl media download` | a signed download URL |
| `media_frame` | `ocl media frame` | frames of a source file |
| `render_create` | `ocl export` | export an MP4 |
| `render_get` | `ocl render show` | an export's progress |
| `render_list` | `ocl render ls` | the cut's exports |
| `render_cancel` | `ocl render cancel` | stop an export |
| `render_download` | `ocl render download` | a signed download URL |
| `agent_ask` | `ocl ask` | ask the cut's agent |
| `agent_run_list` | `ocl agent ls` | the agent's runs |
| `agent_run_get` | `ocl agent show` | follow a run |
| `agent_run_cancel` | `ocl agent cancel` | stop a run |
| `agent_run_revert` | `ocl agent revert` | undo a run's edits |
| `key_list` | `ocl key ls` | your keys (never the secrets) |
| `key_revoke` | `ocl key revoke` | revoke a key (SSO only) |

Old v0.1 tool names still work: `cut_media`, `cut_render`, `cut_render_status` and
`cut_ask_agent`. Keys are made only in the browser, never by an agent.
