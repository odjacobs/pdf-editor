/// The shapes of a U3D file: its "continuous level of detail" meshes, line
/// sets and point sets (ECMA-363, 9.6).
///
/// A mesh comes as a base mesh, written out in full, followed by updates
/// that each add one position by splitting an existing one: new faces are
/// added beside the split, and some faces that used the old position move
/// to the new. The updates are written against predictions made from the
/// mesh as it stands, so reading them means building the mesh exactly as the
/// writer did, step by step.
///
/// The order of the fields, the numbering of the coder's contexts and the
/// rules for predicting which faces move are those of Intel's reference
/// reader (the Universal 3D Sample Software, Apache License 2.0, files
/// CIFXAuthorCLODDecoder_S/_P.cpp, CIFXLineSetDecoder.cpp,
/// CIFXPointSetDecoder.cpp and IFXACContext.h), since the standard's text
/// leaves them open and that reader is what the files in use were made to
/// suit. This is a fresh writing of that logic, not a copy of its code.
import { STATIC, type BitReader } from "./u3d-bits";
import { ModelError } from "./scene";

/** What one of a shape's shading groups carries at each corner besides position and normal. */
export interface Shading {
  diffuse: boolean;
  specular: boolean;
  /** How many layers of picture coordinates. */
  layers: number;
}

/** A shape as the scene wants it: corners that share everything joined into one vertex, faces gathered by shading group. */
export interface ReadShape {
  kind: "triangles" | "lines" | "points";
  positions: Float32Array;
  normals?: Float32Array;
  colors?: Float32Array;
  uvs?: Float32Array;
  indices: Uint32Array;
  /** Runs of `indices`, each drawn with one of the shape's shading groups. */
  groups: { start: number; count: number; shading: number }[];
}

const MOST_LAYERS = 8;
/** More elements than this in one shape is taken for a damaged file, not a model. */
const MOST_ELEMENTS = 50_000_000;

// The coder's contexts, by the numbers the reference reader gives them.
const C = {
  baseShading: 1,
  newFaces: 1,
  orientation: 2,
  thirdType: 3,
  localThird: 4,
  stayMove: 15,
  positionSigns: 20,
  positionX: 21,
  positionY: 22,
  positionZ: 23,
  texCoordSplitType: 29,
  texCoordSigns: 32,
  texCoordU: 33,
  texCoordV: 34,
  texCoordS: 35,
  texCoordT: 36,
  texCoordDup: 39,
  localNormals: 40,
  normalSigns: 41,
  normalX: 42,
  normalY: 43,
  normalZ: 44,
  normalIndex: 45,
  colorSplitType: 55,
  colorDup: 56,
  colorR: 60,
  colorG: 61,
  colorB: 62,
  colorA: 63,
  shading: 65,
  newDiffuseCount: 99,
  diffuseSign: 100,
  newSpecularCount: 101,
  specularSign: 102,
  texCoordSign: 103,
  diffuseKeepChange: 104,
  specularKeepChange: 109,
  texCoordKeepChange: 114,
  colorSplitLocal: 119,
  colorSplitGlobal: 120,
  texCoordSplitLocal: 121,
  texCoordSplitGlobal: 122,
  newTexCoordCount: 123,
} as const;

const damaged = (): never => {
  throw new ModelError("The model's data is damaged");
};
const sane = (n: number) => (n <= MOST_ELEMENTS ? n : damaged());
const signed = (sign: number, magnitude: number, step: number) => (sign ? -step * magnitude : step * magnitude);

function readShadings(r: BitReader, count: number): Shading[] {
  const out: Shading[] = [];
  for (let i = 0; i < sane(count); i++) {
    const attributes = r.u32();
    const layers = r.u32();
    if (layers > MOST_LAYERS) damaged();
    for (let l = 0; l < layers; l++) r.u32(); // how many dimensions the layer's coordinates have
    r.u32(); // the group's number before the file was written
    out.push({ diffuse: !!(attributes & 1), specular: !!(attributes & 2), layers });
  }
  return out;
}

