/// Writing ZIP archives, which is what Word, Excel and PowerPoint files are.
/// The engine works without waiting, so it cannot use the compression that
/// browsers offer (which answers later); this is DEFLATE with the fixed
/// codes of the format, which costs a little size and no tables.

const CRC = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Bits written least significant first, as DEFLATE has them. */
class Bits {
  private out: Uint8Array;
  private at = 0;
  private hold = 0;
  private held = 0;
  constructor(room: number) {
    this.out = new Uint8Array(Math.max(64, room));
  }
  private byte(value: number) {
    if (this.at === this.out.length) {
      const larger = new Uint8Array(this.out.length * 2);
      larger.set(this.out);
      this.out = larger;
    }
    this.out[this.at++] = value;
  }
  write(value: number, count: number) {
    this.hold |= value << this.held;
    this.held += count;
    while (this.held >= 8) {
      this.byte(this.hold & 0xff);
      this.hold >>>= 8;
      this.held -= 8;
    }
  }
  /** A Huffman code, which goes most significant bit first. */
  code(value: number, count: number) {
    let reversed = 0;
    for (let i = 0; i < count; i++) reversed |= ((value >>> i) & 1) << (count - 1 - i);
    this.write(reversed, count);
  }
  end(): Uint8Array {
    if (this.held) this.byte(this.hold & 0xff);
    return this.out.subarray(0, this.at);
  }
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/** Which of the 29 length codes each length from 3 to 258 has. */
const LENGTH_CODE = (() => {
  const codes = new Uint8Array(259);
  for (let code = 0; code < 29; code++) {
    const last = code === 28 ? 258 : LENGTH_BASE[code] + (1 << LENGTH_EXTRA[code]) - 1;
    for (let length = LENGTH_BASE[code]; length <= last; length++) codes[length] = code;
  }
  return codes;
})();

function distanceCode(distance: number): number {
  let low = 0;
  let high = 29;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (DIST_BASE[mid] <= distance) low = mid;
    else high = mid - 1;
  }
  return low;
}

const WINDOW = 32768;
const HASH_BITS = 15;
/** How many earlier places with the same start are tried for the longest repeat. */
const CHAIN = 48;

/** Raw DEFLATE (no header), in one block with the fixed codes. */
export function deflateRaw(data: Uint8Array): Uint8Array {
  const bits = new Bits(data.length / 2 + 64);
  bits.write(1, 1); // the last block
  bits.write(1, 2); // fixed codes
  const literal = (value: number) => {
    if (value < 144) bits.code(0x30 + value, 8);
    else if (value < 256) bits.code(0x190 + value - 144, 9);
    else if (value < 280) bits.code(value - 256, 7);
    else bits.code(0xc0 + value - 280, 8);
  };
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const previous = new Int32Array(WINDOW);
  const hash = (i: number) => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & ((1 << HASH_BITS) - 1);
  const insert = (i: number) => {
    const h = hash(i);
    previous[i & (WINDOW - 1)] = head[h];
    head[h] = i;
  };
  const n = data.length;
  let i = 0;
  while (i < n) {
    let best = 0;
    let bestAt = 0;
    if (i + 2 < n) {
      const most = Math.min(258, n - i);
      let candidate = head[hash(i)];
      for (let tries = CHAIN; candidate >= 0 && i - candidate <= WINDOW - 1 && tries; tries--) {
        if (data[candidate + best] === data[i + best]) {
          let length = 0;
          while (length < most && data[candidate + length] === data[i + length]) length++;
          if (length > best) {
            best = length;
            bestAt = candidate;
            if (length === most) break;
          }
        }
        const before = previous[candidate & (WINDOW - 1)];
        // An entry overwritten since points forward, not back: the chain ends there.
        if (before >= candidate) break;
        candidate = before;
      }
    }
    if (best >= 3) {
      const code = LENGTH_CODE[best];
      literal(257 + code);
      if (LENGTH_EXTRA[code]) bits.write(best - LENGTH_BASE[code], LENGTH_EXTRA[code]);
      const distance = i - bestAt;
      const d = distanceCode(distance);
      bits.code(d, 5);
      if (DIST_EXTRA[d]) bits.write(distance - DIST_BASE[d], DIST_EXTRA[d]);
      for (let k = 0; k < best; k++, i++) if (i + 2 < n) insert(i);
    } else {
      literal(data[i]);
      if (i + 2 < n) insert(i);
      i++;
    }
  }
  literal(256);
  return bits.end();
}

export interface ZipEntry {
  /** With "/" between folders. */
  name: string;
  data: Uint8Array | string;
  /** Put in as it is: for what is compressed already, as pictures are. */
  stored?: boolean;
}

const utf8 = new TextEncoder();

/** A ZIP archive of the entries, in the order given. */
export function zip(entries: ZipEntry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  // A fixed moment, so that the same content always gives the same file: 1 January 1980, the earliest ZIP can say.
  const [time, date] = [0, 0x21];
  for (const entry of entries) {
    const name = utf8.encode(entry.name);
    const data = typeof entry.data === "string" ? utf8.encode(entry.data) : entry.data;
    const packed = entry.stored ? data : deflateRaw(data);
    // Stored after all when packing does not help.
    const body = packed.length < data.length ? packed : data;
    const method = body === data ? 0 : 8;
    const crc = crc32(data);
    const local = new Uint8Array(30 + name.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true); // names are UTF-8
    view.setUint16(8, method, true);
    view.setUint16(10, time, true);
    view.setUint16(12, date, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, body.length, true);
    view.setUint32(22, data.length, true);
    view.setUint16(26, name.length, true);
    local.set(name, 30);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    central.set(local.subarray(6, 30), 8);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    parts.push(local, body);
    directory.push(central);
    offset += local.length + body.length;
  }
  const size = directory.reduce((sum, d) => sum + d.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, size, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + 22);
  let at = 0;
  for (const part of [...parts, ...directory, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
