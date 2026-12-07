# Vendored: the Orb Studio Cut edit bay, preview and model

Source: **`Exowatt-ExoDyne/orb` at `e9a73570b4c390e210fb3f7c3916e4404b66f353`** (`app/src`, `app/tests`),
extracted read-only to `/tmp/orbsrc/` (re-extract:
`cd ~/exowatt/orb && git archive e9a7357 app/src app/tests app/vite.config.ts app/tsconfig.json app/index.html app/scripts orb/cut | tar -x -C /tmp/orbsrc`).

Vendored on 2026-11-17 for Orb Cut Lite (foundation wave). Files were copied verbatim and every
relative `import` was rewritten mechanically to the new layout (resolve the upstream target,
map it, recompute the relative path). Anything else that differs from upstream is listed under
[Local modifications](#local-modifications). Keep this file current when you change a vendored file.

## File map

| Upstream (`app/src/…`) | Here | Notes |
| --- | --- | --- |
| `lib/cut/model/*.ts` (types, ids, time, doc, validate, ops, edits, merge, snap, resolve, describe, index) | `shared/model/*.ts` | verbatim (pure TS: no DOM, Svelte or Node) except the palettes (see 21); imported by server and web |
| `components/cut/bay/**` except `DevHarness.svelte`, `dev/` | `web/cut/bay/**` | EditBay, BayBar, BayIcon, CommandPalette, Inspector, MediaBin, MediaThumb, ShortcutHelp, StoryLanes, StoryPanel, Timeline, Toasts, TrackHeader, TrackLane, Viewer, builtins, controller.svelte, paint, registry.svelte, tools, `inspectors/*` |
| `components/cut/{Avatar,ProgressBar,StatusLine}.svelte` | `web/cut/components/` | verbatim |
| `lib/cut/preview/**` (engine, generators, pending, thumbs, index) | `web/cut/lib/preview/` | verbatim |
| `lib/cut/api.ts` | `web/cut/lib/api.ts` | the `CutSession` seam; modified |
| `lib/cut/format.ts` | `web/cut/lib/format.ts` | modified (`timeAgo` inlined) |
| `lib/cut/progress.ts` | `web/cut/lib/progress.ts` | verbatim |
| `lib/cut/readiness.ts` | `web/cut/lib/readiness.ts` | trimmed to types |
| `lib/cut/mock.ts`, `lib/cut/mock.svelte.ts` | `web/cut/lib/` | `MockCutSession` (tests, harness); modified |
| `lib/cli/cut-events.ts` | `web/cut/lib/cut-events.ts` | trimmed to the people/progress types |
| `lib/platform/{index,types,web}.ts` | `web/cut/platform/` | rewritten: web only |
| `lib/shortcuts.ts`, `lib/focusTrap.ts` | `web/cut/lib/` | verbatim |
| `styles/app.css` | `web/cut/styles/app.css` | verbatim (global tokens; `web/main.ts` imports it) |
| `lib/cut/README.md` | `web/cut/README.md` | verbatim upstream architecture notes (paths in it are the orb repo's) |

Not vendored (Studio/desktop only): `components/cut/bay/DevHarness.svelte` + `bay/dev/` (the
dev harness), `lib/platform/tauri.ts`, `lib/platform/quit.ts`, `lib/cut/bridge.ts`,
`lib/cut/live-binding.ts`, `lib/cut/stage.ts`, `lib/cut/steps.ts`, `lib/cut/sync.ts`,
`lib/cut/merge.ts`, `lib/cut/mode.ts`, `lib/cut/mock-bridge.ts`, `lib/cut/store.svelte.ts`,
`lib/cut/list.svelte.ts`, `lib/projects.ts`, the rest of `lib/cli/*`, and
`components/cut/{live,present}/**`, `CutWorkspace`, `CutList`, `ShareSheet`, `ReadinessPill`,
`ReadinessPanel`, `EditFallback`, `CutIcon`. The only external runtime dependency of the vendored
code is `svelte`; `@tauri-apps/*` is gone.

## Local modifications

Every change beyond the mechanical import rewrite:

1. **`web/cut/platform/{types,web,index}.ts` (rewritten).** Orb Studio ran on Tauri or an HTTP
   bridge to the orb CLI. Here the platform is web only: `kind: "web"`, `fileUrl(path)` is the
   identity (a session "path" is already a URL), `pickFiles()` returns `[]` (the web imports
   browser `File`s through the session), `openUrl()` opens a tab. `isTauri` is always `false`.
   `tauri.ts` and `quit.ts` are deleted.
2. **`web/cut/lib/api.ts` (`CutSession`).** Added two optional members:
   `uploadFiles?(files: File[]): Promise<CutMedia[]>` (web import) and
   `readonly saveDebounceMs?: number` (the bay's save debounce, see 4). Removed the Studio-only
   `readiness?: Readiness` and `liveFor?()` members and the `Stage`/`Viewer`/`Render`/
   `RenderManifest` type re-exports (their modules are not vendored).
3. **`web/cut/bay/MediaBin.svelte`.** The Import button no longer requires Tauri: it shows when
   the session has `uploadFiles` and the user can edit, opens a hidden `<input type=file>`, and
   files dropped on the bin upload too (dashed outline while dragging). The desktop
   `importFiles(paths)` path (Tauri file picker) is removed.
4. **`web/cut/bay/controller.svelte.ts`.** The debounced save uses
   `session.saveDebounceMs ?? SAVE_DEBOUNCE_MS` (upstream: always 800 ms). The live Y.Doc session
   (`web/lib/session.svelte.ts`) asks for 150 ms so collaborators see edits land almost at once.
5. **`web/cut/bay/EditBay.svelte`.** The controller is published as `globalThis.__orbCutBay` in
   every build (upstream: dev builds only), for QA scripts, the live two-user check and agents
   driving the page.
6. **`web/cut/bay/inspectors/ChapterInspector.svelte`.** Removed the "Plays: Film / Live sim"
   section (`chapter.ext.live` binding, its module script helpers, the readiness health line and
   their styles): there is no simulator behind a cut in Orb Cut Lite. `chapter.ext` (including a
   `live` key written by Studio) is still preserved by the model. Name, colour, scenes, notes and
   Ungroup are unchanged.
7. **`web/cut/lib/readiness.ts` (trimmed).** Only the types the bay, preview and progress
   primitives use: `Goal`, `Tone`, `GoalTone`, `ItemId`, `ItemAction`, `Item`, `GoalState`,
   `ReadinessJob`, `Readiness`, `MediaStatus`. Studio's readiness model (bridge, publish,
   monitor, screens, live sim derivation) is removed.
8. **`web/cut/lib/cut-events.ts` (trimmed).** Only `CutRole`, `CutPerson`, `CutMember`,
   `ProgressUnit`, `personEmail()`, `epochSeconds()` (+ a private `isObj`). The `orb cut bridge`
   JSONL protocol is removed.
9. **`web/cut/lib/format.ts`.** `timeAgo()` is inlined (it came from `lib/projects.ts`, which is
   not vendored).
10. **`web/cut/lib/mock.svelte.ts`.** Removed `liveFor()` and its `stage.ts` import.

Behaviour kept: edits and undo/redo, autosave summaries, remote-change adoption with three-way
merge and toasts, the command palette and registry, shortcuts (J/K/L shuttle, one-frame nudges,
⌘Z, ⌘K, ?), inspectors, story lanes (scenes/chapters/markers), snapping, ripple/sync lock,
filmstrips and waveforms, read-only mode, presence chips and remote playheads.

### Web/UX wave (2026-11-17, exd-3c2)

No orange in the bay: brand orange is the logo's only. `web/app.css` (loaded after
`cut/styles/app.css`) re-points the accent tokens (`--accent*`) to a neutral ink, adds
`--indicate` (calm blue, drop lines and the remote-edit flash fallback) and `--playhead`
(neutral white). Every person and the agent carry their presence colour (`colorFor`, `AGENT_COLOR`).

11. **`Timeline.svelte`.** My playhead is `--playhead` white (was the accent orange), the overview
    strip draws everyone's playhead in their colour and mine in white (was `#ff7212`). Others'
    playheads are a solid 1 px line in their colour with initials ("Agent" for the agent) on the
    ruler (`playheadTag`, web/lib/presence.ts). Files dragged from the desktop onto the lanes
    show a blue "Drop to upload here" line and call `ctl.onFilesDropped` (the host uploads them and
    places each one at the drop point once ready).
12. **`TrackLane.svelte`.** Clips the others have selected get an inset outline in their colour
    (`selectionColors`); the remote-change flash is an inset outline + tint in the writer's
    colour (`ctl.flashColor`, else `--indicate` blue), no orange glow.
13. **`controller.svelte.ts`.** `flashColor`, `onFilesDropped`; remote toasts lead with the
    writer's name (bold, from the log entry's `name`), "Agent for Maya" for agent edits, carry the
    writer's colour and replace each other per writer (`key`).
