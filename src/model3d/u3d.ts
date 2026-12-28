/// Reading a U3D file (ECMA-363, 4th edition) into a plain scene.
///
/// The file is a run of blocks, each a type, the sizes of its data and of
/// its notes, and the two padded to four bytes. Nodes (groups, models,
/// lights, views) name their parents and the resources they show; a model's
/// shape is declared in one block and filled in by continuation blocks
/// further on; shaders, materials and textures are found by name.
///
/// What is read: the node tree with its transforms (a node with several
/// parents appears once under each), meshes with their base mesh and every
/// progressive update, line sets and point sets, shading modifiers, lit
/// texture shaders, materials, textures kept as JPEG or PNG, lights and
/// views. What is not: animation (motions, bones), subdivision surfaces, 2D
/// glyphs, parts kept in other files, and extension blocks; each is named in
/// the scene's notes when the file has it.
import { BitReader } from "./u3d-bits";
import { MeshReader, SetReader, type ReadShape } from "./u3d-mesh";
import { emptyScene, IDENTITY, ModelError, type Camera, type Light, type Material, type Matrix4, type Rgb3, type Scene, type Texture } from "./scene";

const HEADER = 0x00443355;
const TYPE = {
  fileReference: 0xffffff12,
  modifierChain: 0xffffff14,
  priorityUpdate: 0xffffff15,
  newObjectType: 0xffffff16,
  group: 0xffffff21,
  model: 0xffffff22,
  light: 0xffffff23,
  view: 0xffffff24,
  mesh: 0xffffff31,
  meshBase: 0xffffff3b,
  meshProgressive: 0xffffff3c,
  pointSet: 0xffffff36,
  pointSetMore: 0xffffff3e,
  lineSet: 0xffffff37,
  lineSetMore: 0xffffff3f,
  glyph: 0xffffff41,
  subdivision: 0xffffff42,
  animation: 0xffffff43,
  boneWeights: 0xffffff44,
  shading: 0xffffff45,
  clod: 0xffffff46,
  lightResource: 0xffffff51,
  viewResource: 0xffffff52,
  shader: 0xffffff53,
  material: 0xffffff54,
  texture: 0xffffff55,
  textureMore: 0xffffff5c,
  motion: 0xffffff56,
} as const;

/** How deep a tree of nodes may go, and how many nodes it may come to once shared ones are counted under each parent. */
const DEEPEST = 256;
const MOST_NODES = 500_000;

interface Block {
  type: number;
  data: Uint8Array;
  /** For a block inside a modifier chain: what the chain modifies (0 a node, 1 a model resource, 2 a texture). */
  chain?: number;
}

interface NodeDef {
  name: string;
  kind: "group" | "model" | "light" | "view";
  parents: { name: string; matrix: Matrix4 }[];
  resource?: string;
  visible: boolean;
  camera?: Camera;
}

interface ShaderDef {
  lit: boolean;
  vertexColors: boolean;
  material: string;
  texture?: string;
}

interface TextureDef {
  width: number;
  height: number;
  /** For each picture the texture is made of: how it is stored (1 and 3 JPEG, 2 PNG, 4 TIFF), and its bytes as they arrive. */
  images: { compression: number; channels: number; external: boolean; parts: Uint8Array[] }[];
}

/** The blocks of a file or of a modifier chain's contents, one after another. */
function blocks(bytes: Uint8Array, chain?: number): Block[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Block[] = [];
  let at = 0;
  while (at + 12 <= bytes.length) {
    const type = view.getUint32(at, true);
    const dataSize = view.getUint32(at + 4, true);
    const metaSize = view.getUint32(at + 8, true);
    const start = at + 12;
    // A block running past the end is a file cut short: what came before still stands.
    if (start + dataSize > bytes.length) break;
    out.push({ type, data: bytes.subarray(start, start + dataSize), chain });
    at = start + ((dataSize + 3) & ~3) + ((metaSize + 3) & ~3);
  }
  return out;
}

const rgb = (r: BitReader): Rgb3 => [r.f32(), r.f32(), r.f32()];

