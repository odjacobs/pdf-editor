/// PRC's tightly packed meshes: the readers of its packed numbers against
/// bits written out by hand, and the walk against small meshes packed by the
/// writer in model3d-prc-packer.ts. That writer packs only meshes with no
/// normals of their own; normals stored as angles are checked only against
/// real files, which are not kept in the repository.
import { describe, expect, it } from "vitest";
import { BitReader, PrcDataError } from "../src/model3d/prc-bits";
import { bitsToStore, formatLength, readCharacters, readFloat, readHuffman, readIndices, readIntegers, readPackedTess, readShorts, readSignedBits, readUnsignedBits, unpackTess } from "../src/model3d/prc-packed";
import { readPrc } from "../src/model3d/prc";
import { packTess, writeCharacters, writeHuffman, writeIndices, writeIntegers, type PackableMesh } from "./model3d-prc-packer";
import { BitWriter, writePrc, type PrcItem, type PrcModel } from "./model3d-prc-writer";

/** A reader over bits written as text, highest bit of each byte first, as the file has them. */
function bitsOf(text: string): BitReader {
  const bits = text.replace(/[^01]/g, "");
  const bytes = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) if (bits[i] === "1") bytes[i >> 3] |= 0x80 >> (i & 7);
  return new BitReader(bytes);
}

/** A whole number as PRC writes it: a 1 before each of its bytes, lowest byte first, then a 0. */
const uint = (value: number): string => (value === 0 ? "0" : `1${(value % 256).toString(2).padStart(8, "0")}${uint(Math.floor(value / 256))}`);
const byte = (value: number): string => value.toString(2).padStart(8, "0");

/**
 * Huffman-coded data as the file has it, from its bits in the order they are
 * read: they fill each byte from its lowest bit, and the bytes make up whole
 * 32-bit words, followed by how many bits of the last word are used.
 */
function huffmanBits(read: string): string {
  const bits = read.replace(/[^01]/g, "");
  const words = Math.ceil(bits.length / 32);
  let out = "";
  for (let at = 0; at < words * 32; at += 8) out += [...bits.slice(at, at + 8).padEnd(8, "0")].reverse().join("");
  return out + uint(bits.length - (words - 1) * 32);
}

/** How many 32-bit words Huffman-coded data of these bits takes. */
const wordsOf = (read: string): number => Math.ceil(read.replace(/[^01]/g, "").length / 32);

/** A field of Huffman data: a number in `count` bits, lowest first. */
const low = (value: number, count: number): string => [...value.toString(2).padStart(count, "0")].reverse().join("");