interface Quant {
  position: number;
  normal: number;
  texCoord: number;
  diffuse: number;
  specular: number;
}
function readQuant(r: BitReader): Quant {
  // Three quality figures come first; they are for show only.
  r.u32();
  r.u32();
  r.u32();
  return { position: r.f32(), normal: r.f32(), texCoord: r.f32(), diffuse: r.f32(), specular: r.f32() };
}

/** Put a number into a list kept with the largest first, unless it is there already. */
function insert(list: number[], value: number): void {
  let i = 0;
  while (i < list.length && list[i] > value) i++;
  if (list[i] !== value) list.splice(i, 0, value);
}
function remove(list: number[], value: number): void {
  const at = list.indexOf(value);
  if (at >= 0) list.splice(at, 1);
}

// ---- Meshes ----------------------------------------------------------------------

export class MeshReader {
  private excludeNormals = false;
  private shadings: Shading[] = [];
  private quant: Quant = { position: 1, normal: 1, texCoord: 1, diffuse: 1, specular: 1 };
  /** How many positions the whole mesh has. */
  private maxResolution = 0;

  private positions: number[] = [];
  private normals: number[] = [];
  private diffuse: number[] = [];
  private specular: number[] = [];
  private texCoords: number[] = [];
  /** How many of each are in use: values for an update in hand are stored beyond these until it is applied. */
  private nPositions = 0;
  private nNormals = 0;
  private nDiffuse = 0;
  private nSpecular = 0;
  private nTexCoords = 0;
  private nFaces = 0;
  /** Normals up to here were written out in the file; later ones are worked out from the faces. */
  private givenNormals = 0;

  private faceShading: number[] = [];
  private facePosition: number[] = [];
  private faceNormal: number[] = [];
  private faceDiffuse: number[] = [];
  private faceSpecular: number[] = [];
  private faceTexCoord: number[][] = [];
  /** For each position, the faces using it, largest number first. */
  private adjacency: number[][] = [];

  /** Whether the file's updates stopped short of the whole mesh. */
  get partial(): boolean {
    return this.nPositions < this.maxResolution;
  }
  get empty(): boolean {
    return this.nFaces === 0;
  }

  /** The declaration: sizes, shading groups and the steps values were rounded to. Starts after the name and chain index. */
  declare(r: BitReader): void {
    this.excludeNormals = !!(r.u32() & 1);
    // The sizes of the whole mesh: faces, positions, normals, colours, picture coordinates.
    for (let i = 0; i < 6; i++) sane(r.u32());
    this.shadings = readShadings(r, r.u32());
    sane(r.u32()); // how many positions the base mesh gives
    this.maxResolution = sane(r.u32());
    this.quant = readQuant(r);
    this.faceTexCoord = Array.from({ length: Math.max(0, ...this.shadings.map((s) => s.layers)) }, () => []);
    // Crease, update and tolerance figures and the skeleton follow; nothing here needs them.
  }

  private shadingOf(face: number): Shading {
    return this.shadings[this.faceShading[face]] ?? damaged();
  }

  private adjacent(position: number): number[] {
    return (this.adjacency[position] ??= []);
  }

  /** Which corner of a face uses a position; -1 when none does. */
  private cornerAt(face: number, position: number): number {
    const p = this.facePosition;
    return p[face * 3] === position ? 0 : p[face * 3 + 1] === position ? 1 : p[face * 3 + 2] === position ? 2 : -1;
  }

  /** The values of one kind used at a position by the faces around it, largest index first, each once. */
  private usedAt(position: number, of: number[], has: (s: Shading) => boolean): number[] {
    const out: number[] = [];
    for (const face of this.adjacent(position)) {
      if (!has(this.shadingOf(face))) continue;
      const corner = this.cornerAt(face, position);
      if (corner >= 0) insert(out, of[face * 3 + corner]);
    }
    return out;
  }
  private diffuseAt = (position: number) => this.usedAt(position, this.faceDiffuse, (s) => s.diffuse);
  private specularAt = (position: number) => this.usedAt(position, this.faceSpecular, (s) => s.specular);
  private texCoordAt = (layer: number, position: number) => this.usedAt(position, this.faceTexCoord[layer], (s) => s.layers > layer);

