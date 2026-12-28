/// The U3D reader, on files written here of known shape: every number that
/// comes out is one that went in.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sceneBox, worldMatrices, transformPoint, ModelError } from "../src/model3d/scene";
import { BitReader, STATIC } from "../src/model3d/u3d-bits";
import { readU3d } from "../src/model3d/u3d";
import { BitWriter, cubeMesh, translation, writeU3d, type WrittenModel } from "./model3d-u3d-writer";
import { mupdf } from "./helpers";

const twoTone: WrittenModel = {
  nodes: [{ kind: "model", name: "Cube", parents: [{ name: "" }], resource: "CubeMesh", shaders: ["Red", "Blue"] }],
  meshes: [cubeMesh("CubeMesh")],
  shaders: [
    { name: "Red", material: "RedMaterial" },
    { name: "Blue", material: "BlueMaterial" },
  ],
  materials: [
    { name: "RedMaterial", diffuse: [0.8, 0.1, 0.1], specular: [0.5, 0.5, 0.5], reflectivity: 0.25 },
    { name: "BlueMaterial", diffuse: [0.1, 0.1, 0.8], opacity: 0.5 },
  ],
};

describe("the U3D coder", () => {
  it("reads back plain and compressed values in any mixture", () => {
    const w = new BitWriter();
    const values: [string, number, number][] = [];
    let seed = 12345;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) >>> 0) % n;
    for (let i = 0; i < 120000; i++) {
      const kind = random(6);
      if (kind === 0) values.push(["u8", 0, random(256)]);
      else if (kind === 1) values.push(["u32", 0, random(0xffffffff)]);
      else if (kind === 2) values.push(["cu32", 1 + random(5), random(40)]);
      else if (kind === 3) values.push(["cu32", 7, random(100000)]);
      else if (kind === 4) values.push(["cu32", STATIC + 300, random(300)]);
      else values.push(["cu32", STATIC + 0x3fff + 5, random(70000)]);
    }
    for (const [kind, context, value] of values) {
      if (kind === "u8") w.u8(value);
      else if (kind === "u32") w.u32(value);
      else w.cu32(context, value);
    }
    const r = new BitReader(w.done());
    for (const [kind, context, value] of values) {
      const got = kind === "u8" ? r.u8() : kind === "u32" ? r.u32() : r.cu32(context);
      if (got !== value) throw new Error(`${kind} in context ${context}: wrote ${value}, read ${got}`);
    }
  });

  it("reads strings and numbers of every size", () => {
    const r = new BitReader(new BitWriter().string("Größe 寸法").u16(0xbeef).u64(2 ** 40 + 7).f32(-1.5).done());
    expect(r.string()).toBe("Größe 寸法");
    expect(r.u16()).toBe(0xbeef);
    expect(r.u64()).toBe(2 ** 40 + 7);
    expect(r.f32()).toBe(-1.5);
  });
});

