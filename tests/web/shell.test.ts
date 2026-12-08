/**
 * The web shell's pure logic: presence mapping (awareness -> people / the bay's list), media state
 * derivation (upload, processing, ready, failed), the agent thread blocks and chat text, the
 * activity feed, status words, and the MCP snippets.
 */
import { describe, expect, it } from "vitest";
import type { AgentRun, ChatMessage, JobState, LogEntry, Media, Render } from "../../shared/protocol";
import { activityRows } from "../../web/lib/activity";
import { activeRun, authorName, inlineHtml, paragraphs, runActivity, threadBlocks, toolLabel } from "../../web/lib/chat";
import { bytes, clockDuration, firstNameOf, frameSpec, presetLabel } from "../../web/lib/format";
import { mcpSnippets, MCP_URL } from "../../web/lib/mcp-snippets";
import { deriveMediaStatus, mediaStatusLine, playableUrl, splitUploadable } from "../../web/lib/media-state";
import { isCutAgent, participantsFrom, peerTitle, playheadTag, presenceEntries, selectionColors } from "../../web/lib/presence";
import { connectionChip, jobLine, renderFraction, renderLine, reusedLine, stepOf, visibleJobs } from "../../web/lib/status";

const state = (email: string, name: string, extra: Record<string, unknown> = {}, kind: "human" | "agent" = "human") => ({
  user: { email, name, picture: null, color: "#5B8DEF", kind },
  frame: 10,
  selection: [],
  playing: false,
  tool: null,
  view: "edit",
  at: 1000,
  ...extra,
});

