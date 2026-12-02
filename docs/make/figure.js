/* A UDeep figure from a table of numbers: the gain-map JPEG and the 16-bit PQ PNG that the Python package writes for
   the same data and choices (udeep.hdr_view, Declaration, write_gainmap_jpeg, write_png_pq), worked out by the
   project's Rust core built as WebAssembly (udeepwasm.js). Nothing here touches the page, so node runs it as the
   page does, and tests/test_make.py checks its files against the Python package's.

   make(core, table, data, choices) takes
     data:    { width, height, values: Float64Array, row by row }
     choices: { unit, unitCode, kneeRule: "physical" | "statistical" | "preset" | "percentile", why, knee, low, high,
                stretch: "linear" | "log" | "asinh", stretchWidth, headroom: 2 | 4 | 8 | 16, map: "grey" | "fire/3" |
                "ice/3", preset: "extend" | "highlight", noise: ["unknown"] or [model, parameter], source, png }
     table:   the colour map's table at that headroom (UDeepWasm.makeTable), or null for grey
   and returns { jpeg, png, declaration, pngDeclaration, caption, sdr (8-bit codes), lifted, held, noData }. */
(() => {
  "use strict";

  const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
  const ABOVE_KNEE = "hermite; exit=1";
  const ISOLATED = "isolated-3x3";
  const PQ_WHITE = 203;                                    // cd/m2: a PQ file's white, fixed by the profile (9.1.1)
  const utf8 = new TextEncoder();

  function mapping(c) {
    return { stretch: c.stretch, range_low: Number(c.low), range_high: Number(c.high), knee: Number(c.knee),
      reference_headroom: Number(c.headroom), stretch_width: c.stretch === "asinh" ? Number(c.stretchWidth) : 1,
      stretch_offset: 0, above_knee: ABOVE_KNEE, colour_map: c.map };
  }

  // The checks the reference's Declaration makes before a file is written, said in the page's words.
  function refused(c) {
    if (!String(c.unit ?? "").trim()) return "say what the numbers are: their unit (counts, K, Jy/beam, HU, …)";
    if (!["physical", "statistical", "preset", "percentile"].includes(c.kneeRule)) return "say what kind of rule set white";
    if (!String(c.why ?? "").trim()) return "say why white is where it is: one line, written into the file";
    if (!(Number(c.high) > Number(c.low))) return "the top of the range must be above the bottom";
    if (c.stretch === "log" && !(Number(c.low) > 0)) return "a log stretch needs the bottom of the range above zero";
    const [model, parameter] = c.noise ?? ["unknown"];
    if (model !== "unknown" && !(Number(parameter) > 0)) return "give the noise a size above zero, or choose unknown";
    return null;
  }

  function make(core, table, data, c) {
    const problem = refused(c);
    if (problem) throw new Error(problem);
    const m = mapping(c), { width, height, values } = data, n = width * height;
    core.validate(m);
    const noise = c.noise && c.noise[0] !== "unknown" ? [c.noise[0], Number(c.noise[1])] : null;

    // 1. every pixel alone: its light, and its fair SDR light (white above the knee)
    const sdrLight = core.sdrLight(m, values), light = core.light(m, values);
    // 2. for Highlight, the pixels above white that stand alone are held at their SDR light (masks.isolated)
    let held = 0;
    if (c.preset === "highlight") {
      const above = new Uint8Array(n);
      for (let i = 0; i < n; i++) above[i] = light[i] > 1 ? 1 : 0;
      const lone = core.isolated(above, height, width);
      for (let i = 0; i < n; i++) if (lone[i]) { light[i] = sdrLight[i]; held++; }
    }
    let lifted = 0, noData = 0;
    for (let i = 0; i < n; i++) {
      if (light[i] > 1 + 1e-9) lifted++;
      if (!Number.isFinite(values[i])) noData++;
    }
    // 3. colours: one table defines every colour, the SDR figure's too. A pixel with no data is black.
    const sdr = core.colours(sdrLight, table), hdr = core.colours(light, table);
    for (let i = 0; i < 3 * n; i++) { if (Number.isNaN(sdr[i])) sdr[i] = 0; if (Number.isNaN(hdr[i])) hdr[i] = 0; }
    const signal = core.srgbEncode(sdr), sdr8 = new Uint8Array(3 * n);
    for (let i = 0; i < 3 * n; i++) sdr8[i] = Math.round(signal[i] * 255);

    // 4. what the file declares (profile section 8), as the reference's Declaration has it
    const common = { ...m, data_unit: String(c.unit).trim(), knee_rule: `${c.kneeRule}; ${String(c.why).trim()}`,
      noise_model: noise ? noise[0] : "unknown", preset: c.preset,
      data_digest: core.digestData([height, width], values), data_digest_sha3: core.digestDataSha3([height, width], values),
      sdr_digest: core.digestPixels(sdr8, height, width), sdr_digest_sha3: core.digestPixelsSha3(sdr8, height, width) };
    if (noise) common.noise_parameter = noise[1];
    if (c.preset === "highlight") { common.derived_mask = ISOLATED; common.derived_masked = held; }
    if (String(c.source ?? "").trim()) common.data_source = String(c.source).trim();
    if (String(c.unitCode ?? "").trim()) common.data_unit_code = String(c.unitCode).trim();
    const declare = levels => {
      const d = { ...common, max_data_step: levels.maxDataStep,
        record: noise && levels.meets ? "data-record" : "rendering" };
      if (noise) d.rounding_to_noise = levels.roundingToNoise;
      return d;
    };
    const declaration = declare(core.criterion(m, table, m.reference_headroom, 65536, noise));
    const jpeg = core.gainmapJpeg(sdr, hdr, width, height, m.reference_headroom, { description: core.description(declaration) });
    let png = null, pngDeclaration = null;
    if (c.png) {
      pngDeclaration = declare(core.criterion(m, table, PQ_WHITE, 1048576, noise, { pq16: true }));
      const packet = `<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="udeep"><rdf:RDF xmlns:rdf="${RDF}">` +
        core.description(pngDeclaration) + "</rdf:RDF></x:xmpmeta>";
      png = core.pngPq(hdr, width, height, { xmp: utf8.encode(packet) });
    }
    return { jpeg, png, declaration, pngDeclaration, caption: core.caption(declaration), sdr: sdr8, lifted, held, noData };
  }

  // Where white might go, from the data alone: the bottom and top of the finite values, and percentiles
  // (of a sample of at most 200,000 values), so the page can offer a start that the person then states a reason for.
  function summary(values) {
    const step = Math.max(1, Math.floor(values.length / 200000)), sample = [];
    let low = Infinity, high = -Infinity, finite = 0;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (!Number.isFinite(v)) continue;
      finite++;
      if (v < low) low = v;
      if (v > high) high = v;
      if (i % step === 0) sample.push(v);
    }
    sample.sort((a, b) => a - b);
    const at = p => sample[Math.min(sample.length - 1, Math.round(p / 100 * (sample.length - 1)))];
    return { low, high, finite, p50: at(50), p95: at(95), p99_5: at(99.5) };
  }

  globalThis.UDeepMake = { make, summary, refused, mapping, PQ_WHITE };
})();
