/// Writing black-and-white pictures as JBIG2, the densest of the ways a PDF can
/// hold them. MuPDF reads JBIG2 but does not write it.
///
/// Only the lossless "generic region" coding of ITU-T T.88 is here, on purpose.
/// The standard's other way, keeping one copy of each letter shape and drawing
/// it wherever a similar one stood, is smaller but can put one digit in the
/// place of another without anyone seeing. It must not be added as a default.

/** The arithmetic coder's states (T.88 table E.1): probability, next state after the likely and the unlikely symbol, and whether the likely one changes over. */
const STATES: readonly (readonly [number, number, number, number])[] = [
  [0x5601, 1, 1, 1], [0x3401, 2, 6, 0], [0x1801, 3, 9, 0], [0x0ac1, 4, 12, 0], [0x0521, 5, 29, 0], [0x0221, 38, 33, 0],
  [0x5601, 7, 6, 1], [0x5401, 8, 14, 0], [0x4801, 9, 14, 0], [0x3801, 10, 14, 0], [0x3001, 11, 17, 0], [0x2401, 12, 18, 0],
  [0x1c01, 13, 20, 0], [0x1601, 29, 21, 0], [0x5601, 15, 14, 1], [0x5401, 16, 14, 0], [0x5101, 17, 15, 0], [0x4801, 18, 16, 0],
  [0x3801, 19, 17, 0], [0x3401, 20, 18, 0], [0x3001, 21, 19, 0], [0x2801, 22, 19, 0], [0x2401, 23, 20, 0], [0x2201, 24, 21, 0],
  [0x1c01, 25, 22, 0], [0x1801, 26, 23, 0], [0x1601, 27, 24, 0], [0x1401, 28, 25, 0], [0x1201, 29, 26, 0], [0x1101, 30, 27, 0],
  [0x0ac1, 31, 28, 0], [0x09c1, 32, 29, 0], [0x08a1, 33, 30, 0], [0x0521, 34, 31, 0], [0x0441, 35, 32, 0], [0x02a1, 36, 33, 0],
  [0x0221, 37, 34, 0], [0x0141, 38, 35, 0], [0x0111, 39, 36, 0], [0x0085, 40, 37, 0], [0x0049, 41, 38, 0], [0x0025, 42, 39, 0],
  [0x0015, 43, 40, 0], [0x0009, 44, 41, 0], [0x0005, 45, 42, 0], [0x0001, 45, 43, 0], [0x5601, 46, 46, 0],
];
const QE = Uint16Array.from(STATES, (s) => s[0]);
const NEXT_LIKELY = Uint8Array.from(STATES, (s) => s[1]);
const NEXT_UNLIKELY = Uint8Array.from(STATES, (s) => s[2]);
const SWITCHES = Uint8Array.from(STATES, (s) => s[3]);

/** The arithmetic coder of T.88 annex E. */
class Coder {
  private a = 0x8000;
  private c = 0;
  private count = 12;
  /** Bytes written so far; the first is a place before the data, as the standard has it, and is not part of it. */
  private out = new Uint8Array(1 << 16);
  private at = 0;
  private readonly state = new Uint8Array(1 << 16);
  private readonly likely = new Uint8Array(1 << 16);

  encode(context: number, bit: number): void {
    const state = this.state[context];
    const qe = QE[state];
    this.a -= qe;
    if (bit === this.likely[context]) {
      if (this.a & 0x8000) {
        this.c += qe;
        return;
      }
      if (this.a < qe) this.a = qe;
      else this.c += qe;
      this.state[context] = NEXT_LIKELY[state];
    } else {
      if (this.a < qe) this.c += qe;
      else this.a = qe;
      if (SWITCHES[state]) this.likely[context] ^= 1;
      this.state[context] = NEXT_UNLIKELY[state];
    }
    do {
      this.a = (this.a << 1) & 0xffff;
      this.c *= 2; // Not a shift: the register has 28 bits and a carry.
      if (--this.count === 0) this.byteOut();
    } while (!(this.a & 0x8000));
  }

