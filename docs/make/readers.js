/* The files the Make page opens: a table of numbers, read as the numbers it holds, never as a picture.

   FITS (an image in the primary unit or the first IMAGE extension), TIFF (one channel, uncompressed or Deflate),
   PNG (grey, 8 or 16 bits), CSV or other delimited text, and NumPy .npy. Each gives
   { width, height, values: Float64Array (row by row, the first row of the file first), unit, notes: [text] }.
   Every value is the file's own number, as float64 (FITS scaled by its BSCALE and BZERO, as the standard says);
   a value the file marks as missing is NaN.

   Nothing here touches the page, so node runs it as the page does (tests/test_make.py). A file this cannot read
   is refused with an Error that says why, never guessed at. */
(() => {
  "use strict";

  const MAX_PIXELS = 8e6;            // the core holds about a hundred bytes a pixel while it writes the two files

  function sized(width, height, what) {
    if (!(width > 0 && height > 0)) throw new Error(`${what}: the image has no pixels`);
    if (width * height > MAX_PIXELS) {
      throw new Error(`${what}: ${width} × ${height} is more than ${MAX_PIXELS / 1e6} megapixels, the most this page writes; ` +
        "use the Python package for a larger image");
    }
  }

  // zlib (PNG, TIFF Deflate) through the browser's own decompressor; node has the same one
  async function inflate(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  const text = new TextDecoder("latin1");
  const ascii = (bytes, from, to) => text.decode(bytes.subarray(from, to));

  /* ---- FITS (Pence et al. 2010, FITS standard 4.0): 2880-byte blocks of 80-character cards, big-endian data */
  function readFits(bytes) {
    if (ascii(bytes, 0, 9) !== "SIMPLE  =") throw new Error("this is not a FITS file");
    const notes = [];
    let at = 0;
    for (let unit = 0; at < bytes.length; unit++) {
      const cards = {};
      let end = -1;
      for (let card = at; card + 80 <= bytes.length; card += 80) {
        const line = ascii(bytes, card, card + 80), key = line.slice(0, 8).trim();
        if (key === "END") { end = card + 80; break; }
        if (line.slice(8, 10) !== "= ") continue;
        let value = line.slice(10);
        const quoted = /^\s*'((?:[^']|'')*)'/.exec(value);
        if (quoted) value = quoted[1].replace(/''/g, "'").trimEnd();
        else value = value.split("/")[0].trim();
        if (!(key in cards)) cards[key] = value;
      }
      if (end < 0) throw new Error("the FITS header has no END card");
      const dataStart = Math.ceil(end / 2880) * 2880;
      const bitpix = Number(cards.BITPIX), naxis = Number(cards.NAXIS ?? 0);
      const axes = Array.from({ length: naxis }, (_, i) => Number(cards[`NAXIS${i + 1}`]));
      const pcount = Number(cards.PCOUNT ?? 0), gcount = Number(cards.GCOUNT ?? 1);
      const dataBytes = naxis ? Math.abs(bitpix) / 8 * gcount * (pcount + axes.reduce((a, b) => a * b, 1)) : 0;
      const isImage = unit === 0 || cards.XTENSION === "IMAGE";
      if (cards.ZIMAGE === "T") throw new Error("the image is tile-compressed (fpack): uncompress it first, with funpack");
      if (isImage && naxis >= 2 && axes[0] > 0 && axes[1] > 0) {
        if (unit > 0) notes.push(`the image in extension ${unit}${cards.EXTNAME ? ` (${cards.EXTNAME})` : ""}`);
        const width = axes[0], height = axes[1], planes = axes.slice(2).reduce((a, b) => a * b, 1);
        if (planes > 1) notes.push(`the first of ${planes} planes`);
        sized(width, height, "FITS");
        const size = Math.abs(bitpix) / 8, count = width * height;
        if (![8, 16, 32, 64, -32, -64].includes(bitpix)) throw new Error(`BITPIX ${bitpix} is not one FITS allows`);
        if (dataStart + count * size > bytes.length) throw new Error("the FITS file is shorter than its header says");
        const view = new DataView(bytes.buffer, bytes.byteOffset + dataStart, count * size);
        const scale = Number(cards.BSCALE ?? 1), zero = Number(cards.BZERO ?? 0);
        const blank = bitpix > 0 && cards.BLANK !== undefined ? Number(cards.BLANK) : null;
        const values = new Float64Array(count);
        for (let i = 0; i < count; i++) {
          let raw;
          switch (bitpix) {
            case 8: raw = view.getUint8(i); break;
            case 16: raw = view.getInt16(2 * i); break;
            case 32: raw = view.getInt32(4 * i); break;
            case 64: raw = Number(view.getBigInt64(8 * i)); break;
            case -32: raw = view.getFloat32(4 * i); break;
            default: raw = view.getFloat64(8 * i);
          }
          values[i] = blank !== null && raw === blank ? NaN : zero + scale * raw;
        }
        if (scale !== 1 || zero !== 0) notes.push(`values scaled by BSCALE ${scale} and BZERO ${zero}, as the file says`);
        notes.push("rows in the order the file stores them: FITS draws the first row at the bottom, so use the flip");
        return { width, height, values, unit: cards.BUNIT || "", notes };
      }
      at = dataStart + Math.ceil(dataBytes / 2880) * 2880;
      if (ascii(bytes, at, at + 9) !== "XTENSION=") break;
    }
    throw new Error("the FITS file holds no two-dimensional image");
  }

  /* ---- TIFF 6.0, baseline: one channel, strips, uncompressed or Deflate (with or without the integer predictor) */
  async function readTiff(bytes) {
    const order = ascii(bytes, 0, 2);
    if (order !== "II" && order !== "MM") throw new Error("this is not a TIFF file");
    const little = order === "II", view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u16 = at => view.getUint16(at, little), u32 = at => view.getUint32(at, little);
    if (u16(2) === 43) throw new Error("this is a BigTIFF file, which this page does not read");
    if (u16(2) !== 42) throw new Error("this is not a TIFF file");
    const ifd = u32(4), entries = u16(ifd), tags = {};
    const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 6: 1, 7: 1, 8: 2, 9: 4, 11: 4, 12: 8, 16: 8 };
    for (let e = 0; e < entries; e++) {
      const at = ifd + 2 + 12 * e, tag = u16(at), type = u16(at + 2), count = u32(at + 4), size = SIZE[type] ?? 1;
      const where = size * count <= 4 ? at + 8 : u32(at + 8), list = [];
      for (let k = 0; k < Math.min(count, 1 << 20); k++) {
        const p = where + k * size;
        list.push(type === 3 ? u16(p) : type === 4 ? u32(p) : type === 16 ? Number(view.getBigUint64(p, little)) : view.getUint8(p));
      }
      tags[tag] = type === 2 ? ascii(bytes, where, where + count).replace(/\0+$/, "") : list;
    }
    const first = (tag, fallback) => (tags[tag] ? tags[tag][0] : fallback);
    const width = first(256), height = first(257), bits = first(258, 1), compression = first(259, 1);
    const samples = first(277, 1), format = first(339, 1), predictor = first(317, 1);
    if (samples !== 1) throw new Error(`the TIFF has ${samples} channels a pixel: a colour picture is not data; save the one channel of numbers`);
    if (tags[322]) throw new Error("the TIFF is stored in tiles, which this page does not read: save it in strips");
    if (![1, 8, 32946].includes(compression)) {
      throw new Error(`the TIFF is compressed with scheme ${compression}: save it uncompressed (or with Deflate)`);
    }
    if (![8, 16, 32, 64].includes(bits) || (format === 3 && bits < 32) || ![1, 2, 3].includes(format)) {
      throw new Error(`the TIFF holds ${bits}-bit ${["", "unsigned", "signed", "floating-point"][format] ?? "unknown"} numbers, which this page does not read`);
    }
    if (predictor === 3 || (predictor === 2 && format === 3)) throw new Error("the TIFF uses the floating-point predictor, which this page does not read");
    sized(width, height, "TIFF");
    const offsets = tags[273], counts = tags[279];
    if (!offsets || !counts) throw new Error("the TIFF has no strips");
    const parts = [];
    for (let s = 0; s < offsets.length; s++) {
      const strip = bytes.subarray(offsets[s], offsets[s] + counts[s]);
      parts.push(compression === 1 ? strip : await inflate(strip));
    }
    const size = bits / 8, rowBytes = width * size, total = rowBytes * height;
    const raw = new Uint8Array(total);
    let filled = 0;
    for (const part of parts) { const n = Math.min(part.length, total - filled); raw.set(part.subarray(0, n), filled); filled += n; }
    if (filled < total) throw new Error("the TIFF's strips are shorter than its image");
    const data = new DataView(raw.buffer), values = new Float64Array(width * height);
    const read = at => {
      if (format === 3) return bits === 32 ? data.getFloat32(at, little) : data.getFloat64(at, little);
      if (bits === 8) return format === 2 ? data.getInt8(at) : data.getUint8(at);
      if (bits === 16) return format === 2 ? data.getInt16(at, little) : data.getUint16(at, little);
      if (bits === 32) return format === 2 ? data.getInt32(at, little) : data.getUint32(at, little);
      return Number(format === 2 ? data.getBigInt64(at, little) : data.getBigUint64(at, little));
    };
    for (let j = 0; j < height; j++) {
      for (let i = 0; i < width; i++) {
        let v = read(j * rowBytes + i * size);
        if (predictor === 2 && i > 0) {                    // horizontal differencing, wrapping at the sample's width
          const sum = values[j * width + i - 1] + v, span = 2 ** bits;
          v = format === 2 ? ((sum + span / 2) % span + span) % span - span / 2 : ((sum % span) + span) % span;
        }
        values[j * width + i] = v;
      }
    }
    const notes = [];
    if (tags[270] && /ImageJ/.test(tags[270]) && /unit=/.test(tags[270])) notes.push("ImageJ's calibration is not applied: the values are the stored ones");
    return { width, height, values, unit: "", notes };
  }

  /* ---- PNG (ISO/IEC 15948): grey, 8 or 16 bits, not interlaced; RGB only where every pixel is grey */
  async function readPng(bytes) {
    const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
    if (!SIGNATURE.every((b, i) => bytes[i] === b)) throw new Error("this is not a PNG file");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), idat = [];
    let width = 0, height = 0, depth = 0, kind = 0, interlace = 0, at = 8, pq = false;
    while (at + 8 <= bytes.length) {
      const length = view.getUint32(at), type = ascii(bytes, at + 4, at + 8), body = bytes.subarray(at + 8, at + 8 + length);
      if (type === "IHDR") {
        width = view.getUint32(at + 8); height = view.getUint32(at + 12); depth = body[8]; kind = body[9]; interlace = body[12];
      } else if (type === "IDAT") idat.push(body);
      else if (type === "cICP" && body[1] === 16) pq = true;
      else if (type === "IEND") break;
      at += 12 + length;
    }
    if (pq) throw new Error("this PNG is already an HDR picture (PQ), not data: open the numbers it was made from");
    if (kind !== 0 && kind !== 2) throw new Error("the PNG is not grey: a picture with a palette or transparency is not data");
    if (depth !== 8 && depth !== 16) throw new Error(`the PNG has ${depth}-bit samples; this page reads 8 and 16`);
    if (interlace) throw new Error("the PNG is interlaced: save it without interlacing");
    sized(width, height, "PNG");
    const joined = new Uint8Array(idat.reduce((n, b) => n + b.length, 0));
    idat.reduce((n, b) => (joined.set(b, n), n + b.length), 0);
    const raw = await inflate(joined);
    const channels = kind === 2 ? 3 : 1, step = channels * depth / 8, stride = width * step;
    if (raw.length < height * (stride + 1)) throw new Error("the PNG's data is shorter than its image");
    const rows = new Uint8Array(height * stride);
    for (let j = 0; j < height; j++) {                     // the five row filters
      const filter = raw[j * (stride + 1)], line = raw.subarray(j * (stride + 1) + 1, (j + 1) * (stride + 1));
      const out = rows.subarray(j * stride, (j + 1) * stride), up = j ? rows.subarray((j - 1) * stride, j * stride) : null;
      for (let i = 0; i < stride; i++) {
        const a = i >= step ? out[i - step] : 0, b = up ? up[i] : 0, c = up && i >= step ? up[i - step] : 0;
        let p = 0;
        if (filter === 1) p = a;
        else if (filter === 2) p = b;
        else if (filter === 3) p = (a + b) >> 1;
        else if (filter === 4) {
          const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c);
          p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        } else if (filter !== 0) throw new Error(`the PNG has a row filter ${filter}, which the standard does not define`);
        out[i] = (line[i] + p) & 255;
      }
    }
    const values = new Float64Array(width * height), sample = depth / 8;
    const get = at2 => (depth === 16 ? (rows[at2] << 8) | rows[at2 + 1] : rows[at2]);
    for (let k = 0; k < width * height; k++) {
      const v = get(k * step);
      if (channels === 3 && (get(k * step + sample) !== v || get(k * step + 2 * sample) !== v)) {
        throw new Error("the PNG is a colour picture, which is not data: open the numbers it was made from");
      }
      values[k] = v;
    }
    return { width, height, values, unit: "", notes: [`${depth}-bit codes, 0 to ${depth === 16 ? 65535 : 255}`] };
  }

  /* ---- delimited text: one row of numbers a line; a first line of names is skipped; empty or "nan" is NaN */
  function readText(bytes) {
    const lines = new TextDecoder().decode(bytes).split(/\r\n|\n|\r/).filter(l => l.trim() !== "" && !/^\s*#/.test(l));
    if (!lines.length) throw new Error("the file holds no numbers");
    const sep = [",", "\t", ";"].find(s => lines[0].includes(s));
    const split = l => (sep ? l.split(sep) : l.trim().split(/\s+/)).map(f => f.trim());
    const number = f => (f === "" || /^[+-]?nan$/i.test(f) ? NaN : /^[+-]?inf(inity)?$/i.test(f) ? (f[0] === "-" ? -Infinity : Infinity) : Number(f));
    const notes = [];
    let start = 0;
    if (split(lines[0]).some(f => f !== "" && Number.isNaN(number(f)))) { start = 1; notes.push("the first line, names, skipped"); }
    const width = split(lines[start] ?? "").length, height = lines.length - start;
    sized(width, height, "text");
    const values = new Float64Array(width * height);
    for (let j = 0; j < height; j++) {
      const fields = split(lines[start + j]);
      if (fields.length !== width) throw new Error(`line ${start + j + 1} has ${fields.length} values, the first row ${width}`);
      fields.forEach((f, i) => {
        const v = number(f);
        if (Number.isNaN(v) && !(f === "" || /^[+-]?nan$/i.test(f))) throw new Error(`line ${start + j + 1}: "${f}" is not a number`);
        values[j * width + i] = v;
      });
    }
    return { width, height, values, unit: "", notes };
  }

  /* ---- NumPy .npy: two dimensions, row order; floats, or integers that float64 holds exactly */
  function readNpy(bytes) {
    if (bytes.length < 12 || bytes[0] !== 0x93 || ascii(bytes, 1, 6) !== "NUMPY") throw new Error("this is not a .npy file");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), major = bytes[6];
    const length = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true), start = major === 1 ? 10 : 12;
    const header = ascii(bytes, start, start + length);
    const descr = /'descr':\s*'([^']+)'/.exec(header), shape = /'shape':\s*\(([^)]*)\)/.exec(header);
    if (!descr || !shape) throw new Error("the .npy header cannot be read");
    if (/'fortran_order':\s*True/.test(header)) throw new Error("the array is stored column by column: save it with numpy.ascontiguousarray");
    const dims = shape[1].split(",").map(v => v.trim()).filter(Boolean).map(Number);
    if (dims.length !== 2) throw new Error(`the array must have two dimensions; this one has ${dims.length}`);
    const m = /^([<>|=])([fiu])(\d)$/.exec(descr[1]);
    if (!m || (m[2] === "f" && !["4", "8"].includes(m[3])) || !["1", "2", "4", "8"].includes(m[3])) {
      throw new Error(`the numbers are ${descr[1]}; this page reads floats and integers`);
    }
    const little = m[1] !== ">", size = Number(m[3]), [height, width] = dims, count = width * height, at = start + length;
    sized(width, height, ".npy");
    if (bytes.length < at + count * size) throw new Error("the file is shorter than its header says");
    const values = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      const p = at + i * size;
      if (m[2] === "f") values[i] = size === 4 ? view.getFloat32(p, little) : view.getFloat64(p, little);
      else if (size === 1) values[i] = m[2] === "i" ? view.getInt8(p) : view.getUint8(p);
      else if (size === 2) values[i] = m[2] === "i" ? view.getInt16(p, little) : view.getUint16(p, little);
      else if (size === 4) values[i] = m[2] === "i" ? view.getInt32(p, little) : view.getUint32(p, little);
      else {
        const big = m[2] === "i" ? view.getBigInt64(p, little) : view.getBigUint64(p, little);
        if (big > 2n ** 53n || big < -(2n ** 53n)) throw new Error("integers beyond 2^53 are not exact as float64, which the data digest is taken in");
        values[i] = Number(big);
      }
    }
    return { width, height, values, unit: "", notes: [] };
  }

  // By the file's own first bytes where it has a signature, and by its name for text.
  async function read(name, buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const head = ascii(bytes, 0, 9);
    if (head === "SIMPLE  =") return readFits(bytes);
    if (head.startsWith("II*\0") || head.startsWith("MM\0*") || head.startsWith("II+\0") || head.startsWith("MM\0+")) return readTiff(bytes);
    if (bytes[0] === 137 && head.slice(1, 4) === "PNG") return readPng(bytes);
    if (bytes[0] === 0x93 && head.slice(1, 6) === "NUMPY") return readNpy(bytes);
    if (bytes[0] === 0xff && bytes[1] === 0xd8) throw new Error("this is a JPEG, a picture: open the numbers it was made from");
    if (/\.(csv|tsv|txt|dat|asc)$/i.test(name) || !bytes.subarray(0, 4096).some(b => b === 0)) return readText(bytes);
    throw new Error("this page reads FITS, TIFF, PNG, .npy and delimited text; this file is none of them");
  }

  globalThis.UDeepReaders = { read, MAX_PIXELS };
})();
