/// A document's edit history kept the way PDF itself keeps revisions: the
/// original file is never rewritten, and each edit is a small section of
/// changed objects placed after it. Opening the file plus the first N
/// sections gives the document as it was after N edits, so undo, redo and
/// saving cost the same for a 1 GB file as for a small one.
///
/// This module is the byte-level part: it reads the section MuPDF writes for
/// an incremental save, and writes sections of its own with the file
/// offsets they need at their real place after the original.

/** Bytes that can be read from any position: a file on disk, or memory. */
export interface RandomAccess {
  readonly size: number;
  /** Copy up to `length` bytes at `position` into `into` at `offset`; returns how many were copied. */
  read(into: Uint8Array, offset: number, length: number, position: number): number;
}

export function bytesAccess(bytes: Uint8Array): RandomAccess {
  return {
    size: bytes.length,
    read(into, offset, length, position) {
      const n = Math.max(0, Math.min(length, bytes.length - position));
      into.set(bytes.subarray(position, position + n), offset);
      return n;
    },
  };
}

/** The first `size` bytes of `base`, followed by each of `sections`. */
export function compose(base: RandomAccess, size: number, sections: Uint8Array[]): RandomAccess {
  const total = sections.reduce((n, s) => n + s.length, size);
  return {
    size: total,
    read(into, offset, length, position) {
      let done = 0;
      if (position < size) {
        done = base.read(into, offset, Math.min(length, size - position), position);
        if (done < Math.min(length, size - position)) return done;
      }
      let start = size;
      for (const section of sections) {
        const from = position + done - start;
        if (done < length && from >= 0 && from < section.length) {
          const n = Math.min(length - done, section.length - from);
          into.set(section.subarray(from, from + n), offset + done);
          done += n;
        }
        start += section.length;
      }
      return done;
    },
  };
}

/** One object number's entry in a section: a new version of the object, or a note that it is gone. */
type Entry = { free: false; gen: number; bytes: Uint8Array } | { free: true; gen: number; next: number };

/** A section as MuPDF wrote it, taken apart. */
export interface Section {
  /** Whether the object index is a classic table or an index stream; a file must keep to one kind. */
  style: "table" | "stream";
  entries: Map<number, Entry>;
  /** The trailer's own entries (catalog, encryption, file id), without those that describe the index. */
  trailer: string;
  /** One more than the highest object number in the document. */
  size: number;
  /** Object number of the index stream itself, for the stream style. */
  indexObject: number;
  /** Where the previous revision's object index starts in the file. */
  prev: number;
}

const WHITE = new Set([0, 9, 10, 12, 13, 32]);
const DELIMS = new Set("()<>[]{}/%".split("").map((c) => c.charCodeAt(0)));
const latin1 = (bytes: Uint8Array, from = 0, to = bytes.length) => {
  let out = "";
  for (let i = from; i < to; i += 8192) out += String.fromCharCode(...bytes.subarray(i, Math.min(to, i + 8192)));
  return out;
};
const toBytes = (text: string) => {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
};

function skipWhite(b: Uint8Array, i: number): number {
  for (;;) {
    while (i < b.length && WHITE.has(b[i])) i++;
    if (b[i] !== 37) return i; // %
    while (i < b.length && b[i] !== 10 && b[i] !== 13) i++;
  }
}

/** The end of the token or bracketed value that starts at `i`. */
function skipToken(b: Uint8Array, i: number): number {
  const c = b[i];
  if (c === 40) {
    // ( string ), with nested brackets and backslash escapes
    let depth = 1;
    for (i++; i < b.length && depth; i++) {
      if (b[i] === 92) i++;
      else if (b[i] === 40) depth++;
      else if (b[i] === 41) depth--;
    }
    return i;
  }
  if (c === 60 && b[i + 1] === 60) return readDict(b, i).end;
  if (c === 60) {
    while (i < b.length && b[i] !== 62) i++;
    return i + 1;
  }
  if (c === 91) {
    i = skipWhite(b, i + 1);
    while (i < b.length && b[i] !== 93) i = skipWhite(b, skipToken(b, i));
    return i + 1;
  }
  i++; // a name's slash, or the first character of a number or keyword
  while (i < b.length && !WHITE.has(b[i]) && !DELIMS.has(b[i])) i++;
  return i;
}

interface DictEntry {
  key: string;
  /** From the key's slash to the end of its value. */
  start: number;
  valueStart: number;
  end: number;
}