  private addFace(shading: number): number {
    const face = this.faceShading.length;
    this.faceShading.push(shading);
    this.facePosition.push(0, 0, 0);
    this.faceNormal.push(0, 0, 0);
    this.faceDiffuse.push(0, 0, 0);
    this.faceSpecular.push(0, 0, 0);
    for (const layer of this.faceTexCoord) layer.push(0, 0, 0);
    return face;
  }

  /** The base mesh: everything written out in full. Starts after the name and chain index. */
  base(r: BitReader): void {
    if (this.nFaces || this.nPositions) return;
    const faces = sane(r.u32());
    const positions = sane(r.u32());
    const normals = sane(r.u32());
    const diffuse = sane(r.u32());
    const specular = sane(r.u32());
    const texCoords = sane(r.u32());
    for (let i = 0; i < positions * 3; i++) this.positions.push(r.f32());
    for (let i = 0; i < normals * 3; i++) this.normals.push(r.f32());
    for (let i = 0; i < diffuse * 4; i++) this.diffuse.push(r.f32());
    for (let i = 0; i < specular * 4; i++) this.specular.push(r.f32());
    for (let i = 0; i < texCoords * 4; i++) this.texCoords.push(r.f32());
    const index = (count: number) => {
      const value = r.cu32(STATIC + count);
      return value < count ? value : damaged();
    };
    for (let i = 0; i < faces; i++) {
      const face = this.addFace(r.cu32(C.baseShading));
      const shading = this.shadingOf(face);
      for (let corner = 0; corner < 3; corner++) {
        const at = face * 3 + corner;
        this.facePosition[at] = index(positions);
        if (!this.excludeNormals) this.faceNormal[at] = index(normals);
        if (shading.diffuse) this.faceDiffuse[at] = index(diffuse);
        if (shading.specular) this.faceSpecular[at] = index(specular);
        for (let layer = 0; layer < shading.layers; layer++) this.faceTexCoord[layer][at] = index(texCoords);
      }
      for (let corner = 0; corner < 3; corner++) insert(this.adjacent(this.facePosition[face * 3 + corner]), face);
    }
    this.nFaces = faces;
    this.nPositions = positions;
    this.nNormals = this.givenNormals = normals;
    this.nDiffuse = diffuse;
    this.nSpecular = specular;
    this.nTexCoords = texCoords;
  }

  /**
   * A run of updates, each adding one position. Starts after the name and
   * chain index. Gives false, reading nothing, when the run does not begin
   * where the mesh now ends (a block is missing or out of order).
   */
  progressive(r: BitReader): boolean {
    const start = r.u32();
    const end = sane(r.u32());
    if (start !== this.nPositions) return false;
    // What the last new face used at each of its three kinds of corner, for "the same again".
    const previous = { diffuse: [0, 0, 0], specular: [0, 0, 0], texCoord: [0, 0, 0] };
    for (let current = start; current < end; current++) this.update(r, current, previous);
    return true;
  }

  /** New values of one four-part kind (colours, picture coordinates): each a rounded difference from the average of those in use at the split position. */
  private newValues(r: BitReader, count: number, signs: number, contexts: readonly number[], step: number, used: number[], values: number[], have: number): void {
    if (!count) return;
    const predicted = [0, 0, 0, 0];
    for (const index of used) for (let k = 0; k < 4; k++) predicted[k] += values[index * 4 + k] ?? 0;
    if (used.length) for (let k = 0; k < 4; k++) predicted[k] /= used.length;
    values.length = have * 4;
    for (let j = 0; j < count; j++) {
      const sign = r.cu8(signs);
      for (let k = 0; k < 4; k++) values.push(predicted[k] + signed(sign & (1 << k), r.cu32(contexts[k]), step));
    }
  }

