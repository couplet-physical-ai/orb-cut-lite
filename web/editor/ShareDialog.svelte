<script lang="ts">
  /**
   * Share: add people (name or email, with suggestions from /api/people), their roles (the owner
   * changes or removes anyone; editors add new people), general access (owner), copy link.
   */
  import { onMount } from "svelte";
  import { colorFor, type Cut, type GeneralAccess, type Member, type Person, type Role } from "../../shared/protocol";
  import Dialog from "../components/Dialog.svelte";
  import PersonAvatar from "../components/PersonAvatar.svelte";
  import BayIcon from "../cut/bay/BayIcon.svelte";
  import { api, ApiFailure } from "../lib/api";
  import type { YjsCutSession } from "../lib/session.svelte";

  let { session, onclose }: { session: YjsCutSession; onclose: () => void } = $props();

  const ACCESS: { id: GeneralAccess; label: string; sub: string }[] = [
    { id: "edit", label: "Anyone at Exowatt can edit", sub: "Everyone signed in can open and edit it." },
    { id: "view", label: "Anyone at Exowatt can view", sub: "Everyone signed in can watch it; editing needs a role." },
    { id: "none", label: "Only people added", sub: "Nobody else can open it." },
  ];
  const ROLE_LABEL: Record<Role, string> = { owner: "Owner", editor: "Can edit", viewer: "Can view" };

  const row = $derived(session.row);
  const isOwner = $derived(session.isOwner);
  const canAdd = $derived(session.myRole === "owner" || session.myRole === "editor");
  let members = $state<Member[]>([]);
  let error = $state<string | null>(null);
  let busy = $state<string | null>(null);
  let copied = $state(false);
  let linkText = $state<string | null>(null);
  /** a pending ownership hand-over, confirmed inline */
  let confirmOwner = $state<Member | null>(null);

  // add-people field
  let q = $state("");
  let addRole = $state<Role>("editor");
  let hits = $state<Person[]>([]);
  let open = $state(false);
  let active = $state(-1);
  let input: HTMLInputElement | undefined = $state();

  onMount(() => {
    members = session.row.members;
    void reloadMembers();
  });

  async function reloadMembers() {
    try {
      const list = await api("GET /api/cuts/:id/members", { params: { id: session.cutId } });
      setMembers(list);
    } catch {
      /* keep the cut row's list */
    }
  }

  function setMembers(list: Member[]) {
    members = list;
    session.setRow({ ...session.row, members: list, member_count: list.length } as Cut);
  }

  const memberSet = $derived(new Set(members.map((m) => m.email.toLowerCase())));

  // suggestions, debounced
  let timer: ReturnType<typeof setTimeout> | null = null;
  let qseq = 0;
  $effect(() => {
    const text = q.trim();
    if (timer) clearTimeout(timer);
    if (!open) return;
    timer = setTimeout(async () => {
      const n = ++qseq;
      try {
        const list = await api("GET /api/people", { query: { q: text } });
        if (n !== qseq) return;
        hits = list.filter((p) => !memberSet.has(p.email.toLowerCase())).slice(0, 8);
        active = hits.length ? 0 : -1;
      } catch {
        if (n === qseq) hits = [];
      }
    }, 160);
  });

  const typedEmail = $derived(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q.trim()) ? q.trim().toLowerCase() : null);

  async function add(email: string) {
    if (!email || busy) return;
    busy = "add";
    error = null;
    try {
      const list = await api("PUT /api/cuts/:id/members", { params: { id: session.cutId }, body: { email, role: addRole } });
      setMembers(list);
      q = "";
      hits = [];
      open = false;
    } catch (err) {
      error = err instanceof ApiFailure ? (err.notImplemented ? "Sharing isn't available yet." : err.detail) : "Couldn't add them. Check your connection.";
    } finally {
      busy = null;
      input?.focus();
    }
  }

  function keydown(e: KeyboardEvent) {
    if (e.key === "ArrowDown" && hits.length) {
      e.preventDefault();
      open = true;
      active = (active + 1) % hits.length;
    } else if (e.key === "ArrowUp" && hits.length) {
      e.preventDefault();
      active = (active - 1 + hits.length) % hits.length;
    } else if (e.key === "Enter") {
      e.preventDefault();
      const pick = open && active >= 0 ? hits[active] : null;
      if (pick) void add(pick.email);
      else if (typedEmail) void add(typedEmail);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      open = false;
    }
  }

  async function setRole(m: Member, value: string) {
    if (value === m.role) return;
    if (value === "remove") return remove(m);
    if (value === "owner" && confirmOwner?.email !== m.email) {
      confirmOwner = m;
      members = [...members];
      return;
    }
    confirmOwner = null;
    busy = m.email;
    error = null;
    try {
      const list = await api("PUT /api/cuts/:id/members", { params: { id: session.cutId }, body: { email: m.email, role: value as Role } });
      setMembers(list);
      if (value === "owner") {
        // ownership moved: re-read the cut (my role changed)
        const cut = await api("GET /api/cuts/:id", { params: { id: session.cutId } });
        session.setRow(cut);
      }
    } catch (err) {
      error = err instanceof ApiFailure ? err.detail : "Couldn't change the role.";
      members = [...members];
    } finally {
      busy = null;
    }
  }

  async function remove(m: Member) {
    busy = m.email;
    error = null;
    try {
      await api("DELETE /api/cuts/:id/members/:email", { params: { id: session.cutId, email: m.email } });
      setMembers(members.filter((x) => x.email !== m.email));
    } catch (err) {
      error = err instanceof ApiFailure ? err.detail : "Couldn't remove them.";
      members = [...members];
    } finally {
      busy = null;
    }
  }

  async function setAccess(a: GeneralAccess) {
    if (a === row.general_access) return;
    busy = "access";
    error = null;
    try {
      const cut = await api("PATCH /api/cuts/:id", { params: { id: session.cutId }, body: { general_access: a } });
      session.setRow(cut);
    } catch (err) {
      error = err instanceof ApiFailure ? err.detail : "Couldn't change who can open it.";
    } finally {
      busy = null;
    }
  }

  async function copyLink() {
    const url = `${location.origin}/c/${session.cutId}`;
    try {
      await navigator.clipboard.writeText(url);
      copied = true;
      setTimeout(() => (copied = false), 1600);
    } catch {
      linkText = url;
    }
  }

  const me = $derived(session.me?.email.toLowerCase() ?? "");
  const accessInfo = $derived(ACCESS.find((a) => a.id === row.general_access) ?? ACCESS[2]);
