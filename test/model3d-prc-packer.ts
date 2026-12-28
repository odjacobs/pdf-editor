/// A small writer of PRC's tightly packed meshes, for tests only: the reverse
/// of src/model3d/prc-packed.ts for a mesh in one piece with no normals of its
/// own (the file then says only which way each triangle faces, and the reader
/// works the normals out). It walks the mesh in the order the reader will, so
/// that what it writes is what the reader expects: the first triangle whole,
/// then each further one across an edge of one already written, its third
/// corner either a point written before or three whole numbers in a frame on
/// that edge.
import type { BitWriter } from "./model3d-prc-writer";

type Vec = [number, number, number];
const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec, b: Vec): Vec => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mid = (a: Vec, b: Vec): Vec => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
const cross = (a: Vec, b: Vec): Vec => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: Vec, b: Vec): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const scale = (a: Vec, by: number): Vec => [a[0] * by, a[1] * by, a[2] * by];
const unit = (a: Vec): Vec => scale(a, 1 / Math.sqrt(dot(a, a)));

/** A mesh to pack: its points, its triangles (each three points, anticlockwise seen from outside), and how finely the points are kept. */
export interface PackableMesh {
  points: Vec[];
  triangles: [number, number, number][];
  tolerance: number;
  origin?: Vec;
  /** Which face each triangle belongs to; all one face when absent. */
  faces?: number[];
  /** A style for each face (which of the file's styles), or one for the whole mesh; none when absent. */
  styles?: number[];
  /** The angle in degrees beyond which an edge is sharp. */
  crease?: number;
  /** Write every array that can be Huffman-coded that way. */
  huffman?: boolean;
}

/** What the reader should give back: for each triangle and point as written, which of the mesh's it is. */
export interface Packed {
  triangleOrder: number[];
  pointOrder: number[];
}

/** Bits gathered lowest first in each byte, as Huffman-coded data has them. */
class LowFirst {
  bits: number[] = [];
  field(value: number, count: number): this {
    for (let i = 0; i < count; i++) this.bits.push(Math.floor(value / 2 ** i) % 2);
    return this;
  }
}

/**
 * Writes numbers Huffman-coded: how many 32-bit words, the words, and how
 * many bits of the last are used. `codes` gives each value its code as a text
 * of 0s and 1s; without it every value gets a code of the same length.
 */
export function writeHuffman(w: BitWriter, values: number[], valueBits: number, codes?: Map<number, string>): void {
  if (!codes) {
    const distinct = [...new Set(values)].sort((a, b) => a - b);
    const length = Math.max(1, Math.ceil(Math.log2(distinct.length)));
    codes = new Map(distinct.map((value, i) => [value, i.toString(2).padStart(length, "0")]));
  }
  const longest = Math.max(...[...codes.values()].map((code) => code.length));
  const lengthBits = Math.max(1, Math.ceil(Math.log2(longest + 1)));
  const out = new LowFirst().field(codes.size, valueBits + 1).field(lengthBits, 8);
  for (const [value, code] of codes) out.field(value, valueBits).field(code.length, lengthBits).field(parseInt(code, 2), code.length);
  out.field(values.length, 32);
  // A code is read from its first digit, so its digits go in as written.
  for (const value of values) for (const digit of codes.get(value)!) out.bits.push(Number(digit));
  const words = Math.ceil(out.bits.length / 32);
  w.uint(words);
  for (let byte = 0; byte < words * 4; byte++) {
    let value = 0;
    for (let i = 0; i < 8; i++) value += (out.bits[byte * 8 + i] ?? 0) * 2 ** i;
    w.byte(value);
  }
  w.uint(out.bits.length - (words - 1) * 32);
}

