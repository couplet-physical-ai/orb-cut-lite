<script lang="ts">
  /**
   * The Agent drawer: the cut's one shared thread (Y.Doc `chat`, live for everyone), the composer,
   * the model, what the current run is doing (with Cancel), compact tool steps, and Revert on a
   * finished run that edited. Runs come from `GET /agent/runs`, re-read when an agent job moves.
   */
  import { onMount, tick } from "svelte";
  import { AGENT_COLOR, AGENT_LIMITS, AGENT_MODELS, DEFAULT_AGENT_MODEL, agentModelFrom, type AgentModel, type AgentRun } from "../../shared/protocol";
  import PersonAvatar from "../components/PersonAvatar.svelte";
  import BayIcon from "../cut/bay/BayIcon.svelte";
  import type { BayController } from "../cut/bay/controller.svelte";
  import { api, ApiFailure } from "../lib/api";
  import { activeRun, authorName, inlineHtml, paragraphs, QUESTION_PROMPTS, runActivity, STARTER_PROMPTS, threadBlocks, toolLabel } from "../lib/chat";
  import { stamp } from "../lib/format";
  import { isCutAgent } from "../lib/presence";
  import type { YjsCutSession } from "../lib/session.svelte";

  let { session, ctl, onclose }: { session: YjsCutSession; ctl: BayController | null; onclose: () => void } = $props();

  const MODEL_KEY = "ocl.agent.model";
  let model = $state<AgentModel>(readModel());
  let prompt = $state("");
  let sending = $state(false);
  let runs = $state<AgentRun[]>([]);
  let unavailable = $state<string | null>(null);
  let error = $state<string | null>(null);
  /** the prompt being sent, shown until the server's user message lands */
  let pending = $state<{ text: string; runId: string | null } | null>(null);
  let busyRun = $state<string | null>(null);
  let runError = $state<Record<string, string>>({});
  let scroller: HTMLDivElement | undefined = $state();
  let box: HTMLTextAreaElement | undefined = $state();
  let stick = true;

  function readModel(): AgentModel {
    try {
      return agentModelFrom(localStorage.getItem(MODEL_KEY)) ?? DEFAULT_AGENT_MODEL;
    } catch {
      return DEFAULT_AGENT_MODEL;
    }
  }
  $effect(() => {
    try {
      localStorage.setItem(MODEL_KEY, model);
    } catch {
      /* private mode */
    }
  });

  const me = $derived(session.me?.email ?? "");
  const runMap = $derived(new Map(runs.map((r) => [r.id, r])));
  const blocks = $derived(threadBlocks(session.chat, { me, runs: runMap }));
  const current = $derived(activeRun(runs));
  const agentJobsKey = $derived(
    session.jobStates
      .filter((j) => j.kind === "agent")
      .map((j) => `${j.id}:${j.state}`)
      .join(","),
  );

  let seq = 0;
  async function loadRuns() {
    const n = ++seq;
    try {
      const list = await api("GET /api/cuts/:id/agent/runs", { params: { id: session.cutId } });
      if (n !== seq) return;
      runs = list;
      unavailable = null;
    } catch (err) {
      if (n !== seq) return;
      if (err instanceof ApiFailure && err.notImplemented) unavailable = "The agent isn't available yet.";
    }
  }

  onMount(() => {
    void loadRuns();
    queueMicrotask(() => box?.focus());
  });

  // an agent job appeared or changed state: re-read the runs
  $effect(() => {
    void agentJobsKey;
    void loadRuns();
  });
  // while a run is active, re-read now and then too (status, steps, queue position)
  $effect(() => {
    if (!current) return;
    const t = setInterval(() => void loadRuns(), 3000);
    return () => clearInterval(t);
  });

  // the server's copy of my prompt arrived: drop the local one
  $effect(() => {
    const p = pending;
    if (!p?.runId) return;
    if (session.chat.some((m) => m.role === "user" && m.run_id === p.runId)) pending = null;
  });

  // follow the thread while it grows, unless the reader scrolled up
  $effect(() => {
    void blocks.length;
    void session.chat[session.chat.length - 1]?.text;
    void pending;
    if (!stick) return;
    void tick().then(() => scroller && (scroller.scrollTop = scroller.scrollHeight));
  });
  function onScroll() {
    if (!scroller) return;
    stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  }

  async function send(text = prompt) {
    const t = text.trim();
    if (!t || sending) return;
    if (t.length > AGENT_LIMITS.maxPromptChars) {
      error = `Keep it under ${AGENT_LIMITS.maxPromptChars} characters.`;
      return;
    }
    sending = true;
    error = null;
    pending = { text: t, runId: null };
    stick = true;
    try {
      const run = await api("POST /api/cuts/:id/agent/runs", { params: { id: session.cutId }, body: { prompt: t, model } });
      runs = [run, ...runs.filter((r) => r.id !== run.id)];
      pending = { text: t, runId: run.id };
      if (text === prompt) prompt = "";
      else prompt = prompt.trim() === t ? "" : prompt;
      unavailable = null;
    } catch (err) {
      pending = null;
      if (err instanceof ApiFailure && err.notImplemented) unavailable = "The agent isn't available yet.";
      else error = err instanceof ApiFailure ? err.detail : "Couldn't reach the agent. Check your connection and try again.";
    } finally {
      sending = false;
      void tick().then(() => box?.focus());
    }
  }

  function keydown(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void send();
    }
  }

  async function cancel(run: AgentRun) {
    busyRun = run.id;
    try {
      const r = await api("POST /api/agent/runs/:rid/cancel", { params: { rid: run.id } });
      runs = runs.map((x) => (x.id === r.id ? r : x));
    } catch (err) {
      runError = { ...runError, [run.id]: err instanceof ApiFailure ? err.detail : "Couldn't cancel." };
    } finally {
      busyRun = null;
    }
  }

  async function revert(run: AgentRun) {
    busyRun = run.id;
    try {
      const r = await api("POST /api/agent/runs/:rid/revert", { params: { rid: run.id } });
      runs = runs.map((x) => (x.id === r.id ? r : x));
      runError = { ...runError, [run.id]: "" };
    } catch (err) {
      runError = { ...runError, [run.id]: err instanceof ApiFailure ? (err.notImplemented ? "Revert isn't available yet." : err.detail) : "Couldn't revert." };
    } finally {
      busyRun = null;
    }
  }

  const canCancel = (r: AgentRun) => r.by.email.toLowerCase() === me.toLowerCase() || session.isOwner;
  const canRevert = (r: AgentRun) => session.canEdit && !r.reverted_at && (r.can_revert ?? (r.status === "done" && r.edits > 0));

  function autosize(el: HTMLTextAreaElement) {
    const fit = () => {
      el.style.height = "auto";
      el.style.height = `${Math.min(180, el.scrollHeight)}px`;
    };
    fit();
    el.addEventListener("input", fit);
    return { destroy: () => el.removeEventListener("input", fit) };
  }
  $effect(() => {
    void prompt;
    if (box && !prompt) box.style.height = "auto";
  });

  function jumpToAgent() {
    const a = session.people.find(isCutAgent);
    if (a && ctl) {
      ctl.seek(a.frame);
      ctl.revealFrame?.(a.frame, "center");
    }
  }
  const starters = $derived(session.canEdit ? STARTER_PROMPTS : QUESTION_PROMPTS);
  const agentHere = $derived(session.people.some(isCutAgent));