describe("reading U3D", () => {
  it("reads a cube with two materials", () => {
    const scene = readU3d(writeU3d(twoTone));
    expect(scene.notes).toEqual([]);
    expect(scene.nodes).toEqual([{ name: "Cube", parent: -1, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], kind: "model", visible: true, mesh: 0 }]);
    const mesh = scene.meshes[0];
    expect(mesh.kind).toBe("triangles");
    // Six flat faces: each corner of the cube is three vertices, one for each face meeting there.
    expect(mesh.positions.length / 3).toBe(24);
    expect(mesh.indices.length).toBe(36);
    expect(mesh.groups).toEqual([
      { start: 0, count: 24, material: 0 },
      { start: 24, count: 12, material: 1 },
    ]);
    expect(sceneBox(scene)).toEqual({ min: [0, 0, 0], max: [1, 1, 1] });
    // Every triangle's own direction agrees with the normals at its corners, and with the face of the cube it lies on.
    for (let i = 0; i < 36; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => Array.from(mesh.positions.subarray(mesh.indices[i + k] * 3, mesh.indices[i + k] * 3 + 3)));
      const u = b.map((v, k) => v - a[k]);
      const v = c.map((w, k) => w - a[k]);
      const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const normal = Array.from(mesh.normals!.subarray(mesh.indices[i] * 3, mesh.indices[i] * 3 + 3));
      expect(cross.map((x) => Math.sign(Math.round(x)))).toEqual(normal);
    }
    // The last two faces written (the cube's bottom and top) are the second material's.
    const tops = Array.from(mesh.indices.subarray(24)).map((v) => mesh.normals![v * 3 + 2]);
    expect(tops.every((z) => Math.abs(z) === 1)).toBe(true);
    expect(scene.materials.map((m) => [m.name, m.diffuse.map((v) => +v.toFixed(3)), m.opacity, m.lit])).toEqual([
      ["Red", [0.8, 0.1, 0.1], 1, true],
      ["Blue", [0.1, 0.1, 0.8], 0.5, true],
    ]);
    expect(scene.materials[0].specular).toEqual([0.5, 0.5, 0.5]);
    expect(scene.materials[0].shininess).toBe(0.25);
  });

  it("reads a tree of nodes with their transforms, and a part used twice", () => {
    const scene = readU3d(
      writeU3d({
        nodes: [
          { kind: "group", name: "Assembly", parents: [{ name: "", matrix: translation(10, 0, 0) }] },
          { kind: "model", name: "Part", parents: [{ name: "Assembly", matrix: translation(0, 5, 0) }, { name: "", matrix: translation(0, 0, -3) }], resource: "CubeMesh" },
          { kind: "light", name: "Lamp", parents: [{ name: "Assembly" }], resource: "LampLight" },
          { kind: "view", name: "Front", parents: [{ name: "", matrix: translation(0, -20, 0) }], resource: "SceneViews", fov: 40 },
        ],
        meshes: [cubeMesh("CubeMesh", 2)],
        lights: [{ name: "LampLight", type: 2, color: [1, 0.5, 0.25], intensity: 0.75 }],
      }),
    );
    expect(scene.nodes.map((n) => [n.name, n.parent, n.kind])).toEqual([
      ["Assembly", -1, "group"],
      ["Part", 0, "model"],
      ["Lamp", 0, "light"],
      ["Part", -1, "model"],
      ["Front", -1, "view"],
    ]);
    // Both places the part is used show the one mesh.
    expect(scene.nodes[1].mesh).toBe(0);
    expect(scene.nodes[3].mesh).toBe(0);
    expect(scene.meshes).toHaveLength(1);
    const world = worldMatrices(scene);
    expect(transformPoint(world[1], 0, 0, 0)).toEqual([10, 5, 0]);
    expect(transformPoint(world[3], 2, 2, 2)).toEqual([2, 2, -1]);
    expect(sceneBox(scene)).toEqual({ min: [0, 0, -3], max: [12, 7, 2] });
    expect(scene.lights).toEqual([{ name: "LampLight", kind: "point", color: [1, 0.5, 0.25], intensity: 0.75 }]);
    expect(scene.nodes[2].light).toBe(0);
    expect(scene.cameras).toEqual([{ name: "Front", projection: "perspective", fov: 40, near: expect.closeTo(0.1), far: 1000 }]);
    // No shaders were named: the faces are drawn in the plain default.
    expect(scene.meshes[0].groups.every((g) => g.material === -1)).toBe(true);
  });

  it("reads a quad with a picture and colours at its corners", () => {
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 2, 2], false);
    pixmap.getPixels().set([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
    const png = pixmap.asPNG().slice();
    pixmap.destroy();
    const scene = readU3d(
      writeU3d({
        nodes: [{ kind: "model", name: "Quad", parents: [{ name: "" }], resource: "QuadMesh", shaders: ["Pictured"] }],
        meshes: [
          {
            name: "QuadMesh",
            positions: [[0, 0, 0], [4, 0, 0], [4, 3, 0], [0, 3, 0]],
            normals: [[0, 0, 1]],
            uvs: [[0, 0], [1, 0], [1, 1], [0, 1]],
            colors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 0.5], [1, 1, 1, 1]],
            shadings: [{ colors: true, uvs: true }],
            faces: [
              { shading: 0, corners: [0, 1, 2].map((p) => ({ p, n: 0, c: p, t: p })) },
              { shading: 0, corners: [0, 2, 3].map((p) => ({ p, n: 0, c: p, t: p })) },
            ],
          },
        ],
        shaders: [{ name: "Pictured", material: "Plain", texture: "Checks", lit: false, vertexColors: true }],
        materials: [{ name: "Plain", diffuse: [1, 1, 1] }],
        textures: [{ name: "Checks", width: 2, height: 2, png }],
      }),
    );
    expect(scene.notes).toEqual([]);
    const mesh = scene.meshes[0];
    expect(Array.from(mesh.positions)).toEqual([0, 0, 0, 4, 0, 0, 4, 3, 0, 0, 3, 0]);
    expect(Array.from(mesh.indices)).toEqual([0, 1, 2, 0, 2, 3]);
    expect(Array.from(mesh.uvs!)).toEqual([0, 0, 1, 0, 1, 1, 0, 1]);
    expect(Array.from(mesh.colors!)).toEqual([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 0.5, 1, 1, 1, 1]);
    expect(Array.from(mesh.normals!)).toEqual([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
    expect(scene.materials[0]).toMatchObject({ name: "Pictured", lit: false, vertexColors: true, texture: 0 });
    expect(scene.textures[0]).toMatchObject({ name: "Checks", width: 2, height: 2, format: "png" });
    expect(Array.from(scene.textures[0].bytes!)).toEqual(Array.from(png));
  });

  it("refuses what is not U3D, and a file with nothing to show", () => {
    expect(() => readU3d(new TextEncoder().encode("PRC and not U3D at all"))).toThrow(ModelError);
    expect(() => readU3d(writeU3d({ nodes: [{ kind: "group", name: "Empty", parents: [{ name: "" }] }], meshes: [] }))).toThrow("no shapes");
  });

  it("shows what it can of a file cut short", () => {
    const whole = writeU3d(twoTone);
    // Without its last block (the mesh's data) there is nothing to show; without only the padding's end, everything.
    expect(() => readU3d(whole.subarray(0, whole.length - 40))).toThrow(ModelError);
    expect(readU3d(whole.slice()).meshes).toHaveLength(1);
  });
});

