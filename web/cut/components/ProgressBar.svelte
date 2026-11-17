<!--
  ProgressBar: the one progress mark in the cut UI (A3 §3.7). Three variants:

    linear   a thin bar that fills its container's width
    stepped  N equal segments (default 4) with 2 px gaps: done segments --done at 60 %, the current
             one fills in the tone colour, future ones --raised-3. It never visibly moves backwards
             within a step (a lower value for the same step is ignored).
    ring     a 14 px SVG arc, the tone colour on --raised-3 (inline, for pills and status lines)

  Indeterminate when there is no fraction (value null/undefined and no progress total). Then the ring
  spins and the linear bar sweeps; with prefers-reduced-motion both are static. An indeterminate mark
  fades in after `delay` ms (skeleton rule, default 200), so a short wait shows nothing.

  Props (all optional; stable API, other surfaces import this):
    variant?:   "linear" | "stepped" | "ring"           default "linear"
    value?:     number | null      0..1. Wins over `progress`. null/undefined = from progress, else indeterminate
    progress?:  ProgressInfo | null   from lib/cut/progress.ts ({done, total, unit, step?, steps?}); total
                                       null/0 = indeterminate. `step`/`steps` feed the stepped variant.
    step?:      number             stepped: the current step, 1-based (default progress.step ?? 1)
    steps?:     number             stepped: how many segments (default progress.steps ?? 4)
    labels?:    string[]           stepped: a small name under each segment ("Getting media", "Rendering", …)
    tone?:      Tone | GoalTone    colour: working/ready (accent, default) · waiting/off (--text-3) ·
                                   warn/degraded (--warn) · error/blocked (--danger) · ok (--done)
    label?:     string             accessible name ("Publishing"); required unless `decorative`
    valueText?: string             aria-valuetext ("Step 2 of 4 · 30%"); derived when omitted
    decorative?: boolean           aria-hidden (when adjacent text already says it, e.g. inside the pill)
    size?:      number             ring diameter in px (default 14)
    height?:    number             linear/stepped bar height in px (default 4; the Viewer slate uses 3)
    delay?:     number             ms before an indeterminate mark appears (default 200; 0 = at once)
    class?:     string             extra class on the root

  Examples:
    <ProgressBar variant="ring" progress={job} decorative />
    <ProgressBar progress={item.progress} label="Downloading media" />
    <ProgressBar variant="stepped" step={2} steps={4} value={0.3} labels={STEPS} label="Publishing" />
-->
<script module lang="ts">
  import type { ProgressInfo } from "../lib/progress";
  import type { GoalTone, Tone } from "../lib/readiness";

  export type ProgressVariant = "linear" | "stepped" | "ring";
  export type ProgressTone = Tone | GoalTone;

  /** The fraction to draw (0..1), or null for indeterminate. `value` wins over `progress`. */
  export function fractionFor(value: number | null | undefined, progress: Pick<ProgressInfo, "done" | "total"> | null | undefined): number | null {
    if (typeof value === "number" && Number.isFinite(value)) return Math.min(Math.max(value, 0), 1);
    if (progress && progress.total !== null && progress.total > 0) return Math.min(Math.max(progress.done / progress.total, 0), 1);
    return null;
  }

  /** The CSS colour for a tone. */
  export function toneColor(tone: ProgressTone | undefined): string {
    switch (tone) {
      case "warn":
      case "degraded":
        return "var(--warn)";
      case "error":
      case "blocked":
        return "var(--danger)";
      case "ok":
        return "var(--done)";
      case "waiting":
      case "off":
        return "var(--text-3)";
      default:
        return "var(--accent)";
    }
  }

  export interface Segment {
    /** done: fully filled (--done 60 %), current: filled by `fill` (null = indeterminate), future: empty */
    state: "done" | "current" | "future";
    fill: number | null;
  }

  /** The stepped bar's segments for step `step` (1-based) of `steps`, the current one `frac` done. */
  export function segmentsFor(step: number, steps: number, frac: number | null): Segment[] {
    const n = Math.max(1, Math.round(steps));
    const cur = Math.min(Math.max(Math.round(step), 1), n);
    return Array.from({ length: n }, (_, i): Segment => (i + 1 < cur ? { state: "done", fill: 1 } : i + 1 === cur ? { state: "current", fill: frac } : { state: "future", fill: 0 }));
  }

  /** "Step 2 of 4 · 30%" / "30%" / undefined (indeterminate, non-stepped). */
  export function defaultValueText(variant: ProgressVariant, frac: number | null, step: number, steps: number): string | undefined {
    const pct = frac === null ? null : `${Math.floor(frac * 100)}%`;
    if (variant === "stepped") return [`Step ${step} of ${steps}`, pct].filter(Boolean).join(" · ");
    return pct ?? undefined;
  }

  /** The ring's geometry for a diameter (stroke 2 px, inset so it never clips). */
  export function ringGeometry(size: number): { r: number; c: number; stroke: number; mid: number } {
    const stroke = size >= 20 ? 2.5 : 2;
    const r = (size - stroke) / 2 - 0.5;
    return { r, c: 2 * Math.PI * r, stroke, mid: size / 2 };
  }
