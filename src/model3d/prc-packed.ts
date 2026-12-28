/// Reading PRC's tightly packed meshes ("highly compressed tessellation",
/// ISO 14739-1, PRC_TYPE_TESS_3D_Compressed), the form every CAD exporter
/// writes.
///
/// Such a mesh is not a list of points and triangles. It is the record of a
/// walk over the surface: the first triangle is given whole, and every later
/// one is reached across an edge of one already known, so that only its third
/// corner has to be said, either as a point seen before or as three small
/// whole numbers measured in a frame built on that edge. Two bits for each
/// triangle say which of its other two edges the walk goes on through; edges
/// waiting their turn are kept on a stack. Normals are two angles each, in a
/// frame built on the triangle. The numbers themselves are packed with a
/// Huffman code or as fields of just as many bits as they need.
///
/// The published text of the standard leaves out much of what a reader needs
/// (how the Huffman data is laid out, which way round the frames are, the
/// order the stack is filled). The layout and the walk here follow nanoPRC
/// (https://github.com/CascadiaVoxel/nanoPRC, AGPL-3.0, Copyright 2023-2026
/// CascadiaVoxel LLC), src/prc_bit.c, src/prc_parse_tess.c and
/// src/prc_decode_compressed_tess.c, whose authors worked these out against
/// Acrobat; this file is a port of those parts to TypeScript.
import { BitReader, PrcDataError } from "./prc-bits";

// ---- The packed arrays -----------------------------------------------------------------

/**
 * How many bits the format gives a whole number from 0 up: 1 for 0 and 1, 2
 * for 2, 3 for 3 and 4, 4 for 5 to 8. This is a bit more than the number
 * needs (3 fits in two), but it is the count files are written with.
 */
export function bitsToStore(value: number): number {
  let bits = 1;
  for (let top = 1; value > top; top *= 2) bits++;
  return bits;
}

/** A whole number in `bits` bits, the highest first. */
export function readUnsignedBits(r: BitReader, bits: number): number {
  if (bits < 0 || bits > 32) throw new PrcDataError("A packed number is too long");
  return r.bits(bits);
}

/** A whole number of either sign in `bits` bits: the first says whether it is below zero, the rest give its size. */
export function readSignedBits(r: BitReader, bits: number): number {
  const negative = r.bit();
  const value = readUnsignedBits(r, Math.max(0, bits - 1));
  return negative ? -value : value;
}

/** Four bytes, lowest first, as a float. */
export function readFloat(r: BitReader): number {
  const view = new DataView(new ArrayBuffer(4));
  for (let i = 0; i < 4; i++) view.setUint8(i, r.byte());
  return view.getFloat32(0, true);
}

/**
 * Numbers packed with a Huffman code: `words` 32-bit words, in which bits are
 * taken from the bottom of each byte up (unlike the rest of the file). They
 * hold the code's table (for each value, how long its code is and the code),
 * then how many values there are, then the values' codes one after another.
 * `valueBits` is how wide a value is in the table.
 */
export function readHuffman(r: BitReader, valueBits: number, words: number): number[] {
  if (words <= 0) throw new PrcDataError("Packed numbers of no length");
  if (words * 32 > r.bitsLeft) throw new PrcDataError("A count is larger than the data");
  const bytes = new Uint8Array(words * 4);
  for (let i = 0; i < bytes.length; i++) bytes[i] = r.byte();
  const lastBits = r.uint();
  if (lastBits > 32) throw new PrcDataError("Packed numbers are damaged");
  const size = (words - 1) * 32 + lastBits;
  let at = 0;
  const bit = (): number => {
    if (at >= size) throw new PrcDataError("Packed numbers end early");
    const value = (bytes[at >> 3] >> (at & 7)) & 1;
    at++;
    return value;
  };
  const field = (bits: number): number => {
    let value = 0;
    for (let i = 0; i < bits; i++) value += bit() * 2 ** i;
    return value;
  };
  const leaves = field(valueBits + 1);
  const longest = field(8);
  if (longest === 0 || longest > 32 || leaves === 0 || leaves * (valueBits + 1) > size) throw new PrcDataError("Packed numbers are damaged");
  // The tree as two arrays: for each node, where a 0 and a 1 lead; a leaf is stored as -1 - value.
  const zero: number[] = [0];
  const one: number[] = [0];
  for (let i = 0; i < leaves; i++) {
    const value = field(valueBits);
    const length = field(longest);
    if (length === 0 || length > 32) throw new PrcDataError("Packed numbers are damaged");
    const code = field(length);
    let node = 0;
    for (let j = length - 1; j >= 0; j--) {
      const branch = Math.floor(code / 2 ** j) % 2 ? one : zero;
      if (j === 0) branch[node] = -1 - value;
      else {
        if (branch[node] < 0) throw new PrcDataError("Packed numbers are damaged");
        if (branch[node] === 0) {
          zero.push(0);
          one.push(0);
          branch[node] = zero.length - 1;
        }
        node = branch[node];
      }
    }
  }
  const count = field(32);
  if (count > size) throw new PrcDataError("Packed numbers are damaged");
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    let node = 0;
    for (;;) {
      const next = bit() ? one[node] : zero[node];
      if (next < 0) {
        out[i] = -1 - next;
        break;
      }
      if (next === 0) throw new PrcDataError("Packed numbers are damaged");
      node = next;
    }
  }
  return out;
}