describe("presence", () => {
  it("merges one person's tabs, keeps agents per run, me first", () => {
    const states: [number, unknown][] = [
      [1, state("alice@exowatt.com", "Alice Doe", { frame: 5 })],
      [2, state("bob@exowatt.com", "Bob Roe", { frame: 40, at: 2000 })],
      [3, state("bob@exowatt.com", "Bob Roe", { frame: 90, at: 3000 })],
      [4, state("agent@orb-cut-lite", "Orb Agent", { run_id: "r1", frame: 7 }, "agent")],
      [5, state("agent@orb-cut-lite", "Orb Agent", { run_id: "r2", frame: 8 }, "agent")],
      [6, { junk: true }],
    ];
    const people = participantsFrom(states, 1, "alice@exowatt.com");
    expect(people.map((p) => p.key)).toEqual(["alice@exowatt.com", "bob@exowatt.com", "agent@orb-cut-lite#r1", "agent@orb-cut-lite#r2"]);
    expect(people[0].me).toBe(true);
    const bob = people[1];
    expect(bob.frame).toBe(90); // the newest state wins
    expect(bob.clients).toBe(2);
  });

  it("my own client speaks for me even when another of my tabs is newer", () => {
    const people = participantsFrom(
      [
        [9, state("alice@exowatt.com", "Alice", { frame: 1, at: 5 })],
        [3, state("alice@exowatt.com", "Alice", { frame: 2, at: 99 })],
      ],
      9,
      "alice@exowatt.com",
    );
    expect(people).toHaveLength(1);
    expect(people[0].frame).toBe(1);
    expect(people[0].clients).toBe(2);
  });

  it("gives the bay everyone but me, with unique keys and kinds", () => {
    const people = participantsFrom(
      [
        [1, state("alice@exowatt.com", "Alice")],
        [2, state("bob@exowatt.com", "Bob")],
        [3, state("agent@orb-cut-lite", "Orb Agent", { run_id: "r1" }, "agent")],
        [4, state("agent@orb-cut-lite", "Orb Agent", { run_id: "r2" }, "agent")],
      ],
      1,
      "alice@exowatt.com",
    );
    const entries = presenceEntries(people);
    expect(entries.map((e) => e.email)).toEqual(["bob@exowatt.com", "agent@orb-cut-lite", "agent@orb-cut-lite#r2"]);
    expect(entries[1].kind).toBe("agent");
  });

  it("people's agents (MCP / CLI): one per key, labelled, never merged with their owner, mine in my bay", () => {
    const ext = (key: string, client: string | null, via: "mcp" | "cli", extra: Record<string, unknown> = {}) =>
      state("alice@exowatt.com", "Alice's agent", { agent: { owner: "Alice Doe", client, via, key }, tool: "editing", frame: 150, selection: ["c_b"], ...extra }, "agent");
    const states: [number, unknown][] = [
      [1, state("alice@exowatt.com", "Alice Doe")],
      [2, state("agent@orb-cut-lite", "Orb Agent", { run_id: "r1" }, "agent")],
      [2_000_000_001, ext("k1", "phi on my laptop", "mcp")],
      [2_000_000_002, ext("k2", null, "cli", { at: 2000 })],
      // a browser can't claim to be an agent (normalized as a person: no agent field)
      [5, state("mallory@exowatt.com", "Mallory", { agent: { owner: "x", client: "y", via: "mcp", key: "k9" } })],
    ];
    const people = participantsFrom(states, 1, "alice@exowatt.com");
    // me, people, then agents by name
    expect(people.map((p) => p.key)).toEqual(["alice@exowatt.com", "mallory@exowatt.com", "alice@exowatt.com#key:k1", "alice@exowatt.com#key:k2", "agent@orb-cut-lite#r1"]);
    expect(people.map((p) => p.label)).toEqual(["Alice Doe", "Mallory", "Alice's agent · phi on my laptop", "Alice's agent · via CLI", "Agent"]);
    expect(people.map((p) => isCutAgent(p))).toEqual([false, false, false, false, true]);
    expect(people[1].agent).toBeNull();
    const entries = presenceEntries(people);
    // my own agents stay in my bay (the bay drops entries with my email)
    expect(entries.map((e) => e.email)).toEqual(["mallory@exowatt.com", "alice@exowatt.com#agent:k1", "alice@exowatt.com#agent:k2", "agent@orb-cut-lite"]);
    expect(entries[1]).toMatchObject({ name: "Alice's agent · phi on my laptop", kind: "agent", tag: "AD agent", frame: 150, selection: ["c_b"] });
    expect(playheadTag(entries[1])).toBe("AD agent");
    expect(peerTitle(entries[1])).toBe("Alice's agent · phi on my laptop is here");
    expect(peerTitle(entries[3])).toBe("The agent is here");
    expect(peerTitle({ name: "Bob Roe", email: "bob@exowatt.com" })).toBe("Bob Roe is here");
  });

  it("tags playheads with initials, the agent as Agent", () => {
    expect(playheadTag({ name: "Bob Roe", email: "bob@exowatt.com" })).toBe("BR");
    expect(playheadTag({ name: "", email: "maya.ortiz@exowatt.com" })).toBe("MO");
    expect(playheadTag({ name: "Orb Agent", email: "agent@orb-cut-lite", kind: "agent" })).toBe("Agent");
  });

  it("maps others' selected clips to the first selector's colour", () => {
    const m = selectionColors([
      { email: "b@x", name: "Bob", color: "#111111", selection: ["c1", "c2"] },
      { email: "c@x", name: "Cy", color: "#222222", selection: ["c2"] },
    ]);
    expect(m.get("c1")).toEqual({ color: "#111111", names: ["Bob"] });
    expect(m.get("c2")).toEqual({ color: "#111111", names: ["Bob", "Cy"] });
    expect(m.has("c3")).toBe(false);
  });
});

const mediaRow = (p: Partial<Media> = {}): Media =>
  ({
    id: "m1",
    cut_id: "c1",
    name: "a.mp4",
    kind: "video",
    mime: "video/mp4",
    size: 1000,
    status: "ready",
    proxy_status: "ready",
    content_url: "/api/media/m1/content",
    proxy_url: "/api/media/m1/proxy",
    poster_url: null,
    peaks_url: null,
    duration_frames: 300,
    fps: 30,
    width: 1920,
    height: 1080,
    has_audio: true,
    created_by: "a@x",
    created_at: "2026-11-17T00:00:00Z",
    ...p,
  }) as Media;

