/// Reading a PRC model (ISO 14739-1) into the plain scene the viewer draws.
///
/// A PRC file is a short header, then one or more "file structures", each a
/// handful of separately packed sections (shared colours and styles, the tree
/// of assemblies and parts, the parts' meshes, and exact geometry), then a
/// last section that names the top of the tree. Inside a section everything
/// is a stream of bits with no lengths or markers, so a section can only be
/// read from its start, by knowing the layout of every kind of thing in it.
///
/// What is read here: the tree (assemblies, parts, their names, placing,
/// whether they start hidden, and the styles an assembly gives to things
/// under it), colours and materials, and meshes: plain triangles, fans and
/// strips ("3DTess"), the tightly packed form CAD exporters write
/// ("3DCompressedTess", in prc-packed.ts), wires and point sets.
/// What is not: parts that are exact surfaces with no mesh, and dimensions
/// and notes (markup). Those are left out and said so in the scene's notes; a
/// file with nothing else is refused.
///
/// The layout was learnt from the specification's public working draft and
/// from reading Asymptote's PRC writer (prc/, LGPL); no code is taken from it.
/// Where real files differ from both (a view's plane, the placing of a
/// picture on a surface, how colours are numbered) the layout follows the
/// files, and nanoPRC (https://github.com/CascadiaVoxel/nanoPRC, AGPL-3.0),
/// which reads them the same way.
import { BitReader, PrcDataError } from "./prc-bits";
import { inflateZlib } from "./prc-inflate";
import { readPackedTess, unpackTess } from "./prc-packed";
import { emptyScene, IDENTITY, ModelError, type Material, type Matrix4, type Mesh, type MeshGroup, type Rgb3, type Scene } from "./scene";

/** What is said of a PRC model none of whose parts can be drawn. */
export const PRC_UNREADABLE = "This PRC model uses a kind of data this app cannot read yet";

const NOTE_PACKED = "Some parts are stored in a tightly packed form that could not be read, and are not shown.";
const NOTE_EXACT = "Some parts are stored as exact surfaces with no mesh, which this app cannot draw yet, and are not shown.";
const NOTE_MARKUP = "The dimensions and notes attached to the model are not shown.";
const NOTE_FLAT = "The way the model's parts are put together could not be read: every part is shown where it was made.";
const NOTE_PICTURE = "Some of the pictures laid over the model's surfaces are stored in a way this app cannot read, and are left off.";

// The numbers PRC gives its kinds of thing.
const T = {
  attribute: 201,
  cartesian: 202,
  entityReference: 203,
  linkedItem: 204,
  referenceOnBase: 205,
  referenceOnTopology: 206,
  generalTransformation: 207,
  brepModel: 232,
  curve: 233,
  direction: 234,
  plane: 235,
  pointSet: 236,
  polyBrepModel: 237,
  polyWire: 238,
  set: 239,
  coordinateSystem: 240,
  tess3d: 172,
  tessCompressed: 173,
  tessFace: 174,
  tessWire: 175,
  tessMarkup: 176,
  surfacePlane: 86,
  modelFile: 301,
  fileStructure: 302,
  globals: 303,
  tree: 304,
  tessellation: 305,
  product: 310,
  part: 311,
  filter: 320,
  view: 501,
  markup: 502,
  leader: 503,
  annotationItem: 504,
  annotationSet: 505,
  annotationReference: 506,
  style: 701,
  material: 702,
  picture: 703,
  textureApplication: 711,
  textureDefinition: 712,
  linePattern: 721,
  dottingPattern: 723,
  hatchingPattern: 724,
  solidPattern: 725,
  picturePattern: 726,
  ambientLight: 731,
  pointLight: 732,
  directionalLight: 733,
  spotLight: 734,
  sceneDisplay: 741,
  camera: 742,
} as const;

/** The kinds of thing that other things can point at, and so carry three identifiers after their name. */
const REFERENCEABLE = new Set<number>([
  203, 204, 232, 233, 234, 235, 236, 237, 238, 239, 240, 310, 311, 320, 501, 502, 503, 504, 505, 506, 701, 702, 711, 712, 721, 723, 724, 725, 726, 731, 732, 733, 734, 741,
  742,
]);

const SHOWN = 0x0001;
/** The style of the thing that carries this is the one drawn, whatever the things under it say. */
const STYLE_FROM_ABOVE = 0x0010;
const REMOVED = 0x2000;

interface Graphics {
  layer: number;
  /** Which of the file structure's styles; -1 for none of its own. */
  style: number;
  behaviour: number;
}

interface Style {
  isMaterial: boolean;
  /** Which colour, or which material; -1 for none. */
  index: number;
  /** 0 (clear) to 255 (solid); absent when the style does not say. */
  transparency?: number;
  unlit: boolean;
}

type GlobalMaterial =
  | { kind: "generic"; name: string; ambient: number; diffuse: number; emissive: number; specular: number; shininess: number; alpha: number }
  | { kind: "texture"; generic: number; definition: number };

interface Picture {
  /** 0 PNG, 1 JPEG; the rest are bare pixels. */
  format: number;
  file: number;
  width: number;
  height: number;
  name: string;
}

interface Globals {
  colors: Rgb3[];
  pictures: Picture[];
  /** For each texture definition, which picture. */
  textures: number[];
  materials: GlobalMaterial[];
  styles: Style[];
  /** The placings that parts can name. */
  systems: Matrix4[];
}

/** One run of a face's triangles, and the style they are drawn in (-1 for the style of whatever shows the mesh). */
interface FaceRun {
  style: number;
  /** For each corner of each triangle: which point, normal and picture coordinate (each -1 when absent), and its place among the face's colours (-1 for none). */
  corners: number[];
}

type Tess =
  | { kind: "faces"; points: ArrayLike<number>; normals: number[]; uvs: number[]; runs: FaceRun[]; colors: Uint8Array[]; rgba: boolean[] }
  | { kind: "wire"; points: number[]; segments: number[] }
  | { kind: "markup" }
  | { kind: "packed" };

/** A change an assembly makes to how one thing under it is shown: the thing, by its identifier, and what to show it with. */
interface Override {
  id: number;
  /** The file structure the thing is in, when not the assembly's own. */
  structure?: string;
  graphics: Graphics;
}

interface Item {
  kind: "mesh" | "points" | "set" | "exact" | "other";
  name: string;
  /** The identifier other things point at this one by. */
  id: number;
  graphics: Graphics;
  /** Which of the globals' placings; -1 for none. */
  system: number;
  /** Which of the file structure's meshes; -1 for none. */
  tess: number;
  points?: number[];
  children?: Item[];
}

interface Part {
  name: string;
  id: number;
  graphics: Graphics;
  items: Item[];
  markup: boolean;
}

interface Product {
  name: string;
  id: number;
  overrides: Override[];
  graphics: Graphics;
  part: number;
  /** A product this one is a copy of, and one that holds its content, each by its place and, when in another file structure, that structure's identifier. */
  prototype: number;
  prototypeIn?: string;
  external: number;
  externalIn?: string;
  sons: number[];
  matrix: Matrix4 | null;
  markup: boolean;
}

interface Structure {
  id: string;
  files: Uint8Array[];
  globals: Globals | null;
  parts: Part[];
  products: Product[];
  root: number;
  /** False when the tree could not be read to its end. */
  treeRead: boolean;
  tess: (Tess | undefined)[];
  /** What stopped the reading of a section, for whoever is finding out why a file cannot be shown. */
  problems: string[];
}

const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

type Schema = Map<number, number[]>;

/** The newest version of the format whose layout this reader follows; what later versions added is stepped over by the file's schema. */
const KNOWN_VERSION = 8137;