/**
 * An array of small numbers, each of `valueBits` bits at most: either a byte
 * each, or Huffman-coded. A bit in the file says which, except where the
 * format leaves it to be worked out (`packed` then says).
 */
export function readCharacters(r: BitReader, valueBits: number, packed?: boolean): number[] {
  const coded = packed ?? r.bit();
  const size = r.uint();
  if (size === 0) return [];
  if (coded) return readHuffman(r, valueBits, size);
  if (size * 8 > r.bitsLeft) throw new PrcDataError("A count is larger than the data");
  return Array.from({ length: size }, () => r.byte());
}

/** An array of numbers of up to 16 bits: two bytes each, or Huffman-coded with values `valueBits` wide. */
export function readShorts(r: BitReader, valueBits: number): number[] {
  const coded = r.bit();
  const size = r.uint();
  if (size === 0) return [];
  if (coded) return readHuffman(r, valueBits, size);
  if (size * 16 > r.bitsLeft) throw new PrcDataError("A count is larger than the data");
  return Array.from({ length: size }, () => {
    const low = r.byte();
    return low + r.byte() * 256;
  });
}

/** Whole numbers of either sign: first how many bits each takes (itself an array of small numbers), then each in that many. */
export function readIntegers(r: BitReader): number[] {
  const lengths = readCharacters(r, 6);
  return lengths.map((bits) => readSignedBits(r, bits));
}

/**
 * Whole numbers that mostly rise slowly (which face, which point): each is
 * stored as its step from the one before, and the steps' widths as their
 * change from the width before, a six-bit number of either sign.
 */
export function readIndices(r: BitReader, packed?: boolean): number[] {
  const lengths = readCharacters(r, 6, packed);
  const out = new Array<number>(lengths.length);
  let bits = 0;
  for (let i = 0; i < lengths.length; i++) {
    bits += lengths[i] >= 32 ? lengths[i] - 64 : lengths[i];
    if (bits < 0 || bits > 33) throw new PrcDataError("A packed number is too long");
    out[i] = readSignedBits(r, bits) + (i ? out[i - 1] : 0);
  }
  return out;
}

// ---- The mesh as it is stored -----------------------------------------------------------

/** A packed mesh's fields, unpacked from the bits but not yet walked. */
export interface PackedTess {
  /** The size of one step of the points' whole numbers. */
  tolerance: number;
  origin: [number, number, number];
  /** Three whole numbers for each point that is given. */
  points: number[];
  /** For each triangle: 1 when the walk goes on over its right edge, 2 over its left, 3 both. */
  edges: number[];
  /** For each triangle, which face of the part it belongs to. */
  faces: number[];
  faceCount: number;
  /** For each third corner (and the three of each triangle started afresh): whether it is a point seen before. */
  isReference: boolean[];
  /** Which point, for each that is. */
  references: number[];
  /** True when the file gives no normals, only which way each triangle faces. */
  recalculate: boolean;
  /** With no normals: for each triangle, which way it faces; and the angle, in degrees, beyond which an edge is sharp. */
  reversed: boolean[];
  crease: number;
  /** With normals: how many bits each angle has, the bits that say how each normal is stored, and the angles. */
  angleBits: number;
  normalBits: boolean[];
  angles: number[];
  /** For each face, whether it is flat and so has one normal. */
  planar: boolean[];
  /** For each face, whether its corners have colours; and for each such corner five bytes: whether it has opacity, then red, green, blue, opacity. */
  colorOnFace: boolean[] | null;
  colors: number[];
  /** For each face, whether each of its triangles has a style of its own. */
  styleEach: boolean[] | null;
  /** The styles, one more than their place among the file's styles; 0 for none. */
  styles: number[];
  /** The picture coordinates: a bit for each corner of a face that has them (set when it repeats one), which one for those, and the numbers of the rest. */
  uv: { bits: Uint8Array; references: number[]; values: number[] } | null;
  /** Null when every face has picture coordinates. */
  uvOnFace: boolean[] | null;
}

