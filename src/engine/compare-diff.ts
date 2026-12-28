/// Comparing two lists, and lining up the pages of two documents. Plain
/// calculation, with nothing of MuPDF in it.

/** A stretch of one list that stands where a stretch of the other does; one of the two may be empty. */
export interface Hunk {
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

/** Beyond this many differing items the middle is called replaced as a whole: the work and memory grow with its square. */
const MAX_DISTANCE = 4000;

/** The stretches where `a` and `b` differ, in order (Myers' algorithm). */
export function diff(a: ArrayLike<number>, b: ArrayLike<number>): Hunk[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if (!n && !m) return [];
  const whole = [{ aStart: head, aEnd: head + n, bStart: head, bEnd: head + m }];
  if (!n || !m) return whole;

  const max = Math.min(n + m, MAX_DISTANCE);
  const v = new Int32Array(2 * max + 1);
  /** For each distance d, the furthest points reached on the diagonals -d to d. */
  const trace: Int32Array[] = [];
  let distance = -1;
  for (let d = 0; d <= max && distance < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = d === 0 ? 0 : k === -d || (k !== d && v[max + k - 1] < v[max + k + 1]) ? v[max + k + 1] : v[max + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[head + x] === b[head + y]) x++, y++;
      v[max + k] = x;
      if (x >= n && y >= m) {
        distance = d;
        break;
      }
    }
    trace.push(v.slice(max - d, max + d + 1));
  }
  if (distance < 0) return whole;

  // Walk back, gathering the single insertions and deletions into stretches.
  const hunks: Hunk[] = [];
  let x = n;
  let y = m;
  for (let d = distance; d > 0; d--) {
    const before = trace[d - 1];
    const at = (k: number) => before[k + d - 1] ?? 0;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const px = at(down ? k + 1 : k - 1);
    const py = px - (down ? k + 1 : k - 1);
    // The step from (px, py), which the matching run up to (x, y) follows.
    const sx = down ? px : px + 1;
    const sy = down ? py + 1 : py;
    const last = hunks[hunks.length - 1];
    if (last && last.aStart === head + sx && last.bStart === head + sy) {
      last.aStart = head + px;
      last.bStart = head + py;
    } else {
      hunks.push({ aStart: head + px, aEnd: head + sx, bStart: head + py, bEnd: head + sy });
    }
    x = px;
    y = py;
  }
  return hunks.reverse();
}

/** Pages less alike than this are not taken for versions of one another. */
const ALIKE = 0.25;

/**
 * Line up pages `0..n-1` of one version with pages `0..m-1` of the other, so
 * that the likeness of those held together is as great as possible and both
 * stay in order. A page left over has no counterpart: it was added or taken
 * out. `likeness` is 0 to 1.
 */
export function alignPages(n: number, m: number, likeness: (i: number, j: number) => number): { a: number | null; b: number | null }[] {
  // In a long document, only pages near the same place are tried against each
  // other, and only that band of the table is kept.
  const band = n * m <= 250_000 ? Math.max(n, m) : Math.max(100, Math.abs(n - m) + 50);
  const start = (i: number) => Math.max(0, Math.floor(n ? (i * m) / n : 0) - band);
  const end = (i: number) => Math.min(m, Math.ceil(n ? (i * m) / n : m) + band);
  const width = Math.min(m + 1, 2 * band + 2);
  /** 0: page i left over; 1: page j left over; 2: the two held together. */
  const from = new Uint8Array((n + 1) * width);
  let above = new Float64Array(m + 1).fill(-1);
  let row = new Float64Array(m + 1).fill(-1);
  above.fill(0, 0, end(0) + 1);
  for (let i = 1; i <= n; i++) {
    row.fill(-1);
    for (let j = start(i); j <= end(i); j++) {
      let best = above[j];
      let way = 0;
      if (j > 0) {
        if (row[j - 1] > best) (best = row[j - 1]), (way = 1);
        const alike = above[j - 1] < 0 ? 0 : likeness(i - 1, j - 1);
        if (alike >= ALIKE && above[j - 1] + alike >= best) (best = above[j - 1] + alike), (way = 2);
      }
      row[j] = Math.max(best, 0);
      from[i * width + j - start(i)] = way;
    }
    [above, row] = [row, above];
  }

  const out: { a: number | null; b: number | null }[] = [];
  let gapA: number[] = [];
  let gapB: number[] = [];
  // Between two matches, as many pages on each side are taken to be the same pages rewritten.
  // (The gaps are gathered, and the list built, from the end backwards.)
  const closeGap = () => {
    if (gapA.length === gapB.length) {
      for (let k = 0; k < gapA.length; k++) out.push({ a: gapA[k], b: gapB[k] });
    } else {
      // Turned round, this reads: the pages taken out, then those put in.
      for (const b of gapB) out.push({ a: null, b });
      for (const a of gapA) out.push({ a, b: null });
    }
    gapA = [];
    gapB = [];
  };
  // Built from the end backwards, and turned round at last.
  for (let i = n, j = m; i > 0 || j > 0; ) {
    const way = i === 0 ? 1 : j === 0 ? 0 : from[i * width + j - start(i)];
    if (way === 2) {
      closeGap();
      out.push({ a: --i, b: --j });
    } else if (way === 0) gapA.push(--i);
    else gapB.push(--j);
  }
  closeGap();
  return out.reverse();
}
