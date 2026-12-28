/// Unpacking zlib data (RFC 1950 and 1951) in one go, without waiting: the
/// sections of a PRC file are packed this way, and the reader must be usable
/// where the platform's own unpacking, which answers later, is not.

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DISTANCE_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** A prefix code, as the count of codes of each length and the symbols in the order of their codes. */
interface Code {
  counts: Uint16Array;
  symbols: Uint16Array;
}

function makeCode(lengths: ArrayLike<number>): Code {
  const counts = new Uint16Array(16);
  for (let i = 0; i < lengths.length; i++) counts[lengths[i]]++;
  counts[0] = 0;
  const offsets = new Uint16Array(16);
  for (let i = 1; i < 16; i++) offsets[i] = offsets[i - 1] + counts[i - 1];
  const symbols = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) symbols[offsets[lengths[i]]++] = i;
  return { counts, symbols };
}

let fixed: { literals: Code; distances: Code } | undefined;
function fixedCodes() {
  if (fixed) return fixed;
  const lengths = new Uint8Array(288);
  lengths.fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280, 288);
  return (fixed = { literals: makeCode(lengths), distances: makeCode(new Uint8Array(30).fill(5)) });
}

/**
 * The data a zlib stream holds, and where in `data` the stream ended.
 * Throws when the stream is damaged or cut short.
 */
export function inflateZlib(data: Uint8Array, start = 0): { bytes: Uint8Array; end: number } {
  if (start + 2 > data.length || (data[start] & 15) !== 8 || ((data[start] << 8) | data[start + 1]) % 31 !== 0) throw new Error("Not zlib data");
  if (data[start + 1] & 32) throw new Error("zlib data with a preset dictionary");
  let at = start + 2;
  let hold = 0;
  let held = 0;
  let out = new Uint8Array(Math.max(1024, (data.length - start) * 4));
  let size = 0;

  const need = (n: number) => {
    while (held < n) {
      if (at >= data.length) throw new Error("The packed data is cut short");
      hold |= data[at++] << held;
      held += 8;
    }
  };
  const bits = (n: number) => {
    if (!n) return 0;
    need(n);
    const value = hold & ((1 << n) - 1);
    hold >>>= n;
    held -= n;
    return value;
  };
  const symbol = (code: Code) => {
    let value = 0;
    let first = 0;
    let index = 0;
    for (let length = 1; length < 16; length++) {
      value |= bits(1);
      const count = code.counts[length];
      if (value - count < first) return code.symbols[index + (value - first)];
      index += count;
      first = (first + count) << 1;
      value <<= 1;
    }
    throw new Error("The packed data is damaged");
  };
  const room = (n: number) => {
    if (size + n <= out.length) return;
    const bigger = new Uint8Array(Math.max(out.length * 2, size + n));
    bigger.set(out.subarray(0, size));
    out = bigger;
  };

  for (let last = false; !last; ) {
    last = bits(1) === 1;
    const kind = bits(2);
    if (kind === 0) {
      hold = 0;
      held = 0;
      if (at + 4 > data.length) throw new Error("The packed data is cut short");
      const length = data[at] | (data[at + 1] << 8);
      at += 4;
      if (at + length > data.length) throw new Error("The packed data is cut short");
      room(length);
      out.set(data.subarray(at, at + length), size);
      size += length;
      at += length;
      continue;
    }
    if (kind === 3) throw new Error("The packed data is damaged");
    let literals: Code;
    let distances: Code;
    if (kind === 1) ({ literals, distances } = fixedCodes());
    else {
      const nLiterals = bits(5) + 257;
      const nDistances = bits(5) + 1;
      const nCodes = bits(4) + 4;
      const codeLengths = new Uint8Array(19);
      for (let i = 0; i < nCodes; i++) codeLengths[CODE_ORDER[i]] = bits(3);
      const lengthCode = makeCode(codeLengths);
      const lengths = new Uint8Array(nLiterals + nDistances);
      for (let i = 0; i < lengths.length; ) {
        const s = symbol(lengthCode);
        if (s < 16) lengths[i++] = s;
        else {
          const [value, repeat] = s === 16 ? [i ? lengths[i - 1] : 0, 3 + bits(2)] : s === 17 ? [0, 3 + bits(3)] : [0, 11 + bits(7)];
          if (i + repeat > lengths.length) throw new Error("The packed data is damaged");
          lengths.fill(value, i, i + repeat);
          i += repeat;
        }
      }
      literals = makeCode(lengths.subarray(0, nLiterals));
      distances = makeCode(lengths.subarray(nLiterals));
    }
    for (;;) {
      const s = symbol(literals);
      if (s < 256) {
        room(1);
        out[size++] = s;
      } else if (s === 256) break;
      else {
        if (s > 285) throw new Error("The packed data is damaged");
        const length = LENGTH_BASE[s - 257] + bits(LENGTH_EXTRA[s - 257]);
        const d = symbol(distances);
        if (d > 29) throw new Error("The packed data is damaged");
        const distance = DISTANCE_BASE[d] + bits(DISTANCE_EXTRA[d]);
        if (distance > size) throw new Error("The packed data is damaged");
        room(length);
        for (let i = 0; i < length; i++, size++) out[size] = out[size - distance];
      }
    }
  }
  // The stream ends with a four-byte check of its contents, after whatever bits were left of the last byte.
  return { bytes: out.slice(0, size), end: Math.min(data.length, at + 4) };
}