/**
 * One reading of a schema's tokens against the file (ISO 14739-1, "Schema
 * definition"). The tokens are a small program in prefix form: read a value
 * of some kind, a block of steps, a block that applies from some version on,
 * if and else, loops, and sums and comparisons of what was read. Nothing read
 * is kept: the point is to get past it.
 */
class SchemaRun {
  private at = 0;
  private values = new Map<number, number>();
  private loop = 0;
  constructor(
    private readonly s: Section,
    private readonly tokens: number[],
    private readonly depth = 0,
  ) {
    if (depth > 8) throw new PrcDataError("The file's schema goes round in circles");
  }

  run(): void {
    while (this.at < this.tokens.length) this.step(true);
  }

  private next(): number {
    if (this.at >= this.tokens.length) throw new PrcDataError("The file's schema ends early");
    return this.tokens[this.at++];
  }

  /** One step, read from the file only when `live`; gives the step's value where it has one. */
  private step(live: boolean): number {
    const r = this.s.r;
    const token = this.next();
    const doubles = (n: number) => {
      if (live) for (let i = 0; i < n; i++) r.double();
      return 0;
    };
    switch (token) {
      case 0:
        return live && r.bit() ? 1 : 0;
      case 1:
        return doubles(1);
      case 2:
        return live ? r.byte() : 0;
      case 3:
        return live ? r.uint() : 0;
      case 4:
        return live ? r.int() : 0;
      case 5:
        if (live) r.string();
        return 0;
      case 7:
      case 9:
        return doubles(2);
      case 8:
        return doubles(3);
      case 10:
        return doubles(4);
      case 11:
        return doubles(6);
      case 6:
      case 12: {
        // A thing of another kind: one the schema itself describes can be stepped over, others cannot.
        const type = this.next();
        if (!live) return 0;
        const described = this.s.schema.get(type);
        if (!described) throw new PrcDataError(`The file's schema calls for a thing of kind ${type}`);
        new SchemaRun(this.s, described, this.depth + 1).run();
        return 0;
      }
      case 15:
      case 16: {
        const count = token === 15 ? this.step(live) : live ? r.count() : 0;
        const body = this.at;
        const outer = this.loop;
        // The body is gone through once without reading when there is nothing to loop over, to find its end.
        for (let i = 0; i < Math.max(1, count); i++) {
          this.at = body;
          this.loop = i;
          this.step(live && count > 0);
        }
        this.loop = outer;
        return 0;
      }
      case 17: {
        const condition = this.step(live) !== 0;
        this.step(live && condition);
        if (this.tokens[this.at] === 18) {
          this.at++;
          this.step(live && !condition);
        }
        return 0;
      }
      case 19:
      case 20: {
        const applies = token === 19 || this.next() > KNOWN_VERSION;
        while (this.tokens[this.at] !== 21) this.step(live && applies);
        this.at++;
        return 0;
      }
      case 22:
        this.values.set(this.next(), 0);
        return 0;
      case 23:
      case 24: {
        const index = this.next();
        this.values.set(index, this.step(live));
        return 0;
      }
      case 25:
        return this.values.get(this.next()) ?? 0;
      case 26:
        return this.next();
      case 27:
        return this.loop;
      case 39:
        // Not in the published list; in the files seen it comes with one number and reads nothing.
        this.next();
        return 0;
      default: {
        if (token < 29 || token > 38) throw new PrcDataError(`The file's schema has a step this reader does not know (${token})`);
        const a = this.step(live);
        const b = this.step(live);
        const results = [a * b, b ? Math.trunc(a / b) : 0, a + b, a - b, +(a < b), +(a <= b), +(a > b), +(a >= b), +(a === b), +(a !== b)];
        return results[token - 29];
      }
    }
  }
}

/** A section's reader: the bits, and the name and graphics last read, which the next thing may say it shares. */
class Section {
  name = "";
  /** The identifier of the last thing begun that can be pointed at. */
  id = -1;
  graphics: Graphics = { layer: -1, style: -1, behaviour: 1 };
  /** The last few things begun, each as its kind and the bit it began at: what a failure's report ends with. */
  trail: string[] = [];
  constructor(
    readonly r: BitReader,
    /** What the file says newer versions of the format added to each kind of thing. */
    readonly schema: Schema = new Map(),
  ) {}

  /**
   * Steps over what versions of the format newer than this reader added to a
   * kind of thing, as the file's schema describes it. Additions come at the
   * end of a thing's own fields, and at the end of the fields of each kind it
   * is built on.
   */
  extra(type: number): void {
    const tokens = this.schema.get(type);
    if (tokens) new SchemaRun(this, tokens).run();
  }

  /** Checks that what comes next is the kind of thing expected. */
  expect(type: number): void {
    const got = this.r.uint();
    if (got !== type) throw new PrcDataError(`Expected a thing of kind ${type}, found ${got}`);
  }

  entry(): void {
    if (this.r.bit()) this.r.uint();
    else this.r.string();
  }

  attributes(): void {
    for (let n = this.r.count(); n > 0; n--) {
      this.expect(T.attribute);
      this.entry();
      for (let keys = this.r.count(); keys > 0; keys--) {
        this.entry();
        const kind = this.r.uint();
        if (kind === 1) this.r.int();
        else if (kind === 2) this.r.double();
        else if (kind === 3) this.r.uint();
        else if (kind === 4) this.r.string();
        else if (kind !== 0) throw new PrcDataError("An attribute of an unknown kind");
      }
    }
  }

  /** What every thing starts with: its attributes and name, and for those that can be pointed at, three identifiers. */
  base(type: number): string {
    this.trail.push(`${type}@${this.r.at}`);
    if (this.trail.length > 6) this.trail.shift();
    this.attributes();
    if (!this.r.bit()) this.name = this.r.string();
    if (REFERENCEABLE.has(type)) {
      this.r.uint();
      this.r.uint();
      this.id = this.r.uint();
    }
    this.extra(1);
    return this.name;
  }

  readGraphics(): Graphics {
    if (!this.r.bit()) {
      const layer = this.r.uint() - 1;
      const style = this.r.uint() - 1;
      const low = this.r.byte();
      this.graphics = { layer, style, behaviour: low | (this.r.byte() << 8) };
    }
    this.extra(2);
    return { ...this.graphics };
  }

  /** The end of a thing of the given kind: what newer versions added to it, then private data an application may hang on it, both skipped. */
  end(type: number): void {
    this.extra(type);
    this.r.skip(this.r.uint());
  }

  vector(): [number, number, number] {
    return [this.r.double(), this.r.double(), this.r.double()];
  }

  uuid(): string {
    return [this.r.uint(), this.r.uint(), this.r.uint(), this.r.uint()].join("-");
  }

  /** A placing given as a move, a turn, a mirroring and a scaling, whichever of them `behaviour` names. */
  cartesianBody(behaviour: number): Matrix4 {
    const origin = behaviour & 1 ? this.vector() : [0, 0, 0];
    let x = [1, 0, 0];
    let y = [0, 1, 0];
    let z = [0, 0, 1];
    if (behaviour & 0x20) {
      x = this.vector();
      y = this.vector();
      z = this.vector();
    } else if (behaviour & 2) {
      x = this.vector();
      y = this.vector();
      z = behaviour & 4 ? cross(y, x) : cross(x, y);
    } else if (behaviour & 4) z = [0, 0, -1];
    let scale = [1, 1, 1];
    if (behaviour & 0x10) scale = this.vector();
    else if (behaviour & 8) scale = new Array<number>(3).fill(this.r.double());
    const m = [
      ...x.map((v) => v * scale[0]),
      0,
      ...y.map((v) => v * scale[1]),
      0,
      ...z.map((v) => v * scale[2]),
      0,
      ...origin,
      1,
    ];
    if (behaviour & 0x40) {
      m[3] = this.r.double();
      m[7] = this.r.double();
      m[11] = this.r.double();
      m[15] = this.r.double();
    }
    return m;
  }

