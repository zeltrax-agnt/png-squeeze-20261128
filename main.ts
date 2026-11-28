// png-squeeze: a lossless PNG recompressor for 1280x720 RGBA screenshots.
// Written from scratch for the make.fun png-squeeze-01 bounty.
// Strategy: decode to RGBA, reduce colour type (palette / grey / RGB / RGBA,
// with a tRNS key when a single fully-transparent value exists), choose each
// scanline's filter by real deflate size (brute force with a 32 KiB
// dictionary context), then keep the smallest zlib level-9 stream over a few
// fixed strategies.
// Node built-ins only; deterministic (fixed work, no clock, no environment).
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG writing ----------
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function ihdr(colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, W);
  v.setUint32(4, H);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function writePng(colourType, plte, trns, idat) {
  const parts = [SIG, chunk('IHDR', ihdr(colourType))];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  // One IDAT chunk per 64 KiB of stream, still a single zlib stream.
  for (let i = 0; i < idat.length; i += 65536) parts.push(chunk('IDAT', idat.subarray(i, i + 65536)));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---------- PNG decoding ----------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    at += 12 + len;
  }
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  let total = 0;
  for (const d of idat) total += d.length;
  const z = new Uint8Array(total);
  let o = 0;
  for (const d of idat) { z.set(d, o); o += d.length; }
  const raw = inflateSync(z);
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    // Unfilter into a samples buffer first.
    const s = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? s[i - ch] : 0;
      const b = prev[i];
      const c = i >= ch ? prev[i - ch] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      s[i] = (row[i] + pred) & 0xff;
    }
    prev.set(s);
    // Expand samples to RGBA.
    for (let x = 0; x < width; x++) {
      const si = x * ch;
      const di = (y * width + x) * 4;
      if (colourType === 6) {
        rgba[di] = s[si]; rgba[di + 1] = s[si + 1]; rgba[di + 2] = s[si + 2]; rgba[di + 3] = s[si + 3];
      } else if (colourType === 2) {
        rgba[di] = s[si]; rgba[di + 1] = s[si + 1]; rgba[di + 2] = s[si + 2]; rgba[di + 3] = 255;
      } else if (colourType === 0) {
        rgba[di] = s[si]; rgba[di + 1] = s[si]; rgba[di + 2] = s[si]; rgba[di + 3] = 255;
      } else if (colourType === 4) {
        rgba[di] = s[si]; rgba[di + 1] = s[si]; rgba[di + 2] = s[si]; rgba[di + 3] = s[si + 1];
      } else if (colourType === 3) {
        const idx = s[si];
        rgba[di] = palette[idx * 3];
        rgba[di + 1] = palette[idx * 3 + 1];
        rgba[di + 2] = palette[idx * 3 + 2];
        rgba[di + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return { rgba, width, height };
}

// ---------- PNG filtering ----------
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    let pred = 0;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else {
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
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

// Filter every row with all 5 filters and pick, per row, by real deflate size:
// each trial row is compressed at level 4 with the previous 32 KiB of chosen
// output as its dictionary (the scale compressor's brute-force choice, which
// beats any per-row heuristic on these screenshots). The minsum choice and
// the all-unfiltered variant are assembled in the same pass as extra
// candidates, at no extra filtering cost.
function filterVariants(samples, bpp) {
  const stride = W * bpp;
  const rowLen = stride + 1;
  const bruteRaw = new Uint8Array(H * rowLen);
  const minsumRaw = new Uint8Array(H * rowLen);
  const noneRaw = new Uint8Array(H * rowLen);
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(rowLen);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let t = 0; t < 5; t++) filterRowInto(t, cur, prev, bpp, trial[t].subarray(1));
    const at = y * rowLen;
    const before = bruteRaw.subarray(Math.max(0, at - 32768), at);
    let bestT = 0;
    let bestLen = Infinity;
    let msT = 0;
    let msBest = Infinity;
    for (let t = 0; t < 5; t++) {
      const s = signedSum(trial[t].subarray(1));
      if (s < msBest) { msBest = s; msT = t; }
      const zlen = deflateSync(trial[t], before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before }).length;
      if (zlen < bestLen) { bestLen = zlen; bestT = t; }
    }
    bruteRaw.set(trial[bestT], at);
    minsumRaw.set(trial[msT], at);
    noneRaw.set(trial[0], at);
  }
  return { bruteRaw, minsumRaw, noneRaw };
}