/** An array of small numbers: a bit for whether it is Huffman-coded (left out when `flagged` is false), then either way of writing it. */
export function writeCharacters(w: BitWriter, values: number[], valueBits: number, huffman: boolean, flagged = true): void {
  if (flagged) w.bit(huffman && values.length > 0);
  if (!values.length) w.uint(0);
  else if (huffman) writeHuffman(w, values, valueBits);
  else {
    w.uint(values.length);
    for (const value of values) w.byte(value);
  }
}

/** How many bits a number of either sign takes: one for its sign, and as many as its size needs. */
const signedWidth = (value: number): number => 1 + (value === 0 ? 0 : Math.floor(Math.log2(Math.abs(value))) + 1);
const writeSigned = (w: BitWriter, value: number, width: number): void => {
  w.bit(value < 0).bits(Math.abs(value), width - 1);
};

/** Whole numbers of either sign: the width of each, then each. */
export function writeIntegers(w: BitWriter, values: number[], huffman: boolean): void {
  const widths = values.map(signedWidth);
  writeCharacters(w, widths, 6, huffman);
  values.forEach((value, i) => writeSigned(w, value, widths[i]));
}

/** Numbers that rise slowly: each as its step from the one before, the steps' widths as their change from the width before. */
export function writeIndices(w: BitWriter, values: number[], huffman: boolean, flagged = true): void {
  const steps = values.map((value, i) => value - (i ? values[i - 1] : 0));
  const widths = steps.map(signedWidth);
  writeCharacters(
    w,
    widths.map((width, i) => (width - (i ? widths[i - 1] : 0) + 64) % 64),
    6,
    huffman,
    flagged,
  );
  steps.forEach((step, i) => writeSigned(w, step, widths[i]));
}