  /** A placing in either of its two forms. */
  transformation(): Matrix4 {
    const type = this.r.uint();
    if (type === T.generalTransformation) return Array.from({ length: 16 }, () => this.r.double());
    if (type !== T.cartesian) throw new PrcDataError(`Expected a placing, found a thing of kind ${type}`);
    return this.cartesianBody(this.r.byte());
  }

  /** What every thing a part shows starts with. */
  itemContent(type: number): { name: string; id: number; graphics: Graphics; system: number; tess: number } {
    const name = this.base(type);
    const id = this.id;
    const graphics = this.readGraphics();
    return { name, id, graphics, system: this.r.uint() - 1, tess: this.r.uint() - 1 };
  }

  // ---- Things read only to get past them -------------------------------------------

  /** A pointer at something that is not exact geometry. */
  referenceOnBase(): void {
    this.expect(T.referenceOnBase);
    this.referenceOnBaseBody();
  }
  private referenceOnBaseBody(): { id: number; structure?: string } {
    this.r.uint();
    const structure = this.r.bit() ? undefined : this.uuid();
    return { id: this.r.uint(), ...(structure === undefined ? {} : { structure }) };
  }

  /** A pointer of either kind; what it points at when that is a whole thing and not a piece of exact geometry. */
  private referenceData(): { id: number; structure?: string } | undefined {
    const type = this.r.uint();
    if (type === T.referenceOnBase) return this.referenceOnBaseBody();
    if (type !== T.referenceOnTopology) throw new PrcDataError(`Expected a pointer, found a thing of kind ${type}`);
    this.r.uint();
    if (!this.r.bit()) return undefined;
    if (!this.r.bit()) this.uuid();
    this.r.uint();
    this.r.uint();
    for (let n = this.r.count(); n > 0; n--) this.r.uint();
    return undefined;
  }

  private contentEntityReference(type: number): Override | undefined {
    this.base(type);
    const graphics = this.readGraphics();
    this.r.uint();
    const target = this.r.bit() ? this.referenceData() : undefined;
    return target && { ...target, graphics };
  }

  /** How an assembly shows one thing under it; undefined when it does not say which thing. */
  entityReference(): Override | undefined {
    this.expect(T.entityReference);
    const found = this.contentEntityReference(T.entityReference);
    this.end(T.entityReference);
    return found;
  }

  filter(): void {
    this.expect(T.filter);
    this.base(T.filter);
    this.r.bit();
    for (let n = this.r.count(); n > 0; n--) this.r.uint();
    this.r.bit();
    for (let n = this.r.count(); n > 0; n--) this.entityReference();
    this.end(T.filter);
  }

  /** The surface type "plane", as views and cut planes carry it. */
  private plane(): void {
    this.expect(T.surfacePlane);
    if (this.r.bit()) {
      this.attributes();
      if (!this.r.bit()) this.name = this.r.string();
      this.r.uint();
    }
    this.r.uint();
    // Here a plane's placing is always given, by the byte that says which of its parts follow, and its two
    // directions are never swapped: real files have it so, whatever other surfaces do.
    this.cartesianBody(this.r.byte());
    for (let i = 0; i < 8; i++) this.r.double();
    this.extra(T.surfacePlane);
  }

  private light(): void {
    const type = this.r.uint();
    if (type < T.ambientLight || type > T.spotLight) throw new PrcDataError(`Expected a light, found a thing of kind ${type}`);
    this.base(type);
    for (let i = 0; i < 4; i++) this.r.uint();
    if (type === T.pointLight || type === T.spotLight) for (let i = 0; i < 6; i++) this.r.double();
    if (type === T.directionalLight) for (let i = 0; i < 4; i++) this.r.double();
    if (type === T.spotLight) for (let i = 0; i < 5; i++) this.r.double();
    this.extra(type);
  }

  sceneDisplay(): void {
    this.expect(T.sceneDisplay);
    this.base(T.sceneDisplay);
    this.r.bit();
    for (let n = this.r.count(); n > 0; n--) this.light();
    if (this.r.bit()) {
      this.expect(T.camera);
      this.base(T.camera);
      this.r.bit();
      for (let i = 0; i < 15; i++) this.r.double();
      this.extra(T.camera);
    }
    if (this.r.bit()) this.vector();
    for (let n = this.r.count(); n > 0; n--) this.plane();
    this.r.uint();
    this.r.uint();
    for (let n = this.r.count(); n > 0; n--) {
      this.r.uint();
      this.r.uint();
    }
    this.r.bit();
    this.extra(T.sceneDisplay);
  }

  private references(): void {
    for (let n = this.r.count(); n > 0; n--) this.referenceOnBase();
  }

  private annotationEntity(): void {
    const type = this.r.uint();
    if (type !== T.annotationItem && type !== T.annotationSet && type !== T.annotationReference) throw new PrcDataError(`Expected an annotation, found a thing of kind ${type}`);
    this.base(type);
    this.readGraphics();
    if (type === T.annotationItem) this.referenceOnBase();
    else if (type === T.annotationSet) for (let n = this.r.count(); n > 0; n--) this.annotationEntity();
    else this.references();
    this.end(type);
  }

  /** The dimensions and notes of a part or assembly; gives whether there were any. */
  markups(): boolean {
    let any = false;
    for (let n = this.r.count(); n > 0; n--, any = true) {
      this.expect(T.linkedItem);
      this.contentEntityReference(T.linkedItem);
      if (this.r.bit()) this.referenceData();
      for (let i = 0; i < 4; i++) this.r.bit();
      this.end(T.linkedItem);
    }
    for (let n = this.r.count(); n > 0; n--, any = true) {
      this.expect(T.leader);
      this.base(T.leader);
      this.readGraphics();
      this.references();
      this.references();
      this.r.uint();
      this.end(T.leader);
    }
    for (let n = this.r.count(); n > 0; n--, any = true) {
      this.expect(T.markup);
      this.base(T.markup);
      this.readGraphics();
      this.r.uint();
      this.r.uint();
      this.references();
      this.references();
      this.r.uint();
      this.end(T.markup);
    }
    for (let n = this.r.count(); n > 0; n--, any = true) this.annotationEntity();
    return any;
  }

  views(): void {
    for (let n = this.r.count(); n > 0; n--) {
      this.expect(T.view);
      this.base(T.view);
      this.readGraphics();
      this.references();
      this.plane();
      if (this.r.bit()) this.sceneDisplay();
      for (let i = 0; i < 3; i++) this.r.bit();
      this.references();
      for (let filters = this.r.count(); filters > 0; filters--) this.filter();
      this.end(T.view);
    }
  }
}

// ---- The sections --------------------------------------------------------------------

/** What a file says newer versions added to each kind of thing, each as a list of the schema's tokens. */
function readSchema(r: BitReader): Schema {
  const schema: Schema = new Map();
  for (let n = r.count(); n > 0; n--) {
    const type = r.uint();
    schema.set(type, Array.from({ length: r.count() }, () => r.uint()));
  }
  return schema;
}

/** Runs the reading of a section, adding to what it throws where in the section it had got to. */
function traced<R>(s: Section, read: () => R): R {
  try {
    return read();
  } catch (err) {
    if (err instanceof ModelError) throw err;
    throw new PrcDataError(`${err instanceof Error ? err.message : String(err)} (at bit ${s.r.at}, after ${s.trail.join(" ")})`);
  }
}