describe("PRC's packed numbers", () => {
  it("counts the bits the format gives a number", () => {
    // One more than a number needs from 3 on, wherever it is not just above a power of two.
    expect([0, 1, 2, 3, 4, 5, 8, 9, 255, 256, 257].map(bitsToStore)).toEqual([1, 1, 2, 3, 3, 4, 4, 5, 9, 9, 10]);
  });

  it("reads numbers of a given width, with and without a sign", () => {
    const r = bitsOf("101 0000 1 0110 0 0110 1 0");
    expect(readUnsignedBits(r, 3)).toBe(5);
    expect(readUnsignedBits(r, 4)).toBe(0);
    // The first bit is the sign; the rest are the size.
    expect(readSignedBits(r, 5)).toBe(-6);
    expect(readSignedBits(r, 5)).toBe(6);
    // A width of one is the sign alone: the number is nought.
    expect(readSignedBits(r, 1)).toBe(-0);
    expect(readSignedBits(r, 1)).toBe(0);
    expect(() => readUnsignedBits(r, 33)).toThrow(PrcDataError);
  });

  it("reads a float from its four bytes, lowest first", () => {
    // 1.5 is 0x3fc00000, and -2 is 0xc0000000.
    const r = bitsOf(byte(0) + byte(0) + byte(0xc0) + byte(0x3f) + byte(0) + byte(0) + byte(0) + byte(0xc0));
    expect(readFloat(r)).toBe(1.5);
    expect(readFloat(r)).toBe(-2);
  });

  // A code of three values, two bits wide: 1 is "0", 3 is "10", 0 is "11".
  const table = [low(3, 3), low(2, 8), low(1, 2), low(1, 2), "0", low(3, 2), low(2, 2), low(2, 2), low(0, 2), low(2, 2), low(3, 2)].join(" ");

  it("reads Huffman-coded numbers", () => {
    // Five values, then their codes: 1, 3, 0, 1, 3.
    const data = `${table} ${low(5, 32)} 0 10 11 0 10`;
    expect(readHuffman(bitsOf(huffmanBits(data)), 2, wordsOf(data))).toEqual([1, 3, 0, 1, 3]);
    // Enough values to run into a fourth word.
    const many = Array.from({ length: 40 }, (_, i) => [1, 3, 0][(i * i) % 3]);
    const codes = many.map((v) => ["11", "0", "", "10"][v]).join(" ");
    const long = `${table} ${low(40, 32)} ${codes}`;
    expect(wordsOf(long)).toBe(4);
    expect(readHuffman(bitsOf(huffmanBits(long)), 2, wordsOf(long))).toEqual(many);
  });

  it("refuses Huffman-coded numbers that are damaged", () => {
    // The values run past the end of the data.
    const short = `${table} ${low(5, 32)} 0 10 11`;
    expect(() => readHuffman(bitsOf(huffmanBits(short)), 2, wordsOf(short))).toThrow(PrcDataError);
    // More words are claimed than the file has.
    expect(() => readHuffman(bitsOf(huffmanBits(`${table} ${low(1, 32)} 0`)), 2, 9)).toThrow(PrcDataError);
    // A table with no values, and one whose codes clash (two the same).
    expect(() => readHuffman(bitsOf(huffmanBits(`${low(0, 3)} ${low(2, 8)} ${low(0, 32)}`)), 2, 2)).toThrow(PrcDataError);
    const clash = [low(2, 3), low(2, 8), low(1, 2), low(1, 2), "0", low(3, 2), low(2, 2), low(1, 2), low(1, 32), "0"].join(" ");
    expect(() => readHuffman(bitsOf(huffmanBits(clash)), 2, wordsOf(clash))).toThrow(PrcDataError);
  });

  it("reads arrays of small numbers, a byte each or Huffman-coded", () => {
    // Not coded: a 0, the count, the bytes.
    expect(readCharacters(bitsOf(`0 ${uint(3)} ${byte(2)} ${byte(0)} ${byte(3)}`), 2)).toEqual([2, 0, 3]);
    // Coded: a 1, how many words, the words.
    const coded = `${table} ${low(3, 32)} 11 0 10`;
    expect(readCharacters(bitsOf(`1 ${uint(wordsOf(coded))} ${huffmanBits(coded)}`), 2)).toEqual([0, 1, 3]);
    // Where the format leaves the first bit out, the caller says which.
    expect(readCharacters(bitsOf(`${uint(2)} ${byte(1)} ${byte(1)}`), 2, false)).toEqual([1, 1]);
    expect(readCharacters(bitsOf(`0 ${uint(0)}`), 2)).toEqual([]);
    expect(() => readCharacters(bitsOf(`0 ${uint(200)} ${byte(1)}`), 2)).toThrow(PrcDataError);
  });

  it("reads arrays of 16-bit numbers", () => {
    expect(readShorts(bitsOf(`0 ${uint(2)} ${byte(0x34)} ${byte(0x12)} ${byte(7)} ${byte(0)}`), 16)).toEqual([0x1234, 7]);
    expect(readShorts(bitsOf(`0 ${uint(0)}`), 16)).toEqual([]);
  });

  it("reads whole numbers of either sign, each in its own width", () => {
    // Widths 4, 1 and 3; then -5, 0 and 3.
    const r = bitsOf(`0 ${uint(3)} ${byte(4)} ${byte(1)} ${byte(3)} 1101 0 011`);
    expect(readIntegers(r).map((v) => v + 0)).toEqual([-5, 0, 3]);
  });

  it("reads rising numbers from their steps", () => {
    // Steps +2 (width 3), +1 (width 2: the width falls by one, written as 63), -3 (width 3: it rises by one).
    const r = bitsOf(`0 ${uint(3)} ${byte(3)} ${byte(63)} ${byte(1)} 010 01 111`);
    expect(readIndices(r)).toEqual([2, 3, 0]);
  });

  it("writes what it reads", () => {
    const w = new BitWriter();
    const small = [0, 3, 1, 1, 2, 0, 3, 3, 3, 1];
    const wide = [0, -1, 1, 250, -4096, 77, 0, 123456, -3];
    const rising = [0, 0, 1, 1, 2, 5, 5, 4, 30, 31, 0];
    writeCharacters(w, small, 2, false);
    writeCharacters(w, small, 2, true);
    writeIntegers(w, wide, false);
    writeIntegers(w, wide, true);
    writeIndices(w, rising, false);
    writeIndices(w, rising, true);
    writeIndices(w, rising, true, false);
    writeHuffman(w, [7, 7, 9, 200, 9, 7], 8, new Map([[7, "0"], [9, "10"], [200, "110"]]));
    const r = new BitReader(w.raw());
    expect(readCharacters(r, 2)).toEqual(small);
    expect(readCharacters(r, 2)).toEqual(small);
    expect(readIntegers(r).map((v) => v + 0)).toEqual(wide);
    expect(readIntegers(r).map((v) => v + 0)).toEqual(wide);
    expect(readIndices(r)).toEqual(rising);
    expect(readIndices(r)).toEqual(rising);
    expect(readIndices(r, true)).toEqual(rising);
    expect(readHuffman(r, 8, r.uint())).toEqual([7, 7, 9, 200, 9, 7]);
  });

  it("finds lengths as the format does, within a hair of the square root", () => {
    expect(formatLength([3, 4, 0])).toBeCloseTo(5, 12);
    expect(formatLength([0, 0, 0])).toBeLessThan(1e-6);
    let seed = 7;
    const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    for (let i = 0; i < 200; i++) {
      const size = 10 ** (random() * 12 - 6);
      const v: [number, number, number] = [(random() - 0.5) * size, (random() - 0.5) * size, (random() - 0.5) * size];
      const real = Math.hypot(...v);
      // The format squares in single precision, so the length is good to about seven figures.
      expect(Math.abs(formatLength(v) - real) / real).toBeLessThan(1e-6);
    }
  });
});