  private update(r: BitReader, current: number, previous: { diffuse: number[]; specular: number[]; texCoord: number[] }): void {
    const split = r.cu32(STATIC + current);
    if (current > 0 && split >= current) damaged();
    const splitFaces = this.adjacent(split);
    // The positions around the split one: what a new face's third corner is most likely to be.
    const around: number[] = [];
    for (const face of splitFaces) for (let c = 0; c < 3; c++) insert(around, this.facePosition[face * 3 + c]);
    remove(around, split);

    const colorContexts = [C.colorR, C.colorG, C.colorB, C.colorA];
    const newDiffuse = r.cu16(C.newDiffuseCount);
    this.newValues(r, newDiffuse, C.diffuseSign, colorContexts, this.quant.diffuse, newDiffuse ? this.diffuseAt(split) : [], this.diffuse, this.nDiffuse);
    const newSpecular = r.cu16(C.newSpecularCount);
    this.newValues(r, newSpecular, C.specularSign, colorContexts, this.quant.specular, newSpecular ? this.specularAt(split) : [], this.specular, this.nSpecular);
    const newTexCoords = r.cu16(C.newTexCoordCount);
    const usedTexCoords = newTexCoords && this.faceTexCoord.length ? this.texCoordAt(0, split) : [];
    this.newValues(r, newTexCoords, C.texCoordSign, [C.texCoordU, C.texCoordV, C.texCoordS, C.texCoordT], this.quant.texCoord, usedTexCoords, this.texCoords, this.nTexCoords);

    // The new faces: each has the split position, the new one, and a third.
    const newFaces = sane(r.cu32(C.newFaces));
    const firstNew = this.nFaces;
    this.faceShading.length = firstNew;
    this.facePosition.length = this.faceNormal.length = this.faceDiffuse.length = this.faceSpecular.length = firstNew * 3;
    for (const layer of this.faceTexCoord) layer.length = firstNew * 3;
    const leftThirds = new Set<number>();
    const rightThirds = new Set<number>();
    for (let j = 0; j < newFaces; j++) {
      const face = this.addFace(r.cu32(C.shading));
      this.shadingOf(face);
      const orientation = r.cu8(C.orientation);
      let third: number;
      if (r.cu8(C.thirdType) === 1) {
        const local = r.cu32(C.localThird);
        third = local < around.length ? around[local] : damaged();
      } else {
        third = r.cu32(STATIC + current);
        if (third >= Math.max(current, 1)) damaged();
        insert(around, third);
      }
      const at = face * 3;
      if (orientation === 1) {
        leftThirds.add(third);
        this.facePosition[at] = split;
        this.facePosition[at + 1] = current;
      } else if (orientation === 2) {
        rightThirds.add(third);
        this.facePosition[at] = current;
        this.facePosition[at + 1] = split;
      } else damaged();
      this.facePosition[at + 2] = third;
    }

    // Which of the faces that used the split position move to the new one. The guess the coder was given for each
    // comes from the new faces (a face sharing an edge with one lies on a known side of it), failing that from the
    // faces already decided.
    const moves: { face: number; corner: number }[] = [];
    const movedWith = new Set<number>();
    const stayedWith = new Set<number>();
    for (const face of splitFaces) {
      const corner = this.cornerAt(face, split);
      const a = this.facePosition[face * 3];
      const b = this.facePosition[face * 3 + 1];
      const c = this.facePosition[face * 3 + 2];
      let guess = 0;
      if (corner >= 0) {
        const next = this.facePosition[face * 3 + ((corner + 1) % 3)];
        const last = this.facePosition[face * 3 + ((corner + 2) % 3)];
        if (rightThirds.has(next)) guess = 1;
        else if (rightThirds.has(last)) guess = 2;
        else if (leftThirds.has(next)) guess = 2;
        else if (leftThirds.has(last)) guess = 1;
      }
      if (!guess && (movedWith.has(a) || movedWith.has(b) || movedWith.has(c))) guess = 3;
      if (!guess && (stayedWith.has(a) || stayedWith.has(b) || stayedWith.has(c))) guess = 4;
      const into = r.cu8(C.stayMove + guess) === 1 ? movedWith : stayedWith;
      if (into === movedWith) moves.push({ face, corner });
      into.add(a).add(b).add(c);
      into.delete(split);
    }

    // For each face that moves: whether what else it has at that corner changes too. Changes wait until the update is applied.
    const changes: { list: number[]; at: number; value: number }[] = [];
    const change = (list: number[], at: number, keepChange: number, have: number, local: () => number[]) => {
      if (r.cu8(keepChange) !== 1) return;
      const type = r.cu8(keepChange + 1);
      const index = r.cu32(keepChange + 1 + (type === 1 ? 1 : type === 2 ? 2 : 3));
      const value = type === 1 ? have + index : type === 2 ? (local()[index] ?? damaged()) : index;
      changes.push({ list, at, value });
    };
    for (const { face, corner } of moves) {
      if (corner < 0) damaged();
      const shading = this.shadingOf(face);
      const at = face * 3 + corner;
      if (shading.diffuse) change(this.faceDiffuse, at, C.diffuseKeepChange, this.nDiffuse, () => this.diffuseAt(split));
      if (shading.specular) change(this.faceSpecular, at, C.specularKeepChange, this.nSpecular, () => this.specularAt(split));
      for (let layer = 0; layer < shading.layers; layer++) change(this.faceTexCoord[layer], at, C.texCoordKeepChange, this.nTexCoords, () => this.texCoordAt(layer, split));
    }

    // The rest of each new face: which colours and picture coordinates its corners use.
    const pick = (dup: number, bit: number, was: number, typeContext: number, localContext: number, local: number[]): number => {
      if (dup & bit) return was;
      if (r.cu8(typeContext) !== 2) return r.cu32(localContext + 1);
      const index = r.cu32(localContext);
      return local[index] ?? damaged();
    };
    for (let j = 0; j < newFaces; j++) {
      const face = firstNew + j;
      const shading = this.shadingOf(face);
      const newCorner = this.cornerAt(face, current);
      const splitCorner = newCorner === 0 ? 1 : 0;
      const thirdCorner = 2;
      const third = this.facePosition[face * 3 + thirdCorner];
      const corners = [splitCorner, newCorner, thirdCorner];
      const fill = (list: number[], dupContext: number, typeContext: number, localContext: number, was: number[], atSplit: number[], atThird: number[]) => {
        const dup = r.cu8(dupContext);
        const sets = [atSplit, atSplit, atThird];
        for (let k = 0; k < 3; k++) list[face * 3 + corners[k]] = was[k] = pick(dup, 1 << k, was[k], typeContext, localContext, sets[k]);
      };
      if (shading.diffuse) fill(this.faceDiffuse, C.colorDup, C.colorSplitType, C.colorSplitLocal, previous.diffuse, this.diffuseAt(split), this.diffuseAt(third));
      if (shading.specular) fill(this.faceSpecular, C.colorDup, C.colorSplitType, C.colorSplitLocal, previous.specular, this.specularAt(split), this.specularAt(third));
      for (let layer = 0; layer < shading.layers; layer++) {
        fill(this.faceTexCoord[layer], C.texCoordDup, C.texCoordSplitType, C.texCoordSplitLocal, previous.texCoord, this.texCoordAt(layer, split), this.texCoordAt(layer, third));
      }
    }

    // The faces around each position, brought up to date.
    for (const { face } of moves) {
      remove(splitFaces, face);
      insert(this.adjacent(current), face);
    }
    for (let j = 0; j < newFaces; j++) for (let c = 0; c < 3; c++) insert(this.adjacent(this.facePosition[(firstNew + j) * 3 + c]), firstNew + j);
    // The positions whose normals this update rewrites: those of the faces now at the new position, as their corners stood before the move.
    const touched: number[] = [];
    for (const face of this.adjacent(current)) for (let c = 0; c < 3; c++) insert(touched, this.facePosition[face * 3 + c]);

    // The new position, as a rounded difference from the one it was split from.
    const sign = r.cu8(C.positionSigns);
    this.positions.length = current * 3;
    for (let k = 0; k < 3; k++) {
      const from = current > 0 ? (this.positions[split * 3 + k] ?? 0) : 0;
      this.positions.push(from + signed(sign & (1 << k), r.cu32(C.positionX + k), this.quant.position));
    }

    // The update takes effect.
    for (const { face, corner } of moves) this.facePosition[face * 3 + corner] = current;
    for (const { list, at, value } of changes) list[at] = value;
    this.nFaces += newFaces;
    this.nPositions = current + 1;
    this.nDiffuse += newDiffuse;
    this.nSpecular += newSpecular;
    this.nTexCoords += newTexCoords;

    if (this.excludeNormals) return;
    // New normals at each of those positions, and which of them each face there takes. Their values are written as
    // differences from a prediction; they are read past here, and worked out from the faces at the end instead, which
    // keeps the file's choice of which corners share a normal (its smooth and sharp edges) without the prediction.
    let added = 0;
    for (const position of touched) {
      const faces = this.adjacent(position);
      const count = sane(r.cu32(C.localNormals));
      for (let k = 0; k < count; k++) {
        r.cu8(C.normalSigns);
        r.cu32(C.normalX);
        r.cu32(C.normalY);
        r.cu32(C.normalZ);
      }
      for (const face of faces) {
        const local = r.cu32(C.normalIndex);
        const corner = this.cornerAt(face, position);
        if (corner >= 0) this.faceNormal[face * 3 + corner] = this.nNormals + added + local;
      }
      added += count;
    }
    this.nNormals += added;
  }

