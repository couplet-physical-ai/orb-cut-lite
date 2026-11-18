# Connect phi or Claude Code

Orb Cut Lite has an MCP server at `https://orb-cut-lite.apps.exowatt.com/mcp`. A coding agent
connected to it reads and edits cuts as you, with your role on each cut: what you can open it can
read, what you can edit it can edit. Its edits show up live for everyone in the cut, under your
name, with "(via MCP)" in the activity feed.

This page is the setup. How to work with the tools, with recipes, is the
[agent guide](agents.md); every tool's exact input and output is in the
[MCP tools reference](reference/mcp.md).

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

Any variable name works; the [agent guide](agents.md#connect) uses `OCL_KEY`, which `ocl` also
reads. In phi, MCP tools are reached through codemode unless the entry sets `"exposure"` to
`"deferred"` or `"direct"`.

Then call the `whoami` tool, or ask your agent "list my Orb Cut Lite cuts", to check it works.

## How the server behaves

- Stateless Streamable HTTP: it answers `POST /mcp` with JSON and has no sessions (`GET`
  answers 405). Request bodies are capped at 9 MB. There is no OAuth: the bearer key is the
  whole sign-in.
- Calls from a browser page on another site are refused (403 `cross_site`); MCP clients send no
  `Origin` and are not affected.
- Tool names are `<resource>_<verb>` (`cut_edit`, `media_upload`, `render_create`). Each tool
  declares its input schema, its output schema and the MCP annotations (`readOnlyHint`,
  `destructiveHint`, `idempotentHint`, `openWorldHint`), so a client can ask before destructive
  calls.
- A result carries one human line of text, the data as `structuredContent`, and images for the
  tools that look at frames. A failure is a normal result with `isError: true`, a `code`, a
  `hint` that says what to do next, and `details` (valid values, nearest names); see
  [Errors, times and refs](reference/errors.md).
- Writes are audited in the server log: who, which tool, which cut, the outcome, an audit id.
  The arguments are not logged.
- Files never travel inside MCP calls: uploads and downloads go through short-lived signed URLs
  (`media_upload`, `media_download`, `render_download`), except small inline imports.
- The v0.1 names `cut_media`, `cut_render`, `cut_render_status` and `cut_ask_agent`, and the
  `cut_id` argument, still work; `tools/list` shows only the current names.

## The tools

| Group | Tools |
| --- | --- |
| You and keys | `whoami`, `key_list`, `key_revoke` |
| Cuts | `cut_list`, `cut_get`, `cut_create`, `cut_update`, `cut_delete` |
| Editing | `cut_edit` (31 [edit ops](reference/ops.md)), `cut_undo`, `cut_doc_get`, `cut_doc_put` |
| Seeing | `cut_frame`, `cut_storyboard`, `cut_presence`, `media_frame` |
| History | `version_list`, `version_get`, `version_save`, `version_restore`, `cut_activity`, `chat_list` |
| Sharing | `share_get`, `share_set`, `share_remove`, `people_search` |
| Media | `media_list`, `media_get`, `media_upload`, `media_import`, `media_update`, `media_delete`, `media_download` |
| Exports | `render_create`, `render_get`, `render_list`, `render_cancel`, `render_download` |
| The in-app agent | `agent_ask`, `agent_run_list`, `agent_run_get`, `agent_run_cancel`, `agent_run_revert` |

Every tool, with its fields, outputs, examples and errors: [MCP tools](reference/mcp.md). The
same tools from a terminal: [The command line](cli.md).

## Edits in one paragraph

`cut_edit` takes a batch of 1 to 50 ops, applies them in order and all or nothing, checks the
result with the editor's own rules, and shows it to everyone as one change. Times are frames or
strings (`"2s"`, `"0:02;15"`, `"clip:Intro:end"`); clips, tracks, scenes and markers are named by
id, exact name or `"V1@2s"`. `dry_run: true` previews; `idempotency_key` makes a retry safe; the
answer's `batch_id` is what `cut_undo` reverts. Example: trim a clip to 8 seconds, closing the
gap, then put a lower third over its first 3 seconds.

```json
{
  "cut": "Launch teaser",
  "ops": [
    { "op": "trim", "clip": "Intro", "duration": "8s", "ripple": true },
    { "op": "title", "text": "Austin HQ", "align": "lower_third", "start": 0, "duration": "3s" }
  ],
  "dry_run": true
}
```

Run it with `dry_run: true` first to see what it would do, then again without it. All the ops:
[Edit ops](reference/ops.md).

## Errors you may see

- `forbidden` ("You are a viewer of “Name”; only editors can do that."): ask the owner for edit
  access.
- `not_found` for a cut: the id or name is wrong, or the cut is not shared with you; `cut_list`
  lists yours.
- `invalid_edit` ("Nothing was written. Fix these and try again: …"): a `cut_edit` batch failed
  validation; `details.errors` names the op and the fix.
- HTTP 401 from `/mcp`, or `unauthenticated`: the key is missing, mistyped or revoked.
- `too_many_runs` from `agent_ask`: each person can have three agent requests waiting or running
  at once (on any cut); wait for one to finish or cancel one.

All codes and what to do about them: [Errors, times and refs](reference/errors.md).
