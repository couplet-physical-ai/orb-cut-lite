# Orb Cut in Studio: model, preview, editing bay

This covers the Edit tab of an open cut. It has three layers, and each one only knows about the
layer below it:

| Layer | Where | What it is |
| --- | --- | --- |
| **Model** | `lib/cut/model/` | Pure TypeScript with no DOM or Svelte: `orb-cut/1` types, the validator, ops and edits, history, snapping, merging, and `resolveFrame` |
| **Preview** | `lib/cut/preview/` | `PreviewEngine`, which plays a doc in the DOM frame-accurately; `MediaCache` (thumbnails and waveforms); generators |
| **Bay** | `components/cut/bay/` | `EditBay.svelte` and its parts: media bin, viewer, timeline, story lanes, inspector, palette, toasts. A `BayController` drives it, and the registries fill it |

The bay talks to the outside world only through the `CutSession` interface in `lib/cut/api.ts`.

## Mounting

```svelte
<script lang="ts">
  import EditBay from "./bay/EditBay.svelte";
  import { cutStore } from "../../lib/cut/store.svelte";
</script>

<EditBay session={cutStore} />
```

`CutWorkspace.svelte` already lazy-loads the bay (`import.meta.glob("./bay/EditBay.svelte")`), so
the bay and its dependencies stay out of the main chunk. The bay fills its parent, which must have
a definite height.

### What the bay does with the session

- **Autosave.** Every edit is one undo step. Edits are passed to `session.save(doc, summary)` 800 ms
  after the last one. `summary` is past tense and joined across the batch, e.g. "moved 3 clips,
  trimmed “Interview A”". The bay passes its pending edits on immediately when ⌘S is pressed (it
  does not `preventDefault`, so the workspace's own ⌘S handler then calls `session.flush()`), when
  it unmounts, and when you leave it.
- **Remote changes.** When `session.remoteChanges.n` changes, the bay adopts `session.doc`. It
  three-way merges any edits it has not passed to the session yet. It shows a toast that names
  the person, such as "Maya moved 3 clips", using `remoteChanges.summary` or else its own diff
  description, and it briefly highlights the clips that changed.
- **409 rebase.** On mount the bay calls `session.setRebase(ctl.rebase)`, and calls
  `setRebase(null)` on unmount. Rebase is a three-way merge: the last write wins per field,
  related fields such as `in`/`out`/`start` move together, and the result is repaired into a legal
  doc.
- **Read-only.** When `canEdit` is false, every editing command is refused with a toast. Playback,
  navigation, selection and view commands keep working.