14. **`Toasts.svelte`.** Rewritten for that: avatar ringed in the person's colour (the agent mark
    for the agent), the name in bold then what they did, no tone bar.
15. **`StoryLanes.svelte`.** Scene/chapter blocks: a hairline in the block colour all round
    instead of a 2 px coloured left stripe. **`StoryPanel.svelte`**: the drag drop line is
    `--indicate` blue. **`Viewer.svelte`**: the scrub fill edge is `--playhead` white.
16. **`EditBay.svelte`.** Props `chrome` (false hides `BayBar`; the editor page draws one bar
    with the same actions) and `onReady(ctl)`; elements inside `[data-bay-keys]` (the editor
    bar, the drawers) count as the bay for shortcuts.
17. **`lib/api.ts`.** `RemoteChangeSignal` gains `name`, `kind`, `onBehalfOf`; `PresenceEntry`
    gains `kind`; `CutSession.mediaUnavailable` (the bin's empty-state reason, e.g. 501).
18. **`lib/readiness.ts` / `lib/preview/pending.ts`.** `MediaStatus` queued/downloading/failed
    take an optional `title`, so the web's "Uploading", "Processing", "Processing failed" replace
    the desktop's download wording (no Retry when a title is set). **`MediaBin.svelte`**: the
    empty state says why (media not available yet) or how (import or drop); while a media has no
    length yet (uploading, processing, failed) the grid's second line shows that state.
19. **No brand orange in chapter/marker colours.** `controller.svelte.ts` `WEB_CHAPTER_COLORS`
    (now an alias of the model's `CHAPTER_COLORS`, which dropped `#FF7212`, see 21):
    `groupSelectedScenes` passes the next one to `groupChapter`, and `ChapterInspector.svelte`
    offers these swatches. `MarkerInspector.svelte` swaps its `#FF7212` swatch for `#6EC1FF` and
    its first swatch `#F0B37A` (peach) for gold `#E3C65B`, which is also the default marker colour
    in `Timeline.svelte`. `GeneratorInspector.svelte` offers sky `#6ec1ff` instead of the orange
    title-text swatch. `lib/mock.svelte.ts` uses non-orange scene/chapter/marker colours.
20. **`EditBay.svelte`.** `.left` gets `grid-template-columns: minmax(0, 1fr)` and `.pane`
    `min-width: 0`: the bin's tools row pushed the left panel 17 px past its column.

### Integration wave (2026-11-17, exd-7au)

21. **`shared/model/types.ts` palettes (the model's only change).** `SCENE_COLORS` swaps the
    muted orange `#E8915B` (second) for lime `#A3C95E`; `CHAPTER_COLORS` drops the brand
    `#FF7212` (was first) and appends slate `#8F9BB3`, so it is `["#6E8BFF", "#3FBF9A",
    "#D46BE0", "#F2C14E", "#4DB6E8", "#8F9BB3"]`. `shared/model/doc.ts` `normalizeDoc` fills a
    colourless chapter with `CHAPTER_COLORS[0]` (was `#FF7212`). No migration: a colour is plain
    data, nothing looks it up in these lists, so docs whose scenes/chapters already carry the old
    colours stay valid and render them (the inspectors show an off-palette colour as an extra
    first swatch). `tests/shared/protocol.test.ts` checks every palette for orange hues.
22. **`styles/app.css` tokens.** The accent tokens are the neutral ink `web/app.css` already used
    (`--accent: #e7eaef`, …; upstream: Exowatt orange), `--brand-gradient` (unused) is removed,
    `--warn` is a gold `#e5c16b` (was peach `#f0b37a`), `::selection` is the calm blue.
    `lib/preview/engine.ts`'s slate progress bar falls back to the neutral accent (was `#ff7212`).
    `MediaThumb.svelte` / `TrackLane.svelte` "retrying" outlines use the same gold (were peach
    `rgba(240, 179, 122, …)`). The server-made audio poster (renderer `probe.poster`) draws its
    waveform in the bin's teal, not orange (see renderer/VENDORED.md).

### Export font parity (2026-11-17)

23. **`lib/preview/generators.ts` title font.** The title's `font-family` puts `"Inter"` first
    (upstream: `-apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", …`, so a Mac drew
    SF Pro and everything else Inter). Inter is the app's self-hosted face (`web/app.css`,
    Inter 4.1 variable) and the one the renderer now draws exports with (`renderer/fonts`, see
    renderer/VENDORED.md), so a title looks the same in the editor on every OS and in the MP4.
    Weights unchanged (650 title, 500 subtitle). `tests/web/title-font.test.ts` covers it.

### Clip transform and the export's title layout (2026-11-18, FIXES D1 / item 3)

24. **`lib/preview/generators.ts` titles = the export's layout.** `renderTitle` no longer lays
    titles out with its own CSS numbers (gap 0.35, padding 0.35/0.55, line height 1.08, the lower
    third at 82 %, browser wrap): it draws `shared/model/transform.ts` `titleLayout`, the TypeScript
    twin of the renderer's `titles.layout()` (same wrap by the bundled fonts' metrics, line heights,
    gap, padding, radius, placement), each line an absolutely placed box (no browser wrap), at the
    static faces' design: weight 600 / 500 (was 650 / 500), `font-variation-settings: "opsz" 32`,
    no letter spacing (was -0.01em), subtitle at 85 %. `GeneratorContext.transform` + `placesItself`
    (new): a title draws its block at the clip's transform itself.
25. **`lib/preview/engine.ts` transforms.** Every draw sets the pooled layer element's CSS
    `transform` from `Draw.transform` (`layerTransformCss`: translate the centre to x/y, scale about
    it) or clears it, for video, image and solid layers; titles place themselves; slates stay full
    frame. A generator's redraw key includes the doc size and the transform.
26. **Inspectors.** `ClipInspector.svelte` has a Position section (3 x 3 preset pad, X %, Y %,
    Scale %, Reset) for every visual clip (media, image, solid, title); one undo step per change.
    `GeneratorInspector.svelte`'s title align row is labelled "Layout" (was "Position").
    `tests/web/preview-transform.test.ts` covers 24-25; the preview matched the export within 2 px
    for every layer kind at 1920x1080 in headless Copper (a logo at top_right 15 %, a title at
    top_left, an image at 50 %, a cover video, a solid, a boxed title, a lower third).
27. **`platform/web.ts` openUrl in the Mac app.** Inside Orb Cut Lite for Mac
    (`web/lib/desktop.svelte.ts` `desktop.isDesktop`), an absolute http(s) URL on another origin
    opens in the Mac's default browser through the app (`desktop.openExternal`, `POST
    /desktop/open`) instead of `window.open`; everything else (and the web) is unchanged.

### People's agents in the cut (2026-12-07)

28. **MCP / CLI agents as participants.** `lib/api.ts` `PresenceEntry` gains `tag` (the playhead
    tag when it is not the initials / "Agent": "FA agent") and `RemoteChangeSignal` gains `agentKey`
    (the activity entry's `agent_key`). `Timeline.svelte`: a peer playhead's tag is a button (the
    tag alone takes the pointer, the line stays transparent): hover shows `peerTitle(p)`
    (web/lib/presence.ts: "Felipe's agent · phi on my laptop is here"), click seeks there.
    `controller.svelte.ts` `onRemote`: a write with an `agentKey` while that key's agent
    (`<email>#agent:<key>`) is in the cut toasts as the agent ("Felipe's agent trimmed …", its
    colour, the agent mark, the " (via MCP)" suffix dropped), to its owner too.

