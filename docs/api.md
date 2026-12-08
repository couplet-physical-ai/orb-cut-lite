# REST API

Everything the app does goes through this API; the types are in `shared/protocol/` in the repo
and the OpenAPI document is at <https://orb-cut-lite.apps.exowatt.com/api/openapi.json>.

## Basics

- **Auth**: the browser sends the platform SSO headers. Scripts send a personal key:
  `Authorization: Bearer ocl_…` (make one at `/settings/keys`, see
  [Connect phi or Claude Code](mcp.md)). A key acts as its owner, with the same roles.
- **JSON** in and out, except media, render and frame content (binary). Send JSON bodies with
  `content-type: application/json`; anything else (`text/plain`, a form, no header) is 415
  `unsupported_media_type`. The raw upload `PUT /api/media/:mid/content` takes the file's own type.
- **Body size**: request bodies under `/api` and `/mcp` are capped at 9 MB (413 `too_large`,
  also for chunked bodies), except the raw upload.
- **Browsers on other sites are refused**: a `POST`, `PUT`, `PATCH` or `DELETE` (and the `/collab`
  and `/api/collab` WebSocket) whose `Origin` is not Orb Cut Lite itself, or whose `Sec-Fetch-Site` is `same-site` or
  `cross-site`, is 403 `cross_site`. Scripts, the `ocl` CLI and MCP clients send neither header
  and are not affected (only `Origin` and `Sec-Fetch-Site` count, never `Sec-Fetch-Mode`).
- **Times** are ISO-8601 UTC strings; **timeline positions** are integer frames at the cut's fps.
- **Errors** are a non-2xx status with `{"detail": "...", "code": "..."}`. `detail` is safe to
  show. 400 bad input, 401 not signed in, 403 role too low (or `cross_site`), 404 unknown or not
  visible to you, 409 conflict, 413 too large (`too_large`), 415 unsupported media type, 416 bad
  Range, 422 invalid cut doc (`errors` lists the findings), 429 busy (`too_many_runs` for the
  agent, `busy` for uploads, `too_many_codes` / `rate_limited` for the Mac app's sign-in, with
  `Retry-After`), 503 a dependency is down, 507 server short of disk space.
- **Roles**: owner > editor > viewer. A cut you cannot open answers 404, not 403.

```bash
KEY=ocl_your_key
curl -s -H "Authorization: Bearer $KEY" https://orb-cut-lite.apps.exowatt.com/api/cuts?scope=mine
curl -s -H "Authorization: Bearer $KEY" https://orb-cut-lite.apps.exowatt.com/api/cuts/<id>/doc > cut.json
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"name":"From a script"}' \
  https://orb-cut-lite.apps.exowatt.com/api/cuts
```

(`curl -d` sends `application/x-www-form-urlencoded` unless you add the `content-type` header,
which the API answers with 415.)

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
| `DELETE /api/cuts/:id/members/:email` | owner (anyone but themselves); anyone (themselves) | 204; leaving yourself is 403 when it would give you more through general access (a viewer on an "anyone can edit" cut): ask the owner to remove you |
| `GET /api/cuts/:id/doc` | viewer | `{doc, version, updated_at}`: the live timeline and the version it is exactly |
| `PUT /api/cuts/:id/doc` | editor | `{doc, summary, base_version?}` -> `{doc, version, repaired}`; replaces the live timeline as one change everyone sees |
| `GET /api/cuts/:id/versions` | viewer | `Version[]`, newest first |
| `GET /api/cuts/:id/versions/:n` | viewer | the version with its `doc` |
| `POST /api/cuts/:id/versions/:n/restore` | editor | like `PUT /doc`; saved as a `restore` version |
| `GET /api/people?q=` | signed in | up to 20 people: those who have used the app, then the Exowatt directory; empty `q`: suggestions, the people you share cuts with first (most shared cuts), then other recent users, never you |

`GET /api/cuts` items (`CutSummary`) carry `members` (the owner, then members by name, at most 4)
and `live` (how many people have the cut open now), besides `member_count`.

