<script lang="ts">
  /**
   * /c/:id: the vendored edit bay on the cut's live Y.Doc (YjsCutSession), full height, under one
   * slim bar (EditorBar), with a resizable drawer on the right (Agent, or Versions and Activity)
   * and the Share and Export dialogs. `window.ocl = { session, ctl }` for QA and agents driving
   * the page (the bay's controller is also `window.__orbCutBay`).
   */
  import { onMount, untrack } from "svelte";
  import type { Media } from "../../shared/protocol";
  import BrandMark from "../components/BrandMark.svelte";
  import EditBay from "../cut/bay/EditBay.svelte";
  import type { BayController } from "../cut/bay/controller.svelte";
  import AgentPanel from "../editor/AgentPanel.svelte";
  import EditorBar from "../editor/EditorBar.svelte";
  import ExportDialog from "../editor/ExportDialog.svelte";
  import ShareDialog from "../editor/ShareDialog.svelte";
  import type { Panel } from "../editor/types";
  import VersionsPanel from "../editor/VersionsPanel.svelte";
  import { api, ApiFailure } from "../lib/api";
  import { YjsCutSession } from "../lib/session.svelte";

  let { id }: { id: string } = $props();

  let session = $state<YjsCutSession | null>(null);
  let ctl = $state<BayController | null>(null);
  let error = $state<{ title: string; detail: string } | null>(null);
  let dialog = $state<"share" | "export" | null>(null);

  const PANEL_KEY = "ocl.editor.panel";
  const WIDTH_KEY = "ocl.editor.drawer";
  let panel = $state<Panel>(readPanel());
  let drawerW = $state(readWidth());

  function readPanel(): Panel {
    try {
      const v = localStorage.getItem(PANEL_KEY);
      return v === "agent" || v === "versions" ? v : null;
    } catch {
      return null;
    }
  }
  function readWidth(): number {
    try {
      const v = Number(localStorage.getItem(WIDTH_KEY));
      return Number.isFinite(v) && v >= 300 ? Math.min(640, v) : 380;
    } catch {
      return 380;
    }
  }
  $effect(() => {
    try {
      localStorage.setItem(PANEL_KEY, panel ?? "");
      localStorage.setItem(WIDTH_KEY, String(Math.round(drawerW)));
    } catch {
      /* private mode */
    }
  });

  onMount(() => {
    let s: YjsCutSession | null = null;
    let cancelled = false;
    (async () => {
      try {
        const [me, cut] = await Promise.all([api("GET /api/me"), api("GET /api/cuts/:id", { params: { id } })]);
        if (cancelled) return;
        s = new YjsCutSession({ cut, me });
        session = s;
        (window as unknown as { ocl?: unknown }).ocl = {
          session: s,
          get ctl() {
            return ctl;
          },
        };
      } catch (e) {
        const f = e instanceof ApiFailure ? e : null;
        error =
          f?.status === 404 || f?.status === 403
            ? { title: "This cut isn't available", detail: "It was deleted, or it isn't shared with you. Ask its owner for access." }
            : { title: "Couldn't open the cut", detail: f?.detail ?? "Check your connection and try again." };
      }
    })();
    return () => {
      cancelled = true;
      s?.destroy();
      if ((window as unknown as { ocl?: { session?: unknown } }).ocl?.session === s) delete (window as unknown as { ocl?: unknown }).ocl;
    };
  });

  $effect(() => {
    const name = session?.cut?.name;
    document.title = name ? `${name} · Orb Cut Lite` : "Orb Cut Lite";
  });

  // ---------------------------------------------------------------- the bay's controller

  function onReady(c: BayController) {
    ctl = c;
    c.onFilesDropped = filesDropped;
    if (session) {
      session.onNotice = (text, tone) => c.toast(text, tone);
      // a dropped file the cut already had: place the existing media instead
      session.onUploadReplaced = (from, to) => {
        const p = placements.get(from);
        if (!p) return;
        placements.delete(from);
        placements.set(to.id, p);
        place([to], c);
      };
    }
  }

  // the server closed the live connection for good on a too-large change: say so, offer a reload
  $effect(() => {
    const cl = session?.closed;
    const c = ctl;
    if (!cl || !c || (cl.kind !== "updateTooBig" && cl.kind !== "docTooBig")) return;
    untrack(() => c.toast(cl.reason, "error", { key: "closed", ms: 3_600_000, action: { label: "Reload", run: () => location.reload() } }));
  });
  const gone = $derived(
    session?.closed?.kind === "revoked"
      ? { title: "Your access was removed", detail: "The owner removed you from this cut or turned off access for others. Ask them to add you again." }
      : session?.closed?.kind === "archived"
        ? { title: "This cut was deleted", detail: "Its owner deleted it while you were here. Nothing more can be saved to it." }
        : null,
  );

  // what I'm doing, for the others (playing, tool)
  $effect(() => {
    const c = ctl;
    const s = session;
    if (!c || !s) return;
    const playing = c.playing;
    const tool = c.activeTool;
    untrack(() => s.setActivity({ playing, tool }));
  });

  // ---------------------------------------------------------------- files dropped on the timeline

  /** media uploading from a timeline drop -> where it lands once it is ready */
  const placements = new Map<string, { drop: { track: string | null; cursor: number } }>();

  async function filesDropped(files: File[], at: { track: string | null; frame: number }) {
    const s = session;
    const c = ctl;
    if (!s || !c) return;
    try {
      const created = await s.uploadFiles(files);
      const drop = { track: at.track, cursor: at.frame };
      for (const m of created) placements.set(m.id, { drop });
      if (created.length) c.toast(`Uploading ${created.length === 1 ? created[0].name : `${created.length} files`}. ${created.length === 1 ? "It lands" : "They land"} on the timeline when ready.`, "info");
    } catch (err) {
      c.toast(`Couldn't upload: ${(err as Error).message}`, "error");
    }
  }

  $effect(() => {
    const s = session;
    const c = ctl;
    if (!s || !c) return;
    const list = s.media;
    untrack(() => place(list, c));
  });

  function place(list: Media[], c: BayController) {
    if (!placements.size) return;
    for (const m of list) {
      const p = placements.get(m.id);
      if (!p) continue;
      if (m.status === "failed") placements.delete(m.id);
      if (m.status !== "ready") continue;
      placements.delete(m.id);
      if (!c.canEdit) continue;
      const fits = (t: { kind: string; locked: boolean }) => !t.locked && (m.kind === "audio" ? t.kind === "audio" : m.kind === "video" ? true : t.kind !== "audio");
      let track = c.doc.tracks.find((t) => t.id === p.drop.track) ?? null;
      if (!track || !fits(track)) track = c.doc.tracks.find((t) => t.id === c.defaultTrack(m.kind)) ?? null;
      if (!track) continue;
      const frame = p.drop.cursor;
      if (c.dropOnTimeline({ mediaId: m.id, generator: null }, track.id, frame, false)) p.drop.cursor = frame + c.mediaFrames(m);
    }
  }

  // ---------------------------------------------------------------- drawer

  function resize(e: PointerEvent) {
    if (e.button !== 0) return;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const x0 = e.clientX;
    const w0 = drawerW;
    const max = Math.max(320, Math.min(640, window.innerWidth * 0.45));
    const mv = (ev: PointerEvent) => (drawerW = Math.max(300, Math.min(max, w0 - (ev.clientX - x0))));
    const fin = () => {
      el.removeEventListener("pointermove", mv);
      el.removeEventListener("pointerup", fin);
      el.removeEventListener("pointercancel", fin);
    };
    el.addEventListener("pointermove", mv);
    el.addEventListener("pointerup", fin);
    el.addEventListener("pointercancel", fin);
  }
  function resizeKey(e: KeyboardEvent) {
    if (e.key === "ArrowLeft") drawerW = Math.min(640, drawerW + 20);
    else if (e.key === "ArrowRight") drawerW = Math.max(300, drawerW - 20);
    else return;
    e.preventDefault();
  }
