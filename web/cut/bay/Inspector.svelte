<script lang="ts">
  import type { BayController } from "./controller.svelte";
  import { allInspectors, registryRev } from "./registry.svelte";

  let { ctl }: { ctl: BayController } = $props();

  const panels = $derived.by(() => {
    void registryRev();
    return allInspectors().filter((p) => {
      try {
        return p.applies(ctl);
      } catch {
        return false;
      }
    });
  });
  const titleOf = (t: string | ((c: BayController) => string)) => (typeof t === "function" ? t(ctl) : t);
</script>

<aside class="insp" aria-label="Inspector">
  {#each panels as p (p.id)}
    {@const C = p.component}
    <section class="isec">
      <h3 class="ph">{titleOf(p.title)}</h3>
      <C {ctl} />
    </section>
  {/each}
  {#if !ctl.canEdit}
    <p class="ro">You can view this cut. Ask an editor for edit access.</p>
  {/if}
</aside>

<style>
  .insp {
    height: 100%;
    min-height: 0;
    overflow-y: auto;
    padding: 4px 14px 20px;
  }
  .isec {
    padding: 12px 0 14px;
    border-bottom: 1px solid var(--line);
  }
  .isec:last-of-type {
    border-bottom: 0;
  }
  .ph {
    margin: 0 0 10px;
    font-family: var(--font-display);
    font-size: var(--t-md);
    font-weight: 650;
    color: var(--text);
  }
  .ro {
    margin: 12px 0 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--bg-sunken);
    color: var(--text-2);
    font-size: var(--t-sm);
  }
</style>
