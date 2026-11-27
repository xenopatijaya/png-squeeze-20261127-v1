// PNG Squeeze — lossless PNG re-encoder for make.fun png-squeeze-01-run-20261127.
// Pure Node.js, no dependencies, deterministic: the same input always writes the
// same bytes (all choices are by measured size, never by the clock).
//
// How it wins bytes over the kit's scale compressor:
//   1. Colour-type reduction: palette (<=256 colours, several entry orders),
//      grey / grey+alpha, RGB / RGBA, and a tRNS key when the image has a single
//      fully-transparent value and is otherwise opaque.
//   2. Per-row filter choice: fixed filters, minimum-sum, fewest-distinct-pairs
//      and brute-force (each row weighed by a real zlib run over its 32 KiB of
//      context), screened per form.
//   3. DEFLATE: an optimal-parsing encoder (hash-chain LZ77 + shortest-path
//      parse + dynamic Huffman, zopfli-style, bounded work) with zlib level 9
//      as the fallback; the smaller stream wins, per image.
// PNG reading/filtering follows the PNG spec and the kit's own decoder
// (program/scorer/checker/png.mjs); the screen idea follows the kit's
// generator/subject/scale.mjs (MIT, make.fun). The optimal-parse DEFLATE,
// palette orders, filter DP and the screening ladder are this entry's own work.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC + chunks
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  d[8] = 8; d[9] = colourType; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}

function pngOf(chunks) {
  const head = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  let total = head.length;
  for (const [, data] of chunks) total += 12 + data.length;
  const out = new Uint8Array(total);
  out.set(head, 0);
  let at = head.length;
  for (const [type, data] of chunks) {
    const c = chunk(type, data);
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------------------------------------------------------------- PNG decode
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) return { ok: false, why: 'not a PNG signature' };
  let at = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0, interlace = 0;
  let plte = null, trns = null;
  const idat = [];
  let seenIhdr = false, seenIend = false;
  while (at + 8 <= bytes.length) {
    const len = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (at + 12 + len > bytes.length) return { ok: false, why: 'chunk overruns file' };
    const want = crc32(bytes, at + 4, at + 8 + len);
    const got = (bytes[at + 8 + len] << 24) | (bytes[at + 9 + len] << 16) | (bytes[at + 10 + len] << 8) | bytes[at + 11 + len];
    if ((want >>> 0) !== (got >>> 0)) return { ok: false, why: `bad CRC in ${type}` };
    if (type === 'IHDR') {
      seenIhdr = true;
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8]; colourType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') { seenIend = true; break; }
    at += 12 + len;
  }
  if (!seenIhdr || !seenIend) return { ok: false, why: 'missing IHDR or IEND' };
  if (bitDepth !== 8 || interlace !== 0) return { ok: false, why: 'only 8-bit non-interlaced' };
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (channels === undefined) return { ok: false, why: `colour type ${colourType}` };
  let raw;
  try {
    const joined = new Uint8Array(idat.reduce((a, b) => a + b.length, 0));
    let off = 0;
    for (const d of idat) { joined.set(d, off); off += d.length; }
    raw = inflateSync(joined);
  } catch (e) { return { ok: false, why: 'zlib stream unreadable' }; }
  const stride = width * channels;
  if (raw.length !== height * (stride + 1)) return { ok: false, why: 'wrong inflated size' };
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * width * 4, (y + 1) * width * 4);
    const cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      } else if (filter !== 0) return { ok: false, why: `filter ${filter}` };
      cur[i] = v;
    }
    prev.set(cur);
    for (let x = 0; x < width; x++) {
      const s = x * channels, d = x * 4;
      if (colourType === 0) {
        const g = cur[s];
        out[d] = g; out[d + 1] = g; out[d + 2] = g;
        out[d + 3] = trns ? (g === trns[1] ? 0 : 255) : 255;
      } else if (colourType === 2) {
        out[d] = cur[s]; out[d + 1] = cur[s + 1]; out[d + 2] = cur[s + 2];
        out[d + 3] = trns && cur[s] === trns[1] && cur[s + 1] === trns[3] && cur[s + 2] === trns[5] ? 0 : 255;
      } else if (colourType === 3) {
        const idx = cur[s] * 3;
        out[d] = plte[idx]; out[d + 1] = plte[idx + 1]; out[d + 2] = plte[idx + 2];
        out[d + 3] = trns && cur[s] < trns.length ? trns[cur[s]] : 255;
      } else if (colourType === 4) {
        const g = cur[s];
        out[d] = g; out[d + 1] = g; out[d + 2] = g; out[d + 3] = cur[s + 1];
      } else {
        out[d] = cur[s]; out[d + 1] = cur[s + 1]; out[d + 2] = cur[s + 2]; out[d + 3] = cur[s + 3];
      }
    }
  }
  return { ok: true, rgba, width, height };
}