/**
 * Which of the shared colours a stored number names; -1 for none. Colours
 * are counted by their three parts, so the first is 1, the second 4, the
 * third 7.
 */
function colorAt(stored: number): number {
  return stored === 0 ? -1 : Math.floor((stored - 1) / 3);
}

function readGlobals(bytes: Uint8Array): { globals: Globals; schema: Schema } {
  const r = new BitReader(bytes);
  const schema = readSchema(r);
  const s = new Section(r, schema);
  return traced(s, () => readGlobalsBody(s, schema));
}

function readGlobalsBody(s: Section, schema: Schema): { globals: Globals; schema: Schema } {
  const r = s.r;
  s.expect(T.globals);
  s.base(T.globals);
  for (let n = r.count(); n > 0; n--) s.uuid();
  r.double();
  r.double();
  r.string();
  for (let n = r.count(); n > 0; n--) {
    r.string();
    r.uint();
    for (let keys = r.count(); keys > 0; keys--) {
      r.uint();
      r.byte();
    }
  }
  const globals: Globals = { colors: [], pictures: [], textures: [], materials: [], styles: [], systems: [] };
  for (let n = r.count(); n > 0; n--) globals.colors.push(s.vector());
  for (let n = r.count(); n > 0; n--) {
    s.expect(T.picture);
    const name = s.base(T.picture);
    globals.pictures.push({ name, format: r.int(), file: r.uint() - 1, width: r.uint(), height: r.uint() });
    s.extra(T.picture);
  }
  for (let n = r.count(); n > 0; n--) {
    s.expect(T.textureDefinition);
    s.base(T.textureDefinition);
    globals.textures.push(r.uint() - 1);
    const dimension = r.byte();
    if (r.int() === 3) {
      // Coordinates worked out by a rule: the rule, and where it is applied.
      r.int();
      if (r.int()) s.transformation();
    }
    r.uint();
    for (let i = r.count(); i > 0; i--) r.double();
    for (let i = r.count(); i > 0; i--) r.byte();
    if (r.int() === 3) for (let i = 0; i < 4; i++) r.double();
    if (r.int() !== 0) r.int();
    if (r.int() !== 0) r.int();
    if (r.byte() & 2) {
      r.int();
      r.double();
    }
    r.int();
    if (dimension > 1) r.int();
    if (dimension > 2) r.int();
    if (r.bit()) {
      // How the picture is moved over the surface.
      s.expect(713);
      r.bit();
      r.bit();
      r.bit();
      // A placing in two dimensions: a byte says which of its parts follow (a move, a turn given by one
      // direction, a scaling, a scaling for each direction, two free directions, a row for perspective).
      const behaviour = r.byte();
      const doubles = (behaviour & 1 ? 2 : 0) + (behaviour & 2 ? 2 : 0) + (behaviour & 8 ? 1 : 0) + (behaviour & 0x10 ? 2 : 0) + (behaviour & 0x20 ? 4 : 0) + (behaviour & 0x40 ? 3 : 0);
      for (let i = doubles; i > 0; i--) r.double();
      s.extra(713);
    }
    s.extra(T.textureDefinition);
  }
  for (let n = r.count(); n > 0; n--) {
    const type = r.uint();
    if (type === T.material) {
      const name = s.base(type);
      const [ambient, diffuse, emissive, specular] = [colorAt(r.uint()), colorAt(r.uint()), colorAt(r.uint()), colorAt(r.uint())];
      const shininess = r.double();
      r.double();
      const alpha = r.double();
      r.double();
      r.double();
      globals.materials.push({ kind: "generic", name, ambient, diffuse, emissive, specular, shininess, alpha });
    } else if (type === T.textureApplication) {
      s.base(type);
      const generic = r.uint() - 1;
      const definition = r.uint() - 1;
      r.uint();
      r.uint();
      globals.materials.push({ kind: "texture", generic, definition });
    } else throw new PrcDataError(`Expected a material, found a thing of kind ${type}`);
    s.extra(type);
  }
  for (let n = r.count(); n > 0; n--) {
    s.expect(T.linePattern);
    s.base(T.linePattern);
    for (let i = r.count(); i > 0; i--) r.double();
    r.double();
    r.bit();
    s.extra(T.linePattern);
  }
  for (let n = r.count(); n > 0; n--) {
    s.expect(T.style);
    s.base(T.style);
    r.double();
    r.bit();
    r.uint();
    const isMaterial = r.bit();
    const index = r.uint();
    const style: Style = { isMaterial, index: isMaterial ? index - 1 : colorAt(index), unlit: false };
    if (r.bit()) style.transparency = r.byte();
    if (r.bit()) style.unlit = (r.byte() & 8) !== 0;
    if (r.bit()) r.byte();
    if (r.bit()) r.byte();
    s.extra(T.style);
    globals.styles.push(style);
  }
  for (let n = r.count(); n > 0; n--) {
    const type = r.uint();
    s.base(type);
    r.uint();
    if (type === T.dottingPattern) {
      r.double();
      r.bit();
      r.int();
    } else if (type === T.hatchingPattern) {
      for (let lines = r.count(); lines > 0; lines--) {
        for (let i = 0; i < 5; i++) r.double();
        r.int();
      }
    } else if (type === T.solidPattern) {
      r.bit();
      r.uint();
    } else throw new PrcDataError(`A fill pattern of kind ${type} cannot be read`);
    s.extra(type);
  }
  for (let n = r.count(); n > 0; n--) {
    s.expect(T.coordinateSystem);
    s.itemContent(T.coordinateSystem);
    globals.systems.push(s.transformation());
    s.end(T.coordinateSystem);
  }
  s.end(T.globals);
  return { globals, schema };
}

function readItem(s: Section): Item {
  const r = s.r;
  const type = r.uint();
  if (type < T.brepModel || type > T.coordinateSystem) throw new PrcDataError(`Expected something a part shows, found a thing of kind ${type}`);
  const content = s.itemContent(type);
  const item: Item = { kind: "other", ...content };
  if (type === T.brepModel || type === T.curve || type === T.plane) {
    if (r.bit()) {
      r.uint();
      r.uint();
    }
    if (type === T.brepModel) r.bit();
    item.kind = content.tess >= 0 ? "mesh" : type === T.brepModel ? "exact" : "other";
  } else if (type === T.direction) {
    if (r.bit()) s.vector();
    s.vector();
  } else if (type === T.pointSet) {
    item.kind = "points";
    item.points = [];
    for (let n = r.count(); n > 0; n--) item.points.push(...s.vector());
  } else if (type === T.polyBrepModel) {
    r.bit();
    item.kind = "mesh";
  } else if (type === T.polyWire) item.kind = "mesh";
  else if (type === T.set) {
    item.kind = "set";
    item.children = [];
    for (let n = r.count(); n > 0; n--) item.children.push(readItem(s));
  } else s.transformation();
  s.end(type);
  return item;
}

/** The tree section, into `structure`; what was read before a failure is kept. */
function readTree(bytes: Uint8Array, structure: Structure, schema: Schema): void {
  const s = new Section(new BitReader(bytes), schema);
  traced(s, () => readTreeBody(s, structure));
}

