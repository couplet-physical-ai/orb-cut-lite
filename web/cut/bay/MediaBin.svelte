<script lang="ts">
  import { durationLabel } from "../../../shared/model/time";
  import type { CutMedia, Generator } from "../../../shared/model/types";
  import { generatorDefs, TITLE_PRESETS } from "../lib/preview";
  import { pendingOf } from "../lib/preview/pending";
  import { formatBytes, formatBytesOf, joinParts } from "../lib/progress";
  import ProgressBar from "../components/ProgressBar.svelte";
  import BayIcon from "./BayIcon.svelte";
  import type { BayController } from "./controller.svelte";
  import MediaThumb from "./MediaThumb.svelte";

  let { ctl }: { ctl: BayController } = $props();

  let q = $state("");
  let view = $state<"grid" | "list">("grid");
  let kind = $state<"all" | "video" | "audio" | "image">("all");
  let importing = $state(false);

  const uses = $derived.by(() => {
    const m = new Map<string, number>();
    for (const c of ctl.doc.clips) if (c.media) m.set(c.media, (m.get(c.media) ?? 0) + 1);
    return m;
  });
  const items = $derived(
    ctl.session.media
      .filter((m) => kind === "all" || m.kind === kind)
      .filter((m) => !q.trim() || m.name.toLowerCase().includes(q.trim().toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );
  const generators = $derived.by(() => {
    const out: { id: string; label: string; generator: Generator; icon: string }[] = TITLE_PRESETS.map((p) => ({ id: p.id, label: p.label, generator: p.generator, icon: "type" }));
    for (const d of generatorDefs()) if (d.kind !== "title") out.push({ id: d.kind, label: d.label, generator: d.defaults(), icon: d.kind === "solid" ? "square" : "sparkle" });
    return out.filter((g) => !q.trim() || g.label.toLowerCase().includes(q.trim().toLowerCase()));
  });

  const frames = (m: CutMedia) => (m.kind === "image" ? null : ctl.mediaFrames(m));

  // pointer drag to the timeline
  function itemDown(e: PointerEvent, item: { mediaId: string | null; generator: Generator | null; label: string }) {
    if (e.button !== 0 || !ctl.canEdit) return;
    const el = e.currentTarget as HTMLElement;
    const x0 = e.clientX;
    const y0 = e.clientY;
    let dragging = false;
    const mv = (ev: PointerEvent) => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return;
        dragging = true;
        try {
          el.setPointerCapture(ev.pointerId);
        } catch {
          /* pointer already gone */
        }
        ctl.binDrag = { ...item, x: ev.clientX, y: ev.clientY, overTimeline: false };
      }
      ctl.binDragMove(ev.clientX, ev.clientY, ev);
    };
    const fin = (ev: PointerEvent) => {
      el.removeEventListener("pointermove", mv);
      el.removeEventListener("pointerup", fin);
      el.removeEventListener("pointercancel", fin);
      if (dragging) ctl.binDragEnd(ev.type === "pointerup" && !!ctl.binDrag?.overTimeline);
    };
    el.addEventListener("pointermove", mv);
    el.addEventListener("pointerup", fin);
    el.addEventListener("pointercancel", fin);
  }

  // Orb Cut Lite: the web imports browser Files through the session (`uploadFiles`), from the
  // Import button's file picker or files dropped on the bin.
  let fileInput: HTMLInputElement | undefined = $state();
  let dropping = $state(false);
  const ACCEPT = "video/*,audio/*,image/*,.mp4,.mov,.m4v,.webm,.mkv,.mp3,.m4a,.wav,.aac,.png,.jpg,.jpeg,.webp";

  async function uploadFiles(files: File[]) {
    if (!ctl.session.uploadFiles || !files.length) return;
    importing = true;
    try {
      const added = await ctl.session.uploadFiles(files);
      if (added.length) {
        ctl.binSel = added[0].id;
        ctl.toast(`Uploading ${added.length} file${added.length === 1 ? "" : "s"}`, "ok");
      }
    } catch (err) {
      ctl.toast(`Couldn't import: ${String((err as Error)?.message ?? err)}`, "error");
    } finally {
      importing = false;
    }
  }

  function importFiles() {
    fileInput?.click();
  }

  function onPicked(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const files = [...(input.files ?? [])];
    input.value = "";
    void uploadFiles(files);
  }

  const canUpload = $derived(!!ctl.session.uploadFiles && ctl.canEdit);
  function onDragOver(e: DragEvent) {
    if (!canUpload || !e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    dropping = true;
  }
  function onDrop(e: DragEvent) {
    dropping = false;
    if (!canUpload || !e.dataTransfer?.files.length) return;
    e.preventDefault();
    void uploadFiles([...e.dataTransfer.files]);
  }

  /** the list view's second line for a media that isn't here: "Downloading · 62%", "In the cloud", … */
  function stateLine(id: string): string | null {
    const p = pendingOf(ctl.mediaState(id));
    if (!p) return null;
    return p.kind === "cloud" ? "In the cloud" : p.title;
  }

  // "Make available offline" (A1 P8): every file of the cut downloads once and stays here
  const off = $derived(ctl.offlineInfo);
  const offFraction = $derived(off.bytes > 0 ? Math.min(1, off.here / off.bytes) : off.count ? off.local / off.count : null);
  const offLine = $derived.by(() => {
    if (!ctl.offline) return off.count ? joinParts(`${off.count} file${off.count === 1 ? "" : "s"}`, off.bytes ? formatBytes(off.bytes) : null) : "No media yet";
    if (off.local >= off.count) return joinParts("On this computer", off.bytes ? formatBytes(off.bytes) : null);
    return joinParts(`${off.local} of ${off.count} here`, off.bytes ? formatBytesOf(off.here, off.bytes) : null);
  });
  const offFailed = $derived(ctl.offline && off.failed ? `${off.failed} didn't download` : null);
  // the offline download while it runs: its bar and Cancel stay until it has really stopped (R1 §5). With the
  // switch on, the timeline's download at open is its first phase, and Cancel stops that too (R2 MINOR-6).
  const offJob = $derived(ctl.offlineJob);
  const dlJob = $derived(ctl.downloadJob);
  const offRunning = $derived(Boolean(offJob) || (ctl.offline && Boolean(dlJob) && off.local < off.count));
  const offStopping = $derived(Boolean((offJob ?? dlJob)?.stopping) || (Boolean(offJob) && !ctl.offline));
  const offPhase = $derived(ctl.offline && dlJob?.key === "pull" ? "Downloading the timeline first" : null);
  // the switch on, nothing downloading, files a cancel stopped: it says Paused, and Resume starts it again
  // (R2 MAJOR-1: the bar used to sit frozen at 69 % with no button)
  const offPaused = $derived(ctl.offline && !offRunning && off.paused > 0);

  const KINDS = [
    { id: "all", label: "All" },
    { id: "video", label: "Video" },
    { id: "audio", label: "Audio" },
    { id: "image", label: "Stills" },
  ] as const;
</script>

<div class="bin" class:dropping role="region" aria-label="Media bin" ondragover={onDragOver} ondragleave={() => (dropping = false)} ondrop={onDrop}>
  <div class="tools">
    <label class="search">
      <BayIcon name="search" size={13} />
      <input bind:value={q} placeholder="Search media" aria-label="Search media" onkeydown={(e) => e.key === "Escape" && ((q = ""), (e.currentTarget as HTMLInputElement).blur())} />
    </label>
    <button class="ib" class:on={view === "list"} onclick={() => (view = view === "grid" ? "list" : "grid")} title={view === "grid" ? "List view" : "Grid view"} aria-label="Toggle list view">
      <BayIcon name={view === "grid" ? "list" : "grid"} size={14} />
    </button>
    {#if canUpload}
      <button class="ib" onclick={importFiles} disabled={importing} title="Import media files (or drop them on the bin)" aria-label="Import media">
        {#if importing}<span class="spinner"></span>{:else}<BayIcon name="import" size={14} />{/if}
      </button>
      <input bind:this={fileInput} class="file-in" type="file" multiple accept={ACCEPT} onchange={onPicked} tabindex="-1" aria-hidden="true" />
    {/if}
  </div>
  <div class="kinds" role="radiogroup" aria-label="Media kind">
    {#each KINDS as k (k.id)}
      <button role="radio" aria-checked={kind === k.id} class:on={kind === k.id} onclick={() => (kind = k.id)}>{k.label}</button>
    {/each}
  </div>

  <div class="scroll">
    {#if items.length}
      <ul class="items" class:list={view === "list"} aria-label="Media">
        {#each items as m (m.id)}
          {@const f = frames(m)}
          {@const n = uses.get(m.id) ?? 0}
          {@const sl = stateLine(m.id)}
          {@const failed = sl === "Didn't download"}
          {@const cloud = ctl.mediaState(m.id).state === "cloud"}
          <li class:failed>
            <button
              class="item"
              class:sel={ctl.binSel === m.id}
              onclick={() => (ctl.binSel = m.id)}
              ondblclick={() => ctl.openSource(m.id)}
              onkeydown={(e) => e.key === "Enter" && (e.stopPropagation(), ctl.openSource(m.id))}
              onpointerdown={(e) => itemDown(e, { mediaId: m.id, generator: null, label: m.name })}
              title="{m.name}{f ? ` · ${durationLabel(f, ctl.fps)}` : ''}{m.width ? ` · ${m.width}×${m.height}` : ''}{n ? ` · used ${n}×` : ''}\nDouble-click to open in the viewer, drag to the timeline"
            >
              <span class="tw"><MediaThumb {ctl} media={m} /></span>
              <span class="meta">
                <span class="nm">{m.name}</span>
                <span class="sub">
                  <BayIcon name={m.kind === "audio" ? "music" : m.kind === "image" ? "image" : "film"} size={11} />
                  <!-- Orb Cut Lite: while uploading/processing (no length yet) the grid says so instead of a guessed length -->
                  {#if !m.duration_frames && m.kind !== "image" && sl && view !== "list"}<span class="dl" class:bad={/failed/i.test(sl)}>{sl}</span>{:else}{f ? durationLabel(f, ctl.fps) : "Still"}{/if}
                  {#if view === "list" && sl}<span class="dl" class:bad={failed || /failed/i.test(sl)}>{" · "}{sl}</span>{/if}
                  {#if n}<span class="used" title="Used {n}× in the cut">{n}×</span>{/if}
                </span>
              </span>
            </button>
            {#if failed && ctl.canRetryMedia}
              <!-- a sibling (buttons can't nest): over the thumb's "!" in the grid, at the row's end in the list -->
              <button class="retry" class:txt={view === "list"} onclick={() => ctl.retryMedia(m.id)} title="Didn't download · try again" aria-label="Retry downloading {m.name}">
                {view === "list" ? "Retry" : ""}
              </button>
            {:else if cloud && ctl.canRetryMedia}
              <!-- only in the cloud (never asked for, or its download was cancelled): Download, over the ☁ badge (R2 MAJOR-1) -->
              <button class="retry dlb" class:txt={view === "list"} onclick={() => ctl.retryMedia(m.id)} title="Not on this computer · download it now" aria-label="Download {m.name}">
                {view === "list" ? "Download" : ""}
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <!-- Orb Cut Lite: a quiet reason when the list itself is not available; the drop hint for editors -->
      <p class="none">{ctl.session.media.length ? "No media matches." : (ctl.session.mediaUnavailable ?? (canUpload ? "No media yet. Import files or drop them here." : "No media in this cut yet."))}</p>
    {/if}

    {#if ctl.canEdit && generators.length}
      <h3 class="eyebrow">Generators</h3>
      <ul class="gens" aria-label="Generators">
        {#each generators as g (g.id)}
          <li>
            <button class="gen" onpointerdown={(e) => itemDown(e, { mediaId: null, generator: g.generator, label: g.label })} title="Drag to the timeline">
              <span class="gi"><BayIcon name={g.icon} size={14} /></span>{g.label}
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  </div>

  {#if ctl.offlineSupported}
    <div class="offline" data-on={ctl.offline ? "" : undefined}>
      <div class="orow">
        <span class="otext">
          <span class="olabel" id="bin-offline-label">Make available offline</span>
          <span class="osub" class:done={ctl.offline && off.local >= off.count && off.count > 0}>{offLine}{#if offFailed}<span class="ofail">{" · "}{offFailed}</span>{/if}</span>
        </span>
        <button class="switch" role="switch" aria-checked={ctl.offline} aria-labelledby="bin-offline-label" title={ctl.offline ? "Files stay on this computer. Turn off to let them be cleared when space is needed." : "Download every file of this cut and keep it on this computer"} onclick={() => ctl.setOffline(!ctl.offline)}><span></span></button>
      </div>
      {#if offRunning}
        <div class="obar">
          <ProgressBar variant="linear" value={offFraction} height={3} label="Making available offline" valueText={offStopping ? "Stopping" : joinParts(offPhase, offLine)} />
          {#if offStopping}
            <span class="ostop">Stopping…</span>
          {:else}
            <button class="btn ghost sm ocancel" onclick={() => ctl.cancelDownloads()} title="Stop downloading. Files already here stay; the switch stays on, and Resume carries on.">Cancel</button>
          {/if}
        </div>
        {#if offPhase && !offStopping}<p class="ophase">{offPhase}</p>{/if}
      {:else if offPaused}
        <div class="obar" data-paused="">
          <ProgressBar variant="linear" value={offFraction} height={3} tone="off" label="Making available offline" valueText={`Paused · ${offLine}`} />
          <span class="ostop">Paused</span>
          <button class="btn ghost sm ocancel" onclick={() => ctl.resumeDownloads()} title="Download the {off.count - off.local} file{off.count - off.local === 1 ? '' : 's'} not on this computer yet">Resume</button>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .file-in {
    display: none;
  }
  .bin.dropping {
    outline: 2px dashed var(--line-strong, var(--line));
    outline-offset: -4px;
  }
  .bin {
    height: 100%;
    min-height: 0;
    display: grid;
    grid-template-rows: auto auto minmax(0, 1fr) auto;
  }
  li {
    position: relative;
  }
  .sub {
    min-width: 0;
    white-space: nowrap;
  }
  .dl {
    flex: 0 1 auto;
    min-width: 0;
    color: var(--text-3);
    white-space: pre;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dl.bad {
    color: var(--danger);
  }
  /* grid: an invisible hit area over the thumb's "!" badge (top right of the thumb) */
  .retry {
    position: absolute;
    top: 8px;
    right: 8px;
    width: 20px;
    height: 20px;
    padding: 0;
    border: 0;
    border-radius: 10px;
    background: transparent;
    cursor: pointer;
  }
  .retry:hover,
  .retry:focus-visible {
    box-shadow: 0 0 0 1.5px var(--danger);
    outline: none;
  }
  .retry.txt {
    top: 50%;
    right: 4px;
    width: auto;
    height: 22px;
    padding: 0 8px;
    transform: translateY(-50%);
    border-radius: 5px;
    background: var(--raised-2);
    box-shadow: inset 0 0 0 1px var(--line-strong);
    color: var(--text);
    font: inherit;
    font-size: var(--t-xs);
    font-weight: 600;
  }
  .retry.txt:hover {
    background: var(--raised-3);
  }
  .offline {
    display: grid;
    gap: 8px;
    padding: 10px 12px 12px;
    border-top: 1px solid var(--line);
  }
  .orow {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .otext {
    flex: 1;
    min-width: 0;
    display: grid;
    gap: 1px;
  }
  .olabel {
    font-size: var(--t-sm);
    font-weight: 550;
    color: var(--text);
  }
  .osub {
    font-size: var(--t-xs);
    color: var(--text-3);
    font-variant-numeric: tabular-nums;
  }
  .osub.done {
    color: var(--text-2);
  }
  .ofail {
    color: var(--danger);
  }
  .obar {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .obar > :global(:first-child) {
    flex: 1;
    min-width: 0;
  }
  .ophase {
    margin: -4px 0 0;
    font-size: var(--t-xs);
    color: var(--text-3);
  }
  .retry.dlb:hover,
  .retry.dlb:focus-visible {
    box-shadow: 0 0 0 1.5px var(--accent);
  }
  .ostop {
    font-size: var(--t-xs);
    color: var(--text-3);
    white-space: nowrap;
  }
  .ocancel {
    flex: none;
  }
  .switch {
    position: relative;
    width: 34px;
    height: 20px;
    flex: none;
    padding: 0;
    border-radius: 10px;
    border: 1px solid var(--line-strong);
    background: #2a2e37;
    cursor: pointer;
  }
  .switch span {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: #c9ced8;
    transition: transform 0.12s ease;
  }
  .switch[aria-checked="true"] {
    background: var(--accent);
    border-color: var(--accent);
  }
  .switch[aria-checked="true"] span {
    transform: translateX(14px);
    background: #fff;
  }
  .switch:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  @media (prefers-reduced-motion: reduce) {
    .switch span {
      transition: none;
    }
  }
  .tools {
    display: flex;
    gap: 4px;
    padding: 10px 10px 6px;
  }
  .search {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 8px;
    border-radius: 7px;
    border: 1px solid var(--line-strong);
    background: var(--bg-sunken);
    color: var(--text-3);
  }
  .search:focus-within {
    border-color: var(--accent-line);
  }
  .search input {
    flex: 1;
    min-width: 0;
    border: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--t-sm);
    outline: none;
  }
  .ib {
    width: 28px;
    height: 28px;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text-2);
  }
  .ib:hover {
    background: var(--hover);
    color: var(--text);
  }
  .kinds {
    display: flex;
    gap: 2px;
    padding: 0 10px 8px;
    border-bottom: 1px solid var(--line);
  }
  .kinds button {
    height: 22px;
    padding: 0 8px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text-3);
    font: inherit;
    font-size: var(--t-xs);
    font-weight: 600;
  }
  .kinds button:hover {
    color: var(--text);
  }
  .kinds button.on {
    background: var(--raised-2);
    color: var(--text);
  }
  .scroll {
    overflow-y: auto;
    padding: 10px;
    min-height: 0;
  }
  .items {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
    gap: 10px 8px;
  }
  .item {
    width: 100%;
    display: grid;
    gap: 6px;
    padding: 4px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    touch-action: none;
  }
  .item:hover {
    background: var(--hover);
  }
  .item.sel {
    background: var(--raised-2);
    box-shadow: inset 0 0 0 1px var(--line-strong);
  }
  .item.sel .tw {
    box-shadow: 0 0 0 1.5px #fff;
    border-radius: 6px;
  }
  .meta {
    display: grid;
    gap: 1px;
    min-width: 0;
    padding: 0 2px;
  }
  .nm {
    font-size: var(--t-sm);
    font-weight: 550;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sub {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: var(--t-xs);
    color: var(--text-3);
    font-variant-numeric: tabular-nums;
  }
  .used {
    margin-left: auto;
    padding: 0 4px;
    border-radius: 3px;
    background: var(--raised-3);
    color: var(--text-2);
    font-weight: 600;
  }
  .items.list {
    grid-template-columns: 1fr;
    gap: 2px;
  }
  .items.list .item {
    grid-template-columns: 64px 1fr;
    align-items: center;
    gap: 10px;
  }
  .items.list li.failed .item {
    padding-right: 58px;
  }
  /* the row's Retry takes the usage badge's place */
  .items.list li.failed .used {
    display: none;
  }
  .none {
    color: var(--text-3);
    font-size: var(--t-sm);
    padding: 12px 4px;
  }
  .eyebrow {
    margin: 18px 2px 8px;
  }
  .gens {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }
  .gen {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 34px;
    padding: 0 8px;
    border-radius: 7px;
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--text-2);
    font: inherit;
    font-size: var(--t-sm);
    touch-action: none;
  }
  .gen:hover {
    border-color: var(--line-strong);
    color: var(--text);
  }
  .gi {
    width: 22px;
    height: 22px;
    display: grid;
    place-items: center;
    border-radius: 5px;
    background: rgba(109, 91, 208, 0.3);
    color: #c9c0ff;
  }
</style>
