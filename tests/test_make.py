"""The Make page (docs/make/): a UDeep figure from a file of numbers, in the browser, with nothing installed.

Its own scripts are run in node as the page loads them (tests/make_run.mjs), with the Rust core built as
WebAssembly. What they read must be the numbers the file holds, and what they write must be what the Python package
writes for the same data and choices: the same declaration, the same SDR figure (by its digest), files the validator
passes, and a 16-bit PNG the data reads back out of.

Skipped without node, cargo, or the wasm32-unknown-unknown target.
"""
import dataclasses
import json
import shutil
import struct
import subprocess
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from udeep import Declaration, core, hdr_view, read_metadata, read_png_data, to_xmp, write_png_pq
from udeep.metadata import data_steps, data_steps_pq16, digest_data, digest_sdr, rounding_to_noise
from udeep.validate import validate

ROOT = Path(__file__).resolve().parents[1]
DOCS, CORE = ROOT / "docs", ROOT / "core"
RUN = Path(__file__).with_name("make_run.mjs")
NODE, CARGO, RUSTC = shutil.which("node"), shutil.which("cargo"), shutil.which("rustc")
TARGET = "wasm32-unknown-unknown"


def target_installed() -> bool:
    if RUSTC is None:
        return False
    found = subprocess.run([RUSTC, "--print", "target-libdir", "--target", TARGET], capture_output=True, text=True,
                           check=False)
    return found.returncode == 0 and Path(found.stdout.strip()).is_dir()


pytestmark = pytest.mark.skipif(NODE is None or CARGO is None or not target_installed(),
                                reason=f"needs node, cargo and the {TARGET} target")


@pytest.fixture(scope="module")
def wasm() -> Path:
    """The core as the Make page loads it: with the JPEG and PNG writers (tools/make_view.py builds the same)."""
    built = subprocess.run([CARGO, "build", "--release", "--target", TARGET, "--features", "jpeg,png", "--target-dir",
                            str(CORE / "target" / "make")], cwd=CORE, capture_output=True, text=True, check=False)
    assert built.returncode == 0, built.stderr[-2000:]
    return CORE / "target" / "make" / TARGET / "release" / "udeep_core.wasm"


@pytest.fixture(autouse=True)
def reference_only():
    """The Python side is the NumPy reference, whatever core this machine has: the page's core is checked against it."""
    was = core.enabled()
    core.enable(False)
    yield
    core.enable(was)


def run(wasm: Path, file: Path, choices: dict, out: Path) -> dict:
    spec = out / "choices.json"
    spec.write_text(json.dumps(choices), encoding="utf-8")
    ran = subprocess.run([NODE, str(RUN), DOCS.as_uri() + "/", str(wasm), str(file), str(spec), str(out)],
                         capture_output=True, text=True, check=False)
    if ran.returncode != 0:
        said = [line for line in ran.stderr.splitlines() if line.lstrip().startswith(("Error:", "RangeError:", "TypeError:"))]
        raise RuntimeError(said[0] if said else ran.stderr[-500:] or "node failed")
    return json.loads(ran.stdout)


def read_back(wasm, file, out, flip=False) -> np.ndarray:
    result = run(wasm, file, {"readOnly": True, "flip": flip}, out)
    return np.fromfile(out / "read.f64", dtype="<f8").reshape(result["height"], result["width"])


# ---- reading: every format gives the file's own numbers

def frame(height=96, width=128, seed=20261202) -> np.ndarray:
    """A 12-bit detector frame: a smooth scene, one bright feature, read noise."""
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[:height, :width] / np.array([height, width])[:, None, None]
    image = 200.0 + 500.0 * x + 250.0 * np.sin(6.0 * y) ** 2
    image += 3000.0 * np.exp(-0.5 * (((x - 0.7) ** 2 + (y - 0.35) ** 2) / 0.05 ** 2))
    return np.clip(np.round(image + rng.normal(0.0, 3.0, image.shape)), 0.0, 4095.0)


