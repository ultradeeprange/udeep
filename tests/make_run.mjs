// The Make page's own scripts, in node, as the page loads them: read a file, make the figure, write what it made.
//     node make_run.mjs <docs/ URL> <udeep_core.wasm> <input file> <choices.json> <output folder>
// Used by tests/test_make.py.
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [, , docs, wasm, input, choicesFile, out] = process.argv;
for (const name of ['view/udeepwasm.js', 'make/readers.js', 'make/figure.js']) await import(new URL(name, docs).href);
const core = await globalThis.UDeepWasm.load(readFileSync(wasm));
const choices = JSON.parse(readFileSync(choicesFile, 'utf8'));
const data = await globalThis.UDeepReaders.read(basename(input), readFileSync(input));
if (choices.flip) {
  const { width, height, values } = data, flipped = new Float64Array(values.length);
  for (let j = 0; j < height; j++) flipped.set(values.subarray(j * width, (j + 1) * width), (height - 1 - j) * width);
  data.values = flipped;
}
writeFileSync(join(out, 'read.f64'), Buffer.from(data.values.buffer));
const result = { width: data.width, height: data.height, unit: data.unit, notes: data.notes };
if (!choices.readOnly) {
  let table = null;
  if (choices.map !== 'grey') {
    const file = `${choices.map.replace('/', '-')}-h${choices.headroom}.f32`;
    table = globalThis.UDeepWasm.makeTable(readFileSync(new URL(`view/tables/${file}`, docs)), choices.headroom);
  }
  const made = globalThis.UDeepMake.make(core, table, data, choices);
  writeFileSync(join(out, 'made_hdr.jpg'), made.jpeg);
  if (made.png) writeFileSync(join(out, 'made_pq16.png'), made.png);
  Object.assign(result, { declaration: made.declaration, pngDeclaration: made.pngDeclaration, caption: made.caption,
    lifted: made.lifted, held: made.held, noData: made.noData });
}
console.log(JSON.stringify(result));
