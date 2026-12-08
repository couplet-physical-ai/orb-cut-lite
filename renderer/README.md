# renderer: the Orb Cut renderer for Orb Cut Lite

The frame-exact Orb Cut renderer (`orb/cut` from `Exowatt-ExoDyne/orb` @ `e9a73570b4c3`, see
[VENDORED.md](VENDORED.md)) plus a CLI the Node server calls. One process per job: spawn it, read
JSON lines from its stdout, kill it with SIGTERM to cancel.

```sh
PYTHONPATH=renderer python3 -m cutrender <command> [options]
```

Needs Python ≥ 3.11 (stdlib only), ffmpeg + ffprobe with libx264 (5.1 or newer; Debian trixie's 7.1.5,
the server's, Debian bookworm's 5.1 and Homebrew's 9.0 are tested), and optionally Pillow (titles are drawn with Pillow when
it imports, else with ffmpeg's `drawtext`, else left out with a `warning` event). Fonts: titles
are drawn in Inter, the editor preview's font, from `renderer/fonts` (Inter Display 4.1: SemiBold
for the title, Medium for the subtitle, OFL; shipped with the repo and the release tarball, so no
system font is needed anywhere); `ORB_RENDER_MEMORY_MB` is a render's memory budget (default 900; see
[Memory](#memory-cut-lite)); `ORB_TITLE_FONT_DIR=/dir` uses that directory's
`InterDisplay-SemiBold.ttf` / `InterDisplay-Medium.ttf` first. Only when neither has them: Helvetica Neue on a Mac, else Inter / Noto
Sans / Liberation Sans / DejaVu Sans (`fonts-dejavu-core` on the server). `ORB_FFMPEG=/path/to/ffmpeg` picks the ffmpeg (ffprobe is taken from beside it), else
`ffmpeg` on `PATH`, else Homebrew's.

## Layers and titles (what a frame shows)

- Visual clips are layers, bottom track first, over `background`; `fit` (contain / cover / fill)
  fits a picture to the frame.
- `clip.transform = {x, y, scale}` (optional; absent or null = the full frame, exactly as
  upstream): the fitted layer (a solid: the full frame; a title: its block) is scaled by `scale`
  (0.05–4) about its centre and its centre put at `(x * width, y * height)` (x, y in 0–1; defaults
  0.5, 0.5, 1). Opacity, fades and transitions apply as before.
- Titles: `style.size` is pixels at 1080 lines (64 by default; a 720-line frame draws 2/3 of it);
  the layout (wrap, line heights, padding, the lower third at 6 % / 86 %, `top` at 8 %) is
  `titles.layout()`, the same as the editor's preview (shared/model/transform.ts `titleLayout`). A
  lower third has a `rgba(0,0,0,.5)` box behind both lines unless `style.bg` says otherwise; on a
  letterbox bar (black) that box can't be seen. With a transform, the block (the box rectangle) is
  centred at x/y and scaled; `align` still picks the look.
- `scripts/title-metrics.py` regenerates `cutrender/metrics.py` (the bundled fonts' widths, used
  by the drawtext fallback), shared/model/title-metrics.ts and `tests/fixtures/title-layouts.json`
  after a font change (`--check` says whether they are current; needs Pillow with raqm).

## Output protocol (all commands)

- **stdout** is JSON only: one compact object (or, for `check`, one array) per line, UTF-8,
  flushed per line. Parse every line with `JSON.parse`.
- **stderr** is for humans: argparse usage errors and, for unexpected crashes, a Python
  traceback. Never parse it; log it.
- **The last stdout line** is the result: `{"event": "done", ...}`, the `probe` object, the
  `check` array, or `{"event": "error", "message": "...", ...}`.
- **Exit codes**: `0` success; `1` an error (an `error` event was printed; `check` also exits 1
  when the document has problems); `2` bad command-line usage (argparse, message on stderr, no
  JSON); `130` cancelled.
- **Events before the last line** (render, proxy): `progress` and `warning`.

```json
{"event":"progress","label":"Rendering","done":41,"total":85,"unit":"frames","step":2,"steps":2}
{"event":"warning","message":"frames 60-80: a source ended early; holding its last frame"}
{"event":"error","message":"the timeline uses media that is missing (not in the media table: m_blue)"}
{"event":"error","message":"not a valid orb-cut/1 document: doc.fps: ...","problems":["doc.fps: must be ..."]}
{"event":"error","message":"cancelled","cancelled":true}
```

`progress` always has exactly the keys `event, label, done, total, unit, step, steps`. `step` is
1-based, `steps` is the number of steps of this job, `done <= total` (when `total > 0`), and `done` never goes back
within a step. At most one event per 0.2 s per step, plus each step's first and last. A
document error carries `problems` (the same strings `check` prints).

### Cancelling

Send **SIGTERM** (or SIGINT) to the process. It stops between frames, kills every ffmpeg child it
started (at the latest 1 s after the signal), removes everything it was writing (the render's
staging directory and its `.part` files; an existing file at `--out` is left untouched until a
render succeeds, because outputs are moved into place only at the end), prints
`{"event":"error","message":"cancelled","cancelled":true}` and exits **130**. Typically within
1-2 s. If stdout is closed under it (the reader went away), it cancels the same way.

## The media table (`--media MEDIA.json`)

A JSON object from media id (the doc's `clip.media`) to a file path, or to an object with a path
and what the server already knows (saves a probe per file):

```json
{
  "m_k3j9x0a1bz": "/srv/media/abc123",
  "m_p0q9r8s7t6": {"path": "/srv/media/def456", "kind": "video", "has_audio": true},
  "m_still": {"path": "/srv/media/ghi789", "kind": "image"}
}
```

- `kind` is `video`, `image` or `audio`; `has_audio` / `has_video` booleans. Anything missing is
  probed. `sha256` (cut-lite, 64 hex digits): the file's content hash, its identity in the chunk
  cache's keys (else its path, size and modification time). Extra keys are ignored. Paths may be relative to MEDIA.json's folder; absolute is best.
- Files do not need an extension (uploads stored by id are fine).
- `render` needs the media of every clip on a visible track that overlaps the rendered range (the
  whole sequence, a `--chapter` or `--start/--end`: media used only outside a partial range is never
  opened, cut-lite); `frame` only those of the clips that cover the requested frame. A missing id or
  file is one `error` naming each media with its clips and the reason, e.g. `the renderer was not
  given the media of 2 clips in frames 25-65 (media “red.mp4” (m_red) used by clip “c1” (c1): not in
  the media table; …)`. An entry may carry `name` (the file name) for these messages.
- `--media` may be left out when the document only has generator clips (titles, solids).

**Units.** Timeline positions and a clip's `in`/`out` are frames at the **document's** fps (a
clip shows source time `(in + (t - start) × speed) / doc.fps`). `probe`'s `duration_frames` is at
the **media's** own fps; to get the longest `out` a media allows in a cut, use
`floor(duration_seconds × doc.fps)`.

## Commands

### `render`

```sh
python3 -m cutrender render --doc DOC.json --media MEDIA.json --out OUT.mp4 \
    [--preset preview|final|master] [--chapter C | --start F --end F] [--manifest OUT.cut.json] \
    [--title T] [--cut-id ID] [--doc-version N] [--chunk-cache DIR]
```

Renders the `orb-cut/1` document to a frame-exact MP4 and its manifest (`docs/cut.md#rendering` in
orb is the full contract):

- **preview** (default): at most 960 wide, x264 `veryfast` CRF 28, AAC 128k. **final**: the
  document's size, x264 `medium` CRF 20, AAC 192k. **master** (cut-lite): the document's size and
  fps at upload quality, for X or YouTube (which re-encode what they get, so the more bits the
  better): x264 `slow` CRF 15, AAC 320k. All: H.264 High yuv420p BT.709 (tagged), a closed GOP of
  at most 0.5 s plus a keyframe at every chapter/scene start, a VBV cap (buffer 2× maxrate), AAC
  48 kHz stereo, `+faststart`, constant frame rate = `doc.fps`. Width and height are even.
- **The VBV cap**: preview and final (for watching over a shared link): 6 Mbps at 1080p30 scaled by
  the pixel rate (width × height × fps), clamped 4–20 Mbps. master: 20 Mbps at 1080p30 scaled by the
  **square root** of the pixel rate, clamped 10–100 Mbps: 1080p30 20, 1080p60 28, 1440p60 38, 4K30
  40, 4K60 57 Mbps (YouTube's own upload recommendations grow about that way; a linear scale would
  give 4K60 160 Mbps). master is `slow`, not `medium`: at 4K it holds about 50 MiB more (5 reference
  frames, not 3) and takes about 1.3-1.6x as long, which an upload master can afford.
- **Exactly the frames of the range**: frame *n* of the MP4 is timeline frame *start + n*. The
  range is the whole sequence (0 to the last clip end on a visible track), or `--chapter C` (id,
  name, or 1-based number: its first scene's start to its last scene's end), or `--start F`
  (default 0) / `--end F` (exclusive, default the sequence's end, clamped to it). `--chapter` and
  `--start/--end` are exclusive. A range with no frames is an error.
- **MP4 chapters**: one per document chapter in the range (else one per scene), named.
- `--doc -` reads the document from stdin.
- `--manifest` defaults to OUT with its extension replaced by `.cut.json` (`cut.mp4` →
  `cut.cut.json`). `--cut-id` / `--doc-version` go into the manifest's `cut` / `doc_version`.
  `--title` is the MP4 title metadata (default OUT's file name without extension).
- `--chunk-cache DIR` (cut-lite): incremental export. The picture's encoded chunks are kept in DIR
  and a later render reuses every chunk whose content did not change ([Incremental
  export](#incremental-export-cut-lite)). Without it every chunk is rendered (and none kept).
- Parent directories are created. Nothing appears at `--out` until the render has fully
  succeeded (it renders into a hidden `.<OUT name>.<pid>.cutrender/` directory beside OUT and
  moves the MP4 and the manifest into place at the end).

Progress steps: **Mixing audio** (`unit: "permille"`, total 1000; only when some clip with sound
is on an audible track) then **Rendering** (`unit: "frames"`, total = the range's frames). The
first event of the first step has `done: 0`; the last Rendering event has `done == total`.

```json
{"event":"progress","label":"Mixing audio","done":0,"total":1000,"unit":"permille","step":1,"steps":2}
{"event":"progress","label":"Mixing audio","done":1000,"total":1000,"unit":"permille","step":1,"steps":2}
{"event":"progress","label":"Rendering","done":31,"total":85,"unit":"frames","step":2,"steps":2}
{"event":"progress","label":"Rendering","done":85,"total":85,"unit":"frames","step":2,"steps":2}
{"event":"done","path":"/abs/OUT.mp4","manifest":"/abs/OUT.cut.json","frames":85,"width":1920,"height":1080,
 "fps":30,"seconds":4.2,"preset":"final","range":[0,85],"chapters":2,"scenes":3,
 "rendered_frames":25,"reused_frames":60,"chunks":3,"chunks_reused":2,
 "timings":{"prepare":0.01,"audio":0.05,"video":1.9,"finish":0.3},"mastering":null}
```

`done`: `path` and `manifest` are absolute paths; `frames` the frame count; `width`/`height` the
output size; `fps` the document's fps (as in the doc: a number); `seconds` the wall time;
`range` `[start, end)` in timeline frames; `chapters`/`scenes` the manifest's counts;
`audio_levels` (cut-lite) the measured loudness of the output's mix, as `levels` reports it
(`null` when the output has no audio). cut-lite: `rendered_frames` + `reused_frames` = `frames`
(reused: taken from `--chunk-cache`, or the same as an earlier chunk of this render); `chunks` /
`chunks_reused` the picture's chunks; `timings` the seconds of each stage. Progress counts reused
frames as done from the start (`done` never goes back).

`mastering` (cut-lite, 0.4.1) is `null` unless the document has a master loudness target
(`loudness`, below); then it says what mastering did: `{target_lufs, ceiling_db, input_lufs,
input_true_peak_db, mode, gain_db, limit_db, master_lufs, master_true_peak_db, passes, encoder,
margin_db, encodes, lufs, true_peak_db}` (`mode` `gain`, `limit` or `none` for a silent mix; `lufs`
/ `true_peak_db` measured on the encoded AAC, the same numbers `audio_levels` reports).

#### Master loudness (cut-lite, 0.4.1)

A document may carry `"loudness": {"lufs": -14, "true_peak_db": -1}` (`lufs` -30..-8, required;
`true_peak_db` -9..0, default -1; `null` or absent: off). Then the exported range's mix (after
every clip is mixed, `amix normalize=0`) is mastered before it is encoded
(`cutrender/master.py`):

1. Measure it: `ebur128=peak=true` (integrated loudness and the 4x oversampled true peak).
2. The gain that reaches `lufs`. If the true peak plus that gain stays under the internal ceiling
   (`true_peak_db` - 0.5 dB, room for the AAC encoder), the gain is the whole master: one `volume`.
3. Otherwise gain, then a look-ahead limiter at 192 kHz (`alimiter` attack 5 ms, release 60 ms,
   auto-release; its delay compensated to the sample), back to 48 kHz; the gain is raised and the
   limit lowered from the measured result until the master is within 0.1 LU with its true peak
   under the internal ceiling (at most 8 passes).
4. Encode to AAC and measure the encoded file. ffmpeg's AAC encoder writes isolated true-peak
   spikes on dense, limited material, and which settings avoid them depends on the ffmpeg
   version, so it tries the plain encode, then TNS + M/S off, then the `fast` coder (and both),
   keeping the first one under the ceiling; when all overshoot, or the loudness ends up more than
   0.2 LU off, it masters again with a lower internal ceiling / an adjusted aim (at most 3 rounds).

The mastering runs beside the picture (it only needs the mix). Without a target nothing changes:
the same graph and the same AAC command as before 0.4.1. The chunk cache holds only picture, so a
changed target re-masters the audio and reuses every chunk. Targets louder than about -10 LUFS on
dense material lean hard on the limiter and may land a few tenths low; a warning says so when an
export misses by more than 0.5 LU.

The manifest (`orb-cut-render/1`), positions in output frames:

```json
{"schema": "orb-cut-render/1", "cut": "<--cut-id or null>", "doc_version": 12, "fps": 30, "width": 1920,
 "height": 1080, "duration_frames": 5400,
 "scenes": [{"id": "s_a", "name": "Arrival", "start": 0, "end": 900, "color": null}],
 "chapters": [{"id": "ch_1", "name": "Act 1", "start": 0, "end": 2700, "scenes": ["s_a", "s_b"], "color": null}],
 "markers": [{"id": "k_1", "frame": 450, "name": "beat"}]}
```

Scenes are clipped to the range (left out when none of them is in it); a chapter spans its
scenes in the range; markers outside the range are left out.

Cost: the sound is mixed first (its AAC encode then runs beside the picture), then the picture is cut
into segments wherever the set of visible clips changes; each segment is one ffmpeg compositing
process piping raw frames into the x264 encoder of the chunk they belong to (cut-lite: [Incremental
export](#incremental-export-cut-lite)), with up to `min(4, cpus/2)` segment processes started ahead
while they fit the memory budget (below). On the 2-vCPU server that is at most 1 ahead: about 3-4
ffmpeg processes at once. The chunks are joined with the AAC by stream copy. Run one render at a
time.

#### Memory (cut-lite)

A render's processes (the renderer, its x264 encoder, its segment ffmpegs) keep to a budget:
`ORB_RENDER_MEMORY_MB` (MB, at least 256). Unset (or not a number) it is **900**: the server runs the
renderer inside its systemd service (`MemoryMax` 1.8 GiB, no swap), and a render that outgrew what
the Node server leaves got the whole service OOM-killed. On macOS (`ocl serve`) the default is an
eighth of the RAM when that is more, so a Mac renders about as fast as before. `memory_plan` fits
each render in it from the media's size and pixel format (probed):

- **Decoders**: each video input decodes with `-threads N` (1-4, at most the cores) instead of
  ffmpeg's cores + 1 frame threads; a segment with many layers gets 1. Each layer's chain ends with
  `trim=end_frame` so its input stops decoding once the segment has its frames, and ffmpeg >= 6
  queues one raw frame for the pipe instead of 8 (`-thread_queue_size 1` on the output).
- **Look-ahead**: segments start ahead only while the ones in flight fit what the encoder leaves, so
  an 8-layer segment runs alone while 1-2-layer ones still pipeline (at most `min(4, cpus/2)`).
- **Encoder**: x264's own thread count (1.5 a core) while it fits; else fewer (at least 2); only then
  a shorter `rc-lookahead`, never below the GOP (15 frames at 30 fps). mb-tree never looks past a
  keyframe, so that only shortens the VBV's planning horizon. The preview preset (lookahead 10) is
  never shortened. The CRF, VBV, preset and GOP never change. Beyond that (a 4K picture), 1 thread,
  then the budget's limits below ([4K](#4k-cut-lite)).
- **Flow control into the encoder**: whenever x264 is the slowest step, ffmpeg 7.x fills its fixed
  queues between stdin and x264 (demuxer, decoder, filter: 8 each, about 26 raw frames: 77 MiB at
  1080p, 309 MiB at 4K). The encoder reports the frames it has written (`-progress pipe:1
  -stats_period 0.05`), and the renderer writes a frame only while fewer than x264's own delay
  (`x264_delay`: the look-ahead, frame threads - 1, the threaded look-ahead's B-frames + 1, one for
  ffmpeg's wrapper; measured exactly on 7.1) plus `flow_slack` (32 MiB of raw frames, 4 to 32: 4 at
  4K, 11 at 1080p) are inside it. The same frames in the same order, only written later; a
  window x264 can't fill (a delay the estimate misses) grows after 20 s without a frame instead of
  deadlocking. Fewer than ~11 at 1080p starves x264 between two reports (4 made a 1080p final 1.6x
  slower).
- More cores never mean more than the budget. The composited pictures are the same bit for bit
  whatever the budget (checked: every frame the segments hand to x264 hashes the same as before).
  x264's output was never bit-reproducible run to run (frame threads), so the MP4s differ in bits.
- One segment can't shrink below what its layers need with one decoder thread each (a 1080p card, a
  1080p ProRes 4444 overlay and six small windows: about 0.55 GB on ffmpeg 9). A bigger section
  still runs, alone, over the budget.
- **ffmpeg 7.x (the server's: Debian trixie, 7.1.5)** demuxes and decodes every `-i` input in a
  thread of its own, and its filter graph thread takes whichever input's frames are ready. When one
  layer is slow to give its first frame (it decodes from a keyframe long before its in point:
  `frieze-4pass` has one keyframe, so a seek 2.9 s in decodes 70 frames first), the other layers'
  frames keep coming and their composites (1080p RGBA, 8 MB each) wait at that layer's overlay, up to
  the whole segment: the 8-layer segment above held 1.8-1.9 GB (0.4 GB for one frame, then about
  36 MB a frame), at any pace x264 read it. `-thread_queue_size`, `-filter_threads`,
  `-filter_complex_threads` and glibc malloc settings don't change it. 5.1 reads one packet of the
  input the graph asks for at a time; 8.1 and 9 don't run ahead like this. So on 7.x (and only
  there: `ffmpeg_major() == 7`) a segment's videos are `movie` sources inside the graph, decoded in
  the graph's thread only when an overlay asks for their next frame (`movie=…:si=…:seek_point=…:
  dec_threads=N`, then ffmpeg's autorotate filters, `tpad=stop=1:stop_mode=clone`,
  `setpts=PTS-<offset>`): the same stream, the same seek (the keyframe at or before the in point plus
  the file's start time), timestamps moved by the offset ffmpeg's demuxer adds (rounded as it
  rounds), the display matrix applied as ffmpeg applies it, and the file's last frame lasting its
  duration (the clone sits on the last frame's timestamp, so the stream ends where ffmpeg's decoder
  ends it). Stills and titles stay `-i` inputs; a video ffprobe can't read stays one too. The
  pictures are the same bit for bit (`PulledSourcesSamePictures` compares every segment of a doc
  with seeks into B-frame GOPs, speed, fades, crossfades, a start time, a source ending mid-segment,
  every rotation and an odd file name; the film below hashes the same on 7.1 and 9.0). Only a
  variable-frame-rate source that ends inside a segment could differ, in when its last frame ends
  (tpad uses the stream's frame rate, ffmpeg the last packet's duration).

Measured on the section that took the server down (cut b4fdb6c2, frames 129-259: that card, overlay
and windows, a new window every 13 frames; `--preset final`), before → after:

| Where | Peak memory | Wall |
| --- | --- | --- |
| Debian bookworm, ffmpeg 5.1.9, 2 CPUs, cgroup peak | 1.19 → 0.64 GB | 5.9 → 6.7 s |
| same, 4 CPUs | 1.76 → 0.65 GB | 4.1 → 5.5 s |
| same, 4 CPUs, capped at 1.5 GB | OOM-killed at frames 181-194 → 0.65 GB, done | |
| Linux arm64, ffmpeg 6.1 / 9.0, 2 CPUs, cgroup peak | 1.54 / 1.44 → 0.69 / 0.88 GB | 11.2 / 8.2 → 12.3 / 8.5 s |
| macOS, ffmpeg 9.0, 12 cores, process tree RSS, budget 900 | 3.0-3.2 → 0.87-0.89 GB | 1.9 → 2.8 s |

An ordinary cut (three 10 s 1080p clips, crossfades, a lower third; 870 frames) on bookworm with
2 CPUs: final 0.87 → 0.83 GB, 33.5 → 33.4 s (the same x264 settings); preview 0.37 → 0.35 GB,
12.0 → 12.4 s. On the 12-core Mac with a 900 MB budget: final 2.3 → 0.89 GB, 9.0 → 14 s; with the
Mac's default (3 GB on 24 GB): 1.7 GB, 8.9 s.

On the server's ffmpeg (Debian trixie, ffmpeg 7.1.5, 2 CPUs, a 1.5 GB cap without swap: `--cpus 2
--memory 1536m`, the service less what Node holds), cut b4fdb6c2, `--preset final` unless said, peak
process-tree RSS, the budget alone (6e3bf4b) → with movie sources:

| What | Peak memory | Wall | Pictures |
| --- | --- | --- | --- |
| the section, frames 129-259 | OOM-killed at frames 207-259 (2.1-2.3 GB uncapped) → 0.78-0.79 GB | 4.9-5.2 s (uncapped) → 5.5-5.8 s | same md5 |
| the whole film, 1658 frames | OOM-killed at 7 s (2.2-2.3 GB uncapped) → 0.82-0.85 GB | 25.8-28.6 s (uncapped) → 26.1-26.4 s | same md5 |
| the section, preview | 0.98 → 0.72 GB | 3.0 → 3.4 s | same md5 |
| the whole film, preview | 1.03 → 0.73 GB | 11.6 → 11.7 s | same md5 |
| the ordinary cut above, final / preview | 1.13 → 0.99 GB / 0.49 → 0.43 GB | 33.0-33.4 → 33.0-33.2 s / 11.9 → 12.3 s | same md5 |

The film's heaviest segment now holds 0.44 GB (estimated 0.54). The ordinary cut stays over
900 MB because 7.1's x264 encoder holds about 90 MB more than `encoder_bytes` (calibrated on
ffmpeg 9) once it is the bottleneck (545 MB at 3 threads and lookahead 40): within the service
(1.8 GiB with Node's 0.1 GB), not within the budget. Since the 4K work (below), `encoder_bytes` is calibrated on 7.1 and
flow control keeps 7.1's queue in front of x264 short.

#### 4K (cut-lite)

A 3840x2160 frame is 4x a 1080p one (11.9 MiB as yuv420p, 31.6 MiB as RGBA), and x264 holds about
2 raw frames per look-ahead frame (the picture and its half-size copies): 23 MiB each at 4K. Measured
on Debian trixie's ffmpeg 7.1.6 (2 CPUs, the encoder alone, nothing queued in front of x264, MiB):

| x264 | 1 thread | 2 threads | 3 threads |
| --- | --- | --- | --- |
| medium, look-ahead 10 / 15 / 30 | 624 / 742 / 1090 | - / 888 / 1235 | - / - / 1313 |
| slow, look-ahead 30 | 1144 | 1277 | |
| medium at 1920x1080, look-ahead 15 / 40 | 231 / - | | - / 440 |

`encoder_bytes` is fitted to these (within 6 %): 55 MiB + raw × (queued + 23 + 5.5 × threads + 1.96 ×
(look-ahead + the threaded look-ahead's 4) + 2.3 × references above 3). A 4K segment of one plate needs
about 0.45 GiB (one decoder thread, the background, the fitted RGBA picture, the overlay, 10 raw frames
for the pipe). So **no 4K60 render fits 900 MB**: x264 alone needs 624 MiB at 1 thread and preview's
look-ahead. `memory_plan` then:

1. drops x264 to 1 thread and takes the longest look-ahead that fits the budget again;
2. when that still does not fit, reads what the service can give the render (`service_room`: the
   lowest `memory.high` / `memory.max` from the renderer's cgroup up, Linux cgroup v2, less what the
   cgroup holds that can't be reclaimed (`memory.current` less its file cache: the Node server, mostly),
   less 250 MB for anything else the service does meanwhile) and runs at 1 thread with the longest
   look-ahead that fits it: the GOP's (30 at 60 fps) or more when it fits, else down to preview's 10.
   A `warning` event says so (`3840x2160 at 60 fps needs about 1.59 GB of memory, more than the 900
   MB render budget: x264 runs with 1 thread and a 23-frame look-ahead (slower), within the 1.60 GB
   this server has free`);
3. when even look-ahead 10 does not fit, refuses the render with an `error` (`this export needs about
   1.25 GB of memory (3840x2160 at 60 fps, final: …), more than this server can give a render now
   (about 944 MB): export it with the preview preset or at a smaller size, …`) instead of letting the
   kernel OOM-kill the whole service. With no limit known (a Mac) it runs at 1 thread and the GOP's
   look-ahead, over the budget, as a heavy section always has.

A server with 4 GB (`ORB_RENDER_MEMORY_MB` about 2600) keeps 4K renders inside the budget, with
x264's threads and full look-ahead. The render timeout grows with the picture (server: the range ×
its pixel rate over 1080p30 × 2.5 for master).

Cut a9993305 (3840x2160, 60 fps, 1891 frames: six 4K H.264 plates cut together, one layer a segment,
a music track), `--preset final` unless said, Debian trixie ffmpeg 7.1.6 in a container pinned to 2
CPUs (arm64), peak RSS of the render's process tree (the cgroup's peak in brackets, with a 120 MiB
process standing in for the Node server), budget 900:

| What | Peak memory | Wall | Pictures |
| --- | --- | --- | --- |
| before (d6736b4), no cap | 2131 MiB (2138): python 36 + segment 493 + x264 1602 (2 threads, look-ahead 30) | 212 s | |
| before, capped at 1.5 GiB | OOM-killed at frame 60 (2.5 s in); the server died at frame 67 | | |
| after, in a 1904 MiB cgroup (the server's) | 1471 MiB (1600): x264 973 at 1 thread, look-ahead 23; estimated 1516 | 117 s | same md5 |
| after, `--preset master`, same | 1443 MiB (1571): x264 945 at 1 thread, look-ahead 20; estimated 1500 | 211 s (beside the final) | same md5 |

Cut 9b71b4c9 (the same film at 1920x1080, 60 fps), final, no cap: 905-916 → 843-869 MiB, 25-32 →
28-32 s, the same md5 (x264 at 3 threads and look-ahead 40, as before; flow control keeps 11 frames
in front of x264 instead of 26).

#### Incremental export (cut-lite)

A re-export after a small change renders only what the change touched. The picture is encoded in
**chunks**, each its own x264 run (the same flags as a whole-file encode, plus `stitchable=1` and
`vbv-end`, below), so each starts with an IDR frame and decodes on its own. The chunks are joined by stream copy (ffmpeg's
concat demuxer) with the mix's AAC into one `+faststart` MP4; the audio is always mixed whole.

- **Where the chunks are cut**: at every segment boundary (the set of visible clips changes), every
  chapter/scene start, and every 2 s (`CHUNK_S`) counted from where the segment's bottom layer
  appears, so a title over part of a long shot re-renders only the 2 s pieces it covers, and a shot
  that moves along the timeline keeps its pieces. A piece shorter than 0.25 s (at least 4 frames,
  more than x264's B-frame delay) joins the next one; the last joins the one before. A chapter/scene
  start too close to a cut stays a forced keyframe inside its chunk.
- **The content key** of a chunk (sha256): its length, its forced keyframes and, for each segment
  piece inside it, every layer bottom to top relative to the chunk's first frame: the source (media
  identity: the server's `sha256`, else path, size and mtime; the source position and speed), fit,
  opacity, transform, the fade/transition ramps, a title's or solid's whole generator (text, style).
  Plus everything common: output and document size, fps, background, preset and its x264 flags, and
  x264's threads and look-ahead (`memory_plan`'s), and the machinery (this renderer's files, the title
  and subtitle font files in use, `ffmpeg -version`, Pillow's version). A change of any of them is a
  different chunk; the cache is only an optimisation.
- **The cache** (`--chunk-cache DIR`, made absolute): one `<key>.<sha256 of the file>.mp4` per
  chunk, written as a `.part` and renamed. Before a cached chunk is used its bytes are checked
  against that checksum and its SPS/PPS (`avcC`) and frame count are read back; a damaged or short
  file is rendered again, and so is one whose SPS/PPS differ from this render's encoder (when every
  chunk came from the cache and they disagree, the first is rendered again to settle it). A chunk in
  which a source ran short (a held frame) is never kept; a directory the renderer can't write is
  only read (a warning). Reusing a chunk touches its mtime; the server prunes by least recent use
  (`server/render/chunks.ts`, `RENDER_CACHE_BYTES`). `reused_frames` counts cache hits only; a
  chunk repeated within one export (a long slate) is encoded once and counted as rendered.
- **A segment restarted at a missing chunk** (its earlier chunks were cached) gives the same pictures
  as one started at the segment's first frame, except near a video layer's end: the overlay holds a
  layer's last picture only if it decoded one. So such a segment starts at least 2 s
  (`SOURCE_TAIL_S`) before any of its video streams ends (at its own start when ffprobe can't say)
  and its frames before the chunk are dropped.
- **Exact timing**: the concat list gives every chunk its exact duration in whole microseconds
  (rounded once at each chunk's end): without it ffmpeg 5.1 drifted by up to 10 ticks a join at 60
  fps. Checked on ffmpeg 5.1, 6.1, 7.0, 7.1 and 9.1 at 24, 30000/1001, 30 and 60 fps: every frame's
  timestamp is its index over the frame rate, the DTS rise strictly, the duration is the range's.
- **The end of a chunk**: x264's mb-tree gives a frame more bits the more later frames build on it,
  so the last ~20 frames before a stream ends get fewer and fewer (up to 5 dB less PSNR than the
  same frames inside a long encode: a pulse every 2 s). So each chunk's last picture is encoded 8
  more times (`CHUNK_PAD`) behind a forced IDR (`-force_key_frames expr:eq(n,N)`) and those packets
  are dropped as they leave the encoder (`-bsf:v noise=drop=gte(n,N)`); with a closed GOP the
  chunk's frames are exactly the packets before that IDR. About 0.1 s of x264 a chunk.
- **The rate cap across joins**: each encoder starts with the VBV buffer at 1 s of maxrate (half
  full, `-rc_init_occupancy`) and must end there too (`vbv-end=0.5`), so a chunk never spends the
  next one's allowance and the joined stream keeps the preset's cap as one encode would.
- **Memory**: up to 2 chunk encoders are alive at once (`enc_slots`: one being fed while the one
  before drains its look-ahead) when both fit the budget, else 1 (a 4K picture always 1). The
  plan counts each. The AAC encode beside the picture is about 20 MB.
- **Equal to a whole render**: a chunked render decodes to the same pictures as a render of the same
  doc without a cache (PSNR per frame over 45 dB; with the same chunks, identical), with the same
  frame count, timestamps and stream facts (`tests/test_incremental.py`). Against one long encode
  of 9b71b4c9 (1,891 frames, 20 chunks; PSNR against a master encode): mean 48.5 vs 48.6 dB, the
  same worst frame (38.0 vs 37.9), 0.4 % more bytes. A first export costs more time: on 2 CPUs 62 s
  instead of 57 (x264 starts per chunk, and the repeats above).

### `frame`

```sh
python3 -m cutrender frame --doc DOC.json --media MEDIA.json --frame N --out OUT.jpg [--width W] [--quality Q]
```

Timeline frame N as a JPEG, composited exactly as `render` composites it (it runs the renderer's
one-frame segment `[N, N+1)`: layers bottom to top, fit, opacity, fades, transitions, titles,
background). For the agent to look at the cut, and for thumbnails.

- `--width W`: the JPEG's width (height keeps the document's aspect; both rounded down to even);
  default the document's size. Titles scale with it, as in a preview render.
- `--quality Q`: ffmpeg's JPEG `q`, 2 (best) to 31; default 3.
- Only the media of clips that cover frame N must be in the media table.
- N at or past the sequence's end gives the background colour with `"in_sequence": false`.
- The JPEG is JFIF (BT.601 full range), so browsers show the same colours as the MP4.
- About 0.1–0.3 s per frame for a few layers (one ffmpeg seek per visible video clip).

```json
{"event":"done","path":"/abs/OUT.jpg","frame":25,"width":640,"height":360,"in_sequence":true,"layers":2,"seconds":0.13}
```

`layers` is how many clips are drawn on that frame (0: just the background). No progress events.

### `probe`

```sh
python3 -m cutrender probe FILE
```

One line, a plain object (no `event` key):

```json
{"kind":"video","mime":"video/mp4","duration_frames":60,"fps":30.0,"width":1920,"height":1080,
 "has_audio":true,"has_video":true,"duration_seconds":2.0,"codec":"h264","format":"mov,mp4,m4a,3gp,3g2,mj2"}
```

- `kind`: `video`, `image` or `audio` (an image format, or a picture in an image-named file, is an
  image; a video stream makes it a video; else audio). Files with no video or audio are an error.
- `mime`: from the extension; for a file without a known extension, from ffprobe's container
  (`mov,mp4…` → `video/mp4` or `audio/mp4`, `matroska,webm` → `video/webm` for VP8/VP9/AV1 else
  `video/x-matroska`, `png_pipe` → `image/png`, `jpeg_pipe` → `image/jpeg`, `wav` → `audio/wav`,
  `mp3` → `audio/mpeg`, …), else `application/octet-stream`.
- `duration_frames`: frames at the media's own `fps` (`round(duration_seconds × fps)`); **0 for
  images**. Audio files count at fps 30.
- `fps`: the video's average frame rate (rounded to 3 decimals), 30 for audio, **null for images**.
- `width`/`height`: the displayed size (a 90°-rotated phone video reports portrait); null for
  audio. `duration_seconds`: 0 for images. `codec`: the first video (else audio) codec.

### `levels` (cut-lite)

```sh
python3 -m cutrender levels FILE
```

One line, a plain object: `{"audio_levels": {"lufs": -23.1, "peak_db": -4.2, "mean_db": -27.9, "true_peak_db": -3.9}, "has_audio": true}`.
`lufs` is the integrated loudness (ffmpeg `ebur128`; `null` below the -70 LUFS gate, i.e. silence),
`peak_db` the sample peak in dBFS and `mean_db` the mean volume in dB (`volumedetect`),
`true_peak_db` (0.4.1) the true peak in dBTP (`ebur128` `peak=true`), each with one decimal. A file without audio (or an image) answers `{"audio_levels": null, "has_audio": false}`.
The server stores it per media (`audio_levels`, used by `target_lufs`). Works on ffmpeg 5.1+.

### `labels` (cut-lite)

```sh
python3 -m cutrender labels --spec SPEC.json      # or --spec - (stdin)
```

The storyboard's label strips, all in one process: SPEC is `{width, height, size, lines?, bg?,
color?, labels: [{text, short?, out}]}` (1..64 labels) and each label becomes a `width × height` PNG
at `out`: the `bg` colour with the text left-aligned at `size` px in the bundled Inter Medium, on up
to `lines` lines (default and cap: as many as fit `height`, at most 4; 1.22 sizes a line), the block
centred vertically. A label that fits one line is drawn as is. A longer one is drawn as its `short`
form when given (the storyboard sends the label without media file extensions: `“sunrise.mp4”` ->
`“sunrise”`) and wrapped (`labels.wrap`):

- at spaces; when the rest still fits, the last break after `" · "` or before `"->"` wins over a
  fuller first line (`0:06;22 · “sunrise”` / `-> “layout-robot” (crossfade)`), and no line ends on
  `->` or starts with `·` when another break will do;
- a word is broken only when it is wider than a line by itself;
- what still does not fit is cut with "…" at the end of the last line.

Pillow measures with the font; the ffmpeg `drawtext` fallback estimates 0.55 em a character and draws
one `drawtext` filter (and text file) per line (ffmpeg 5.1+). With neither the strips are blank. Done
line: `{"event":"done","labels":N,"width":W,"height":H,"lines":L,"text":true|false,"drawn_with":"pillow"|"drawtext"|null}`
(`lines`: the most a label may use).

### `check`

```sh
python3 -m cutrender check --doc DOC.json      # or --doc - (stdin)
```

Prints the validator's problems as one JSON array of strings (`[]` when valid) and exits 1 when
there are any. Same rules and messages as orb's `orb cut check`, the Orb cloud and Studio's
model (`doc.fps: must be a number greater than 0 and at most 1000`, `doc.clips[1] (track 't_v1'):
overlaps 'c1' by 10 frames; clips on one track only overlap by the frames a transition_in
declares`, …), including the 4 MiB size cap. A file that is not JSON is an `error` event (exit 1).

### `poster`

```sh
python3 -m cutrender poster FILE --out OUT.jpg [--max-bytes 98304] [--width 320]
```

A JPEG of a media file: a video's frame a tenth of the way in (at most 5 s in), an image, or an
audio file's waveform; at most `--width` wide (never upscaled), re-encoded at lower quality until
it fits `--max-bytes`. Exit 1 with an `error` event when it can't (also for audio when the ffmpeg
has no `showwavespic`).

```json
{"event":"done","path":"/abs/OUT.jpg","bytes":5123,"kind":"video"}
```

### `proxy`

```sh
python3 -m cutrender proxy FILE --out OUT.mp4
```

An edit proxy for frame-accurate scrubbing in the browser: H.264 High yuv420p, at most 960 wide
(even width and height, aspect kept, never upscaled), constant frame rate = the source's own (its
`r_frame_rate` when within 1 % of the average, else the average), a keyframe every 5 frames and
nowhere else, x264 `veryfast` CRF 26, AAC 128k stereo 48 kHz when the source has audio (else no
audio track), metadata and chapters dropped, `+faststart`. Frame k of the proxy is the source at
`k / fps`: seek the `<video>` to `(k + 0.5) / fps` to show frame k (at most 4 frames decoded
after the keyframe). Only videos: an image or audio file is an `error`.

One progress step, **Making the edit proxy** (`unit: "frames"`, total = `round(duration × fps)`,
0 when the duration is unknown). Written to `.<OUT name>.part` beside OUT and moved into place
at the end.

```json
{"event":"progress","label":"Making the edit proxy","done":0,"total":600,"unit":"frames","step":1,"steps":1}
{"event":"done","path":"/abs/OUT.mp4","frames":600,"width":960,"height":540,"fps":29.97,"fps_fraction":"30000/1001",
 "has_audio":true,"seconds":3.1}
```

`frames` is the proxy's actual frame count; `fps_fraction` the exact rate.

## Calling it from Node

```ts
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const child = spawn("python3", ["-m", "cutrender", "render", "--doc", docPath, "--media", mediaPath,
  "--out", outPath, "--preset", "final"], { env: { ...process.env, PYTHONPATH: rendererDir } });
let last: any = null;
createInterface({ input: child.stdout }).on("line", (line) => {
  const ev = JSON.parse(line);
  if (ev.event === "progress") onProgress(ev); else last = ev;   // done / error / warning
});
child.stderr.on("data", (d) => log.warn(String(d)));
child.on("close", (code) => code === 0 ? resolve(last) : code === 130 ? cancelled() : reject(last?.message));
// cancel: child.kill("SIGTERM")
```

## Tests

```sh
PYTHON=$(uv python find 3.11)   # or python3 >= 3.11
$PYTHON -m unittest discover -s renderer/tests -t renderer -v   # from the repo root (npm run test:renderer)
```

Stdlib `unittest` only; synthetic 160×90 lavfi clips, every check decodes the output with ffmpeg.
Pillow-only tests skip without Pillow; the drawtext test skips on an ffmpeg without `drawtext`
(Homebrew's ffmpeg 9 has none); a CLI test blocks `import PIL` to exercise the no-Pillow path
either way. About 10 s on an M-series Mac, 15–40 s on a Linux devbox.