  /** The mesh as it now stands. */
  shape(): ReadShape {
    const faces = this.nFaces;
    const useNormals = !this.excludeNormals;
    const normals = useNormals ? this.finishedNormals() : null;
    const anyDiffuse = this.shadings.some((s) => s.diffuse) && this.nDiffuse > 0;
    const anyUv = this.shadings.some((s) => s.layers > 0) && this.nTexCoords > 0;

    // Faces in order of shading group, so that each group is one run.
    const order = Array.from({ length: faces }, (_, i) => i).sort((a, b) => this.faceShading[a] - this.faceShading[b] || a - b);
    const positions: number[] = [];
    const outNormals: number[] = [];
    const colors: number[] = [];
    const uvs: number[] = [];
    const indices = new Uint32Array(faces * 3);
    const groups: ReadShape["groups"] = [];
    // Corners that agree in everything become one vertex. For each position, the vertices made from it so far.
    const firstVertex = new Int32Array(this.nPositions).fill(-1);
    const nextVertex: number[] = [];
    const key: number[] = [];
    let n = 0;
    order.forEach((face, i) => {
      const shading = this.shadingOf(face);
      const group = groups[groups.length - 1];
      if (group && group.shading === this.faceShading[face]) group.count += 3;
      else groups.push({ start: i * 3, count: 3, shading: this.faceShading[face] });
      for (let c = 0; c < 3; c++) {
        const at = face * 3 + c;
        const p = this.facePosition[at];
        if (p >= this.nPositions) damaged();
        const normal = useNormals ? this.faceNormal[at] : -1;
        const color = anyDiffuse && shading.diffuse ? this.faceDiffuse[at] : -1;
        const uv = anyUv && shading.layers > 0 ? this.faceTexCoord[0][at] : -1;
        let v = firstVertex[p];
        while (v >= 0 && !(key[v * 3] === normal && key[v * 3 + 1] === color && key[v * 3 + 2] === uv)) v = nextVertex[v];
        if (v < 0) {
          v = n++;
          key.push(normal, color, uv);
          nextVertex.push(firstVertex[p]);
          firstVertex[p] = v;
          positions.push(this.positions[p * 3], this.positions[p * 3 + 1], this.positions[p * 3 + 2]);
          if (normals) outNormals.push(normals[normal * 3] ?? 0, normals[normal * 3 + 1] ?? 0, normals[normal * 3 + 2] ?? 1);
          if (anyDiffuse) {
            if (color >= 0) colors.push(this.diffuse[color * 4] ?? 1, this.diffuse[color * 4 + 1] ?? 1, this.diffuse[color * 4 + 2] ?? 1, this.diffuse[color * 4 + 3] ?? 1);
            else colors.push(1, 1, 1, 1);
          }
          if (anyUv) uvs.push(uv >= 0 ? (this.texCoords[uv * 4] ?? 0) : 0, uv >= 0 ? (this.texCoords[uv * 4 + 1] ?? 0) : 0);
        }
        indices[i * 3 + c] = v;
      }
    });
    return {
      kind: "triangles",
      positions: Float32Array.from(positions),
      normals: normals ? Float32Array.from(outNormals) : undefined,
      colors: anyDiffuse ? Float32Array.from(colors) : undefined,
      uvs: anyUv ? Float32Array.from(uvs) : undefined,
      indices,
      groups,
    };
  }

