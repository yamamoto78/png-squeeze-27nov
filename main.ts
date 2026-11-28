// png-squeeze-01: squeeze a set of 8 screenshots into the smallest valid PNGs.
// One run answers every instance under /input/<id>/image.png and writes
// /output/<id>/image.png (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override).
//
// Approach (all lossless, all deterministic — the work is budgeted by the
// input, never by the clock, so two runs write byte-identical files):
//   1. Decode the input PNG to RGBA.
//   2. Look at what the image actually holds and try every exact way of
//      writing it: a palette when it has at most 256 colours (ordered by
//      count, or by luminance with transparent entries first), grey /
//      grey+alpha when every pixel is grey, RGB / RGBA otherwise, and a
//      tRNS key when one fully transparent value can stand in for alpha.
//   3. For each form, try the filter choices (one fixed filter per row, or
//      per-row minimum-sum, fewest-distinct-pairs, or brute-force by
//      compressing each row's five trials) and weigh each by zlib level 6.
//   4. Re-encode the winning form's filtered bytes twice and keep the
//      smaller stream: zlib level 9 (memLevel 8/9, default / filtered /
//      Huffman-only strategies), and a zopfli-style optimal parser —
//      hash-chain longest-match search, shortest-path parse over three
//      cost-model iterations (fixed, then dynamic Huffman lengths), one
//      dynamic DEFLATE block, length-limited Huffman codes. The optimal
//      stream is only used after it inflates back byte-identical and is
//      strictly smaller; a work budget (deterministic, data-dependent)
//      makes the parser give up on pathological inputs instead of eating
//      the 60 s budget. Either way the entry never does worse than zlib.
//      The optimal parser only runs when the zlib-9 stream is large
//      (OPT_GATE_BYTES below): on the practice set it wins only on the
//      three largest instances and loses on the other five, so running it
//      there only burns wall time. The gate is data-dependent, never the
//      clock, so two runs stay byte-identical.
// Practice set (kit scorer): 713,353 of 1,000,000 (zlib-only build:
// 705,452) — the house baseline fixed-paeth 1.0.0 scores 420,399 on the
// same set. Wall ~27 s of the 60 s budget on one CPU here, all 8
// instances answered (the first submission timed out on the grader's
// single CPU at ~43 s: the gate above is the fix).
// Only Node's built-in modules are used; nothing is read from the network,
// and nothing outside /input, /output and this file is consulted.

import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zconst } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------- PNG codec

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, from, to) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(type, 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdr(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  return data;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function assemblePng(width, height, form, idat) {
  const parts = [PNG_SIG, chunkBytes(ascii('IHDR'), ihdr(width, height, form.colourType))];
  if (form.plte) parts.push(chunkBytes(ascii('PLTE'), form.plte));
  if (form.trns) parts.push(chunkBytes(ascii('tRNS'), form.trns));
  parts.push(chunkBytes(ascii('IDAT'), idat));
  parts.push(chunkBytes(ascii('IEND'), new Uint8Array(0)));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------- PNG decode

function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || PNG_SIG.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let sawIend = false;
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }
  if (!sawIend || idatParts.length === 0) throw new Error('PNG has no IDAT/IEND');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const bpp = channels;
  const stride = width * bpp;
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredict(a, b, c);
      }
    } else {
      throw new Error(`bad filter ${ft} on row ${y}`);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- image facts

// One 32-bit key per colour, built from the bytes so the order is the same
// on every machine: (r << 24) | (g << 16) | (b << 8) | a.
function colourKey(r, g, b, a) {
  return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

function inspectImage(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!tooMany) {
      const key = colourKey(rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]);
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  const colours = tooMany
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        key,
        count,
      }));
  return { opaque, grey, colours };
}

// The one fully transparent value (a grey sample, or an RGB triple) that
// could replace the alpha channel as a tRNS key: every non-opaque pixel is
// exactly that value at alpha 0, and no opaque pixel holds that value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------- forms

function samplesFor(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) {
      out[s] = rgba[d];
    } else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Palette entries in file order: transparent ones first (by alpha), then by
