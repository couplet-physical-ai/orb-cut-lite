<!--
  StatusLine: one honest status sentence (A3 §3.2 "inline, at the point of use"): a glyph (dot or
  14 px progress ring), the copy, and an optional action button. Used inline by the Edit, Present
  and Live surfaces and by the readiness popover, so every waiting state reads the same way.

  Feed it a readiness item, or the parts by hand. Copy comes pre-formatted (readiness.ts /
  progress.ts `progressLine`) — StatusLine never formats numbers itself.

  Props (all optional; stable API):
    item?:     Item | null          a readiness item (lib/cut/readiness.ts): fills tone, title, text,
                                    progress and action. Explicit props below win over the item's.
    tone?:     StatusTone           ok · working · waiting · warn · error · off, or a goal tone
                                    ready · degraded · blocked (→ ok · warn · error). Default "off".
    text?:     string               the sentence: "3 of 5 here · 2 waiting", "Didn't download"
    title?:    string               a bold lead-in before the text: "Media on this computer"
    detail?:   string               a faint second line: "Only your monitor waits. Screens play from the cloud."
    progress?: ProgressInfo | null  draws the ring determinate when it has a total (working tone)
    bar?:      boolean | "linear" | "stepped"   also draw a bar under the line from `progress`
                                    (true = linear; "stepped" uses progress.step/steps)
    glyph?:    "auto" | "dot" | "ring" | "none"   auto (default): working/waiting → ring, otherwise a
                                    dot in the tone colour (--done for ok, --text-3 for off)
    action?:   StatusAction | null  one button after the copy:
                 { label, run, disabled?, reason?, busy?, kind?: "default" | "primary" | "ghost", title? }
               disabled ⇒ aria-disabled (stays focusable, run is not called) and `reason` is shown
               inline after the text (A3 §3.4 Rule C: never a disabled control without a reason)
    size?:     "xs" | "sm" | "md"   11 / 12 / 13 px copy (default "sm")
    layout?:   "inline" | "stacked"  inline (default): "Title · text" on one line; stacked: the title
                                    on the first line, the text under it (lists, the readiness popover)
    wrap?:     boolean              true (default): wraps; false: one line, ellipsis, full text in title
    role?:     "status" | "alert" | null   status/alert regions (default null: not announced)
    announce?: string               when set, an sr-only aria-live="polite" region with this text
                                    (pass a phase string that changes rarely, never a ticking percent)
    children?: Snippet              extra inline content after the text (e.g. a link)
    class?:    string               extra class on the root
    id?:       string

  Examples:
    <StatusLine item={readiness.items.find((i) => i.id === "monitor")} />
    <StatusLine tone="error" text="Didn't reach the screens: timeout" action={{ label: "Try again", run: retry }} />
    <StatusLine tone="working" text={line} progress={job} bar="stepped" />
-->
<script module lang="ts">
  import type { GoalTone, Item, Tone } from "../lib/readiness";

  export type StatusTone = Tone | GoalTone;

  export interface StatusAction {
    label: string;
    run: () => void;
    /** aria-disabled: focusable, `run` is not called; show `reason` */
    disabled?: boolean;
    /** the one-line reason shown inline when disabled (Rule C) */
    reason?: string;
    /** shows a small spinner and aria-busy while true */
    busy?: boolean;
    kind?: "default" | "primary" | "ghost";
    title?: string;
  }

  /** A goal tone mapped onto the item tones (ready → ok, degraded → warn, blocked → error). */
  export function baseTone(t: StatusTone | undefined): Tone {
    switch (t) {
      case "ready":
        return "ok";
      case "degraded":
        return "warn";
      case "blocked":
        return "error";
      case undefined:
        return "off";
      default:
        return t;
    }
  }

  /** Which glyph "auto" picks for a tone. */
  export function autoGlyph(t: Tone): "dot" | "ring" {
    return t === "working" || t === "waiting" ? "ring" : "dot";
  }

  /** The item's action as a StatusAction (readiness items carry `{label, run}`). */
  export function actionOf(item: Item | null | undefined): StatusAction | null {
    return item?.action ? { label: item.action.label, run: item.action.run } : null;
  }
</script>

<script lang="ts">
  import type { Snippet } from "svelte";
  import type { ProgressInfo } from "../lib/progress";
  import ProgressBar from "./ProgressBar.svelte";

  interface Props {
    item?: Item | null;
    tone?: StatusTone;
    text?: string;
    title?: string;
    detail?: string;
    progress?: ProgressInfo | null;
    bar?: boolean | "linear" | "stepped";
    glyph?: "auto" | "dot" | "ring" | "none";
    action?: StatusAction | null;
    size?: "xs" | "sm" | "md";
    layout?: "inline" | "stacked";
    wrap?: boolean;
    role?: "status" | "alert" | null;
    announce?: string;
    children?: Snippet;
    class?: string;
    id?: string;
  }

  let { item = null, tone = undefined, text = undefined, title = undefined, detail = undefined, progress = undefined, bar = false, glyph = "auto", action = undefined, size = "sm", layout = "inline", wrap = true, role = null, announce = undefined, children, class: klass = "", id = undefined }: Props = $props();

  const t = $derived(baseTone(tone ?? item?.tone));
  const copy = $derived(text ?? item?.status ?? "");
  const lead = $derived(title ?? item?.title);
  const prog = $derived(progress === undefined ? (item?.progress ?? null) : progress);
  const act = $derived(action === undefined ? actionOf(item) : action);
  const g = $derived(glyph === "auto" ? autoGlyph(t) : glyph);
  const barKind = $derived(bar === true ? "linear" : bar || null);
  const full = $derived([lead, copy].filter(Boolean).join(" · "));

  function press() {
    if (!act || act.disabled || act.busy) return;
    act.run();
  }
