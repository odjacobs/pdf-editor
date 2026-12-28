/// The PRC reader, against files of known shape made by the small writer in
/// model3d-prc-writer.ts, and its parts (the bit stream, PRC's short form of
/// numbers, unpacking) on their own.
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { BitReader } from "../src/model3d/prc-bits";
import { inflateZlib } from "../src/model3d/prc-inflate";
import { PRC_UNREADABLE, prcContents, readPrc } from "../src/model3d/prc";
import { ModelError, sceneBox, worldMatrices, transformPoint, type Mesh, type Scene } from "../src/model3d/scene";
import { BitWriter, writePrc, type PrcModel, type PrcTess } from "./model3d-prc-writer";

/** Numbers that repeat from a seed, so that a failure can be had again. */
function random(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

describe("PRC bit streams", () => {
  it("reads back whole numbers, text and bits", () => {
    const w = new BitWriter();
    const uints = [0, 1, 127, 128, 255, 256, 65535, 65536, 8137, 0x33595341, 0xffffffff];
    const ints = [0, 1, -1, 127, 128, -128, -129, 32767, -32768, 65536, -65537, 2147483647, -2147483648];
    w.bit(1).bit(0);
    for (const n of uints) w.uint(n);
    for (const n of ints) w.int(n);
    w.string("").string("Wheel").string("Größe 5 µm").bits(5, 3).byte(200);
    const r = new BitReader(w.raw());
    expect([r.bit(), r.bit()]).toEqual([true, false]);
    expect(uints.map(() => r.uint())).toEqual(uints);
    expect(ints.map(() => r.int())).toEqual(ints);
    expect([r.string(), r.string(), r.string()]).toEqual(["", "Wheel", "Größe 5 µm"]);
    expect([r.bits(3), r.byte()]).toEqual([5, 200]);
  });

  it("reads back doubles in PRC's short form, to the last bit", () => {
    const view = new DataView(new ArrayBuffer(8));
    const fromBits = (upper: number, lower: number) => {
      view.setUint32(0, upper);
      view.setUint32(4, lower);
      return view.getFloat64(0);
    };
    const values = [
      0, 1, -1, 0.5, -0.5, 2, 0.001, 0.002, 360, 180, 1000, Math.PI, 2 * Math.PI, -Math.E, 0.1, 1 / 3, 1e-300, -1e300, 5e-324, 123456.789, 255 / 256, 1.5, 3, 1e-7, 1228, 1195,
      // Fractions whose bytes repeat, which the form writes as "the same as a few back".
      fromBits(0x3ff01010, 0x10101010),
      fromBits(0x3ff12345, 0x12345123),
      fromBits(0x3ffabab0, 0xabababab),
      fromBits(0x40001111, 0x11111122),
      fromBits(0x4000ff00, 0xff00ff00),
      fromBits(0x3ff00000, 0x00000001),
      fromBits(0x3ff00000, 0x00010000),
      fromBits(0x3ff80000, 0x00000000),
      fromBits(0x3ff55555, 0x55555555),
      fromBits(0xbff55500, 0x00000000),
      fromBits(0x3ff00012, 0x12000000),
      Infinity,
      -Infinity,
    ];
    const next = random(7);
    for (let i = 0; i < 3000; i++) {
      const pick = next();
      if (pick < 0.3) values.push((next() - 0.5) * 2 ** Math.floor(next() * 80 - 40));
      else if (pick < 0.6) values.push(Math.round((next() - 0.5) * 1e6) / 1000);
      else values.push(fromBits(Math.floor(next() * 2 ** 32) & 0xffefffff, [0, 0xffffffff, 0x12121212, Math.floor(next() * 2 ** 32)][Math.floor(next() * 4)]));
    }
    const w = new BitWriter();
    for (const v of values) w.double(v);
    const r = new BitReader(w.raw());
    for (const v of values) expect(Object.is(r.double(), v === 0 ? 0 : v), String(v)).toBe(true);
    // The common values take a handful of bits, which is the point of the form.
    expect(new BitWriter().double(0).double(1).double(0).raw().length).toBe(2);
  });

  it("reads NaN", () => {
    const r = new BitReader(new BitWriter().double(NaN).raw());
    expect(Number.isNaN(r.double())).toBe(true);
  });
});

describe("unpacking zlib data", () => {
  it("gives what Node's zlib packed, at every level", () => {
    const next = random(3);
    const noise = Uint8Array.from({ length: 70_000 }, () => Math.floor(next() * 256));
    const text = new TextEncoder().encode("the tree of assemblies and parts, ".repeat(4000));
    const mixed = Uint8Array.from({ length: 50_000 }, (_, i) => (i % 97 < 60 ? i % 7 : Math.floor(next() * 256)));
    for (const data of [new Uint8Array(0), Uint8Array.of(42), noise, text, mixed]) {
      for (const level of [0, 1, 6, 9]) {
        const packed = new Uint8Array(zlib.deflateSync(data, { level }));
        const got = inflateZlib(packed);
        expect(got.bytes.length).toBe(data.length);
        expect(Buffer.from(got.bytes).equals(Buffer.from(data))).toBe(true);
        expect(got.end).toBe(packed.length);
      }
    }
    // A short text is packed with the fixed codes.
    const short = new Uint8Array(zlib.deflateSync(Buffer.from("PRC PRC PRC"), { strategy: zlib.constants.Z_FIXED }));
    expect(Buffer.from(inflateZlib(short).bytes).toString()).toBe("PRC PRC PRC");
  });

  it("finds the end of one stream when another follows, and refuses damage", () => {
    const a = new Uint8Array(zlib.deflateSync(Buffer.from("first section")));
    const b = new Uint8Array(zlib.deflateSync(Buffer.from("second section")));
    const both = new Uint8Array([...a, ...b]);
    const first = inflateZlib(both);
    expect(Buffer.from(first.bytes).toString()).toBe("first section");
    expect(Buffer.from(inflateZlib(both, first.end).bytes).toString()).toBe("second section");
    expect(() => inflateZlib(a.subarray(0, a.length - 6))).toThrow();
    expect(() => inflateZlib(Uint8Array.of(1, 2, 3, 4))).toThrow();
  });
});

// ---- A cube, stored every way a mesh's triangles can be -------------------------------

/** The cube's corners (±1) and its six sides, each as its outward direction and four corners going round anticlockwise seen from outside. */
const CORNERS = [
  [-1, -1, -1],
  [1, -1, -1],
  [1, 1, -1],
  [-1, 1, -1],
  [-1, -1, 1],
  [1, -1, 1],
  [1, 1, 1],
  [-1, 1, 1],
];
const SIDES: { normal: number[]; corners: number[] }[] = [
  { normal: [0, 0, -1], corners: [0, 3, 2, 1] },
  { normal: [0, 0, 1], corners: [4, 5, 6, 7] },
  { normal: [0, -1, 0], corners: [0, 1, 5, 4] },
  { normal: [0, 1, 0], corners: [2, 3, 7, 6] },
  { normal: [-1, 0, 0], corners: [0, 4, 7, 3] },
  { normal: [1, 0, 0], corners: [1, 2, 6, 5] },
];
const SINGLE = 0x40000000;

/**
 * The cube as one mesh of three faces: the first two sides as loose
 * triangles in style 0; the next two as a fan and a strip with no style of
 * their own; the last two as triangles and a fan with one normal each,
 * styled one by one (1, 1, then 0).
 */
function cubeTess(withNormals = true): PrcTess {
  const index: number[] = [];
  const corner = (side: number, c: number) => {
    if (withNormals) index.push(side * 3);
    index.push(SIDES[side].corners[c] * 3);
  };
  const faces = [];
  let start = 0;
  for (const side of [0, 1]) for (const c of [0, 1, 2, 0, 2, 3]) corner(side, c);
  faces.push({ styles: [0], used: 0x02, start, sizes: [4] });
  start = index.length;
  for (const c of [0, 1, 2, 3]) corner(2, c);
  // A strip visits the corners in a zigzag.
  for (const c of [0, 1, 3, 2]) corner(3, c);
  faces.push({ styles: [], used: 0x04 | 0x08, start, sizes: [1, 4, 1, 4] });
  start = index.length;
  for (const triangle of [
    [0, 1, 2],
    [0, 2, 3],
  ]) {
    if (withNormals) index.push(4 * 3);
    for (const c of triangle) index.push(SIDES[4].corners[c] * 3);
  }
  if (withNormals) index.push(5 * 3);
  for (const c of [0, 1, 2, 3]) index.push(SIDES[5].corners[c] * 3);
  faces.push({ styles: [1, 1, 0], used: 0x20 | 0x40, start, sizes: [2, 1, 4 | SINGLE] });
  return { kind: "faces", points: CORNERS.flat(), normals: withNormals ? SIDES.flatMap((s) => s.normal) : [], index, faces };
}

const RED: [number, number, number] = [1, 0, 0];
const BLUE: [number, number, number] = [0, 0, 1];
const GREEN: [number, number, number] = [0, 0.5, 0];
const WHITE: [number, number, number] = [1, 1, 1];

function carModel(): PrcModel {
  return {
    colors: [RED, BLUE, GREEN, WHITE, [0.1, 0.1, 0.1]],
    materials: [{ name: "Paint", ambient: 4, diffuse: 2, emissive: 4, specular: 3, shininess: 0.25, alpha: 0.5 }],
    // Style 0 is plain red, 1 plain blue and half clear, 2 the green paint.
    styles: [{ color: 0 }, { color: 1, transparency: 128 }, { material: 0 }],
    systems: [[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 3, 1]],
    tess: [cubeTess(), { kind: "wire", points: [0, 0, 0, 1, 0, 0, 1, 1, 0, 5, 5, 5, 6, 5, 5], index: [3 | 0x10000000, 0, 3, 6, 2, 9, 12] }],
    parts: [
      {
        name: "Wheel part",
        items: [
          { type: "polyBrep", name: "Cube", tess: 0, style: 2 },
          {
            type: "set",
            name: "Extras",
            system: 0,
            children: [
              { type: "polyWire", name: "Edge", tess: 1, style: 1 },
              { type: "pointSet", name: "Dots", points: [0, 0, 0, 0, 0, 9], hidden: true },
            ],
          },
          { type: "brep", name: "Exact" },
        ],
      },
    ],
    products: [
      // Moved 10 along x and turned a quarter turn about z.
      { name: "Left wheel", part: 0, placing: { origin: [10, 0, 0], x: [0, 1, 0], y: [-1, 0, 0] } },
      { name: "Right wheel", prototype: 0, placing: { matrix: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 5, 0, 1] }, style: 0 },
      { name: "Car", sons: [0, 1], markup: true },
    ],
  };
}