  /** Every normal in use: those the file wrote out, and for the rest the average of the faces whose corners share it. */
  private finishedNormals(): Float32Array {
    const out = new Float32Array(this.nNormals * 3);
    for (let i = 0; i < this.givenNormals * 3; i++) out[i] = this.normals[i] ?? 0;
    const p = this.positions;
    for (let face = 0; face < this.nFaces; face++) {
      const [a, b, c] = [this.facePosition[face * 3] * 3, this.facePosition[face * 3 + 1] * 3, this.facePosition[face * 3 + 2] * 3];
      const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
      // Left unscaled: a larger face counts for more.
      const [nx, ny, nz] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      for (let corner = 0; corner < 3; corner++) {
        const normal = this.faceNormal[face * 3 + corner];
        if (normal < this.givenNormals || normal >= this.nNormals) continue;
        out[normal * 3] += nx;
        out[normal * 3 + 1] += ny;
        out[normal * 3 + 2] += nz;
      }
    }
    for (let i = this.givenNormals * 3; i < out.length; i += 3) {
      const length = Math.hypot(out[i], out[i + 1], out[i + 2]);
      if (length > 0) {
        out[i] /= length;
        out[i + 1] /= length;
        out[i + 2] /= length;
      }
    }
    return out;
  }
}

// ---- Line sets and point sets ------------------------------------------------------

