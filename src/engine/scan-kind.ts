/// Telling what a scanned page holds: only black on white, shades of gray, or
/// color. A page of text is stored many times smaller in black and white, but
/// a page wrongly taken for one loses what was drawn in gray. So every doubt
/// goes to gray, which costs some room and loses nothing that can be seen.

export interface Pixels {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  stride: number;
  /** Values for each pixel: 1 for gray, 3 for RGB. */
  values: 1 | 3;
}

export type ScanKind =
  /** Not a page of paper, or one with color on it: to be treated as any other picture. */
  | { kind: "other" }
  /** Paper with shades of gray on it. What is lighter than `white` is bare paper. */
  | { kind: "gray"; white: number }
  /** Black on white: what is darker than `threshold` is black. */
  | { kind: "black"; threshold: number };

/** Gray values of the pixels, one byte for each. */
export function grayOf({ data, width, height, stride, values }: Pixels): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let y = 0, to = 0; y < height; y++) {
    let at = y * stride;
    if (values === 1) for (let x = 0; x < width; x++) out[to++] = data[at++];
    else for (let x = 0; x < width; x++, at += 3) out[to++] = (data[at] * 77 + data[at + 1] * 150 + data[at + 2] * 29 + 128) >> 8;
  }
  return out;
}

/** The value that best divides the dark from the light (Otsu's method). */
function dividing(histogram: Float64Array): number {
  let [total, sum] = [0, 0];
  for (let v = 0; v < 256; v++) {
    total += histogram[v];
    sum += v * histogram[v];
  }
  let [dark, darkSum, best, first, last] = [0, 0, -1, 128, 128];
  for (let v = 0; v < 255; v++) {
    dark += histogram[v];
    darkSum += v * histogram[v];
    const light = total - dark;
    if (!dark || !light) continue;
    const between = dark * light * (darkSum / dark - (sum - darkSum) / light) ** 2;
    if (between > best) [best, first, last] = [between, v, v];
    else if (between === best) last = v;
  }
  return (first + last) / 2 + 1;
}

/** The least (or, with `greatest`, the greatest) value within `reach` cells of each cell. */
function around(cells: Uint8Array, across: number, down: number, reach: number, greatest: boolean): Uint8Array {
  // The greatest is the least of the values turned round; rows first, then columns.
  const turn = greatest ? 255 : 0;
  let from = cells;
  for (const [step, length, lines, next] of [
    [1, across, down, across],
    [across, down, across, 1],
  ]) {
    const out = new Uint8Array(from.length);
    for (let line = 0; line < lines; line++) {
      const start = line * next;
      for (let k = 0; k < length; k++) {
        const [first, last] = [Math.max(0, k - reach), Math.min(length - 1, k + reach)];
        let least = 255;
        for (let j = first, at = start + first * step; j <= last; j++, at += step) {
          const value = from[at] ^ turn;
          if (value < least) least = value;
        }
        out[start + k * step] = least ^ turn;
      }
    }
    from = out;
  }
  return from;
}

/** What the page holds. `dpi` is the pixels to the inch it is shown with, and `gray` its values from grayOf. */
export function scanKind(pixels: Pixels, gray: Uint8Array, dpi: number): ScanKind {
  const { data, width, height, stride, values } = pixels;
  // The edges are where scanners leave shadows, and binders leave holes.
  const edge = Math.round(dpi * 0.5);
  if (width < edge * 4 || height < edge * 4) return { kind: "other" };

  const histogram = new Float64Array(256);
  let counted = 0;
  for (let y = edge; y < height - edge; y += 2) {
    for (let x = edge; x < width - edge; x += 2) {
      histogram[gray[y * width + x]]++;
      counted++;
    }
  }
  // Paper is the commonest light value, and most of the page is bare.
  let paper = 255;
  for (let v = 254; v >= 128; v--) if (histogram[v] > histogram[paper]) paper = v;
  if (paper < 200) return { kind: "other" };
  let bare = 0;
  for (let v = paper - 16; v < 256; v++) bare += histogram[v];
  if (bare < counted * 0.5) return { kind: "other" };

  if (values === 3) {
    // Color counts even where there is little: a signature in blue, a red stamp.
    let colored = 0;
    for (let y = edge; y < height - edge; y++) {
      for (let x = edge, at = y * stride + edge * 3; x < width - edge; x++, at += 3) {
        const r = data[at];
        const g = data[at + 1];
        const b = data[at + 2];
        if (Math.max(r, g, b) - Math.min(r, g, b) > 48) colored++;
      }
    }
    if (colored > (dpi / 12) ** 2) return { kind: "other" };
  }

  // Cells of about a 75th of an inch, each the average of its pixels.
  const size = Math.max(1, Math.round(dpi / 75));
  const [across, down] = [Math.floor(width / size), Math.floor(height / size)];
  const cells = new Uint8Array(across * down);
  for (let y = 0; y < down; y++) {
    for (let x = 0; x < across; x++) {
      let sum = 0;
      for (let j = 0; j < size; j++) for (let i = 0, at = (y * size + j) * width + x * size; i < size; i++) sum += gray[at + i];
      cells[y * across + x] = sum / (size * size);
    }
  }
  const white = paper - 7;
  const threshold = Math.round(Math.min(paper * 0.75, Math.max(paper * 0.4, dividing(histogram))));
  const margin = Math.ceil(edge / size);
  const high = around(cells, across, down, 4, true);
  const near = around(cells, across, down, 1, false);
  let shaded = 0;
  let lost = 0;
  for (let y = margin; y < down - margin; y++) {
    for (let x = margin; x < across - margin; x++) {
      const at = y * across + x;
      // No bare paper near it, and not black itself: a shade, however dark.
      if (high[at] < white && cells[at] > 60) shaded++;
      // Something that can be seen, with nothing near it dark enough to stay: faint pencil, a pale line.
      if (cells[at] < paper - 28 && near[at] > threshold) {
        let stays = false;
        for (let j = -size; j < 2 * size && !stays; j++) for (let i = -size; i < 2 * size && !stays; i++) stays = gray[(y * size + j) * width + x * size + i] < threshold;
        if (!stays) lost++;
      }
    }
  }
  // An eighth of an inch square of shade, or as much of faint marks, is enough to keep the grays.
  const enough = (75 / 8) ** 2;
  return shaded > enough || lost > enough ? { kind: "gray", white } : { kind: "black", threshold };
}