</script>

<script lang="ts">
  interface Props {
    variant?: ProgressVariant;
    value?: number | null;
    progress?: ProgressInfo | null;
    step?: number;
    steps?: number;
    labels?: string[];
    tone?: ProgressTone;
    label?: string;
    valueText?: string;
    decorative?: boolean;
    size?: number;
    height?: number;
    delay?: number;
    class?: string;
  }

  let { variant = "linear", value = undefined, progress = null, step = undefined, steps = undefined, labels = undefined, tone = "working", label = undefined, valueText = undefined, decorative = false, size = 14, height = 4, delay = 200, class: klass = "" }: Props = $props();

  const rawFrac = $derived(fractionFor(value, progress));
  const nSteps = $derived(Math.max(1, Math.round(steps ?? progress?.steps ?? 4)));
  const curStep = $derived(Math.min(Math.max(Math.round(step ?? progress?.step ?? 1), 1), nSteps));

  // stepped: never visibly backwards inside one step (a jittery or restarted counter keeps its high mark)
  let mark = { step: 0, steps: 0, frac: 0 };
  const frac = $derived.by(() => {
    const f = rawFrac;
    if (variant !== "stepped") return f;
    const same = mark.step === curStep && mark.steps === nSteps;
    const shown = f !== null && same && f < mark.frac ? mark.frac : f;
    mark = { step: curStep, steps: nSteps, frac: shown ?? (same ? mark.frac : 0) };
    return shown;
  });
  const indeterminate = $derived(frac === null);
  const color = $derived(toneColor(tone));
  const segs = $derived(variant === "stepped" ? segmentsFor(curStep, nSteps, frac) : []);
  const vt = $derived(valueText ?? defaultValueText(variant, frac, curStep, nSteps));
  const g = $derived(ringGeometry(size));
  const isLate = $derived(indeterminate && delay > 0);
  const a11y = $derived(
    decorative
      ? { "aria-hidden": "true" as const }
      : {
          role: "progressbar",
          "aria-label": label,
          "aria-valuemin": 0,
          "aria-valuemax": 100,
          "aria-valuenow": frac === null ? undefined : Math.floor(frac * 100),
          "aria-valuetext": vt,
          "aria-busy": indeterminate ? ("true" as const) : undefined,
        },
  );
</script>

