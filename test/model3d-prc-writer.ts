/// A small PRC writer for the tests: enough of the format (ISO 14739-1) to
/// make files of known shape for the reader to be checked against. It writes
/// what the reader reads and no more: one file structure with colours,
/// materials, styles and placings; parts made of meshes, wires, point sets
/// and sets of those; and assemblies of parts.
import zlib from "node:zlib";
import { doubleCodes } from "../src/model3d/prc-bits";
import { packTess, type PackableMesh } from "./model3d-prc-packer";

type Rgb = [number, number, number];

export class BitWriter {
  private bytes: number[] = [];
  private used = 0;
  /** The name and graphics last written, which the next thing may share. */
  name = "";
  graphics = "-1/-1/1";
  /** Set to write what a newer version of the format adds after every thing's graphics. */
  newer = false;
  private things = 0;

  bit(on: boolean | number): this {
    if (this.used % 8 === 0) this.bytes.push(0);
    if (on) this.bytes[this.bytes.length - 1] |= 0x80 >> this.used % 8;
    this.used++;
    return this;
  }
  bits(value: number, count: number): this {
    for (let i = count - 1; i >= 0; i--) this.bit(Math.floor(value / 2 ** i) % 2);
    return this;
  }
  byte(value: number): this {
    return this.bits(value & 255, 8);
  }
  uint(value: number): this {
    for (; value !== 0; value = Math.floor(value / 256)) this.bit(1).byte(value % 256);
    return this.bit(0);
  }
  int(value: number): this {
    let last = 0;
    while (!((value === 0 && !(last & 128)) || (value === -1 && last & 128))) {
      last = value & 255;
      this.bit(1).byte(last);
      value >>= 8;
    }
    return this.bit(0);
  }
  string(text: string): this {
    if (!text) return this.bit(0);
    const bytes = new TextEncoder().encode(text);
    this.bit(1).uint(bytes.length);
    for (const b of bytes) this.byte(b);
    return this;
  }
  double(value: number): this {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value);
    const upper = view.getUint32(0);
    const lower = view.getUint32(4);
    const magnitude = upper & 0x7fffffff;
    const codes = doubleCodes();
    const whole = codes.find((c) => c.whole && c.upper === magnitude && c.lower === lower);
    if (whole) {
      this.bits(whole.bits, whole.length);
      return magnitude === 0 && lower === 0 ? this : this.bit(upper >>> 31);
    }
    const exponent = codes.find((c) => !c.whole && c.upper === (magnitude & 0x7ff00000))!;
    this.bits(exponent.bits, exponent.length).bit(upper >>> 31);
    if (!(magnitude & 0xfffff) && !lower) return this.bit(0);
    this.bit(1);
    // b[7] is the top byte; the fraction's bytes are written from b[5] down.
    const b = Array.from({ length: 8 }, (_, i) => view.getUint8(7 - i));
    this.bits(b[6] & 15, 4);
    const lastDiffers = b[0] !== b[1];
    let stop = 1;
    while (stop < 7 && b[stop] === b[stop + 1]) stop++;
    const one = (at: number) => {
      let found = -1;
      for (let j = at + 1; j <= 5 && found < 0; j++) if (b[j] === b[at]) found = j;
      if (at !== 5 && found >= 0) this.bit(0).bits(found - at, 3);
      else this.bit(1).byte(b[at]);
    };
    for (let at = 5; at >= stop; at--) one(at);
    if (stop > 1) {
      if (lastDiffers) this.bit(0).bits(6, 3).byte(b[0]);
      else this.bit(0).bits(0, 3);
    } else one(0);
    return this;
  }
  vector(v: number[]): this {
    for (const n of v) this.double(n);
    return this;
  }

  /** What every thing starts with. `referenceable` kinds carry three identifiers. */
  base(name: string, referenceable: boolean): this {
    this.uint(0);
    this.bit(name === this.name);
    if (name !== this.name) this.string((this.name = name));
    if (referenceable) this.uint(0).uint(0).uint(nextId++);
    return this;
  }
  writeGraphics(style: number, behaviour = 1): this {
    const key = `-1/${style}/${behaviour}`;
    if (key === this.graphics) this.bit(1);
    else {
      this.graphics = key;
      this.bit(0)
        .uint(0)
        .uint(style + 1)
        .byte(behaviour & 255)
        .byte(behaviour >> 8);
    }
    // The addition CAD files carry: a number, and when it is 1 a thing of a new kind (two numbers).
    if (this.newer) {
      if (this.things++ % 2) this.int(1).uint(7).uint(9);
      else this.int(0);
    }
    return this;
  }
  userData(): this {
    return this.uint(0);
  }
  /** The stream, packed as a section of a file is. */
  packed(): Uint8Array {
    return new Uint8Array(zlib.deflateSync(Uint8Array.from(this.bytes.length ? this.bytes : [0])));
  }
  raw(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

let nextId = 1;

export interface PrcFace {
  /** None, one for the whole face, or one for each triangle, fan and strip. */
  styles: number[];
  /** Which kinds of triangles the face has, as PRC's flags. */
  used: number;
  /** Where the face's indices start among the mesh's. */
  start: number;
  /** The counts that go with `used`. */
  sizes: number[];
  uvsPerCorner?: number;
  colors?: { rgba: boolean; bytes: number[] };
}

export type PrcTess =
  | { kind: "faces"; points: number[]; normals: number[]; uvs?: number[]; index: number[]; faces: PrcFace[] }
  | { kind: "wire"; points: number[]; index: number[] }
  /** A tightly packed mesh too damaged to read: only its kind is written. */
  | { kind: "packed" }
  /** A tightly packed mesh, written whole. */
  | { kind: "walked"; mesh: PackableMesh };

export interface PrcItem {
  type: "polyBrep" | "polyWire" | "pointSet" | "set" | "brep";
  name: string;
  style?: number;
  hidden?: boolean;
  tess?: number;
  /** Which of the file's placings. */
  system?: number;
  points?: number[];
  children?: PrcItem[];
}

export type PrcPlacing = { origin?: number[]; x?: number[]; y?: number[]; scale?: number } | { matrix: number[] };

export interface PrcProduct {
  name: string;
  part?: number;
  sons?: number[];
  prototype?: number;
  placing?: PrcPlacing;
  style?: number;
  hidden?: boolean;
  /** Write a note (markup) on this product, as CAD files have. */
  markup?: boolean;
  /** Styles this assembly gives to things under it, each an item of a part, in place of their own. */
  restyle?: { item: PrcItem; style: number; hidden?: boolean }[];
}

export interface PrcModel {
  colors: Rgb[];
  materials?: { name?: string; ambient: number; diffuse: number; emissive: number; specular: number; shininess: number; alpha: number }[];
  styles: { color?: number; material?: number; transparency?: number }[];
  /** Placings parts can name, each a 4 by 4 matrix by columns. */
  systems?: number[][];
  tess: PrcTess[];
  parts: { name: string; items: PrcItem[] }[];
  /** Sons before fathers; the last is the top. */
  products: PrcProduct[];
  /** Leave the tree section unreadable, as a file with things this reader does not know would be. */
  brokenTree?: boolean;
  /**
   * Write the file as a newer version of the format does: with fields this
   * reader does not know after every thing's graphics and at the end of the
   * styles, and the schema that says how to step over them. The schema is the
   * one found in files made by CAD converters.
   */
  newer?: boolean;
}

const NEWER_SCHEMA: [number, number[]][] = [
  [2, [19, 39, 1, 20, 15083, 17, 37, 26, 1, 4, 6, 802, 21, 21]],
  [303, [19, 39, 1, 20, 15083, 3, 21, 21]],
  [802, [19, 39, 1, 20, 15083, 3, 3, 21, 21]],
];

const TYPE = { polyBrep: 237, polyWire: 238, pointSet: 236, set: 239, brep: 232 };

function placing(w: BitWriter, p: PrcPlacing): void {
  if ("matrix" in p) {
    w.uint(207).vector(p.matrix);
    return;
  }
  const behaviour = (p.origin ? 1 : 0) | (p.x ? 2 : 0) | (p.scale !== undefined ? 8 : 0);
  w.uint(202).byte(behaviour);
  if (p.origin) w.vector(p.origin);
  if (p.x) w.vector(p.x).vector(p.y!);
  if (p.scale !== undefined) w.double(p.scale);
}

/** The identifier each item was written with. */
const itemIds = new Map<PrcItem, number>();

function item(w: BitWriter, it: PrcItem): void {
  itemIds.set(it, nextId);
  w.uint(TYPE[it.type]).base(it.name, true).writeGraphics(it.style ?? -1, it.hidden ? 0 : 1);
  w.uint((it.system ?? -1) + 1).uint((it.tess ?? -1) + 1);
  if (it.type === "polyBrep") w.bit(1);
  else if (it.type === "brep") w.bit(1).uint(1).uint(1).bit(1);
  else if (it.type === "pointSet") {
    w.uint(it.points!.length / 3).vector(it.points!);
  } else if (it.type === "set") {
    w.uint(it.children!.length);
    for (const child of it.children!) item(w, child);
  }
  w.userData();
}

function tessellation(w: BitWriter, t: PrcTess): void {
  if (t.kind === "packed") {
    // Only the kind is written: the reader stops at it.
    w.uint(173);
    return;
  }
  if (t.kind === "walked") {
    w.uint(173);
    packTess(w, t.mesh);
    return;
  }
  if (t.kind === "wire") {
    w.uint(175).bit(0).uint(t.points.length).vector(t.points).uint(t.index.length);
    for (const i of t.index) w.uint(i);
    w.bit(0);
    return;
  }
  w.uint(172).bit(0).uint(t.points.length).vector(t.points).bit(0).bit(0);
  w.bit(t.normals.length === 0);
  if (!t.normals.length) w.byte(0).double(0.5);
  w.uint(t.normals.length).vector(t.normals).uint(0).uint(t.index.length);
  for (const i of t.index) w.uint(i);
  w.uint(t.faces.length);
  for (const face of t.faces) {
    w.uint(174).uint(face.styles.length);
    for (const style of face.styles) w.uint(style + 1);
    w.uint(0).uint(0).uint(face.used).uint(face.start).uint(face.sizes.length);
    for (const size of face.sizes) w.uint(size);
    w.uint(face.uvsPerCorner ?? 0);
    w.bit(!!face.colors);
    if (face.colors) {
      const each = face.colors.rgba ? 4 : 3;
      const { bytes } = face.colors;
      w.bit(face.colors.rgba).bit(0);
      for (let i = 0; i < bytes.length; i += each) {
        const same = i > 0 && bytes.slice(i, i + each).every((b, c) => b === bytes[i - each + c]);
        if (i > 0) w.bit(same);
        if (!same) for (let c = 0; c < each; c++) w.byte(bytes[i + c]);
      }
    }
    if (face.styles.length) w.uint(1);
  }
  w.uint(t.uvs?.length ?? 0).vector(t.uvs ?? []);
}

const u32 = (...values: number[]) => {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => view.setUint32(i * 4, v, true));
  return out;
};
const join = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** A PRC file of the model, and optionally pictures to carry (as files inside it). */
export function writePrc(model: PrcModel, files: Uint8Array[] = []): Uint8Array {
  nextId = 1;
  const id = [0x33595341, 1, 1, 0xa5a55a5a];
  const start = join([new TextEncoder().encode("PRC"), u32(model.newer ? 7094 : 8137, model.newer ? 15083 : 8137, ...id, 0, 0, 0, 0)]);

  const globals = new BitWriter();
  globals.newer = !!model.newer;
  if (model.newer) {
    globals.uint(NEWER_SCHEMA.length);
    for (const [type, tokens] of NEWER_SCHEMA) {
      globals.uint(type).uint(tokens.length);
      for (const token of tokens) globals.uint(token);
    }
  } else globals.uint(0);
  globals.uint(303).base("", false).uint(0).double(0).double(0).string("").uint(0);
  globals.uint(model.colors.length);
  for (const c of model.colors) globals.vector(c);
  globals.uint(0).uint(0);
  globals.uint(model.materials?.length ?? 0);
  for (const m of model.materials ?? []) {
    globals.uint(702).base(m.name ?? "", true);
    globals.uint(m.ambient * 3 + 1).uint(m.diffuse * 3 + 1).uint(m.emissive * 3 + 1).uint(m.specular * 3 + 1);
    globals.double(m.shininess).double(1).double(m.alpha).double(1).double(1);
  }
  globals.uint(1).uint(721).base("", true).uint(0).double(0).bit(0);
  globals.uint(model.styles.length);
  for (const s of model.styles) {
    globals.uint(701).base("", true).double(0).bit(0).uint(1);
    // Colours are counted by their three parts: the first is 1, the second 4.
    globals.bit(s.material !== undefined).uint(s.material !== undefined ? s.material + 1 : s.color !== undefined ? s.color * 3 + 1 : 0);
    globals.bit(s.transparency !== undefined);
    if (s.transparency !== undefined) globals.byte(s.transparency);
    globals.bit(0).bit(0).bit(0);
  }
  globals.uint(0);
  globals.uint(model.systems?.length ?? 0);
  for (const matrix of model.systems ?? []) {
    globals.uint(240).base("", true).writeGraphics(-1).uint(0).uint(0);
    placing(globals, { matrix });
    globals.userData();
  }
  if (model.newer) globals.uint(42);
  globals.userData();

  const tree = new BitWriter();
  tree.newer = !!model.newer;
  tree.uint(304).base("", false);
  if (model.brokenTree) tree.uint(9999);
  tree.uint(model.parts.length);
  for (const part of model.parts) {
    tree.uint(311).base(part.name, true).writeGraphics(-1).vector([0, 0, 0, 0, 0, 0]);
    tree.uint(part.items.length);
    for (const it of part.items) item(tree, it);
    tree.uint(0).uint(0).uint(0).uint(0).uint(0).userData();
  }
  tree.uint(model.products.length);
  for (const product of model.products) {
    tree.uint(310).base(product.name, true).writeGraphics(product.style ?? -1, product.hidden ? 0 : 1);
    tree.uint((product.part ?? -1) + 1).uint((product.prototype ?? -1) + 1);
    if (product.prototype !== undefined) tree.bit(1);
    tree.uint(0).uint(product.sons?.length ?? 0);
    for (const son of product.sons ?? []) tree.uint(son);
    tree.byte(0).bit(1).double(1).byte(0).int(0);
    tree.bit(!!product.placing);
    if (product.placing) placing(tree, product.placing);
    // What the assembly says of things under it: each a pointer at the thing, by its identifier, with the graphics to show it with.
    tree.uint(product.restyle?.length ?? 0);
    for (const change of product.restyle ?? []) {
      tree.uint(203).base("", true).writeGraphics(change.style, change.hidden ? 0 : 1).uint(0);
      tree.bit(1).uint(205).uint(TYPE[change.item.type]).bit(1).uint(itemIds.get(change.item)!).userData();
    }
    // Markup: no linked items or leaders, and when asked one note with no mesh, and nothing else.
    tree.uint(0).uint(0);
    if (product.markup) tree.uint(1).uint(502).base("note", true).writeGraphics(-1).uint(1).uint(0).uint(0).uint(0).uint(0).userData();
    else tree.uint(0);
    tree.uint(0);
    tree.uint(0).bit(0).uint(0).uint(0).userData();
  }
  tree.uint(302).base("", false).uint(nextId).uint(model.products.length).userData();

  const tess = new BitWriter();
  tess.uint(305).base("", false).uint(model.tess.length);
  for (const t of model.tess) tessellation(tess, t);
  tess.userData();

  const geometry = new BitWriter().uint(306).base("", false).uint(0).userData();
  const extra = new BitWriter().uint(307).base("", false).uint(0).userData();

  const modelFile = new BitWriter();
  modelFile.uint(0).uint(301).base("PRC file", false).bit(1).double(1).uint(1);
  for (const n of id) modelFile.uint(n);
  modelFile.uint(model.products.length).bit(1).uint(0).userData();

  const header = join([start, u32(files.length), ...files.flatMap((f) => [u32(f.length), f])]);
  const sections = [header, globals.packed(), tree.packed(), tess.packed(), geometry.packed(), extra.packed()];
  const model_ = modelFile.packed();
  const top = start.length + 4 + (4 + 2 + 6) * 4 + 3 * 4;
  const offsets: number[] = [];
  let at = top;
  for (const section of sections) {
    offsets.push(at);
    at += section.length;
  }
  return join([start, u32(1, ...id, 0, 6, ...offsets, at, at + model_.length, 0), ...sections, model_]);
}
