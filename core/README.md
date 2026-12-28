# udeep-core

The mapping from scientific data to light and colour, as the UDeep Figure Profile defines it, in Rust,
with a C interface. It is a port of the Python reference (`../src/udeep`) and is held to the same golden
vectors (`../src/udeep/golden.json`).

    value x  ->  position t in [0, 1]  ->  light y, in multiples of SDR white  ->  linear RGB, same unit

**Status: the whole contract.** Every golden case is reproduced. Python remains the reference implementation (design decision D16).

| In the core | Not yet |
|---|---|
| scale and its inverse; the tone curve | the validator |
| the `Mapping` record: position, light, fair SDR light, and the inverse (light back to data) | reading metadata back (parsing XMP) |
| colour-map tables: lookup by linear interpolation; their digests | |
| PQ and sRGB encoding | |
| the `isolated-3x3` mask rule | |
| the bytes of the ISO 21496-1 gain-map block | |
| the data and pixel digests (its own SHA-256 and SHA3-256, checked against the FIPS 180-4 and FIPS 202 examples) | |
| stored levels and the data criterion, for each noise model | |
| a parallel loop on standard-library threads, bit-identical to the serial one | |
| the declared metadata's serialised form and the generated caption, byte for byte | |
| the reference's checks on a mapping record and on a declaration | |
| a C interface over buffers, with error codes | |
| **with the `jpeg` feature:** a gain-map JPEG writer (Ultra HDR layout, ISO 21496-1 block, the declared metadata) and reader | |
| **with the `png` feature:** a 16-bit PQ PNG writer and reader (`cICP`, the declaration as XMP): the form in which a file can be a data record | |
| the stored levels of a 16-bit PQ file (`levels_pq16`), with no feature needed | |
| **a WebAssembly build** of the same C interface, with a JavaScript binding (see [WebAssembly](#webassembly)) | |

The Python package carries the library (`setup.py` builds it into the wheel), and the Julia package binds the same
C interface (`../julia/UDeepCore`). On x86-64 the library is built twice, for any processor and with
`-C target-cpu=x86-64-v3` (AVX2, FMA, BMI2 and the rest), as `udeep_core_v3` beside the first. Both packages open
the first and ask it (`udeep_processor_x86_64_v3`) whether this processor can run the second, which would stop on
an older one at its first wider instruction; `udeep_built_for_x86_64_v3` says which build a library is. The two
give the same bytes, since Rust does not fuse a multiply and an add unless asked (`tests/test_udeep_rust.py`
checks it, and `tools/check_wheel.py` checks each x86-64 wheel). `UDEEP_CORE_V3=0` keeps the first.

By default the library depends on no other crate and reads or writes no image formats. The gain-map JPEG writer
is behind the `jpeg` feature, which brings in two pure-Rust crates, `jpeg-encoder` and `jpeg-decoder` (both
MIT or Apache-2.0). Files it writes are read and validated by the Python reference in the tests: the declaration
comes back field for field, the validator passes, and the pixels agree with the reference writer's to within
the difference between two JPEG encoders. It draws nothing.

## Build and test

    cargo test                      # all 101 golden cases, each to its own stated tolerance
    cargo test --features jpeg,png      # the same, and the gain-map JPEG writer's own test
    cargo build --release           # target/release/udeep_core.dll (.so, .dylib)
    cargo build --release --features jpeg,png     # the same, with the gain-map JPEG writer
    cargo clippy --all-targets --features jpeg,png -- -D warnings
    cargo build --release --target wasm32-unknown-unknown --features jpeg,png
                                    # target/wasm32-unknown-unknown/release/udeep_core.wasm

The test fails if any case is skipped, and a second test fails if the golden file no longer holds the kinds and
numbers of cases this port was written against.

## What is refused

The core refuses what the reference refuses, so that a record or a file made here is one the reference reads.

A mapping record (`Mapping::validate`, `udeep_mapping_validate`, and every buffer function):

| Code | Refused |
|---|---|
| 2 `UNKNOWN_STRETCH` | a stretch code that is not one of the four |
| 10 `NOT_FINITE` | a NaN or an infinity in the range, the knee, the headroom, the stretch width or the offset |
| 3 `BAD_RANGE` | `range_high` not above `range_low`; a log stretch starting at or below zero |
| 6 `BAD_STRETCH_PARAMETER` | a stretch width not above zero; a proportional mapping that starts away from zero, has an offset, does not end at `knee * reference_headroom` (to a relative 1e-9), or has an exit slope other than 1 |
| 4 `KNEE_OUTSIDE_RANGE` | a knee outside the range, or at a position within 1e-6 of the bottom, or within 1e-6 of the top without being exactly at it |
| 5 `BAD_HEADROOM` | a headroom below 1; an exit slope outside 0..3 |

A proportional mapping is light = value / knee over the whole range (profile 6.6); the conditions on it are the
ones under which the curve above the knee is that straight line.

A declaration (`Declaration::validate`, which `description` runs first and so returns a `Result`): a version
other than 0.3 or an image state other than `data-referred`; `max_data_step` or `noise_parameter` that is not a
finite number above zero; `rounding_to_noise` that is not finite or is negative; pixels held by a derived mask
that is not named; and everything the reference checked before (unit, noise model, mapping, knee rule, headroom
above 1, record). The core does not parse XMP, so unlike the reference it does not read its own text back.

The gain-map writer stores a pixel the figure does not lift with a gain of exactly 1, and before it returns a
file it decodes its own gain map and lowers it wherever the figure would read above the brightest value given,
until nothing does (`gain_within_peak`; 0.1 to 0.2 s per megapixel on the development machine, none of 271 test
figures over its headroom on this crate's decoder, at worst 1.045 x when read with Pillow). A file it cannot bring within its headroom is refused
(`WriteError::Headroom`, code 9), which happens only below gain quality 100.

The gain-map writer refuses an infinite HDR value (`WriteError::Range`, code 8): its gain has no bound. A NaN in
either figure is written as 0, as the reference writes it, because that is how a view marks a pixel with no data.
It refuses a headroom that is not a finite number above 1 (code 8), as the reference does.

The levels functions refuse more than `UDEEP_MAX_SAMPLES` (2^26) samples (code 11): the work grows with the
count, and a count near the top of a `size_t` would keep a call busy for years.

## How numbers are written

In the metadata, a number is the shortest text that reads back to the same float64 (`float_text`), in the form
of Python's `repr` without the `.0` of a whole number: `4`, `0.1`, `1700000002.3456`, `1e+16`, `1e-05`. Plain
digits when the decimal exponent is -4 to 15, otherwise an exponent with a sign and at least two digits. In the
caption, six significant figures, written out in full between 0.001 and 10,000,000.

One case needs more than Rust's own formatting. When a number lies exactly half way between the two nearest
texts of the shortest length, both read back; Rust writes the upper and Python the one whose last digit is even
(884938148863529.25 is `884938148863529.3` in Rust, `884938148863529.2` in Python). `float_text` finds that case
from the number's exact digits and takes Python's choice. Checked against the reference on 462,849 doubles
(2026-10-09: random bit patterns, short decimals, powers of ten and their neighbours, and dyadic fractions, several
thousand of them the half-way case), with no difference in the metadata text, in `%.6g`, in `%.10g` or in the
caption's numbers. That check is not in the test suite; the half-way case is.

`RoundingToNoise` takes poisson and relative noise at the point of each stored level nearest zero, where that
noise is smallest, so a range that reaches zero cannot meet the criterion under them; a file states an unbounded
ratio as 1e9 (`UNBOUNDED`). `levels` with fewer than two samples takes two.

## The C interface

Header: `include/udeep_core.h` (written by hand; it must match `src/ffi.rs`). One record, `udeep_mapping`
(64 bytes: seven doubles and two 32-bit integers), and functions over buffers of `n` values. Each returns 0 or
an error code, keeps no state, and may be called from several threads.

    udeep_mapping m = { -160.0, 700.0, 240.0, 4.0, 1.0, 0.0, 1.0, UDEEP_STRETCH_LINEAR, 0 };
    if (udeep_mapping_validate(&m) != UDEEP_OK) { /* refuse it */ }
    udeep_light(&m, hu, light, n);                     /* data -> light, in multiples of SDR white */
    udeep_colours(NULL, 0, 4.0, light, rgb, n);        /* grey; pass a table for a colour map */
    udeep_value(&m, light, hu_again, n);               /* and back */

`udeep_light_parallel` starts no thread when it is asked for one, or when there are fewer than 32768 values:
the loop then runs in the caller's thread. `udeep_digest_data` with `dimensions = 0` digests one value as a
list of one, as the reference digests a scalar; `shape` may then be null.

The Python package uses the library through this interface wherever it is found (`udeep.core`): the mapping and
the colour lookup run here on every processor core, through `udeep_light_parallel`, `udeep_sdr_light_parallel`
and `udeep_colours_parallel`; gain-map JPEGs are written by `udeep_gainmap_jpeg` and read back by
`udeep_gainmap_size` and `udeep_gainmap_read`. Writer and reader use one JPEG decoder, so a file reads exactly
as its writer left it.

What a file declares goes through the same interface, so a host needs no second implementation of the metadata:

    udeep_declaration d = { m, max_step, NAN, NAN, 0, 0, TEXT("K"), TEXT("physical; melting point"),
                              TEXT("unknown"), TEXT("rendering") };  /* the other texts absent: { NULL, 0 } */
    udeep_levels(&m, NULL, 0, 4.0, 65536, 0, 0.0, &d.max_data_step, &ratio);  /* MaxDataStep, RoundingToNoise */
    udeep_description(&d, &xmp, &xmp_length);          /* the rdf:Description element the file carries */
    udeep_caption(&d, &text, &text_length);            /* the caption paragraph (profile 8.2) */
    udeep_bytes_free(xmp, xmp_length);                 /* text comes back in memory the library owns */

`udeep_levels` and `udeep_levels_pq16` give the two numbers a file states. `udeep_levels_criterion` gives the
levels and the data criterion in full, as the reference's `data_steps` and `rounding_to_noise` do: the count, the
widest level, where the first starts, the worst ratio and where it was taken, the fraction of the range over the
limit, the limit and the verdict, in one record of fixed layout (`udeep_criterion`, 64 bytes on every machine).

A declaration the profile would refuse comes back as `UDEEP_ERROR_BAD_DECLARATION`, or as the mapping record's
own code. For drawing there are `udeep_srgb_encode` / `udeep_srgb_decode`, `udeep_value_at` (position to
data value, for colour-bar ticks) and `udeep_mask_isolated` (the `isolated-3x3` rule of the Highlight preset).
`udeep_colour_table` makes a registered map's table at a reference headroom with no published table, by the
generator the published tables were made with (ported from the Python reference, in `src/cmap.rs`); the file
must then carry it. `tests/cmap.rs` makes all 24 published tables again with it: on Windows, versions 1 and 3 bit
for bit, version 2 to within 6e-13 of white, in the values almost zero that profile 6.10 describes.
`udeep_png_pq_values` reads a 16-bit PQ PNG back as data, whatever its colour map, given the mapping and table the
file declares (`udeep_values_pq16` does the same from the codes): each pixel to within half of `MaxDataStep`,
agreeing with the reference's `values_pq16` to 1e-9 of the range.

The stages of the mapping are there on their own too, with the bytes a file is checked by: `udeep_scale` (a bare
scale), `udeep_tone` (the tone curve), `udeep_pq_encode`, `udeep_digest_bytes` (the digest of any bytes, such as a
shipped table's file; `udeep_digest_bytes_sha3` with SHA3-256, as for combining the digests of a figure's images)
and `udeep_iso21496_block`. Each digest has a SHA3-256 twin (`udeep_digest_data_sha3`, `udeep_digest_pixels_sha3`):
a file declares both (profile 8.6), so that the link to its data does not rest on one hash function. They are for a host that keeps its own mapping, a viewer that
draws the curve, and a port that checks itself against the golden vectors: with them, every kind of golden case
can be reproduced through the interface. Each refuses what the reference's function refuses, and before that,
unlike the reference, a parameter that is NaN or infinite.

`../tests/test_udeep_rust.py` builds the library and calls every function through this interface from Python
(ctypes), comparing with the golden vectors and, record by record, with what the reference accepts and refuses.
It also compiles a C program against the header, with warnings as errors (MSVC `/W4 /WX` on Windows, `cc -std=c99
-Wall -Wextra -pedantic -Werror` elsewhere), and links it to the library: `tests/header_check.c` sets out a mapping
record and a declaration as a C host would, and what the library gives it is compared with the golden vectors
and the reference. A record declared in another order than the library's fails it. The test is skipped where
there is no C compiler; it has been run with MSVC 14.51 on Windows (2026-10-14).

The same C host is built three more ways, for the faults a C host makes at the interface:

- **with sanitizers**: AddressSanitizer (MSVC `/fsanitize=address`; with `cc`, UndefinedBehaviorSanitizer and
  LeakSanitizer as well). Any read or write out of bounds, use after free or double free in the host, including
  in the buffers the library hands it, ends the run with an error; a read one past an array is caught.
- **under the compiler's static analysis** (MSVC `/analyze`, GCC `-fanalyzer`), with its findings as errors.
- **under Valgrind** (Linux, where CI installs it): every access and every byte lost in the whole process, the
  library's own code included, which the sanitizers do not instrument.

The JPEG decoder library leaves a few hundred bytes in its worker threads at exit; `tests/lsan.supp` and
`tests/valgrind.supp` set that one aside. Run so far: the sanitizer and analysis builds with MSVC 14.51, and
GCC 15.2's analyzer on the source (in WSL); LeakSanitizer, UndefinedBehaviorSanitizer and Valgrind will first run
in CI.

Two Rust tests hold the interface to what a careless or hostile host may do:

- `tests/ffi_stress.rs`: 20,000 mapping records near a valid one, with NaNs, infinities, raw bit patterns and
  unknown codes, through every per-value and levels function; null pointers; sizes whose product overflows;
  declarations with text that is not UTF-8 or numbers that mean nothing; the same buffer in and out; calls from
  16 threads at once; and the image writers and readers with wrong sizes, non-finite values and 2,000 damaged
  files. Each call must come back with a code: a panic would abort the host.
- `tests/ffi_leaks.rs`: an allocator that counts every byte, around 200 rounds of every function, good and
  refused, with what they return released as the header says. Not one byte may be left over.

The first is also run under Miri (`cargo +nightly miri test --test ffi_stress`, with `MIRIFLAGS=
-Zmiri-deterministic-floats -Zmiri-strict-provenance`), which checks every access the unsafe code makes and
reports memory never released; CI runs it. The image functions are left out there, the codecs being far too
slow under Miri. Deterministic floats are needed because Miri otherwise varies the last bits of `ln`, `powf`
and the like from call to call, which a bit-for-bit comparison takes for a fault.

## WebAssembly

    rustup target add wasm32-unknown-unknown        # once
    cargo build --release --target wasm32-unknown-unknown --features jpeg,png

The same source builds as a WebAssembly module that imports nothing and exports the whole C interface with its
memory: 388 KB with both features, 156 KB without them (2026-10-14). It is the library a page or node can load
in place of the JavaScript port, so a browser runs the core's own arithmetic, writers and readers.

Two things differ from a native build, and the header says so:

- **No threads.** WebAssembly as a browser or node loads it has none, and starting one would stop the module.
  `par::THREADS` is false there: every loop runs in the caller's thread, whatever number of threads a call asks
  for, with the same result as anywhere on one thread. The two JPEGs of a gain map are decoded one after the other.
- **Memory from the library.** A host's buffers must lie inside the module's memory, so the build exports
  `udeep_buffer_alloc` and `udeep_buffer_free` (zeroed, aligned for a `double`). On wasm32 a pointer and a
  `size_t` are four bytes: `udeep_declaration` is 200 bytes there, against 296 on a 64-bit machine. The memory
  is at most 4 GiB, and an allocation the core cannot make inside it stops the module (a trap) as it would end a
  native program; the binding refuses a buffer that a 32-bit size cannot describe before it asks for one.

The binding is `../src/udeep/js/udeepwasm.js`, a plain script like the port: `await UDeepWasm.load(bytes)` gives
functions over typed arrays (`light(mapping, values)`, `colours(light, table)`, `colourTable(name, headroom)`,
`description(declaration)`, `pngPq(...)`, `readGainmap(...)` and the rest), takes mapping records and declarations under the metadata's own
names, copies numbers in and out, and turns an error code into an `Error` carrying it.

`../tests/test_udeep_wasm.py` builds the module and, in node:

- runs `check_golden_wasm.mjs`, which reproduces all 101 golden cases through the binding, every output of each;
- checks that the module exports exactly the functions of the header, that a call asking for threads runs and
  gives the plain loop's bits, that what the core refuses comes back as an error with its code, and that 1,200
  damaged files (`../tests/test_malformed.py`'s damage), and a PNG and a JPEG whose headers claim vast images,
  come back as images or as codes and never stop the module;
- writes a 16-bit PQ PNG whose codes are the reference's (at most one code apart, at fewer than 0.1 % of values,
  as for the native build) and a gain-map JPEG that the Python validator passes, with the declaration the module
  serialised itself; and reads the reference writer's files as the reference reads them: the same 16-bit PNG
  light to 1e-12, and a gain map a code or two apart from Pillow's decoding at about 1 % of pixels.

## Measured (2026-10-08)

One megapixel, an asinh stretch, one thread, best of five, on one desktop:

| | Rust, through the C interface | Python reference (NumPy) |
|---|---|---|
| data -> light | 34 ms | 120 ms |
| light -> colour (`fire` table) | 9 ms | 86 ms |

Results agree with the reference to 9 x 10^-16 in light, and exactly in colour.

The parallel loop, data -> light, measured inside Rust (`cargo run --release --example scaling`), best of five,
on a 20-thread desktop:

| Image | 1 thread | 2 | 4 | 8 | 16 |
|---|---|---|---|---|---|
| 4 megapixels | 133 ms | 68 ms | 36 ms | 25 ms | 16 ms |
| 16 megapixels | 540 ms | 271 ms | 143 ms | 90 ms | 65 ms |
| 64 megapixels | 2,139 ms | 1,096 ms | 581 ms | 359 ms | 225 ms |

About 8 to 9.5 times on 16 threads at every size from 4 to 64 megapixels.

**An anomaly, tracked down.** A first measurement, made from Python, showed almost no scaling at 16 megapixels.
It was not the image size and not the loop. The example's second table maps the same 16-megapixel buffers again
and again with the output shifted by a few bytes, in interleaved order: for a stretch of a minute or more every
configuration, the single-threaded one included, ran about 2.7 times slower, whatever the shift, and then
recovered. The slow stretches follow time, not the data. The first measurement happened to take its
16-megapixel row inside one. Their cause is **not identified**: this machine was doing other work throughout, and
processor throttling would look the same. Timings here are therefore the best of several runs, and a single run
can be far off.

## A note on the record

Design decision D17 asked for a record of 32-bit numbers that could be copied straight into a shader's uniform
block. The reference is float64 (D8), so the C record holds doubles. A shader will take a float32 copy of it;
that conversion is one function and belongs with the shader.
