/// A small writer of U3D files, for tests: models of known shape, written
/// the way the standard says (ECMA-363, clause 9 for the blocks, Annex A for
/// the coder), so that what the reader makes of them can be checked exactly.
/// It writes meshes whole (a base mesh with no progressive updates).
import { Histogram, STATIC } from "../src/model3d/u3d-bits";

const MAX_RANGE = STATIC + 0x3fff;
const HALF = 0x8000;
const QUARTER = 0x4000;
const SWAP = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15];

/** The writing side of the format's coder, after the standard's example. */
export class BitWriter {
  private bits: number[] = [];
  private high = 0xffff;
  private low = 0;
  private underflow = 0;
  private compressed = false;
  private contexts = new Map<number, Histogram>();

  private context(id: number): Histogram {
    let found = this.contexts.get(id);
    if (!found) this.contexts.set(id, (found = new Histogram()));
    return found;
  }

  /** Writes a symbol (the value plus one); gives true when the context had not seen it and the escape was written instead. */
  private symbol(context: number, value: number): boolean {
    let symbol = value + 1;
    const histogram = context !== 0 && context <= STATIC ? this.context(context) : null;
    const total = histogram ? histogram.total : context === 0 ? 256 : context - STATIC;
    let below = histogram ? histogram.below(symbol) : symbol - 1;
    let frequency = histogram ? histogram.frequency(symbol) : 1;
    if (frequency === 0) {
      symbol = 0;
      below = 0;
      frequency = histogram!.frequency(0);
    }
    const range = this.high + 1 - this.low;
    this.high = this.low - 1 + Math.floor((range * (below + frequency)) / total);
    this.low = this.low + Math.floor((range * below) / total);
    histogram?.add(symbol);
    let bit = this.low >> 15;
    while ((this.high & HALF) === (this.low & HALF)) {
      this.high &= ~HALF;
      this.high += this.high + 1;
      this.bits.push(bit);
      while (this.underflow > 0) {
        this.underflow--;
        this.bits.push(~bit & 1);
      }
      this.low &= ~HALF;
      this.low += this.low;
      bit = this.low >> 15;
    }
    while ((this.high & QUARTER) === 0 && (this.low & QUARTER) === QUARTER) {
      this.high &= ~HALF;
      this.high <<= 1;
      this.low <<= 1;
      this.high |= HALF;
      this.high |= 1;
      this.low &= ~HALF;
      this.underflow++;
    }
    return symbol === 0;
  }

  u8(value: number): this {
    this.symbol(0, (SWAP[value & 0xf] << 4) | SWAP[(value >> 4) & 0xf]);
    return this;
  }
  u16(value: number): this {
    return this.u8(value & 0xff).u8((value >> 8) & 0xff);
  }
  u32(value: number): this {
    return this.u16(value & 0xffff).u16((value >>> 16) & 0xffff);
  }
  u64(value: number): this {
    return this.u32(value >>> 0).u32(Math.floor(value / 4294967296));
  }
  f32(value: number): this {
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, value, true);
    return this.u32(view.getUint32(0, true));
  }
  string(value: string): this {
    const bytes = new TextEncoder().encode(value);
    this.u16(bytes.length);
    for (const b of bytes) this.u8(b);
    return this;
  }
  bytes(value: Uint8Array): this {
    for (const b of value) this.u8(b);
    return this;
  }
  matrix(value: number[]): this {
    for (const v of value) this.f32(v);
    return this;
  }
  cu32(context: number, value: number): this {
    this.compressed = true;
    if (context !== 0 && context < MAX_RANGE) {
      if (this.symbol(context, value)) {
        this.u32(value);
        if (context <= STATIC) this.context(context).add(value + 1);
      }
    } else this.u32(value);
    return this;
  }
  /** Pad with nothing to the next four bytes, as a modifier chain does before its blocks. */
  align4(): this {
    while (this.bits.length % 32) this.bits.push(0);
    return this;
  }

  done(): Uint8Array {
    if (this.compressed) this.u32(0);
    while (this.bits.length % 8) this.bits.push(0);
    const out = new Uint8Array(this.bits.length / 8);
    this.bits.forEach((bit, i) => (out[i >> 3] |= bit << (i & 7)));
    return out;
  }
}

