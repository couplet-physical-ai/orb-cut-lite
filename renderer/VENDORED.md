# Vendored: the Orb Cut renderer

- **Source**: `Exowatt-ExoDyne/orb` at `e9a73570b4c390e210fb3f7c3916e4404b66f353` (2026-11),
  directory `orb/cut/`. Contract: orb `docs/cut.md` (sections *The timeline document* and
  *Rendering*). Reference tests: orb `tests/test_cut_render.py`, `tests/test_cut_doc.py`.
- **Re-extract**: `cd ~/exowatt/orb && git archive e9a7357 orb/cut | tar -x -C /tmp/orbsrc`.
- **Policy**: the four vendored modules keep upstream's code; every change is listed below and
  marked `cut-lite` in a comment where it is not just an import line. New behaviour lives in new
  modules (`frame.py`, `proxy.py`, `__main__.py`). To update: copy the four upstream files over,
  re-apply the changes below, run the tests.

## File map

| cutrender/ | upstream | sha256 of the upstream file |
| --- | --- | --- |
| `render.py` | `orb/cut/render.py` | `c9f9ac42c48e69a0cffcf1d39e11c2861f68d88ddabfd6694f4861a1f0b1bbf8` |
| `doc.py` | `orb/cut/doc.py` | `d9c16009e94307d6b8c44b983cf8e07a5e03927898f1c0a6c0be8c32911db4ca` |
| `titles.py` | `orb/cut/titles.py` | `a541fb82ea24a5d071f9d21c758c0839ed0504581801bbedb7bd6d773afef085` |
| `probe.py` | `orb/cut/probe.py` | `76a44abd64b0afaf3eb2888896b93fff26f9cf6754c8b1357110c0d112a39da5` |
| `errors.py` | shim: `OrbError` from `orb/lang.py`, `Cancelled` from `orb/cut/api.py` (same constructors) | — |
| `__init__.py` | new (package marker, `UPSTREAM` constant) | — |
| `../fonts/` | new: Inter 4.1 SemiBold + Medium and the OFL (see *Fonts*) | — |
| `frame.py` | new: one composited frame as a JPEG, through render's segment machinery | — |
| `proxy.py` | new: short-GOP H.264 edit proxies | — |
| `__main__.py` | new: the CLI (README.md); `has_sound` copied from `orb/cut/ops.py` | — |
| `tests/fixtures/cut-docs.json` | `app/tests/fixtures/cut-docs.json` (Studio's shared validator fixture) | — |
| `tests/test_render.py`, `test_doc.py` | ported from `tests/test_cut_render.py`, `tests/test_cut_doc.py` (pytest → unittest) | — |

Not vendored: `api.py`, `bridge.py`, `cache.py`, `commands.py`, `live.py`, `livesim.py`,
`media.py`, `ops.py`, `renders.py`, `serve.py` (the orb CLI, cloud client, media cache, live and
present plumbing).

## Every change to the vendored files

### All four: imports

- `from ..lang import OrbError` → `from .errors import OrbError` (`doc.py`, `probe.py`, and the
  lazy import in `titles.py` `_drawtext`).
- `render.py`: `from ..lang import OrbError` + `from .api import Cancelled` →
  `from .errors import Cancelled, OrbError`.

### `render.py`

1. **Colour fix for ffmpeg ≥ 8** (a real upstream bug): the encoder's raw input pipe is now
   tagged `-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv`
   (`RAW_INPUT_COLOR`, before `-i pipe:0`). The segments already convert to BT.709 TV range; with
   the input untagged, newer ffmpeg treats it as unspecified (BT.601) and converts it *again* to
   the BT.709 the output asks for, so pure red rendered as (230, 0, 0) and every colour test failed
   on Homebrew ffmpeg 9.0.2. Tagging the input is a no-op on ffmpeg 5.1–7 (verified on 5.1.2 and
   6.1.1) and also makes the MP4's primaries/transfer tags come out as bt709 instead of unknown.
2. **`frame_range=(start, end)`** keyword on `render()` (new, default None = unchanged): render
   timeline frames `[start, end)` (end None = the sequence's end; clamped to the sequence); the
   manifest counts from `start`. Exclusive with `chapter`. Backs the CLI's `--start/--end`.
3. `_run_progress` closes `proc.stdout` in its `finally`, and `render()`'s error path closes the
   killed encoder's stdin: upstream left both pipes to the garbage collector (ResourceWarnings in
   the test output). No behaviour change.

### `titles.py`

- **Removed the lower-third accent bar**: upstream's Pillow path painted a red-to-orange
  (#FF1010 → #FF7212) gradient stripe down the left edge of lower-third boxes. Exowatt's design
  rules forbid orange accent borders/bars/stripes on anything visual, so `accent` is always 0 and
  the gradient code and the `ACCENT` constant are deleted; the box, text, padding and placement
  are unchanged (with `accent = 0` the text sits `px` from the box's left edge, as in the other
  alignments). The drawtext path never had the stripe. Module docstring updated to say so.
- **Centre/top titles match the editor's preview** (integration wave, 2026-11-17): upstream boxed
  every title with the default `rgba(0,0,0,.5)`, while the web preview
  (`web/cut/lib/preview/generators.ts`) boxes only lower thirds and gives centre/top titles a soft
  text shadow unless `style.bg` is set, so an export did not look like the editor. `style_of` now
  applies the default box to lower thirds only; with no box, Pillow draws a blurred shadow
  (`SHADOW_ALPHA` 0.55, offset 0.04 x size, blur 0.125 x size, the preview's CSS) and drawtext uses
  `shadowcolor/shadowy` instead of `box=1`. An explicit `style.bg` still boxes any alignment.
  `test_render.Titles.test_centre_title_box_only_when_asked_like_the_preview` covers it.
- **Titles are drawn in the preview's Inter** (2026-11-17): `font_file` first looks for
  `InterDisplay-SemiBold.ttf` (titles; the preview's weight 650) / `InterDisplay-Medium.ttf`
  (subtitles; the preview's 500) in `$ORB_TITLE_FONT_DIR`, then in the renderer's own `fonts/`
  (`FONT_DIR_ENV`, `BUNDLED_FONT_DIR`, `INTER`), and only then walks upstream's `BOLD` /
  `REGULAR` system lists (unchanged). Upstream drew Helvetica Neue on a Mac and DejaVu on the
  server, while the editor draws Inter (web `generators.ts`, which cut-lite also changed to put
  Inter first: see web/cut/VENDORED.md), so an export looked different on every machine.
  Subtitles move from a Regular face to Medium (the preview's weight).
  `test_render.Titles.test_bundled_fonts_are_inter_4_1`, `test_font_lookup_prefers_inter` and
  `test_a_title_is_drawn_in_inter` (ink width = Inter Display's) cover it.

### `probe.py`

- `probe()`'s result gains `"format"` (ffprobe's `format_name`), so the CLI can name a MIME type
  for files stored without an extension.
- `poster()` gains `max_bytes=POSTER_MAX` (was the constant); the default is unchanged (96 KiB).
- Audio posters draw the waveform in teal `WAVE_COLOR = "7EE0C3"` (the web bin's waveform colour)
  instead of upstream's brand orange `0xFF7212` (integration wave, 2026-11-17: orange is the
  logo's only). `test_cli.CliTools.test_poster` checks the colour.

### `doc.py`

- Only the import line.

### `proxy.py` (new) — keyframes verified on ffmpeg 5.1

- Unchanged 2026-11-17: its keyframes are exactly every 5 frames from 0 on ffmpeg 5.1.2 (Debian
  bookworm's line, what CI and production run) and on Homebrew 9.0.2 (packet `K` flags and decoded
  `key_frame`). A Roadrunner failure that looked like `[0, 6, 11, …]` was ffprobe 5.1 printing frame
  0's x264 SEI side data as an extra blank `-of csv` line; the server test helper
  (`tests/fixtures/media/make.ts` `keyframes`) now reads `-of json`. `test_cli.test_proxy` asserts
  the keyframes from packets, which never had the problem.

## Fonts (`fonts/`, new)

Static Inter from the official release `rsms/inter` **v4.1**
(<https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip>, sha256
`9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e`; the release publishes no
digest, so the chain is: its `web/InterVariable.woff2` is byte-identical to the editor's
`web/assets/fonts/InterVariable.woff2`, sha256
`693b77d4f32ee9b8bfc995589b5fad5e99adf2832738661f5402f9978429a8e3`, i.e. the same Inter the preview
draws). Copied byte for byte (checked by `test_bundled_fonts_are_inter_4_1`):

| fonts/ | in the zip | bytes | sha256 |
| --- | --- | --- | --- |
| `InterDisplay-SemiBold.ttf` | `extras/ttf/InterDisplay-SemiBold.ttf` | 418540 | `0310d7a325896129730c6c8cf9a6e0f81ee258bedf77b1ff059b2a7b75f74e02` |
| `InterDisplay-Medium.ttf` | `extras/ttf/InterDisplay-Medium.ttf` | 416668 | `99665c256585aeaab2d06950c2d7715cca8fd7883c2d0e7a421b8b287e1f17de` |
| `Inter-LICENSE.txt` | `LICENSE.txt` (SIL Open Font License 1.1) | 4380 | `262481e844521b326f5ecd053e59b98c8b2da78c8ee1bdbb6e8174305e54935a` |

Why these two:

- **Display, not text Inter.** Inter 4's variable font has an optical-size axis and browsers set
  it from the font size (`font-optical-sizing: auto`, clamped to 14–32 px): the preview's titles
  (64 doc px by default) and subtitles (32) are drawn with the display design (opsz 32), which is
  narrower and tighter than the text cut. Measured on a 1080p frame (WebKit preview vs Pillow):
  "Austin walkthrough" at size 72 is 471 px wide in the preview, 474 in Inter Display SemiBold,
  502 in text Inter SemiBold, 496 in Helvetica Neue. Titles under 32 doc px get a slightly
  wider-spaced design in the browser than here; nothing else differs in kind.
- **SemiBold for the title.** The preview's title weight is 650, which has no static face.
  SemiBold (600) matches the preview's width (Bold, 700: 487 px, 3% wider and heavier) and is the
  weight upstream's own lookup already wanted. Subtitles: 500 = Medium.
- **TTF over OTF**: 0.42 MB each against 0.63 MB; both Pillow and ffmpeg's drawtext read them.

`packaging/build.mjs` copies `fonts/*.{ttf,otf,txt}` into the release tarball and
`scripts/release.sh` checks they are there; the platform container runs from the repo, so it has
them too.

## Upstream status

Upstreamed to Orb in `61750bb` (Exowatt-ExoDyne/orb main, on top of `e9a7357`): the
colour fix and both pipe closes (render.py), the removed accent bar and the centre/top title
parity (titles.py; Orb's own preview `app/src/lib/cut/preview/generators.ts` draws titles the
same way), plus Orb's live-overlay lower third lost its orange accent bar
(`OverlayLayer.svelte`). Not sent: `frame_range`, probe's `format` / `max_bytes` (cut-lite
features), the teal waveform (a palette choice, not a stripe) and the bundled fonts (a cut-lite
packaging decision; Orb keeps its system-font lookup).

## Not changed (on purpose)

- Frame-exact semantics, segment planning, ramps/transitions, audio batching, x264 presets, VBV
  and GOP math, forced keyframes at chapter/scene starts, chapters/ffmetadata, the manifest
  schema, title layout and the drawtext fallback, every validator rule and message.
- The missing-media message still says `orb cut pull first` (the CLI checks the media table
  itself first and reports missing ids/files in its own words, so the CLI never shows it).
- Upstream's long lines / lambda assignments (ruff E501/E731) are left as they are.

## Tests vs upstream

Ported: frame count and format, pixels for layering/trims/speed/crossfade midpoint, 24→30 fps,
dip to black / fades / opacity, fit modes / images / solids / audio-only clip, hidden and muted
tracks, titles with Pillow and with drawtext, chapter render and scene chapters, preview ≤ 960,
54 clips, cancel and missing media, VBV/GOP math, keyframes every 0.5 s and moov first, encoder
flags, all doc rules, colours, timecode, chapter lookup, Studio's shared fixture verdicts.
Left out: the 3 s high-motion-noise peak-bitrate test (slow; the VBV flags are still asserted on
the encoder command), the cloud validator parity checks (the cloud's source is not here) and the
live-command tests (`live.py` is not vendored). Added: frame ranges, no accent stripe, titles
left out with a warning when nothing can draw them, the bundled Inter (checksums, lookup order,
ink width), and the CLI suite (`test_cli.py`).