/** The model in a U3D file, as a scene. Throws ModelError for a file that is not U3D or has nothing in it that can be shown. */
export function readU3d(bytes: Uint8Array): Scene {
  const top = blocks(bytes);
  if (!top.length || top[0].type !== HEADER) throw new ModelError("This is not a U3D file.");
  const header = new BitReader(top[0].data);
  header.u32(); // version
  const profile = header.u32();
  const plain = !!(profile & 4);

  const scene = emptyScene();
  const notes = new Set<string>();
  const nodes = new Map<string, NodeDef>();
  const meshes = new Map<string, MeshReader>();
  const sets = new Map<string, SetReader>();
  const nodeShading = new Map<string, string[][]>();
  const resourceShading = new Map<string, string[][]>();
  const shaders = new Map<string, ShaderDef>();
  const materials = new Map<string, Omit<Material, "name" | "lit">>();
  const textures = new Map<string, TextureDef>();
  const lights = new Map<string, Light>();
  let failed = 0;

  const readNode = (r: BitReader, kind: NodeDef["kind"]): NodeDef => {
    const def: NodeDef = { name: r.string(), kind, parents: [], visible: true };
    const count = r.u32();
    if (count > 10_000) throw new ModelError("The model data is damaged.");
    for (let i = 0; i < count; i++) {
      const name = r.string();
      const matrix: Matrix4 = [];
      for (let k = 0; k < 16; k++) matrix.push(r.f32());
      def.parents.push({ name, matrix });
    }
    // The first to be declared under a name is the node; later ones with the name are modifiers of other kinds.
    if (!nodes.has(def.name)) nodes.set(def.name, def);
    return def;
  };

  const handle = (block: Block): void => {
    const r = new BitReader(block.data, plain);
    switch (block.type) {
      case TYPE.modifierChain: {
        r.string();
        const chainType = r.u32();
        const attributes = r.u32();
        if (attributes & 1) for (let i = 0; i < 4; i++) r.f32();
        if (attributes & 2) for (let i = 0; i < 6; i++) r.f32();
        const start = (r.consumed + 3) & ~3;
        // The count of modifiers comes first, then their blocks.
        for (const inner of blocks(block.data.subarray(start + 4), chainType)) attempt(inner);
        break;
      }
      case TYPE.group:
        readNode(r, "group");
        break;
      case TYPE.model: {
        const def = readNode(r, "model");
        def.resource = r.string();
        def.visible = (r.u32() & 3) !== 0;
        break;
      }
      case TYPE.light: {
        const def = readNode(r, "light");
        def.resource = r.string();
        break;
      }
      case TYPE.view: {
        const def = readNode(r, "view");
        def.resource = r.string();
        const mode = r.u32() & 6;
        const near = r.f32();
        const far = r.f32();
        const first = r.f32();
        def.camera =
          mode === 2
            ? { name: def.name, projection: "orthographic", height: first, near, far }
            : // One- and two-point perspectives are drawn as the usual kind: the first number is then part of a direction, not an angle.
              { name: def.name, projection: "perspective", fov: mode === 0 && first > 0 && first < 180 ? first : 30, near, far };
        break;
      }
      case TYPE.mesh: {
        const name = r.string();
        r.u32();
        const mesh = new MeshReader();
        mesh.declare(r);
        if (!meshes.has(name)) meshes.set(name, mesh);
        break;
      }
      case TYPE.meshBase: {
        const mesh = meshes.get(r.string());
        r.u32();
        mesh?.base(r);
        break;
      }
      case TYPE.meshProgressive: {
        const mesh = meshes.get(r.string());
        r.u32();
        mesh?.progressive(r);
        break;
      }
      case TYPE.lineSet:
      case TYPE.pointSet: {
        const name = r.string();
        r.u32();
        const set = new SetReader(block.type === TYPE.lineSet ? "lines" : "points");
        set.declare(r);
        if (!sets.has(name)) sets.set(name, set);
        break;
      }
      case TYPE.lineSetMore:
      case TYPE.pointSetMore: {
        const set = sets.get(r.string());
        r.u32();
        set?.continuation(r);
        break;
      }
      case TYPE.shading: {
        const name = r.string();
        r.u32(); // place in the chain
        r.u32(); // which kinds of shape it applies to
        const lists: string[][] = [];
        const count = r.u32();
        if (count > 1_000_000) throw new ModelError("The model data is damaged.");
        for (let i = 0; i < count; i++) {
          const list: string[] = [];
          for (let n = r.u32(); n > 0; n--) list.push(r.string());
          lists.push(list);
        }
        // Inside a node's chain it dresses that node; inside a model resource's, every node showing the resource.
        const onNode = block.chain === 0 || (block.chain === undefined && nodes.has(name));
        (onNode ? nodeShading : resourceShading).set(name, lists);
        break;
      }
      case TYPE.shader: {
        const name = r.string();
        const attributes = r.u32();
        r.f32(); // alpha test reference
        r.u32(); // alpha test function
        r.u32(); // colour blend function
        r.u32(); // render passes
        const channels = r.u32() & 0xff;
        r.u32(); // alpha texture channels
        const shader: ShaderDef = { lit: !!(attributes & 1), vertexColors: !!(attributes & 4), material: r.string() };
        // The first layer's picture is the one drawn; the rest (blended over it in ways a simple renderer has not) are left.
        if (channels) shader.texture = r.string();
        if (channels & (channels - 1)) notes.add("If a surface has more than one image, the program shows only the first image.");
        shaders.set(name, shader);
        break;
      }
      case TYPE.material: {
        const name = r.string();
        r.u32(); // which of the values are in use
        const ambient = rgb(r);
        const diffuse = rgb(r);
        const specular = rgb(r);
        const emissive = rgb(r);
        const reflectivity = r.f32();
        const opacity = r.f32();
        materials.set(name, { ambient, diffuse, specular, emissive, shininess: Math.min(1, Math.max(0, reflectivity)), opacity: Math.min(1, Math.max(0, opacity)) });
        break;
      }
      case TYPE.texture: {
        const name = r.string();
        const height = r.u32();
        const width = r.u32();
        r.u8(); // which channels the finished picture has
        const def: TextureDef = { width, height, images: [] };
        const count = r.u32();
        if (count > 64) throw new ModelError("The model data is damaged.");
        for (let i = 0; i < count; i++) {
          const compression = r.u8();
          const channels = r.u8();
          const external = !!(r.u16() & 1);
          if (external) for (let n = r.u32(); n > 0; n--) r.string();
          else r.u32();
          def.images.push({ compression, channels, external, parts: [] });
        }
        textures.set(name, def);
        break;
      }
      case TYPE.textureMore: {
        const def = textures.get(r.string());
        const image = def?.images[r.u32()];
        image?.parts.push(r.rest());
        break;
      }
      case TYPE.lightResource: {
        const name = r.string();
        const attributes = r.u32();
        const type = r.u8();
        const color = rgb(r);
        r.f32();
        r.f32();
        r.f32();
        r.f32();
        const spotAngle = r.f32();
        const intensity = r.f32();
        const kind = (["ambient", "directional", "point", "spot"] as const)[type] ?? "point";
        lights.set(name, { name, kind, color, intensity: attributes & 1 ? intensity : 0, ...(kind === "spot" ? { spotAngle } : {}) });
        break;
      }
      case TYPE.motion:
      case TYPE.animation:
      case TYPE.boneWeights:
        notes.add("The program does not play the animation of the model.");
        break;
      case TYPE.subdivision:
        notes.add("The program does not apply subdivision to make the surfaces smooth. It shows the plain faces.");
        break;
      case TYPE.glyph:
        notes.add("The program does not show flat text shapes in the model.");
        break;
      case TYPE.fileReference:
        notes.add("The program does not load model parts that are in other files.");
        break;
      case TYPE.viewResource:
      case TYPE.clod:
      case TYPE.priorityUpdate:
      case HEADER:
        break;
      default:
        notes.add("The program does not know some of the data in the file. It does not use that data.");
    }
  };
  /** A block that cannot be read is left out; the rest of the model is still wanted. */
  function attempt(block: Block): void {
    try {
      handle(block);
    } catch {
      failed++;
    }
  }
  for (const block of top.slice(1)) attempt(block);
  if (failed) notes.add("The program cannot read part of the model data. It does not show that part.");

  // ---- Materials and pictures ------------------------------------------------------

  const textureIndex = new Map<string, number>();
  const textureFor = (name: string): number | undefined => {
    const def = textures.get(name);
    if (!def) return undefined;
    let index = textureIndex.get(name);
    if (index !== undefined) return index;
    const texture: Texture = { name, width: def.width, height: def.height };
    // The picture that carries colour; a second one holding only the transparency is not combined with it.
    const image = def.images.find((i) => i.channels & 0x1e && i.parts.length) ?? def.images.find((i) => i.parts.length);
    if (def.images.filter((i) => i.parts.length).length > 1) notes.add("An image has its color and its transparency in separate data. The program shows it without the transparency.");
    if (image && (image.compression === 1 || image.compression === 2 || image.compression === 3)) {
      const size = image.parts.reduce((sum, part) => sum + part.length, 0);
      const data = new Uint8Array(size);
      let at = 0;
      for (const part of image.parts) {
        data.set(part, at);
        at += part.length;
      }
      texture.format = image.compression === 2 ? "png" : "jpeg";
      texture.bytes = data;
    } else if (def.images.some((i) => i.external)) notes.add("The program does not load images that are in other files.");
    else notes.add("The program cannot read the format of an image on the model. It does not show that image.");
    index = scene.textures.push(texture) - 1;
    textureIndex.set(name, index);
    return index;
  };

  const materialIndex = new Map<string, number>();
  /** The scene's material for a shader, by name; -1 for the shader every file has without declaring it. */
  const materialFor = (shaderName: string): number => {
    const shader = shaders.get(shaderName);
    if (!shader) return -1;
    let index = materialIndex.get(shaderName);
    if (index !== undefined) return index;
    const base = materials.get(shader.material) ?? { ambient: [0.75, 0.75, 0.75], diffuse: [0.75, 0.75, 0.75], specular: [0, 0, 0], emissive: [0, 0, 0], shininess: 0, opacity: 1 };
    const material: Material = { name: shaderName, ...base, lit: shader.lit };
    if (shader.vertexColors) material.vertexColors = true;
    const texture = shader.texture ? textureFor(shader.texture) : undefined;
    if (texture !== undefined && scene.textures[texture].bytes) material.texture = texture;
    index = scene.materials.push(material) - 1;
    materialIndex.set(shaderName, index);
    return index;
  };

  // ---- Shapes ------------------------------------------------------------------------

  const shapes = new Map<string, ReadShape | null>();
  const shapeOf = (resource: string): ReadShape | null => {
    if (shapes.has(resource)) return shapes.get(resource)!;
    const reader = meshes.get(resource) ?? sets.get(resource);
    let shape: ReadShape | null = null;
    if (reader && !reader.empty) {
      try {
        shape = reader.shape();
        if (reader.partial) notes.add("Some fine detail of the model is not in the file, or the program cannot read it. The program shows the model without this detail.");
      } catch {
        notes.add("The program cannot read part of the model data. It does not show that part.");
      }
    }
    shapes.set(resource, shape);
    return shape;
  };
  const meshIndex = new Map<string, number>();
  /** A node's shape dressed in its shaders: the node's own shading modifier if it has one, otherwise the resource's. */
  const meshFor = (node: NodeDef): number | undefined => {
    const resource = node.resource ?? "";
    const shape = shapeOf(resource);
    if (!shape) return undefined;
    const lists = nodeShading.get(node.name) ?? resourceShading.get(resource) ?? [];
    const key = resource + "\u0000" + (nodeShading.has(node.name) ? JSON.stringify(lists) : "");
    let index = meshIndex.get(key);
    if (index !== undefined) return index;
    index =
      scene.meshes.push({
        name: resource,
        kind: shape.kind,
        positions: shape.positions,
        normals: shape.normals,
        colors: shape.colors,
        uvs: shape.uvs,
        indices: shape.indices,
        groups: shape.groups.map((group) => ({ start: group.start, count: group.count, material: materialFor(lists[group.shading]?.[0] ?? "") })),
      }) - 1;
    meshIndex.set(key, index);
    return index;
  };

  // ---- The tree ------------------------------------------------------------------------

  const children = new Map<string, { node: NodeDef; matrix: Matrix4 }[]>();
  const roots: { node: NodeDef; matrix: Matrix4 }[] = [];
  for (const node of nodes.values()) {
    if (node.name === "") continue;
    // A node hung from nothing, or from a parent the file does not have, is shown at the top.
    const known = node.parents.filter((parent) => parent.name === "" || nodes.has(parent.name));
    if (!known.length) roots.push({ node, matrix: node.parents[0]?.matrix ?? IDENTITY.slice() });
    for (const parent of known) {
      if (parent.name === "") roots.push({ node, matrix: parent.matrix });
      else children.set(parent.name, [...(children.get(parent.name) ?? []), { node, matrix: parent.matrix }]);
    }
  }
  const lightIndex = new Map<string, number>();
  const place = (entry: { node: NodeDef; matrix: Matrix4 }, parent: number, above: Set<string>): void => {
    const { node, matrix } = entry;
    if (above.has(node.name) || above.size > DEEPEST || scene.nodes.length >= MOST_NODES) return;
    const index = scene.nodes.push({ name: node.name, parent, matrix: matrix.slice(), kind: node.kind, visible: node.visible }) - 1;
    const placed = scene.nodes[index];
    if (node.kind === "model") {
      const mesh = meshFor(node);
      if (mesh !== undefined) placed.mesh = mesh;
    } else if (node.kind === "light") {
      const light = lights.get(node.resource ?? "");
      if (light) {
        if (!lightIndex.has(light.name)) lightIndex.set(light.name, scene.lights.push(light) - 1);
        placed.light = lightIndex.get(light.name);
      }
    } else if (node.kind === "view" && node.camera) {
      placed.camera = scene.cameras.push(node.camera) - 1;
    }
    above.add(node.name);
    for (const child of children.get(node.name) ?? []) place(child, index, above);
    above.delete(node.name);
  };
  for (const root of roots) place(root, -1, new Set());

  scene.notes = [...notes];
  if (!scene.meshes.length) {
    throw new ModelError(failed ? "The program cannot read this U3D model. Its data is damaged, or the program does not know the data type." : "This U3D file has no shapes to show.");
  }
  return scene;
}