describe("media state", () => {
  it("reads uploading with this tab's bytes, else waiting", () => {
    expect(deriveMediaStatus(mediaRow({ status: "uploading" }), { name: "a", loaded: 250, total: 1000 })).toEqual({ state: "downloading", bytes: 250, total: 1000, title: "Uploading" });
    expect(deriveMediaStatus(mediaRow({ status: "uploading" }))).toEqual({ state: "queued", title: "Uploading" });
    expect(mediaStatusLine(deriveMediaStatus(mediaRow({ status: "uploading" }), { name: "a", loaded: 420, total: 1000 }))).toBe("Uploading · 42%");
  });

  it("reads processing with the live job's progress", () => {
    const job: JobState = { id: "m1", kind: "media", label: "Making proxy", done: 30, total: 100, state: "running", at: 1 };
    const st = deriveMediaStatus(mediaRow({ status: "processing" }), null, job);
    expect(st).toEqual({ state: "downloading", bytes: 30, total: 100, title: "Processing" });
    expect(mediaStatusLine(st)).toBe("Processing · 30%");
    expect(mediaStatusLine(deriveMediaStatus(mediaRow({ status: "processing" })))).toBe("Processing");
  });

  it("reads failures (processing and upload) without a retry", () => {
    const f = deriveMediaStatus(mediaRow({ status: "failed", error: "no video stream" }));
    expect(f).toMatchObject({ state: "failed", reason: "no video stream", retryable: false, title: "Processing failed" });
    const u = deriveMediaStatus(mediaRow({ status: "uploading" }), { name: "a", loaded: 0, total: 9, error: "the connection dropped." });
    expect(u).toMatchObject({ state: "failed", title: "Upload failed" });
  });

  it("plays the proxy when ready, else the original, nothing before ready", () => {
    expect(playableUrl(mediaRow())).toBe("/api/media/m1/proxy");
    expect(playableUrl(mediaRow({ proxy_url: null }))).toBe("/api/media/m1/content");
    expect(playableUrl(mediaRow({ status: "processing" }))).toBeNull();
    expect(deriveMediaStatus(mediaRow())).toEqual({ state: "local", path: "/api/media/m1/proxy" });
    expect(deriveMediaStatus(undefined).state).toBe("unavailable");
  });

  it("splits files we can upload from the rest", () => {
    const r = splitUploadable([
      { name: "a.mov", type: "" },
      { name: "b.txt", type: "text/plain" },
      { name: "c", type: "audio/wav" },
    ]);
    expect(r.ok.map((f) => f.name)).toEqual(["a.mov", "c"]);
    expect(r.rejected).toEqual(["b.txt"]);
  });
});

const msg = (p: Partial<ChatMessage>): ChatMessage => ({ id: "x", role: "user", by: "a@x", name: "Alice", text: "", at: 1, run_id: null, status: "done", ...p });

describe("agent thread", () => {
  const chat: ChatMessage[] = [
    msg({ id: "u1", by: "alice@exowatt.com", name: "Alice", text: "Trim the intro", run_id: "r1" }),
    msg({ id: "a1", role: "agent", by: "agent@orb-cut-lite", name: "Orb Agent", text: "On it", run_id: "r1", status: "done" }),
    msg({ id: "t1", role: "tool", by: "agent@orb-cut-lite", name: "Orb Agent", text: "Looked at frame 240", run_id: "r1", tool: "look_at_frames" }),
    msg({ id: "t2", role: "tool", by: "agent@orb-cut-lite", name: "Orb Agent", text: "", run_id: "r1", tool: "cut.trim_clip", status: "pending" }),
    msg({ id: "u2", by: "bob@exowatt.com", name: "Bob", text: "Thanks", run_id: "r2" }),
  ];

  it("folds consecutive tool steps of a run and marks my messages", () => {
    const b = threadBlocks(chat, { me: "Alice@exowatt.com" });
    expect(b.map((x) => x.kind)).toEqual(["user", "agent", "tools", "user"]);
    expect(b[0].kind === "user" && b[0].mine).toBe(true);
    expect(b[3].kind === "user" && b[3].mine).toBe(false);
    expect(b[2].kind === "tools" && b[2].steps.map((s) => s.id)).toEqual(["t1", "t2"]);
  });

  it("puts a finished run's outcome after its last block", () => {
    const runs = new Map<string, Pick<AgentRun, "status">>([
      ["r1", { status: "done" }],
      ["r2", { status: "running" }],
    ]);
    const b = threadBlocks(chat, { me: "alice@exowatt.com", runs });
    expect(b.map((x) => x.kind)).toEqual(["user", "agent", "tools", "run-end", "user"]);
  });

  it("says what the active run is doing", () => {
    expect(runActivity(chat, "r1", "running")).toBe("Trim clip");
    expect(runActivity(chat, "r1", "queued")).toBe("Waiting to start");
    expect(runActivity([msg({ role: "agent", run_id: "r9", status: "streaming" })], "r9", "running")).toBe("Writing a reply");
    expect(runActivity([], "r9", "running")).toBe("Thinking");
    expect(toolLabel("look_at_frames")).toBe("Look at frames");
  });

  it("picks the newest active run", () => {
    const r = (id: string, status: AgentRun["status"], created_at: string) => ({ id, status, created_at });
    expect(activeRun([r("a", "done", "3"), r("b", "queued", "2"), r("c", "running", "1")])?.id).toBe("b");
    expect(activeRun([r("a", "done", "3")])).toBeNull();
  });

  it("formats chat text safely", () => {
    expect(inlineHtml("<b>x</b> `cut` **bold**")).toBe("&lt;b&gt;x&lt;/b&gt; <code>cut</code> <strong>bold</strong>");
    expect(paragraphs("one\r\n\r\n\n two \nlines\n\n")).toEqual(["one", "two \nlines"]);
    expect(authorName(msg({ role: "agent", name: "agent@orb-cut-lite", by: "agent@orb-cut-lite" }))).toBe("Orb Agent");
    expect(authorName(msg({ name: "", by: "maya@exowatt.com" }))).toBe("maya");
  });
});

