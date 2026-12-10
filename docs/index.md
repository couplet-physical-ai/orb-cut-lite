# Orb Cut Lite

Orb Cut Lite is a video editor in the browser where several people and an AI agent edit the same
cut at the same time, frame by frame, and see each other's edits land live. It is the Orb Studio
Cut edit bay (media bin, viewer, multi-track timeline, story lanes, inspector) on a shared live
timeline, with no simulation behind it.

- App: <https://orb-cut-lite.apps.exowatt.com> (Exowatt SSO: anyone at Exowatt can sign in), or
  [Orb Cut Lite for Mac](desktop.md) (`brew install --cask orb-cut-lite-app`)
- Repo: [couplet-physical-ai/orb-cut-lite](https://github.com/couplet-physical-ai/orb-cut-lite)
- Docs: <https://orb-cut-lite.docs.exowatt.com>

## Drive it from your agent

Everything you can do in the editor, an agent can do too: create cuts, upload and import media,
place clips, titles and logos, trim, move, split, fade, add transitions, mark scenes and
chapters, look at frames and storyboards, export and download MP4s, share, restore versions and
undo. Point phi, Claude Code or any MCP client at `https://orb-cut-lite.apps.exowatt.com/mcp`
with a personal key, or give a shell agent the `ocl` command line. Its edits land live in the
editor for everyone in the cut, under your name.

```sh
curl -fsSL https://orb-cut-lite.apps.exowatt.com/install.sh | sh
ocl login                     # paste a key from Settings > Keys
ocl guide                     # the agent guide, in the terminal
```

Start with the [agent guide](agents.md): connecting, the mental model, and recipes shown both as
MCP calls and as `ocl` commands. The [reference](reference/mcp.md) lists every tool, edit op,
command and error.

## Pages

| Page | What is in it |
| --- | --- |
| [Agent guide](agents.md) | connect an agent, how cuts work, editing safely, 15 recipes |
| [Connect phi or Claude Code](mcp.md) | personal keys, MCP config, how the server behaves |
| [The command line](cli.md) | install `ocl`, sign in, editing and scripting from a terminal |
| [Reference](reference/mcp.md) | every MCP tool, edit op, `ocl` command, error code and time format |
| [User guide](guide.md) | media, editing together, sharing, export, versions, shortcuts |
| [Orb Cut Lite for Mac](desktop.md) | the Mac app: install with Homebrew, sign in, the media cache, sign out |
| [The in-app agent](agent.md) | what to ask the Orb Agent, how it edits, models, revert, limits |
| [REST API](api.md) | every endpoint, auth, errors |
| [Troubleshooting](troubleshooting.md) | the messages you may see and what to do |
| [Operations](operations.md) | for owners: env vars, services, caches, limits, restarts, logs |

## Start a cut

1. Open <https://orb-cut-lite.apps.exowatt.com>. Home lists cuts as cards (name, length, who is on
   it, "2 live" when people have it open now, when it was edited) under three tabs: **Your
   cuts**, **Shared with you**, **Everyone**.
2. Click **New cut**. Give it a name, a **Frame rate** (30, 24, 25 or 60 fps) and a **Frame size**
   (1920×1080 landscape HD, 1080×1920 vertical, 3840×2160 landscape 4K), then **Create cut**.
3. The editor opens at `/c/<cut id>`. A new cut has four empty tracks: V1, V2, Titles and A1.
4. Add media (drop files on the media bin or the timeline), drag it to the timeline, and edit.
   Everything saves as you go; the chip next to the cut name says **Saved**.
5. Click **Share** to add people, **Export** to render an MP4, **Versions** for history and
   activity, **Agent** to ask the agent for an edit.

Pick the frame rate with care: the editor does not change it later (the agent or MCP `cut_edit`
can, but only while the cut has no clips). The frame size (16:9, 9:16, 1:1) and the background
colour can be changed any time in the **Sequence** inspector, shown when nothing is selected.

