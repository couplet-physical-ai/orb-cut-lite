<script lang="ts">
  /**
   * The editor's one slim bar: the mark (home), the cut name (inline rename for editors), the
   * save/connection chip, undo/redo, who is here (people, the cut's agent and people's agents
   * through MCP / the CLI, each in their colour; click one to jump to their playhead), Share, Export, Versions, Agent, commands and shortcuts.
   * It carries `data-bay-keys` so the bay's shortcuts keep working after a click here.
   */
  import BrandMark from "../components/BrandMark.svelte";
  import PersonAvatar from "../components/PersonAvatar.svelte";
  import BayIcon from "../cut/bay/BayIcon.svelte";
  import type { BayController } from "../cut/bay/controller.svelte";
  import { keyLabel, shortcutFor } from "../cut/bay/registry.svelte";
  import { timecode } from "../../shared/model/time";
  import { connectionChip, jobLine, visibleJobs } from "../lib/status";
  import type { YjsCutSession } from "../lib/session.svelte";
  import { isCutAgent, type Participant } from "../lib/presence";
  import type { Panel } from "./types";

  let {
    session,
    ctl,
    panel,
    onpanel,
    onshare,
    onexport,
  }: { session: YjsCutSession; ctl: BayController | null; panel: Panel; onpanel: (p: Panel) => void; onshare: () => void; onexport: () => void } = $props();

  const chip = $derived(connectionChip({ status: session.status, saveState: session.saveState, canEdit: session.canEdit, synced: session.synced, dirty: ctl?.saveStatus === "dirty", reason: session.closed?.reason }));
  const jobs = $derived(visibleJobs(session.jobStates));
  const people = $derived(session.people);
  const shown = $derived(people.slice(0, 6));
  const agentBusy = $derived(session.jobStates.some((j) => j.kind === "agent" && (j.state === "queued" || j.state === "running")));

  const k = (id: string) => {
    const s = shortcutFor(id);
    return s ? ` (${s})` : "";
  };

  // ---- inline rename
  let renaming = $state(false);
  let draft = $state("");
  let input: HTMLInputElement | undefined = $state();
  function startRename() {
    if (!session.canEdit) return;
    draft = session.cut?.name ?? "";
    renaming = true;
    queueMicrotask(() => input?.select());
  }
  async function commitRename() {
    if (!renaming) return;
    renaming = false;
    const next = draft.trim();
    if (!next || next === session.cut?.name) return;
    try {
      await session.rename(next);
    } catch (err) {
      ctl?.toast(`Couldn't rename the cut: ${(err as Error).message}`, "error");
    }
  }

  function jump(p: Participant) {
    if (!ctl || p.me) return;
    ctl.seek(p.frame);
    ctl.revealFrame?.(p.frame, "center");
  }

  function who(p: Participant): string {
    // people: their name; the cut's agent: "Agent"; someone's agent: "Felipe's agent · phi on my laptop · editing"
    const name = p.me ? `${p.name} (you)` : `${p.label}${p.agent && p.tool ? ` · ${p.tool}` : ""}`;
    const at = ctl ? ` · ${timecode(p.frame, ctl.fps)}` : "";
    const tabs = p.clients > 1 && p.kind === "human" ? ` · ${p.clients} tabs` : "";
    return p.me ? `${name}${tabs}` : `${name}${at}${tabs} · click to jump to their playhead`;
  }
</script>