function readTreeBody(s: Section, structure: Structure): void {
  const r = s.r;
  s.expect(T.tree);
  s.base(T.tree);
  for (let n = r.count(); n > 0; n--) {
    s.expect(T.part);
    const name = s.base(T.part);
    const id = s.id;
    const graphics = s.readGraphics();
    for (let i = 0; i < 6; i++) r.double();
    const items: Item[] = [];
    for (let count = r.count(); count > 0; count--) items.push(readItem(s));
    const markup = s.markups();
    s.views();
    s.end(T.part);
    structure.parts.push({ name, id, graphics, items, markup });
  }
  for (let n = r.count(); n > 0; n--) {
    s.expect(T.product);
    const name = s.base(T.product);
    const id = s.id;
    const graphics = s.readGraphics();
    const product: Product = { name, id, overrides: [], graphics, part: r.uint() - 1, prototype: r.uint() - 1, external: -1, sons: [], matrix: null, markup: false };
    if (product.prototype >= 0 && !r.bit()) product.prototypeIn = s.uuid();
    product.external = r.uint() - 1;
    if (product.external >= 0 && !r.bit()) product.externalIn = s.uuid();
    for (let sons = r.count(); sons > 0; sons--) product.sons.push(r.uint());
    r.byte();
    r.bit();
    r.double();
    r.byte();
    r.int();
    if (r.bit()) product.matrix = s.transformation();
    for (let refs = r.count(); refs > 0; refs--) {
      const override = s.entityReference();
      if (override) product.overrides.push(override);
    }
    product.markup = s.markups();
    s.views();
    if (r.bit()) s.filter();
    for (let filters = r.count(); filters > 0; filters--) s.filter();
    for (let scenes = r.count(); scenes > 0; scenes--) s.sceneDisplay();
    s.end(T.product);
    structure.products.push(product);
  }
  s.expect(T.fileStructure);
  s.base(T.fileStructure);
  r.uint();
  structure.root = r.uint() - 1;
  structure.treeRead = true;
}

const TEXTURED = 0xff00;
const ONE_NORMAL = 0x40000000;

function readFaces(s: Section): Tess {
  const r = s.r;
  r.bit();
  const points = Array.from({ length: r.count() }, () => r.double());
  r.bit();
  r.bit();
  const noNormals = r.bit();
  if (noNormals) {
    r.byte();
    r.double();
  }
  const normals = Array.from({ length: r.count() }, () => r.double());
  for (let n = r.count(); n > 0; n--) r.uint();
  const index = Array.from({ length: r.count() }, () => r.uint());
  const tess: Tess = { kind: "faces", points, normals, uvs: [], runs: [], colors: [], rgba: [] };
  for (let faces = r.count(); faces > 0; faces--) {
    s.expect(T.tessFace);
    const styles = Array.from({ length: r.count() }, () => r.uint() - 1);
    r.uint();
    for (let n = r.count(); n > 0; n--) r.uint();
    const used = r.uint();
    let at = r.uint();
    const sizes = Array.from({ length: r.count() }, () => r.uint());
    const perCorner = r.uint();
    const face = tess.colors.length;

    // The face's triangles, kind by kind in the order of the kinds' bits; `entity` counts triangles, fans and strips, each of which may have a style of its own.
    if (used & 0x1111) throw new PrcDataError("A mesh of many-sided faces cannot be read");
    let size = 0;
    let entity = 0;
    let corner = 0;
    const runs = new Map<number, FaceRun>();
    const styleOf = () => (styles.length === 0 ? -1 : styles.length === 1 ? styles[0] : (styles[entity] ?? styles[0]));
    const run = () => {
      const style = styleOf();
      let found = runs.get(style);
      if (!found) runs.set(style, (found = { style, corners: [] }));
      return found;
    };
    const next = () => {
      if (at >= index.length) throw new PrcDataError("A mesh's faces run past its data");
      return index[at++];
    };
    /** A corner as it is stored: a normal unless one is shared or none are kept, picture coordinates if the kind has them, and a point. */
    const read = (textured: boolean, shared: number | null): [number, number, number, number] => {
      const normal = shared !== null ? shared : noNormals ? -1 : next() / 3;
      let uv = -1;
      if (textured) for (let i = 0; i < Math.max(1, perCorner); i++) i === 0 ? (uv = next() / 2) : next();
      return [next() / 3, normal, uv, face * 0x1000000 + corner++];
    };
    for (let bit = 1; bit <= 15; bit++) {
      const flag = 1 << bit;
      if (!(used & flag)) continue;
      const textured = (flag & TEXTURED) !== 0;
      const kind = textured ? flag >> 8 : flag;
      if (size >= sizes.length) throw new PrcDataError("A mesh's faces run past its data");
      const count = sizes[size++];
      if (kind === 0x02 || kind === 0x20) {
        // Loose triangles; the second kind has one normal for each.
        for (let i = 0; i < count; i++, entity++) {
          const shared = kind === 0x20 && !noNormals ? next() / 3 : null;
          const into = run();
          for (let c = 0; c < 3; c++) into.corners.push(...read(textured, shared));
        }
        continue;
      }
      // Fans and strips: `count` of them, each with its number of points.
      const lengths = sizes.slice(size, size + count);
      if (lengths.length < count) throw new PrcDataError("A mesh's faces run past its data");
      size += count;
      for (const length of lengths) {
        const single = (kind === 0x40 || kind === 0x80) && (length & ONE_NORMAL) !== 0;
        const n = length & 0x3fffffff;
        const shared = single && !noNormals ? next() / 3 : null;
        const corners: [number, number, number, number][] = [];
        for (let i = 0; i < n; i++) corners.push(read(textured, shared));
        const into = run();
        const fan = kind === 0x04 || kind === 0x40;
        for (let i = 2; i < n; i++) {
          const triangle = fan ? [corners[0], corners[i - 1], corners[i]] : i % 2 ? [corners[i - 1], corners[i - 2], corners[i]] : [corners[i - 2], corners[i - 1], corners[i]];
          for (const c of triangle) into.corners.push(...c);
        }
        entity++;
      }
    }
    tess.runs.push(...runs.values());

    // A colour for each corner, each either new or the same as the one before.
    let colors = new Uint8Array(0);
    let rgba = false;
    if (r.bit()) {
      rgba = r.bit();
      if (r.bit()) throw new PrcDataError("Colours stored in a form that is not described");
      const each = rgba ? 4 : 3;
      colors = new Uint8Array(corner * each);
      for (let i = 0; i < corner; i++) {
        if (i > 0 && r.bit()) colors.copyWithin(i * each, (i - 1) * each, i * each);
        else for (let c = 0; c < each; c++) colors[i * each + c] = r.byte();
      }
    }
    // Without colours, corners that share a point and a normal are one vertex.
    if (!colors.length) for (const found of runs.values()) for (let c = 3; c < found.corners.length; c += 4) found.corners[c] = -1;
    tess.colors.push(colors);
    tess.rgba.push(rgba);
    if (styles.length) r.uint();
    s.extra(T.tessFace);
  }
  tess.uvs = Array.from({ length: r.count() }, () => r.double());
  return tess;
}

