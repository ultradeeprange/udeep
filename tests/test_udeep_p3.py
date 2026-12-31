"""The Display P3 colour maps: the tables, the view, what a file states, and a whole figure saved as a PNG."""
import dataclasses
import importlib
from pathlib import Path

import matplotlib
import numpy as np
import pytest

matplotlib.use("Agg")
import matplotlib.pyplot as plt

import udeep.mpl as hp
from udeep import core, hdr_view, read_metadata, read_png_data, to_xmp, write_png_pq
from udeep.color import REF_WHITE_NITS, srgb_to_bt2020, srgb_to_p3, srgb_to_xyz, xyz_to_jzazbz
from udeep.export import pq16_codes, read_png_pq
from udeep.metadata import Declaration, data_steps_pq16, digest_data, digest_sdr, rounding_to_noise
from udeep.validate import validate
from udeep.vision import report

cm = importlib.import_module("udeep.cmap")           # the package also exports a function called cmap
NAMES, HEADROOMS = ("fire-p3", "ice-p3"), cm.REGISTERED_HEADROOMS
STRETCH = {"kind": "linear", "lo": 0.0, "hi": 100.0}
NOISE = ("constant", 1.0)
EACH = pytest.mark.parametrize("name", NAMES)
AT = pytest.mark.parametrize("headroom", HEADROOMS)


def data(size: int = 60) -> np.ndarray:
    """A made-up ramp from 0 to 100 with a different value at every pixel."""
    return np.linspace(0.0, 100.0, size * size).reshape(size, size)


def chroma(table) -> float:
    jab = xyz_to_jzazbz(srgb_to_xyz(table.below.astype(np.float64)) * REF_WHITE_NITS)
    grey = xyz_to_jzazbz(srgb_to_xyz(np.ones((1, 3))) * REF_WHITE_NITS)
    return float(np.hypot(jab[:, 1] - grey[0, 1], jab[:, 2] - grey[0, 2]).mean())


# ---- the tables

@EACH
@AT
def test_every_colour_fits_display_p3_and_bt2020_and_some_are_outside_srgb(name, headroom):
    t = cm.table(name, headroom)
    for segment, top in ((t.below, 1.0), (t.above, headroom)):
        rgb = segment.astype(np.float64)
        slack = cm.GAMUT_SLACK * top
        assert srgb_to_p3(rgb).min() >= -slack and srgb_to_p3(rgb).max() <= top + slack
        assert srgb_to_bt2020(rgb).min() >= -slack              # the PQ file holds BT.2020, and nothing below zero
    assert t.below.min() < -0.01                                 # what sRGB could not have shown
    assert cm.outside(t, cm.DISPLAY_P3) <= cm.GAMUT_SLACK < cm.outside(t, cm.SRGB)


@EACH
@AT
def test_lightness_rises_at_every_node_for_every_kind_of_vision(name, headroom):
    found = report(cm.table(name, headroom))
    assert all(v["lightness_rises"] for v in found.values()), found
    assert min(v["length_kept"] for v in found.values()) > 0.7


@EACH
@AT
def test_a_table_runs_from_black_to_exact_white_and_is_what_the_generator_makes(name, headroom):
    t, made = cm.table(name, headroom), cm.generate(name, headroom)
    assert not t.below[0].any() and np.array_equal(t.above[-1], np.full(3, headroom, np.float32))
    assert np.array_equal(t.below, cm.table(name, 2.0).below)               # below white, no headroom in it
    assert np.allclose(np.concatenate([t.below, t.above]), np.concatenate([made.below, made.above]), rtol=2e-6, atol=2e-6)


@EACH
def test_no_step_at_white(name):
    """Below white a channel stops at 1 and above it at the headroom. A colour standing at that ceiling would jump
    where it lifts, and two data values would share a code: so none stands there."""
    assert srgb_to_p3(cm.table(name, 4.0).below).max() < 0.99
    rgb = cm.cmap(np.linspace(0.9, 1.1, 201), name, 4.0)
    saturation = np.ptp(rgb, axis=-1) / rgb.max(axis=-1)
    assert np.abs(np.diff(saturation)).max() < 0.01


@pytest.mark.parametrize(("name", "least"), [("fire", 1.14), ("ice", 1.22)])
def test_the_p3_map_is_richer_than_the_srgb_one(name, least):
    assert chroma(cm.table(f"{name}-p3", 4.0)) > least * chroma(cm.table(name, 4.0))      # measured 1.17 and 1.25