</script>

<section class="agent" aria-label="Agent">
  <header class="ph">
    <h2>Agent</h2>
    <label class="model" title="The model the next request uses">
      <span class="sr-only">Model</span>
      <select bind:value={model} aria-label="Model">
        {#each Object.entries(AGENT_MODELS) as [id, m] (id)}<option value={id}>{m.label.replace("Claude ", "")}</option>{/each}
      </select>
      <BayIcon name="chevron-down" size={12} />
    </label>
    <span class="spacer"></span>
    {#if agentHere && ctl}<button class="qbtn sm" onclick={jumpToAgent} title="Jump to where the agent is on the timeline">Follow</button>{/if}
    <button class="qbtn icon" onclick={onclose} aria-label="Close the agent panel"><BayIcon name="x" size={15} /></button>
  </header>

  <div class="thread" bind:this={scroller} onscroll={onScroll}>
    {#if !blocks.length && !pending}
      <div class="intro">
        <span class="mark"><PersonAvatar email="agent" name="Agent" color={AGENT_COLOR} agent size={32} ring={false} /></span>
        <p class="lead">Ask the agent to edit this cut or answer questions about it. Everyone in the cut sees the thread and its edits as they land.</p>
        {#if !unavailable}
          <div class="starters">
            {#each starters as s (s)}
              <button class="starter" onclick={() => void send(s)} disabled={sending}>{s}</button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}

    {#each blocks as b (b.id)}
      {#if b.kind === "user"}
        <div class="msg user" class:mine={b.mine}>
          <div class="by">
            <PersonAvatar email={b.message.by} name={b.message.name} picture={session.people.find((p) => p.email === b.message.by)?.picture ?? null} color={session.people.find((p) => p.email === b.message.by)?.color ?? null} size={20} ring={false} title="" />
            <span class="who">{b.mine ? "You" : authorName(b.message)}</span>
            <span class="t" title={new Date(b.message.at).toLocaleString()}>{stamp(b.message.at)}</span>
          </div>
          <div class="text">{#each paragraphs(b.message.text) as p, i (i)}<p>{@html inlineHtml(p)}</p>{/each}</div>
        </div>
      {:else if b.kind === "agent"}
        <div class="msg bot" data-status={b.message.status}>
          <div class="by">
            <PersonAvatar email="agent" name="Agent" color={AGENT_COLOR} agent size={20} ring={false} title="" />
            <span class="who">Agent</span>
            <span class="t" title={new Date(b.message.at).toLocaleString()}>{stamp(b.message.at)}</span>
          </div>
          <div class="text">
            {#each paragraphs(b.message.text) as p, i (i)}<p>{@html inlineHtml(p)}</p>{/each}
            {#if b.message.status === "streaming" || b.message.status === "pending"}<span class="caret" aria-label="writing"></span>{/if}
            {#if b.message.status === "error" && !b.message.text.trim()}<p class="bad">The agent stopped with an error.</p>{/if}
          </div>
        </div>
      {:else if b.kind === "tools"}
        <ul class="steps" aria-label="What the agent did">
          {#each b.steps as s (s.id)}
            <li data-status={s.status}>
              <span class="si">
                {#if s.status === "pending" || s.status === "streaming"}<span class="spinner"></span>{:else if s.status === "error"}<BayIcon name="alert" size={12} />{:else}<BayIcon name="check" size={12} />{/if}
              </span>
              <span class="st" title={s.text || toolLabel(s.tool)}>{s.text || toolLabel(s.tool)}</span>
            </li>
          {/each}
        </ul>
      {:else if b.kind === "run-end"}
        {@const r = runMap.get(b.runId)}
        {#if r}
          <div class="end">
            {#if r.status === "failed"}
              <!-- the agent's own reply usually says why; then just mark the end -->
              {#if session.chat.some((m) => m.run_id === r.id && m.role === "agent" && m.text.trim())}
                <span>Stopped{r.edits ? ` after ${r.edits} ${r.edits === 1 ? "edit" : "edits"}` : ""}.</span>
              {:else}
                <span class="bad">Stopped: {r.error || "something went wrong."}</span>
              {/if}
            {:else if r.status === "cancelled"}
              <span>Cancelled.</span>
            {:else if r.reverted_at}
              <span>Edits reverted{r.reverted_by ? ` by ${r.reverted_by.split("@")[0]}` : ""}.</span>
            {:else if r.edits > 0}
              <span>{r.edits} {r.edits === 1 ? "edit" : "edits"} to the timeline</span>
            {:else}
              <span>No edits</span>
            {/if}
            {#if canRevert(r)}
              <button class="qbtn sm" onclick={() => revert(r)} disabled={busyRun === r.id} title="Undo this run's changes that nobody has changed since">{busyRun === r.id ? "Reverting…" : "Revert"}</button>
            {/if}
            {#if runError[r.id]}<span class="bad">{runError[r.id]}</span>{/if}
          </div>
        {/if}
      {/if}
    {/each}

    {#if pending && !session.chat.some((m) => m.role === "user" && m.run_id === pending?.runId && pending?.runId)}
      <div class="msg user mine sending">
        <div class="by"><span class="who">You</span><span class="t">Sending…</span></div>
        <div class="text"><p>{pending.text}</p></div>
      </div>
    {/if}
  </div>

  <footer class="composer">
    {#if current}
      {@const run = current}
      <div class="run" role="status">
        <span class="spinner"></span>
        <span class="rl">
          {#if current.status === "queued"}
            Waiting{current.queue_position ? ` · ${current.queue_position} ahead` : ""}
          {:else}
            {runActivity(session.chat, current.id, current.status)}
          {/if}
          <small>{current.by.email.toLowerCase() === me.toLowerCase() ? "" : `Asked by ${current.by.name.split(" ")[0]} · `}{AGENT_MODELS[current.model]?.label.replace("Claude ", "") ?? current.model}{current.steps ? ` · ${current.steps} ${current.steps === 1 ? "step" : "steps"}` : ""}</small>
        </span>
        {#if canCancel(run)}<button class="qbtn sm" onclick={() => cancel(run)} disabled={busyRun === run.id}>Cancel</button>{/if}
      </div>
    {/if}
    {#if unavailable}<p class="note">{unavailable}</p>{/if}
    {#if error}<p class="note err" role="alert">{error}</p>{/if}
    <div class="box">
      <textarea
        bind:this={box}
        bind:value={prompt}
        use:autosize
        rows="1"
        placeholder={session.canEdit ? "Ask the agent to edit or explain…" : "Ask about this cut…"}
        aria-label="Message the agent"
        maxlength={AGENT_LIMITS.maxPromptChars}
        onkeydown={keydown}
      ></textarea>
      <button class="send" onclick={() => void send()} disabled={!prompt.trim() || sending} aria-label="Send" title="Send (Enter)">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
      </button>
    </div>
    <p class="hint">
      {#if session.canEdit}Enter to send, Shift+Enter for a new line.{:else}You can ask questions. Edits need editor access.{/if}
    </p>
  </footer>
</section>

<style>
  .agent {
    height: 100%;
    min-height: 0;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr) auto;
    background: var(--surface);
  }
  .ph {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 44px;
    padding: 0 8px 0 14px;
    border-bottom: 1px solid var(--line);
  }
  h2 {
    font-size: var(--t-md);
    font-weight: 620;
  }
  .model {
    position: relative;
    display: inline-flex;
    align-items: center;
    color: var(--text-2);
  }
  .model select {
    appearance: none;
    height: 26px;
    padding: 0 22px 0 8px;
    border-radius: 6px;
    border: 1px solid var(--line-strong);
    background: var(--raised);
    color: var(--text-2);
    font: inherit;
    font-size: var(--t-sm);
  }
  .model select:hover {
    color: var(--text);
  }
  .model :global(svg) {
    position: absolute;
    right: 7px;
    pointer-events: none;
  }
  .qbtn.sm {
    height: 26px;
    padding: 0 8px;
    font-size: var(--t-sm);
  }
  .thread {
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 14px 14px 18px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .intro {
    display: grid;
    gap: 12px;
    padding: 10px 2px;
  }
  .lead {
    color: var(--text-2);
    font-size: var(--t-base);
    line-height: 1.5;
  }
  .starters {
    display: grid;
    gap: 6px;
  }
  .starter {
    text-align: left;
    padding: 9px 11px;
    border-radius: 8px;
    border: 1px solid var(--line-strong);
    background: var(--raised);
    color: var(--text);
    font: inherit;
    font-size: var(--t-base);
    line-height: 1.35;
  }
  .starter:hover:not(:disabled) {
    background: var(--raised-2);
  }
  .msg {
    display: grid;
    gap: 6px;
    min-width: 0;
  }
  .by {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: var(--t-sm);
  }
  .who {
    font-weight: 600;
    color: var(--text);
  }
  .t {
    color: var(--text-3);
    font-size: var(--t-xs);
  }
  .text {
    font-size: var(--t-base);
    line-height: 1.5;
    color: var(--text);
    overflow-wrap: anywhere;
  }
  .text p {
    white-space: pre-wrap;
  }
  .text p + p {
    margin-top: 8px;
  }
  .text :global(code) {
    font-family: var(--font-mono);
    font-size: 0.92em;
    padding: 1px 4px;
    border-radius: 4px;
    background: var(--raised-2);
  }
  .user .text {
    padding: 8px 11px;
    border-radius: 10px;
    background: var(--raised-2);
    margin-left: 27px;
  }
  .bot .text {
    padding-left: 27px;
  }
  .sending {
    opacity: 0.6;
  }
  .caret {
    display: inline-block;
    width: 7px;
    height: 14px;
    margin-left: 2px;
    vertical-align: -2px;
    border-radius: 1px;
    background: var(--text-2);
  }
  @media (prefers-reduced-motion: no-preference) {
    .caret {
      animation: blink 1s steps(2) infinite;
    }
    @keyframes blink {
      50% {
        opacity: 0;
      }
    }
  }
  .steps {
    list-style: none;
    margin: -6px 0 0 27px;
    padding: 0;
    display: grid;
    gap: 2px;
  }
  .steps li {
    display: flex;
    align-items: center;
    gap: 7px;
    min-height: 22px;
    font-size: var(--t-sm);
    color: var(--text-2);
  }
  .steps li[data-status="error"] {
    color: #f3b3aa;
  }
  .si {
    width: 14px;
    display: grid;
    place-items: center;
    color: var(--text-3);
    flex: none;
  }
  .si :global(.spinner) {
    width: 11px;
    height: 11px;
  }
  .st {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .end {
    margin: -4px 0 0 27px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font-size: var(--t-sm);
    color: var(--text-3);
  }
  .bad {
    color: #f3b3aa;
  }
  .composer {
    display: grid;
    gap: 8px;
    padding: 10px 12px 12px;
    border-top: 1px solid var(--line);
  }
  .run {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 7px 8px 7px 10px;
    border-radius: 8px;
    background: var(--raised);
    font-size: var(--t-sm);
  }
  .run .spinner {
    width: 12px;
    height: 12px;
    flex: none;
  }
  .rl {
    flex: 1;
    min-width: 0;
    display: grid;
    color: var(--text);
  }
  .rl small {
    color: var(--text-3);
    font-size: var(--t-xs);
  }
  .box {
    position: relative;
    display: flex;
    align-items: flex-end;
    gap: 6px;
    padding: 6px 6px 6px 11px;
    border-radius: 10px;
    border: 1px solid var(--line-strong);
    background: var(--bg-sunken);
  }
  .box:focus-within {
    border-color: var(--accent-line);
  }
  textarea {
    flex: 1;
    min-width: 0;
    resize: none;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--t-base);
    line-height: 1.45;
    padding: 4px 0;
    max-height: 180px;
  }
  textarea::placeholder {
    color: var(--text-3);
  }
  .send {
    flex: none;
    width: 28px;
    height: 28px;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 7px;
    background: var(--accent);
    color: var(--text-on-accent);
  }
  .send:disabled {
    background: var(--raised-2);
    color: var(--text-3);
  }
  .hint {
    font-size: var(--t-xs);
    color: var(--text-3);
  }
</style>