function readWire(s: Section): Tess {
  const r = s.r;
  r.bit();
  const points = Array.from({ length: r.count() }, () => r.double());
  const index = Array.from({ length: r.count() }, () => r.uint());
  const segments: number[] = [];
  let corners = 0;
  if (!index.length) {
    corners = points.length / 3;
    for (let i = 1; i < corners; i++) segments.push(i - 1, i);
  }
  let last = -1;
  for (let at = 0; at < index.length; ) {
    const head = index[at++];
    const n = head & 0x0fffffff;
    if (at + n > index.length) throw new PrcDataError("A wire runs past its data");
    const wire = index.slice(at, at + n).map((i) => i / 3);
    at += n;
    corners += n;
    if (head & 0x20000000 && last >= 0 && n) segments.push(last, wire[0]);
    for (let i = 1; i < n; i++) segments.push(wire[i - 1], wire[i]);
    if (head & 0x10000000 && n > 2) {
      segments.push(wire[n - 1], wire[0]);
      corners++;
    }
    if (n) last = wire[n - 1];
  }
  if (r.bit()) {
    // Colours along the wire: read past, as lines are drawn in their part's colour.
    const each = r.bit() ? 4 : 3;
    const perSegment = r.bit();
    if (r.bit()) throw new PrcDataError("Colours stored in a form that is not described");
    const count = perSegment ? segments.length / 2 : corners;
    for (let i = 0; i < count; i++) if (i === 0 || !r.bit()) for (let c = 0; c < each; c++) r.byte();
  }
  return { kind: "wire", points, segments };
}

/** A packed mesh walked out and put in the form the plain ones are read into. */
function fromPacked(packed: ReturnType<typeof readPackedTess>): Tess {
  const mesh = unpackTess(packed);
  const runs = new Map<number, FaceRun>();
  for (let k = 0; k < mesh.styles.length; k++) {
    let run = runs.get(mesh.styles[k]);
    if (!run) runs.set(mesh.styles[k], (run = { style: mesh.styles[k], corners: [] }));
    for (let c = k * 3; c < k * 3 + 3; c++) run.corners.push(mesh.cornerPoints[c], mesh.cornerNormals[c], mesh.cornerUvs[c], mesh.colors ? c : -1);
  }
  return { kind: "faces", points: mesh.points, normals: mesh.normals, uvs: mesh.uvs, runs: [...runs.values()], colors: mesh.colors ? [mesh.colors] : [], rgba: mesh.colors ? [true] : [] };
}

/** The meshes of a file structure, as far as they can be read: one in the packed form hides the place of those after it. */
function readTessellation(bytes: Uint8Array, structure: Structure, schema: Schema): void {
  const s = new Section(new BitReader(bytes), schema);
  const r = s.r;
  s.expect(T.tessellation);
  s.base(T.tessellation);
  const count = r.count();
  structure.tess = new Array<Tess | undefined>(count).fill(undefined);
  for (let i = 0; i < count; i++) {
    const type = r.uint();
    if (type === T.tess3d) {
      structure.tess[i] = readFaces(s);
      s.extra(type);
    } else if (type === T.tessWire) {
      structure.tess[i] = readWire(s);
      s.extra(type);
    }
    else if (type === T.tessMarkup) {
      r.bit();
      for (let n = r.count(); n > 0; n--) r.double();
      for (let n = r.count(); n > 0; n--) r.uint();
      for (let n = r.count(); n > 0; n--) r.string();
      r.string();
      r.byte();
      s.extra(type);
      structure.tess[i] = { kind: "markup" };
    } else if (type === T.tessCompressed) {
      // One that cannot be told apart from the bits hides the place of those after it; one whose parts do not fit together is only itself lost.
      let packed: ReturnType<typeof readPackedTess>;
      try {
        packed = readPackedTess(r);
        s.extra(type);
      } catch (err) {
        for (let rest = i; rest < count; rest++) structure.tess[rest] = { kind: "packed" };
        throw err;
      }
      try {
        structure.tess[i] = fromPacked(packed);
      } catch (err) {
        structure.tess[i] = { kind: "packed" };
        structure.problems.push(`mesh ${i}: ${String(err)}`);
      }
    } else throw new PrcDataError(`Expected a mesh, found a thing of kind ${type}`);
  }
}

// ---- The file ------------------------------------------------------------------------

function readFile(bytes: Uint8Array): { structures: Structure[]; roots: { structure: string; product: number }[] } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const u32 = () => {
    if (at + 4 > bytes.length) throw new PrcDataError("The file ends early");
    at += 4;
    return view.getUint32(at - 4, true);
  };
  const header = () => {
    if (at + 3 > bytes.length || bytes[at] !== 0x50 || bytes[at + 1] !== 0x52 || bytes[at + 2] !== 0x43) throw new ModelError("This is not a PRC model");
    at += 3;
    u32();
    u32();
    const id = [u32(), u32(), u32(), u32()].join("-");
    at += 16;
    return id;
  };
  const files = () => {
    const found: Uint8Array[] = [];
    for (let n = u32(); n > 0; n--) {
      const size = u32();
      if (at + size > bytes.length) throw new PrcDataError("The file ends early");
      found.push(bytes.subarray(at, at + size));
      at += size;
    }
    return found;
  };
  const unpack = (from: number) => inflateZlib(bytes, from).bytes;

  header();
  const described: { id: string; offsets: number[] }[] = [];
  const count = u32();
  if (count > 4096) throw new PrcDataError("The file's list of contents is damaged");
  for (let i = 0; i < count; i++) {
    const id = [u32(), u32(), u32(), u32()].join("-");
    u32();
    const sections = u32();
    if (sections > 64) throw new PrcDataError("The file's list of contents is damaged");
    described.push({ id, offsets: Array.from({ length: sections }, u32) });
  }
  const modelAt = u32();

  const structures: Structure[] = [];
  for (const { id, offsets } of described) {
    const structure: Structure = { id, files: [], globals: null, parts: [], products: [], root: -1, treeRead: false, tess: [], problems: [] };
    structures.push(structure);
    if (offsets.length < 4) continue;
    let schema: Schema = new Map();
    try {
      at = offsets[0];
      header();
      structure.files = files();
      ({ globals: structure.globals, schema } = readGlobals(unpack(offsets[1])));
    } catch (err) {
      if (err instanceof ModelError) throw err;
      structure.problems.push(`styles: ${String(err)}`);
    }
    try {
      readTree(unpack(offsets[2]), structure, schema);
    } catch (err) {
      // What was read of the tree is kept; `treeRead` says it is not whole.
      structure.problems.push(`tree: ${String(err)}`);
    }
    try {
      readTessellation(unpack(offsets[3]), structure, schema);
    } catch (err) {
      // The meshes read before the failure are kept.
      structure.problems.push(`meshes: ${String(err)}`);
    }
  }

  const roots: { structure: string; product: number }[] = [];
  try {
    const r = new BitReader(unpack(modelAt));
    const s = new Section(r, readSchema(r));
    s.expect(T.modelFile);
    s.base(T.modelFile);
    s.r.bit();
    s.r.double();
    for (let n = s.r.count(); n > 0; n--) {
      const structure = s.uuid();
      roots.push({ structure, product: s.r.uint() - 1 });
      s.r.bit();
    }
  } catch {
    // Without it, each file structure's own root is used.
  }
  return { structures, roots };
}

// ---- The scene -----------------------------------------------------------------------

/** Builds the scene's materials and meshes as they are asked for, each once. */
class Builder {
  scene: Scene = emptyScene();
  private notes = new Set<string>();
  private materials = new Map<string, number>();
  private textures = new Map<string, number>();
  private meshes = new Map<string, number>();
  constructor(private readonly structures: Structure[]) {}

  note(text: string): void {
    this.notes.add(text);
  }
  finish(): Scene {
    this.scene.notes = [...this.notes];
    return this.scene;
  }

  private texture(at: number, structure: Structure, definition: number): number | undefined {
    const key = `${at}/${definition}`;
    if (this.textures.has(key)) return this.textures.get(key);
    const picture = structure.globals?.pictures[structure.globals.textures[definition] ?? -1];
    if (!picture) return undefined;
    const bytes = structure.files[picture.file];
    const format = picture.format === 0 ? "png" : picture.format === 1 ? "jpeg" : undefined;
    if (!bytes || !format) this.note(NOTE_PICTURE);
    this.scene.textures.push({ name: picture.name, width: picture.width, height: picture.height, ...(bytes && format ? { format, bytes: bytes.slice() } : {}) });
    this.textures.set(key, this.scene.textures.length - 1);
    return this.scene.textures.length - 1;
  }