def test_names_versions_and_counterparts():
    assert cm.identifier("fire-p3") == "fire-p3/1" and cm.identifier("fire") == "fire/3"
    assert cm.parse("ice-p3/1") == ("ice-p3", 1)
    assert cm.parse("ice-p3/3") is None and cm.parse("ice-p3") is None
    assert cm.sdr_counterpart("fire-p3/1") == "fire/3" and cm.sdr_counterpart("ice/2") == "ice/2"
    assert cm.sdr_counterpart("grey") == "grey"
    assert cm.widened("fire", "p3") == cm.widened("fire/3", "p3") == cm.widened("fire-p3/1", "p3") == "fire-p3/1"
    assert cm.widened("fire-p3", "p3") == "fire-p3" and cm.widened("ice/2", "srgb") == "ice/2"
    for name, words in (("grey", "no colour"), ("fire/2", "no Display P3"), ("viridis", "no Display P3")):
        with pytest.raises(ValueError, match=words):
            cm.widened(name, "p3")
    with pytest.raises(ValueError, match="gamut"):
        cm.widened("fire", "rec2020")
    with pytest.raises(ValueError, match="version"):
        cm.table("fire-p3", 4.0, 3)


# ---- the view

@pytest.mark.parametrize("fast", [False, True])
@pytest.mark.parametrize("headroom", [4.0, 3.0])                 # 3 has no published table
def test_only_the_hdr_colours_change(fast, headroom):
    if fast and not core.available():
        pytest.skip("the Rust core is not here")
    values = data(); values[0, 0] = np.nan
    mask = values > 99.0
    was = core.enabled(); core.enable(fast)
    try:
        plain = hdr_view(values, "extend", 50.0, STRETCH, headroom, "ice", mask=mask)
        wide = hdr_view(values, "extend", 50.0, STRETCH, headroom, "ice", mask=mask, gamut="p3")
        same = hdr_view(values, "extend", 50.0, STRETCH, headroom, "ice-p3", mask=mask)
    finally:
        core.enable(was)
    assert np.array_equal(wide.sdr, plain.sdr, equal_nan=True) and np.array_equal(wide.y, plain.y, equal_nan=True)
    assert np.array_equal(wide.hdr, same.hdr, equal_nan=True) and wide.mapping == same.mapping
    assert np.nanmin(plain.hdr) >= 0.0 > np.nanmin(wide.hdr)
    assert np.isnan(wide.hdr[0, 0]).all() and np.nanmax(srgb_to_p3(wide.hdr[mask])) <= 1.0 + 1e-6
    assert wide.mapping.colour_map == "ice-p3/1" and wide.mapping.sdr == plain.mapping
    assert (wide.mapping.colour_map_table is None) == (headroom == 4.0)


# ---- what a file states

def declared(values, view, **changes) -> Declaration:
    steps = data_steps_pq16(view.mapping)
    ratio = rounding_to_noise(view.mapping, NOISE, steps=steps)
    return Declaration(**{**dataclasses.asdict(view.mapping), "data_unit": "K", "knee_rule": "preset; a test",
                          "noise_model": NOISE[0], "noise_parameter": NOISE[1], "max_data_step": float(steps[1].max()),
                          "rounding_to_noise": ratio["worst"], "data_digest": digest_data(values),
                          "sdr_digest": digest_sdr(view.sdr), "record": "data-record", **changes})


def test_the_gamut_is_stated_and_must_be_right():
    values = data(); view = hdr_view(values, "extend", 50.0, STRETCH, 4.0, "fire", gamut="p3")
    d = declared(values, view, colour_gamut="display-p3")
    assert b'udeep:ColourGamut="display-p3"' in to_xmp(d)
    for wrong in (None, "bt2020"):
        with pytest.raises(ValueError, match="colour_gamut"):
            declared(values, view, colour_gamut=wrong)
    plain = hdr_view(values, "extend", 50.0, STRETCH, 4.0, "fire")
    assert b"ColourGamut" not in to_xmp(declared(values, plain))
    with pytest.raises(ValueError, match="colour_gamut"):
        declared(values, plain, colour_gamut="display-p3")