def fits(path: Path, data: np.ndarray, bitpix: int, cards: dict | None = None, extension: bool = False) -> None:
    """A FITS file written by hand from the standard: big-endian, 2880-byte blocks."""
    def header(entries):
        text = "".join(f"{k:<8}= {v:>20}".ljust(80) if not isinstance(v, str) else f"{k:<8}= '{v}'".ljust(80)
                       for k, v in entries) + "END".ljust(80)
        return text.encode("ascii").ljust(-(-len(text) // 2880) * 2880, b" ")
    kind = {16: ">i2", 32: ">i4", -32: ">f4", -64: ">f8", 8: "u1"}[bitpix]
    body = np.ascontiguousarray(data).astype(kind).tobytes()
    body = body.ljust(-(-len(body) // 2880) * 2880, b"\0")
    image = [("BITPIX", bitpix), ("NAXIS", 2), ("NAXIS1", data.shape[1]), ("NAXIS2", data.shape[0]),
             *(cards or {}).items()]
    if extension:
        primary = header([("SIMPLE", "T"), ("BITPIX", 8), ("NAXIS", 0), ("EXTEND", "T")]).replace(b"'T'", b"  T")
        ext = header([("XTENSION", "IMAGE"), *image, ("PCOUNT", 0), ("GCOUNT", 1)])
        path.write_bytes(primary + ext + body)
    else:
        path.write_bytes(header([("SIMPLE", "T"), *image]).replace(b"'T'", b"  T") + body)


def test_fits_gives_its_numbers_scaled_as_it_says(wasm, tmp_path):
    data = frame()
    raw = data - 32768.0                                     # unsigned 16-bit counts, stored the FITS way
    fits(tmp_path / "a.fits", raw, 16, {"BZERO": 32768, "BSCALE": 1, "BUNIT": "adu"})
    result = run(wasm, tmp_path / "a.fits", {"readOnly": True}, tmp_path)
    assert result["unit"] == "adu"
    assert np.array_equal(read_back(wasm, tmp_path / "a.fits", tmp_path), data)
    floats = data.astype(np.float32) / 7.0
    fits(tmp_path / "b.fits", floats, -32, extension=True)
    assert np.array_equal(read_back(wasm, tmp_path / "b.fits", tmp_path), floats.astype(np.float64))
    assert np.array_equal(read_back(wasm, tmp_path / "b.fits", tmp_path, flip=True), np.flipud(floats).astype(np.float64))


@pytest.mark.parametrize("mode,compression", [("I;16", None), ("F", None), ("F", "tiff_adobe_deflate"),
                                              ("I;16", "tiff_adobe_deflate")])
def test_tiff_gives_its_numbers(wasm, tmp_path, mode, compression):
    data = frame()
    stored = data.astype(np.uint16) if mode == "I;16" else (data / 3.0).astype(np.float32)
    path = tmp_path / "a.tif"
    Image.fromarray(stored).save(path, compression=compression)
    assert np.array_equal(read_back(wasm, path, tmp_path), stored.astype(np.float64))


def test_png_gives_its_codes_and_refuses_a_picture(wasm, tmp_path):
    data = frame()
    Image.fromarray(data.astype(np.uint16) * 16).save(tmp_path / "a.png")
    assert np.array_equal(read_back(wasm, tmp_path / "a.png", tmp_path), data * 16)
    colour = np.zeros((8, 8, 3), np.uint8)
    colour[..., 0] = 200
    Image.fromarray(colour).save(tmp_path / "b.png")
    with pytest.raises(RuntimeError, match="colour picture"):
        read_back(wasm, tmp_path / "b.png", tmp_path)


def test_text_and_npy_give_their_numbers(wasm, tmp_path):
    data = frame(12, 9) / 3.0
    data[2, 4] = np.nan
    lines = ["x0,x1,x2,x3,x4,x5,x6,x7,x8"] + [",".join("" if np.isnan(v) else repr(float(v)) for v in row) for row in data]
    (tmp_path / "a.csv").write_text("\n".join(lines), encoding="utf-8")
    np.testing.assert_array_equal(read_back(wasm, tmp_path / "a.csv", tmp_path), data)
    np.save(tmp_path / "a.npy", data.astype(np.float32))
    np.testing.assert_array_equal(read_back(wasm, tmp_path / "a.npy", tmp_path), data.astype(np.float32).astype(np.float64))
    np.save(tmp_path / "b.npy", frame().astype(">i2"))
    assert np.array_equal(read_back(wasm, tmp_path / "b.npy", tmp_path), frame())


# ---- making: the page's files are the Python package's

def reference(data: np.ndarray, c: dict) -> tuple[Declaration, Declaration, object]:
    """What the Python package declares for the same data and choices, as examples/detector_record.py makes it."""
    stretch = {"kind": c["stretch"], "lo": c["low"], "hi": c["high"], "width": c.get("stretchWidth", 1.0)}
    view = hdr_view(data, c["preset"], c["knee"], stretch, c["headroom"], c["map"])
    m = view.mapping
    noise = None if c["noise"][0] == "unknown" else (c["noise"][0], float(c["noise"][1]))
    common = {**dataclasses.asdict(m), "data_unit": c["unit"], "knee_rule": f"{c['kneeRule']}; {c['why']}",
              "noise_model": noise[0] if noise else "unknown", "noise_parameter": noise[1] if noise else None,
              "preset": c["preset"], "derived_mask": view.derived_mask,
              "derived_masked": view.derived_masked if view.derived_mask else 0,
              "data_digest": digest_data(data), "data_digest_sha3": digest_data(data, "sha3-256"),
              "sdr_digest": digest_sdr(view.sdr), "sdr_digest_sha3": digest_sdr(view.sdr, "sha3-256"),
              "data_source": c.get("source") or None}
    made = []
    for steps in (data_steps(m, scaled_by=c["headroom"]), data_steps_pq16(m)):
        against = rounding_to_noise(m, noise, steps=steps) if noise else None
        made.append(Declaration(**common, max_data_step=float(steps[1].max()),
                                rounding_to_noise=against["worst"] if against else None,
                                record="data-record" if against and against["meets"] else "rendering"))
    return made[0], made[1], view


def same(found: Declaration, expected: Declaration) -> None:
    a, b = dataclasses.asdict(found), dataclasses.asdict(expected)
    for name in ("max_data_step", "rounding_to_noise"):          # the core and NumPy agree to the golden tolerance
        x, y = a.pop(name), b.pop(name)
        assert (x is None) == (y is None), name
        if x is not None:
            assert x == pytest.approx(y, rel=1e-9), name
    assert a == b


CASES = {
    "detector, grey, extend, noise known": (frame(), {
        "unit": "counts", "kneeRule": "preset", "why": "white at 1,000 counts", "knee": 1000.0, "low": 0.0,
        "high": 4095.0, "stretch": "linear", "headroom": 4, "map": "grey", "preset": "extend",
        "noise": ["constant", 3.0], "source": "https://example.org/frame-1", "png": True}),
    "sparkle, fire, highlight, log, no data": (None, {
        "unit": "Jy/beam", "kneeRule": "statistical", "why": "five times the noise above the median", "knee": 40.0,
        "low": 1.0, "high": 900.0, "stretch": "log", "headroom": 8, "map": "fire/3", "preset": "highlight",
        "noise": ["unknown"], "png": True}),
    "asinh, ice, extend": (None, {
        "unit": "K", "kneeRule": "physical", "why": "the boiling point", "knee": 373.0, "low": 250.0, "high": 900.0,
        "stretch": "asinh", "stretchWidth": 40.0, "headroom": 2, "map": "ice/3", "preset": "extend",
        "noise": ["relative", 0.01], "png": False}),
}


def sparkle() -> np.ndarray:
    rng = np.random.default_rng(5)
    d = 5.0 + 30.0 * rng.random((80, 100))
    d[20:40, 30:60] = 200.0 + 600.0 * rng.random((20, 30))       # a bright block, lifted
    for _ in range(60):                                          # lone bright pixels, held by Highlight
        d[rng.integers(80), rng.integers(100)] = 500.0
    d[3, 3] = d[70, 90] = np.nan
    return d


@pytest.mark.parametrize("name", list(CASES))
def test_the_pages_figure_is_the_packages(wasm, tmp_path, name):
    data, choices = CASES[name]
    data = sparkle() if data is None else data
    if name.startswith("asinh"):
        data = 250.0 + 650.0 * np.random.default_rng(9).random((64, 64)) ** 3
    np.save(tmp_path / "data.npy", data)
    result = run(wasm, tmp_path / "data.npy", choices, tmp_path)
    jpeg_decl, png_decl, view = reference(data, choices)

    same(read_metadata(tmp_path / "made_hdr.jpg"), jpeg_decl)
    assert result["lifted"] == int(np.sum(view.y > 1.0 + 1e-9))
    if choices["preset"] == "highlight":
        assert result["held"] == view.derived_masked > 0
    report = validate(tmp_path / "made_hdr.jpg", expected=(np.nan_to_num(view.sdr), np.nan_to_num(view.hdr)), data=data)
    assert report.ok, str(report)
    assert result["caption"].startswith(jpeg_decl.data_unit) or jpeg_decl.data_unit in result["caption"]
    if choices["png"]:
        same(read_metadata(tmp_path / "made_pq16.png"), png_decl)
        report = validate(tmp_path / "made_pq16.png", data=data, sdr=tmp_path / "made_hdr.jpg")
        # the package's own PNG of the same figure: the page's must fare exactly as it does
        write_png_pq(np.nan_to_num(view.hdr), tmp_path / "package_pq16.png", xmp=to_xmp(png_decl))
        theirs = validate(tmp_path / "package_pq16.png", data=data, sdr=tmp_path / "made_hdr.jpg")
        assert [(c.name, c.status) for c in report.checks] == [(c.name, c.status) for c in theirs.checks], str(report)
        back, _ = read_png_data(tmp_path / "made_pq16.png")
        np.testing.assert_array_equal(back, read_png_data(tmp_path / "package_pq16.png")[0])
        if choices["preset"] == "extend":
            assert report.ok, str(report)
        else:     # profile open issue: a held pixel carries no data, so it cannot be read back (the page says so)
            assert report.status("data read back") == "fail"
    else:
        assert not (tmp_path / "made_pq16.png").exists()


def test_the_page_refuses_a_figure_with_no_reason_for_white(wasm, tmp_path):
    np.save(tmp_path / "data.npy", frame())
    choices = {**CASES["detector, grey, extend, noise known"][1], "why": "  "}
    with pytest.raises(RuntimeError, match="why white"):
        run(wasm, tmp_path / "data.npy", choices, tmp_path)


def test_the_pages_files_are_the_projects_own():
    """The page loads the binding and tables the live view carries (tools/make_view.py keeps them current)."""
    page = (DOCS / "make" / "index.html").read_text(encoding="utf-8")
    for script in ("../view/udeepwasm.js", "readers.js", "figure.js", "make.js"):
        assert f'src="{script}"' in page
