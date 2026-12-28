/// Reading the bit streams a PRC file's sections are made of (ISO 14739-1,
/// "Basic types"): single bits, whole numbers in as many bytes as they need,
/// and doubles in PRC's own short form. Bits are taken from the top of each
/// byte down.
import { PRC_DOUBLE_EXPONENTS, PRC_DOUBLE_VALUES } from "./prc-doubles";

/** What the code of a double stands for: a whole value, or only its exponent. */
export interface DoubleCode {
  whole: boolean;
  length: number;
  bits: number;
  /** The value's upper and lower 32 bits (for an exponent, the lower are 0). */
  upper: number;
  lower: number;
}

let codes: DoubleCode[] | undefined;
/** The table of codes for doubles, unpacked. */
export function doubleCodes(): DoubleCode[] {
  if (codes) return codes;
  const numbers = (entry: string) => entry.split(",").map((n) => parseInt(n, 36));
  codes = [
    ...PRC_DOUBLE_VALUES.split(";").map((entry) => {
      const [length, bits, upper, lower] = numbers(entry);
      return { whole: true, length, bits, upper, lower };
    }),
    ...PRC_DOUBLE_EXPONENTS.split(";").map((entry) => {
      const [length, bits, top] = numbers(entry);
      // The code for the highest exponent is listed with a bit of the fraction set; only the exponent is meant.
      return { whole: false, length, bits, upper: ((top << 19) & 0x7ff00000) >>> 0, lower: 0 };
    }),
  ];
  return codes;
}

let byCode: Map<number, DoubleCode> | undefined;
/** The codes by their bits with a 1 set above them, so that codes of different lengths cannot be confused. */
function codeTable(): Map<number, DoubleCode> {
  return (byCode ??= new Map(doubleCodes().map((code) => [code.bits + 2 ** code.length, code])));
}

const scratch = new DataView(new ArrayBuffer(8));
const utf8 = new TextDecoder();

/** Thrown for a stream that ends early or holds what it should not. */
export class PrcDataError extends Error {}

export class BitReader {
  /** The next bit to read, counted from the start of the data. */
  at = 0;
  constructor(private readonly data: Uint8Array) {}

  get atEnd(): boolean {
    return this.at >= this.data.length * 8;
  }

  /** How many bits are still to be read. */
  get bitsLeft(): number {
    return this.data.length * 8 - this.at;
  }

  bit(): boolean {
    const byte = this.at >> 3;
    if (byte >= this.data.length) throw new PrcDataError("The data ends early");
    const value = (this.data[byte] >> (7 - (this.at & 7))) & 1;
    this.at++;
    return value === 1;
  }

  bits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) value = value * 2 + (this.bit() ? 1 : 0);
    return value;
  }

  byte(): number {
    const byte = this.at >> 3;
    const shift = this.at & 7;
    if (byte + (shift ? 1 : 0) >= this.data.length) throw new PrcDataError("The data ends early");
    this.at += 8;
    return shift ? ((this.data[byte] << shift) | (this.data[byte + 1] >> (8 - shift))) & 255 : this.data[byte];
  }

  skip(count: number): void {
    if (this.at + count > this.data.length * 8) throw new PrcDataError("The data ends early");
    this.at += count;
  }

  /** A whole number from 0 up: a 1 bit and a byte for each of its bytes, lowest first, then a 0 bit. */
  uint(): number {
    let value = 0;
    let scale = 1;
    for (let n = 0; this.bit(); n++) {
      if (n >= 4) throw new PrcDataError("A number is too long");
      value += this.byte() * scale;
      scale *= 256;
    }
    return value;
  }

  /** A whole number of either sign, written the same way; the top bit of its last byte gives the sign. */
  int(): number {
    let value = 0;
    let scale = 1;
    let last = 0;
    for (let n = 0; this.bit(); n++) {
      if (n >= 4) throw new PrcDataError("A number is too long");
      last = this.byte();
      value += last * scale;
      scale *= 256;
    }
    return last & 128 ? value - scale : value;
  }

  /** A count of things that follow, refused when the data left could not hold that many. */
  count(bitsEach = 1): number {
    const n = this.uint();
    if (n * bitsEach > this.data.length * 8 - this.at) throw new PrcDataError("A count is larger than the data");
    return n;
  }

  string(): string {
    if (!this.bit()) return "";
    const length = this.count(8);
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i++) bytes[i] = this.byte();
    return utf8.decode(bytes);
  }

  /**
   * A double. First a code that gives either a whole common value or the
   * exponent; then the sign; then, when there is a fraction, its bytes from
   * the top down, each either given or said to repeat one a few places back.
   */
  double(): number {
    const table = codeTable();
    let key = 1;
    let code: DoubleCode | undefined;
    for (let n = 0; n < 22 && !code; n++) {
      key = key * 2 + (this.bit() ? 1 : 0);
      code = table.get(key);
    }
    if (!code) throw new PrcDataError("A number is not in PRC's form");
    if (code.whole && code.upper === 0 && code.lower === 0) return 0;
    const negative = this.bit();
    const sign = negative ? 0x80000000 : 0;
    if (code.whole || !this.bit()) {
      scratch.setUint32(0, (code.upper | sign) >>> 0);
      scratch.setUint32(4, code.lower);
      return scratch.getFloat64(0);
    }
    // bytes[7] is the top byte of the double; 5 down to 0 are still to come.
    const bytes = new Uint8Array(8);
    bytes[7] = ((code.upper | sign) >>> 24) & 255;
    bytes[6] = ((code.upper >>> 16) & 0xf0) | this.bits(4);
    for (let i = 5; i >= 0; ) {
      if (this.bit()) {
        bytes[i--] = this.byte();
        continue;
      }
      const back = this.bits(3);
      if (back === 0) {
        // Every byte left is the same as the one before.
        while (i >= 0) bytes[i] = bytes[i-- + 1];
      } else if (back === 6) {
        // The same, but for the last, which follows.
        while (i >= 1) bytes[i] = bytes[i-- + 1];
        bytes[0] = this.byte();
        i = -1;
      } else {
        if (i + back > 5) throw new PrcDataError("A number is not in PRC's form");
        bytes[i] = bytes[i + back];
        i--;
      }
    }
    for (let i = 0; i < 8; i++) scratch.setUint8(i, bytes[7 - i]);
    return scratch.getFloat64(0);
  }
}