/** Writes `mesh` packed, from just after the number that says what kind of mesh it is. */
export function packTess(w: BitWriter, mesh: PackableMesh): Packed {
  const { tolerance, triangles } = mesh;
  const origin = mesh.origin ?? [0, 0, 0];
  const huffman = !!mesh.huffman;
  const n = triangles.length;

  // Which triangles meet at each edge.
  const edgeKey = (a: number, b: number) => (a < b ? `${a}/${b}` : `${b}/${a}`);
  const atEdge = new Map<string, number[]>();
  triangles.forEach((t, i) => {
    for (let c = 0; c < 3; c++) {
      const key = edgeKey(t[c], t[(c + 1) % 3]);
      atEdge.set(key, [...(atEdge.get(key) ?? []), i]);
    }
  });

  // The points as the reader will have them (each a whole number of steps from where it is measured), in the order written.
  const written: Vec[] = [];
  const pointOrder: number[] = [];
  const placeOf = new Map<number, number>();
  const stored: number[] = [];
  /** Writes point `original` as steps along `frame` from `from`, and keeps where the reader will put it. */
  const give = (original: number, from: Vec, frame: [Vec, Vec, Vec] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]): number => {
    const offset = sub(mesh.points[original], from);
    const steps = frame.map((axis) => Math.round(dot(offset, axis) / tolerance));
    stored.push(...steps);
    written.push(steps.reduce<Vec>((at, count, i) => add(at, scale(frame[i], count * tolerance)), from));
    pointOrder.push(original);
    placeOf.set(original, written.length - 1);
    return written.length - 1;
  };

  const triangleOrder: number[] = [];
  const done = new Set<number>();
  const edges: number[] = [];
  const isReference: boolean[] = [false, false, false];
  const references: number[] = [];
  const reversed: boolean[] = [];

  // The first triangle: its first point from the origin, its second from the first, its third from between them.
  const first = triangles[0];
  give(first[0], origin);
  give(first[1], written[0]);
  give(first[2], mid(written[0], written[1]));
  let tri: [number, number, number] = [0, 1, 2];
  let turned = true;
  triangleOrder.push(0);
  done.add(0);
  reversed.push(true);

  const waiting: number[] = [];
  const closed = new Set<string>();
  /** The triangle across an edge (given by the reader's numbering) that is still to be written; -1 for none. */
  const across = (a: number, b: number): number => atEdge.get(edgeKey(pointOrder[a], pointOrder[b]))?.find((t) => !done.has(t)) ?? -1;

  for (let k = 1; k < n; k++) {
    let left: [number, number, number] = [tri[0], tri[2], tri[1]];
    let right: [number, number, number] = [tri[1], tri[2], tri[0]];
    if (turned) [left, right] = [right, left];
    if (left[0] > left[1]) left = [left[1], left[0], left[2]];
    if (right[0] > right[1]) right = [right[1], right[0], right[2]];
    const goLeft = across(left[0], left[1]) >= 0;
    const goRight = across(right[0], right[1]) >= 0;
    edges.push((goRight ? 1 : 0) | (goLeft ? 2 : 0));
    if (!goLeft) closed.add(edgeKey(left[0], left[1]));
    if (!goRight) closed.add(edgeKey(right[0], right[1]));
    if (goRight) waiting.push(...right);
    if (goLeft) waiting.push(...left);

    let through: [number, number, number] | null = null;
    while (waiting.length) {
      const far = waiting.pop()!;
      const second = waiting.pop()!;
      const start = waiting.pop()!;
      if (goLeft || goRight || !closed.has(edgeKey(start, second))) {
        through = [start, second, far];
        break;
      }
    }
    if (!through) throw new Error("The packer writes only meshes in one piece");
    const [a, b, far] = through;
    const next = across(a, b);
    if (next < 0) throw new Error("The packer lost its way");
    const original = triangles[next].find((p) => p !== pointOrder[a] && p !== pointOrder[b])!;
    let third = placeOf.get(original);
    isReference.push(third !== undefined);
    if (third !== undefined) references.push(third);
    else {
      // The frame the reader builds on the edge: x along it, y in the plane of the triangle left behind and towards it, z square to both.
      const centre = mid(written[a], written[b]);
      const x = unit(sub(written[a], written[b]));
      let z = unit(cross(sub(written[far], centre), x));
      let y = unit(cross(z, x));
      if (dot(y, sub(centre, written[far])) > 0) {
        z = scale(z, -1);
        y = scale(y, -1);
      }
      third = give(original, centre, [x, y, z]);
    }
    tri = [a, b, third];
    // The reader gives the corners in this order when told the triangle is turned, and with the last two swapped when not.
    const t = triangles[next];
    const at = t.indexOf(pointOrder[a]);
    turned = t[(at + 1) % 3] === pointOrder[b];
    reversed.push(turned);
    triangleOrder.push(next);
    done.add(next);
  }
  edges.push(0);

  const faces = triangleOrder.map((t) => mesh.faces?.[t] ?? 0);
  w.bit(0).bit(1).double(tolerance);
  const float = new DataView(new ArrayBuffer(4));
  for (const part of origin) {
    float.setFloat32(0, part, true);
    for (let i = 0; i < 4; i++) w.byte(float.getUint8(i));
  }
  writeIntegers(w, stored, huffman);
  writeCharacters(w, edges, 2, huffman);
  writeIndices(w, faces, huffman);
  w.uint(isReference.length);
  for (const flag of isReference) w.bit(flag);
  // Whether this array is Huffman-coded is not written: it is when more than three points are repeats.
  writeIndices(w, references, references.length > 3, false);
  w.bit(1);
  for (const flag of reversed) w.bit(flag);
  w.double(mesh.crease ?? 30).byte(0);
  w.bit(0).bit(0);
  // The styles: one for the whole mesh, or one for each face in the order the faces are first met.
  let styles: number[] = [];
  if (mesh.styles?.length === 1) styles = [mesh.styles[0] + 1];
  else if (mesh.styles) styles = [...new Set(faces)].map((face) => mesh.styles![face] + 1);
  w.bit(0).uint(styles.length);
  for (const style of styles) w.byte(style & 255).byte(style >> 8);
  w.bit(1).bit(0);
  return { triangleOrder, pointOrder };
}