  /** The scene's material for one of a file structure's styles; -1 for none. `colored` is for a mesh that has colours of its own. */
  material(at: number, style: number, colored: boolean): number {
    const structure = this.structures[at];
    const globals = structure.globals;
    const found = globals?.styles[style];
    if (!globals || !found) {
      if (!colored) return -1;
      style = -1;
    }
    const key = `${at}/${style}/${colored}`;
    const known = this.materials.get(key);
    if (known !== undefined) return known;
    const black: Rgb3 = [0, 0, 0];
    const material: Material = { name: "", ambient: [0.2, 0.2, 0.2], diffuse: [0.8, 0.8, 0.8], specular: black, emissive: black, shininess: 0, opacity: 1, lit: true };
    if (globals && found) {
      const color = (i: number): Rgb3 => globals.colors[i] ?? black;
      material.lit = !found.unlit;
      if (found.transparency !== undefined) material.opacity = found.transparency / 255;
      let from = found.isMaterial ? globals.materials[found.index] : undefined;
      if (from?.kind === "texture") {
        const texture = this.texture(at, structure, from.definition);
        if (texture !== undefined) material.texture = texture;
        from = globals.materials[from.generic];
      }
      if (from?.kind === "generic") {
        material.name = from.name;
        material.ambient = color(from.ambient);
        material.diffuse = color(from.diffuse);
        material.emissive = color(from.emissive);
        material.specular = color(from.specular);
        material.shininess = Math.min(1, Math.max(0, from.shininess));
        material.opacity *= Math.min(1, Math.max(0, from.alpha));
      } else if (!found.isMaterial && globals.colors[found.index]) {
        material.diffuse = material.ambient = globals.colors[found.index];
      }
    }
    if (colored) material.vertexColors = true;
    this.scene.materials.push(material);
    this.materials.set(key, this.scene.materials.length - 1);
    return this.scene.materials.length - 1;
  }

  /** The scene's mesh for one of a file structure's, drawn in `style` wherever it names none of its own; undefined when it cannot be drawn. */
  mesh(at: number, index: number, style: number, name: string, fixed = false): number | undefined {
    const tess = this.structures[at].tess[index];
    if (!tess || tess.kind === "packed") {
      this.note(NOTE_PACKED);
      return undefined;
    }
    if (tess.kind === "markup") return undefined;
    const key = `${at}/${index}/${style}/${fixed}`;
    const known = this.meshes.get(key);
    if (known !== undefined) return known;
    const mesh = tess.kind === "wire" ? this.wire(at, tess, style, name) : this.faces(at, tess, style, name, fixed);
    if (!mesh.indices.length) return undefined;
    this.scene.meshes.push(mesh);
    this.meshes.set(key, this.scene.meshes.length - 1);
    return this.scene.meshes.length - 1;
  }

  private wire(at: number, tess: Extract<Tess, { kind: "wire" }>, style: number, name: string): Mesh {
    const count = Math.floor(tess.points.length / 3);
    const segments = tess.segments.every((i) => Number.isInteger(i) && i >= 0 && i < count) ? tess.segments : [];
    return {
      name,
      kind: "lines",
      positions: Float32Array.from(tess.points.slice(0, count * 3)),
      indices: Uint32Array.from(segments),
      groups: [{ start: 0, count: segments.length, material: this.material(at, style, false) }],
    };
  }

  points(at: number, points: number[], style: number, name: string): number {
    const count = Math.floor(points.length / 3);
    this.scene.meshes.push({
      name,
      kind: "points",
      positions: Float32Array.from(points),
      indices: Uint32Array.from({ length: count }, (_, i) => i),
      groups: [{ start: 0, count, material: this.material(at, style, false) }],
    });
    return this.scene.meshes.length - 1;
  }

  private faces(at: number, tess: Extract<Tess, { kind: "faces" }>, style: number, name: string, fixed: boolean): Mesh {
    const nPoints = Math.floor(tess.points.length / 3);
    const nNormals = Math.floor(tess.normals.length / 3);
    const nUvs = Math.floor(tess.uvs.length / 2);
    const colored = tess.colors.some((c) => c.length > 0);
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];
    const groups: MeshGroup[] = [];
    const seen = new Map<string, number>();
    let hasNormals = nNormals > 0;
    let hasUvs = false;
    // Runs of one material are put side by side, so that each material is drawn once.
    const byMaterial = new Map<number, FaceRun[]>();
    for (const run of tess.runs) {
      const material = this.material(at, run.style >= 0 && !fixed ? run.style : style, colored);
      byMaterial.set(material, [...(byMaterial.get(material) ?? []), run]);
    }
    for (const [material, runs] of byMaterial) {
      const start = indices.length;
      for (const run of runs) {
        for (let c = 0; c + 3 < run.corners.length; c += 4) {
          const [point, normal, uv, color] = run.corners.slice(c, c + 4);
          if (!Number.isInteger(point) || point < 0 || point >= nPoints) throw new PrcDataError("A mesh points outside its data");
          const key = `${point}/${normal}/${uv}/${color}`;
          let vertex = seen.get(key);
          if (vertex === undefined) {
            vertex = positions.length / 3;
            seen.set(key, vertex);
            positions.push(tess.points[point * 3], tess.points[point * 3 + 1], tess.points[point * 3 + 2]);
            if (Number.isInteger(normal) && normal >= 0 && normal < nNormals) normals.push(tess.normals[normal * 3], tess.normals[normal * 3 + 1], tess.normals[normal * 3 + 2]);
            else {
              normals.push(0, 0, 0);
              hasNormals = false;
            }
            if (Number.isInteger(uv) && uv >= 0 && uv < nUvs) {
              uvs.push(tess.uvs[uv * 2], tess.uvs[uv * 2 + 1]);
              hasUvs = true;
            } else uvs.push(0, 0);
            const face = color < 0 ? -1 : Math.floor(color / 0x1000000);
            const bytes = tess.colors[face];
            if (bytes?.length) {
              const each = tess.rgba[face] ? 4 : 3;
              const from = (color % 0x1000000) * each;
              colors.push(bytes[from] / 255, bytes[from + 1] / 255, bytes[from + 2] / 255, each === 4 ? bytes[from + 3] / 255 : 1);
            } else colors.push(1, 1, 1, 1);
          }
          indices.push(vertex);
        }
      }
      if (indices.length > start) groups.push({ start, count: indices.length - start, material });
    }
    return {
      name,
      kind: "triangles",
      positions: Float32Array.from(positions),
      ...(hasNormals ? { normals: Float32Array.from(normals) } : {}),
      ...(colored ? { colors: Float32Array.from(colors) } : {}),
      ...(hasUvs ? { uvs: Float32Array.from(uvs) } : {}),
      indices: Uint32Array.from(indices),
      groups,
    };
  }
}

/**
 * What a PRC file holds, counted, and what stopped its reading: for finding
 * out why a file cannot be shown. Throws as readPrc does for what is not PRC.
 */
