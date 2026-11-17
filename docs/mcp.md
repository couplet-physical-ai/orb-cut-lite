# Connect phi or Claude Code

Orb Cut Lite has an MCP server at `https://orb-cut-lite.apps.exowatt.com/mcp`. A coding agent
connected to it reads and edits cuts as you, with your role on each cut: what you can open it can
read, what you can edit it can edit. Its edits show up live for everyone in the cut, under your
name, with "(via MCP)" in the activity feed.

## 1. Make a personal key

Open <https://orb-cut-lite.apps.exowatt.com/settings/keys> (**Keys** in the header of Home).

1. Under **New key**, name it after what will use it ("phi on my laptop") and click
   **Create key**.
2. Copy the key (`ocl_…`) now. It is shown once: "You won't be able to see it again."
3. **Revoke** a key there when you no longer need it; anything using it stops working at once,
   including live connections it has open.

A key acts as you everywhere (`/api`, `/collab`, `/mcp`), sent as `Authorization: Bearer ocl_…`.
Treat it like a password. Keys are created and revoked only while signed in through SSO (a key
cannot make or revoke keys). At most 25 active keys per person.

The Keys page shows the commands below with your new key filled in.

## 2. Add the server

**phi** (keeps the key in an environment variable; run `/reload` in an open session):

```bash
export ORB_CUT_LITE_KEY=ocl_your_key
phi mcp add orb-cut-lite --url https://orb-cut-lite.apps.exowatt.com/mcp \
  --bearer-token-env-var ORB_CUT_LITE_KEY
```

**Claude Code** (adds it for the current project; add `--scope user` to have it everywhere):

```bash
claude mcp add --transport http orb-cut-lite https://orb-cut-lite.apps.exowatt.com/mcp \
  --header "Authorization: Bearer ocl_your_key"
```

**mcp.json** (`~/.pi/agent/mcp.json` for phi, `.mcp.json` for Claude Code; the key comes from
`ORB_CUT_LITE_KEY`):

```json
{
  "mcpServers": {
    "orb-cut-lite": {
      "type": "http",
      "url": "https://orb-cut-lite.apps.exowatt.com/mcp",
      "headers": {
        "Authorization": "Bearer ${ORB_CUT_LITE_KEY}"
      }
    }
  }
}
```

Then ask your agent something like "list my Orb Cut Lite cuts" to check it works.

The server is stateless Streamable HTTP: it answers `POST /mcp` with JSON and has no sessions
(`GET` answers 405). Request bodies are capped at 9 MB. Calls from a browser page on another site
are refused (403 `cross_site`); MCP clients send no `Origin` and are not affected.

## Tools

| Tool | Needs | What it does |
| --- | --- | --- |
| `cut_list` | signed in | the cuts you can open (`scope`: all, mine, shared), newest activity first, with your role; paged (`limit` up to 100, `cursor`) |
| `cut_get` | viewer | one cut's timeline as text plus ids: tracks, clips with frames and timecode, scenes, chapters, markers, duration, who is in the cut now; optional `from` / `to` |
| `cut_media` | viewer | the media bin: id, name, kind, length, size, audio, status |
| `cut_frame` | viewer | one composited timeline frame as a JPEG (what an export shows), `width` 64 to 1280 |
| `cut_edit` | editor | a batch of edit operations, applied in order and all or nothing; `dry_run` previews; `idempotency_key` makes retries safe |
| `cut_render` | editor | queue an MP4 export (`preview` or `final`; whole cut, `start`/`end`, or `chapter`) |
| `cut_render_status` | viewer | a render's status, progress, and download path when ready |
| `cut_ask_agent` | viewer | ask the cut's own [agent](agent.md) (`sonnet` or `opus`); it edits with your role; `wait_seconds` up to 120 |

Writes (`cut_edit`, `cut_render`, `cut_ask_agent`) are audited in the server log: who, which
tool, which cut, the outcome, an audit id. The arguments are not logged.

## Edit operations (`cut_edit`)

Times are integer frames at the cut's fps, or strings: `"2s"`, `"2.5s"`, `"48f"`, or timecode
`"00:00:02:00"`. A position can also be `"append"` (after the last clip on the target track),
`"end"` (the end of the sequence); `"playhead"` works only for the in-app agent (MCP calls
have no playhead). References take ids (`c_…`, `t_v1`, `s_…`,
`ch_…`, `k_…`) or exact names (`V1`, `Titles`, `A1`). Clips are `[start, end)`: the end frame is
not part of the clip. A batch holds 1 to 50 operations. On any error nothing is written and the
errors say what to fix.

| `op` | What it does |
| --- | --- |
| `add_clip` | place a media item (or a `solid` colour) on a track; `start` or `after`, `in` / `out` or `duration`, `mode` overwrite or insert, `fit`, `volume`, `opacity`, `speed`, `name`, `id` |
| `title` | a text title on an overlay track; `text`, `subtitle`, `align` (center, lower_third, top), `style` (color, bg, size), `start`, `duration` or `end` |
| `trim` | move a clip edge: `edge` + `to`, or `duration`, `in`, `out`; `ripple` to move later clips |
| `move` | move clips to `start` or `by` an offset, and/or to another `track`; `magnetic` closes the gap and inserts |
| `split` | blade at a frame, all clips under it or only `clips` / `tracks` |
| `delete` | remove clips (the media stays in the bin); `ripple` closes the gaps |
| `delete_range` | clear `[start, end)`, cutting clips that cross it; `ripple`, `tracks` |
| `set_clip` | speed, volume, opacity, fit, fades, name, label colour; title text, subtitle, align, style |
| `transition` | `crossfade` or `dip_black` between two touching clips on one track (default 1 s) |
| `remove_transition` | remove the transition into a clip |
| `add_track` | add a `video`, `overlay` or `audio` track |
| `set_track` | rename, mute, hide or lock a track |
| `remove_track` | remove an empty track |
| `add_scene` | mark a scene over `[start, end)` |
| `set_scene` | rename, recolour, annotate or re-range a scene |
| `delete_scenes` | delete scene markings (the clips stay) |
| `scenes_from_clips` | one scene per clip of a track; `replace` clears existing scenes and chapters |
| `group_chapter` | group consecutive scenes into a chapter |
| `set_chapter` | rename, recolour or annotate a chapter |
| `ungroup_chapter` | remove chapters (their scenes stay) |
| `add_marker` | a marker at a frame |
| `set_marker` | move or rename a marker |
| `delete_markers` | delete markers |
| `set_sequence` | background colour any time; fps, width and height only while the cut has no clips |

Example: trim a clip to 8 seconds, closing the gap, then put a title over its first 3 seconds.

```json
{
  "cut_id": "5b0c1f2e-…",
  "ops": [
    { "op": "trim", "clip": "Intro", "duration": "8s", "ripple": true },
    { "op": "title", "text": "Austin HQ", "align": "lower_third", "start": 0, "duration": "3s" }
  ],
  "dry_run": true
}
```

Run it with `dry_run: true` first to see what it would do, then again without it.

## Errors you may see

- "You are a viewer of “Name”; only editors can do that.": ask the owner for edit access.
- "No cut … that you can open": the id is wrong, or the cut is not shared with you; `cut_list`
  lists yours.
- "Nothing was written. Fix these and try again: …": a `cut_edit` batch failed validation.
- HTTP 401 from `/mcp`: the key is missing, mistyped or revoked.
- `cut_ask_agent` failing with "You already have 3 agent requests waiting or running": each person
  can have three at once (on any cut); wait for one to finish or cancel one.