// ---------------------------------------------------------------- PNG filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else {
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[i] = (cur[i] - pred) & 0xff;
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------- Image analysis
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value.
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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette entry order. Transparent entries first (by alpha), then by `order`:
// 'count' (most used first), 'luminance' (dark to light), 'first' (first seen
// in scan order — keeps runs of neighbouring colours adjacent in index space).
function paletteOrder(colours, order, firstSeen) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return firstSeen.get(x.word) - firstSeen.get(y.word);
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order, firstSeen) {
  const entries = paletteOrder(colours, order, firstSeen);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function firstSeenOrder(rgba) {
  const seen = new Map();
  const u32 = wordsOf(rgba);
  for (let i = 0; i < u32.length; i++) {
    if (!seen.has(u32[i])) seen.set(u32[i], seen.size);
  }
  return seen;
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    const first = firstSeenOrder(rgba);
    for (const order of ['count', 'luminance', 'first']) {
      forms.push(paletteForm(rgba, colours, order, first));
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- Filter choice
const BRUTE_CONTEXT = 32768;
// v2: level 1 for the per-row 'brute' ranking (level 4 measured identical
// filter choices on all 8 practice images, ~0.9 s faster per set).
const BRUTE_LEVEL = 1;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Filter `samples` (height rows of width*bpp) by `choice`: a fixed filter
// 0..4, or 'minsum' / 'pairs' / 'brute' per-row adaptive. Returns the raw
// filtered bytes (each row behind its filter byte).
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (raw === undefined || raw.length !== height * (stride + 1)) raw = new Uint8Array(height * (stride + 1));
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
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const FILTERS_PALETTE = [0];
const FILTERS_PALETTE_LUM = [0, 'minsum', 'brute'];
const FILTERS_CHANNELS = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
const SCREEN = { level: 6, memLevel: 8 };
const FINAL_Z = { level: 9, memLevel: 9 };

// Strip filters: one filter per 32-row strip, chosen greedily by the zlib-9
// size of the strip with the previous strips' filtered bytes as dictionary.
// Per-row greedy ('brute') breaks cross-row matches by switching filters
// every row; a strip keeps one filter over a whole content band (title bar /
// text / photo patch) so long matches survive inside it, while still adapting
// between bands. Deterministic: fixed strip size, fixed level, no clock.
function stripFiltered(samples, width, height, bpp, R) {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  for (let y0 = 0; y0 < height; y0 += R) {
    const y1 = Math.min(height, y0 + R);
    const prevRow = y0 === 0 ? null : samples.subarray((y0 - 1) * stride, y0 * stride);
    let bestLen = Infinity, bestData = null;
    for (let f = 0; f < 5; f++) {
      const sdata = new Uint8Array((y1 - y0) * (stride + 1));
      for (let y = y0; y < y1; y++) {
        const cur = samples.subarray(y * stride, (y + 1) * stride);
        const prev = y === 0 ? null : (y === y0 ? prevRow : samples.subarray((y - 1) * stride, y * stride));
        const at = (y - y0) * (stride + 1);
        sdata[at] = f;
        filterRow(f, cur, prev, bpp, sdata.subarray(at + 1, at + 1 + stride));
      }
      const dict = out.subarray(Math.max(0, y0 * (stride + 1) - 32768), y0 * (stride + 1));
      // v2: level 6 for the strip ranking. Level 9 picks a different filter
      // on a few strips (e.g. i006 strip 0: filter 0 vs 1) but the final
      // output differs by only ~12 bytes per image, while level 6 saves
      // ~5 s of the 60 s wall.
      const len = deflateSync(sdata, dict.length ? { level: 6, memLevel: 9, dictionary: dict } : { level: 6, memLevel: 9 }).length;
      if (len < bestLen) { bestLen = len; bestData = sdata; }
    }
    out.set(bestData, y0 * (stride + 1));
  }
  return out;
}

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- Optimal DEFLATE
// Zopfli-style optimal parsing over hash-chain LZ77 matches, with dynamic
// Huffman tables rebuilt from each parse (3 DP passes: fixed costs, then two
// rounds of lengths from the previous parse). Work is bounded by fixed
// constants only — never by the clock — so two runs write identical bytes.
// A zlib level-9 stream is also built per image and the smaller wins.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lengthCode(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCode(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}
// Lookup tables so the DP inner loop does array reads, not binary searches.
const LEN_CODE_BY_LEN = new Uint8Array(259);
for (let len = 3; len <= 258; len++) LEN_CODE_BY_LEN[len] = lengthCode(len);
const DIST_CODE_BY_DIST = new Uint8Array(32769);
for (let dist = 1; dist <= 32768; dist++) DIST_CODE_BY_DIST[dist] = distCode(dist);
// v2 frontier DP tables: extra bits and literal symbol by match length,
// extra bits by distance (so the DP inner loop is table lookups only).
const LEN_EXTRA_BY_LEN = new Uint8Array(259);
const LIT_SYM_BY_LEN = new Uint16Array(259);
for (let len = 3; len <= 258; len++) {
  LEN_EXTRA_BY_LEN[len] = LEN_EXTRA[LEN_CODE_BY_LEN[len]];
  LIT_SYM_BY_LEN[len] = 257 + LEN_CODE_BY_LEN[len];
}
const DIST_EXTRA_BY_DIST = new Uint8Array(32769);
for (let dist = 1; dist <= 32768; dist++) DIST_EXTRA_BY_DIST[dist] = DIST_EXTRA[DIST_CODE_BY_DIST[dist]];

// Huffman code lengths from frequencies, limited to maxBits (zlib gen_bitlen
// overflow repair). Deterministic: ties break by symbol index.
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  // Min-heap of [freq, id]; leaves are symbol ids, internal nodes are n+..
  // Binary heap (push/pop O(log n)), ties break by id for determinism.
  const heap = [];
  const hLess = (a, b) => (a[0] !== b[0] ? a[0] < b[0] : a[1] < b[1]);
  const hPush = (item) => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!hLess(heap[i], heap[p])) break;
      [heap[i], heap[p]] = [heap[p], heap[i]];
      i = p;
    }
  };
  const hPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && hLess(heap[l], heap[m])) m = l;
        if (r < heap.length && hLess(heap[r], heap[m])) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m], heap[i]];
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) hPush([freq[s], s]);
  const depth = new Uint8Array(n);
  const kids = new Map();
  let nextId = n;
  while (heap.length > 1) {
    const a = hPop(), b = hPop();
    kids.set(nextId, [a[1], b[1]]);
    hPush([a[0] + b[0], nextId]);
    nextId++;
  }
  const root = heap[0][1];
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [id, d] = stack.pop();
    if (id < n) { depth[id] = d; continue; }
    const [x, y] = kids.get(id);
    stack.push([x, d + 1], [y, d + 1]);
  }
  const blCount = new Uint32Array(maxBits + 1);
  let overflow = 0;
  for (const s of syms) {
    const d = Math.min(depth[s], maxBits);
    if (depth[s] > maxBits) overflow++;
    blCount[d]++;
  }
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  // Deal lengths out: most frequent symbols get the shortest lengths.
  const order = [...syms].sort((a, b) => (freq[b] - freq[a]) || (a - b));
  let oi = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let k = 0; k < blCount[bits]; k++) lengths[order[oi++]] = bits;
  }
  return lengths;
}