/** Read the dictionary whose `<<` is at `i`: where it ends, and where each top-level entry lies. */
function readDict(b: Uint8Array, i: number): { end: number; entries: DictEntry[] } {
  if (b[i] !== 60 || b[i + 1] !== 60) throw new Error("Damaged PDF section: the program expected a dictionary");
  const entries: DictEntry[] = [];
  i = skipWhite(b, i + 2);
  while (i < b.length && !(b[i] === 62 && b[i + 1] === 62)) {
    if (b[i] !== 47) throw new Error("Damaged PDF section: the program expected a dictionary key");
    const start = i;
    const keyEnd = skipToken(b, i);
    const valueStart = skipWhite(b, keyEnd);
    let end = skipToken(b, valueStart);
    // A reference is three tokens: number, generation, R.
    const second = skipWhite(b, end);
    const secondEnd = skipToken(b, second);
    const third = skipWhite(b, secondEnd);
    if (b[third] === 82 && /^\d+$/.test(latin1(b, valueStart, end)) && /^\d+$/.test(latin1(b, second, secondEnd))) {
      const after = b[third + 1];
      if (after === undefined || WHITE.has(after) || DELIMS.has(after)) end = third + 1;
    }
    entries.push({ key: latin1(b, start + 1, keyEnd), start, valueStart, end });
    i = skipWhite(b, end);
  }
  return { end: i + 2, entries };
}

function lastIndexOf(b: Uint8Array, word: string): number {
  outer: for (let i = b.length - word.length; i >= 0; i--) {
    for (let k = 0; k < word.length; k++) if (b[i + k] !== word.charCodeAt(k)) continue outer;
    return i;
  }
  return -1;
}

const INDEX_KEYS = new Set(["Type", "Size", "Prev", "W", "Index", "Length", "Filter", "DecodeParms", "XRefStm"]);

/**
 * Take apart the section MuPDF writes for an incremental save when it is
 * given nothing of the original file to copy: the changed objects and their
 * index, with offsets counted from the start of the section.
 */
export function readSection(tail: Uint8Array): Section {
  const mark = lastIndexOf(tail, "startxref");
  if (mark < 0) throw new Error("Damaged PDF section: there is no startxref");
  const at = parseInt(latin1(tail, mark + 9, mark + 40), 10);
  /** Object number to [offset or next free, generation, in use]. */
  const index = new Map<number, [number, number, boolean]>();
  let style: Section["style"];
  let dictAt: number;
  let indexObject = 0;
  let dict: ReturnType<typeof readDict>;

  if (latin1(tail, at, at + 4) === "xref") {
    style = "table";
    let i = skipWhite(tail, at + 4);
    while (latin1(tail, i, i + 7) !== "trailer") {
      const ints: number[] = [];
      for (let k = 0; k < 2; k++) {
        const end = skipToken(tail, i);
        ints.push(parseInt(latin1(tail, i, end), 10));
        i = skipWhite(tail, end);
      }
      for (let n = 0; n < ints[1]; n++) {
        const fields: string[] = [];
        for (let k = 0; k < 3; k++) {
          const end = skipToken(tail, i);
          fields.push(latin1(tail, i, end));
          i = skipWhite(tail, end);
        }
        index.set(ints[0] + n, [parseInt(fields[0], 10), parseInt(fields[1], 10), fields[2] === "n"]);
      }
    }
    dictAt = skipWhite(tail, i + 7);
    dict = readDict(tail, dictAt);
  } else {
    style = "stream";
    let i = at;
    const numEnd = skipToken(tail, i);
    indexObject = parseInt(latin1(tail, i, numEnd), 10);
    i = skipWhite(tail, skipToken(tail, skipWhite(tail, numEnd))); // generation
    i = skipWhite(tail, skipToken(tail, i)); // obj
    dictAt = i;
    dict = readDict(tail, dictAt);
    const value = (key: string) => {
      const entry = dict.entries.find((e) => e.key === key);
      return entry ? latin1(tail, entry.valueStart, entry.end) : "";
    };
    if (value("Filter")) throw new Error("Damaged PDF section: the object index is compressed");
    const ints = (text: string) => (text.match(/\d+/g) ?? []).map(Number);
    const widths = ints(value("W"));
    const ranges = ints(value("Index"));
    let p = skipWhite(tail, dict.end) + 6; // past "stream"
    if (tail[p] === 13) p++;
    if (tail[p] === 10) p++;
    const field = (width: number, fallback: number) => {
      if (!width) return fallback;
      let v = 0;
      for (let k = 0; k < width; k++) v = v * 256 + tail[p++];
      return v;
    };
    for (let r = 0; r < ranges.length; r += 2) {
      for (let n = 0; n < ranges[r + 1]; n++) {
        const type = field(widths[0], 1);
        const second = field(widths[1], 0);
        const third = field(widths[2], 0);
        if (type > 1) throw new Error("Damaged PDF section: an incremental save contains packed objects");
        index.set(ranges[r] + n, [second, third, type === 1]);
      }
    }
  }

  // Each object runs from its offset to the next object's, or to the index.
  const starts = [...index.values()].filter((e) => e[2]).map((e) => e[0]).sort((a, b) => a - b);
  const entries = new Map<number, Entry>();
  for (const [num, [offset, gen, used]] of index) {
    if (!used) entries.set(num, { free: true, gen, next: offset });
    else if (!(style === "stream" && num === indexObject)) {
      const next = starts.find((s) => s > offset) ?? at;
      entries.set(num, { free: false, gen, bytes: tail.subarray(offset, Math.min(next, at)) });
    }
  }
  const number = (key: string) => {
    const entry = dict.entries.find((e) => e.key === key);
    return entry ? parseInt(latin1(tail, entry.valueStart, entry.end), 10) : 0;
  };
  const trailer = dict.entries
    .filter((e) => !INDEX_KEYS.has(e.key))
    .map((e) => latin1(tail, e.start, e.end))
    .join("");
  return { style, entries, trailer, size: number("Size"), indexObject, prev: number("Prev") };
}