## Tests

Ported (vitest; imports rewritten the same way; all pass):

| Upstream `app/tests/…` | Here | Tests |
| --- | --- | --- |
| `cut-model.test.ts` + `fixtures/cut-docs.json` | `tests/model/model.test.ts` | 80 |
| `cut-ops.test.ts` (ops, edits, history, rebase/three-way merge) | `tests/model/ops.test.ts` | 53 |
| `cut-resolve.test.ts` + `fixtures/cut-resolve-parity.json` | `tests/model/resolve.test.ts` | 29 |
| `cut-helpers.ts` | `tests/model/helpers.ts` | |
| `cut-bay.test.ts` | `tests/web/bay.test.ts` | 12 |
| `cut-edit-controller-media.test.ts` | `tests/web/edit-controller-media.test.ts` | 10 (one assertion changed: the web platform's `fileUrl` is the identity) |
| `cut-open-frame.test.ts` | `tests/web/open-frame.test.ts` | 4 |
| `cut-engine-pending.test.ts` | `tests/web/engine-pending.test.ts` | 14 |
| `cut-preview-thumbs.test.ts` | `tests/web/preview-thumbs.test.ts` | 10 |
| `cut-progress.test.ts` | `tests/web/progress.test.ts` | 10 |
| `progress-primitives.test.ts` | `tests/web/progress-primitives.test.ts` | 11 |
| `focus-trap.test.ts` | `tests/web/focus-trap.test.ts` | 5 |
| `shortcuts.test.ts` | `tests/web/shortcuts.test.ts` | 3 |

Not ported, because they test modules that were not vendored or were removed:
`cut-sync.test.ts` (Studio monitor sync, `lib/cut/sync.ts`), `cut-chapter-inspector.test.ts`
(the removed live-sim binding), `cut-mock.test.ts` (needs `store.svelte.ts`), `cut-readiness.test.ts`
and `readiness-pill.test.ts` (readiness model, pill and panel), `cut-bridge*.test.ts`,
`cut-mock-bridge.test.ts`, `cut-list-contract.test.ts`, `cut-store*.test.ts`, `cut-fix*.test.ts`,
`cut-wm-fixes.test.ts`, `cut-live-view.test.ts`, `cut-livefor.test.ts`, `cut-monitor.test.ts`,
`cut-overlay-layer.test.ts`, `cut-present.test.ts`, `cut-presenter.test.ts`,
`cut-render-authors.test.ts`, `cut-screens-count.test.ts`, `cut-steps.test.ts`,
`cut-viewers.test.ts`, `platform-quit.test.ts`.