// ---------- Colour analysis ----------
function analyse(rgba) {
  const n = W * H;
  const counts = new Map();
  let opaque = true;
  let grey = true;
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  const colours = many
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

// The one fully-transparent value a tRNS key can stand for, or null.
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
  const n = W * H;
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

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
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
  const n = W * H;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// ---------- Deflate candidates ----------
function bestDeflate(raw) {
  let best = null;
  const tries = [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ];
  for (const opt of tries) {
    const z = deflateSync(raw, opt);
    if (best === null || z.length < best.length) best = z;
  }
  return best;
}

// ---------- Custom optimal-parse DEFLATE (zopfli-lite, written from scratch) ----------
// Length / distance base tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSymOf(len) {
  let lo = 0;
  let hi = LEN_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1;
  }
  return 257 + lo;
}
function distSymOf(dist) {
  let lo = 0;
  let hi = DIST_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1;
  }
  return lo;
}
// Lengths at which the length code changes (plus the match's own length).
const LEN_STEPS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

// Huffman code lengths from frequencies, limited to maxLen bits. Heap tree,
// then clamp/fix so the Kraft sum is exactly 1 (a complete prefix code).
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  // Binary heap of [freq, tiebreak, nodeIndex]; tree nodes hold [left, right, freq, depth...].
  const nodes = used.map((s) => ({ freq: freq[s], sym: s, left: -1, right: -1 }));
  const heap = nodes.map((_, i) => i);
  const cmp = (a, b) => nodes[a].freq - nodes[b].freq || a - b;
  const heapify = (i) => {
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < heap.length && cmp(heap[l], heap[m]) < 0) m = l;
      if (r < heap.length && cmp(heap[r], heap[m]) < 0) m = r;
      if (m === i) break;
      const t = heap[i]; heap[i] = heap[m]; heap[m] = t;
      i = m;
    }
  };
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) heapify(i);
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) { heap[0] = last; heapify(0); }
    return top;
  };
  const push = (v) => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (cmp(heap[i], heap[p]) >= 0) break;
      const t = heap[i]; heap[i] = heap[p]; heap[p] = t;
      i = p;
    }
  };
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    nodes.push({ freq: nodes[a].freq + nodes[b].freq, sym: -1, left: a, right: b });
    push(nodes.length - 1);
  }
  const root = heap[0];
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [ni, d] = stack.pop();
    const nd = nodes[ni];
    if (nd.sym >= 0) lengths[nd.sym] = d;
    else {
      stack.push([nd.left, d + 1]);
      stack.push([nd.right, d + 1]);
    }
  }
  // Fix lengths: clamp to maxLen, then adjust the Kraft sum to exactly 2^maxLen.
  const unit = 1 << maxLen;
  let sum = 0;
  for (const s of used) {
    if (lengths[s] > maxLen) lengths[s] = maxLen;
    sum += 1 << (maxLen - lengths[s]);
  }
  // Order used symbols by frequency ascending (cheapest to lengthen first).
  const byFreq = [...used].sort((a, b) => freq[a] - freq[b] || a - b);
  while (sum > unit) {
    // Lengthen the rarest symbol that is still below maxLen.
    let done = false;
    for (const s of byFreq) {
      if (lengths[s] < maxLen) {
        sum -= 1 << (maxLen - lengths[s] - 1);
        lengths[s]++;
        done = true;
        break;
      }
    }
    if (!done) break;
  }
  while (sum < unit) {
    // Shorten the deepest symbol whose gain fits the remaining gap (a
    // depth-maxLen symbol always fits with gain 1, and one exists whenever
    // clamping happened, so this terminates with a complete code).
    const gap = unit - sum;
    let bestSym = -1;
    let bestDepth = -1;
    for (const s of used) {
      if (lengths[s] > 1) {
        const gain = 1 << (maxLen - lengths[s]);
        if (gain <= gap && lengths[s] > bestDepth) { bestDepth = lengths[s]; bestSym = s; }
      }
    }
    if (bestSym < 0) break;
    sum += 1 << (maxLen - lengths[bestSym]);
    lengths[bestSym]--;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Int32Array(n);
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l !== 0) codes[i] = nextCode[l]++;
  }
  return codes;
}