const flags = (r: BitReader, count: number): boolean[] => {
  if (count > r.bitsLeft) throw new PrcDataError("A count is larger than the data");
  return Array.from({ length: count }, () => r.bit());
};

/** A packed mesh's fields, read from just after the number that says what kind of mesh it is. */
export function readPackedTess(r: BitReader): PackedTess {
  r.bit();
  const hasFaces = r.bit();
  const tolerance = r.double();
  const origin: [number, number, number] = [readFloat(r), readFloat(r), readFloat(r)];
  const points = readIntegers(r);
  const edges = readCharacters(r, 2);
  const faces = readIndices(r);
  let faceCount = 1;
  for (const face of faces) {
    if (face < 0) throw new PrcDataError("A packed mesh names a face that cannot be");
    if (face >= faceCount) faceCount = face + 1;
  }
  const isReference = flags(r, r.uint());
  // Whether the next array is Huffman-coded is not said: it is when more than three points are repeats.
  const references = readIndices(r, isReference.filter(Boolean).length > 3);
  const tess: PackedTess = {
    tolerance,
    origin,
    points,
    edges,
    faces,
    faceCount,
    isReference,
    references,
    recalculate: r.bit(),
    reversed: [],
    crease: 0,
    angleBits: 0,
    normalBits: [],
    angles: [],
    planar: [],
    colorOnFace: null,
    colors: [],
    styleEach: null,
    styles: [],
    uv: null,
    uvOnFace: null,
  };
  if (tess.recalculate) {
    tess.reversed = flags(r, faces.length);
    tess.crease = r.double();
    r.byte();
  } else {
    tess.angleBits = r.byte();
    tess.normalBits = flags(r, r.uint());
    tess.angles = readShorts(r, tess.angleBits);
    tess.planar = flags(r, faceCount);
  }
  // The three lists of one flag for each face have a single flag, standing for every face, when the mesh says it has no faces.
  const perFace = (): boolean[] => {
    if (hasFaces) return flags(r, faceCount);
    return new Array<boolean>(faceCount).fill(r.bit());
  };
  if (r.bit()) {
    tess.colorOnFace = perFace();
    tess.colors = readCharacters(r, 8);
  }
  if (r.bit()) tess.styleEach = perFace();
  tess.styles = readShorts(r, 16);
  if (!r.bit()) {
    const words = r.uint();
    if (words * 32 > r.bitsLeft) throw new PrcDataError("A count is larger than the data");
    const bits = new Uint8Array(words * 4);
    for (let i = 0; i < bits.length; i++) bits[i] = r.byte();
    r.uint();
    const references: number[] = [];
    for (let n = r.count(5); n > 0; n--) references.push(readUnsignedBits(r, readUnsignedBits(r, 5)));
    r.double();
    const count = r.uint();
    if (count * 32 > r.bitsLeft) throw new PrcDataError("A count is larger than the data");
    tess.uv = { bits, references, values: Array.from({ length: count }, () => readFloat(r)) };
    if (!r.bit()) tess.uvOnFace = perFace();
  }
  if (r.bit()) readCharacters(r, 8);
  return tess;
}

// ---- The walk ---------------------------------------------------------------------------