@pytest.mark.parametrize("name", ["fire", "ice"])
@pytest.mark.parametrize("headroom", [2.0, 4.0, 8.0, 16.0, 3.0])
def test_a_p3_png_validates_and_gives_its_data_back(tmp_path, name, headroom):
    values = data(); view = hdr_view(values, "extend", 50.0, STRETCH, headroom, name, gamut="p3")
    path = tmp_path / "p3.png"
    write_png_pq(view.hdr, path, xmp=to_xmp(declared(values, view, colour_gamut="display-p3")))
    found = validate(path, data=values, sdr_digest=digest_sdr(view.sdr))
    assert found.ok and found.status("gamut") == found.status("data read back") == "pass", str(found)
    back, d = read_png_data(path)
    assert np.abs(back - values).max() <= d.max_data_step and d.colour_gamut == "display-p3"


def test_a_file_whose_colours_leave_the_gamut_it_states_fails(tmp_path):
    values = data(); plain = hdr_view(values, "extend", 50.0, STRETCH, 4.0, "fire")
    wide = hdr_view(values, "extend", 50.0, STRETCH, 4.0, "fire", gamut="p3")
    path = tmp_path / "wrong.png"
    write_png_pq(wide.hdr, path, xmp=to_xmp(declared(values, plain)))             # P3 pixels, an sRGB declaration
    found = validate(path)
    assert not found.ok and found.status("gamut") == "fail", str(found)
    # an unregistered map whose carried table is P3, with nothing said about it
    table = cm.table("fire-p3", 3.0).to_text()
    other = dataclasses.replace(wide.mapping, colour_map="mine/1", colour_map_table=table, reference_headroom=3.0)
    d = Declaration(**{**dataclasses.asdict(declared(values, plain)), **dataclasses.asdict(other), "record": "rendering"})
    write_png_pq(other.colours(other.light(values)), path, xmp=to_xmp(d))
    found = validate(path)
    assert found.status("metadata") == "fail" and "outside srgb" in str(found), str(found)


# ---- a whole figure

def figure(values=None, cover=False, bar=True, **kw):
    fig, ax = plt.subplots(figsize=(4, 3), dpi=100)
    values = data() if values is None else values
    img = hp.imshow(ax, values, **{**dict(mode="extend", knee=50.0, stretch=STRETCH, headroom=4.0, cmap="fire", unit="K",
                                          knee_rule="preset; a test", noise=NOISE, gamut="p3"), **kw})
    if bar:
        hp.colorbar(img, ax, label="K")
    if cover:
        ax.axhspan(20, 40, color="white", alpha=0.5)
    return fig, ax, img


@pytest.mark.parametrize("tight", [True, False])
def test_a_figure_saved_as_a_png_holds_the_images_own_colours(tmp_path, tight):
    fig, _ax, img = figure()
    path = tmp_path / "figure.png"
    before = img.get_array().copy()
    hp.savefig_hdr(fig, path, tight=tight)
    assert np.array_equal(img.get_array(), before)                                 # the figure is as it was
    light = read_png_pq(path)
    own = {tuple(c) for layer in hp.layers(fig) for c in pq16_codes(layer.hdr).reshape(-1, 3)}
    own |= {tuple(c) for c in pq16_codes(hp._LINEAR[hp._render(fig, tight)]).reshape(-1, 3)}
    got = {tuple(c) for c in pq16_codes(light).reshape(-1, 3)}
    assert got <= own                              # to the last of 16 bits: nothing went through an 8-bit render
    centre = pq16_codes(img._udeep["view"].hdr).reshape(-1, 3)
    assert len(got & {tuple(c) for c in centre}) > 0.9 * len({tuple(c) for c in centre})
    found = hp.validate(fig, path, tight=tight)
    assert found.ok and found.status("gamut") == found.status("sdr link") == found.status("data link") == "pass", str(found)
    d = read_metadata(path)
    assert d.colour_map == "fire-p3/1" and d.record == "rendering" and "Display P3" in hp.caption(fig)
    plt.close(fig)


def test_what_is_drawn_over_the_image_keeps_its_sdr_colour(tmp_path):
    fig, ax, _img = figure(cover=True)
    path = tmp_path / "covered.png"
    hp.savefig_hdr(fig, path, tight=False)
    row = int(fig.bbox.height - ax.transData.transform((30, 30))[1]); column = int(ax.transData.transform((30, 30))[0])
    light, base = read_png_pq(path), hp._LINEAR[hp._render(fig)]
    assert np.allclose(light[row, column], base[row, column], atol=1e-3) and light.max() > 3.0
    plt.close(fig)


