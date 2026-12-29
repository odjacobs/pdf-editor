/// Finding the tilt of a scanned page from a small gray image of it. Lines of
/// text make sharp peaks in the sums of the dark pixels of each row when the
/// rows run along the lines, and blurred ones at any other angle: the angle
/// with the sharpest sums is the tilt. No engine state and no drawing.

/** A page drawn in grays: one byte for each pixel, rows from the top. */
export interface GrayImage {
  pixels: Uint8Array;
  width: number;
  height: number;
}

/** The tilt found on a page. */
export interface Tilt {
  /** Degrees clockwise as the reader sees the page: a line of text goes down toward the right. */
  degrees: number;
  /** How much sharper the row sums are at this angle than at the usual angle. */
  confidence: number;
}

/** A page to straighten, and its tilt in degrees clockwise. */
export interface PageTilt {
  page: number;
  degrees: number;
}

/** The largest tilt that is looked for, in degrees to each side. */
export const MOST_TILT = 10;
/** A page with less tilt than this is straight: nobody sees it, and the measure is no finer. */
export const STRAIGHT = 0.1;
/** The largest angle a page can be straightened by. More is a rotation. */
export const MOST_TURN = 45;

/** The resolution a page is drawn at to be measured, and the most pixels of such an image. */
export const TILT_PPI = 100;
export const MOST_TILT_PIXELS = 1_500_000;

/** Dark and light must differ by this much, of 255, for a page to have something on it. */
const MIN_CONTRAST = 48;
/** The fewest marks, and the smallest share of the pixels, that make an angle. */
const MIN_MARKS = 150;
const MIN_SHARE = 0.0002;
/** More dark than this is a photograph or a negative, not lines of text. */
const MOST_DARK = 0.5;
/** The most marks that are summed: more are thinned out. */
const MOST_MARKS = 120_000;
/** The best angle must be this much sharper than the middle one of all. */
const MIN_CONFIDENCE = 3;
const COARSE = 0.5;

const RADIANS = Math.PI / 180;

/** The gray that best parts dark from light (Otsu), and how far apart the two are; null for a page of one gray. */
function threshold(pixels: Uint8Array): { level: number; contrast: number } | null {
  const counts = new Float64Array(256);
  for (let i = 0; i < pixels.length; i++) counts[pixels[i]]++;
  let total = 0;
  for (let g = 0; g < 256; g++) total += g * counts[g];
  let [below, sumBelow, best, level, contrast] = [0, 0, 0, -1, 0];
  for (let g = 0; g < 255; g++) {
    below += counts[g];
    sumBelow += g * counts[g];
    const above = pixels.length - below;
    if (!below || !above) continue;
    const apart = (total - sumBelow) / above - sumBelow / below;
    const between = below * above * apart * apart;
    if (between > best) [best, level, contrast] = [between, g, apart];
  }
  return level < 0 ? null : { level, contrast };
}

/**
 * The lower edges of the dark marks: each dark pixel with a light one under
 * it. The feet of the characters of a line are on its baseline, so these tell
 * the angle best, and a large dark area counts by its edge only.
 */
function marks(image: GrayImage, level: number): { xs: Float32Array; ys: Float32Array; dark: number } {
  const { pixels, width, height } = image;
  const xs: number[] = [];
  const ys: number[] = [];
  let dark = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (pixels[row + x] > level) continue;
      dark++;
      if (y + 1 < height && pixels[row + width + x] > level) {
        xs.push(x);
        ys.push(y);
      }
    }
  }
  const step = Math.ceil(xs.length / MOST_MARKS) || 1;
  const count = Math.ceil(xs.length / step);
  const [fx, fy] = [new Float32Array(count), new Float32Array(count)];
  // A mark is somewhere in its pixel, not at its top. Each gets a place of its own in it: with all at the top, the
  // sums at no tilt are sharp only because whole rows are counted, and a page with a small tilt measures as straight.
  for (let i = 0; i < count; i++) [fx[i], fy[i]] = [xs[i * step], ys[i * step] + ((Math.imul(xs[i * step], 73856093) ^ Math.imul(ys[i * step], 19349663)) & 1023) / 1024];
  return { xs: fx, ys: fy, dark };
}

/**
 * The tilt of the page in an image, or null when the image shows no clear
 * angle: a blank page, one with few marks, or one whose marks are not in
 * lines. Tilts up to MOST_TILT degrees are found.
 */