/** A block: its type, sizes, and data padded to four bytes. */
export function block(type: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + ((data.length + 3) & ~3));
  const view = new DataView(out.buffer);
  view.setUint32(0, type, true);
  view.setUint32(4, data.length, true);
  view.setUint32(8, 0, true);
  out.set(data, 12);
  return out;
}
export const join = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

export type V3 = [number, number, number];
export interface WrittenMesh {
  name: string;
  positions: V3[];
  normals: V3[];
  /** Red, green, blue, opacity. */
  colors?: [number, number, number, number][];
  uvs?: [number, number][];
  /** What each shading group's faces carry at their corners. */
  shadings: { colors?: boolean; uvs?: boolean }[];
  faces: { shading: number; corners: { p: number; n: number; c?: number; t?: number }[] }[];
}
export interface WrittenNode {
  kind: "group" | "model" | "light" | "view";
  name: string;
  parents: { name: string; matrix?: number[] }[];
  resource?: string;
  /** For a model: the shaders of its shading groups, in order. */
  shaders?: string[];
  /** For a view: the angle seen, in degrees. */
  fov?: number;
}
export interface WrittenModel {
  nodes: WrittenNode[];
  meshes: WrittenMesh[];
  shaders?: { name: string; material: string; texture?: string; lit?: boolean; vertexColors?: boolean }[];
  materials?: { name: string; ambient?: V3; diffuse: V3; specular?: V3; emissive?: V3; reflectivity?: number; opacity?: number }[];
  textures?: { name: string; width: number; height: number; png: Uint8Array }[];
  lights?: { name: string; type: number; color: V3; intensity: number }[];
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
export const translation = (x: number, y: number, z: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

function chain(name: string, type: number, inner: Uint8Array[]): Uint8Array {
  const w = new BitWriter().string(name).u32(type).u32(0).align4().u32(inner.length);
  return block(0xffffff14, join([w.done(), ...inner]));
}

/** A U3D file of the model given. */
export function writeU3d(model: WrittenModel): Uint8Array {
  const declarations: Uint8Array[] = [];
  const continuations: Uint8Array[] = [];

  for (const node of model.nodes) {
    const w = new BitWriter().string(node.name).u32(node.parents.length);
    for (const parent of node.parents) w.string(parent.name).matrix(parent.matrix ?? IDENTITY);
    if (node.kind === "model") w.string(node.resource ?? "").u32(1);
    if (node.kind === "light") w.string(node.resource ?? "");
    if (node.kind === "view") {
      // Three-point perspective, near and far, the angle, the view port, no backdrops or overlays.
      w.string(node.resource ?? "").u32(0).f32(0.1).f32(1000).f32(node.fov ?? 30);
      w.f32(1).f32(1).f32(0).f32(0).u32(0).u32(0);
    }
    const type = { group: 0xffffff21, model: 0xffffff22, light: 0xffffff23, view: 0xffffff24 }[node.kind];
    const inner = [block(type, w.done())];
    if (node.shaders) {
      const s = new BitWriter().string(node.name).u32(1).u32(1).u32(node.shaders.length);
      for (const shader of node.shaders) s.u32(1).string(shader);
      inner.push(block(0xffffff45, s.done()));
    }
    declarations.push(chain(node.name, 0, inner));
  }

  for (const mesh of model.meshes) {
    const counts = [mesh.faces.length, mesh.positions.length, mesh.normals.length, mesh.colors?.length ?? 0, 0, mesh.uvs?.length ?? 0];
    const w = new BitWriter().string(mesh.name).u32(0).u32(0);
    for (const count of counts) w.u32(count);
    w.u32(mesh.shadings.length);
    for (const shading of mesh.shadings) {
      w.u32(shading.colors ? 1 : 0).u32(shading.uvs ? 1 : 0);
      if (shading.uvs) w.u32(2);
      w.u32(0);
    }
    // The whole mesh is the base mesh; then quality, the steps of rounding, the three normal figures, and no bones.
    w.u32(mesh.positions.length).u32(mesh.positions.length);
    w.u32(1000).u32(1000).u32(1000);
    w.f32(1).f32(1).f32(1).f32(1).f32(1);
    w.f32(0.9).f32(0.5).f32(0.985).u32(0);
    declarations.push(chain(mesh.name, 1, [block(0xffffff31, w.done())]));

    const b = new BitWriter().string(mesh.name).u32(0);
    for (const count of counts) b.u32(count);
    for (const p of mesh.positions) b.f32(p[0]).f32(p[1]).f32(p[2]);
    for (const n of mesh.normals) b.f32(n[0]).f32(n[1]).f32(n[2]);
    for (const c of mesh.colors ?? []) b.f32(c[0]).f32(c[1]).f32(c[2]).f32(c[3]);
    for (const t of mesh.uvs ?? []) b.f32(t[0]).f32(t[1]).f32(0).f32(0);
    for (const face of mesh.faces) {
      b.cu32(1, face.shading);
      const shading = mesh.shadings[face.shading];
      for (const corner of face.corners) {
        b.cu32(STATIC + counts[1], corner.p).cu32(STATIC + counts[2], corner.n);
        if (shading.colors) b.cu32(STATIC + counts[3], corner.c ?? 0);
        if (shading.uvs) b.cu32(STATIC + counts[5], corner.t ?? 0);
      }
    }
    continuations.push(block(0xffffff3b, b.done()));
  }

  for (const light of model.lights ?? []) {
    const w = new BitWriter().string(light.name).u32(1).u8(light.type);
    w.f32(light.color[0]).f32(light.color[1]).f32(light.color[2]).f32(1);
    w.f32(1).f32(0).f32(0).f32(180).f32(light.intensity);
    declarations.push(block(0xffffff51, w.done()));
  }
  for (const shader of model.shaders ?? []) {
    const w = new BitWriter().string(shader.name).u32((shader.lit === false ? 0 : 1) | (shader.vertexColors ? 4 : 0));
    w.f32(0).u32(0x617).u32(0x606).u32(1).u32(shader.texture ? 1 : 0).u32(0).string(shader.material);
    if (shader.texture) {
      w.string(shader.texture).f32(1).u8(2).u8(1).f32(0.5).u8(0);
      w.matrix(IDENTITY).matrix(IDENTITY).u8(3);
    }
    declarations.push(block(0xffffff53, w.done()));
  }
  for (const material of model.materials ?? []) {
    const w = new BitWriter().string(material.name).u32(0x3f);
    for (const color of [material.ambient ?? [0.2, 0.2, 0.2], material.diffuse, material.specular ?? [0, 0, 0], material.emissive ?? [0, 0, 0]]) w.f32(color[0]).f32(color[1]).f32(color[2]);
    w.f32(material.reflectivity ?? 0).f32(material.opacity ?? 1);
    declarations.push(block(0xffffff54, w.done()));
  }
  for (const texture of model.textures ?? []) {
    // One picture, a PNG with colour, kept in this file.
    const w = new BitWriter().string(texture.name).u32(texture.height).u32(texture.width).u8(0x0e);
    w.u32(1).u8(2).u8(0x0e).u16(0).u32(texture.png.length);
    declarations.push(block(0xffffff55, w.done()));
    continuations.push(block(0xffffff5c, new BitWriter().string(texture.name).u32(0).bytes(texture.png).done()));
  }

  const declared = join(declarations);
  const rest = join(continuations);
  const headerSize = 12 + 24;
  const header = new BitWriter().u16(0).u16(0).u32(0).u32(headerSize + declared.length).u64(headerSize + declared.length + rest.length).u32(106);
  return join([block(0x00443355, header.done()), declared, rest]);
}

/** A cube from 0 to `size` on each axis, its six faces flat, the top and bottom in the second shading group. */
export function cubeMesh(name: string, size = 1): WrittenMesh {
  const positions: V3[] = [];
  for (let i = 0; i < 8; i++) positions.push([i & 1 ? size : 0, i & 2 ? size : 0, i & 4 ? size : 0]);
  const normals: V3[] = [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]];
  // Each face's corners, anticlockwise seen from outside.
  const quads = [[0, 4, 6, 2], [1, 3, 7, 5], [0, 1, 5, 4], [2, 6, 7, 3], [0, 2, 3, 1], [4, 5, 7, 6]];
  const faces = quads.flatMap((q, n) =>
    [[q[0], q[1], q[2]], [q[0], q[2], q[3]]].map((tri) => ({ shading: n >= 4 ? 1 : 0, corners: tri.map((p) => ({ p, n })) })),
  );
  return { name, positions, normals, shadings: [{}, {}], faces };
}