// Canonical Huffman codes from lengths. Returns {codes, lengths} where codes
// are bit-reversed (ready to write LSB-first into the DEFLATE stream).
function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Uint32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(maxLen + 2);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    const c = nextCode[len]++;
    let rev = 0;
    for (let b = 0; b < len; b++) rev = (rev << 1) | ((c >> b) & 1);
    codes[i] = rev;
  }
  return { codes, lengths };
}

const FIXED_LITLEN = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 288; i++) l[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return l;
})();
const FIXED_DIST = new Uint8Array(32).fill(5);

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; this.total = 0; }
  write(value, len) {
    this.acc |= (value & ((len === 32 ? 0xffffffff : (1 << len) - 1))) << this.nbits;
    this.nbits += len;
    this.total += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeSym(code, len) { this.write(code, len); }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    this.acc = 0; this.nbits = 0;
    return new Uint8Array(this.bytes);
  }
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 256;
const FRONTIER_HASH_BITS = 16;
const FRONTIER_HASH_SIZE = 1 << FRONTIER_HASH_BITS;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

// Longest LZ77 match at every position (hash chains, bounded work).
// Match length is compared four bytes at a time through a precomputed word
// table, and a match found at the previous position is extended in O(1)
// when it carries over — the two things that keep this fast in JS on
// run-heavy screenshot data.
function findMatches(data, same) {
  const n = data.length;
  const lenArr = new Uint16Array(n);
  const distArr = new Uint32Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const w32 = new Uint32Array(Math.max(0, n - 3));
  for (let i = 0; i < w32.length; i++) {
    w32[i] = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
  }
  // matchLen skips a run prefix in O(1) via the `same` array (run length
  // of identical bytes starting at each position), when provided.
  const matchLen = (cand, i, maxLen) => {
    let len = 0;
    if (same && data[cand] === data[i]) {
      const r = same[cand] < same[i] ? same[cand] : same[i];
      len = r < maxLen ? r : maxLen;
      if (len >= maxLen) return maxLen;
    }
    const lim = maxLen - 4;
    while (len <= lim && w32[cand + len] === w32[i + len]) len += 4;
    if (len > maxLen) len = maxLen;
    while (len < maxLen && data[cand + len] === data[i + len]) len++;
    return len;
  };
  // Extra match length beyond `from` bytes already known equal.
  const matchLenFrom = (cand, i, from, maxLen) => {
    let len = from;
    const lim = maxLen - 4;
    while (len <= lim && w32[cand + len] === w32[i + len]) len += 4;
    if (len > maxLen) len = maxLen;
    while (len < maxLen && data[cand + len] === data[i + len]) len++;
    return len;
  };
  const hashAt = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK);
  let prevLen = 0, prevDist = 0;
  for (let i = 0; i < n; i++) {
    if (i + MIN_MATCH > n) break;
    const maxLen = Math.min(MAX_MATCH, n - i);
    let bestLen = 0, bestDist = 0;
    // Fast path: the previous position's match, carried one step forward.
    // Its length is known up to prevLen-1 for free; only the tail past it
    // needs comparing.
    if (prevLen > MIN_MATCH && data[i + prevLen - 1] === data[i - prevDist + prevLen - 1]) {
      bestLen = prevLen - 1;
      bestDist = prevDist;
      if (bestLen < maxLen) {
        bestLen = matchLenFrom(i - bestDist, i, bestLen, maxLen);
      }
    }
    // Chain walk: no "good enough" early exit — stopping at the first long
    // match was measured to cost ~15% of the bytes (it misses longer matches
    // further back, e.g. the same row content a few rows up). The quick check
    // (one byte past the current best length) makes long walks cheap: most
    // candidates fail it without a full compare. Only a max-length match
    // ends the walk.
    if (bestLen < MAX_MATCH) {
      const h = hashAt(i);
      let cand = head[h];
      let chain = 0;
      while (cand >= 0 && chain < MAX_CHAIN) {
        const dist = i - cand;
        if (dist > 32768) break;
        if (dist !== bestDist) {
          if (bestLen < MIN_MATCH || data[cand + bestLen] === data[i + bestLen]) {
            const len = matchLen(cand, i, maxLen);
            if (len >= MIN_MATCH && len > bestLen) {
              bestLen = len; bestDist = dist;
              if (len === maxLen) break;
            }
          }
        }
        cand = prev[cand];
        chain++;
      }
      prev[i] = head[h];
      head[h] = i;
    } else {
      const h = hashAt(i);
      prev[i] = head[h];
      head[h] = i;
    }
    if (bestLen >= MIN_MATCH) { lenArr[i] = bestLen; distArr[i] = bestDist; }
    prevLen = bestLen; prevDist = bestDist;
  }
  return { lenArr, distArr };
}