type Vec = [number, number, number];

/** A solid with eight faces: six points, every one shared by four triangles, so that most third corners are points seen before. */
const octahedron = (): PackableMesh => ({
  points: [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1.25, 0],
    [0, -1.25, 0],
    [0, 0, 1.5],
    [0, 0, -1.5],
  ],
  triangles: [
    [0, 2, 4],
    [2, 1, 4],
    [1, 3, 4],
    [3, 0, 4],
    [2, 0, 5],
    [1, 2, 5],
    [3, 1, 5],
    [0, 3, 5],
  ],
  tolerance: 0.001,
});

/** A sheet of `n` by `n` squares, bent, each cut in two: an open mesh in which most third corners are new points. */
function sheet(n: number): PackableMesh {
  const points: Vec[] = [];
  const triangles: [number, number, number][] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) points.push([i * 1.1 + 20, j * 0.9 - 7, Math.sin(i * 0.7) * 0.8 + j * j * 0.05]);
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i;
      triangles.push([a, a + 1, a + n + 2], [a, a + n + 2, a + n + 1]);
    }
  return { points, triangles, tolerance: 0.0005, origin: [20, -7, 0] };
}

/** The triangles of a mesh as text, each from its lowest point so that the same triangle reads the same however it is turned. */
const named = (triangles: number[][]): string[] =>
  triangles
    .map((t) => {
      const at = t.indexOf(Math.min(...t));
      return [t[at], t[(at + 1) % 3], t[(at + 2) % 3]].join();
    })
    .sort();