- **Optional members.** The bay uses these when the session provides them:
  - `presence` and `setPresence({frame, selection})` (debounced 250 ms, or 1 s while playing)
  - `jobs` (spinner)
  - `importFiles(paths)` (the bin's Import button)
  - `mediaUrl` and `posterUrl` (web/dev), `members` (names)
  - `saveState === "offline"` (an offline chip)
- **Header chips.** The bay shows its own save chip (saved, edited, saving, offline, conflict,
  error with Retry, view-only) and presence chips in its top bar. Only the bay knows about edits
  it has not passed on yet, so a workspace header save chip can be hidden while the bay is
  showing.

## Extension points

Each `register*` call returns a disposer. Registrations are reactive: the palette, the help sheet,
the tool palette and the inspector update live. Registrations made later win, and that includes
shortcuts. All of the built-ins are registered the same way in `bay/builtins.ts` and
`bay/tools.ts`, so they are the reference examples.

### Commands: `registerCommand(def)`

```ts
import { registerCommand, registerShortcut } from "components/cut/bay/registry.svelte";
import { setClips } from "lib/cut/model";

registerCommand({
  id: "clip.mute",
  title: "Mute selected clips",
  group: "Clip",                     // palette and help section
  keywords: "silence volume",        // extra search words for the palette
  enabled: (ctl) => ctl.sel.clips.length > 0,
  run: (ctl) => ctl.commit(setClips(ctl.doc, ctl.sel.clips, { volume: 0 }, "Mute clips")),
  // readonly: true                  // allowed on a view-only cut (playback/view only)
  // checked: (ctl) => …             // toggles: shown with a check mark
  // hidden: true                    // shortcut-only helper, not listed in the palette
});
```

- Make every change to the doc with `ctl.commit(edit)`. An `Edit` from `lib/cut/model` carries:
  - `label`: imperative, used for undo ("Undo Mute 2 clips")
  - `summary`: past tense, used for saves and other people's toasts
  - `ops`: invertible ops
  - optionally `coalesce`, which merges repeated edits into a single undo step, e.g. while
    dragging a slider
- `commit` validates the result and refuses an edit that would make the doc invalid (or make a
  clip shorter than one frame, which the cloud allows but no edit should), showing a toast.
- Call commands with `ctl.run(id, args)`.

### Shortcuts: `registerShortcut(def)`

```ts
registerShortcut({ keys: "mod+alt+m", command: "clip.mute" });
registerShortcut({ keys: ["alt+left", "alt+,"], command: "clip.nudge", args: -1, repeat: true, when: (c) => c.sel.clips.length > 0 });
```

- In `keys`, `mod` is ⌘ on macOS and Ctrl elsewhere. Keys are matched by `KeyboardEvent.code`, so
  `shift+/` is `?` and the result doesn't depend on keyboard layout.
- Shortcuts fire only when focus is on the page body or inside the bay, and never while typing in
  a field.
- The app's own shortcuts always pass through: ⌘1–4, ⌘J, ⌘, and ⌘S.

### Tools: `registerTool(def)`

```ts
registerTool({
  id: "slip", label: "Slip", key: "y", icon: "M4 12h16M8 8l-4 4 4 4M16 8l4 4-4 4",
  hint: "Drag a clip to slip its source in/out",
  cursor: (hit) => (hit.clip ? "ew-resize" : null),
  down: (ctl, hit, e) => (hit.clip ? slipDrag(ctl, hit.clip, e) : null), // returns a DragSession
});
```

- `down` is called with a `TimelineHit`, which gives the frame, track, clip, edge, area and the
  scene/chapter/marker under the pointer.
- It returns a `DragSession` `{move, up, cancel}`. While dragging, call `ctl.preview(edit)` to show
  a live ghost, then `ctl.commit(edit)` on `up`.
- `guide` draws a hover line, as the blade tool does.
- `icon` is SVG path data on a 24×24 viewBox, or the name of a `BayIcon`.

### Inspectors: `registerInspector(def)`

```ts
registerInspector({
  id: "clip-color", title: "Color", order: 15,          // lower = higher in the panel
  applies: (ctl) => ctl.selKind === "clips",
  component: ColorInspector,                            // Svelte component with prop { ctl }
});
```

- Every inspector whose `applies` returns true for the current selection is shown, sorted by
  `order`.
- The built-in inspectors:

  | Inspector | `order` |
  | --- | --- |
  | Clip | 10 |
  | Generator | 20 |
  | Scene | 30 |
  | Chapter | 40 |
  | Marker | 50 |
  | Sequence (nothing selected) | 90 |

- `inspectors/Row.svelte` and `inspectors/Num.svelte` are the building blocks for fields. `Num` is
  a scrubbable number field.

### Generators (clips without media): `registerGenerator(def)`

```ts
import { registerGenerator } from "lib/cut/preview";

registerGenerator({
  kind: "countdown", label: "Countdown", hint: "Big numbers counting down", seconds: 5, track: "overlay",
  defaults: () => ({ kind: "countdown", from: 5 }),
  name: (g) => `Countdown ${g.from}`,
  render: (el, g, { width, height }) => { el.textContent = String(g.from); },  // a full-frame box in doc px
  swatch: () => "#3a3f4b",
});
```

- The built-in kinds are `title` (text, subtitle, align, style, with presets in `TITLE_PRESETS`)
  and `solid` (color). These are the two kinds that the `orb-cut/1` contract and the CLI renderer
  understand.
- A new kind is saved as it is, but neither renderer draws it: `orb cut render` leaves it out with a
  warning, and the preview shows nothing for it (`resolveFrame` keeps to the kinds in
  `RENDERED_GENERATORS`), so the preview never shows what the render won't. To draw a new kind,
  teach `orb/cut/render.py`, add it to `RENDERED_GENERATORS` (`model/resolve.ts`), and extend the
  parity fixture (`tests/fixtures/cut-resolve-parity.json`).
- The media bin lists every registered generator. Dragging one onto the timeline adds a clip.

## Compositing: `resolveFrame` is the spec

`model/resolve.ts` `resolveFrame(doc, frame)` answers what a given frame shows and plays: the
layers bottom to top, plus each draw's source frame, alpha, brightness and fit, plus the audio
gains, plus the current scene and chapter. It is pure.

- `PreviewEngine` draws exactly what it returns.
- The background is always opaque: `doc.background` parsed as `orb/cut/doc.py` `parse_color` does
  (`parseColor`; black when it can't be parsed), its alpha dropped (`opaqueBackground`).
- `tests/fixtures/cut-resolve-parity.json` holds small docs with what each frame draws and the
  background colour; `tests/cut-resolve.test.ts` and `tests/test_cut_parity.py` (render.py's
  `plan`) both check them.
- Its fade and transition ramps are the ffmpeg `fade` ramps that `orb cut render` applies:
  - fade in: `k/N`
  - fade out: `(dur-k)/N`
  - crossfade: the incoming clip at alpha `j/D`
  - dip to black: brightness down over `⌊D/2⌋`, then up
- `tests/cut-resolve.test.ts` composites `resolveFrame` and checks it against the pixel values that
  `tests/test_cut_render.py` asserts on real renders.

If you change the semantics, change both renderers and both tests.

## The session store: what every surface reads (Wave 2 starts here)

`lib/cut/store.svelte.ts` (`cutStore`) owns one cut's bridge process and every piece of state the
Edit, Present and Live tabs show. Nothing in a component derives readiness, progress or live state
on its own: it reads these.

### Readiness: `cutStore.readiness` (A3 §3.1)

One pure derivation, `deriveReadiness(input, now)` in `lib/cut/readiness.ts`, from the store's
`readinessInput()`. It yields:

- `items`: the status sheet rows, in `ITEM_ORDER` — `connection`, `media`, `published`, `monitor`
  (only while the stage has a render), `screens`, then one `sim:<chapterId>` per chapter bound to
  the live sim (`simChapters(doc)`). Each has `tone` (ok / working / waiting / warn / error / off),
  `title`, `status` (the full sentence, already formatted), optional `detail`, `progress`, `action`
  (`{label, run}` — Retry / Cancel / Try now / Publish), `blocks` and `degrades` (which goals).
- `goals`: `edit`, `present`, `live` → `{tone: ready | degraded | working | blocked, line}`. The
  line is the whole sentence ("Can't go live: nothing published", "Ready to present · version 12").
- `pillText(readiness, tab, now)` → the one header pill `{text, tone}`: a running job first
  ("Publishing · step 2 of 4 · 30%"), else an error, else that tab's goal line.
- `canDo(readiness, goal)` for enabling buttons.

Media never blocks anything (A1 P1): a clip that is still in the cloud degrades Edit/Present and
says so. Only the connection and "nothing published" block.

### Progress: `lib/cut/progress.ts` (A3 §3.3)

Every progress string goes through `progressLine(label, progress, {mode, elapsedMs}, files)`.
`mode: "pill"` is short (label · k of n · %); `"detail"` adds bytes/frames and the ETA. Units:
`bytes` ("48 of 280 MB"), `frames`, `files` ("2 of 5"), `permille` (percent only). The ETA comes
from `EtaEstimator` (EWMA, shown after 3 s and 3 %, hidden when it balloons); the store keeps one
per job and writes `job.etaS`. Never format bytes or percentages anywhere else.

### Jobs: `cutStore.jobs`, `jobFor(key)`, `cancelJob(key)`

`Job` is `{key, label, done, total (0 = unknown), unit, step, steps, file, detail, startedAt,
etaS, cancellable, queued, files, count}`. Keys: `pull` (the timeline's media), `pull-all` (Available
offline), `render-pull` (the monitor picture), `import` (`count` = its files), `render`, `publish`,
`live-sim-start` and `live-sim-stop` (the live sim's start and this computer's Stop). `cancelJob` sends
`cancel {target}` to the bridge; a cancelled pull puts its ids back to `{state: "cloud"}`.

### Media: download once, used first (A1 P1/P4/P5)

- `mediaStatus[id]`: `local {path}` · `cloud` · `queued` · `downloading {bytes, total}` ·
  `failed {reason, retryable, attempt, retryAt}` · `unavailable {reason}` (still uploading).
  `mediaState(id)` is the same with `cloud` as the default.
- `wantedMedia` = `usedMediaIds(doc)`: the ids on the timeline, in timeline order. On `ready` and
  whenever the doc changes (`save()` or a remote doc), the store pulls the newly wanted ids only.
  The bin's unused media stays in the cloud until a clip uses it; `prefetch(ids)` warms it.
- `pullMedia(ids?, {priority})` runs one pull at a time; ids asked for meanwhile are queued
  (`pullNext`), and `markAsked` shows them as `queued` at once (a Download on a bin file during the
  timeline's pull says "Waiting to download", not "In the cloud"). `pullAll()` (key `pull-all`, low priority) is the "Available offline" switch,
  persisted as `offline` (localStorage `orb.cut.offline`, `setOffline(on)`).
- Retryable failures back off per `MEDIA_RETRY_BACKOFF_S`; non-retryable ones wait for
  `retryMedia(id?)`. `posterPath(id)` / `posters` and `streamUrl(id)` (the bridge's media server,
  null in the mock) are the fallbacks while a file is not local.
- The render is pulled first when a monitor is up (`monitorVisible` via `setMonitorVisible`, or
  the tab is not Edit); otherwise after the timeline pull.
- `thumbs(mediaId, times, height?)` → a local path per time (null in a slot ffmpeg could not fill;
  every slot null without a bridge, before the file is local, or on an older CLI) and
  `peaks(mediaId, buckets?)` → `{path, buckets, duration, per_second}` (`path: null` = no audio; the whole
  thing null when the session cannot): the bridge's cached filmstrips and audio peaks for a *local*
  file. Neither rejects; the strip is decoration, draw the fallback.
- `prefetch(ids)` applies its reply too: `queued` ids show as `queued` before the first
  `media_state`, ids the bridge already had become `local` at once.

#### Wave 2 additions (additive; the public API before them is unchanged)

`CutSession` (`api.ts`) now declares the optional members the bay, the monitors and the pill
read from the real store — `mediaState`, `posterPath`, `streamUrl`, `prefetch`, `readiness`,
`liveFor`, `thumbs`, `peaks` — so a surface can take a `CutSession` and feature-detect them.
`MockCutSession` implements all of them (`thumbs` resolves nulls, `peaks` null, `liveFor()` `film`).
`liveSim` (`LiveSimState`: `state`, `source_id`, `error`, `status`, `summary`) mirrors the
bridge's `live_sim` events; `syncedChanged` / `syncedError` carry what `synced` said. A `frame`
event is only admitted while `liveSimWatching` (one still in flight after `liveSimUnwatch()` is
not a picture). The bridge's protocol itself is pinned by `tests/cut-bridge-contract.test.ts`:
it replays `tests/fixtures/bridge-transcript.jsonl`, a recording of the real `orb cut bridge`
(re-record with `ORB_RECORD_TRANSCRIPT=1 uv run pytest tests/test_cut_contract.py` in the repo
root) through the store and checks what it ends up believing.

### Connection, cache and parking

- `status` (starting / ready / reconnecting / failed / closed) and `stream` (the SSE state), plus
  `reconnectAttempt`. `synced` is false after a `cached: true` ready until the bridge's `synced`
  event (`readyFromCache` says which happened). `transferring` is true while a transfer op is in
  flight.
- Switching cuts parks the old bridge (`parkedCuts`, at most `MAX_PARKED_BRIDGES`) while its
  transfers finish; reopening adopts it. `closeParked()` runs on quit.
- **Asks survive the switch (FIX3B MINOR-C).** `park()` hands the cut's `pullNext` to the parked
  bridge and `adopt()` gives it back; a pull that ended while parked runs the asks first on the
  next settled doc (`afterDocSettled` → `pullNextGroup()`), before the timeline pull. When the
  parked bridge goes (grace, `MAX_PARKED_MS`, eviction) its non-offline asks move to `leftAsks`
  (by cut id, in memory only), and `open()` hands them to the next bridge of that cut, which asks
  them at high priority on its first ready. `cancelOffline()` puts bin files nobody else asked for
  back to `cloud`.
- A bridge process exit (`onStatus` → reconnecting / failed) ends a sim this computer ran:
  `simLost()` turns `liveSim` starting / connected / reconnecting into `failed` with the reason
  (a new process runs no pump), and the Live sim panel says it (`pumpEndLine(state, error)`).

### What holds Studio's self-update: `relaunchWork` (FIX3B MAJOR-D)

Relaunch-to-update goes through the quit gate, which saves edits and closes every bridge, parked
ones too. So the update store asks Orb Cut first: the store registers
`updates.watchCut(() => cutStore.relaunchWork)` when it loads, and `updates.hold` (the sidebar row,
Settings › Updates and `relaunch()`) reads it through `relaunchHold()` in `lib/updates.ts`.
`relaunchWork` (reactive, a `CutWork` or null) covers the open cut and every parked bridge:

| Field | Holds while |
| --- | --- |
| `sim` | this computer's pump is starting / connected / reconnecting, or a `live-sim-start` job runs, and its bridge is `ready` |
| `publish` | a publish runs (its step) or waits for the connection |
| `unsaved` | `saveState` is offline / error / conflict (pending and saving are flushed by the gate) |
| `upload` | an `import` runs (`count` files) |
| `render` | a `render` runs |
| `download` | a `pull` / `pull-all` (k of n) or `render-pull` (the monitor picture) runs |

One sentence per kind, most important first, then "Also: …" for the rest. A callback that throws
is logged and never blocks Relaunch. Parked bridges are a plain Map, so `parkedRev` is bumped on
every parked change that matters.

### Publish (A3 §3.4, Rule B)

`publish()` while reconnecting queues (`publishState.phase === "queued"`, a job with
`queued: true` and the label "Publishes when connected") and goes out on the next `ready`;
`cancelPublish()` resolves it `{cancelled: true}`. A failure records the step it stopped at
(`publishState.step`, from the last progress label).

`publishState` is a `CutPublishState`: readiness's `PublishState` (which carries `uncertain` and
`lateCancel` itself) plus `uploadUnknown`. They say what a Cancel couldn't take back, from the
bridge's 499 reply (FIX3 py-publish), whose other fields `BridgeError.extra` keeps (`live`,
`upload`, `cancelled`…):

| Flag | Reply | Present says |
| --- | --- | --- |
| `uncertain` | 499 `uncertain: true, live: "unknown"` (the switch's answer was lost) | "Publish cancelled while the presentation was switching to version N. It may or may not have switched." The Published row warns "Publish cancelled mid-switch · may or may not be live", and the store re-reads the stage and versions (`refreshLive`) |
| `lateCancel` | success with `cancel_too_late: true` | "Version N went live before Cancel reached it." |
| `uploadUnknown` | 499 `live: "unchanged", upload: "unknown"` (the upload's last request was cut off) | "Publish cancelled. Version N is still live." plus `UPLOAD_MAY_FINISH`: "The upload may still finish on Orb Studio Cloud as an unused version." |

### Live and the live sim (A4 §5, §7)

- `live(cmd)` never toasts: `livePending {op, since}` while a command is in flight, `liveError
  {op, message, at}` after a failure (`clearLiveError()`); surfaces show these inline.
- `liveMode` (`auto | film | live`, cut-wide, `setLiveMode(mode)` is optimistic and reverts on
  failure) and `liveSource` (`{source_id, label, state, chapters, fps, last_frame_ts}` or null)
  come from the stage and `live_source` events. `liveFor()` applies the C1 rule (`liveFor()` in
  `stage.ts`, truth table in `tests/fixtures/livefor-cases.json`): what the monitor should show
  right now, `film` or `live`.
- `liveFrame {hdr, url, at}` is the latest admitted frame (`admitFrame`: this stage's seq or
  within `ADMIT_FRAMES` of the position); `liveFramesDropped` counts the rest. `liveSimWatching`
  is on between `liveSimWatch()` / `liveSimUnwatch()`; `liveSimStart(opts)` / `liveSimStop()` /
  `liveSimStatus()` drive the synthetic source. `liveSimWatchFrom` (`"pump"`, `"cloud"` or null)
  and `liveSimWatchError` say where the watched picture comes from and why the cloud's carrier
  can't get it (from the watch reply and every status); the Live sim panel shows them.
- `onStageApplied(cb)` runs after every stage change (for monitors that re-anchor playback).

### Mock modes: `?cutmock=<mode>`

`mock-bridge.ts` speaks the same C3 protocol. `mockModeFrom(urlFlag("cutmock"))`:

| Mode | What it pretends |
| --- | --- |
| `fast` (default, `?cutmock`) | a warm cache: `ready {cached: true}` with every file local, then `synced` |
| `slow` | a cold cache: per-file `media_state` and progress, a 4-step publish, posters on request |
| `fail` | the third pulled file fails once (retryable), publish fails at Uploading with a 502 |
| `livesim` | a synthetic source comes up on `ch_tech` and streams SVG frames at 2 fps |

`&sim=<story>` picks the live-sim story (`MockSim`: `here`, `notplaying`, `elsewhere`, `fail`,
`slowstart`, `idle`). `&publish=<story>` (`MockPublish`, any mode but `fail`) says how a Cancel
during Uploading ends, so QA reaches each publish outcome without injecting state; the last step
then takes 4 s at speed 1, time enough to press Cancel:

| `?publish=` | The Cancel during Uploading |
| --- | --- |
| `normal` (default) | wins: a plain 499, nothing switches |
| `uncertain` | 499 `{cancelled, uncertain, retryable: false, live: "unknown"}`; the switch lands anyway |
| `late` | is ignored: the reply carries `cancel_too_late: true` |
| `upload` | 499 `{cancelled, live: "unchanged", upload: "unknown"}`; nothing switches |

The fixture cut carries one bin-only clip (`b-roll-spare.mp4`) so the "in the cloud" state is
visible. `MockCutSession` (`mock.svelte.ts`) carries `mediaStatus`, `posters` and `prefetch` for
the bay harness.

## Development

```bash
# fixtures (ffmpeg): counters, a portrait clip, a score, a still → /tmp/orb-cut-fixtures/bay
bash src/components/cut/bay/dev/fixtures.sh

# the bay on its own, with MockCutSession (http://127.0.0.1:5288/src/components/cut/bay/dev/)
npx vite --config src/components/cut/bay/dev/vite.config.ts --port 5288
```

Harness query flags:

| Flag | Effect |
| --- | --- |
| `?readonly` | view-only cut |
| `?empty` | empty cut |
| `?presence` | collaborator presence chips |
| `?remote` | a collaborator edits every 6 s |
| `?latency=ms` | save latency |
| `?fixtures=/dir` | another fixtures directory |
| `?size=1440x900` | pins the bay to that size, for screenshots |

- In dev builds, `window.__orbCutBay` is the controller and `window.bay.session` is the mock.
- `MockCutSession` (`lib/cut/mock.ts`) provides `simulateRemote(change, by, summary)`,
  `movePresence()` and `saves`.

Tests (vitest, `tests/cut-*.test.ts`):

| File | Covers |
| --- | --- |
| `cut-model` | validator rules (the same verdicts as `orb/cut/doc.py` and the cloud on `fixtures/cut-docs.json`), time/timecode, ids, snapping |
| `cut-ops` | every edit and its inverse; random op sequences (`CUT_SEEDS=4000` for a long run) |
| `cut-ops` (cont.) | split/trim/ripple edge cases, transitions, scenes/chapters, history coalescing, three-way merge and rebase |
| `cut-resolve` | `resolveFrame`, including parity with the CLI renderer |
| `cut-mock` | the session contract; also a compile-time check that the store satisfies `CutSession` |
| `cut-mock-bridge` | the mock bridge's modes: cached ready, per-file media_state, pull order and `all`, stepped publish and cancel, the fail mode, the live sim |
| `cut-store` | the store against a scripted bridge: pulls, retries, offline, parking, Rule B publish, live errors, frames |
| `cut-readiness` | every item/goal/pill line of A3 §3.1 |
| `cut-progress` | the formatter and `EtaEstimator` |
| `cut-livefor` | the C1 rule on `fixtures/livefor-cases.json`, frame admission |
| `cut-bay` | registries and key handling; the controller's undo, autosave, read-only, remote and rebase behaviour |
