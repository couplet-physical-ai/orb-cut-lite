# The in-app agent

Every cut has one agent, the **Orb Agent**, and one shared chat with it. Open it with **Agent**
in the top bar. Anyone in the cut sees the whole thread, the agent's replies as they stream, and
its edits as they land on the timeline.

## What to ask

Plain requests about this cut, the way you would ask an editor sitting next to you. The panel
offers these to start:

- "Tighten the intro to 8 seconds"
- "Add a lower third with the speaker name"
- "Make scenes from the cuts and name them"
- "Find the shots that run long and trim them"

Other things it can do with its tools: place media from the bin on a track, trim, move, split,
duplicate, delete or ripple-delete clips, roll the cut point between two clips, clear or move a
time range, change speed, volume, opacity, fit and fades, add or edit titles (the Title, Lower
third and Caption presets, with or without a backing box), add crossfades and dips to black,
add, rename, reorder, mute, hide, lock or remove tracks, mark scenes (from clips, or by
splitting one at the playhead), reorder scenes and chapters, group scenes into chapters, add
markers, change the sequence background and format, and start an export when you ask for one.
It also answers questions ("What happens in the first scene?", "How long is each chapter?",
"Which shots have no audio?").

It uses the same edit operations as MCP `cut_edit` and `ocl edit`: the full list is in
[Edit ops](reference/ops.md).

Your playhead and selection go with the request, so "here", "this clip" and "the selection" mean
what you are looking at.

## Times it understands

The agent reads times the way the rest of Orb Cut Lite does ([the grammar](reference/errors.md#times)):

| You write | It means |
| --- | --- |
| "3s", "1.5 sec", "1m30s" | seconds and minutes |
| "0:12", "1:02:03" | minutes and seconds (as the timeline ruler shows them) |
| "0:12;15", "00:00:12:15" | with frames |
| "45f", or a plain number in an edit | frames |
| "the end", "here" (the playhead) | the end of the sequence, your playhead |
| "the end of Intro", "2 s after the Beat marker" | anchors on clips, scenes, chapters and markers |

"0:02" means two seconds, not two frames.

What it will not do: delete media from the bin, change things nobody asked about, or render
unless asked. It cannot upload files; add media yourself first.

## How it works

- **It joins the cut as a participant.** While it works, the agent's avatar appears in the top
  bar, its playhead moves on the timeline to the frame it is looking at or editing, and the clips
  it just touched show as its selection. **Follow** in the panel jumps to its playhead.
- **It looks before it edits.** It reads the timeline and the media bin and can look at frames of
  the timeline (what an export would show) or of a media item, up to 6 frames at a time.
- **It edits the live timeline**, through the same edit functions the editor uses, in small
  batches. Each batch is checked against the timeline's rules and applied all or nothing, as one
  change in the activity feed under "Agent for <you>". It is told to re-read the timeline and
  adapt when people change it under it, not to fight their edits.
- **The thread shows each step** ("Read the timeline", "Looked at 0:08", "Trimmed “Intro” to
  8 s"), then its reply, then a line with the number of edits ("3 edits to the timeline").
- One request per cut runs at a time. Later ones wait: "Waiting · 1 ahead".
- The person who asked, or the cut's owner, can **Cancel** a running or waiting request (through
  the API, any editor can). Edits it made before that stay.

## Sonnet or Opus

The menu in the Agent panel's header picks the model for your next request: **Sonnet** (the
default, faster) or **Opus** (stronger, slower; worth it for long, multi-step requests). Your choice is
remembered in this browser. Both run through the Exowatt LLM gateway (`claude-sonnet-5-5`,
`claude-opus-5-5`).

## Revert

A finished request that changed the timeline gets a **Revert** button (editors only). Revert undoes
what that request changed, except what somebody has changed since: a clip you moved after the
agent trimmed it keeps your move. When the agent only shifted clips (a ripple pulled later clips
earlier), revert shifts them back from where they are now, so a trim someone made to them since
stays too. It lands as one change everyone sees ("reverted the agent's edit"). A request can be
reverted once.

Your own ⌘Z does not undo the agent's edits; Revert does. [Versions](guide.md#versions-and-activity)
can take the whole cut further back.

## Viewers

Viewers can ask too. Their requests get read-only tools: the agent looks and answers, and does not
offer to make changes ("You can ask questions. Edits need editor access."). The agent always acts
with the role of the person who asked, never more: each edit and each export re-checks it, so a
person made a viewer mid-request gets no further changes or exports from that request.

## Limits

Per request:

| Limit | Value |
| --- | --- |
| Tool steps | 40 |
| Time | 10 minutes |
| Tokens (all turns together) | 600,000 |
| Prompt | 4,000 characters |
| Operations per edit batch | 50 |
| Frames per look | 6, at 480 px wide |
| Requests waiting or running per person | 3, across all cuts ("You already have 3 agent requests waiting or running…") |

When a request hits a limit, the agent stops and says so ("I reached the limit of 40 tool steps
per request."); what it changed so far stays and can be reverted. If the model cannot be reached
it stops with "I couldn't reach the AI model". If the server restarts mid-request, the request is
marked failed and its edits so far stay (revertable); queued requests start after the restart.

## From phi, Claude Code or a script

The MCP tool `agent_ask` (the v0.1 name `cut_ask_agent` still works) and `ocl ask` hand the same
agent a request from outside the browser; the request, its steps and its reply appear in the
cut's chat like any other. `agent_run_get` (`ocl agent show`) follows a run, `agent_run_cancel`
stops it and `agent_run_revert` is the **Revert** button.

```sh
ocl ask "Tighten the intro to 8 seconds" --wait
ocl agent revert b71d03c2 --yes
```

A coding agent that can describe the edit exactly can also skip the in-app agent and edit
directly with `cut_edit`; see the [agent guide](agents.md#the-in-app-agent-or-direct-edits).