  private push(byte: number) {
    if (++this.at === this.out.length) {
      const more = new Uint8Array(this.out.length * 2);
      more.set(this.out);
      this.out = more;
    }
    this.out[this.at] = byte;
  }

  private byteOut() {
    if (this.out[this.at] !== 0xff && this.c >= 0x8000000) {
      this.out[this.at]++;
      this.c -= 0x8000000;
    }
    // After a byte of all ones only seven bits go out, so that a carry has room.
    if (this.out[this.at] === 0xff) {
      this.push(this.c >>> 20);
      this.c &= 0xfffff;
      this.count = 7;
    } else {
      this.push(this.c >>> 19);
      this.c &= 0x7ffff;
      this.count = 8;
    }
  }

  finish(): Uint8Array {
    const top = this.c + this.a;
    this.c = (this.c | 0xffff) >>> 0;
    if (this.c >= top) this.c -= 0x8000;
    this.c *= 2 ** this.count;
    this.byteOut();
    this.c *= 2 ** this.count;
    this.byteOut();
    if (this.out[this.at] !== 0xff) this.push(0xff);
    this.push(0xac);
    return this.out.slice(1, this.at + 1);
  }
}

/**
 * A black-and-white picture as the data of a PDF's JBIG2Decode stream.
 * `pixels` has one byte for each pixel, row after row: 1 for black, 0 for white.
 */
export function encodeJbig2(pixels: Uint8Array, width: number, height: number): Uint8Array {
  if (width < 1 || height < 1 || pixels.length < width * height) throw new Error("The size of the image is incorrect.");
  const coder = new Coder();
  // Rows with white around them, so that looking past an edge finds white.
  const pad = 4;
  let above2 = new Uint8Array(width + 2 * pad);
  let above = new Uint8Array(width + 2 * pad);
  let row = new Uint8Array(width + 2 * pad);
  let wasSame = 0;
  for (let y = 0; y < height; y++) {
    row.set(pixels.subarray(y * width, (y + 1) * width), pad);
    let same = 1;
    for (let x = pad; x < width + pad; x++) {
      if (row[x] !== above[x]) {
        same = 0;
        break;
      }
    }
    // A row like the one above it is said in one symbol (typical prediction).
    coder.encode(0x9b25, same ^ wasSame);
    wasSame = same;
    if (!same) {
      // The sixteen neighbours of template 0: four before, seven above, five above those.
      let before = 0;
      let first = (above[pad] << 2) | (above[pad + 1] << 1) | above[pad + 2];
      let second = (above2[pad] << 1) | above2[pad + 1];
      for (let x = pad; x < width + pad; x++) {
        first = ((first << 1) | above[x + 3]) & 0x7f;
        second = ((second << 1) | above2[x + 2]) & 0x1f;
        const bit = row[x];
        coder.encode((second << 11) | (first << 4) | before, bit);
        before = ((before << 1) | bit) & 0xf;
      }
    }
    [above2, above, row] = [above, row, above2];
  }
  const data = coder.finish();

  const PAGE = 11 + 19;
  const REGION = 11 + 26;
  const out = new Uint8Array(PAGE + REGION + data.length);
  const view = new DataView(out.buffer);
  const segment = (at: number, number: number, type: number, length: number) => {
    view.setUint32(at, number);
    out[at + 4] = type;
    out[at + 6] = 1; // The page it belongs to.
    view.setUint32(at + 7, length);
    return at + 11;
  };
  let at = segment(0, 0, 48, 19); // Page information.
  view.setUint32(at, width);
  view.setUint32(at + 4, height);
  at = segment(PAGE, 1, 38, 26 + data.length); // Immediate generic region.
  view.setUint32(at, width);
  view.setUint32(at + 4, height);
  out[at + 17] = 0x08; // Arithmetic coding, template 0, typical prediction.
  out.set([3, -1, -3, -1, 2, -2, -2, -2].map((n) => n & 0xff), at + 18);
  out.set(data, at + 26);
  return out;
}