// Bit writer, LSB-first as DEFLATE requires.
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.at = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  write(value, count) {
    if (this.at + 8 >= this.buf.length) {
      const bigger = new Uint8Array(this.buf.length * 2);
      bigger.set(this.buf.subarray(0, this.at));
      this.buf = bigger;
    }
    this.bitBuf |= (value << this.bitCnt) >>> 0;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.buf[this.at++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeCode(code, len) {
    // Huffman codes are emitted most-significant bit first; the bit stream
    // itself is LSB-first, so the code must be bit-reversed into the writer.
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | ((code >> i) & 1);
    this.write(v, len);
  }
  finish() {
    if (this.bitCnt > 0) {
      this.buf[this.at++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
    return this.buf.subarray(0, this.at);
  }
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Fixed Huffman lengths (RFC 1951) for the first cost-model pass.
const FIXED_LIT_LEN = new Int32Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Int32Array(32).fill(5);

// Find the best match at each position once (hash chains, newest first).
// Two matches are kept per position: the longest overall, and the longest at
// distance <= 512 (a slightly shorter match nearby is often cheaper than the
// longest match far away). The previous position's match carries over: a
// match of length L at distance d starting at i-1 guarantees a match of
// length L-1 at the same distance starting at i, so the chain walk only
// looks for something longer. When a long match is already known the chain
// is shortened (zlib's good_length).
// Returns { mLen, mDist, mLen2, mDist2 } with lengths 0 when there is no match.
function findMatches(raw) {
  const n = raw.length;
  const mLen = new Int16Array(n);
  const mDist = new Int32Array(n);
  const mLen2 = new Int16Array(n);
  const mDist2 = new Int32Array(n);
  const HASH_BITS = 15;
  const HASH_SIZE = 1 << HASH_BITS;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const MAX_CHAIN = 512;
  const NEAR_DIST = 512;
  let prevLen = 0;
  let prevDist = 0;
  let prevNearLen = 0;
  let prevNearDist = 0;
  for (let i = 0; i < n; i++) {
    if (i + 3 <= n) {
      const h = (((raw[i] << 8) ^ (raw[i + 1] << 4) ^ raw[i + 2]) * 2654435761) >>> (32 - HASH_BITS);
      const hh = h & (HASH_SIZE - 1);
      let best = 0;
      let bestDist = 0;
      let near = 0;
      let nearDist = 0;
      if (prevLen >= 4) {
        // The previous match, shifted by one, still matches.
        best = Math.min(prevLen - 1, n - i);
        bestDist = prevDist;
        if (prevDist <= NEAR_DIST && prevNearLen >= 4) {
          near = Math.min(prevNearLen - 1, n - i);
          nearDist = prevNearDist;
        }
      }
      if (best < 258 || near < 258) {
        let cur = head[hh];
        const chainLimit = best >= 32 ? 8 : MAX_CHAIN;
        let chain = 0;
        while (cur >= 0 && chain < chainLimit) {
          const dist = i - cur;
          if (dist > 32768) break;
          if (best < 258 && (best === 0 || raw[cur + best] === raw[i + best])) {
            let len = 0;
            const maxLen = Math.min(258, n - i);
            while (len < maxLen && raw[cur + len] === raw[i + len]) len++;
            if (len >= 3 && len > best) {
              best = len;
              bestDist = dist;
              if (len === 258 && near >= 258) break;
            }
          }
          if (dist <= NEAR_DIST && near < 258 && (near === 0 || raw[cur + near] === raw[i + near])) {
            let len = 0;
            const maxLen = Math.min(258, n - i);
            while (len < maxLen && raw[cur + len] === raw[i + len]) len++;
            if (len >= 3 && len > near) { near = len; nearDist = dist; }
          }
          cur = prev[cur];
          chain++;
        }
      }
      if (best >= 3) { mLen[i] = best; mDist[i] = bestDist; }
      if (near >= 3 && (near !== best || nearDist !== bestDist)) { mLen2[i] = near; mDist2[i] = nearDist; }
      prev[i] = head[hh];
      head[hh] = i;
      prevLen = best;
      prevDist = bestDist;
      prevNearLen = near;
      prevNearDist = nearDist;
    } else {
      prevLen = 0;
      prevDist = 0;
      prevNearLen = 0;
      prevNearDist = 0;
    }
  }
  return { mLen, mDist, mLen2, mDist2 };
}

// Shortest-path parse of raw under the given bit-cost tables.
// litCost: Float64Array(288), lenCost: Float64Array(29) indexed by length-code
// slot (0..28), distCost: Float64Array(30). The dp table is filled forward
// and each relaxation records its predecessor, so the symbol sequence is
// recovered by walking back from the end (a forward walk cannot recover it:
// dp[next] being reachable by a literal does not put that literal on the
// optimal path to the end).
function optimalParse(raw, matches, litCost, lenCost, distCost) {
  const { mLen, mDist, mLen2, mDist2 } = matches;
  const n = raw.length;
  const dp = new Float64Array(n + 1).fill(Infinity);
  const prevPos = new Int32Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  // Cost of a match of exactly length L (length-symbol bits only).
  const stepCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) stepCost[L] = lenCost[lenSymOf(L) - 257];
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === Infinity) continue;
    const litC = base + litCost[raw[i]];
    if (litC < dp[i + 1]) { dp[i + 1] = litC; prevPos[i + 1] = i; prevDist[i + 1] = 0; }
    // Both matches kept for this position (longest, and longest nearby).
    for (let o = 0; o < 2; o++) {
      const best = o === 0 ? mLen[i] : mLen2[i];
      const dist = o === 0 ? mDist[i] : mDist2[i];
      if (best < 3) continue;
      if (o === 1 && best === mLen[i] && dist === mDist[i]) continue;
      const dSym = distSymOf(dist);
      const dc = distCost[dSym] + DIST_EXTRA[dSym];
      let prevStep = 0;
      for (const step of LEN_STEPS) {
        if (step > best) break;
        if (step < 3) continue;
        if (step === prevStep) continue;
        prevStep = step;
        const c = base + stepCost[step] + dc;
        if (c < dp[i + step]) { dp[i + step] = c; prevPos[i + step] = i; prevDist[i + step] = dist; }
      }
      if (best !== prevStep) {
        const c = base + stepCost[best] + dc;
        if (c < dp[i + best]) { dp[i + best] = c; prevPos[i + best] = i; prevDist[i + best] = dist; }
      }
    }
  }
  // Walk back from the end following predecessors.
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  litFreq[256] = 1; // end of block
  const rev = [];
  let pos = n;
  while (pos > 0) {
    const from = prevPos[pos];
    const len = pos - from;
    if (len === 1) {
      litFreq[raw[from]]++;
      rev.push({ lit: raw[from], dist: 0 });
    } else {
      const dist = prevDist[pos];
      const sym = lenSymOf(len);
      litFreq[sym]++;
      distFreq[distSymOf(dist)]++;
      rev.push({ lit: sym, dist, len });
    }
    pos = from;
  }
  rev.reverse();
  return { litFreq, distFreq, symbols: rev };
}

// Write one dynamic-Huffman deflate block for a symbol sequence into the
// shared bit writer. Tables come from that sequence's own frequencies, so
// every emitted symbol has a code. `isLast` marks the final block.
function encodeBlock(w, symbols, litLen, distLen, isLast) {
  // Build the code-length code for the lit+dist length arrays.
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const lens = new Int32Array(hlit + hdist);
  for (let i = 0; i < hlit; i++) lens[i] = litLen[i];
  for (let i = 0; i < hdist; i++) lens[hlit + i] = distLen[i];
  // RLE the lengths.
  const rle = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const k = Math.min(138, left); rle.push({ s: 18, e: k - 11 }); left -= k; }
      if (left >= 3) { rle.push({ s: 17, e: left - 3 }); left = 0; }
      while (left > 0) { rle.push({ s: 0, e: 0 }); left--; }
    } else {
      rle.push({ s: v, e: 0 });
      let left = run - 1;
      while (left >= 3) { const k = Math.min(6, left); rle.push({ s: 16, e: k - 3 }); left -= k; }
      while (left > 0) { rle.push({ s: v, e: 0 }); left--; }
    }
    i += run;
  }
  const clFreq = new Float64Array(19);
  for (const r of rle) clFreq[r.s]++;
  if (clFreq.filter((f) => f > 0).length === 1) {
    // A one-symbol code-length code is not a complete code: add a dummy.
    clFreq[clFreq[0] > 0 ? 1 : 0] = 1;
  }
  const clLen = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLen);
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.write(isLast ? 1 : 0, 1); // BFINAL
  w.write(2, 2); // BTYPE = dynamic
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (const r of rle) {
    w.writeCode(clCodes[r.s], clLen[r.s]);
    if (r.s === 16) w.write(r.e, 2);
    else if (r.s === 17) w.write(r.e, 3);
    else if (r.s === 18) w.write(r.e, 7);
  }
  for (const s of symbols) {
    if (s.dist === 0) {
      w.writeCode(litCodes[s.lit], litLen[s.lit]);
    } else {
      const sym = lenSymOf(s.len);
      w.writeCode(litCodes[sym], litLen[sym]);
      w.write(s.len - LEN_BASE[sym - 257], LEN_EXTRA[sym - 257]);
      const ds = distSymOf(s.dist);
      w.writeCode(distCodes[ds], distLen[ds]);
      w.write(s.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(litCodes[256], litLen[256]);
}

// Tables for one parse's symbol sequence, ready to encode: lengths capped
// at 15 bits, a 1-bit distance code when the parse used no match, and the
// end-of-block code always present.
function finishParse(pass) {
  const litLen = huffmanLengths(pass.litFreq, 15);
  let distLen = huffmanLengths(pass.distFreq, 15);
  let anyDist = false;
  for (let s = 0; s < 30; s++) if (pass.distFreq[s] > 0) anyDist = true;
  if (!anyDist) { distLen = new Int32Array(30); distLen[0] = 1; }
  if (litLen[256] === 0) litLen[256] = 1;
  return { symbols: pass.symbols, litLen, distLen };
}

// Parse one block under cost tables built from a fixed-Huffman model, then
// once more under tables built from the first parse, and return the second
// parse's symbols with tables built from its own frequencies.
function parseBlock(block, matches) {
  const litCost1 = new Float64Array(288);
  const lenCost1 = new Float64Array(29);
  const distCost1 = new Float64Array(30);
  for (let i = 0; i < 288; i++) litCost1[i] = FIXED_LIT_LEN[i];
  for (let s = 0; s < 29; s++) lenCost1[s] = FIXED_LIT_LEN[257 + s] + LEN_EXTRA[s];
  for (let s = 0; s < 30; s++) distCost1[s] = FIXED_DIST_LEN[s] + DIST_EXTRA[s];
  const pass1 = optimalParse(block, matches, litCost1, lenCost1, distCost1);
  const litLen1 = huffmanLengths(pass1.litFreq, 15);
  const distLen1 = huffmanLengths(pass1.distFreq, 15);
  // Cost tables for the second parse: a symbol the first parse never used
  // has no code, so price it out of reach instead of at zero.
  const litCost = new Float64Array(288);
  const lenCost = new Float64Array(29);
  const distCost = new Float64Array(30);
  for (let i = 0; i < 288; i++) litCost[i] = litLen1[i] > 0 ? litLen1[i] : 99;
  for (let s = 0; s < 29; s++) lenCost[s] = litLen1[257 + s] > 0 ? litLen1[257 + s] + LEN_EXTRA[s] : 99;
  for (let s = 0; s < 30; s++) distCost[s] = distLen1[s] > 0 ? distLen1[s] + DIST_EXTRA[s] : 99;
  const pass2 = optimalParse(block, matches, litCost, lenCost, distCost);
  // A third pass, priced from the second parse's own tables: each pass fits
  // the cost model to the parse it produced, so the parse usually improves.
  // It does not always improve in final encoded bytes (the parse is optimal
  // under its cost model, not under the tables it will actually be written
  // with), so both parses are encoded and the smaller one is kept.
  const litLen2 = huffmanLengths(pass2.litFreq, 15);
  const litCost3 = new Float64Array(288);
  const lenCost3 = new Float64Array(29);
  const distCost3 = new Float64Array(30);
  for (let i = 0; i < 288; i++) litCost3[i] = litLen2[i] > 0 ? litLen2[i] : 99;
  for (let s = 0; s < 29; s++) lenCost3[s] = litLen2[257 + s] > 0 ? litLen2[257 + s] + LEN_EXTRA[s] : 99;
  const distLen2 = huffmanLengths(pass2.distFreq, 15);
  for (let s = 0; s < 30; s++) distCost3[s] = distLen2[s] > 0 ? distLen2[s] + DIST_EXTRA[s] : 99;
  const pass3 = optimalParse(block, matches, litCost3, lenCost3, distCost3);
  const cand2 = finishParse(pass2);
  const cand3 = finishParse(pass3);
  // Encode both candidates and keep the smaller (isLast=true for both: the
  // one flag bit is identical either way, so the comparison is exact).
  const w2 = new BitWriter(block.length + 4096);
  encodeBlock(w2, cand2.symbols, cand2.litLen, cand2.distLen, true);
  const w3 = new BitWriter(block.length + 4096);
  encodeBlock(w3, cand3.symbols, cand3.litLen, cand3.distLen, true);
  return w3.at <= w2.at ? cand3 : cand2;
}

// Full custom deflate: the input is split into fixed blocks (256 KiB) so each
// block gets Huffman tables fitted to its own region, then each block is
// optimally parsed (shortest path under exact bit costs, two cost-model
// passes) and written as one dynamic-Huffman deflate block in a single zlib
// stream. Tables come from the encoded parse itself: a symbol the parse uses
// but the tables omit has no code at all.
const BLOCK_SIZE = 262144;
function deflateOptimal(raw) {
  const w = new BitWriter((raw.length >> 2) + 4096);
  const nBlocks = Math.max(1, Math.ceil(raw.length / BLOCK_SIZE));
  for (let b = 0; b < nBlocks; b++) {
    const block = raw.subarray(b * BLOCK_SIZE, Math.min(raw.length, (b + 1) * BLOCK_SIZE));
    const matches = findMatches(block);
    const { symbols, litLen, distLen } = parseBlock(block, matches);
    encodeBlock(w, symbols, litLen, distLen, b === nBlocks - 1);
  }
  const deflate = w.finish();
  const out = new Uint8Array(2 + deflate.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflate, 2);
  const ad = adler32(raw);
  out[2 + deflate.length] = (ad >>> 24) & 0xff;
  out[3 + deflate.length] = (ad >>> 16) & 0xff;
  out[4 + deflate.length] = (ad >>> 8) & 0xff;
  out[5 + deflate.length] = ad & 0xff;
  return out;
}

// Compress one image; returns the smallest PNG bytes found over the forms.
function compress(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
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
  // Channel form is always worth trying when the image is grey (1 byte/px
  // either way) or when no palette exists; with a palette it is skipped
  // except for grey, where the samples themselves can filter better.
  if (colours === null || grey) {
    forms.push({ colourType: ct, bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct], samples: samplesOf(rgba, ct), plte: null, trns });
  }
  let best = null;
  for (const form of forms) {
    const { bruteRaw, minsumRaw, noneRaw } = filterVariants(form.samples, form.bpp);
    const raws = [bruteRaw, minsumRaw, noneRaw];
    for (let r = 0; r < raws.length; r++) {
      const raw = raws[r];
      // The brute-force raw gets both zlib strategies; the other two get
      // one, since they rarely win and each full deflate costs time.
      const z = r === 0 ? bestDeflate(raw) : deflateSync(raw, { level: 9, memLevel: 9 });
      const overhead = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
      const total = z.length + overhead;
      if (best === null || total < best.total) best = { total, form, z, raw, overhead };
    }
  }
  // The optimal-parse deflate is the expensive candidate: it only beats
  // zlib level 9 on large, complex streams (practice: it won on i003/i004/
  // i006, whose zlib streams are >= 90 KiB, and lost on the other five), so
  // run it only when the zlib stream is at least 90 KiB. That keeps every
  // win the full run had while cutting a third of the wall time.
  const oz = best.z.length >= 90000 ? deflateOptimal(best.raw) : best.z;
  if (process.env.MAKEFUN_DEBUG) console.error(`  form ct=${best.form.colourType} zlib=${best.z.length} optimal=${oz.length}`);
  if (oz.length + best.overhead < best.total) best = { total: oz.length + best.overhead, form: best.form, z: oz };
  return writePng(best.form.colourType, best.form.plte, best.form.trns, best.z);
}

// ---------- Main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (width !== W || height !== H) throw new Error(`${id}: unexpected size ${width}x${height}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), compress(rgba));
}