export function prcContents(bytes: Uint8Array): { parts: number; products: number; treeRead: boolean; meshes: Record<string, number>; items: Record<string, number>; problems: string[] }[] {
  return readFile(bytes).structures.map((structure) => {
    const meshes: Record<string, number> = {};
    for (const tess of structure.tess) meshes[tess?.kind ?? "unread"] = (meshes[tess?.kind ?? "unread"] ?? 0) + 1;
    const items: Record<string, number> = {};
    const count = (item: Item) => {
      items[item.kind] = (items[item.kind] ?? 0) + 1;
      item.children?.forEach(count);
    };
    for (const part of structure.parts) part.items.forEach(count);
    return { parts: structure.parts.length, products: structure.products.length, treeRead: structure.treeRead, meshes, items, problems: structure.problems };
  });
}

/** A PRC file's model as a scene. Throws ModelError for a file that is not PRC, or none of whose parts can be drawn. */
export function readPrc(bytes: Uint8Array): Scene {
  let file: ReturnType<typeof readFile>;
  try {
    file = readFile(bytes);
  } catch (err) {
    if (err instanceof ModelError) throw err;
    throw new ModelError(PRC_UNREADABLE);
  }
  const { structures, roots } = file;
  const builder = new Builder(structures);
  const scene = builder.scene;
  const byId = new Map(structures.map((s, i) => [s.id, i]));
  const shown = (g: Graphics) => (g.behaviour & SHOWN) !== 0;

  /**
   * How a thing is shown: with its own style when it has one, else with the
   * one handed down. `fixed` is for a style that things further down may not
   * change, which a thing can ask for its own style to be.
   */
  interface Look {
    style: number;
    fixed: boolean;
  }
  const lookOf = (g: Graphics, from: Look): Look => {
    if (from.fixed || g.style < 0) return from;
    return { style: g.style, fixed: (g.behaviour & STYLE_FROM_ABOVE) !== 0 };
  };
  // What the assemblies being walked through say of the things under them, the nearest the root first for each thing.
  const overrides = new Map<string, Graphics[]>();
  /**
   * The graphics of a thing as the assemblies above it would have them: the
   * outermost assembly that speaks of it is heard, on whether it is shown and,
   * when it names a style, on that too. `style` is the thing's own.
   */
  const graphicsOf = (at: number, id: number, own: Graphics, style = own.style): Graphics => {
    const said = overrides.get(`${at}/${id}`)?.[0] ?? own;
    return said.style >= 0 ? said : { ...said, style };
  };

  const addItem = (at: number, item: Item, parent: number, from: Look): void => {
    const graphics = graphicsOf(at, item.id, item.graphics);
    if (graphics.behaviour & REMOVED) return;
    const look = lookOf(graphics, from);
    const system = structures[at].globals?.systems[item.system];
    const node = { name: item.name, parent, matrix: system ? system.slice() : IDENTITY.slice(), visible: shown(graphics) };
    if (item.kind === "set") {
      scene.nodes.push({ ...node, kind: "group" });
      const me = scene.nodes.length - 1;
      for (const child of item.children ?? []) addItem(at, child, me, look);
    } else if (item.kind === "mesh") {
      let mesh: number | undefined;
      try {
        mesh = builder.mesh(at, item.tess, look.style, item.name, look.fixed);
      } catch {
        builder.note(NOTE_PACKED);
      }
      if (mesh !== undefined) scene.nodes.push({ ...node, kind: "model", mesh });
    } else if (item.kind === "points" && item.points?.length) {
      scene.nodes.push({ ...node, kind: "model", mesh: builder.points(at, item.points, look.style, item.name) });
    } else if (item.kind === "exact") builder.note(NOTE_EXACT);
  };

  const addProduct = (at: number, index: number, parent: number, from: Look, depth: number): void => {
    const structure = structures[at];
    const product = structure.products[index];
    if (!product || depth > 64) return;
    // What a product does not say for itself is as the one it copies has it, and so on back; one with nothing
    // to show, even so, shows what the product that holds its content shows.
    const chain: { product: Product; at: number }[] = [];
    for (let next: Product | undefined = product, nextAt = at; next && chain.length < 16 && !chain.some((link) => link.product === next); ) {
      chain.push({ product: next, at: nextAt });
      const [index, where]: [number, string | undefined] = next.prototype >= 0 ? [next.prototype, next.prototypeIn] : [next.external, next.externalIn];
      nextAt = where === undefined ? nextAt : (byId.get(where) ?? -1);
      next = structures[nextAt]?.products[index];
    }
    const own = chain.find((link) => link.product.graphics.style >= 0)?.product.graphics.style ?? -1;
    const graphics = graphicsOf(at, product.id, product.graphics, own);
    if (graphics.behaviour & REMOVED) return;
    const look = lookOf(graphics, from);
    if (chain.some((link) => link.product.markup)) builder.note(NOTE_MARKUP);
    const matrix = chain.find((link) => link.product.matrix)?.product.matrix;
    scene.nodes.push({ name: product.name, parent, matrix: matrix ? matrix.slice() : IDENTITY.slice(), kind: "group", visible: shown(graphics) });
    const me = scene.nodes.length - 1;
    // What this assembly says of things under it holds while they are walked; what it says itself comes before what its original says.
    const keys: string[] = [];
    for (const link of chain)
      for (const override of link.product.overrides) {
        const where = override.structure === undefined ? link.at : byId.get(override.structure);
        if (where === undefined) continue;
        const key = `${where}/${override.id}`;
        overrides.set(key, [...(overrides.get(key) ?? []), override.graphics]);
        keys.push(key);
      }
    const withPart = chain.find((link) => link.product.part >= 0);
    const part = withPart && structures[withPart.at].parts[withPart.product.part];
    if (withPart && part) {
      if (part.markup) builder.note(NOTE_MARKUP);
      const partLook = lookOf(graphicsOf(withPart.at, part.id, part.graphics), look);
      for (const item of part.items) addItem(withPart.at, item, me, partLook);
    }
    const withSons = chain.find((link) => link.product.sons.length);
    if (withSons) for (const son of withSons.product.sons) addProduct(withSons.at, son, me, look, depth + 1);
    for (const key of keys.reverse()) {
      const left = overrides.get(key)!.slice(0, -1);
      if (left.length) overrides.set(key, left);
      else overrides.delete(key);
    }
  };

  const whole = structures.length > 0 && structures.every((s) => s.treeRead);
  if (whole) {
    const tops = roots.filter((root) => byId.has(root.structure)).map((root) => ({ at: byId.get(root.structure)!, product: root.product }));
    if (!tops.length) structures.forEach((s, at) => s.root >= 0 && tops.push({ at, product: s.root }));
    for (const top of tops) addProduct(top.at, top.product, -1, { style: -1, fixed: false }, 0);
  }
  if (!scene.nodes.some((node) => node.mesh !== undefined)) {
    // The tree gave nothing to draw: show every mesh that could be read, unplaced.
    const flat = new Builder(structures);
    flat.scene.nodes.push({ name: "Model", parent: -1, matrix: IDENTITY.slice(), kind: "group", visible: true });
    structures.forEach((structure, at) =>
      structure.tess.forEach((tess, index) => {
        if (tess?.kind === "packed") flat.note(NOTE_PACKED);
        if (tess?.kind !== "faces" && tess?.kind !== "wire") return;
        try {
          const mesh = flat.mesh(at, index, -1, `Part ${index + 1}`);
          if (mesh !== undefined) flat.scene.nodes.push({ name: `Part ${index + 1}`, parent: 0, matrix: IDENTITY.slice(), kind: "model", mesh, visible: true });
        } catch {
          flat.note(NOTE_PACKED);
        }
      }),
    );
    if (flat.scene.nodes.length < 2) throw new ModelError(PRC_UNREADABLE);
    if (!whole || structures.some((s) => s.products.length > 1)) flat.note(NOTE_FLAT);
    return flat.finish();
  }
  return builder.finish();
}
