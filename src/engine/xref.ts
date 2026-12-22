/// Reads a PDF's index of objects (its cross-reference sections) without
/// MuPDF, a few reads from the end of the file. Knowing where every object
/// starts, and so how large each is, lets a reader that pays for each
/// request fetch all the small ones at once: they are what MuPDF needs to
/// find its way around a file (the page tree, each page's entry), and
/// otherwise costs it one request apiece.

/** Bytes `from` up to `to` of the file. */
export type ReadPart = (from: number, to: number) => Promise<Uint8Array>;
/** Undo zlib compression. */
export type Inflate = (data: Uint8Array) => Promise<Uint8Array>;

const text = (bytes: Uint8Array) => String.fromCharCode(...bytes.subarray(0, 65536));
const number = (dict: string, key: string) => {
  const found = new RegExp(`/${key}\\s+(\\d+)(?!\\s+\\d+\\s+R)`).exec(dict);
  return found ? Number(found[1]) : undefined;
};
const numbers = (dict: string, key: string) => {
  const found = new RegExp(`/${key}\\s*\\[([\\d\\s]*)\\]`).exec(dict);
  return found ? found[1].trim().split(/\s+/).filter(Boolean).map(Number) : undefined;
};

/** Undo the PNG row filters an index stream is usually stored with. */
function unfilter(data: Uint8Array, columns: number): Uint8Array {
  const rows = Math.floor(data.length / (columns + 1));
  const out = new Uint8Array(rows * columns);
  for (let r = 0; r < rows; r++) {
    const kind = data[r * (columns + 1)];
    for (let c = 0; c < columns; c++) {
      const raw = data[r * (columns + 1) + 1 + c];
      const left = c ? out[r * columns + c - 1] : 0;
      const up = r ? out[(r - 1) * columns + c] : 0;
      const corner = r && c ? out[(r - 1) * columns + c - 1] : 0;
      let add = 0;
      if (kind === 1) add = left;
      else if (kind === 2) add = up;
      else if (kind === 3) add = (left + up) >> 1;
      else if (kind === 4) {
        const p = left + up - corner;
        const [a, b, d] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
        add = a <= b && a <= d ? left : b <= d ? up : corner;
      }
      out[r * columns + c] = (raw + add) & 255;
    }
  }
  return out;
}

/**
 * Where each object stored directly in the file starts, in ascending order.
 * Null if the index cannot be followed (a damaged or unusual file): the
 * caller then simply does without.
 */
export async function objectOffsets(size: number, read: ReadPart, inflate: Inflate): Promise<number[] | null> {
  try {
    const tail = text(await read(Math.max(0, size - 2048), size));
    const start = /startxref\s+(\d+)\s*%%EOF\s*$/.exec(tail);
    if (!start) return null;
    const offsets = new Set<number>();
    const seen = new Set<number>();
    const todo = [Number(start[1])];
    while (todo.length) {
      const at = todo.pop()!;
      if (seen.has(at) || at >= size || seen.size > 256) continue;
      seen.add(at);
      const head = text(await read(at, Math.min(size, at + 8192)));
      if (head.startsWith("xref")) {
        // A table: "first count" then that many 20-byte lines, repeated, then the trailer.
        let pos = at + /^xref\s*/.exec(head)![0].length;
        for (;;) {
          const line = text(await read(pos, Math.min(size, pos + 64)));
          const part = /^(\d+)\s+(\d+)[ \t]*\r?\n?/.exec(line);
          if (!part) break;
          pos += part[0].length;
          const count = Number(part[2]);
          const rows = await read(pos, Math.min(size, pos + count * 20));
          for (let i = 0; i + 20 <= rows.length; i += 20) {
            // "nnnnnnnnnn ggggg n": in use, at that offset.
            if (rows[i + 17] === 110) offsets.add(Number(String.fromCharCode(...rows.subarray(i, i + 10))));
          }
          pos += count * 20;
        }
        const trailer = text(await read(pos, Math.min(size, pos + 4096)));
        for (const key of ["Prev", "XRefStm"]) {
          const more = number(trailer, key);
          if (more !== undefined) todo.push(more);
        }
        continue;
      }
      // An index stream: an object whose data is the table, packed.
      const begin = /stream\r?\n/.exec(head);
      if (!begin || !/^\s*\d+\s+\d+\s+obj/.test(head)) return null;
      const dict = head.slice(0, begin.index);
      const [length, widths] = [number(dict, "Length"), numbers(dict, "W")];
      if (length === undefined || widths?.length !== 3) return null;
      offsets.add(at);
      const from = at + begin.index + begin[0].length;
      let data = await read(from, Math.min(size, from + length));
      if (/\/Filter\s*(\[\s*)?\/FlateDecode/.test(dict)) data = await inflate(data);
      else if (/\/Filter/.test(dict)) return null;
      const width = widths[0] + widths[1] + widths[2];
      if ((number(dict, "Predictor") ?? 1) >= 10) data = unfilter(data, number(dict, "Columns") ?? width);
      for (let i = 0; i + width <= data.length; i += width) {
        let [kind, value] = [widths[0] ? 0 : 1, 0];
        for (let k = 0; k < widths[0]; k++) kind = kind * 256 + data[i + k];
        for (let k = 0; k < widths[1]; k++) value = value * 256 + data[i + widths[0] + k];
        if (kind === 1) offsets.add(value);
      }
      const more = number(dict, "Prev");
      if (more !== undefined) todo.push(more);
    }
    return [...offsets].filter((o) => o > 0 && o < size).sort((a, b) => a - b);
  } catch {
    return null;
  }
}

/**
 * The blocks of `block` bytes that hold the file's small objects (those
 * no larger than `small`), at most `most` of them, the smallest objects
 * first when there are more.
 */
export function smallObjectBlocks(offsets: number[], size: number, block: number, small: number, most: number): number[] {
  const objects = offsets
    .map((at, i) => ({ at, length: (offsets[i + 1] ?? size) - at }))
    .filter((o) => o.length <= small)
    .sort((a, b) => a.length - b.length);
  const blocks = new Set<number>();
  for (const { at, length } of objects) {
    for (let n = Math.floor(at / block); n <= Math.floor((at + length - 1) / block); n++) blocks.add(n);
    if (blocks.size >= most) break;
  }
  return [...blocks].sort((a, b) => a - b).slice(0, most);
}
