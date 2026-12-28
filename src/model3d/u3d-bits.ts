/// Reading the values of a U3D block. Every block's data is one stream
/// written by the format's arithmetic coder (ECMA-363, clause 10): plain
/// values are bytes coded evenly, "compressed" values are coded against a
/// histogram of what has come before in the same context.
///
/// This follows the reading side of the standard's own example (Annex A),
/// with two things taken from Intel's reference reader (Apache 2.0), which
/// is what real files are written by: context 0x400 behaves as an adaptive
/// context, and a file may say that nothing in it is compressed.
import { ModelError } from "./scene";

/** Contexts from here up are even ones: `STATIC + r` spreads values 0 to r-1 evenly. */
export const STATIC = 0x400;
const MAX_RANGE = STATIC + 0x3fff;
const HALF = 0x8000;
const NOT_HALF = 0x7fff;
const QUARTER = 0x4000;
const NOT_THREE_QUARTER = 0x3fff;
/** The count at which a histogram's numbers are halved, so that it follows what is written lately. */
const ELEPHANT = 0x1fff;
const LARGEST_SYMBOL = 0xffff;
const SWAP = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15];
const READ_COUNT = [4, 3, 2, 2, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0];
const FAST_NOT_MASK = [0xffff, 0x7fff, 0x3fff, 0x1fff, 0x0fff];

const swap8 = (v: number) => (SWAP[v & 0xf] << 4) | SWAP[(v >> 4) & 0xf];

/**
 * How often each symbol has been seen in one adaptive context. Symbol 0 is
 * the "escape" that says a value new to the context follows in full. Kept
 * as a tree of partial sums so that finding a symbol from a running total
 * does not mean walking the whole list.
 */
export class Histogram {
  private counts = new Uint32Array(64);
  private tree = new Uint32Array(65);
  total = 1;

  constructor() {
    this.counts[0] = 1;
    this.rebuild();
  }

  private rebuild(): void {
    const n = this.counts.length;
    this.tree = new Uint32Array(n + 1);
    for (let i = 1; i <= n; i++) {
      this.tree[i] += this.counts[i - 1];
      const up = i + (i & -i);
      if (up <= n) this.tree[up] += this.tree[i];
    }
  }

  add(symbol: number): void {
    if (symbol >= LARGEST_SYMBOL) return;
    if (symbol >= this.counts.length) {
      let size = this.counts.length;
      while (size <= symbol) size *= 2;
      const grown = new Uint32Array(size);
      grown.set(this.counts);
      this.counts = grown;
      this.rebuild();
    }
    if (this.total >= ELEPHANT) {
      let total = 0;
      for (let i = 0; i < this.counts.length; i++) total += this.counts[i] >>= 1;
      this.counts[0]++;
      this.total = total + 1;
      this.rebuild();
    }
    this.counts[symbol]++;
    this.total++;
    for (let i = symbol + 1; i <= this.counts.length; i += i & -i) this.tree[i]++;
  }

  frequency(symbol: number): number {
    return symbol < this.counts.length ? this.counts[symbol] : 0;
  }

  /** How many times symbols less than this one have been seen. */
  below(symbol: number): number {
    if (symbol >= this.counts.length) return this.total;
    let sum = 0;
    for (let i = symbol; i > 0; i -= i & -i) sum += this.tree[i];
    return sum;
  }

  /** The largest symbol with no more than `count` occurrences below it. */
  symbolAt(count: number): number {
    let at = 0;
    let left = count;
    for (let step = 1 << Math.floor(Math.log2(this.counts.length)); step > 0; step >>= 1) {
      const next = at + step;
      if (next <= this.counts.length && this.tree[next] <= left) {
        at = next;
        left -= this.tree[next];
      }
    }
    return Math.min(at, this.counts.length - 1);
  }
}

export class BitReader {
  private readonly words: Uint32Array;
  private position = 0;
  private offset = 0;
  private high = 0xffff;
  private low = 0;
  private underflow = 0;
  private readonly contexts = new Map<number, Histogram>();
  private readonly byteLength: number;

  /** `plain` is for a file that says nothing in it is compressed: compressed values are then read as plain ones. */
  constructor(data: Uint8Array, private readonly plain = false) {
    this.byteLength = data.length;
    // Two words of nothing after the data: the coder looks ahead of where it reads.
    this.words = new Uint32Array((data.length >> 2) + 3);
    for (let i = 0; i < data.length; i++) this.words[i >> 2] |= data[i] << ((i & 3) * 8);
  }

  /** How many bytes have been read. Means something only while nothing compressed has been read, which is all it is used for. */
  get consumed(): number {
    return this.position * 4 + (this.offset >> 3);
  }

  /** What is left of the block as it is, for data kept whole (a picture's file). */
  rest(): Uint8Array {
    return this.bytes(Math.max(0, this.byteLength - this.consumed));
  }

  private check(): void {
    if (this.position * 4 > this.byteLength + 8) throw new ModelError("The model's data ends before it should");
  }

  private context(id: number): Histogram {
    let found = this.contexts.get(id);
    if (!found) this.contexts.set(id, (found = new Histogram()));
    return found;
  }

  private advance(bits: number): void {
    this.offset += bits;
    while (this.offset >= 32) {
      this.offset -= 32;
      this.position++;
    }
  }