New cuts start with general access **Anyone at Exowatt can edit**. The owner can change that in
**Share** (see [Share](guide.md#share)).

## The editor at a glance

One bar across the top: the logo (back to Home), the cut name (click to rename, editors only),
the save chip (**Saved**, **Saving…**, **Offline**, **Reconnecting…**, **View only**), undo and
redo, the people in the cut now (click one to jump to their playhead), **Share**, **Export**,
**Versions**, **Agent**, the command palette and the shortcut list.

Below it is the bay:

- **Media** / **Story** tabs on the left: the media bin (with Title, Lower third, Caption and
  Solid color generators) and the chapters, scenes and markers.
- The viewer in the middle, the inspector on the right (clip, generator, scene, chapter, marker
  or sequence properties, depending on the selection).
- The timeline at the bottom: tracks, story lanes, everyone's playheads.

**Versions** and **Agent** open a drawer on the right; drag its edge to resize it.

## Install the command line and the app

`ocl` (also `orb-cut-lite`) does from a terminal what the editor does: cuts, media, every edit,
frames, exports, versions, sharing and the agent (see [The command line](cli.md)). `ocl serve`
runs the whole editor on your own machine. On the Exowatt network or VPN:

```sh
curl -fsSL https://orb-cut-lite.apps.exowatt.com/install.sh | sh
ocl login        # paste a personal key from Settings > Keys
ocl ls
```

- On a Mac with Homebrew the installer taps `exowatt-physicalai/orb` and installs the
  `orb-cut-lite` formula (Node, ffmpeg, Python and Pillow come with it). The release is private,
  so `gh` must be signed in (`gh auth login`). By hand:
  `HOMEBREW_GITHUB_API_TOKEN=$(gh auth token) brew install exowatt-physicalai/orb/orb-cut-lite`.
- Elsewhere it unpacks the release into `~/.local/share/orb-cut-lite`, links `~/.local/bin/ocl`
  and tells you which of Node 22.12+, ffmpeg and Python 3.11+ to install.
- Re-run it to upgrade; `... | sh -s -- --uninstall` removes it (your settings and media stay).
- The editor installs as an app too: **Install** in Chrome's or Edge's address bar, or Safari's
  **File > Add to Dock**. It is the same editor in its own window, always online.

The commands are in [The command line](cli.md) and the [CLI reference](reference/cli.md);
`ocl serve` (native PostgreSQL, never Docker) and the files it writes are in the
[CLI README](https://github.com/couplet-physical-ai/orb-cut-lite/blob/main/cli/README.md).

## Relation to Orb Studio

Orb Cut Lite is built from the Orb Studio Cut editor (`Exowatt-PhysicalAI/orb`, pinned commit
`e9a7357`). The edit model, the bay and the renderer are vendored from it, so:

- The timeline is the same `orb-cut/1` JSON document: tracks, clips with integer frame
  positions, scenes, chapters, markers. Exports are rendered by the same frame-exact renderer.
- A timeline can move between the two as JSON.
    - Orb Cut Lite to Orb Studio: `GET /api/cuts/<id>/doc` returns `{doc, version, updated_at}`.
      `orb cut new NAME --doc FILE` accepts that file as it is. For `orb cut save` into an
      existing Studio cut, pass `--base` with that cut's current version (the version in the
      file is Orb Cut Lite's).
    - Orb Studio to Orb Cut Lite: `orb cut doc CUT -o cut.json` writes `{version, doc}`. Take its
      `doc` and create a cut with `POST /api/cuts {"name": "...", "doc": ...}`, or replace a
      timeline with `PUT /api/cuts/<id>/doc {"doc": ..., "summary": "imported from Orb
      Studio"}` (see [REST API](api.md)).
- Orb Cut Lite adds two keys Orb Studio does not draw yet: a clip's `transform` (position and
  scale) and title sizes in px at 1080 lines. Studio keeps them (unknown keys survive a round
  trip) but draws such clips full-frame.
- Only the timeline moves, not the media. Clips point at media by id, and each app has its own
  media ids. Upload the files into the new cut and point the clips at the new ids, or exports
  will refuse with "The timeline uses media that is not in this cut".

What Orb Studio has that Orb Cut Lite does not:

- Simulations: an orb project's renders as media with their provenance (`orb cut renders`,
  `orb cut import --from-orb`).
- Presentations: `orb cut publish`, the present link, and the **Live** controls that move every
  screen watching to a chapter, pause them or show an overlay.
- The `orb cut` CLI and its local media cache (`orb cut pull`). Here, media lives on the server and
  plays from it; scripts and agents use [`ocl`](cli.md), [MCP](mcp.md) or the
  [REST API](api.md).

What Orb Cut Lite adds: one live timeline that several people and the agent edit at the same
time, merged field by field, with presence and playheads; the agent inside the cut; and
server-made edit proxies for frame-accurate scrubbing in the browser.