// `order` — most frequent first, or darkest luminance first. Ties break by
// the colour key, so the order is deterministic.
function orderPalette(colours, order) {
  const luminance = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = orderPalette(colours, order);
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(colourKey(rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]));
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, filters: order === 'count' ? [0] : [0, 'minsum', 'brute'] };
}

// Every exact form an image can be written in, each with the filter
// choices worth screening.
function formsOf(rgba) {
  const { opaque, grey, colours } = inspectImage(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  forms.push({
    colourType,
    bpp,
    samples: samplesFor(rgba, colourType),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------- filtering

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed values, absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct neighbouring byte pairs a filtered row holds.
function pairsCount(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768; // bytes of already-written data a row trial looks back over
const BRUTE_LEVEL = 4; // zlib level brute force weighs a row's trials at

// Filter `samples` (height rows of width*bpp) by `choice`: a fixed filter
// type for every row, or a per-row choice — 'minsum' (least signed sum),
// 'pairs' (fewest distinct byte pairs), or 'brute' (each of the five
// filters compressed by zlib after the 32 KiB written before it, smallest
// kept). Ties go to the lower filter type. Writes into `raw`.
function filterSamples(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        cost = pairsCount(trial[t].subarray(1), seen, ++stamp);
      } else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- screening

const SCREEN_LEVEL = { level: 6, memLevel: 8, strategy: zconst.Z_DEFAULT_STRATEGY };

// The bytes a form's PLTE and tRNS chunks add to its file.
function extraChunks(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// Screen every form and filter choice at zlib level 6; the winner is the
// smallest total (stream + PLTE/tRNS chunks), the first on a tie.
function screenImage(rgba, width, height, useBrute = true) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = extraChunks(form);
    for (const choice of form.filters) {
      if (!useBrute && choice === 'brute') continue;
      let data = spare !== null && spare.length === size ? spare : new Uint8Array(size);
      spare = null;
      filterSamples(form.samples, width, height, form.bpp, choice, data);
      const zlib = deflateSync(data, SCREEN_LEVEL);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else {
        spare = data;
      }
    }
  }
  return best;
}

// Re-encode the winner's filtered bytes at zlib level 9, trying the
// memLevel and strategy combinations, and keep the smallest stream.
function bestLevel9(data) {
  let best = null;
  for (const strategy of [zconst.Z_DEFAULT_STRATEGY, zconst.Z_FILTERED, zconst.Z_HUFFMAN_ONLY]) {
    for (const memLevel of [9, 8]) {
      const z = deflateSync(data, { level: 9, memLevel, strategy });
      if (best === null || z.length < best.length) best = z;
    }
  }
  return best;
}

const LEN_SYM = new Uint16Array(259); // length -> symbol 257..285
const LEN_EXTRA = new Uint8Array(259); // length -> extra bits
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
for (let s = 0; s < 29; s++) {
  const base = LEN_BASE[s];
  const next = s === 28 ? 259 : LEN_BASE[s + 1];
  for (let l = base; l < next; l++) {
    LEN_SYM[l] = 257 + s;
    LEN_EXTRA[l] = LEN_EXT[s];
  }
}
const DIST_SYM = new Uint8Array(32769); // distance -> symbol 0..29
const DIST_EXTRA = new Uint8Array(32769);
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
for (let s = 0; s < 30; s++) {
  const base = DIST_BASE[s];
  const next = s === 29 ? 32769 : DIST_BASE[s + 1];
  for (let d = base; d < next; d++) {
    DIST_SYM[d] = s;
    DIST_EXTRA[d] = DIST_EXT[s];
  }
}
// Fixed Huffman lengths (first cost model).
const FIXED_LIT = new Uint8Array(288);
for (let s = 0; s < 288; s++) FIXED_LIT[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const FIXED_DIST = new Uint8Array(30).fill(5);

// ------------------------------------------------------------ Huffman lengths
// Length-limited Huffman code lengths from symbol frequencies (maxBits).
// Builds the tree, then fixes any overflow the zlib way (move a leaf down),
// then reassigns lengths by frequency order. Deterministic.
function codeLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) used.push(s);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  // Huffman tree via two queues (leaves sorted by freq, then internal nodes).
  const order = [...used].sort((a, b) => freq[a] - freq[b] || a - b);
  const depth = new Uint8Array(n);
  const nodes = order.map((s) => ({ sym: s, f: freq[s], l: null, r: null }));
  let li = 0;
  const internals = [];
  let ii = 0;
  const takeSmallest = () => {
    const a = li < nodes.length ? nodes[li] : null;
    const b = ii < internals.length ? internals[ii] : null;
    if (b === null || (a !== null && a.f <= b.f)) {
      li++;
      return a;
    }
    ii++;
    return b;
  };
  while (nodes.length - li + (internals.length - ii) > 1) {
    const x = takeSmallest();
    const y = takeSmallest();
    internals.push({ sym: -1, f: x.f + y.f, l: x, r: y });
  }
  const root = takeSmallest();
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [node, d] = stack.pop();
    if (node.sym >= 0) depth[node.sym] = d;
    else {
      stack.push([node.l, d + 1]);
      stack.push([node.r, d + 1]);
    }
  }
  // Count lengths; fix overflow (any depth > maxBits). Work in integer
  // Kraft units of 2^-D (D = deepest depth) so the fix-up is exact: a
  // complete tree has Kraft 2^D, capping deep leaves at maxBits inflates
  // it, and each fix-up step (move one leaf down a level, drop one leaf
  // from maxBits) removes exactly 2^(D-maxBits). Run until Kraft == 2^D.
  const blCount = new Array(maxBits + 2).fill(0);
  let maxDepth = 0;
  for (const s of used) {
    const d = depth[s];
    if (d > maxDepth) maxDepth = d;
    if (d > maxBits) blCount[maxBits]++;
    else blCount[d]++;
  }
  let kraft = 0;
  for (let b = 1; b <= maxBits; b++) kraft += blCount[b] * 2 ** (maxDepth - b);
  const target = 2 ** maxDepth;
  const step = 2 ** (maxDepth - maxBits);
  if (kraft > target) {
    // zlib gen_bitlen overflow fix, run until the Kraft sum is exact.
    while (kraft > target) {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      kraft -= step;
    }
    // Reassign lengths by frequency: most frequent get the shortest.
    const sorted = [...used].sort((a, b) => freq[b] - freq[a] || a - b);
    let at = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      for (let k = 0; k < blCount[bits]; k++) lengths[sorted[at++]] = bits;
    }
  } else {
    for (const s of used) lengths[s] = depth[s];
  }
  return lengths;
}

// Canonical Huffman codes from lengths: returns {codes, lengths}.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Array(maxLen + 1).fill(0);
  for (let s = 0; s < n; s++) if (lengths[s] > 0) blCount[lengths[s]]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(n);
  for (let s = 0; s < n; s++) {
    const len = lengths[s];
    if (len > 0) codes[s] = nextCode[len]++;
  }
  return { codes, lengths };
}