{#if variant === "ring"}
  <svg class="pb ring {klass}" class:late={isLate} class:spin={indeterminate} width={size} height={size} viewBox="0 0 {size} {size}" style:--pb-color={color} style:--pb-delay="{delay}ms" {...a11y}>
    <circle class="track" cx={g.mid} cy={g.mid} r={g.r} stroke-width={g.stroke} fill="none" />
    <circle
      class="arc"
      cx={g.mid}
      cy={g.mid}
      r={g.r}
      stroke-width={g.stroke}
      fill="none"
      stroke-linecap="round"
      stroke-dasharray="{(indeterminate ? 0.28 : Math.max(frac ?? 0, 0.001)) * g.c} {g.c}"
      transform="rotate(-90 {g.mid} {g.mid})"
    />
  </svg>
{:else if variant === "stepped"}
  <div class="pb stepped {klass}" class:late={isLate} style:--pb-color={color} style:--pb-h="{height}px" style:--pb-delay="{delay}ms" style:--pb-n={nSteps} {...a11y}>
    <div class="segs">
      {#each segs as s, i (i)}
        <span class="seg {s.state}" class:indet={s.state === "current" && s.fill === null}><span class="fill" style:transform="scaleX({s.fill ?? 0})"></span></span>
      {/each}
    </div>
    {#if labels?.length}
      <div class="names" aria-hidden="true">
        {#each segs as s, i (i)}<span class="name {s.state}">{labels[i] ?? ""}</span>{/each}
      </div>
    {/if}
  </div>
{:else}
  <div class="pb linear {klass}" class:late={isLate} class:indet={indeterminate} style:--pb-color={color} style:--pb-h="{height}px" style:--pb-delay="{delay}ms" {...a11y}>
    <span class="fill" style:transform={indeterminate ? undefined : `scaleX(${frac})`}></span>
  </div>
{/if}

<style>
  .pb.late { opacity: 0; animation: pb-in 150ms var(--ease) var(--pb-delay) forwards; }
  @keyframes pb-in { to { opacity: 1; } }

  /* ring */
  .ring { flex: none; display: inline-block; vertical-align: middle; overflow: visible; }
  .ring .track { stroke: var(--raised-3); }
  .ring .arc { stroke: var(--pb-color); transition: stroke-dasharray 200ms linear; }
  /* the whole svg turns (the arc keeps its own rotate(-90) about the centre) */
  .ring.spin .arc { transition: none; }
  .ring.spin { animation: pb-spin 0.9s linear infinite; }
  .ring.spin.late { animation: pb-in 150ms var(--ease) var(--pb-delay) forwards, pb-spin 0.9s linear infinite; }
  @keyframes pb-spin { to { transform: rotate(360deg); } }

  /* linear */
  .linear { position: relative; display: block; width: 100%; height: var(--pb-h); border-radius: 999px; background: var(--raised-3); overflow: hidden; }
  .linear .fill { position: absolute; inset: 0; border-radius: inherit; background: var(--pb-color); transform-origin: left center; transition: transform 200ms linear; }
  .linear.indet .fill { width: 35%; right: auto; animation: pb-sweep 1.3s var(--ease) infinite; }
  @keyframes pb-sweep { from { transform: translateX(-100%); } to { transform: translateX(290%); } }

  /* stepped */
  .stepped { display: grid; gap: 5px; width: 100%; }
  .segs { display: grid; grid-template-columns: repeat(var(--pb-n), minmax(0, 1fr)); gap: 2px; }
  .seg { position: relative; height: var(--pb-h); border-radius: 2px; background: var(--raised-3); overflow: hidden; }
  .seg:first-child { border-top-left-radius: 999px; border-bottom-left-radius: 999px; }
  .seg:last-child { border-top-right-radius: 999px; border-bottom-right-radius: 999px; }
  .seg .fill { position: absolute; inset: 0; background: var(--pb-color); transform-origin: left center; transition: transform 200ms linear; }
  .seg.done .fill { background: var(--done); opacity: 0.6; }
  .seg.future .fill { display: none; }
  .seg.indet .fill { width: 40%; right: auto; transform: none !important; animation: pb-sweep 1.3s var(--ease) infinite; }
  .names { display: grid; grid-template-columns: repeat(var(--pb-n), minmax(0, 1fr)); gap: 2px; font-size: var(--t-xs); line-height: 1.2; }
  .name { color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .name.done { color: var(--text-2); }
  .name.current { color: var(--text); font-weight: 600; }

  @media (prefers-reduced-motion: reduce) {
    .ring.spin, .ring.spin.late { animation: none; }
    .pb.late { animation: none; opacity: 1; }
    .linear.indet .fill, .seg.indet .fill { animation: none; left: 32%; opacity: 0.7; }
    .ring .arc, .linear .fill, .seg .fill { transition: none; }
  }
</style>