</script>

<div class="editor">
  {#if error}
    <header class="plain"><BrandMark /></header>
    <div class="error-box" role="alert">
      <h2>{error.title}</h2>
      <p class="muted">{error.detail}</p>
      <p><a class="btn sm" href="/">Back to your cuts</a></p>
    </div>
  {:else if gone}
    <header class="plain"><BrandMark /></header>
    <div class="error-box" role="alert">
      <h2>{gone.title}</h2>
      <p class="muted">{gone.detail}</p>
      <p><a class="btn sm" href="/">Back to your cuts</a></p>
    </div>
  {:else if session?.status === "denied"}
    <header class="plain"><BrandMark /></header>
    <div class="error-box" role="alert">
      <h2>No access</h2>
      <p class="muted">{session.saveError || "You don't have access to this cut."}</p>
      <p><a class="btn sm" href="/">Back to your cuts</a></p>
    </div>
  {:else if session && session.synced && session.doc}
    <EditorBar {session} {ctl} {panel} onpanel={(p) => (panel = p)} onshare={() => (dialog = "share")} onexport={() => (dialog = "export")} />
    <div class="main" style:--drawer="{panel ? drawerW : 0}px" class:with-drawer={!!panel}>
      <div class="bay-host"><EditBay {session} chrome={false} {onReady} /></div>
      {#if panel}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
        <div class="split" role="separator" aria-orientation="vertical" aria-label="Resize the panel" tabindex="0" onpointerdown={resize} onkeydown={resizeKey}></div>
        <aside class="drawer" data-bay-keys>
          {#if panel === "agent"}
            <AgentPanel {session} {ctl} onclose={() => (panel = null)} />
          {:else}
            <VersionsPanel {session} {ctl} onclose={() => (panel = null)} />
          {/if}
        </aside>
      {/if}
    </div>
  {:else}
    <header class="plain"><BrandMark /></header>
    <div class="opening" aria-live="polite">
      <span class="spinner"></span>
      <span>{session?.status === "offline" || session?.status === "reconnecting" ? "Waiting for the connection…" : "Opening the cut…"}</span>
    </div>
  {/if}
</div>

{#if session && dialog === "share"}<ShareDialog {session} onclose={() => (dialog = null)} />{/if}
{#if session && dialog === "export"}<ExportDialog {session} {ctl} onclose={() => (dialog = null)} />{/if}

<style>
  .editor {
    height: 100%;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    overflow: hidden;
  }
  .plain {
    height: 48px;
    display: flex;
    align-items: center;
    padding: 0 12px;
    border-bottom: 1px solid var(--line);
    background: var(--surface);
  }
  .main {
    min-height: 0;
    min-width: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
  }
  .main.with-drawer {
    grid-template-columns: minmax(0, 1fr) 5px var(--drawer);
  }
  .bay-host {
    min-height: 0;
    min-width: 0;
    display: grid;
  }
  .split {
    position: relative;
    background: var(--line);
    cursor: col-resize;
    z-index: 3;
  }
  .split::before {
    content: "";
    position: absolute;
    inset: 0 -3px;
  }
  .split:hover,
  .split:focus-visible {
    background: var(--line-strong);
    outline: none;
  }
  .drawer {
    min-height: 0;
    min-width: 0;
  }
  .opening {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    color: var(--text-2);
    font-size: var(--t-base);
  }
  .error-box {
    align-self: start;
  }
  .error-box p + p {
    margin-top: 14px;
  }
</style>