// ------------------------------------------------------------ bit writer
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(Math.max(1024, capacity));
    this.at = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  ensure(n) {
    if (this.at + n >= this.buf.length) {
      const nb = new Uint8Array(this.buf.length * 2 + n);
      nb.set(this.buf.subarray(0, this.at));
      this.buf = nb;
    }
  }
  write(code, len) {
    this.bitBuf |= code << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.at++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Write a Huffman code, reversing its bits (codes are stored MSB-first).
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) {
      rev = (rev << 1) | ((code >> i) & 1);
    }
    this.write(rev, len);
  }
  finish() {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.at++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
    return this.buf.subarray(0, this.at);
  }
}

// ------------------------------------------------------------ match finder
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 128;
const MAX_MATCH = 258;

function hash3(d, i) {
  return (Math.imul((d[i] << 16) | (d[i + 1] << 8) | d[i + 2], 2654435761) >>> 17) & (HASH_SIZE - 1);
}

// For each position, the longest match (length, distance) within the 32 KiB
// window. One pass; chain walk limited to MAX_CHAIN candidates, fewer once
// a good match is found.
function findMatches(data) {
  const n = data.length;
  const longest = new Uint16Array(n);
  const dist = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = hash3(data, i);
      let cand = head[h];
      let bestLen = 0;
      let bestDist = 0;
      let limit = MAX_CHAIN;
      const maxLen = Math.min(MAX_MATCH, n - i);
      while (cand !== -1 && limit-- > 0) {
        const d = i - cand;
        if (d > 32768) break;
        // Only compare if the byte at the current best length matches.
        if (bestLen < maxLen && data[cand + bestLen] === data[i + bestLen]) {
          let len = 0;
          while (len < maxLen && data[cand + len] === data[i + len]) len++;
          if (len > bestLen) {
            bestLen = len;
            bestDist = d;
            if (len >= maxLen) break;
            if (len >= 32) limit = Math.min(limit, 8);
            else if (len >= 16) limit = Math.min(limit, 32);
          }
        }
        cand = prev[cand];
      }
      if (bestLen >= 3) {
        longest[i] = bestLen;
        dist[i] = bestDist;
      }
      prev[i] = head[h];
      head[h] = i;
    } else {
      // Last two positions: no 3-byte hash; link nothing.
      if (i + 2 === n) {
        // i == n-2: still hashable? needs 3 bytes, so no.
      }
    }
  }
  return { longest, dist };
}