`PUT /doc` with `base_version` is optimistic: if the live timeline is no longer that version, it
answers 409 `{code: "conflict", version, doc}` with the current doc; rebase onto it and retry.
Without `base_version` it overwrites. Invalid docs are repaired when they can be (`repaired:
true`), else 422. JSON bodies of `POST /api/cuts` and `PUT /doc` are limited to 8 MB.

### Media

| Endpoint | Role | Answer |
| --- | --- | --- |
| `GET /api/cuts/:id/media` | viewer | `Media[]` by name |
| `POST /api/cuts/:id/media` | editor | `{name, size, mime}` -> 201 `{media, upload_url}`; 413 over 8 GB, 415 not video/audio/image, 507 short of disk |
| `PUT /api/media/:mid/content` | editor | the raw bytes as the body -> `Media` (`processing`); same bytes as an existing media in the cut answer that media instead; 429 `busy` with `Retry-After: 5` when the server already takes 4 uploads (retry the same URL) |
| `GET /api/media/:mid` | viewer | `Media` |
| `DELETE /api/media/:mid` | editor | 204; 409 `{code: "in_use", clips}` while clips use it, unless `?force=1` |
| `GET /api/media/:mid/content` | viewer | the original, with HTTP Range (inline for playable types, else a download named after the media) |
| `GET /api/media/:mid/proxy` | viewer | the edit proxy (video), with Range |
| `GET /api/media/:mid/poster` | viewer | JPEG |
| `GET /api/media/:mid/thumb?t=&h=` | viewer | JPEG filmstrip frame at `t` seconds, `h` 16 to 360 px (default 90) |
| `GET /api/media/:mid/peaks` | viewer | `{has_audio, buckets, per_second, duration, url}`; 404 `no_peaks` for audio over 6 h (no waveform) |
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
(or `failed` with `error`); video also gets `proxy_status` -> `ready`. Media with sound get
`audio_levels` (`{lufs, peak_db, mean_db, true_peak_db}`: integrated loudness, sample peak, mean
volume, true peak in dBTP; `true_peak_db` on files measured since 0.4.1), measured while processing (older media in the background); `null` when the file has no audio.

### Renders and frames

| Endpoint | Role | Answer |
| --- | --- | --- |
| `POST /api/cuts/:id/renders` | editor | `{preset, chapter?, start?, end?}` -> 201 `Render` (queued); `preset` is `preview`, `final` or `master`; `chapter` or a `start`/`end` frame range, default the whole cut |
| `GET /api/cuts/:id/renders` | viewer | `Render[]`, newest first |
| `GET /api/renders/:rid` | viewer | `Render`: status, progress, URLs, the chapter manifest when ready |
| `POST /api/renders/:rid/cancel` | editor | `Render` |
| `GET /api/renders/:rid/content` | viewer | `video/mp4` with Range; `?download=1` as an attachment |
| `GET /api/cuts/:id/frame?f=&w=` | viewer | JPEG of timeline frame `f`, `w` 64 to 1920 px (default 640); 500 `render_failed` "Frame N could not be drawn." when the renderer fails (details in the server log) |

Render status: `queued`, `rendering`, `uploading`, `ready`, `failed`, `cancelled`. A render
refuses (409) while media it needs is still processing, and 422 for an empty range. A render that
runs too long (about twice the range's length times `MEDIA_TIMEOUT_FACTOR`, at least 10 min) is
stopped and fails "The render took too long (over …) and was stopped."

Downloads (`?download=1`, media originals that are not playable) name the file in
`content-disposition` twice: `filename=` with an ASCII fallback (other characters become `_`) and
`filename*=UTF-8''…` with the real name, which browsers prefer ("Launch — v2.mp4" works).

### Agent

| Endpoint | Role | Answer |
| --- | --- | --- |
| `POST /api/cuts/:id/agent/runs` | viewer (questions), editor (edits) | `{prompt, model?}` -> 201 `AgentRun`; `model` is `sonnet` (default) or `opus`; 429 `too_many_runs` when you already have 3 requests waiting or running (on any cut) |
| `GET /api/cuts/:id/agent/runs` | viewer | the last 50 runs, newest first, with queue positions |
| `POST /api/agent/runs/:rid/cancel` | the asker or an editor | `AgentRun` |
| `POST /api/agent/runs/:rid/revert` | editor | `AgentRun` with `reverted_at`; 409 while running, with no edits, or already reverted |

Revert undoes the run's changes that nobody changed since; a clip or scene the run only shifted (a
ripple) is shifted back from where it is now, so a later trim or move by someone else rides along.