/**
 * Write one section holding the latest version of every object in `parts`
 * (oldest first), to sit at byte `start` of the file, after a revision whose
 * object index is at `prev`. Returns the bytes and where their index starts.
 */
export function writeSection(parts: Section[], start: number, prev: number): { bytes: Uint8Array; xref: number } {
  const last = parts[parts.length - 1];
  const merged = new Map<number, Entry>();
  for (const part of parts) for (const [num, entry] of part.entries) merged.set(num, entry);
  const nums = [...merged.keys()].sort((a, b) => a - b);
  const size = Math.max(...parts.map((p) => p.size));

  const chunks: Uint8Array[] = [toBytes("\n")];
  let pos = start + 1;
  const offsets = new Map<number, number>();
  for (const num of nums) {
    const entry = merged.get(num)!;
    if (entry.free) continue;
    offsets.set(num, pos);
    chunks.push(entry.bytes);
    pos += entry.bytes.length;
  }
  const xref = pos;

  /** Runs of consecutive object numbers, as the index lists them. */
  const runs: number[][] = [];
  const listed = last.style === "stream" ? [...new Set([...nums, last.indexObject])].sort((a, b) => a - b) : nums;
  for (const num of listed) {
    const run = runs[runs.length - 1];
    if (run && run[run.length - 1] === num - 1) run.push(num);
    else runs.push([num]);
  }

  if (last.style === "table") {
    let table = "xref\n";
    for (const run of runs) {
      table += run[0] + " " + run.length + "\n";
      for (const num of run) {
        const entry = merged.get(num)!;
        const first = entry.free ? entry.next : offsets.get(num)!;
        table += String(first).padStart(10, "0") + " " + String(entry.gen).padStart(5, "0") + (entry.free ? " f \n" : " n \n");
      }
    }
    table += "\ntrailer\n<</Size " + size + "/Prev " + prev + last.trailer + ">>\nstartxref\n" + xref + "\n%%EOF\n";
    chunks.push(toBytes(table));
  } else {
    let width = 4;
    while (2 ** (8 * width) <= xref) width++;
    const data = new Uint8Array(listed.length * (width + 3));
    let p = 0;
    for (const num of listed) {
      const entry = merged.get(num);
      const [type, value, gen] =
        num === last.indexObject ? [1, xref, 0] : entry!.free ? [0, entry!.next, entry!.gen] : [1, offsets.get(num)!, entry!.gen];
      data[p++] = type;
      for (let k = width - 1; k >= 0; k--) data[p++] = Math.floor(value / 2 ** (8 * k)) % 256;
      data[p++] = (gen >> 8) & 255;
      data[p++] = gen & 255;
    }
    chunks.push(
      toBytes(
        last.indexObject + " 0 obj\n<</Type/XRef/Size " + size + "/Prev " + prev + "/W[1 " + width + " 2]/Index[" +
          runs.map((r) => r[0] + " " + r.length).join(" ") + "]/Length " + data.length + last.trailer + ">>\nstream\n",
      ),
      data,
      toBytes("\nendstream\nendobj\n\nstartxref\n" + xref + "\n%%EOF\n"),
    );
  }

  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return { bytes, xref };
}