  /** The next symbol in a context: 0 for the escape, otherwise the value plus one. */
  private symbol(context: number): number {
    this.check();
    const adaptive = context !== 0 && context <= STATIC;
    const histogram = adaptive ? this.context(context) : null;
    // The code word: the bit here, then (past any bits owed to underflow) the fifteen after it.
    const first = (this.words[this.position] >>> this.offset) & 1;
    let position = this.position;
    let offset = this.offset + 1 + this.underflow;
    while (offset >= 32) {
      offset -= 32;
      position++;
    }
    let next = this.words[position] >>> offset;
    if (offset > 17) next |= this.words[position + 1] << (32 - offset);
    next = (next << 1) & 0xffff;
    const rest = SWAP[(next >> 12) & 0xf] | (SWAP[(next >> 8) & 0xf] << 4) | (SWAP[(next >> 4) & 0xf] << 8) | (SWAP[next & 0xf] << 12);
    const code = (first << 15) | rest;

    const total = histogram ? histogram.total : context === 0 ? 256 : context - STATIC;
    const range = this.high + 1 - this.low;
    const at = Math.floor((total * (1 + code - this.low) - 1) / range);
    let value: number;
    let below: number;
    let frequency: number;
    if (histogram) {
      value = histogram.symbolAt(at);
      below = histogram.below(value);
      frequency = histogram.frequency(value);
      histogram.add(value);
    } else {
      value = at + 1;
      below = at;
      frequency = 1;
    }
    let high = this.low - 1 + Math.floor((range * (below + frequency)) / total);
    let low = this.low + Math.floor((range * below) / total);

    // The leading bits high and low now share have been settled: step past them.
    let count = READ_COUNT[((low >> 12) ^ (high >> 12)) & 0xf];
    low &= FAST_NOT_MASK[count];
    high &= FAST_NOT_MASK[count];
    high <<= count;
    low <<= count;
    high |= (1 << count) - 1;
    let maskedLow = HALF & low;
    let maskedHigh = HALF & high;
    while ((maskedLow | maskedHigh) === 0 || (maskedLow === HALF && maskedHigh === HALF)) {
      low = (NOT_HALF & low) << 1;
      high = ((NOT_HALF & high) << 1) | 1;
      maskedLow = HALF & low;
      maskedHigh = HALF & high;
      count++;
      if (count > 64) throw new ModelError("The model's data is damaged");
    }
    const savedLow = maskedLow;
    const savedHigh = maskedHigh;
    if (count > 0) {
      count += this.underflow;
      this.underflow = 0;
    }
    maskedLow = QUARTER & low;
    maskedHigh = QUARTER & high;
    let underflow = 0;
    while (maskedLow === QUARTER && maskedHigh === 0) {
      low &= NOT_THREE_QUARTER;
      high &= NOT_THREE_QUARTER;
      low += low;
      high += high;
      high |= 1;
      maskedLow = QUARTER & low;
      maskedHigh = QUARTER & high;
      underflow++;
    }
    this.underflow += underflow;
    this.low = low | savedLow;
    this.high = high | savedHigh;
    this.advance(count);
    return value;
  }

  u8(): number {
    // Until a compressed value has been read, the coder passes bytes through as they are.
    if (this.high === 0xffff && this.low === 0 && this.underflow === 0) {
      this.check();
      let value = this.words[this.position] >>> this.offset;
      if (this.offset > 24) value |= this.words[this.position + 1] << (32 - this.offset);
      this.advance(8);
      return value & 0xff;
    }
    return swap8(this.symbol(0) - 1);
  }

  u16(): number {
    const low = this.u8();
    return low | (this.u8() << 8);
  }

  u32(): number {
    const low = this.u16();
    return (low | (this.u16() << 16)) >>> 0;
  }

  i32(): number {
    return this.u32() | 0;
  }

  /** A 64-bit count, as a number: sizes beyond what a number holds exactly do not arise. */
  u64(): number {
    const low = this.u32();
    return low + this.u32() * 4294967296;
  }

  f32(): number {
    scratch.setUint32(0, this.u32(), true);
    return scratch.getFloat32(0, true);
  }

  f64(): number {
    scratch.setUint32(0, this.u32(), true);
    scratch.setUint32(4, this.u32(), true);
    return scratch.getFloat64(0, true);
  }

  string(): string {
    const length = this.u16();
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i++) bytes[i] = this.u8();
    return utf8.decode(bytes);
  }

  bytes(length: number): Uint8Array {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) out[i] = this.u8();
    return out;
  }

  private compressed(context: number, wide: () => number): number {
    if (this.plain || context === 0 || context >= MAX_RANGE) return wide();
    const symbol = this.symbol(context);
    if (symbol !== 0) return symbol - 1;
    // New to this context: the value follows in full, and is remembered.
    const value = wide();
    if (context <= STATIC) this.context(context).add(value + 1);
    return value;
  }

  cu32(context: number): number {
    return this.compressed(context, () => this.u32());
  }

  cu16(context: number): number {
    return this.compressed(context, () => this.u16());
  }

  cu8(context: number): number {
    return this.compressed(context, () => this.u8());
  }
}

const scratch = new DataView(new ArrayBuffer(8));
const utf8 = new TextDecoder("utf-8");