### Personal keys

| Endpoint | Role | Answer |
| --- | --- | --- |
| `GET /api/keys` | signed in | your keys (revoked included), newest first |
| `POST /api/keys` | signed in with SSO | `{name}` -> 201 `{key, secret}`; the secret is shown once |
| `DELETE /api/keys/:id` | signed in with SSO | 204, revokes; live `/collab` connections opened with the key close at once (4403) |
| `DELETE /api/keys/self` | a personal key | 204, revokes the key the request is made with (its live connections close, 4403); a sign-in session gets 400 `not_a_key` |

### Orb Cut Lite for Mac sign-in

The Mac app gets its own personal key through the browser, PKCE style: the key never appears in
a URL.

| Endpoint | Role | Answer |
| --- | --- | --- |
| `POST /api/desktop/codes` | signed in with SSO (a key gets 403 `key_cannot_manage_keys`) | `{state, challenge, port, device}` -> 201 `{code, redirect_url, expires_at}`: a one-time code valid 120 s and the redirect back to the app, always `http://127.0.0.1:<port>/auth/callback?code=…&state=…`; 10 codes per person per 10 minutes (429 `too_many_codes`) |
| `POST /api/desktop/exchange` | none: the code is the credential | `{code, state, verifier}` -> 201 `{secret, key, email, name}`; the key is named `Orb Cut Lite for Mac (<device>)` and replaces the Mac's previous one; 400 `invalid_code` for any code that is unknown, used, expired or does not match the state and verifier; 409 `too_many_keys`; 429 `rate_limited` |

`state` is 16 to 128 characters of `A-Z a-z 0-9 _ -`; `challenge` is
`base64url(sha256(verifier))` without padding (43 characters); `verifier` is 43 to 128 characters
of `A-Z a-z 0-9 . _ ~ -`; `port` is 1024 to 65535; `device` is the Mac's name, 1 to 64 characters
without control characters. A code works once, even when the exchange fails.

## Live document

Each cut is a Yjs document served by Hocuspocus over a WebSocket at `/collab`, document name
`cut:<cut id>`, with the same auth as the API. The same socket answers at `/api/collab`: connect
there with `Authorization: Bearer ocl_…` (the platform passes a personal key through only under
`/api`). Viewers connect read-only. Write the timeline
through the API (`PUT /doc`) or MCP (`cut_edit`) rather than through the socket unless you use
the repo's `shared/ydoc.ts`, which keeps the layout and the activity log right.

What the server enforces on the socket:

- A browser upgrade from another site (`Origin` / `Sec-Fetch-Site`, as above) gets 403.
- `chat`, `jobs` and `info` are the server's: a client change to them is undone at once and the
  socket closed with 1008 (reconnect is fine: it converges). Three such changes by one person in
  10 minutes shut them out of that cut for the rest of the window (4403, "Too many changes to
  parts of this cut only the server writes").
- Activity-log entries a client adds always carry its own signed-in person (`by`, `name`, `kind:
  "human"`, no agent fields); anything else it adds to the log is removed and changes to older
  entries are undone.
- Awareness: one connection speaks for at most 4 client ids, and a state larger than 4096 bytes
  of JSON is dropped.

Close codes: 4403 (access removed, a revoked personal key, or the lockout above), 4404 (cut
deleted), 1009 (one update over 8 MB), 4413 (the cut's document would pass 32 MB), 1008 (a write
to a server-owned part; reconnect) or 1012 (server restarting; reconnect).