/** A packed mesh walked out into plain triangles. */
export interface PackedMesh {
  /** x, y, z for each point. */
  points: Float64Array;
  /** x, y, z for each normal. */
  normals: number[];
  /** u, v for each picture coordinate; empty when there are none. */
  uvs: number[];
  /** For each corner of each triangle: which point, which normal, and which picture coordinate (-1 for none). */
  cornerPoints: Int32Array;
  cornerNormals: Int32Array;
  cornerUvs: Int32Array;
  /** For each triangle: which face it belongs to, and its style (-1 for none of its own). */
  faces: Int32Array;
  styles: Int32Array;
  /** Red, green, blue and opacity (0 to 255) for each corner; absent when the mesh has no colours of its own. */
  colors?: Uint8Array;
  /** How much of what the file gave the walk did not use: all zeros for a mesh read as it was written. */
  unread: { points: number; references: number; flags: number; normalBits: number; angles: number; styles: number };
}

type Vec = [number, number, number];
const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec, b: Vec): Vec => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mid = (a: Vec, b: Vec): Vec => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
const cross = (a: Vec, b: Vec): Vec => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: Vec, b: Vec): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const negate = (a: Vec): Vec => [-a[0], -a[1], -a[2]];
const scale = (a: Vec, by: number): Vec => [a[0] * by, a[1] * by, a[2] * by];
/** The smallest length a direction can be taken from (a float's precision, as the format has it). */
const TINY = 1.1920928955078125e-7;

const single = new DataView(new ArrayBuffer(4));
/**
 * The length of `a`, found the way the format lays down, by repeated
 * averaging from a single-precision first guess, and not by the machine's
 * square root. The two differ now and then in the last bit, and that matters:
 * where rounding has squeezed a triangle flat, which way it faces is decided
 * by such bits, and the reader must decide as the writer did. For the same
 * reason the sums here and below are kept in the order the format gives them.
 * -1 for a length that cannot be found.
 */