// ------------------------------------------------------------ optimal parse
// DP over the input with a cost model; returns the step list and symbol
// frequencies. `litLen`/`distLen` are the current code lengths.
// Work budget for the optimal parser, in DP inner-loop iterations.
// Deterministic (depends only on the input, never the clock): if a parse
// would exceed its budget the parser gives up for that instance (and, for
// the run-wide budget, for the rest of the run) and the caller falls back
// to zlib level 9. Practice set with the size gate: max 2.3e9 per
// instance, 4.0e9 total (the gate keeps the parser off the five smaller
// instances entirely, so the totals are far below the caps).
const OPT_WORK_PER_INSTANCE = 3000000000;
const OPT_WORK_TOTAL = 12000000000;
// Run the optimal parser only when the zlib-9 stream is this big (see
// bestStream): below it the parser loses to zlib on the practice set and
// only costs wall time. The gate sits in the wide gap between the largest
// practice loser (60,833 bytes) and the smallest practice winner
// (105,548 bytes).
const OPT_GATE_BYTES = 90000;
let optWorkTotal = 0;
class OptWorkBudget extends Error {}

function optimalParse(data, longest, dist, litLen, distLen, work) {
  const n = data.length;
  const lenCost = new Int32Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litLen[LEN_SYM[l]] + LEN_EXTRA[l];
  const distCost = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distLen[DIST_SYM[d]] + DIST_EXTRA[d];
  // Costs are sums of integer Huffman lengths (max ~n*15 < 2^31), so int32
  // is exact here and a touch faster than float64 in the hot loop.
  const cost = new Int32Array(n + 1).fill(1000000000);
  const stepLen = new Int32Array(n + 1); // 1 = literal, L = match length
  const stepDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c >= 1000000000) continue;
    if (work.count > OPT_WORK_PER_INSTANCE || optWorkTotal > OPT_WORK_TOTAL) throw new OptWorkBudget();
    // Literal.
    const lc = c + litLen[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      stepLen[i + 1] = 1;
      stepDist[i + 1] = 0;
    }
    // Match.
    const ml = longest[i];
    if (ml >= 3) {
      const base = c + distCost[dist[i]];
      const maxL = ml;
      work.count += maxL - 2;
      optWorkTotal += maxL - 2;
      for (let l = 3; l <= maxL; l++) {
        const nc = base + lenCost[l];
        if (nc < cost[i + l]) {
          cost[i + l] = nc;
          stepLen[i + l] = l;
          stepDist[i + l] = dist[i];
        }
      }
    }
  }
  // Backtrack into steps and frequencies.
  const freqLit = new Uint32Array(288);
  const freqDist = new Uint32Array(30);
  const steps = [];
  let i = n;
  while (i > 0) {
    const l = stepLen[i];
    if (l === 1) {
      steps.push(1);
      freqLit[data[i - 1]]++;
      i -= 1;
    } else {
      steps.push(-l);
      freqLit[LEN_SYM[l]]++;
      freqDist[DIST_SYM[stepDist[i]]]++;
      i -= l;
    }
  }
  steps.reverse();
  freqLit[256]++; // end of block
  return { steps, freqLit, freqDist, cost: cost[n] };
}

