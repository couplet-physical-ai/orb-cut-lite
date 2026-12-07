# User guide

How to use the editor at <https://orb-cut-lite.apps.exowatt.com>. For the agent see
[The agent](agent.md); for scripts and coding agents see [Connect phi or Claude Code](mcp.md).

## Add media

You need to be an editor of the cut (see [Share](#share)).

- **Import**: the import button at the top of the media bin (**Media** tab) opens a file picker.
- **Drop on the bin**: drag files from Finder or Explorer onto the media bin.
- **Drop on the timeline**: drag files onto a track. A line says "Drop to upload here"; the files
  are placed there one after another once each is ready (on a suitable track if the one you
  dropped on does not fit, e.g. audio goes to an audio track). Keep the tab open until they land;
  if you close it, the files stay in the bin and you drag them in yourself.

Supported files: video (`.mp4`, `.mov`, `.m4v`, `.webm`, `.mkv`), audio (`.mp3`, `.m4a`, `.wav`,
`.aac`, `.flac`, `.ogg`) and images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`), or any file the
browser reports as `video/*`, `audio/*` or `image/*`. Anything else is skipped: "Skipped notes.pdf:
only video, audio and image files can be added."

Limits: 8 GB per file. The server also refuses an upload when it is short of disk space ("The
server is short of disk space for this file right now"). Uploads stream from your disk; a large
file does not need to fit in memory.

What happens after an upload, shown on the item in the bin:

1. **Uploading · 42%**: the bytes go to the server.
2. **Processing**: the server reads the file (length, frame rate, size, whether it has sound),
   makes a poster and a waveform. The item is then ready and can go on the timeline.
3. For video, the server then makes an **edit proxy**: a small copy (at most 960 px wide, a
   keyframe every 5 frames) that makes scrubbing and stepping frame by frame accurate in the
   browser. Until the proxy is ready the original plays; if the proxy fails, the original keeps
   playing. Exports always use the original.

The server processes one file at a time for everyone, so a big upload can wait behind others.
Step 2 of every waiting upload runs before any proxy that has not started yet, so new files become
usable quickly even while long videos wait for their proxies.

If you upload a file the cut already has (same bytes), it is not stored twice: "drone.mp4 is
already in this cut". An upload that fails is removed from the bin.

Everyone in the cut sees new media appear and its progress live.

**Generators**: below the media, editors can drag a **Title**, **Lower third**, **Caption** or
**Solid color** to the timeline. Edit the text, alignment and style in the **Generator**
inspector. A lower third has a dark box behind its text; a centred or top title has none (a soft
shadow) unless you give it a background colour. Exports draw titles exactly like the viewer.

**Position and scale**: select a clip (video, image, solid or title) and use **Position** in the
Clip inspector: the 3 × 3 pad puts it in a corner, on an edge or in the centre; **X**, **Y** and
**Scale** (percent) place it exactly; **Reset** puts it back to the full frame. A logo in the
top-right corner at 15 % is one click and one number. Exports draw it exactly like the viewer.

There is no button to delete media from the bin yet. An owner or editor can do it through the
API (`DELETE /api/media/<id>`, see [REST API](api.md#media)); it refuses while clips use the media.

## Edit together

Everyone with the cut open edits the same live timeline. There is no save button and no lock.

- **Presence**: the people in the cut now are avatars in the top bar, each in their own colour
  (the agent in violet, labelled Agent). Hover for where their playhead is; click to jump there.
- **Playheads and selections**: on the timeline, other people's playheads are thin lines in
  their colour with their initials on the ruler; clips they have selected get an outline in their
  colour. Your own playhead is white.
- **Live edits**: an edit reaches everyone within a fraction of a second. The clips it changed
  flash in the writer's colour, and a toast says who did what ("Maya trimmed Intro", "Agent for
  Felipe moved 3 clips"), with **Show** to select those clips.
- **Conflicts resolve themselves**: changes merge field by field (if you move a clip while
  someone renames it, both stick; if two people move the same clip, the later one wins). If a
  merge breaks the timeline's rules (overlapping clips on a track, for example), it is repaired
  the same way on every screen. When an edit you were making clashes with one that just landed,
  theirs is kept and you see "1 of your changes clashed with theirs and gave way."
- **Undo is per person**: ⌘Z / Ctrl+Z undoes your own last edit in this tab, applied on top of
  the timeline as it is now, so other people's edits stay. It never undoes someone else's
  change. To roll back an agent request use **Revert** in the Agent panel; to go back further use
  [Versions](#versions-and-activity).
- **Offline**: if the connection drops, the chip says **Offline** or **Reconnecting…**. Editors
  can keep working; edits are kept in the tab and sent when the connection is back.
- **View only**: viewers see the chip **View only**. They can play, scrub, follow others, use the
  read-only shortcuts, open Versions and Activity, watch and download exports, and ask the agent
  questions. Editing commands answer "This cut is view-only."

Access changes apply live: someone made a viewer turns view-only at once; someone removed (or a
cut that is deleted) sees "Your access was removed" or "This cut was deleted".

## Share

**Share** in the top bar.

People appear with their name and photo from the Exowatt people directory (Bingo) everywhere in
the app: the top bar, Home's cut cards, **Share**, presence avatars, the activity log, versions
and agent requests. Someone the directory does not know (or while it cannot be reached) shows a
name made from their email and their initials. A name or photo change in the directory shows up
within a few hours; versions and log entries keep the name they were written with.

- **Add people by name or email**: suggestions come from people who have used Orb Cut Lite and
  from the Exowatt people directory (Bingo); before you type, the people you already share cuts with come
  first, then other recent users. Pick **Can edit** or **Can view**, then **Add**. Only
  Exowatt addresses can be added. Owners and editors can add people; editors can only add new
  people, not change existing ones.
- **People with access**: the owner changes anyone's role with the menu next to their name
  (**Can edit**, **Can view**, **Make owner**, **Remove**). Other members see a menu next to their
  own name only, with **Leave**. A viewer on a cut anyone at Exowatt can edit cannot leave (that
  would make them an editor); the owner can remove them.
- **Make owner** hands the cut over after a confirmation: they become the owner and manage
  sharing; you become an editor. There is always exactly one owner.
- **General access** (owner only):

| Setting | Effect |
| --- | --- |
| Anyone at Exowatt can edit | everyone signed in can open and edit it (the default for new cuts) |
| Anyone at Exowatt can view | everyone signed in can watch it; editing needs a role |
| Only people added | nobody else can open it |

People with general access but no role do not appear under **People with access**; on Home the
cut shows under **Everyone**, not **Shared with you**.

**Copy link** copies `https://orb-cut-lite.apps.exowatt.com/c/<cut id>`. It works for anyone who
has access by role or general access.

Roles in short:

| Role | Can |
| --- | --- |
| Owner | everything: edit, export, share, change general access, hand over, delete (API) |
| Editor | edit, upload, export, restore versions, revert agent runs, add new people |
| Viewer | watch, follow, see versions and activity, download exports, ask the agent questions |

## Export and watch

**Export** in the top bar. Editors choose:

- **Quality**: **Preview** (at most 960 px wide, fast, for review), **Final** (the cut's full
  frame size, full quality) or **Master** (the cut's full frame size and frame rate at upload
  quality, for X or YouTube: the most bits and the slowest export). All are H.264 MP4 with AAC
  audio, frame-exact: frame *n* of the file is timeline frame *start + n*.
- **What**: **Whole cut**, **A chapter** (pick one), or **In to out** (set an in point with I and
  an out point with O on the timeline first).
- **Export** starts it. **A chapter** needs chapters on the timeline; **In to out** needs an in
  and an out point.

One export runs at a time on the server; others show as **Waiting**. Progress shows to everyone
in the cut, under **Exporting now** in the dialog and as a chip in the top bar (click it to open
Export). Editors can
**Cancel** a running export. An export of a timeline whose media is still processing is refused
until it is ready.

Finished exports are listed under **Exports** with **Watch**, **Copy link** and a download
button. Viewers see the list too and can watch and download.

The **watch link** is `https://orb-cut-lite.apps.exowatt.com/w/<render id>`: a player with the
export's chapters (or scenes) to jump between, **Open the cut**, **Copy link** and **Download**.
It works for anyone who can open the cut. While the export is still running the page shows its
progress and updates when it is ready.

## Versions and activity

**Versions** in the top bar opens a drawer with two tabs.

**Versions** lists saved versions, newest first, with who made the changes and what they were.
A version is kept automatically about a minute after editing starts and when the last editor
leaves, plus one for every restore and every doc written through the API. The newest 500 per cut
are kept.

| Label | Made by |
| --- | --- |
| Autosave | the server, while people edit |
| Saved | a doc written through the API (`PUT /api/cuts/<id>/doc`) |
| Restored | a restore |
| Created | the first version of a cut made with **New cut** or created through the API with a doc |

Click a version to see its length, format, contents and what changed since. Editors can
**Restore…** it: "Everyone's timeline changes to version N at once. The restore is saved as a new
version." The timeline as it was just before is saved as a version first, so a restore can be
undone by restoring that one.

**Activity** is the live feed of edits, newest first: who (or "Agent for Maya") did what, and
when. Repeats within a minute fold into one row ("moved a clip ×4"). The cut keeps the last 500
entries; versions keep the history beyond that.

## Keyboard shortcuts

Press **?** in the editor for the full list, and ⌘K / Ctrl+K for the command palette (every
command, searchable). ⌘ is Ctrl and ⌥ is Alt on Windows and Linux. Shortcuts work while the bay,
the top bar or a drawer has focus, not while you type in a text field.

| Keys | Action |
| --- | --- |
| Space | play / pause |
| J / K / L | play backward / stop / play forward (press again to go faster) |
| ← / → | one frame back / forward (⇧: 10 frames) |
| ↑ / ↓ | previous / next edit point |
| Home / End | start / end |
| [ / ] | previous / next scene |
| ⌘L | loop playback |
| I / O | mark in / out (⌥I, ⌥O clear one; ⌥X clears both) |
| ⇧I / ⇧O | go to in / out |
| X | mark the clip under the playhead |
| ⌘Z / ⇧⌘Z or ⌘Y | undo / redo (your own edits) |
| ⌘C / ⌘X / ⌘V | copy / cut / paste at the playhead |
| ⌘D | duplicate after the selection |
| ⌘A / Esc | select all clips / deselect |
| ⌫ or ⌦ | delete (ripples on V1 when ripple is on) |
| ⇧⌫ | ripple delete (close the gap) |
| ⌥⌫ | lift (leave a gap) |
| , / . / E | insert / overwrite / append from the source viewer |
| ⌘S | save now |
| ⌘B / ⇧⌘B | split the selected clip / all tracks at the playhead |
| ⌥← / ⌥→ | nudge the selection one frame (⇧: 10 frames) |
| ⌥↑ / ⌥↓ | move the selection to the track above / below |
| ⌥[ / ⌥] | trim start / end to the playhead |
| ⌘T | crossfade into the selected clip |
| F | match frame (open the source in the viewer) |
| Enter | rename the selected clip |
| S / ⇧S | split the scene at the playhead (or add one) / new scene from in to out |
| ⌘G / ⇧⌘G | group scenes into a chapter / ungroup |
| M | add a marker |
| = / - | zoom in / out |
| ⇧Z or `\` | zoom to fit |
| N | snapping on / off |
| P | ripple editing on V1 on / off |
| A / T / B / H | Select / Trim / Blade / Hand tool |
| ⌘K | command palette |
| ? | keyboard shortcuts |

In the Agent panel, Enter sends and Shift+Enter starts a new line.