def test_the_ordinary_figure_is_the_srgb_one():
    wide, plain = figure()[0], figure(gamut="srgb")[0]
    assert np.array_equal(hp._render(wide), hp._render(plain))
    plt.close(wide); plt.close(plain)


def test_the_saved_ordinary_figure_and_its_jpeg_are_what_the_png_names(tmp_path):
    fig, plain = figure()[0], figure(gamut="srgb")[0]
    hp.savefig_hdr(fig, tmp_path / "p3.png")
    fig.savefig(tmp_path / "sdr.png", bbox_inches="tight", pad_inches=0.1)
    hp.savefig_hdr(plain, tmp_path / "plain.jpg")
    for sdr in ("sdr.png", "plain.jpg"):
        found = validate(tmp_path / "p3.png", sdr=tmp_path / sdr)
        assert found.status("sdr link") == "pass", str(found)
    plt.close(fig); plt.close(plain)


def test_an_srgb_figure_can_be_a_png_too_and_a_missing_value_stays_as_in_the_sdr(tmp_path):
    values = data(); values[10:20, 10:20] = np.nan
    fig, _ax, _img = figure(values, gamut="srgb")
    hp.savefig_hdr(fig, tmp_path / "plain.png")
    found = hp.validate(fig, tmp_path / "plain.png")
    assert found.ok and read_metadata(tmp_path / "plain.png").colour_gamut is None, str(found)
    plt.close(fig)


def test_more_pixels_than_one_render_can_number(monkeypatch, tmp_path):
    fig, _ax, _img = figure()
    hp.savefig_hdr(fig, tmp_path / "one.png")
    numbered = hp._numbered
    monkeypatch.setattr(hp, "INDEX_BITS", 8)
    assert len(numbered(hp.layers(fig))) == 2
    hp.savefig_hdr(fig, tmp_path / "two.png")
    assert np.array_equal(read_png_pq(tmp_path / "one.png"), read_png_pq(tmp_path / "two.png"))
    plt.close(fig)


def test_what_cannot_be_saved_says_why(tmp_path):
    fig, ax, _img = figure()
    with pytest.raises(ValueError, match="PNG"):
        hp.savefig_hdr(fig, tmp_path / "figure.jpg")
    assert not (tmp_path / "figure.jpg").exists()
    plt.close(fig)
    fig, ax, _img = figure(interpolation="bilinear")
    with pytest.raises(ValueError, match="nearest"):
        hp.savefig_hdr(fig, tmp_path / "smooth.png")
    plt.close(fig)
    fig, axes = plt.subplots(1, 2)
    for ax, gamut in zip(axes, ("p3", "srgb")):
        hp.imshow(ax, data(), mode="extend", knee=50.0, stretch=STRETCH, headroom=4.0, unit="K", noise=NOISE,
                  knee_rule="preset; a test", gamut=gamut)
    with pytest.raises(ValueError, match="more than one mapping"):
        hp.savefig_hdr(fig, tmp_path / "mixed.png")
    plt.close(fig)
    fig, ax, _img = figure(alpha=0.5, bar=False)
    with pytest.raises(ValueError, match="above white|translucent"):
        hp.savefig_hdr(fig, tmp_path / "translucent.png")
    plt.close(fig)


# ---- the device check (docs/check/gamut/, tools/make_device_tests.py)

def test_the_checks_shapes_differ_from_their_squares_only_outside_srgb():
    """A shape brighter than its square in sRGB numbers would be seen on an sRGB screen too, wherever a browser dims
    an HDR picture instead of clipping it (Chromium does), and the check would say P3 of a screen without it."""
    folder = Path(__file__).resolve().parents[1] / "docs" / "check" / "gamut"
    wide, plain = read_png_pq(folder / "p3.png"), read_png_pq(folder / "srgb.png")
    assert np.abs(np.maximum(wide, 0.0) - np.maximum(plain, 0.0)).max() < 1e-3
    for square in range(3):
        part = np.s_[:, 300 * square:300 * (square + 1)]
        shape = wide[part].min(axis=-1) < -0.005
        assert 0.05 < shape.mean() < 0.5 and np.ptp(plain[part].reshape(-1, 3), axis=0).max() == 0.0
    assert srgb_to_p3(wide).min() > -1e-3