/**
 * A set of lines or of points. Both are written the same way: a
 * declaration, then one update for each position, giving the position (as
 * a difference from an earlier one), new normals, and the lines ending at
 * it or the points placed on it.
 */
export class SetReader {
  private shadings: Shading[] = [];
  private quant: Quant = { position: 1, normal: 1, texCoord: 1, diffuse: 1, specular: 1 };
  private positions: number[] = [];
  private diffuse: number[] = [];
  private nTexCoords = 0;
  private nSpecular = 0;
  private maxTexCoords = 0;
  /** For lines: the two ends of each; for points: the position of each. */
  private elements: number[] = [];
  private elementDiffuse: number[] = [];
  private elementShading: number[] = [];
  private maxPositions = 0;

  constructor(private readonly kind: "lines" | "points") {}

  get partial(): boolean {
    return this.positions.length / 3 < this.maxPositions;
  }
  get empty(): boolean {
    return this.elements.length === 0;
  }

  /** Starts after the name and chain index. */
  declare(r: BitReader): void {
    r.u32(); // reserved
    sane(r.u32()); // lines or points
    this.maxPositions = sane(r.u32());
    sane(r.u32()); // normals
    sane(r.u32()); // diffuse colours
    sane(r.u32()); // specular colours
    this.maxTexCoords = sane(r.u32());
    this.shadings = readShadings(r, r.u32());
    this.quant = readQuant(r);
  }

  /** Starts after the name and chain index. Gives false when the run does not begin where the set now ends. */
  continuation(r: BitReader): boolean {
    const start = r.u32();
    const end = sane(r.u32());
    if (start !== this.positions.length / 3) return false;
    for (let current = start; current < end; current++) this.update(r, current);
    return true;
  }

  /** The reference reader's guess at a new colour: the colours in use at the split position, added up and (as it has it) multiplied by their number. */
  private predictedColor(split: number, current: number): number[] {
    const out = [0, 0, 0, 0];
    if (current === 0) return out;
    const per = this.kind === "lines" ? 2 : 1;
    let count = 0;
    for (let e = 0; e < this.elementShading.length; e++) {
      if (!this.shadings[this.elementShading[e]]?.diffuse) continue;
      for (let end = 0; end < per; end++) {
        if (this.elements[e * per + end] !== split) continue;
        if (per === 2 && this.elements[e * per + (1 - end)] >= current) continue;
        const color = this.elementDiffuse[e * per + end];
        for (let k = 0; k < 4; k++) out[k] += this.diffuse[color * 4 + k] ?? 0;
        count++;
        break;
      }
    }
    return out.map((v) => v * count);
  }

