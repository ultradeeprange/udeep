# Display P3 colour maps: design and plan

2026-12-28. Status: approved in outline by the author ("go with the richer P3 maps"). The points marked
*call* were settled while writing this down and are open to correction.

## Why

HDR screens usually show more colour than sRGB. The registered maps stop at the sRGB boundary, which limits `ice` from
about a quarter of white upwards. P3 versions of `fire` and `ice` use the extra room. Nobody has tested whether the extra
colour helps a reader, and the site must say so wherever it mentions it.

## What must hold

- The existing maps do not change. sRGB stays the default; P3 is asked for with `gamut="p3"`.
- Lightness alone carries the order: it rises at every node for normal vision and the three simulated
  deficiencies (profile 6.9). Extra colour never carries meaning by itself.
- The SDR figure of record is drawn with the sRGB map, and the P3 file names it by its digest.
- The file states its gamut, and the validator checks the statement against the colours.
- No claim that a screen shows P3 until a device check has been run on it.

## Approaches

1. **A separate map name, colours held as BT.709 numbers that may be negative** (chosen). A P3 colour outside sRGB
   has a negative BT.709 component. The table format, the lookup in every language, the PQ writer and the reader
   all work as they are, and an older reader can still use a table that a file carries.
2. Tables in P3 primaries. D19 allows for it, but every implementation would need a conversion after its lookup.
3. A version 4 of `fire` and `ice`. New figures would then change colour space by default, which was ruled out.

## Decisions

- *Call.* The maps are `fire-p3/1` and `ice-p3/1`, with version numbers of their own. Their SDR counterparts are
  `fire/3` and `ice/3`.
- *Call.* Hues, lightness and tops are those of version 3. The chroma asked for is 1.2 times as much (at `ice`'s
  last node, 1.03 times): `fire`
  0, 0.168, 0.192, 0.12; `ice` 0, 0.156, 0.144, 0.072. Average chroma below white rises by about 17 % and 25 %.
  Asking for more gains little and costs perceptual length under tritanopia.
  The first draft asked for 0.084 at the last node of `ice`. Its blue then stood at the P3 ceiling just below white and
  jumped just above it, where the ceiling lifts, and two data values shared one 16-bit code. Reading a PNG back as
  data found it.
- *Call.* A colour must fit Display P3 and BT.2020. P3's red lies just outside BT.2020 (blue -0.0012), and the PQ
  file holds BT.2020, which would clip it.
- *Call.* Light above white is limited to P3 too, tapering to exact white at the headroom like the other maps. `fire-p3`
  leaves sRGB only below white.
- *Call.* A new property, `udeep:ColourGamut`, is `display-p3` for these files. Absent means BT.709.
- *Call.* `udeep.mpl.savefig_hdr` writes a 16-bit PQ PNG when the name ends in `.png`. The site's pictures are figures
  with axes, so P3 needs this. Pixels an image makes alone carry its exact 16-bit codes, by rendering the high and
  the low bytes of the codes separately; every other pixel keeps its SDR colour.
- A P3 figure saved as a gain-map JPEG is refused with a message naming the PNG. JPEG comes later: its base is
  sRGB and `SdrDigest` is defined on an sRGB image.
- `grey` with `gamut="p3"` is refused: it has no colour to widen.
- Not in this stage: P3 in JPEG, the generator in Rust, JavaScript or Julia (a file's own table and the published
  tables read the same everywhere), and P3 pictures on the site's pages.
- The golden vectors gain the eight tables and a lookup in each map, so every implementation keeps negative components.

## Plan

Each step is test first and leaves the suite passing.

1. `color.py`: `srgb_to_p3`, `p3_to_srgb`. `cmap.py`: `WIDE_DEFINITIONS`, `gamut_of(name)`, `sdr_counterpart(identifier)`,
   `wide(cmap)`; tables for headrooms 2, 4, 8 and 16.
   Tests: fits P3 and BT.2020, goes outside sRGB, richer than version 3, lightness rises for all vision, ends at
   black and exact white, the old tables' digests unchanged.
2. `hdr_view(..., gamut="srgb")`. Tests: the SDR picture equals the sRGB view's; light is the same in both.
3. `Declaration.colour_gamut` and the validator. Tests: missing, wrong and unknown gamuts fail; colours outside a
   stated gamut fail; the data is read back from a P3 PNG.
4. `mpl.imshow(..., gamut=)`, `savefig_hdr("x.png")`. Tests: exact codes, covered pixels stay SDR, the file
   validates, JPEG refused, smooth interpolation refused.
5. `docs/check/gamut/`: a pattern that is visible only where P3 is shown, with controls. A shape must differ from its
   square only in negative BT.709 components: with the plain primaries, Chromium showed the shapes on an sRGB screen,
   because it dims an HDR picture there instead of clipping it.
6. Profile 6.8 to 6.10, 8.1 and Annex E; API reference, namespace page, changelog.

Inputs most likely to catch someone out, each with a test: `cmap="fire-p3"` given directly; an unregistered
headroom (the table is carried); `gamut="p3"` with an old version such as `fire/2`; NaN and masked pixels; a figure
with both a P3 and an sRGB image.
