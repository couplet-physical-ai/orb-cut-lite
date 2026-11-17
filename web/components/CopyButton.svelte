<script lang="ts">
  /** Copy a text to the clipboard; says "Copied" for a moment. */
  import BayIcon from "../cut/bay/BayIcon.svelte";

  let { text, label = "Copy", small = true }: { text: string; label?: string; small?: boolean } = $props();
  const COPY = "M9 9h11v11H9zM5 15H4V4h11v1";
  let done = $state(false);
  let failed = $state(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      done = true;
      failed = false;
      setTimeout(() => (done = false), 1600);
    } catch {
      failed = true;
    }
  }
</script>

<button type="button" class="btn" class:sm={small} onclick={copy} title={failed ? "Couldn't copy: select the text and copy it" : undefined}>
  <BayIcon name={done ? "check" : COPY} size={13} />{done ? "Copied" : failed ? "Select and copy" : label}
</button>

<style>
  .btn {
    gap: 6px;
  }
</style>