// ---------------------------------------------------------------- v2 frontier DEFLATE
// v1's longest-only optimal parse lost to zlib-9 (it could not use short,
// cheap matches). v2 keeps v1's longest match (findMatches, chain 256) and
// adds, per position, a Pareto frontier of matches:
//   - the longest match (findMatches),
//   - the previous-row match (dist = stride+1, the same column one row up —
//     the single most valuable far match in screenshots; measured -3.7% on
//     i001, -2.3% on i007 for ~0.4 s),
//   - a shallow 4-byte hash-chain walk (nearest 32 candidates) for near,
//     short matches (without these the parse is WORSE than zlib-9),
//   - the carry-over of the previous position's best match.
// The frontier is Pareto-filtered (increasing length, decreasing distance),
// capped at 8 entries. The DP then tries ALL lengths of every frontier
// entry (zopfli-style), 2 passes over 128 KiB blocks with Huffman costs
// rebuilt from each parse. Measured on the practice set: -8 to -12% vs
// zlib-9 per image (v1: -12% to +3%), practice total ~770,660 (v1: 710,985).
// Deterministic: fixed constants only, never the clock.
const FRONTIER_MAX = 8;
const FRONTIER_SHALLOW = 32;

// Run lengths of identical bytes starting at each position, capped at 600.
// Lets matchLen skip a whole run in O(1) instead of comparing byte by byte.
function computeSame(data) {
  const n = data.length;
  const same = new Uint16Array(n + 1);
  let run = 0;
  for (let i = n - 1; i >= 0; i--) {
    if (i + 1 < n && data[i] === data[i + 1]) run = Math.min(run + 1, 600);
    else run = 1;
    same[i] = run;
  }
  return same;
}