export function formatLength(a: Vec): number {
  const squared = Math.fround(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
  // The first guess: the square itself, with its exponent halved when it is above 1.
  single.setFloat32(0, squared);
  const bits = single.getUint32(0);
  const exponent = (bits >>> 23) & 0xff;
  if (exponent > 127) single.setUint32(0, ((bits & 0x807fffff) | ((((exponent - 127) >> 1) + 127) << 23)) >>> 0);
  let guess = single.getFloat32(0);
  for (let i = 0; i < 100; i++) {
    const next = (guess + squared / guess) / 2;
    if (next === guess) return next;
    guess = next;
  }
  return -1;
}

/** `a` at length 1, or null when it is too short to have a direction. */
function unit(a: Vec): Vec | null {
  const length = formatLength(a);
  return length >= TINY ? [a[0] / length, a[1] / length, a[2] / length] : null;
}

/** A direction square to `x`, by the format's fixed rule, for when a triangle gives none. */
function anySquare(x: Vec): Vec | null {
  const along = unit(x);
  if (!along) return null;
  return unit(cross(along, [0, 1, 0])) ?? unit(cross(along, [1, 0, 0]));
}

const HALF_PI = Math.PI / 2;
// The format's own short series for sine and cosine, so that normals come out as the writer worked them out.
function seriesCos(x: number): number {
  if (x > Math.PI / 4) return seriesSin(HALF_PI - x);
  return 1 - (x * x) / 2 + (x * x * x * x) / 24 - (x * x * x * x * x * x) / 720;
}
function seriesSin(x: number): number {
  if (x > Math.PI / 4) return seriesCos(HALF_PI - x);
  return x - (x * x * x) / 6 + (x * x * x * x * x) / 120 - (x * x * x * x * x * x * x) / 5040;
}

/** How far the angle between two directions is from a right angle; null when either has no length. */
function offSquare(a: Vec, b: Vec): number | null {
  const first = unit(a);
  const second = unit(b);
  if (!first || !second) return null;
  const cos = dot(first, second);
  if (cos > 1 - 1e-12 || cos < -1 + 1e-12) return HALF_PI;
  return Math.abs(Math.abs(Math.acos(cos)) - HALF_PI);
}

/**
 * A normal from its two angles, in the frame of the triangle it was stored
 * with: x along whichever side makes the corner nearest a right angle, z
 * square to the triangle (turned over when `flip`), y square to both.
 */
function normalFromAngles(p0: Vec, p1: Vec, p2: Vec, theta: number, phi: number, flip: boolean, flipX: boolean, flipY: boolean): Vec | null {
  const a = unit(sub(p1, p0));
  const b = a && unit(sub(p2, p0));
  const c = b && unit(sub(p2, p1));
  if (!a || !b || !c) return null;
  const first = offSquare(a, b);
  const second = first === null ? null : offSquare(c, negate(a));
  const third = second === null ? null : offSquare(negate(b), negate(c));
  if (first === null || second === null || third === null) return null;
  let x: Vec;
  let z: Vec | null;
  if (first < second && first < third) {
    x = a;
    z = unit(cross(a, b));
  } else if (second < third) {
    x = c;
    z = unit(cross(negate(c), a));
  } else {
    x = negate(b);
    z = unit(cross(b, c));
  }
  z ??= anySquare(x);
  if (!z) return null;
  if (flip) z = negate(z);
  let y = unit(cross(z, x));
  if (!y) return null;
  if (flipX) x = negate(x);
  if (flipY) y = negate(y);
  const cosTheta = seriesCos(theta);
  const sinTheta = seriesSin(theta);
  const cosPhi = seriesCos(phi);
  const sinPhi = seriesSin(phi);
  return unit(add(add(scale(x, cosTheta * cosPhi), scale(y, sinTheta * cosPhi)), scale(z, sinPhi)));
}

/** Walks a packed mesh out into triangles. Throws PrcDataError when its parts do not fit together. */
export function unpackTess(tess: PackedTess): PackedMesh {
  const nPoints = Math.floor(tess.points.length / 3);
  const nTriangles = tess.faces.length;
  if (nTriangles === 0) throw new PrcDataError("A packed mesh with no triangles");
  if (nPoints < 3) throw new PrcDataError("A packed mesh with too few points");
  if (tess.edges.length < nTriangles - 1) throw new PrcDataError("A packed mesh says too little about its triangles");
  if (tess.recalculate && tess.reversed.length < nTriangles) throw new PrcDataError("A packed mesh says too little about its triangles");
  const { tolerance, origin } = tess;

  const points = new Float64Array(nPoints * 3);
  let made = 0;
  const point = (i: number): Vec => [points[i * 3], points[i * 3 + 1], points[i * 3 + 2]];
  const stored = (i: number): Vec => [tess.points[i * 3] * tolerance, tess.points[i * 3 + 1] * tolerance, tess.points[i * 3 + 2] * tolerance];
  /** Adds the next given point, at `at`, and gives its place. */
  const make = (at: Vec): number => {
    if (made >= nPoints) throw new PrcDataError("A packed mesh has more corners than points");
    points.set(at, made * 3);
    return made++;
  };
  let nextReference = 0;
  const reference = (): number => {
    const i = tess.references[nextReference++];
    // A point can only repeat one already made.
    if (i === undefined || !Number.isInteger(i) || i < 0 || i >= made) throw new PrcDataError("A packed mesh repeats a point it has not given");
    return i;
  };
  let nextFlag = 0;
  const flag = (): boolean => {
    if (nextFlag >= tess.isReference.length) throw new PrcDataError("A packed mesh says too little about its points");
    return tess.isReference[nextFlag++];
  };

  /** The triangle being worked on, by its points, and which way it faces. */
  let tri: [number, number, number] = [0, 0, 0];
  let reversed = false;

  /** Starts the walk afresh with a triangle given whole, any of whose corners may be points seen before. */
  const seed = (): void => {
    const repeat = [flag(), flag(), flag()];
    const count = repeat.filter(Boolean).length;
    if (made + 3 - count > nPoints) throw new PrcDataError("A packed mesh has more corners than points");
    // A point that is not a repeat is given from the mesh's origin, or from the corners before it where those are new too.
    if (count === 0) {
      const a = make(add(stored(made), origin));
      const b = make(add(stored(made), point(a)));
      tri = [a, b, make(add(stored(made), mid(point(a), point(b))))];
    } else if (count === 1) {
      const known = reference();
      if (repeat[0]) {
        const b = make(add(stored(made), point(known)));
        tri = [known, b, make(add(stored(made), mid(point(known), point(b))))];
      } else if (repeat[1]) {
        const a = make(add(stored(made), origin));
        tri = [a, known, make(add(stored(made), mid(point(known), point(a))))];
      } else {
        const a = make(add(stored(made), origin));
        tri = [a, make(add(stored(made), point(a))), known];
      }
    } else if (count === 2) {
      const first = reference();
      const second = reference();
      if (!repeat[0]) tri = [make(add(stored(made), origin)), first, second];
      else if (!repeat[1]) tri = [first, make(add(point(first), stored(made))), second];
      else tri = [first, second, make(add(stored(made), mid(point(first), point(second))))];
    } else tri = [reference(), reference(), reference()];
    if (tri[0] > tri[1]) tri = [tri[1], tri[0], tri[2]];
  };

  // ---- Normals

  const normals: number[] = [];
  const normalAt = (i: number): Vec => [normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]];
  let triNormals: [number, number, number] = [0, 0, 0];
  let nextBit = 0;
  const bit = (): boolean => {
    if (nextBit >= tess.normalBits.length) throw new PrcDataError("A packed mesh says too little about its normals");
    return tess.normalBits[nextBit++];
  };
  let nextAngle = 0;
  const angleScale = HALF_PI / (2 ** tess.angleBits - 1);
  const readNormal = (flip: boolean, flipX: boolean, flipY: boolean): number => {
    if (nextAngle + 2 > tess.angles.length) throw new PrcDataError("A packed mesh says too little about its normals");
    const theta = tess.angles[nextAngle++] * angleScale;
    const phi = tess.angles[nextAngle++] * angleScale;
    const normal = normalFromAngles(point(tri[0]), point(tri[1]), point(tri[2]), theta, phi, flip, flipX, flipY) ?? [0, 0, 1];
    normals.push(...normal);
    return normals.length / 3 - 1;
  };
  /** For each point: undefined before it has a normal, a number when it has just the one, a list when it may have several. */
  const pointNormals: (number | number[] | undefined)[] = tess.recalculate ? [] : new Array<number | number[] | undefined>(nPoints);
  /** The normal of a corner at `vertex`: new, the point's only one, or one of its several. */
  const cornerNormal = (vertex: number): number => {
    const known = pointNormals[vertex];
    if (known === undefined) {
      const several = bit();
      const flip = bit();
      const flipX = bit();
      const normal = readNormal(flip, flipX, bit());
      pointNormals[vertex] = several ? [normal] : normal;
      return normal;
    }
    if (typeof known === "number") return known;
    if (bit()) {
      // One of those the point already has, counted back from the newest, its number given lowest bit first.
      let which = 0;
      for (let i = 0, n = bitsToStore(known.length - 1); i < n; i++) which += bit() ? 2 ** i : 0;
      return known[which >= known.length ? 0 : known.length - 1 - which];
    }
    const flip = bit();
    const flipX = bit();
    const normal = readNormal(flip, flipX, bit());
    known.push(normal);
    return normal;
  };
  const faceNormals = new Map<number, number>();
  /** Whether `normal` is on the side of the triangle its corners, in their order, turn anticlockwise about. */
  const turnsWith = (normal: Vec): boolean => {
    const [a, b, c] = [point(tri[0]), point(tri[1]), point(tri[2])];
    return dot(cross(sub(c, mid(a, b)), sub(b, a)), normal) < 0;
  };
  /** Finds the current triangle's normals, and from them which way it faces. */
  const triangleNormals = (k: number): void => {
    if (tess.recalculate) {
      reversed = tess.reversed[k];
      return;
    }
    const face = tess.faces[k];
    if (tess.planar[face]) {
      let normal = faceNormals.get(face);
      if (normal === undefined) {
        normal = cornerNormal(tri[0]);
        faceNormals.set(face, normal);
      }
      triNormals = [normal, normal, normal];
    } else triNormals = [cornerNormal(tri[0]), cornerNormal(tri[1]), cornerNormal(tri[2])];
    reversed = turnsWith(normalAt(triNormals[0]));
  };

  // ---- Picture coordinates: for each corner, a new pair or one its point already has.

  let uv = tess.uv && tess.uv.values.length >= 2 ? tess.uv : null;
  const cornerUvs = new Int32Array(nTriangles * 3).fill(-1);
  const pointUvs: number[][] = [];
  let nextUvBit = 0;
  let nextUvReference = 0;
  let nextUv = 0;
  const triangleUvs = (k: number): void => {
    if (!uv || (tess.uvOnFace && !tess.uvOnFace[tess.faces[k]])) return;
    for (let c = 0; c < 3; c++) {
      const vertex = tri[c];
      if (nextUvBit >= uv.bits.length * 8) return void (uv = null);
      const repeat = (uv.bits[nextUvBit >> 3] >> (nextUvBit & 7)) & 1;
      nextUvBit++;
      let pair: number | undefined;
      if (repeat) pair = pointUvs[vertex]?.[uv.references[nextUvReference++] ?? -1];
      else if (nextUv * 2 + 1 < uv.values.length) (pointUvs[vertex] ??= []).push((pair = nextUv++));
      if (pair === undefined) return void (uv = null);
      cornerUvs[k * 3 + c] = pair;
    }
  };

  // ---- Styles: one for each face, given when the face is first met, or one for each triangle of a face that says so.

  const styles = new Int32Array(nTriangles).fill(-1);
  const faceStyles = new Map<number, number>();
  let nextStyle = 0;
  const triangleStyle = (k: number): void => {
    const face = tess.faces[k];
    let style = 0;
    const take = (): number => {
      if (nextStyle >= tess.styles.length) throw new PrcDataError("A packed mesh says too little about its styles");
      return tess.styles[nextStyle++];
    };
    if (tess.styleEach?.[face]) style = take();
    else if (tess.styles.length === 1) style = tess.styles[0];
    else if (tess.styles.length > 1) {
      const known = faceStyles.get(face);
      if (known === undefined) faceStyles.set(face, (style = take()));
      else style = known;
    }
    styles[k] = style - 1;
  };

  // ---- The triangles as they come out

  const cornerPoints = new Int32Array(nTriangles * 3);
  const cornerNormals = new Int32Array(nTriangles * 3).fill(-1);
  const colored = tess.colors.length === nTriangles * 15;
  const colors = colored ? new Uint8Array(nTriangles * 12) : undefined;
  /** Finishes the current triangle, the `k`th: its normals, coordinates and style, and its corners in the order that makes it face outwards. */
  const finish = (k: number): void => {
    triangleNormals(k);
    triangleUvs(k);
    triangleStyle(k);
    const order = reversed ? [0, 1, 2] : [0, 2, 1];
    for (let c = 0; c < 3; c++) {
      cornerPoints[k * 3 + c] = tri[order[c]];
      if (!tess.recalculate) cornerNormals[k * 3 + c] = triNormals[order[c]];
      if (colors) {
        const from = (k * 3 + order[c]) * 5;
        colors.set([tess.colors[from + 1], tess.colors[from + 2], tess.colors[from + 3], tess.colors[from] ? tess.colors[from + 4] : 255], (k * 3 + c) * 4);
      }
    }
    if (order[1] === 2) {
      const swap = cornerUvs[k * 3 + 1];
      cornerUvs[k * 3 + 1] = cornerUvs[k * 3 + 2];
      cornerUvs[k * 3 + 2] = swap;
    }
  };

  // ---- The walk itself

  /** Edges waiting to be gone through: for each, its two points (the one made first, first) and the third point of the triangle it was left from. */
  const waiting: number[] = [];
  /** Edges the file says lead nowhere, each as its two points in one number. */
  const closed = new Set<number>();
  const key = (a: number, b: number): number => (a < b ? a * nPoints + b : b * nPoints + a);

  // The first triangle is always given whole, and its three flags are passed over.
  nextFlag = 3;
  {
    const a = make(add(stored(0), origin));
    const b = make(add(stored(1), point(a)));
    tri = [a, b, make(add(stored(2), mid(point(a), point(b))))];
  }
  finish(0);
  for (let k = 1; k < nTriangles; k++) {
    const status = tess.edges[k - 1];
    // Seen from outside with the first two corners as the base, the right edge runs from the second corner to the third, the left from the first.
    let left: [number, number, number] = [tri[0], tri[2], tri[1]];
    let right: [number, number, number] = [tri[1], tri[2], tri[0]];
    if (reversed) [left, right] = [right, left];
    if (left[0] > left[1]) left = [left[1], left[0], left[2]];
    if (right[0] > right[1]) right = [right[1], right[0], right[2]];
    const goRight = (status & 1) !== 0;
    const goLeft = (status & 2) !== 0;
    if (!goLeft) closed.add(key(left[0], left[1]));
    if (!goRight) closed.add(key(right[0], right[1]));
    // The left edge goes on last so that it is gone through first.
    if (goRight) waiting.push(...right);
    if (goLeft) waiting.push(...left);

    let through: [number, number, number] | null = null;
    while (waiting.length) {
      const far = waiting.pop()!;
      const second = waiting.pop()!;
      const first = waiting.pop()!;
      // An edge left waiting may since have been reached from its other side; one just put on has not.
      if ((goLeft || goRight) || !closed.has(key(first, second))) {
        through = [first, second, far];
        break;
      }
    }
    if (!through) seed();
    else {
      const [first, second, far] = through;
      let third: number;
      if (flag()) third = reference();
      else {
        // The new point is given in a frame on the edge: x along it, y in the plane of the triangle the edge was
        // left from and pointing back into that triangle, z square to both.
        const v0 = point(first);
        const v1 = point(second);
        const v3 = point(far);
        const centre = mid(v0, v1);
        const x = unit(sub(v0, v1));
        if (!x) throw new PrcDataError("A packed mesh has an edge of no length");
        let z = unit(cross(sub(v3, centre), x));
        let y = z && unit(cross(z, x));
        if (!z || !y) {
          // The triangle left behind has no area, so gives no plane: the format then takes a frame on the edge by a fixed rule.
          z = anySquare(x);
          y = z && unit(cross(z, x));
          if (!z || !y) throw new PrcDataError("A packed mesh has an edge of no length");
        }
        if (dot(y, sub(centre, v3)) > 0) {
          z = negate(z);
          y = negate(y);
        }
        if (made >= nPoints) throw new PrcDataError("A packed mesh has more corners than points");
        const [a, b, c] = stored(made);
        third = make(add(add(add(centre, scale(x, a)), scale(y, b)), scale(z, c)));
      }
      tri = [first, second, third];
    }
    finish(k);
  }

  // ---- With no normals in the file: flat ones, blended across every edge that is not sharp.

  let outNormals = cornerNormals;
  if (tess.recalculate) {
    const flat = new Float64Array(nTriangles * 3);
    const around: number[][] = [];
    for (let k = 0; k < nTriangles; k++) {
      const [a, b, c] = [point(cornerPoints[k * 3]), point(cornerPoints[k * 3 + 1]), point(cornerPoints[k * 3 + 2])];
      flat.set(unit(cross(sub(b, a), sub(c, a))) ?? [0, 0, 0], k * 3);
      for (let c2 = 0; c2 < 3; c2++) (around[cornerPoints[k * 3 + c2]] ??= []).push(k);
    }
    const limit = Math.cos((Math.min(180, Math.max(0, tess.crease || 0)) * Math.PI) / 180) - 1e-9;
    const seen = new Map<string, number>();
    outNormals = new Int32Array(nTriangles * 3);
    for (let k = 0; k < nTriangles; k++) {
      const mine: Vec = [flat[k * 3], flat[k * 3 + 1], flat[k * 3 + 2]];
      for (let c = 0; c < 3; c++) {
        const vertex = cornerPoints[k * 3 + c];
        let sum: Vec = [0, 0, 0];
        for (const other of around[vertex]) {
          const theirs: Vec = [flat[other * 3], flat[other * 3 + 1], flat[other * 3 + 2]];
          if (other === k || dot(mine, theirs) >= limit) sum = add(sum, theirs);
        }
        const normal = unit(sum) ?? mine;
        const name = `${vertex}/${Math.round(normal[0] * 1e4)}/${Math.round(normal[1] * 1e4)}/${Math.round(normal[2] * 1e4)}`;
        let index = seen.get(name);
        if (index === undefined) {
          normals.push(...normal);
          seen.set(name, (index = normals.length / 3 - 1));
        }
        outNormals[k * 3 + c] = index;
      }
    }
  }

  return {
    points,
    normals,
    uvs: uv ? uv.values : [],
    cornerPoints,
    cornerNormals: outNormals,
    cornerUvs: uv ? cornerUvs : cornerUvs.fill(-1),
    faces: Int32Array.from(tess.faces),
    styles,
    ...(colors ? { colors } : {}),
    unread: {
      points: nPoints - made,
      references: tess.references.length - nextReference,
      flags: tess.isReference.length - nextFlag,
      normalBits: tess.normalBits.length - nextBit,
      angles: tess.angles.length - nextAngle,
      styles: tess.styles.length === 1 ? 0 : tess.styles.length - nextStyle,
    },
  };
}