</script>

<div class="sl {klass}" data-tone={t} data-size={size} class:stacked={layout === "stacked" && !!lead} class:nowrap={!wrap} {id} role={role ?? undefined} title={!wrap ? full : undefined}>
  <div class="line">
    {#if g === "ring"}
      <span class="glyph"><ProgressBar variant="ring" progress={t === "working" ? prog : null} tone={t} decorative delay={t === "working" && !prog ? 200 : 0} /></span>
    {:else if g === "dot"}
      <span class="glyph"><span class="sdot" aria-hidden="true"></span></span>
    {/if}
    <span class="copy">
      {#if lead}<strong class="lead">{lead}</strong>{#if copy}<span class="sep" aria-hidden="true">{" · "}</span>{/if}{/if}<span class="text">{copy}</span>
      {#if act?.disabled && act.reason}<span class="reason">{" · "}{act.reason}</span>{/if}
      {#if children}{@render children()}{/if}
    </span>
    {#if act}
      <button
        type="button"
        class="btn sm act"
        class:primary={act.kind === "primary"}
        class:ghost={act.kind === "ghost"}
        aria-disabled={act.disabled ? "true" : undefined}
        aria-busy={act.busy ? "true" : undefined}
        title={act.title ?? (act.disabled ? act.reason : undefined)}
        onclick={press}
      >{#if act.busy}<span class="spinner" aria-hidden="true"></span>{/if}{act.label}</button>
    {/if}
  </div>
  {#if detail}<p class="detail">{detail}</p>{/if}
  {#if barKind && (prog || t === "working")}
    <ProgressBar variant={barKind} progress={prog} tone={t} label={lead ?? copy} valueText={copy || undefined} height={barKind === "stepped" ? 4 : 3} />
  {/if}
  {#if announce !== undefined}<span class="sr-only" aria-live="polite">{announce}</span>{/if}
</div>

<style>
  .sl { --sl-color: var(--text-3); display: grid; gap: 4px; min-width: 0; color: var(--text-2); font-size: var(--t-sm); line-height: 1.35; }
  .sl[data-size="xs"] { font-size: var(--t-xs); }
  .sl[data-size="md"] { font-size: var(--t-base); }
  .sl[data-tone="ok"] { --sl-color: var(--done); }
  .sl[data-tone="working"] { --sl-color: var(--accent); color: var(--text); }
  .sl[data-tone="waiting"] { --sl-color: var(--text-3); }
  .sl[data-tone="warn"] { --sl-color: var(--warn); }
  .sl[data-tone="error"] { --sl-color: var(--danger); }
  .line { display: flex; align-items: center; gap: 8px; min-width: 0; }
  /* the glyph box is one line tall so the dot/ring sit on the first line when the copy wraps */
  .glyph { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 1.35em; align-self: flex-start; }
  .sdot { width: 7px; height: 7px; border-radius: 50%; background: var(--sl-color); }
  .copy { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
  .lead { color: var(--text); font-weight: 600; }
  .sep { white-space: pre; color: var(--text-3); }
  .sl[data-tone="error"] .text { color: var(--danger); }
  .sl[data-tone="warn"] .text { color: var(--warn); }
  .reason { color: var(--text-3); }
  .nowrap .copy { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .stacked .lead { display: block; }
  .stacked .sep { display: none; }
  .stacked .text { display: block; margin-top: 1px; }
  .stacked .glyph { height: calc(1.35em + 1px); }
  .act { flex: none; align-self: center; }
  .act[aria-disabled="true"] { opacity: 0.45; cursor: not-allowed; }
  .act .spinner { width: 11px; height: 11px; border-width: 1.5px; }
  .detail { margin: 0; padding-left: 22px; font-size: var(--t-xs); color: var(--text-3); overflow-wrap: anywhere; }
  .sl > :global(.pb.linear), .sl > :global(.pb.stepped) { margin-left: 22px; width: calc(100% - 22px); }
  .sl:not(:has(.glyph)) .detail { padding-left: 0; }
  .sl:not(:has(.glyph)) > :global(.pb.linear), .sl:not(:has(.glyph)) > :global(.pb.stepped) { margin-left: 0; width: 100%; }
</style>