const triangles = (mesh: Mesh) => {
  const out: { points: number[][]; normals: number[][]; material: number }[] = [];
  for (const group of mesh.groups)
    for (let i = group.start; i < group.start + group.count; i += 3) {
      const at = [0, 1, 2].map((k) => mesh.indices[i + k]);
      out.push({
        points: at.map((v) => [...mesh.positions.subarray(v * 3, v * 3 + 3)]),
        normals: mesh.normals ? at.map((v) => [...mesh.normals!.subarray(v * 3, v * 3 + 3)]) : [],
        material: group.material,
      });
    }
  return out;
};
/** The direction a triangle faces, from the order of its corners. */
const facing = ([a, b, c]: number[][]) => {
  const u = b.map((v, i) => v - a[i]);
  const w = c.map((v, i) => v - a[i]);
  return [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]].map((v) => Math.sign(Math.round(v)) + 0);
};
const node = (scene: Scene, name: string, nth = 0) => {
  const found = scene.nodes.map((n, i) => ({ ...n, index: i })).filter((n) => n.name === name)[nth];
  if (!found) throw new Error(`No node named ${name}`);
  return found;
};

describe("readPrc", () => {
  const scene = readPrc(writePrc(carModel()));

  it("reads the tree: assemblies, parts, their names, and what starts hidden", () => {
    expect(scene.nodes.map((n) => `${n.parent}:${n.kind}:${n.name}`)).toEqual([
      "-1:group:Car",
      "0:group:Left wheel",
      "1:model:Cube",
      "1:group:Extras",
      "3:model:Edge",
      "3:model:Dots",
      "0:group:Right wheel",
      "6:model:Cube",
      "6:group:Extras",
      "8:model:Edge",
      "8:model:Dots",
    ]);
    expect(scene.nodes.filter((n) => !n.visible).map((n) => n.name)).toEqual(["Dots", "Dots"]);
    // A parent always comes before its children.
    scene.nodes.forEach((n, i) => expect(n.parent).toBeLessThan(i));
  });

  it("reads the placing of each assembly and part", () => {
    const world = worldMatrices(scene);
    // Left wheel: a quarter turn about z, then 10 along x.
    expect(transformPoint(world[node(scene, "Cube").index], 1, 0, 0)).toEqual([10, 1, 0]);
    expect(transformPoint(world[node(scene, "Cube").index], 0, 1, 2)).toEqual([9, 0, 2]);
    // Right wheel: doubled, and 5 along y; its extras sit 3 up in the part's own space.
    expect(transformPoint(world[node(scene, "Cube", 1).index], 1, 1, 1)).toEqual([2, 7, 2]);
    expect(transformPoint(world[node(scene, "Edge", 1).index], 0, 0, 0)).toEqual([0, 5, 6]);
    expect(sceneBox(scene)).toEqual({ min: [-2, -1, -2], max: [12, 15, 24] });
  });

  it("reads a mesh stored as triangles, fans and strips, with its normals", () => {
    const mesh = scene.meshes[node(scene, "Cube").mesh!];
    expect(mesh.kind).toBe("triangles");
    expect(mesh.indices.length).toBe(36);
    // Four corners on each of six sides, each with that side's normal.
    expect(mesh.positions.length / 3).toBe(24);
    const all = triangles(mesh);
    expect(all.length).toBe(12);
    const perSide = new Map<string, number>();
    for (const triangle of all) {
      const direction = facing(triangle.points);
      // Every corner carries the normal of its side, and the corners go round the way the normal says.
      for (const normal of triangle.normals) expect(normal).toEqual(direction);
      const side = SIDES.find((s) => s.normal.join() === direction.join())!;
      for (const point of triangle.points) expect(side.corners.some((c) => CORNERS[c].join() === point.join())).toBe(true);
      perSide.set(direction.join(), (perSide.get(direction.join()) ?? 0) + 1);
    }
    expect([...perSide.values()]).toEqual([2, 2, 2, 2, 2, 2]);
  });

  it("reads colours and materials, face by face", () => {
    const mesh = scene.meshes[node(scene, "Cube").mesh!];
    const sideMaterial = new Map(triangles(mesh).map((t) => [facing(t.points).join(), scene.materials[t.material]]));
    const red = sideMaterial.get("0,0,-1")!;
    expect(red).toMatchObject({ diffuse: RED, opacity: 1, lit: true });
    expect(sideMaterial.get("0,0,1")).toBe(red);
    // The middle face has no style of its own: it takes the green paint of the thing that shows it.
    const paint = sideMaterial.get("0,-1,0")!;
    expect(paint).toMatchObject({ name: "Paint", diffuse: GREEN, specular: WHITE, ambient: [0.1, 0.1, 0.1], shininess: 0.25, opacity: 0.5 });
    expect(sideMaterial.get("0,1,0")).toBe(paint);
    // The last face is styled triangle by triangle and fan by fan.
    expect(sideMaterial.get("-1,0,0")!.diffuse).toEqual(BLUE);
    expect(sideMaterial.get("-1,0,0")!.opacity).toBeCloseTo(128 / 255);
    expect(sideMaterial.get("1,0,0")).toBe(red);
    expect(mesh.groups.reduce((n, g) => n + g.count, 0)).toBe(36);
    expect(mesh.groups.length).toBe(3);
  });

  it("reads wires and point sets", () => {
    const edge = scene.meshes[node(scene, "Edge").mesh!];
    expect(edge.kind).toBe("lines");
    // A closed wire of three points, then a loose one of two.
    expect([...edge.indices]).toEqual([0, 1, 1, 2, 2, 0, 3, 4]);
    expect([...edge.positions.subarray(9, 15)]).toEqual([5, 5, 5, 6, 5, 5]);
    expect(scene.materials[edge.groups[0].material].diffuse).toEqual(BLUE);
    const dots = scene.meshes[node(scene, "Dots").mesh!];
    expect(dots.kind).toBe("points");
    expect([...dots.positions]).toEqual([0, 0, 0, 0, 0, 9]);
  });

  it("gives a copy of an assembly the same mesh", () => {
    // The right wheel is a copy of the left; its own part has a style, so the mesh is shared.
    expect(node(scene, "Cube", 1).mesh).toBe(node(scene, "Cube").mesh);
    expect(scene.meshes.filter((m) => m.kind === "triangles").length).toBe(1);
  });

  it("says what it left out", () => {
    expect(scene.notes).toEqual([
      "The dimensions and notes attached to the model are not shown.",
      "Some parts are stored as exact surfaces with no mesh, which this app cannot draw yet, and are not shown.",
    ]);
  });

  it("leaves normals to the viewer when the file has none", () => {
    const model = carModel();
    model.tess[0] = cubeTess(false);
    const mesh = readPrc(writePrc(model)).meshes[0];
    expect(mesh.normals).toBeUndefined();
    // Without normals a corner is shared by the sides that meet at it.
    expect(mesh.positions.length / 3).toBe(8);
    expect(triangles(mesh).map((t) => facing(t.points).join()).sort()).toEqual(SIDES.flatMap((s) => [s.normal.join(), s.normal.join()]).sort());
  });

  it("reads a colour for each corner", () => {
    const tess: PrcTess = {
      kind: "faces",
      points: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0],
      normals: [0, 0, 1],
      index: [0, 0, 0, 3, 0, 6, 0, 3, 0, 9, 0, 6],
      faces: [{ styles: [], used: 0x02, start: 0, sizes: [2], colors: { rgba: true, bytes: [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 51, 0, 255, 0, 255, 0, 255, 0, 255, 0, 0, 255, 51] } }],
    };
    const model: PrcModel = { colors: [], styles: [], tess: [tess], parts: [{ name: "P", items: [{ type: "polyBrep", name: "Quad", tess: 0 }] }], products: [{ name: "Top", part: 0 }] };
    const got = readPrc(writePrc(model));
    const mesh = got.meshes[0];
    expect(got.materials[mesh.groups[0].material].vertexColors).toBe(true);
    expect(mesh.positions.length / 3).toBe(mesh.colors!.length / 4);
    const colorAt = (x: number, y: number) => {
      for (let v = 0; v < mesh.positions.length / 3; v++) if (mesh.positions[v * 3] === x && mesh.positions[v * 3 + 1] === y) return [...mesh.colors!.subarray(v * 4, v * 4 + 4)].map((c) => Math.round(c * 100) / 100);
    };
    expect(colorAt(0, 0)).toEqual([1, 0, 0, 1]);
    expect(colorAt(1, 1)).toEqual([0, 1, 0, 1]);
    expect(colorAt(0, 1)).toEqual([0, 0, 1, 0.2]);
  });

  it("shows what it can of a file with a damaged tightly packed mesh, and refuses one with nothing else", () => {
    const model = carModel();
    model.tess.push({ kind: "packed" });
    model.parts[0].items.push({ type: "polyBrep", name: "Packed", tess: 2 });
    const got = readPrc(writePrc(model));
    expect(got.nodes.some((n) => n.name === "Cube")).toBe(true);
    expect(got.nodes.some((n) => n.name === "Packed")).toBe(false);
    expect(got.notes).toContain("Some parts are stored in a tightly packed form that could not be read, and are not shown.");

    const only: PrcModel = { colors: [], styles: [], tess: [{ kind: "packed" }], parts: [{ name: "P", items: [{ type: "polyBrep", name: "Packed", tess: 0 }] }], products: [{ name: "Top", part: 0 }] };
    expect(() => readPrc(writePrc(only))).toThrow(new ModelError(PRC_UNREADABLE));
    const exact: PrcModel = { colors: [], styles: [], tess: [], parts: [{ name: "P", items: [{ type: "brep", name: "Exact" }] }], products: [{ name: "Top", part: 0 }] };
    expect(() => readPrc(writePrc(exact))).toThrow(PRC_UNREADABLE);
  });

  it("steps over what a newer version of the format adds, by the file's own schema", () => {
    const model = carModel();
    model.newer = true;
    const bytes = writePrc(model);
    expect(bytes.length).not.toBe(writePrc(carModel()).length);
    // The same scene as from the file without the additions.
    expect(readPrc(bytes)).toEqual(scene);
    expect(prcContents(bytes)).toEqual([{ parts: 1, products: 3, treeRead: true, meshes: { faces: 1, wire: 1 }, items: { mesh: 2, set: 1, points: 1, exact: 1 }, problems: [] }]);
  });

  it("shows the meshes unplaced when the tree cannot be read", () => {
    const model = carModel();
    model.brokenTree = true;
    const got = readPrc(writePrc(model));
    expect(got.nodes.map((n) => `${n.parent}:${n.kind}:${n.name}`)).toEqual(["-1:group:Model", "0:model:Part 1", "0:model:Part 2"]);
    expect(got.meshes[0].indices.length).toBe(36);
    expect(got.notes).toEqual(["The way the model's parts are put together could not be read: every part is shown where it was made."]);
    // The faces' own colours are still known; the rest are plain.
    expect(got.meshes[0].groups.map((g) => (g.material < 0 ? null : got.materials[g.material].diffuse))).toEqual([RED, null, BLUE]);
  });

  it("refuses what is not PRC, and a file cut short", () => {
    expect(() => readPrc(new TextEncoder().encode("U3D\0 not this"))).toThrow("This is not a PRC model");
    expect(() => readPrc(new Uint8Array(0))).toThrow(ModelError);
    const whole = writePrc(carModel());
    expect(() => readPrc(whole.subarray(0, 60))).toThrow(PRC_UNREADABLE);
    // Cut anywhere, it either shows something or refuses plainly: never anything else.
    for (let cut = 0; cut < whole.length; cut += 37) {
      try {
        readPrc(whole.subarray(0, cut));
      } catch (err) {
        expect(err).toBeInstanceOf(ModelError);
      }
    }
  });

  it("refuses plainly whatever damage a file has", () => {
    const whole = writePrc(carModel());
    const next = random(11);
    for (let i = 0; i < 300; i++) {
      const damaged = whole.slice();
      for (let n = 0; n < 3; n++) damaged[Math.floor(next() * damaged.length)] = Math.floor(next() * 256);
      try {
        readPrc(damaged);
      } catch (err) {
        expect(err).toBeInstanceOf(ModelError);
      }
    }
  });
});