  private update(r: BitReader, current: number): void {
    const split = r.cu32(STATIC + Math.max(current, 1));
    if (current > 0 && split >= current) damaged();
    const sign = r.cu8(C.positionSigns);
    for (let k = 0; k < 3; k++) {
      const from = current > 0 ? this.positions[split * 3 + k] : 0;
      this.positions.push(from + signed(sign & (1 << k), r.cu32(C.positionX + k), this.quant.position));
    }
    const normals = sane(r.cu32(C.localNormals));
    for (let i = 0; i < normals; i++) {
      r.cu8(C.normalSigns);
      r.cu32(C.normalX);
      r.cu32(C.normalY);
      r.cu32(C.normalZ);
    }
    const added = sane(r.cu32(C.newFaces));
    const ends = this.kind === "lines" ? 2 : 1;
    // Lines made earlier in this update are not yet counted when a colour is guessed.
    const guess = added ? this.predictedColor(split, current) : [0, 0, 0, 0];
    for (let i = 0; i < added; i++) {
      const shadingId = r.cu32(C.baseShading);
      const shading = this.shadings[shadingId] ?? damaged();
      if (this.kind === "lines") {
        const other = r.cu32(STATIC + current);
        if (other >= Math.max(current, 1)) damaged();
        this.elements.push(other, current);
      } else this.elements.push(current);
      const colors: number[] = [];
      for (let end = 0; end < ends; end++) {
        r.cu32(C.normalIndex);
        if (shading.diffuse) {
          if (r.cu8(C.colorDup) === 0) {
            const s = r.cu8(C.normalSigns);
            const contexts = [C.colorR, C.colorG, C.colorB, C.colorA];
            for (let k = 0; k < 4; k++) this.diffuse.push(guess[k] + signed(s & (1 << k), r.cu32(contexts[k]), this.quant.diffuse));
          }
          colors.push(Math.max(0, this.diffuse.length / 4 - 1));
        } else colors.push(0);
        if (shading.specular && r.cu8(C.colorDup) === 0) {
          r.cu8(C.normalSigns);
          r.cu32(C.colorR);
          r.cu32(C.colorG);
          r.cu32(C.colorB);
          r.cu32(C.colorA);
          this.nSpecular++;
        }
        if (this.maxTexCoords) {
          for (let layer = 0; layer < shading.layers; layer++) {
            if (r.cu8(C.texCoordDup) !== 0) continue;
            r.cu8(C.texCoordSigns);
            r.cu32(C.texCoordU);
            r.cu32(C.texCoordV);
            r.cu32(C.texCoordS);
            r.cu32(C.texCoordT);
            this.nTexCoords++;
          }
        }
      }
      this.elementDiffuse.push(...colors);
      this.elementShading.push(shadingId);
    }
  }

  shape(): ReadShape {
    const per = this.kind === "lines" ? 2 : 1;
    const count = this.elementShading.length;
    const anyDiffuse = this.shadings.some((s) => s.diffuse) && this.diffuse.length > 0;
    const order = Array.from({ length: count }, (_, i) => i).sort((a, b) => this.elementShading[a] - this.elementShading[b] || a - b);
    const groups: ReadShape["groups"] = [];
    let positions: number[];
    let colors: number[] = [];
    const indices = new Uint32Array(count * per);
    if (anyDiffuse) {
      // Colours belong to line ends, not to positions: each end becomes a vertex of its own.
      positions = [];
      order.forEach((e, i) => {
        for (let end = 0; end < per; end++) {
          const p = this.elements[e * per + end];
          positions.push(this.positions[p * 3], this.positions[p * 3 + 1], this.positions[p * 3 + 2]);
          const color = this.shadings[this.elementShading[e]].diffuse ? this.elementDiffuse[e * per + end] : -1;
          for (let k = 0; k < 4; k++) colors.push(color >= 0 ? (this.diffuse[color * 4 + k] ?? 1) : 1);
          indices[i * per + end] = i * per + end;
        }
      });
    } else {
      positions = this.positions;
      colors = [];
      order.forEach((e, i) => {
        for (let end = 0; end < per; end++) indices[i * per + end] = this.elements[e * per + end];
      });
    }
    order.forEach((e, i) => {
      const group = groups[groups.length - 1];
      if (group && group.shading === this.elementShading[e]) group.count += per;
      else groups.push({ start: i * per, count: per, shading: this.elementShading[e] });
    });
    return { kind: this.kind, positions: Float32Array.from(positions), colors: anyDiffuse ? Float32Array.from(colors) : undefined, indices, groups };
  }
}
