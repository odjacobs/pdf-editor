/// The plain scene the U3D and PRC readers produce and the viewer draws:
/// a tree of named nodes, the shapes they show, and the materials, pictures,
/// lights and cameras those use. Nothing here knows about the screen or about
/// three.js, so the readers can be run and tested without either.
///
/// Space is right-handed, as in both formats. A matrix is 16 numbers in
/// column order (the fourth column is the translation), taking a node's own
/// space to its parent's.

export type Matrix4 = number[];
export type Rgb3 = [number, number, number];

export const IDENTITY: Matrix4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export interface SceneNode {
  name: string;
  /** The node this one hangs from, by its place in `nodes`; -1 at the top. A parent always comes before its children. */
  parent: number;
  /** This node's space to its parent's. */
  matrix: Matrix4;
  kind: "group" | "model" | "light" | "view";
  /** For a model: the shape it shows, by its place in `meshes`; absent when its shape could not be read. */
  mesh?: number;
  /** For a light or view: which of `lights` or `cameras`. */
  light?: number;
  camera?: number;
  /** False for a part the file says starts hidden. */
  visible: boolean;
}

/** A run of a mesh's faces (or lines, or points) drawn with one material. */
export interface MeshGroup {
  /** The first index of the run in `indices`, and how many indices it has. */
  start: number;
  count: number;
  /** Which of the scene's materials; -1 for none (drawn in a plain grey). */
  material: number;
}

export interface Mesh {
  name: string;
  /** Triangles take three indices each, lines two, points one. */
  kind: "triangles" | "lines" | "points";
  /** x, y, z for each vertex. */
  positions: Float32Array;
  /** A unit normal for each vertex; absent when the file gives none (the viewer then works them out). */
  normals?: Float32Array;
  /** Red, green, blue and opacity (0 to 1) for each vertex. */
  colors?: Float32Array;
  /** u, v for each vertex, v measured upwards from the picture's bottom edge. */
  uvs?: Float32Array;
  indices: Uint32Array;
  groups: MeshGroup[];
}

export interface Material {
  name: string;
  ambient: Rgb3;
  diffuse: Rgb3;
  specular: Rgb3;
  emissive: Rgb3;
  /** 0 (dull) to 1 (mirror-like). */
  shininess: number;
  /** 1 is solid. */
  opacity: number;
  /** The picture laid over the surface, by its place in `textures`. */
  texture?: number;
  /** Whether the vertices' own colours are used. */
  vertexColors?: boolean;
  /** False for a surface drawn at full brightness whatever the lights. */
  lit: boolean;
}

export interface Texture {
  name: string;
  width: number;
  height: number;
  /** The picture as a file a browser can show. Absent when it is stored in a way that could not be read. */
  format?: "jpeg" | "png";
  bytes?: Uint8Array;
}

export interface Light {
  name: string;
  kind: "ambient" | "directional" | "point" | "spot";
  color: Rgb3;
  intensity: number;
  /** For a spot: the angle of its cone, in degrees. */
  spotAngle?: number;
}

export interface Camera {
  name: string;
  projection: "perspective" | "orthographic";
  /** Perspective: the angle seen, top to bottom, in degrees. */
  fov?: number;
  /** Orthographic: the height seen, in the model's units. */
  height?: number;
  near?: number;
  far?: number;
}

export interface Scene {
  nodes: SceneNode[];
  meshes: Mesh[];
  materials: Material[];
  textures: Texture[];
  lights: Light[];
  cameras: Camera[];
  /** What the file holds that was not read, in plain words; empty when everything was. */
  notes: string[];
}

export const emptyScene = (): Scene => ({ nodes: [], meshes: [], materials: [], textures: [], lights: [], cameras: [], notes: [] });

/** What a reader throws for a file it cannot read at all; `message` is fit to show. */
export class ModelError extends Error {}

/** a × b: first b, then a. */
export function multiply(a: Matrix4, b: Matrix4): Matrix4 {
  const out = new Array<number>(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return out;
}

export function transformPoint(m: Matrix4, x: number, y: number, z: number): [number, number, number] {
  return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
}

/** Each node's space to the scene's, in the order of `nodes`. */
export function worldMatrices(scene: Scene): Matrix4[] {
  const out: Matrix4[] = [];
  scene.nodes.forEach((node, i) => (out[i] = node.parent >= 0 ? multiply(out[node.parent], node.matrix) : node.matrix.slice()));
  return out;
}

export interface Box3 {
  min: [number, number, number];
  max: [number, number, number];
}

/** The box around everything the scene shows, in the scene's space; null when it shows nothing. */
export function sceneBox(scene: Scene): Box3 | null {
  const world = worldMatrices(scene);
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  scene.nodes.forEach((node, i) => {
    const mesh = node.mesh === undefined ? undefined : scene.meshes[node.mesh];
    if (!mesh) return;
    for (let p = 0; p + 2 < mesh.positions.length; p += 3) {
      const at = transformPoint(world[i], mesh.positions[p], mesh.positions[p + 1], mesh.positions[p + 2]);
      for (let k = 0; k < 3; k++) {
        if (at[k] < min[k]) min[k] = at[k];
        if (at[k] > max[k]) max[k] = at[k];
      }
    }
  });
  return min[0] <= max[0] ? { min, max } : null;
}
