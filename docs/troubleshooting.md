# Troubleshooting

The messages below are the ones the app shows. If none of this helps, tell the owner
(`farce@exowatt.com`) with the cut link and what you did.

## Opening a cut

**"This cut isn't available. It was deleted, or it isn't shared with you."**
The link is wrong, the owner deleted the cut, or its general access is **Only people added** and
you are not on the list. Ask the owner to add you (**Share**).

**"Waiting for the connection…" and the cut does not open.**
The live connection (a WebSocket to `/collab`) cannot be made. Reload. If it keeps happening on
one network only, something on that network is blocking WebSockets.

**"Your access was removed" or "This cut was deleted" while you were in it.**
The owner removed you, turned off access for others, or deleted the cut. Nothing more can be saved
from that tab.

## Editing

**The chip says Offline or Reconnecting….**
The connection dropped. Editors can keep working; edits are kept in the tab and sent when the
connection is back. Do not close the tab until the chip says **Saved** again.

**"That change is too large: one update is limited to 8 MB." or "This cut's document reached its
32 MB limit; the change was not saved."**
The server refused the change and closed the connection; the chip says **Not saved**. Click
**Reload** in the message. A single change of that size is unusual (pasting thousands of clips at
once); split it into smaller edits.

**"1 of your changes clashed with theirs and gave way."**
Someone else changed the same thing at the same moment; their version was kept. Look at the clip
and make your change again if you still want it.

**⌘Z does not undo something.**
Undo only covers your own edits in this tab. To undo an agent request use **Revert** in the Agent
panel; to go back further use **Versions** > **Restore…**.

**"This cut is view-only."**
You are a viewer. Ask the owner or an editor for **Can edit**.

**"Leaving would give you more access through the cut's general access; ask the owner to remove
you."**
You are a viewer on a cut anyone at Exowatt can edit: leaving would make you an editor. Ask the
owner to remove you instead.

**"Too many changes to parts of this cut only the server writes; try again in a few minutes."**
Something in that tab (an extension or a script) kept writing the cut's chat, jobs or name
directly, which only the server may do; the server undid it and shut that person out of this
cut for 10 minutes. The normal editor never does this: reload without the extension.

## Media

**"Skipped file.pdf: only video, audio and image files can be added."**
Only video, audio and image files are accepted (see [Add media](guide.md#add-media)).

**"… is too large (the limit is 8 GB)."**
Export a smaller file (lower bitrate or a shorter range) and upload that.

**"The server is short of disk space for this file right now."**
The server keeps a reserve of free disk and refuses uploads that would cut into it. Try again
later or try a smaller file, and tell the owner.

**The item says Processing failed.**
The server could not read the file ("This file can't be read as video, audio or an image").
Re-encode it (H.264 MP4 for video) and upload it again.

**"The server is taking 4 uploads right now. Try again in a few seconds."**
The server streams at most four uploads at once (for everyone together). In the editor the upload
fails with this message; add the file again in a moment. A script should retry the same
`upload_url` after the `Retry-After` seconds.

**"Reading this file took too long…" or "Making the edit proxy took too long…".**
A processing step has a time limit that grows with the media's length; a file that is very slow
to decode hit it. Re-encode it (H.264 MP4) and upload it again.

**The item stays on Processing for a long time.**
Processing runs one file at a time for the whole server; a long video's proxy can keep others
waiting. The item becomes usable before its proxy is made; scrubbing is less exact until then.

## Export

**In to out is greyed out.**
Set an in point (I) and an out point (O) on the timeline first.

**"Some media is not ready yet: drone.mp4 (processing)."**
Wait until the media in the bin is ready, then export again.

**"The timeline uses media that is not in this cut (…)."**
The timeline points at media ids this cut does not have, usually after importing a doc from Orb
Studio. Upload the files here and point the clips at them.

**The export sits at Waiting.**
One export runs at a time on the server; yours starts when the one ahead finishes.

**"The server restarted during this render; start it again."**
A render that was interrupted twice by a restart is failed. Start it again from **Export**.

## Agent

**"Waiting · 2 ahead".**
One agent request per cut runs at a time. Yours starts when those finish, or ask the person who
started one to **Cancel** it.

**"I couldn't reach the AI model, so I stopped."**
The LLM gateway did not answer. Try again in a minute; if it persists, tell the owner.

**"I reached the limit of 40 tool steps per request.", "I ran out of time (10 minutes per
request)" or "I used up this request's token budget".**
The request was too big for one go. What it changed so far stays (and can be reverted). Ask for
the rest in a follow-up, or split the request.

**"You already have 3 agent requests waiting or running…" (429).**
Each person can have three requests waiting or running at once, across all cuts. Let one finish,
or **Cancel** one, then ask again.

**Revert answers "The agent is still working on this request; stop it first."**
Cancel the request, then Revert.

## MCP and API

**401 from `/mcp` or `/api`.**
The `Authorization: Bearer ocl_…` header is missing or the key was revoked. Make a new key at
`/settings/keys`.

**403 `cross_site`: "Cross-site requests are not allowed…".**
The request came from a browser page on another site (its `Origin` or `Sec-Fetch-Site` said so).
Call the API from the app itself, or from a script, the `ocl` CLI or an MCP client, which send
neither header.

**415 `unsupported_media_type`: "Send the request body as JSON with the header content-type:
application/json."**
Add `-H 'content-type: application/json'` (curl's `-d` sends a form type by default).

**413 `too_large`: "The request body is limited to 9 MB."**
Split the request; media goes through the upload (`PUT` to `upload_url`), which has no such cap.

**"A personal key can't create or revoke keys".**
Manage keys in the browser at `/settings/keys`.

**"You are a viewer of “Name”; only editors can do that."**
Your role on that cut is viewer; the tool needs editor.