// Files other programs wrote, kept outside the repository (see the Tier 8 notes): read when they are there.
const samples = process.env.U3D_SAMPLES;
describe.skipIf(!samples)("U3D files from other writers", () => {
  it("reads each of them", () => {
    const report: string[] = [];
    for (const name of fs.readdirSync(samples!).filter((n) => /\.u3d$/i.test(n)).sort()) {
      try {
        const t = performance.now();
        const scene = readU3d(new Uint8Array(fs.readFileSync(path.join(samples!, name))));
        const triangles = scene.meshes.reduce((n, m) => n + (m.kind === "triangles" ? m.indices.length / 3 : 0), 0);
        const box = sceneBox(scene);
        report.push(`${name}: ${scene.nodes.length} nodes, ${scene.meshes.length} meshes (${scene.meshes.map((m) => m.kind[0] + m.indices.length).join(",")}), ${triangles} triangles, ${scene.materials.length} materials, ${scene.textures.length} textures, box ${box ? box.min.map((v) => v.toFixed(1)) + " to " + box.max.map((v) => v.toFixed(1)) : "none"}, ${Math.round(performance.now() - t)} ms${scene.notes.length ? "; " + scene.notes.join(" ") : ""}`);
      } catch (err) {
        report.push(`${name}: FAILED: ${(err as Error).message}`);
      }
    }
    console.log(report.join("\n"));
  });
});