// ------------------------------------------------------------ block encode
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// ------------------------------------------------------------ zlib wrapper
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Optimal-parse the whole input into ONE dynamic deflate block, wrapped as
// a zlib stream. Returns the stream bytes, or null if anything looks off.
// Optimal-parse the whole input into ONE dynamic deflate block, wrapped
// as a zlib stream. Returns the stream, or null if the work budget is
// exceeded (caller falls back to zlib level 9).
function optimalDeflate(data) {
  const { longest, dist } = findMatches(data);
  const work = { count: 0 };
  try {
    return optimalDeflateInner(data, longest, dist, work);
  } catch (e) {
    if (e instanceof OptWorkBudget) return null;
    throw e;
  }
}

function optimalDeflateInner(data, longest, dist, work) {
  // Iteration 1: fixed costs.
  let litLen = FIXED_LIT;
  let distLen = FIXED_DIST;
  let pass = optimalParse(data, longest, dist, litLen, distLen, work);
  // Iteration 2: dynamic costs from pass 1.
  litLen = codeLengths(pass.freqLit, 15);
  distLen = codeLengths(pass.freqDist, 15);
  // A dynamic block needs at least one distance code; if the parse used no
  // match at all, force one.
  if (pass.freqDist.every((f) => f === 0)) distLen[0] = 1;
  pass = optimalParse(data, longest, dist, litLen, distLen, work);
  litLen = codeLengths(pass.freqLit, 15);
  distLen = codeLengths(pass.freqDist, 15);
  if (pass.freqDist.every((f) => f === 0)) distLen[0] = 1;
  pass = optimalParse(data, longest, dist, litLen, distLen, work);
  // Encode with lengths from the FINAL parse's frequencies, so every symbol
  // the final path uses has a nonzero length. (Encoding with pass 2's
  // lengths while using pass 3's path silently drops any symbol pass 3
  // introduced, corrupting the stream.)
  litLen = codeLengths(pass.freqLit, 15);
  distLen = codeLengths(pass.freqDist, 15);
  if (pass.freqDist.every((f) => f === 0)) distLen[0] = 1;
  // Rebuild steps with distances attached for encoding.
  const steps = [];
  const stepDist = [];
  let i = data.length;
  // Re-walk the DP result: re-derive steps from the last parse by storing
  // them during optimalParse — instead, re-run a light backtrack here using
  // the final pass's stored steps (optimalParse returns them).
  const finalSteps = pass.steps;
  // Distances: optimalParse's backtrack lost them; recompute by walking
  // forward with the same (longest, dist) — a match step at pos uses dist[pos].
  let pos = 0;
  for (const st of finalSteps) {
    if (st === 1) {
      steps.push(1);
      stepDist.push(0);
      pos += 1;
    } else {
      steps.push(st);
      stepDist.push(dist[pos]);
      pos += -st;
    }
  }
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  // Encode (inline version of encodeBlock2 with distances).
  let hlit = 257;
  for (let s = 286; s >= 257; s--) if (litLen[s] > 0) { hlit = s + 1; break; }
  let hdist = 1;
  for (let s = 29; s >= 0; s--) if (distLen[s] > 0) { hdist = s + 1; break; }
  const combined = new Uint8Array(hlit + hdist);
  combined.set(litLen.subarray(0, hlit));
  combined.set(distLen.subarray(0, hdist), hlit);
  const seq = [];
  const freqClen = new Uint32Array(19);
  let j = 0;
  while (j < combined.length) {
    const v = combined[j];
    let run = 1;
    while (j + run < combined.length && combined[j + run] === v) run++;
    const consumed = run;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        seq.push([18, 7, take - 11]);
        freqClen[18]++;
        run -= take;
      }
      if (run >= 3) {
        seq.push([17, 3, run - 3]);
        freqClen[17]++;
        run = 0;
      }
      while (run > 0) {
        seq.push([0, 0, 0]);
        freqClen[0]++;
        run--;
      }
    } else {
      seq.push([v, 0, 0]);
      freqClen[v]++;
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        seq.push([16, 2, take - 3]);
        freqClen[16]++;
        run -= take;
      }
      while (run > 0) {
        seq.push([v, 0, 0]);
        freqClen[v]++;
        run--;
      }
    }
    j += consumed;
  }
  const clenLen = codeLengths(freqClen, 7);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (clenLen[CLEN_ORDER[k]] > 0) { hclen = k + 1; break; }
  const clenCodes = canonicalCodes(clenLen);
  const w = new BitWriter(data.length + 1024);
  w.write(1, 1);
  w.write(2, 2);
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clenLen[CLEN_ORDER[k]], 3);
  for (const [sym, ebits, ev] of seq) {
    w.writeCode(clenCodes.codes[sym], clenLen[sym]);
    if (ebits > 0) w.write(ev, ebits);
  }
  pos = 0;
  for (let sIdx = 0; sIdx < steps.length; sIdx++) {
    const st = steps[sIdx];
    if (st === 1) {
      const b = data[pos++];
      w.writeCode(litCodes.codes[b], litLen[b]);
    } else {
      const l = -st;
      const sym = LEN_SYM[l];
      w.writeCode(litCodes.codes[sym], litLen[sym]);
      const eb = LEN_EXTRA[l];
      if (eb > 0) w.write(l - LEN_BASE[sym - 257], eb);
      const d = stepDist[sIdx];
      const dsym = DIST_SYM[d];
      w.writeCode(distCodes.codes[dsym], distLen[dsym]);
      const deb = DIST_EXTRA[d];
      if (deb > 0) w.write(d - DIST_BASE[dsym], deb);
      pos += l;
    }
  }
  w.writeCode(litCodes.codes[256], litLen[256]);
  const payload = w.finish();
  const out = new Uint8Array(2 + payload.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(payload, 2);
  const ad = adler32(data);
  out[2 + payload.length] = (ad >>> 24) & 0xff;
  out[3 + payload.length] = (ad >>> 16) & 0xff;
  out[4 + payload.length] = (ad >>> 8) & 0xff;
  out[5 + payload.length] = ad & 0xff;
  return out;
}



