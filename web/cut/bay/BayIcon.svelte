<script lang="ts" module>
  /** the bay's own icon set (24x24, 1.75 stroke, round joins); a ToolDef may pass raw path data */
  export const ICONS: Record<string, string> = {
    play: "M7 4.5v15l12-7.5z",
    pause: "M7 4.5h3.5v15H7zM13.5 4.5H17v15h-3.5z",
    "step-back": "M17 5v14l-9-7zM6 5v14",
    "step-fwd": "M7 5v14l9-7zM18 5v14",
    "skip-start": "M18 5v14l-10-7zM6 5v14",
    "skip-end": "M6 5v14l10-7zM18 5v14",
    loop: "M17 2l3 3-3 3M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3m13-3v2a4 4 0 0 1-4 4H4",
    volume: "M11 5 6 9H3v6h3l5 4zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13",
    "volume-off": "M11 5 6 9H3v6h3l5 4zM22 9l-6 6M16 9l6 6",
    magnet: "M6 3v8a6 6 0 0 0 12 0V3M6 7h4M14 7h4M10 3v8a2 2 0 0 0 4 0V3",
    snap: "M12 3v18M3 8h6v8H3zM15 8h6v8h-6z",
    link: "M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7",
    undo: "M9 14 4 9l5-5M4 9h11a5 5 0 0 1 0 10h-3",
    redo: "M15 14l5-5-5-5M20 9H9a5 5 0 0 0 0 10h3",
    search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-5-5",
    plus: "M12 5v14M5 12h14",
    minus: "M5 12h14",
    film: "M3 5h18v14H3zM7 5v14M17 5v14M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4",
    music: "M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
    image: "M3 5h18v14H3zM3 16l5-5 4 4 3-3 6 6M15.5 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z",
    type: "M5 6V4h14v2M12 4v16M9 20h6",
    square: "M5 5h14v14H5z",
    grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
    list: "M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01",
    "chevron-down": "M6 9l6 6 6-6",
    "chevron-right": "M9 6l6 6-6 6",
    eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    "eye-off": "M3 3l18 18M10.6 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-2.6 3.5M6.6 6.6C3.8 8.4 2 12 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2",
    lock: "M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4",
    unlock: "M5 11h14v10H5zM8 11V7a4 4 0 0 1 7.8-1.3",
    flag: "M5 21V4M5 4h11l-2 4 2 4H5",
    scene: "M3 8h18v12H3zM3 8l3-4h4L7 8M10 8l3-4h4l-3 4M17 8l3-4",
    chapter: "M6 3h12v18l-6-4-6 4z",
    "cloud-check": "M7 18a5 5 0 1 1 .9-9.9A6 6 0 0 1 19.5 10 4 4 0 0 1 18 18zM9 13l2 2 4-4",
    "cloud-up": "M7 18a5 5 0 1 1 .9-9.9A6 6 0 0 1 19.5 10 4 4 0 0 1 18 18zM12 16v-5M9.5 13.5 12 11l2.5 2.5",
    "cloud-off": "M3 3l18 18M7 18a5 5 0 0 1-1.6-9.7M10 6.4A6 6 0 0 1 19.5 10a4 4 0 0 1 1.5 7",
    merge: "M6 3v6a6 6 0 0 0 6 6h6M15 12l3 3-3 3M6 21v-4",
    alert: "M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z",
    x: "M6 6l12 12M18 6 6 18",
    command: "M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3z",
    keyboard: "M2 6h20v12H2zM6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10",
    "zoom-in": "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-5-5M11 8v6M8 11h6",
    "zoom-out": "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-5-5M8 11h6",
    fit: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
    import: "M12 3v12M7 10l5 5 5-5M4 17v3h16v-3",
    trash: "M4 7h16M10 11v6M14 11v6M5 7l1 13h12l1-13M9 7V4h6v3",
    more: "M5 12h.01M12 12h.01M19 12h.01",
    check: "M5 12.5l4.5 4.5L19 7",
    clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2",
    gauge: "M12 15l4-4M3.3 17a9 9 0 1 1 17.4 0",
    sparkle: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z",
    transition: "M3 5h8v14H3zM13 5h8v14h-8zM11 5l2 14M13 5l-2 14",
    drag: "M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01",
    monitor: "M3 4h18v12H3zM8 20h8M12 16v4",
    source: "M4 5h16v12H4zM9 9l5 2.5L9 14z",
  };
</script>

<script lang="ts">
  let { name, size = 16, title, fill = false }: { name: string; size?: number; title?: string; fill?: boolean } = $props();
  const d = $derived(ICONS[name] ?? name);
  const filled = $derived(fill || name === "play" || name === "pause" || name === "step-back" || name === "step-fwd" || name === "skip-start" || name === "skip-end");
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill={filled ? "currentColor" : "none"}
  stroke="currentColor"
  stroke-width={filled ? 1 : 1.75}
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden={title ? undefined : "true"}
  role={title ? "img" : undefined}
  aria-label={title}
>
  <path {d} />
</svg>

<style>
  svg {
    flex: none;
    display: block;
  }
</style>