<header class="bar" data-bay-keys>
  <BrandMark compact size={22} />
  <div class="title">
    {#if renaming}
      <input
        class="rn"
        bind:this={input}
        bind:value={draft}
        maxlength="200"
        aria-label="Cut name"
        onkeydown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") void commitRename();
          if (e.key === "Escape") renaming = false;
        }}
        onblur={() => void commitRename()}
      />
    {:else if session.canEdit}
      <button class="name" onclick={startRename} title="Rename">{session.cut?.name ?? ""}</button>
    {:else}
      <span class="name ro">{session.cut?.name ?? ""}</span>
    {/if}
    <span class="chip" data-tone={chip.tone} title={chip.title}>
      {#if chip.label === "View only"}<BayIcon name="eye" size={12} />{:else}<span class="dot"></span>{/if}{chip.label}
    </span>
    {#each jobs.slice(0, 1) as j (j.id)}
      <button class="chip job" onclick={onexport} title="{j.label} · open Export">{jobLine(j)}</button>
    {/each}
  </div>

  {#if ctl && session.canEdit}
    <div class="grp" aria-label="History">
      <button class="qbtn icon" disabled={!ctl.undoLabel} onclick={() => ctl.run("edit.undo")} title={ctl.undoLabel ? `Undo ${ctl.undoLabel.toLowerCase()}${k("edit.undo")}` : "Nothing to undo"} aria-label="Undo"><BayIcon name="undo" size={15} /></button>
      <button class="qbtn icon" disabled={!ctl.redoLabel} onclick={() => ctl.run("edit.redo")} title={ctl.redoLabel ? `Redo ${ctl.redoLabel.toLowerCase()}${k("edit.redo")}` : "Nothing to redo"} aria-label="Redo"><BayIcon name="redo" size={15} /></button>
    </div>
  {/if}

  <span class="spacer"></span>

  {#if shown.length}
    <div class="people" aria-label="In this cut now">
      {#each shown as p (p.key)}
        <button class="person" class:me={p.me} onclick={() => jump(p)} title={who(p)} aria-label={who(p)}>
          <PersonAvatar email={p.email} name={p.agent ? p.agent.owner : p.kind === "agent" ? "Agent" : p.name} picture={p.picture} color={p.color} agent={isCutAgent(p)} badge={!!p.agent} size={26} title="" />
        </button>
      {/each}
      {#if people.length > shown.length}<span class="more" title={people.slice(shown.length).map((p) => p.label).join(", ")}>+{people.length - shown.length}</span>{/if}
    </div>
  {/if}

  <div class="acts">
    <button class="btn sm" onclick={onshare}><BayIcon name="link" size={14} />Share</button>
    <button class="btn sm" onclick={onexport}><BayIcon name="import" size={14} />Export</button>
    <span class="sep" aria-hidden="true"></span>
    <button class="qbtn" aria-pressed={panel === "versions"} onclick={() => onpanel(panel === "versions" ? null : "versions")} title="Versions and activity"><BayIcon name="clock" size={15} />Versions</button>
    <button class="qbtn agent" aria-pressed={panel === "agent"} onclick={() => onpanel(panel === "agent" ? null : "agent")} title="The cut's agent: ask it to edit or answer questions">
      <BayIcon name="sparkle" size={15} />Agent{#if agentBusy}<span class="busy" aria-label="working"></span>{/if}
    </button>
    {#if ctl}
      <span class="sep" aria-hidden="true"></span>
      <button class="qbtn icon" onclick={() => (ctl.paletteOpen = true)} title="Every command ({shortcutFor('view.palette') ?? keyLabel('mod+k')})" aria-label="Commands"><BayIcon name="command" size={15} /></button>
      <button class="qbtn icon" onclick={() => (ctl.helpOpen = true)} title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts"><BayIcon name="keyboard" size={15} /></button>
    {/if}
  </div>
</header>

<style>
  .bar {
    height: 48px;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 10px 0 10px;
    background: var(--surface);
    border-bottom: 1px solid var(--line);
    min-width: 0;
  }
  .title {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 0 1 auto;
  }
  .name {
    min-width: 0;
    max-width: min(38vw, 460px);
    height: 30px;
    padding: 0 8px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--t-md);
    font-weight: 600;
    letter-spacing: -0.005em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: left;
  }
  span.name {
    display: inline-flex;
    align-items: center;
  }
  button.name:hover {
    background: var(--hover);
  }
  .rn {
    width: min(38vw, 360px);
    height: 30px;
    padding: 0 8px;
    border-radius: 7px;
    border: 1px solid var(--accent-line);
    background: var(--bg-sunken);
    color: var(--text);
    font: inherit;
    font-size: var(--t-md);
    font-weight: 600;
    outline: none;
  }
  .chip.job {
    border: 0;
    font: inherit;
    font-size: var(--t-xs);
    font-weight: 550;
    font-variant-numeric: tabular-nums;
  }
  .chip.job:hover {
    color: var(--text);
    background: var(--raised-3);
  }
  .grp {
    display: flex;
    gap: 1px;
    margin-left: 2px;
  }
  .people {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .person {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border: 0;
    border-radius: 50%;
    background: transparent;
    padding: 0;
  }
  .person:hover:not(.me) {
    background: var(--hover);
  }
  .person.me {
    cursor: default;
  }
  .more {
    font-size: var(--t-xs);
    color: var(--text-3);
    padding: 0 4px;
  }
  .acts {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .acts .btn {
    gap: 6px;
  }
  .sep {
    width: 1px;
    height: 20px;
    margin: 0 4px;
    background: var(--line-strong);
  }
  .agent {
    position: relative;
  }
  .busy {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--indicate);
    margin-left: 1px;
  }
  @media (prefers-reduced-motion: no-preference) {
    .busy {
      animation: pulse 1.2s ease-in-out infinite;
    }
    @keyframes pulse {
      50% {
        opacity: 0.35;
      }
    }
  }
  @media (max-width: 1180px) {
    .acts .qbtn:not(.icon) {
      font-size: 0;
      gap: 0;
      width: 30px;
      padding: 0;
    }
    .acts .qbtn .busy {
      position: absolute;
      top: 5px;
      right: 5px;
    }
  }
</style>
