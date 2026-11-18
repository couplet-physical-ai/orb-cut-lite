# renderer: the Orb Cut renderer for Orb Cut Lite

The frame-exact Orb Cut renderer (`orb/cut` from `Exowatt-ExoDyne/orb` @ `e9a73570b4c3`, see
[VENDORED.md](VENDORED.md)) plus a CLI the Node server calls. One process per job: spawn it, read
JSON lines from its stdout, kill it with SIGTERM to cancel.

```sh
PYTHONPATH=renderer python3 -m cutrender <command> [options]
```

Needs Python ≥ 3.11 (stdlib only), ffmpeg + ffprobe with libx264 (5.1 or newer; Debian bookworm's
5.1.2 and Homebrew's 9.0 are both tested), and optionally Pillow (titles are drawn with Pillow when
it imports, else with ffmpeg's `drawtext`, else left out with a `warning` event). Fonts: titles
are drawn in Inter, the editor preview's font, from `renderer/fonts` (Inter Display 4.1: SemiBold
for the title, Medium for the subtitle, OFL; shipped with the repo and the release tarball, so no
system font is needed anywhere); `ORB_TITLE_FONT_DIR=/dir` uses that directory's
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
  probed. Extra keys are ignored. Paths may be relative to MEDIA.json's folder; absolute is best.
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
    [--preset preview|final] [--chapter C | --start F --end F] [--manifest OUT.cut.json] \
    [--title T] [--cut-id ID] [--doc-version N]
```

Renders the `orb-cut/1` document to a frame-exact MP4 and its manifest (`docs/cut.md#rendering` in
orb is the full contract):

- **preview** (default): at most 960 wide, x264 `veryfast` CRF 28, AAC 128k. **final**: the
  document's size, x264 `medium` CRF 20, AAC 192k. Both: H.264 High yuv420p BT.709 (tagged), a
  closed GOP of at most 0.5 s plus a keyframe at every chapter/scene start, a VBV cap (6 Mbps at
  1080p30 scaled by pixel rate, clamped 4–20 Mbps; buffer 2× maxrate), AAC 48 kHz stereo,
  `+faststart`, constant frame rate = `doc.fps`. Width and height are even.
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
 "fps":30,"seconds":4.2,"preset":"final","range":[0,85],"chapters":2,"scenes":3}
```

`done`: `path` and `manifest` are absolute paths; `frames` the frame count; `width`/`height` the
output size; `fps` the document's fps (as in the doc: a number); `seconds` the wall time;
`range` `[start, end)` in timeline frames; `chapters`/`scenes` the manifest's counts;
`audio_levels` (cut-lite) the measured loudness of the output's mix, as `levels` reports it
(`null` when the output has no audio).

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

Cost: the sound is mixed first, then the picture is cut into segments wherever the set of
visible clips changes; each segment is one ffmpeg compositing process piping raw frames into one
x264 encoder, with up to `min(4, cpus/2)` segment processes started ahead. On the 2-vCPU server
that is 1 ahead: about 3 ffmpeg processes at once. Run one render at a time.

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

One line, a plain object: `{"audio_levels": {"lufs": -23.1, "peak_db": -4.2, "mean_db": -27.9}, "has_audio": true}`.
`lufs` is the integrated loudness (ffmpeg `ebur128`; `null` below the -70 LUFS gate, i.e. silence),
`peak_db` the sample peak in dBFS and `mean_db` the mean volume in dB (`volumedetect`), each with
one decimal. A file without audio (or an image) answers `{"audio_levels": null, "has_audio": false}`.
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
