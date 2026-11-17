<script lang="ts">
  /**
   * A compact numeric field: type a value, or drag the label horizontally to scrub it
   * (⇧ for fine steps). Commits on change; `oninput` fires live during a scrub so the caller
   * can coalesce into one undo step.
   */
  let {
    label,
    value,
    min = -Infinity,
    max = Infinity,
    step = 1,
    unit = "",
    digits = 0,
    disabled = false,
    format,
    parse,
    onchange,
  }: {
    label: string;
    value: number;
    min?: number;
    max?: number;
    step?: number;
    unit?: string;
    digits?: number;
    disabled?: boolean;
    format?: (v: number) => string;
    parse?: (s: string) => number | null;
    onchange: (v: number) => void;
  } = $props();

  let text = $state("");
  let editing = $state(false);
  const shown = $derived(format ? format(value) : `${value.toFixed(digits)}${unit}`);
  const clampV = (v: number) => Math.min(max, Math.max(min, v));

  function commit() {
    editing = false;
    const v = parse ? parse(text) : Number.parseFloat(text);
    if (v === null || !Number.isFinite(v)) return;
    const c = clampV(v);
    if (c !== value) onchange(c);
  }

  function scrub(e: PointerEvent) {
    if (disabled || e.button !== 0) return;
    const el = e.currentTarget as HTMLElement;
    const x0 = e.clientX;
    const v0 = value;
    let moved = false;
    el.setPointerCapture(e.pointerId);
    const mv = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      if (!moved && Math.abs(dx) < 3) return;
      moved = true;
      const k = ev.shiftKey ? 0.1 : 1;
      const v = clampV(Math.round((v0 + Math.round(dx / 3) * step * k) / (step * k)) * step * k);
      if (v !== value) onchange(Number(v.toFixed(6)));
    };
    const fin = () => {
      el.removeEventListener("pointermove", mv);
      el.removeEventListener("pointerup", fin);
      el.removeEventListener("pointercancel", fin);
    };
    el.addEventListener("pointermove", mv);
    el.addEventListener("pointerup", fin);
    el.addEventListener("pointercancel", fin);
  }
</script>

<div class="num" class:disabled>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <span class="lb" onpointerdown={scrub} title={disabled ? "" : "Drag to adjust (⇧ for fine)"}>{label}</span>
  <input
    class="in"
    value={editing ? text : shown}
    {disabled}
    onfocus={(e) => {
      editing = true;
      text = format ? shown : String(Number(value.toFixed(digits)));
      queueMicrotask(() => (e.target as HTMLInputElement).select());
    }}
    oninput={(e) => (text = (e.currentTarget as HTMLInputElement).value)}
    onblur={commit}
    onkeydown={(e) => {
      e.stopPropagation();
      if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
      else if (e.key === "Escape") {
        editing = false;
        (e.currentTarget as HTMLInputElement).blur();
      } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const v = clampV(value + (e.key === "ArrowUp" ? 1 : -1) * step * (e.shiftKey ? 10 : 1));
        onchange(Number(v.toFixed(6)));
        text = format ? format(v) : String(Number(v.toFixed(digits)));
      }
    }}
    aria-label={label}
  />
</div>

<style>
  .num {
    display: grid;
    grid-template-columns: 76px 1fr;
    align-items: center;
    gap: 8px;
    min-height: 28px;
  }
  .lb {
    font-size: var(--t-sm);
    color: var(--text-2);
    cursor: ew-resize;
    user-select: none;
  }
  .disabled .lb {
    cursor: default;
    color: var(--text-3);
  }
  .in {
    height: 26px;
    width: 100%;
    min-width: 0;
    padding: 0 8px;
    border-radius: 6px;
    border: 1px solid var(--line-strong);
    background: var(--bg-sunken);
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .in:focus {
    outline: none;
    border-color: var(--accent-line);
  }
  .in:disabled {
    color: var(--text-3);
  }
</style>