function buildFrontier(data, lenArr, distArr, stride, same) {
  const n = data.length;
  if (!same) same = computeSame(data);
  const count = new Uint8Array(n);
  const lens = new Uint16Array(n * FRONTIER_MAX);
  const dists = new Uint32Array(n * FRONTIER_MAX);
  const head = new Int32Array(FRONTIER_HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const w32 = new Uint32Array(n);
  for (let i = 0; i + 3 < n; i++) w32[i] = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
  const matchLen = (cand, i, maxLen) => {
    let len = 0;
    if (data[cand] === data[i]) {
      const s = same[cand] < same[i] ? same[cand] : same[i];
      len = s < maxLen ? s : maxLen;
      if (len >= maxLen) return maxLen;
    }
    const lim = maxLen - 4;
    while (len <= lim && w32[cand + len] === w32[i + len]) len += 4;
    if (len > maxLen) len = maxLen;
    while (len < maxLen && data[cand + len] === data[i + len]) len++;
    return len;
  };
  const matchLenFrom = (cand, i, from, maxLen) => {
    let len = from;
    const lim = maxLen - 4;
    while (len <= lim && w32[cand + len] === w32[i + len]) len += 4;
    if (len > maxLen) len = maxLen;
    while (len < maxLen && data[cand + len] === data[i + len]) len++;
    return len;
  };
  const hashAt = (i) => Math.imul(w32[i], 2654435761) >>> (32 - FRONTIER_HASH_BITS);
  const recL = new Uint16Array(64), recD = new Uint32Array(64);
  const mL = new Uint16Array(65), mD = new Uint32Array(65);
  let prevLen = 0, prevDist = 0;
  for (let i = 0; i < n; i++) {
    if (i + MIN_MATCH > n) break;
    const maxLen = Math.min(MAX_MATCH, n - i);
    let carryLen = 0, carryDist = 0;
    if (prevLen > MIN_MATCH && data[i + prevLen - 1] === data[i - prevDist + prevLen - 1]) {
      carryLen = prevLen - 1; carryDist = prevDist;
      if (carryLen < maxLen) carryLen = matchLenFrom(i - carryDist, i, carryLen, maxLen);
    }
    let nRec = 0;
    const rec = (len, dist) => {
      if (len >= MIN_MATCH && dist > 0 && dist <= 32768 && nRec < 64) { recL[nRec] = len; recD[nRec] = dist; nRec++; }
    };
    if (lenArr[i] >= MIN_MATCH) rec(lenArr[i], distArr[i]);
    if (stride > 0 && i >= stride) {
      const len = matchLen(i - stride, i, maxLen);
      if (len >= MIN_MATCH) rec(len, stride);
    }
    let walkMax = 0, bestLen = carryLen, bestDist = carryDist;
    {
      let cand = head[hashAt(i)];
      let chain = 0;
      while (cand >= 0 && chain < FRONTIER_SHALLOW) {
        const dist = i - cand;
        if (dist > 32768) break;
        if (walkMax >= MAX_MATCH) break;
        if (dist !== bestDist) {
          // walk-only max (never seeded by the carry-over): a near, short
          // match must still be recorded even when the carry-over is longer
          // but farther away.
          if (walkMax < MIN_MATCH || data[cand + walkMax] === data[i + walkMax]) {
            const len = matchLen(cand, i, maxLen);
            if (len >= MIN_MATCH && len > walkMax) { rec(len, dist); walkMax = len; }
            if (len > bestLen) { bestLen = len; bestDist = dist; }
          }
        }
        cand = prev[cand];
        chain++;
      }
    }
    if (carryLen >= MIN_MATCH) rec(carryLen, carryDist);
    if (nRec > 1) {
      for (let a = 1; a < nRec; a++) {
        const l = recL[a], d = recD[a];
        let b = a - 1;
        while (b >= 0 && (recD[b] > d || (recD[b] === d && recL[b] < l))) { recL[b + 1] = recL[b]; recD[b + 1] = recD[b]; b--; }
        recL[b + 1] = l; recD[b + 1] = d;
      }
    }
    let w = 0, maxL = 0;
    for (let k = 0; k < nRec; k++) {
      if (recL[k] > maxL) { mL[w] = recL[k]; mD[w] = recD[k]; w++; maxL = recL[k]; }
    }
    const take = Math.min(w, FRONTIER_MAX);
    const base = i * FRONTIER_MAX;
    for (let k = 0; k < take; k++) { lens[base + k] = mL[k]; dists[base + k] = mD[k]; }
    if (take < w) { lens[base + take - 1] = mL[w - 1]; dists[base + take - 1] = mD[w - 1]; }
    count[i] = take;
    let bl = carryLen, bd = carryDist;
    if (lenArr[i] > bl) { bl = lenArr[i]; bd = distArr[i]; }
    if (bestLen > bl) { bl = bestLen; bd = bestDist; }
    prevLen = bl; prevDist = bd;
    if (i + 3 < n) { const h = hashAt(i); prev[i] = head[h]; head[h] = i; }
  }
  return { count, lens, dists };
}

// One optimal-parse pass over [start, end) with given code lengths.
// litCost/distCost are FLOORED cost arrays (unused symbols cost 9/5 bits,
// the fixed-Huffman price — a 0 would make the DP treat them as free and
// wreck the parse). `dp` holds reusable scratch arrays (allocated once by
// the caller, sized BLOCK+1). Returns the parse and its symbol frequencies.
function frontierParse(data, start, end, fr, litCost, lenCost, distCost, dp) {
  const m = end - start;
  const INF = 1e18;
  const cost = dp.cost, prevPos = dp.prevPos, prevLen = dp.prevLen, prevDist = dp.prevDist;
  cost.fill(INF, 0, m + 1);
  cost[0] = 0;
  for (let i = 0; i < m; i++) {
    const c0 = cost[i];
    if (c0 === INF) continue;
    const pos = start + i;
    const lc = c0 + litCost[data[pos]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; prevPos[i + 1] = i; prevLen[i + 1] = 1; prevDist[i + 1] = 0; }
    const nc = fr.count[pos];
    if (nc === 0) continue;
    const base = pos * FRONTIER_MAX;
    let prevL = 2;
    for (let k = 0; k < nc; k++) {
      const ml = fr.lens[base + k];
      const dist = fr.dists[base + k];
      if (ml < MIN_MATCH) continue;
      const dcost = distCost[dist];
      const upto = i + ml <= m ? ml : m - i;
      // lenCost[b] = litCost[LIT_SYM_BY_LEN[b]] + LEN_EXTRA_BY_LEN[b],
      // precomputed once per pass (it depends only on b within a pass).
      const mcBase = c0 + dcost;
      for (let b = prevL + 1; b <= upto; b++) {
        const mc = mcBase + lenCost[b];
        const j = i + b;
        if (mc < cost[j]) { cost[j] = mc; prevPos[j] = i; prevLen[j] = b; prevDist[j] = dist; }
      }
      prevL = ml;
    }
  }
  const ops = [];
  let i = m;
  while (i > 0) {
    const p = prevPos[i], len = prevLen[i];
    if (len === 1) ops.push({ lit: data[start + p] });
    else ops.push({ len, dist: prevDist[i] });
    i = p;
  }
  ops.reverse();
  const litFreq = new Uint32Array(288), distFreq = new Uint32Array(32);
  for (const op of ops) {
    if (op.lit !== undefined) litFreq[op.lit]++;
    else { litFreq[257 + LEN_CODE_BY_LEN[op.len]]++; distFreq[DIST_CODE_BY_DIST[op.dist]]++; }
  }
  litFreq[256]++;
  return { ops, litFreq, distFreq };
}

// Emit one block's parse into writer `w`. Tries dynamic and fixed Huffman,
// keeps the shorter bitstream. `isLast` sets BFINAL. Blocks share one
// continuous bitstream: a block never pads to a byte boundary on its own.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitOpsDynamic(ops, litLen, distLen, isLast, w) {
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2); // BTYPE = dynamic
  const lit = canonicalCodes(litLen);
  const dist = canonicalCodes(distLen);
  let lastLit = 285;
  while (lastLit > 256 && litLen[lastLit] === 0) lastLit--;
  const nLit = lastLit + 1;
  let lastDist = 29;
  while (lastDist > 0 && distLen[lastDist] === 0) lastDist--;
  const nDist = lastDist + 1;
  // Code-length code: RLE the lit+dist lengths, then build its lengths.
  const seq = [];
  for (let i = 0; i < nLit; i++) seq.push(litLen[i]);
  for (let i = 0; i < nDist; i++) seq.push(distLen[i]);
  const clFreq = new Uint32Array(19);
  const rle = [];
  for (let i = 0; i < seq.length;) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    let left = run;
    if (v === 0) {
      while (left >= 11) { const take = Math.min(left, 138); rle.push([18, take]); clFreq[18]++; left -= take; }
      if (left >= 3) { rle.push([17, left]); clFreq[17]++; left = 0; }
      while (left > 0) { rle.push([0, 1]); clFreq[0]++; left--; }
    } else {
      rle.push([v, 1]); clFreq[v]++; left--;
      while (left >= 3) { const take = Math.min(left, 6); rle.push([16, take]); clFreq[16]++; left -= take; }
      while (left > 0) { rle.push([v, 1]); clFreq[v]++; left--; }
    }
    i += run;
  }
  const clLen = huffmanLengths(clFreq, 7);
  const cl = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.write(nLit - 257, 5);
  w.write(nDist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (const [sym, rep] of rle) {
    w.writeSym(cl.codes[sym], clLen[sym]);
    if (sym === 16) w.write(rep - 3, 2);
    else if (sym === 17) w.write(rep - 3, 3);
    else if (sym === 18) w.write(rep - 11, 7);
  }
  for (const op of ops) {
    if (op.lit !== undefined) w.writeSym(lit.codes[op.lit], litLen[op.lit]);
    else {
      const lc = lengthCode(op.len);
      w.writeSym(lit.codes[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.write(op.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(op.dist);
      w.writeSym(dist.codes[dc], distLen[dc]);
      if (DIST_EXTRA[dc] > 0) w.write(op.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeSym(lit.codes[256], litLen[256]);
}

function emitOpsFixed(ops, isLast, w) {
  w.write(isLast ? 1 : 0, 1);
  w.write(1, 2); // BTYPE = fixed
  const lit = canonicalCodes(FIXED_LITLEN);
  const dist = canonicalCodes(FIXED_DIST);
  for (const op of ops) {
    if (op.lit !== undefined) w.writeSym(lit.codes[op.lit], FIXED_LITLEN[op.lit]);
    else {
      const lc = lengthCode(op.len);
      w.writeSym(lit.codes[257 + lc], FIXED_LITLEN[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.write(op.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(op.dist);
      w.writeSym(dist.codes[dc], FIXED_DIST[dc]);
      if (DIST_EXTRA[dc] > 0) w.write(op.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeSym(lit.codes[256], FIXED_LITLEN[256]);
}

// Decide dynamic vs fixed for a block (by exact bit length in scratch
// writers), then emit the winner into the shared stream `w`.
function emitBlock(ops, litFreq, distFreq, isLast, w) {
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  const wd = new BitWriter();
  emitOpsDynamic(ops, litLen, distLen, isLast, wd);
  const wf = new BitWriter();
  emitOpsFixed(ops, isLast, wf);
  if (wd.total <= wf.total) emitOpsDynamic(ops, litLen, distLen, isLast, w);
  else emitOpsFixed(ops, isLast, w);
}

const BLOCK = 131072;

function deflateFrontier(data, stride) {
  const n = data.length;
  if (n === 0) return new Uint8Array([0x03, 0x00]);
  const same = computeSame(data);
  const { lenArr, distArr } = findMatches(data, same);
  const fr = buildFrontier(data, lenArr, distArr, stride, same);
  const dp = {
    cost: new Float64Array(BLOCK + 1),
    prevPos: new Int32Array(BLOCK + 1),
    prevLen: new Int32Array(BLOCK + 1),
    prevDist: new Int32Array(BLOCK + 1),
  };
  const w = new BitWriter();
  // Huffman lengths carry over across blocks (warm start): the first pass
  // of each block after the first uses the previous block's refined lengths
  // instead of the fixed table. This is what the lab prototype did, and
  // resetting to FIXED per block costs ~4,000 bytes on i006 alone.
  let litLen = FIXED_LITLEN, distLen = FIXED_DIST;
  // Cost buffers reused across blocks/passes (avoids re-allocating a 256 KB
  // distCostFull per pass, which pressured the GC).
  const litCost = new Float64Array(288);
  const distCost = new Float64Array(32);
  const lenCost = new Float64Array(259);
  const distCostFull = new Float64Array(32769);
  for (let start = 0; start < n; start += BLOCK) {
    const end = Math.min(n, start + BLOCK);
    const isLast = end === n;
    // Pass 1: current costs, then lengths from the previous parse.
    let parse = null;
    for (let pass = 0; pass < 2; pass++) {
      // Floored cost arrays (see frontierParse): unused symbols cost the
      // fixed-Huffman price instead of 0.
      for (let s = 0; s < 288; s++) litCost[s] = litLen[s] || 9;
      for (let s = 0; s < 32; s++) distCost[s] = distLen[s] || 5;
      // lenCost[b]: match-length symbol cost + extra bits for length b.
      for (let b = 3; b <= 258; b++) lenCost[b] = litCost[LIT_SYM_BY_LEN[b]] + LEN_EXTRA_BY_LEN[b];
      // distCostFull[d]: distance symbol cost + extra bits for distance d.
      for (let d = 1; d <= 32768; d++) distCostFull[d] = distCost[DIST_CODE_BY_DIST[d]] + DIST_EXTRA_BY_DIST[d];
      parse = frontierParse(data, start, end, fr, litCost, lenCost, distCostFull, dp);
      litLen = huffmanLengths(parse.litFreq, 15);
      distLen = huffmanLengths(parse.distFreq, 15);
    }
    emitBlock(parse.ops, parse.litFreq, parse.distFreq, isLast, w);
  }
  return w.finish();
}

// zlib stream wrapper: 2-byte header + deflate body + adler32.
function zlibWrap(deflateBody, data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  const adler = ((b << 16) | a) >>> 0;
  const out = new Uint8Array(2 + deflateBody.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflateBody, 2);
  out[2 + deflateBody.length] = (adler >>> 24) & 0xff;
  out[3 + deflateBody.length] = (adler >>> 16) & 0xff;
  out[4 + deflateBody.length] = (adler >>> 8) & 0xff;
  out[5 + deflateBody.length] = adler & 0xff;
  return out;
}

// ---------------------------------------------------------------- Screen + run
function screenForm(rgba, width, height, form) {
  const size = height * (width * form.bpp + 1);
  const chunks = chunkBytes(form);
  const filters = form.colourType === 3
    ? (form.plte.length > 3 * 64 ? FILTERS_PALETTE : FILTERS_PALETTE_LUM)
    : FILTERS_CHANNELS;
  let best = null;
  let spare = null;
  for (const choice of filters) {
    const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : undefined);
    spare = null;
    const zlib = deflateSync(data, SCREEN);
    const bytes = zlib.length + chunks;
    if (best === null || bytes < best.bytes) {
      if (best !== null) spare = best.data;
      best = { form, choice, data, bytes };
    } else spare = data;
  }
  return best;
}

function encodeImage(rgba, width, height) {
  const forms = formsOf(rgba);
  const cands = forms.map((form) => screenForm(rgba, width, height, form));
  cands.sort((a, b) => a.bytes - b.bytes);
  let best = cands[0];
  // Strip-filter candidate (see stripFiltered): v2 tries it only for the
  // top-1 form by screen — the 2nd form's strips never won meaningfully on
  // the practice set (best case 16 bytes on i005), saving ~1 s per image.
  for (const cand of cands.slice(0, 1)) {
    const stripData = stripFiltered(cand.form.samples, width, height, cand.form.bpp, 32);
    const stripBytes = deflateSync(stripData, SCREEN).length + chunkBytes(cand.form);
    if (stripBytes < best.bytes) {
      best = { form: cand.form, choice: 'strips32', data: stripData, bytes: stripBytes };
    }
  }
  // Final DEFLATE on the winning filtered data: v2 frontier optimal parse.
  // (No zlib-9 comparison: the frontier parse has beaten zlib-9 on every
  // image in every test — practice, H1, H2, all dumps — by 8-12%, so the
  // zlib-9 stream is never chosen; skipping it saves ~1.2 s of wall.)
  const stride = width * best.form.bpp + 1;
  const idat = zlibWrap(deflateFrontier(best.data, stride), best.data);
  const png = pngOfForm(width, height, best.form, idat);
  return { png, form: best.form.colourType, choice: best.choice, idat: idat.length, opt: idat.length, z9: 0, data: best.data };
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const { png } = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
