# REST API

Everything the app does goes through this API; the types are in `shared/protocol/` in the repo
and the OpenAPI document is at <https://orb-cut-lite.apps.exowatt.com/api/openapi.json>.

## Basics

- **Auth**: the browser sends the platform SSO headers. Scripts send a personal key:
  `Authorization: Bearer ocl_…` (make one at `/settings/keys`, see
  [Connect phi or Claude Code](mcp.md)). A key acts as its owner, with the same roles.
- **JSON** in and out, except media, render and frame content (binary).
- **Times** are ISO-8601 UTC strings; **timeline positions** are integer frames at the cut's fps.
- **Errors** are a non-2xx status with `{"detail": "...", "code": "..."}`. `detail` is safe to
  show. 400 bad input, 401 not signed in, 403 role too low, 404 unknown or not visible to you,
  409 conflict, 413 too large, 415 unsupported media type, 416 bad Range, 422 invalid cut doc
  (`errors` lists the findings), 503 a dependency is down, 507 server short of disk space.
- **Roles**: owner > editor > viewer. A cut you cannot open answers 404, not 403.

```bash
KEY=ocl_your_key
curl -s -H "Authorization: Bearer $KEY" https://orb-cut-lite.apps.exowatt.com/api/cuts?scope=mine
curl -s -H "Authorization: Bearer $KEY" https://orb-cut-lite.apps.exowatt.com/api/cuts/<id>/doc > cut.json
```

## Endpoints

### Health and identity

| Endpoint | Role | Answer |
| --- | --- | --- |
| `GET /api/health` | public | `{ok, service, version, uptime_s, db, storage}`; 503 when the database is down |
| `GET /api/openapi.json` | public | the OpenAPI document |
| `GET /api/me` | signed in | `{email, name, picture, auth, dev}` |

### Cuts, members, docs, versions

| Endpoint | Role | Answer |
| --- | --- | --- |
| `GET /api/cuts?scope=` | signed in | the cuts you can open, newest `updated_at` first, with your role, the first 4 people and how many have it open now; `scope` is `mine`, `shared` or `all` (default) |
| `POST /api/cuts` | signed in | `{name, description?, doc?}` -> 201 `Cut`; `doc` seeds the timeline (422 if invalid) |
| `GET /api/cuts/:id` | viewer | `Cut`: members, your role, `can_edit`, the live document name |
| `PATCH /api/cuts/:id` | editor (name, description), owner (`general_access`) | `Cut`; a rename shows live |
| `DELETE /api/cuts/:id` | owner | 204; archives the cut and closes every open connection to it |
| `GET /api/cuts/:id/members` | viewer | `Member[]`, owner first |
| `PUT /api/cuts/:id/members` | owner; editor (new people only) | `{email, role}` or `{members: [...]}` -> the full list; `role: "owner"` hands the cut over |
| `DELETE /api/cuts/:id/members/:email` | owner (anyone but themselves); anyone (themselves) | 204 |
| `GET /api/cuts/:id/doc` | viewer | `{doc, version, updated_at}`: the live timeline and the version it is exactly |
| `PUT /api/cuts/:id/doc` | editor | `{doc, summary, base_version?}` -> `{doc, version, repaired}`; replaces the live timeline as one change everyone sees |
| `GET /api/cuts/:id/versions` | viewer | `Version[]`, newest first |
| `GET /api/cuts/:id/versions/:n` | viewer | the version with its `doc` |
| `POST /api/cuts/:id/versions/:n/restore` | editor | like `PUT /doc`; saved as a `restore` version |
| `GET /api/people?q=` | signed in | up to 20 people: those who have used the app, then the Exowatt directory; empty `q`: the people you share cuts with first |

`PUT /doc` with `base_version` is optimistic: if the live timeline is no longer that version, it
answers 409 `{code: "conflict", version, doc}` with the current doc; rebase onto it and retry.
Without `base_version` it overwrites. Invalid docs are repaired when they can be (`repaired:
true`), else 422. JSON bodies of `POST /api/cuts` and `PUT /doc` are limited to 8 MB.

### Media