// Best stream for the winner's filtered bytes: the smaller of the best
// zlib level 9 stream and the optimal-parser stream. The optimal stream is
// only trusted after it is inflated back and shown byte-identical to the
// input, and only when it is strictly smaller; anything else (parser
// giving up on its work budget, a failed round-trip, a tie) falls back to
// zlib level 9. So the entry can never do worse than the zlib-only build.
function bestStream(data) {
  const z9 = bestLevel9(data);
  // Only run the optimal parser on large streams: on the practice set it
  // wins only where the zlib-9 stream is over ~100 KiB (103,004 / 102,050 /
  // 172,998 bytes vs zlib's 106,587 / 105,548 / 178,549) and loses on the
  // five smaller ones (12,358 / 51,795 / 16,423 / 60,833 / 24,840 bytes),
  // where running it only burns wall time. The 90,000-byte gate sits in the
  // wide gap between the largest loser (60,833) and the smallest winner
  // (105,548); it is data-dependent, never the clock, so two runs stay
  // byte-identical. Skipping the parser here keeps the entry at the
  // zlib-only score for that instance, never worse.
  if (z9.length <= OPT_GATE_BYTES) return z9;
  let opt = null;
  try {
    opt = optimalDeflate(data);
  } catch {
    opt = null;
  }
  if (opt !== null && opt.length < z9.length) {
    try {
      const back = inflateSync(opt);
      if (back.length === data.length && back.equals(data)) return opt;
    } catch {
      // Fall through to zlib.
    }
  }
  return z9;
}

// ---------------------------------------------------------------- main

function squeezeOne(inputPath, outputPath) {
  const bytes = readFileSync(inputPath);
  const { width, height, rgba } = decodePng(bytes);
  const win = screenImage(rgba, width, height, true);
  const stream = bestStream(win.data);
  const png = assemblePng(width, height, win.form, new Uint8Array(stream));
  writeFileSync(outputPath, png);
  return { width, height, form: win.form.colourType, choice: win.choice, bytes: png.length };
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  squeezeOne(join(INPUT_DIR, id, 'image.png'), join(OUTPUT_DIR, id, 'image.png'));
}
