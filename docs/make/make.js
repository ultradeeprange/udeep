/* The Make page: open a file of numbers, choose where white goes, make the figure, save it.
   The reading is readers.js, the making figure.js; this file only joins them to the page. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var state = { core: null, raw: null, data: null, name: "", summary: null, tables: {}, made: null, urls: [], timer: 0 };
  var AUTO_PIXELS = 1e6;                    // below this the figure is remade as the choices change; above, on the button

  function problem(text) { $("problem").textContent = text || ""; }

  /* ---- the core, built with its JPEG and PNG writers, beside this page */
  var ready = fetch("udeep_core.wasm").then(function (r) {
    if (!r.ok) throw new Error("udeep_core.wasm was not found beside the page");
    return r.arrayBuffer();
  }).then(function (bytes) { return globalThis.UDeepWasm.load(bytes); }).then(function (core) {
    if (!core.has || !core.has.jpeg) throw new Error("this build of the core has no JPEG writer");
    state.core = core; return core;
  }).catch(function (e) {
    problem("This browser could not start the page's core (" + e.message + "). It needs WebAssembly, which every current browser has.");
    $("make").disabled = true;
  });

  function tableFor(map, headroom) {
    if (map === "grey") return Promise.resolve(null);
    var file = "../view/tables/" + map.replace("/", "-") + "-h" + headroom + ".f32";
    if (state.tables[file]) return Promise.resolve(state.tables[file]);
    return fetch(file).then(function (r) {
      if (!r.ok) throw new Error("the colour map's table (" + file + ") could not be loaded");
      return r.arrayBuffer();
    }).then(function (b) { return (state.tables[file] = globalThis.UDeepWasm.makeTable(b, Number(headroom))); });
  }

  /* ---- where a value sits along the range, as drawn: for the slider */
  function along(v) {
    var lo = Number($("low").value), hi = Number($("high").value), s = $("stretch").value, w = Number($("width").value) || 1;
    if (s === "log") return lo > 0 && v > 0 ? Math.log(v / lo) / Math.log(hi / lo) : 0;
    if (s === "asinh") return (Math.asinh(v / w) - Math.asinh(lo / w)) / (Math.asinh(hi / w) - Math.asinh(lo / w));
    return (v - lo) / (hi - lo);
  }
  function at(t) {
    var lo = Number($("low").value), hi = Number($("high").value), s = $("stretch").value, w = Number($("width").value) || 1;
    if (s === "log") return lo * Math.pow(hi / lo, t);
    if (s === "asinh") return w * Math.sinh(Math.asinh(lo / w) + t * (Math.asinh(hi / w) - Math.asinh(lo / w)));
    return lo + t * (hi - lo);
  }
  function round(v) { return Number(Number(v).toPrecision(5)); }

  /* ---- opening */
  function flipped(d) {
    if (!$("flip").checked) return d;
    var out = new Float64Array(d.values.length);
    for (var j = 0; j < d.height; j++) out.set(d.values.subarray(j * d.width, (j + 1) * d.width), (d.height - 1 - j) * d.width);
    return { width: d.width, height: d.height, values: out, unit: d.unit, notes: d.notes };
  }
  function opened(name, d) {
    state.raw = d; state.name = name; state.data = flipped(d);
    var s = state.summary = globalThis.UDeepMake.summary(d.values);
    if (!s.finite) throw new Error("the file holds no finite numbers");
    var box = $("opened");
    box.hidden = false;
    box.textContent = "";
    var b = document.createElement("b"); b.textContent = name; box.appendChild(b);
    box.appendChild(document.createTextNode(": " + d.width + " × " + d.height + " values, from " + round(s.low) + " to " +
      round(s.high) + (s.finite < d.values.length ? "; " + (d.values.length - s.finite) + " with no data (drawn black)" : "") +
      (d.notes.length ? ". " + d.notes.join("; ") : "") + "."));
    $("unit").value = d.unit || $("unit").value;
    $("flip").checked = /FITS/.test(d.notes.join(" ")) || $("flip").checked;
    if ($("flip").checked) state.data = flipped(d);
    $("low").value = round(s.low); $("high").value = round(s.high);
    if (!(s.low > 0)) { $("stretch").value = $("stretch").value === "log" ? "linear" : $("stretch").value; }
    chips();
    pick(s.p99_5, "percentile", "the 99.5th percentile of the data: a first look, not yet a reason");
    $("stage").hidden = false;
    $("stage").scrollIntoView({ behavior: "smooth", block: "start" });
  }
  function chips() {
    var s = state.summary, box = $("chips");
    box.textContent = "";
    [["95th percentile", s.p95, "percentile", "the 95th percentile of the data: a first look, not yet a reason"],
     ["99.5th percentile", s.p99_5, "percentile", "the 99.5th percentile of the data: a first look, not yet a reason"],
     ["10 × the median", 10 * s.p50, "statistical", "ten times the median of the data"]].forEach(function (c) {
      if (!(c[1] > s.low && c[1] < s.high)) return;
      var b = document.createElement("button");
      b.type = "button"; b.className = "chip"; b.textContent = c[0] + ": " + round(c[1]);
      b.addEventListener("click", function () { pick(c[1], c[2], c[3]); });
      box.appendChild(b);
    });
  }
  function pick(value, rule, why) {
    $("knee").value = round(value);
    $("kneeSlider").value = Math.round(1000 * along(value));
    $("rule").value = rule; $("why").value = why;
    changed();
  }

  function read(file) {
    problem("");
    file.arrayBuffer().then(function (b) { return globalThis.UDeepReaders.read(file.name, b); })
      .then(function (d) { opened(file.name, d); })
      .catch(function (e) { problem(file.name + ": " + e.message); });
  }
  $("file").addEventListener("change", function () { if ($("file").files[0]) read($("file").files[0]); });
  var drop = $("drop");
  ["dragenter", "dragover"].forEach(function (k) { drop.addEventListener(k, function (e) { e.preventDefault(); drop.classList.add("over"); }); });
  ["dragleave", "drop"].forEach(function (k) { drop.addEventListener(k, function () { drop.classList.remove("over"); }); });
  drop.addEventListener("drop", function (e) { e.preventDefault(); if (e.dataTransfer.files[0]) read(e.dataTransfer.files[0]); });

  $("example").addEventListener("click", function () {
    // SYNTHETIC: a 12-bit detector frame, a smooth scene with one bright feature, read noise of 3 counts
    var w = 384, h = 288, v = new Float64Array(w * h), seed = 20261202;
    var rand = function () { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (var j = 0; j < h; j++) for (var i = 0; i < w; i++) {
      var x = i / w, y = j / h, g = Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
      var s = 200 + 500 * x + 250 * Math.pow(Math.sin(6 * y), 2) + 3000 * Math.exp(-0.5 * ((x - 0.7) * (x - 0.7) + (y - 0.35) * (y - 0.35)) / 0.0025);
      v[j * w + i] = Math.min(4095, Math.max(0, Math.round(s + 3 * g)));
    }
    opened("synthetic-detector-frame", { width: w, height: h, values: v, unit: "counts", notes: ["SYNTHETIC: made in this page"] });
    $("noise").value = "constant"; $("noiseSize").disabled = false; $("noiseSize").value = 3;
    $("high").value = 4095; $("low").value = 0;
    pick(1000, "preset", "the detector's linear limit, 1,000 counts (synthetic example)");
  });

  /* ---- choosing */
  function choices() {
    return { unit: $("unit").value, kneeRule: $("rule").value, why: $("why").value, knee: Number($("knee").value),
      low: Number($("low").value), high: Number($("high").value), stretch: $("stretch").value,
      stretchWidth: Number($("width").value), headroom: Number($("headroom").value), map: $("map").value,
      preset: $("preset").value, noise: $("noise").value === "unknown" ? ["unknown"] : [$("noise").value, Number($("noiseSize").value)],
      source: $("source").value, png: $("png").checked };
  }
  function changed() {
    clearTimeout(state.timer);
    ["unit", "why"].forEach(function (id) { $(id).classList.toggle("missing", !$(id).value.trim()); });
    if (state.data && state.data.width * state.data.height <= AUTO_PIXELS) state.timer = setTimeout(make, 350);
  }
  $("kneeSlider").addEventListener("input", function () {
    $("knee").value = round(at(Number($("kneeSlider").value) / 1000)); changed();
  });
  $("knee").addEventListener("change", function () { $("kneeSlider").value = Math.round(1000 * along(Number($("knee").value))); changed(); });
  $("stretch").addEventListener("change", function () {
    var asinh = $("stretch").value === "asinh";
    $("widthLabel").hidden = $("widthRow").hidden = !asinh;
    $("kneeSlider").value = Math.round(1000 * along(Number($("knee").value)));
    changed();
  });
  $("noise").addEventListener("change", function () { $("noiseSize").disabled = $("noise").value === "unknown"; changed(); });
  $("flip").addEventListener("change", function () { if (state.raw) { state.data = flipped(state.raw); changed(); } });
  ["unit", "why", "source", "rule", "low", "high", "width", "map", "headroom", "preset", "png", "noiseSize"].forEach(function (id) {
    $(id).addEventListener("change", changed);
  });
  $("make").addEventListener("click", make);

  /* ---- making */
  function note(list, kind, text) { list.push([kind, text]); }
  function make() {
    if (!state.data || !state.core) return;
    var c = choices(), why = globalThis.UDeepMake.refused(c);
    if (why) { problem("Before the figure can be made: " + why + "."); return; }
    problem("");
    $("make").disabled = true; $("make").textContent = "Making…";
    tableFor(c.map, c.headroom).then(function (table) {
      return new Promise(function (resolve) { setTimeout(resolve, 20); }).then(function () {      // let the button repaint
        var t0 = performance.now(), made = globalThis.UDeepMake.make(state.core, table, state.data, c);
        made.ms = performance.now() - t0;
        return made;
      });
    }).then(show).catch(function (e) { problem(e.message); }).then(function () {
      $("make").disabled = false; $("make").textContent = "Make the figure";
    });
  }

  function url(bytes, type) { var u = URL.createObjectURL(new Blob([bytes], { type: type })); state.urls.push(u); return u; }
  function show(made) {
    state.urls.forEach(URL.revokeObjectURL); state.urls = [];
    var d = made.declaration, n = state.data.width * state.data.height, base = state.name.replace(/\.[^.]+$/, "") || "figure";
    var img = document.createElement("img");
    img.src = url(made.jpeg, "image/jpeg");
    img.alt = "The figure: " + d.data_unit + ", white at " + d.knee + ", up to " + d.reference_headroom + " times white";
    $("plate").textContent = ""; $("plate").appendChild(img);

    var list = [], share = made.lifted / n;
    note(list, "yes", (100 * share).toPrecision(2) + " % of the figure is above white, up to " + d.reference_headroom + " × white on an HDR screen.");
    if (share > 0.1) note(list, "warn", "That is a large bright area: screens dim large bright areas to protect themselves, so keep it under about 10 %.");
    if (share === 0) note(list, "warn", "Nothing is above white: the figure is an ordinary one. Move white down to use the range.");
    if (made.held) note(list, "note", made.held + " lone bright pixels held at white (Highlight), so noise does not sparkle.");
    if (made.noData) note(list, "note", made.noData + " values with no data, drawn black.");
    if (c("kneeRule") === "percentile") note(list, "warn", "White is a percentile of the data: fine for a first look; for a paper, say why white is there.");
    note(list, "note", "The file says it is a " + d.record + (d.record === "rendering" ?
      " (a picture of the data, not a store of it" + (d.noise_model === "unknown" ? ": state the noise to let it be judged" : "") + ")." : ": the numbers can be read back out of it within the noise."));
    if (made.png) {
      var p = made.pngDeclaration;
      note(list, "yes", "The 16-bit PNG is a " + p.record + "; widest step between stored values " + round(p.max_data_step) + " " + d.data_unit + ".");
      if (made.held) note(list, "warn", "In the PNG, the held pixels carry white, not their numbers: they cannot be read back (an open question in the profile).");
    }
    note(list, "note", "Made in " + Math.round(made.ms) + " ms; the JPEG is " + (made.jpeg.length / 1024).toFixed(0) + " KB.");
    var ul = $("notes"); ul.textContent = "";
    list.forEach(function (l) { var li = document.createElement("li"); li.className = l[0]; li.textContent = l[1]; ul.appendChild(li); });

    $("saveJpeg").href = url(made.jpeg, "image/jpeg"); $("saveJpeg").download = base + "_udeep.jpg";
    $("savePng").hidden = !made.png;
    if (made.png) { $("savePng").href = url(made.png, "image/png"); $("savePng").download = base + "_udeep_pq16.png"; }
    $("caption").textContent = made.caption;
    var dl = $("declared"); dl.textContent = "";
    Object.keys(d).forEach(function (k) {
      var dt = document.createElement("dt"), dd = document.createElement("dd");
      dt.textContent = k; dd.textContent = String(d[k]); dl.appendChild(dt); dl.appendChild(dd);
    });
    $("done").hidden = false;
    state.made = made;
    function c(k) { return choices()[k]; }
  }
  $("copy").addEventListener("click", function () {
    if (!state.made) return;
    navigator.clipboard.writeText(state.made.caption).then(function () { $("copy").textContent = "Copied"; },
      function () { $("copy").textContent = "Select the caption and copy it"; });
    setTimeout(function () { $("copy").textContent = "Copy the caption"; }, 2000);
  });
  ready.then(function () {});
})();