describe("PRC's packed meshes", () => {
  const cases: [string, PackableMesh][] = [
    ["a closed solid", octahedron()],
    ["a closed solid, Huffman-coded", { ...octahedron(), huffman: true }],
    ["an open sheet", sheet(4)],
    ["an open sheet, Huffman-coded", { ...sheet(5), huffman: true }],
  ];
  for (const [name, mesh] of cases)
    it(`walks ${name} back out: every point, every triangle, facing as it did`, () => {
      const w = new BitWriter();
      const { pointOrder } = packTess(w, mesh);
      const r = new BitReader(w.raw());
      const got = unpackTess(readPackedTess(r));
      // Nothing of what was written is left over.
      expect(got.unread).toEqual({ points: 0, references: 0, flags: 0, normalBits: 0, angles: 0, styles: 0 });
      expect(r.bitsLeft).toBeLessThan(8);
      expect(got.points.length).toBe(mesh.points.length * 3);
      pointOrder.forEach((original, i) => {
        for (let c = 0; c < 3; c++) expect(Math.abs(got.points[i * 3 + c] - mesh.points[original][c])).toBeLessThan(mesh.tolerance);
      });
      const triangles: number[][] = [];
      for (let k = 0; k < got.cornerPoints.length; k += 3) triangles.push([...got.cornerPoints.subarray(k, k + 3)].map((p) => pointOrder[p]));
      expect(named(triangles)).toEqual(named(mesh.triangles));
    });

  it("gives each triangle a normal on its outer side, shared across edges that are not sharp", () => {
    const mesh = { ...sheet(4), crease: 60 };
    const w = new BitWriter();
    packTess(w, mesh);
    const got = unpackTess(readPackedTess(new BitReader(w.raw())));
    const at = (i: number): Vec => [got.points[i * 3], got.points[i * 3 + 1], got.points[i * 3 + 2]];
    for (let k = 0; k < got.cornerPoints.length; k += 3) {
      const [a, b, c] = [at(got.cornerPoints[k]), at(got.cornerPoints[k + 1]), at(got.cornerPoints[k + 2])];
      const u = b.map((v, i) => v - a[i]);
      const v = c.map((x, i) => x - a[i]);
      const facing = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      // The sheet was written facing up.
      expect(facing[2]).toBeGreaterThan(0);
      for (let c2 = 0; c2 < 3; c2++) {
        const n = got.cornerNormals[k + c2];
        const normal = [got.normals[n * 3], got.normals[n * 3 + 1], got.normals[n * 3 + 2]];
        expect(Math.hypot(...normal)).toBeCloseTo(1, 6);
        expect(normal[0] * facing[0] + normal[1] * facing[1] + normal[2] * facing[2]).toBeGreaterThan(0);
      }
    }
    // A gently bent sheet is smooth: far fewer normals than corners.
    expect(got.normals.length / 3).toBeLessThan(got.cornerPoints.length / 2);
    // The solid's edges are all sharp at its angle: every triangle keeps its own flat normal.
    const solid = new BitWriter();
    packTess(solid, { ...octahedron(), crease: 30 });
    const flat = unpackTess(readPackedTess(new BitReader(solid.raw())));
    for (let k = 0; k < flat.cornerPoints.length; k += 3) {
      const [n0, n1, n2] = [0, 1, 2].map((c) => [...flat.normals.slice(flat.cornerNormals[k + c] * 3, flat.cornerNormals[k + c] * 3 + 3)]);
      expect(n1).toEqual(n0);
      expect(n2).toEqual(n0);
    }
  });

  it("refuses a mesh whose parts do not fit together", () => {
    const w = new BitWriter();
    packTess(w, octahedron());
    const tess = readPackedTess(new BitReader(w.raw()));
    expect(() => unpackTess({ ...tess, references: tess.references.map(() => 99) })).toThrow(PrcDataError);
    expect(() => unpackTess({ ...tess, isReference: tess.isReference.slice(0, 5) })).toThrow(PrcDataError);
    expect(() => unpackTess({ ...tess, points: tess.points.slice(0, 9) })).toThrow(PrcDataError);
    expect(() => unpackTess({ ...tess, edges: [] })).toThrow(PrcDataError);
    expect(() => unpackTess({ ...tess, faces: [] })).toThrow(PrcDataError);
  });

  const RED: Vec = [1, 0, 0];
  const GREEN: Vec = [0, 1, 0];
  const BLUE: Vec = [0, 0, 1];
  /** A file with a packed solid whose top half is one face and bottom half another, and a packed sheet. */
  function model(): { model: PrcModel; solid: PrcItem; sheet: PrcItem } {
    const solid: PrcItem = { type: "polyBrep", name: "Solid", tess: 0 };
    const flat: PrcItem = { type: "polyBrep", name: "Sheet", tess: 1, style: 2 };
    return {
      solid,
      sheet: flat,
      model: {
        colors: [RED, GREEN, BLUE],
        styles: [{ color: 0 }, { color: 1 }, { color: 2 }],
        tess: [
          { kind: "walked", mesh: { ...octahedron(), faces: [0, 0, 0, 0, 1, 1, 1, 1], styles: [0, 1] } },
          { kind: "walked", mesh: sheet(3) },
        ],
        parts: [{ name: "Part", items: [solid, flat] }],
        products: [{ name: "Top", part: 0 }],
      },
    };
  }
  const colorsOf = (bytes: Uint8Array, name: string): number[][] => {
    const scene = readPrc(bytes);
    const node = scene.nodes.find((n) => n.name === name)!;
    const mesh = scene.meshes[node.mesh!];
    return mesh.groups.map((g) => [...scene.materials[g.material].diffuse, g.count / 3]);
  };

  it("draws a file's packed meshes, each face in its style", () => {
    const { model: m } = model();
    const scene = readPrc(writePrc(m));
    expect(scene.notes).toEqual([]);
    const solid = scene.meshes[scene.nodes.find((n) => n.name === "Solid")!.mesh!];
    expect(solid.kind).toBe("triangles");
    expect(solid.indices.length).toBe(24);
    expect(solid.normals).toBeDefined();
    // Four triangles red and four green.
    expect(colorsOf(writePrc(m), "Solid").sort()).toEqual([[...GREEN, 4], [...RED, 4]].sort());
    // The sheet has no styles of its own, and takes its item's.
    expect(colorsOf(writePrc(m), "Sheet")).toEqual([[...BLUE, 18]]);
  });

  it("shows a thing in the style an assembly gives it", () => {
    const { model: m, sheet: flat } = model();
    m.products[0].restyle = [{ item: flat, style: 0 }];
    expect(colorsOf(writePrc(m), "Sheet")).toEqual([[...RED, 18]]);
    // The solid's faces keep their own styles: the assembly says nothing of it.
    expect(colorsOf(writePrc(m), "Solid").length).toBe(2);
    // An assembly can hide a thing too.
    m.products[0].restyle = [{ item: flat, style: 0, hidden: true }];
    const scene = readPrc(writePrc(m));
    expect(scene.nodes.find((n) => n.name === "Sheet")!.visible).toBe(false);
    expect(scene.nodes.find((n) => n.name === "Solid")!.visible).toBe(true);
    // Hiding a thing without naming a style leaves it the style it had.
    m.products[0].restyle = [{ item: flat, style: -1, hidden: true }];
    expect(readPrc(writePrc(m)).nodes.find((n) => n.name === "Sheet")!.visible).toBe(false);
    expect(colorsOf(writePrc(m), "Sheet")).toEqual([[...BLUE, 18]]);
  });

  it("places a copy that says nothing of its place where its original is", () => {
    const { model: m } = model();
    m.products = [
      { name: "Original", part: 0, placing: { origin: [5, 0, 0], scale: 2 } },
      { name: "Copy", prototype: 0 },
      { name: "Moved copy", prototype: 0, placing: { origin: [0, 9, 0] } },
      { name: "Top", sons: [0, 1, 2] },
    ];
    const scene = readPrc(writePrc(m));
    const matrix = (name: string) => scene.nodes.find((n) => n.name === name)!.matrix;
    expect(matrix("Copy")).toEqual(matrix("Original"));
    expect(matrix("Original").slice(12, 15)).toEqual([5, 0, 0]);
    expect(matrix("Original")[0]).toBe(2);
    expect(matrix("Moved copy").slice(12, 15)).toEqual([0, 9, 0]);
    expect(matrix("Moved copy")[0]).toBe(1);
    // Each of the three shows the part's two meshes.
    expect(scene.nodes.filter((n) => n.name === "Solid").length).toBe(3);
  });
});