</script>

<Dialog title="Share “{session.cut?.name ?? 'cut'}”" width={540} {onclose}>
  <section class="add" aria-label="Add people">
    {#if canAdd}
      <div class="addrow">
        <div class="combo">
          <input
            bind:this={input}
            class="input"
            bind:value={q}
            placeholder="Add people by name or email"
            aria-label="Add people by name or email"
            role="combobox"
            aria-expanded={open && hits.length > 0}
            aria-controls="share-hits"
            aria-autocomplete="list"
            autocomplete="off"
            onfocus={() => (open = true)}
            oninput={() => (open = true)}
            onblur={() => setTimeout(() => (open = false), 150)}
            onkeydown={keydown}
          />
          {#if open && hits.length}
            <ul class="hits" id="share-hits" role="listbox">
              {#each hits as h, i (h.email)}
                <li role="option" aria-selected={i === active}>
                  <button type="button" class:on={i === active} onmousedown={(e) => e.preventDefault()} onclick={() => add(h.email)}>
                    <PersonAvatar email={h.email} name={h.name} picture={h.picture} color={colorFor(h.email)} size={24} ring={false} />
                    <span class="pn"><b>{h.name}</b><small>{h.email}</small></span>
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        </div>
        <select class="input role" bind:value={addRole} aria-label="Their role">
          <option value="editor">Can edit</option>
          <option value="viewer">Can view</option>
        </select>
        <button class="btn primary" disabled={!typedEmail && !(open && active >= 0 && hits[active]) || busy === "add"} onclick={() => (open && active >= 0 && hits[active] ? add(hits[active].email) : typedEmail && add(typedEmail))}>Add</button>
      </div>
    {:else}
      <p class="note">You can view this cut. Ask the owner or an editor to add people.</p>
    {/if}
  </section>

  <section aria-label="People with access">
    <h3 class="section-label">People with access</h3>
    <ul class="people">
      {#each members as m (m.email)}
        <li>
          <PersonAvatar email={m.email} name={m.name} picture={m.picture} color={colorFor(m.email)} size={30} ring={false} />
          <span class="pn"><b>{m.name}{m.email.toLowerCase() === me ? " (you)" : ""}</b><small>{m.email}</small></span>
          {#if isOwner && m.role !== "owner"}
            <select class="rsel" value={m.role} disabled={busy === m.email} aria-label="Role of {m.name}" onchange={(e) => setRole(m, (e.currentTarget as HTMLSelectElement).value)}>
              <option value="editor">Can edit</option>
              <option value="viewer">Can view</option>
              <option value="owner">Make owner</option>
              <option value="remove">Remove</option>
            </select>
          {:else if !isOwner && m.email.toLowerCase() === me && m.role !== "owner"}
            <select class="rsel" value={m.role} disabled={busy === m.email} aria-label="Your role" onchange={(e) => setRole(m, (e.currentTarget as HTMLSelectElement).value)}>
              <option value={m.role}>{ROLE_LABEL[m.role]}</option>
              <option value="remove">Leave</option>
            </select>
          {:else}
            <span class="rtext">{ROLE_LABEL[m.role]}</span>
          {/if}
        </li>
      {/each}
    </ul>
  </section>

  <section aria-label="General access">
    <h3 class="section-label">General access</h3>
    <div class="access">
      <span class="ai"><BayIcon name={row.general_access === "none" ? "lock" : "eye"} size={15} /></span>
      {#if isOwner}
        <div class="aw">
          <select class="aselect" value={row.general_access} disabled={busy === "access"} aria-label="General access" onchange={(e) => setAccess((e.currentTarget as HTMLSelectElement).value as GeneralAccess)}>
            {#each ACCESS as a (a.id)}<option value={a.id}>{a.label}</option>{/each}
          </select>
          <small>{accessInfo.sub}</small>
        </div>
      {:else}
        <div class="aw"><b>{accessInfo.label}</b><small>{accessInfo.sub} Only the owner changes this.</small></div>
      {/if}
    </div>
  </section>

  {#if confirmOwner}
    {@const m = confirmOwner}
    <div class="note confirm" role="alertdialog" aria-label="Hand over ownership">
      <span>Make {m.name || m.email} the owner? You become an editor and they manage sharing.</span>
      <span class="spacer"></span>
      <button class="btn sm ghost" onclick={() => (confirmOwner = null)}>Cancel</button>
      <button class="btn sm" onclick={() => setRole(m, "owner")}>Make owner</button>
    </div>
  {/if}
  {#if linkText}<input class="input" readonly value={linkText} aria-label="Link to this cut" onfocus={(e) => (e.currentTarget as HTMLInputElement).select()} />{/if}
  {#if error}<p class="note err" role="alert">{error}</p>{/if}

  {#snippet footer(close)}
    <button class="btn" onclick={copyLink}><BayIcon name={copied ? "check" : "link"} size={14} />{copied ? "Link copied" : "Copy link"}</button>
    <span class="spacer"></span>
    <button class="btn primary" onclick={close}>Done</button>
  {/snippet}
</Dialog>

<style>
  .addrow {
    display: flex;
    gap: 8px;
  }
  .combo {
    position: relative;
    flex: 1;
    min-width: 0;
  }
  .combo .input {
    width: 100%;
  }
  .role {
    width: 112px;
    flex: none;
  }
  .hits {
    position: absolute;
    z-index: 5;
    top: calc(100% + 4px);
    left: 0;
    right: 0;
    list-style: none;
    margin: 0;
    padding: 4px;
    border-radius: 10px;
    border: 1px solid var(--line-strong);
    background: var(--raised-2);
    box-shadow: var(--shadow-pop);
    max-height: 260px;
    overflow-y: auto;
  }
  .hits button {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 8px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text);
    text-align: left;
    font: inherit;
  }
  .hits button.on,
  .hits button:hover {
    background: var(--raised-3);
  }
  .pn {
    flex: 1;
    min-width: 0;
    display: grid;
    line-height: 1.3;
  }
  .pn b {
    font-weight: 560;
    font-size: var(--t-base);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pn small {
    color: var(--text-3);
    font-size: var(--t-xs);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .people {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 4px;
  }
  .people li {
    display: flex;
    align-items: center;
    gap: 11px;
    min-height: 44px;
  }
  .rsel,
  .aselect {
    height: 30px;
    padding: 0 8px;
    border-radius: 7px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-2);
    font: inherit;
    font-size: var(--t-sm);
  }
  .rsel:hover:not(:disabled),
  .aselect:hover:not(:disabled) {
    background: var(--raised-2);
    color: var(--text);
  }
  .rsel:focus-visible,
  .aselect:focus-visible {
    border-color: var(--accent-line);
    outline: none;
  }
  .rtext {
    font-size: var(--t-sm);
    color: var(--text-3);
    padding: 0 8px;
  }
  .access {
    display: flex;
    align-items: flex-start;
    gap: 11px;
  }
  .ai {
    width: 30px;
    height: 30px;
    flex: none;
    display: grid;
    place-items: center;
    border-radius: 50%;
    background: var(--raised-2);
    color: var(--text-2);
  }
  .aw {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .aw .aselect {
    justify-self: start;
    margin-left: -8px;
    color: var(--text);
    font-weight: 560;
    font-size: var(--t-base);
  }
  .aw b {
    font-weight: 560;
    font-size: var(--t-base);
    line-height: 30px;
  }
  .confirm {
    align-items: center;
    flex-wrap: wrap;
  }
  .aw small {
    color: var(--text-3);
    font-size: var(--t-xs);
  }
</style>