describe("activity", () => {
  const e = (id: string, by: string, summary: string, at: number, extra: Partial<LogEntry> = {}): LogEntry => ({ id, by, name: by.split("@")[0], summary, at, kind: "human", ...extra });

  it("is newest first and folds repeats by the same person within a minute", () => {
    const rows = activityRows([e("1", "a@x", "moved a clip", 1000), e("2", "a@x", "moved a clip", 20_000), e("3", "b@x", "trimmed Intro", 30_000), e("4", "a@x", "moved a clip", 40_000)]);
    expect(rows.map((r) => [r.id, r.count])).toEqual([
      ["4", 1],
      ["3", 1],
      ["2", 2],
    ]);
  });

  it("keeps agent runs apart and caps the list", () => {
    const rows = activityRows(
      [e("1", "agent@orb-cut-lite", "added a title", 1, { kind: "agent", run_id: "r1", on_behalf_of: "a@x" }), e("2", "agent@orb-cut-lite", "added a title", 2, { kind: "agent", run_id: "r2" })],
      { limit: 1 },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "2", kind: "agent", run_id: "r2" });
  });
});

describe("status words", () => {
  it("one chip for connection and save state", () => {
    const base = { status: "ready", saveState: "saved" as const, canEdit: true, synced: true };
    expect(connectionChip(base).label).toBe("Saved");
    expect(connectionChip({ ...base, dirty: true }).label).toBe("Saving…");
    expect(connectionChip({ ...base, canEdit: false }).label).toBe("View only");
    expect(connectionChip({ ...base, status: "offline" }).label).toBe("Offline");
    expect(connectionChip({ ...base, synced: false, status: "connecting" }).label).toBe("Connecting…");
    expect(connectionChip({ ...base, status: "denied" }).tone).toBe("error");
    expect(connectionChip({ ...base, status: "closed", reason: "That change is too large" })).toMatchObject({ label: "Not saved", tone: "error", title: "That change is too large" });
  });

  it("a finished incremental export says how many frames it reused", () => {
    expect(reusedLine({ status: "ready", reused_frames: 1116, duration_frames: 1236 })).toBe("1116 of 1236 frames reused");
    expect(reusedLine({ status: "ready", reused_frames: 0, duration_frames: 1236 })).toBeNull();
    expect(reusedLine({ status: "ready", reused_frames: null, duration_frames: 1236 })).toBeNull();
    expect(reusedLine({ status: "ready", duration_frames: 1236 })).toBeNull();
    expect(reusedLine({ status: "rendering", reused_frames: 100, duration_frames: 1236 })).toBeNull();
    expect(reusedLine({ status: "ready", reused_frames: 100, duration_frames: null })).toBeNull();
  });

  it("render progress: live job first, then the row's steps", () => {
    const r = { status: "rendering" as const, progress: { step: 2, steps: 4, label: "Encoding", done: 50, total: 100, unit: "frames" as const }, error: null };
    expect(renderFraction(r)).toBeCloseTo(0.375);
    expect(renderFraction(r, { done: 9, total: 10, label: "Rendering" })).toBeCloseTo((1 + 0.9) / 4);
    expect(renderFraction(r, { done: 3, total: 20, label: "Rendering final · 2 of 3 · Rendering" })).toBeCloseTo((1 + 0.15) / 3);
    expect(renderFraction({ status: "rendering", progress: null }, { done: 1, total: 4, label: "Rendering" })).toBeCloseTo(0.25);
    expect(renderFraction({ status: "ready", progress: null })).toBe(1);
    expect(renderFraction({ status: "queued", progress: null })).toBeNull();
    expect(renderLine(r)).toBe("Rendering · 2 of 4 · Encoding");
    expect(renderLine({ status: "failed", progress: null, error: "ffmpeg died" } as Pick<Render, "status" | "progress" | "error">)).toBe("Failed: ffmpeg died");
  });

  it("reads the step from a job label", () => {
    expect(stepOf("Rendering final · 2 of 3 · Encoding")).toEqual({ step: 2, steps: 3 });
    expect(stepOf("Making proxy")).toBeNull();
    expect(stepOf("5 of 3")).toBeNull();
  });

  it("top bar jobs: running renders only", () => {
    const j = (id: string, kind: JobState["kind"], state: JobState["state"]): JobState => ({ id, kind, label: "Rendering preview", done: 1, total: 4, state, at: 1 });
    expect(visibleJobs([j("a", "render", "running"), j("b", "media", "running"), j("c", "render", "done")]).map((x) => x.id)).toEqual(["a"]);
    expect(jobLine(j("a", "render", "running"))).toBe("Rendering preview · 25%");
    expect(jobLine(j("a", "render", "queued"))).toBe("Rendering preview · waiting");
    expect(jobLine({ label: "Rendering final · 2 of 4 · Encoding", done: 5, total: 10, state: "running" })).toBe("Rendering final · 37%");
  });
});