| Endpoint | Role | Answer |
| --- | --- | --- |
| `GET /api/cuts/:id/media` | viewer | `Media[]` by name |
| `POST /api/cuts/:id/media` | editor | `{name, size, mime}` -> 201 `{media, upload_url}`; 413 over 8 GB, 415 not video/audio/image, 507 short of disk |
| `PUT /api/media/:mid/content` | editor | the raw bytes as the body -> `Media` (`processing`); same bytes as an existing media in the cut answer that media instead |
| `GET /api/media/:mid` | viewer | `Media` |
| `DELETE /api/media/:mid` | editor | 204; 409 `{code: "in_use", clips}` while clips use it, unless `?force=1` |
| `GET /api/media/:mid/content` | viewer | the original, with HTTP Range |
| `GET /api/media/:mid/proxy` | viewer | the edit proxy (video), with Range |
| `GET /api/media/:mid/poster` | viewer | JPEG |
| `GET /api/media/:mid/thumb?t=&h=` | viewer | JPEG filmstrip frame at `t` seconds, `h` 16 to 360 px (default 90) |
| `GET /api/media/:mid/peaks` | viewer | `{has_audio, buckets, per_second, duration, url}` |
| `GET /api/media/:mid/peaks.bin` | viewer | float32 little-endian (low, high) pairs, 120 per second |

Upload in two steps: declare, then stream:

```bash
F=drone.mp4
R=$(curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"name\":\"$F\",\"size\":$(stat -f%z "$F"),\"mime\":\"video/mp4\"}" \
  https://orb-cut-lite.apps.exowatt.com/api/cuts/<id>/media)
curl -s -X PUT -H "Authorization: Bearer $KEY" -H 'content-type: video/mp4' --data-binary @"$F" \
  "https://orb-cut-lite.apps.exowatt.com$(echo "$R" | jq -r .upload_url)"
```

(`stat -f%z` is macOS; use `stat -c%s` on Linux.) `status` then goes `processing` -> `ready`
(or `failed` with `error`); video also gets `proxy_status` -> `ready`.

### Renders and frames

| Endpoint | Role | Answer |
| --- | --- | --- |
| `POST /api/cuts/:id/renders` | editor | `{preset, chapter?, start?, end?}` -> 201 `Render` (queued); `preset` is `preview` or `final`; `chapter` or a `start`/`end` frame range, default the whole cut |
| `GET /api/cuts/:id/renders` | viewer | `Render[]`, newest first |
| `GET /api/renders/:rid` | viewer | `Render`: status, progress, URLs, the chapter manifest when ready |
| `POST /api/renders/:rid/cancel` | editor | `Render` |
| `GET /api/renders/:rid/content` | viewer | `video/mp4` with Range; `?download=1` as an attachment |
| `GET /api/cuts/:id/frame?f=&w=` | viewer | JPEG of timeline frame `f`, `w` 64 to 1920 px (default 640) |

Render status: `queued`, `rendering`, `uploading`, `ready`, `failed`, `cancelled`. A render
refuses (409) while media it needs is still processing, and 422 for an empty range.

### Agent

| Endpoint | Role | Answer |
| --- | --- | --- |
| `POST /api/cuts/:id/agent/runs` | viewer (questions), editor (edits) | `{prompt, model?}` -> 201 `AgentRun`; `model` is `sonnet` (default) or `opus` |
| `GET /api/cuts/:id/agent/runs` | viewer | the last 50 runs, newest first, with queue positions |
| `POST /api/agent/runs/:rid/cancel` | the asker or an editor | `AgentRun` |
| `POST /api/agent/runs/:rid/revert` | editor | `AgentRun` with `reverted_at`; 409 while running, with no edits, or already reverted |

### Personal keys

| Endpoint | Role | Answer |
| --- | --- | --- |
| `GET /api/keys` | signed in | your keys (revoked included), newest first |
| `POST /api/keys` | signed in with SSO | `{name}` -> 201 `{key, secret}`; the secret is shown once |
| `DELETE /api/keys/:id` | signed in with SSO | 204, revokes |

## Live document

Each cut is a Yjs document served by Hocuspocus over a WebSocket at `/collab`, document name
`cut:<cut id>`, with the same auth as the API. Viewers connect read-only. Write the timeline
through the API (`PUT /doc`) or MCP (`cut_edit`) rather than through the socket unless you use
the repo's `shared/ydoc.ts`, which keeps the layout and the activity log right. The server closes
a socket with code 4403 (access removed), 4404 (cut deleted), 1009 (one update over 8 MB), 4413
(the cut's document would pass 32 MB) or 1012 (server restarting; reconnect).