export function measureTilt(image: GrayImage): Tilt | null {
  const { pixels, width, height } = image;
  if (width < 16 || height < 16 || pixels.length < width * height) return null;
  const parted = threshold(pixels);
  if (!parted || parted.contrast < MIN_CONTRAST) return null;
  const { xs, ys, dark } = marks(image, parted.level);
  if (dark > MOST_DARK * width * height) return null;
  if (xs.length < Math.max(MIN_MARKS, MIN_SHARE * width * height)) return null;

  // Rows are counted along lines that go down by tan(angle) for each pixel to the right.
  const reach = Math.ceil(width * Math.tan((MOST_TILT + 2 * COARSE) * RADIANS)) + 2;
  const sums = new Float64Array(height + 2 * reach);
  const scores = new Map<number, number>();
  const sharpness = (degrees: number): number => {
    const key = Math.round(degrees * 1000);
    const known = scores.get(key);
    if (known !== undefined) return known;
    const slope = Math.tan(degrees * RADIANS);
    sums.fill(0);
    for (let i = 0; i < xs.length; i++) {
      const row = ys[i] - xs[i] * slope + reach;
      const whole = Math.floor(row);
      const part = row - whole;
      sums[whole] += 1 - part;
      sums[whole + 1] += part;
    }
    let score = 0;
    for (let r = 1; r < sums.length; r++) {
      const change = sums[r] - sums[r - 1];
      score += change * change;
    }
    scores.set(key, score);
    return score;
  };

  const coarse: number[] = [];
  let best = 0;
  for (let degrees = -MOST_TILT; degrees <= MOST_TILT + 1e-9; degrees += COARSE) {
    coarse.push(sharpness(degrees));
    if (sharpness(degrees) > sharpness(best)) best = degrees;
  }
  const middle = [...coarse].sort((a, b) => a - b)[coarse.length >> 1];
  for (const step of [0.1, 0.02]) {
    const from = best;
    for (let k = -5; k <= 5; k++) if (sharpness(from + k * step) > sharpness(best)) best = from + k * step;
  }
  // The top of the curve through the best angle and the two beside it.
  const fine = 0.02;
  const [before, at, after] = [sharpness(best - fine), sharpness(best), sharpness(best + fine)];
  const bend = before - 2 * at + after;
  const degrees = bend < 0 ? best + (fine * (before - after)) / (2 * bend) : best;
  const confidence = middle > 0 ? at / middle : 0;
  if (Math.abs(degrees) > MOST_TILT || confidence < MIN_CONFIDENCE) return null;
  return { degrees: Math.round(degrees * 100) / 100 || 0, confidence };
}

// ---- What is known of each page ----------------------------------------------

/** A page that takes part: what was measured and what the user typed. */
export interface TiltEntry {
  /** Zero-based position in the document. */
  page: number;
  found: Tilt | null;
  /** What the user typed, in place of what was found; null when nothing. */
  typed: string | null;
}

/** An angle as the list shows it. */
export const formatTilt = (degrees: number) => String(+degrees.toFixed(2));

/**
 * The tilt to remove from a page: what the user typed, else what was found.
 * Null when there is none (nothing found, or the user cleared it), and
 * "incorrect" when what the user typed is not an angle up to MOST_TURN degrees.
 */
export function tiltFor(entry: TiltEntry): number | null | "incorrect" {
  if (entry.typed === null) return entry.found?.degrees ?? null;
  const text = entry.typed.trim().replace(/^[\u2212\u2013]/, "-").replace(",", ".");
  if (!text) return null;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(text)) return "incorrect";
  const degrees = Number(text);
  return Math.abs(degrees) <= MOST_TURN ? degrees : "incorrect";
}

/** What the program does with a page. */
export type TiltStatus = "straighten" | "straight" | "unclear" | "none" | "incorrect";

export function tiltStatus(entry: TiltEntry): TiltStatus {
  const tilt = tiltFor(entry);
  if (tilt === "incorrect") return "incorrect";
  if (tilt === null) return entry.found ? "none" : "unclear";
  return Math.abs(tilt) < STRAIGHT ? "straight" : "straighten";
}

/** The pages to straighten, each with its tilt. */
export const toStraighten = (entries: TiltEntry[]): PageTilt[] =>
  entries.flatMap((entry) => (tiltStatus(entry) === "straighten" ? [{ page: entry.page, degrees: tiltFor(entry) as number }] : []));