describe("format", () => {
  it("durations, sizes, names", () => {
    expect(clockDuration(30 * 65, 30)).toBe("1:05");
    expect(clockDuration(30 * 3723, 30)).toBe("1:02:03");
    expect(clockDuration(null, 30)).toBeNull();
    expect(bytes(1536)).toBe("1.5 KB");
    expect(bytes(5 * 1024 * 1024 * 1024)).toBe("5.0 GB");
    expect(frameSpec(1920, 1080, 29.97)).toBe("1920×1080 · 29.97 fps");
    expect(firstNameOf("", "maya.ortiz@exowatt.com")).toBe("Maya");
    expect(firstNameOf("Bob Roe", "b@x")).toBe("Bob");
    expect([presetLabel("preview"), presetLabel("final"), presetLabel("master"), presetLabel(null)]).toEqual(["Preview", "Final", "Master", "Preview"]);
  });
});

describe("mcp snippets", () => {
  it("point phi and Claude Code at the production /mcp with the key", () => {
    const s = mcpSnippets("ocl_secret123");
    expect(MCP_URL).toBe("https://orb-cut-lite.apps.exowatt.com/mcp");
    expect(s.find((x) => x.id === "phi")!.code).toContain(`phi mcp add orb-cut-lite --url ${MCP_URL}`);
    expect(s.find((x) => x.id === "phi")!.code).toContain("ORB_CUT_LITE_KEY=ocl_secret123");
    expect(s.find((x) => x.id === "claude")!.code).toContain('--header "Authorization: Bearer ocl_secret123"');
    const json = JSON.parse(s.find((x) => x.id === "json")!.code);
    expect(json.mcpServers["orb-cut-lite"]).toEqual({ type: "http", url: MCP_URL, headers: { Authorization: "Bearer ${ORB_CUT_LITE_KEY}" } });
    expect(mcpSnippets().find((x) => x.id === "claude")!.code).toContain("ocl_your_key");
  });
});
