/// Drawing a scene with three.js: the camera and the mouse and fingers that
/// move it, the ways of rendering and lighting PDF names, showing and hiding
/// parts, a cutting plane, and picking points to measure between.
///
/// One viewer owns one canvas and one WebGL context. `dispose` gives back
/// everything it took from the graphics card; a viewer is not used again
/// after it.
import * as THREE from "three";
import type { ModelLighting, ModelProjection, ModelRenderMode, ModelView } from "../engine/model3d-types";
import type { Rgb } from "../engine/types";
import {
  USUAL_FOV,
  dollyBy,
  fitPose,
  lookAt,
  normalize,
  orbitBy,
  orbitTarget,
  orthographicHeight,
  panBy,
  poseFromC2w,
  poseFromMatrix,
  poseToC2w,
  poseToMatrix,
  sectionNormal,
  sectionOrientation,
  verticalFov,
  type Pose,
  type Vec3,
} from "./camera";
import { sceneBox, worldMatrices, type Box3, type Material, type Scene } from "./scene";

/** A plane that cuts the model: what lies on the side its normal points to is not drawn. */
export interface CutPlane {
  /** 0 x, 1 y, 2 z: the axis the plane faces along. */
  axis: number;
  /** Where along the model's box the plane stands, 0 (one end) to 1 (the other). */
  offset: number;
  /** Keep the other half. */
  flipped: boolean;
}

/** A point picked on the model. */
export interface Picked {
  point: Vec3;
  /** Which of the scene's nodes it lies on. */
  node: number;
  /** Whether the point is one of the model's own corners (the pointer was close enough to one), not just a place on a face. */
  snapped: boolean;
}

/** What each of PDF's render modes is made of. */
interface Recipe {
  /** The faces: lit by the lights, in their own colours at full brightness, plain white, the background's colour (hiding what is behind), or not drawn. */
  fill: "lit" | "unlit" | "white" | "hidden" | "none";
  opacity?: number;
  /** Every triangle's edges, in black or in the faces' colours. */
  wire?: "black" | "own";
  /** Only the edges where the surface bends sharply. */
  outline?: boolean;
  points?: "black" | "own";
  /** The model's box in place of the model. */
  box?: "lines" | "faces" | "both";
}
const RECIPES: Record<ModelRenderMode, Recipe> = {
  Solid: { fill: "lit" },
  SolidWireframe: { fill: "lit", wire: "black" },
  Transparent: { fill: "lit", opacity: 0.5 },
  TransparentWireframe: { fill: "lit", opacity: 0.5, wire: "black" },
  BoundingBox: { fill: "none", box: "lines" },
  TransparentBoundingBox: { fill: "none", box: "faces" },
  TransparentBoundingBoxOutline: { fill: "none", box: "both" },
  Wireframe: { fill: "none", wire: "black" },
  ShadedWireframe: { fill: "none", wire: "own" },
  HiddenWireframe: { fill: "hidden", wire: "black" },
  Vertices: { fill: "none", points: "black" },
  ShadedVertices: { fill: "none", points: "own" },
  Illustration: { fill: "white", outline: true },
  SolidOutline: { fill: "lit", outline: true },
  ShadedIllustration: { fill: "unlit", outline: true },
};

/**
 * The lights of each scheme, as directions the light comes from in the
 * camera's own space (x right, y up, z towards the viewer) with a colour and
 * a strength, and the light that comes from everywhere. They follow the
 * camera, so that whatever is looked at is lit. These are this app's own
 * choices in the spirit of the names: PDF names the schemes without saying
 * what is in them.
 */
const SCHEMES: Record<Exclude<ModelLighting, "Artwork">, { ambient: [number, number]; lights: [Vec3, number, number][] }> = {
  None: { ambient: [0xffffff, 0], lights: [] },
  White: { ambient: [0xffffff, 0.5], lights: [[[-0.4, 0.6, 1], 0xffffff, 1.6], [[0.8, 0.2, 0.6], 0xffffff, 0.9], [[0, -0.8, 0.4], 0xffffff, 0.5]] },
  Day: { ambient: [0xcfe0ff, 0.6], lights: [[[-0.3, 1, 0.6], 0xfff4dc, 2.2], [[0.7, 0.1, 0.7], 0xbcd4ff, 0.6]] },
  Night: { ambient: [0x30406a, 0.5], lights: [[[-0.5, 0.7, 0.5], 0xffe9a8, 1.1], [[0.8, -0.2, 0.5], 0x4060c0, 0.9]] },
  Hard: { ambient: [0xffffff, 0.12], lights: [[[-0.7, 0.7, 0.5], 0xffffff, 3]] },
  Primary: { ambient: [0xffffff, 0.2], lights: [[[-1, 0.3, 0.6], 0xff2020, 2], [[1, 0.3, 0.6], 0x2040ff, 2], [[0, 1, 0.3], 0x20ff20, 1.6]] },
  Blue: { ambient: [0x8090ff, 0.4], lights: [[[-0.4, 0.6, 1], 0x90a8ff, 2], [[0.8, 0, 0.5], 0x3050ff, 1]] },
  Red: { ambient: [0xff9080, 0.4], lights: [[[-0.4, 0.6, 1], 0xffa090, 2], [[0.8, 0, 0.5], 0xff3020, 1]] },
  Cube: { ambient: [0xffffff, 0.3], lights: [[[1, 0, 0], 0xffffff, 0.8], [[-1, 0, 0], 0xffffff, 0.8], [[0, 1, 0], 0xffffff, 0.8], [[0, -1, 0], 0xffffff, 0.8], [[0, 0, 1], 0xffffff, 0.8], [[0, 0, -1], 0xffffff, 0.8]] },
  CAD: { ambient: [0xffffff, 0.45], lights: [[[0, 0, 1], 0xffffff, 1.5], [[-0.7, 0.7, 0.3], 0xffffff, 0.8], [[0.7, 0.5, 0.3], 0xffffff, 0.6], [[0, -1, 0.2], 0xffffff, 0.4]] },
  Headlamp: { ambient: [0xffffff, 0.25], lights: [[[0, 0, 1], 0xffffff, 2.4]] },
};

const HIGHLIGHT = 0xff8a00;
const PLAIN: Material = { name: "", ambient: [0.75, 0.75, 0.75], diffuse: [0.75, 0.75, 0.75], specular: [0.1, 0.1, 0.1], emissive: [0, 0, 0], shininess: 0.1, opacity: 1, lit: true };
/** How close to one of the model's corners, in CSS pixels, a click must be to be taken as that corner. */
const SNAP = 12;

const color = (rgb: readonly number[]) => new THREE.Color().setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace);
const vector = (v: Vec3) => new THREE.Vector3(v[0], v[1], v[2]);

/** One node's drawn shape: the object in the tree, and which of the scene's meshes it shows. */
interface Part {
  node: number;
  mesh: number;
  holder: THREE.Group;
  /** The faces (or the lines or points of a shape that is nothing else), always kept, shown or not: clicks are found against it. */
  body: THREE.Mesh | THREE.LineSegments | THREE.Points;
}

export class ModelViewer {
  /** Told whenever something a toolbar or a list of parts shows has changed; moving the camera alone does not count. */
  onChange: (() => void) | null = null;
  /** Told when a click picks something while `picking` is on (null: the click missed the model). */
  onPick: ((picked: Picked | null) => void) | null = null;
  /** When on, a click picks a point in place of starting a drag. */
  picking = false;
  /** Quarter turns clockwise the canvas is shown at on the screen. */
  turn = 0;

  readonly box: Box3 | null;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly world = new THREE.Scene();
  /** What is drawn over the model and is not cut by the section plane: the marks of a measurement. */
  private readonly over = new THREE.Scene();
  private readonly root = new THREE.Group();
  /** Lights that follow the camera, and the model's own. */
  private readonly rig = new THREE.Group();
  private readonly own = new THREE.Group();
  private readonly extras = new THREE.Group();
  private readonly objects: THREE.Object3D[] = [];
  private readonly parts: Part[] = [];
  private readonly geometries = new Map<number, THREE.BufferGeometry>();
  private readonly derived = new Map<string, THREE.BufferGeometry>();
  private readonly pictures = new Map<number, THREE.Texture>();
  /** Materials and loose geometry made for the present way of drawing, thrown away when it changes. */
  private dressing: { dispose(): void }[] = [];
  /** The pictures on the model's surfaces that are still being read. */
  private loading: Promise<void>[] = [];
  private measureMarks: { dispose(): void }[] = [];
  private readonly shown: boolean[];
  private readonly startMatrices: THREE.Matrix4[];
  private selected = -1;
  private pose: Pose;
  private distance: number;
  private projection: ModelProjection = { kind: "perspective", fov: USUAL_FOV, fit: "Min" };
  private mode: ModelRenderMode = "Solid";
  private scheme: ModelLighting = "Headlamp";
  private back: Rgb = [1, 1, 1];
  private cut: CutPlane | null = null;
  private plane: THREE.Plane | null = null;
  private size = { width: 1, height: 1, pointsWidth: 1, pointsHeight: 1 };
  private frame = 0;
  private gone = false;
  private readonly pointers = new Map<number, { x: number; y: number; button: number; moved: number }>();
  private readonly listeners: [string, EventListener][] = [];

  /** Throws when the browser will not give the canvas a WebGL context. */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly scene: Scene,
  ) {
    // The picture is kept after each frame so that it can be saved as the poster and read back.
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    this.box = sceneBox(scene);
    this.shown = scene.nodes.map((node) => node.visible);
    this.startMatrices = scene.nodes.map((node) => new THREE.Matrix4().fromArray(node.matrix));
    const fitted = fitPose(lookAt([1, -1, 0.7], [0, 0, 0], [0, 0, 1]), this.box, USUAL_FOV);
    this.pose = fitted.pose;
    this.distance = fitted.distance;

    this.world.add(this.root, this.rig, this.own, this.extras);
    this.build();
    this.dress();
    this.light();
    this.listen();
    this.draw();
  }

  // ---- Building the scene -----------------------------------------------------------

  private geometry(index: number): THREE.BufferGeometry {
    let geometry = this.geometries.get(index);
    if (geometry) return geometry;
    const mesh = this.scene.meshes[index];
    geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3));
    if (mesh.normals) geometry.setAttribute("normal", new THREE.BufferAttribute(mesh.normals, 3));
    if (mesh.colors) geometry.setAttribute("color", new THREE.BufferAttribute(mesh.colors, 4));
    if (mesh.uvs) geometry.setAttribute("uv", new THREE.BufferAttribute(mesh.uvs, 2));
    geometry.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
    mesh.groups.forEach((group, i) => geometry!.addGroup(group.start, group.count, i));
    if (mesh.kind === "triangles" && !mesh.normals) geometry.computeVertexNormals();
    this.geometries.set(index, geometry);
    return geometry;
  }

  /** A mesh's triangle edges ("wire") or only its sharp ones ("outline"), made when first wanted. */
  private lines(index: number, kind: "wire" | "outline"): THREE.BufferGeometry {
    const key = `${kind}${index}`;
    let geometry = this.derived.get(key);
    if (!geometry) {
      geometry = kind === "wire" ? new THREE.WireframeGeometry(this.geometry(index)) : new THREE.EdgesGeometry(this.geometry(index), 30);
      this.derived.set(key, geometry);
    }
    return geometry;
  }

  private build(): void {
    this.scene.nodes.forEach((node, i) => {
      const object = new THREE.Group();
      object.matrixAutoUpdate = false;
      object.matrix.copy(this.startMatrices[i]);
      object.visible = this.shown[i];
      this.objects.push(object);
      (node.parent >= 0 ? this.objects[node.parent] : this.root).add(object);
      if (node.mesh !== undefined) {
        const mesh = this.scene.meshes[node.mesh];
        const geometry = this.geometry(node.mesh);
        const body = mesh.kind === "triangles" ? new THREE.Mesh(geometry) : mesh.kind === "lines" ? new THREE.LineSegments(geometry) : new THREE.Points(geometry);
        const holder = new THREE.Group();
        holder.add(body);
        object.add(holder);
        this.parts.push({ node: i, mesh: node.mesh, holder, body });
      }
      if (node.light !== undefined) {
        const light = this.scene.lights[node.light];
        const shade = color(light.color);
        // The file's strengths are for an older way of lighting; three.js wants more for the same brightness.
        const strength = light.intensity * Math.PI;
        const made =
          light.kind === "ambient"
            ? new THREE.AmbientLight(shade, strength)
            : light.kind === "directional"
              ? new THREE.DirectionalLight(shade, strength)
              : light.kind === "spot"
                ? new THREE.SpotLight(shade, strength, 0, ((light.spotAngle ?? 90) * Math.PI) / 360, 0.2, 0)
                : new THREE.PointLight(shade, strength, 0, 0);
        // A light shines along its node's -z: the lamp sits at the node and aims at a point in front of it.
        const world = new THREE.Matrix4().fromArray(worldMatrices(this.scene)[i]);
        const at = new THREE.Vector3().setFromMatrixPosition(world);
        const along = new THREE.Vector3(0, 0, -1).transformDirection(world);
        if (made instanceof THREE.DirectionalLight || made instanceof THREE.SpotLight) {
          if (made instanceof THREE.DirectionalLight) made.position.copy(along).multiplyScalar(-1);
          else made.position.copy(at);
          made.target.position.copy(made instanceof THREE.DirectionalLight ? new THREE.Vector3() : at.clone().add(along));
          this.own.add(made.target);
        } else made.position.copy(at);
        this.own.add(made);
      }
    });
  }

  private picture(index: number): THREE.Texture {
    let texture = this.pictures.get(index);
    if (texture) return texture;
    texture = new THREE.Texture();
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    this.pictures.set(index, texture);
    const source = this.scene.textures[index];
    if (source.bytes) {
      const blob = new Blob([source.bytes as Uint8Array<ArrayBuffer>], { type: source.format === "png" ? "image/png" : "image/jpeg" });
      // Turned over as it is read: the model measures a picture upwards from its bottom edge.
      const loaded = createImageBitmap(blob, { imageOrientation: "flipY" }).then(
        (bitmap) => {
          if (this.gone) return bitmap.close();
          texture.image = bitmap;
          texture.needsUpdate = true;
          this.draw();
        },
        () => undefined,
      );
      this.loading.push(loaded);
    }
    return texture;
  }

  // ---- Ways of drawing ---------------------------------------------------------------

  private keep<T extends { dispose(): void }>(made: T): T {
    this.dressing.push(made);
    return made;
  }

  private fillMaterial(source: Material, recipe: Recipe, highlighted: boolean): THREE.Material {
    const opacity = (recipe.opacity ?? 1) * source.opacity;
    const common = {
      side: THREE.DoubleSide,
      transparent: opacity < 1,
      opacity,
      depthWrite: opacity >= 1,
      // Pushed a little back so that lines drawn on the surface are not half buried in it.
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    };
    if (recipe.fill === "white" || recipe.fill === "hidden") {
      return this.keep(new THREE.MeshBasicMaterial({ ...common, color: highlighted ? HIGHLIGHT : recipe.fill === "white" ? 0xffffff : color(this.back) }));
    }
    const map = source.texture !== undefined ? this.picture(source.texture) : null;
    const tint = highlighted ? new THREE.Color(HIGHLIGHT) : color(source.diffuse);
    const vertexColors = !!source.vertexColors && !highlighted;
    if (recipe.fill === "unlit" || !source.lit) return this.keep(new THREE.MeshBasicMaterial({ ...common, color: tint, map, vertexColors }));
    return this.keep(
      new THREE.MeshPhongMaterial({
        ...common,
        color: tint,
        map,
        vertexColors,
        specular: color(source.specular),
        emissive: color(source.emissive),
        shininess: 4 + source.shininess * 120,
      }),
    );
  }

  /** Give every part the materials and extra lines of the present render mode. */
  private dress(): void {
    for (const made of this.dressing) made.dispose();
    this.dressing = [];
    this.extras.clear();
    const recipe = RECIPES[this.mode];
    const black = this.keep(new THREE.LineBasicMaterial({ color: 0x000000 }));
    const marked = this.keep(new THREE.LineBasicMaterial({ color: HIGHLIGHT }));
    const chosen = this.under(this.selected);
    const materialOf = (index: number) => this.scene.materials[index] ?? PLAIN;

    for (const part of this.parts) {
      const mesh = this.scene.meshes[part.mesh];
      const highlighted = chosen.has(part.node);
      while (part.holder.children.length > 1) part.holder.remove(part.holder.children[1]);
      // A material that asks for the corners' own colours, on a shape that has none, is drawn in its own colour.
      const sources = mesh.groups.map((group) => materialOf(group.material)).map((source) => (source.vertexColors && !mesh.colors ? { ...source, vertexColors: false } : source));
      const own = (make: (c: THREE.Color) => THREE.Material) => sources.map((source) => this.keep(make(highlighted ? new THREE.Color(HIGHLIGHT) : color(source.diffuse))));

      if (mesh.kind === "lines") {
        part.body.material = own((c) => new THREE.LineBasicMaterial({ color: c }));
        part.body.visible = !recipe.box;
        continue;
      }
      if (mesh.kind === "points") {
        part.body.material = own((c) => new THREE.PointsMaterial({ color: c, size: 4, sizeAttenuation: false }));
        part.body.visible = !recipe.box;
        continue;
      }
      part.body.material = sources.map((source) => this.fillMaterial(source, recipe.fill === "none" ? { fill: "lit" } : recipe, highlighted));
      part.body.visible = recipe.fill !== "none";
      if (recipe.wire) {
        const material = recipe.wire === "black" ? (highlighted ? marked : black) : own((c) => new THREE.LineBasicMaterial({ color: c }))[0];
        part.holder.add(new THREE.LineSegments(this.lines(part.mesh, "wire"), material));
      }
      if (recipe.outline) part.holder.add(new THREE.LineSegments(this.lines(part.mesh, "outline"), highlighted ? marked : black));
      if (recipe.points) {
        const material = this.keep(new THREE.PointsMaterial({ color: highlighted ? HIGHLIGHT : recipe.points === "black" ? 0x000000 : color(sources[0]?.diffuse ?? PLAIN.diffuse), size: 3, sizeAttenuation: false }));
        part.holder.add(new THREE.Points(this.geometry(part.mesh), material));
      }
    }

    if (recipe.box && this.box) {
      const size = new THREE.Vector3().subVectors(vector(this.box.max), vector(this.box.min));
      const shape = this.keep(new THREE.BoxGeometry(size.x, size.y, size.z));
      const middle = vector(this.box.min).add(vector(this.box.max)).multiplyScalar(0.5);
      if (recipe.box !== "lines") {
        const faces = new THREE.Mesh(shape, this.keep(new THREE.MeshBasicMaterial({ color: 0x8090a0, transparent: true, opacity: 0.35, depthWrite: false, side: THREE.DoubleSide })));
        faces.position.copy(middle);
        this.extras.add(faces);
      }
      if (recipe.box !== "faces") {
        const edges = new THREE.LineSegments(this.keep(new THREE.EdgesGeometry(shape)), black);
        edges.position.copy(middle);
        this.extras.add(edges);
      }
    }
    this.draw();
  }

  private light(): void {
    for (const child of [...this.rig.children]) {
      this.rig.remove(child);
      (child as THREE.Light).dispose?.();
    }
    // A model with no lights of its own, asked to be lit by them, would be black: the lamp at the camera stands in.
    const artwork = this.scheme === "Artwork" && this.scene.lights.length > 0;
    this.own.visible = artwork;
    if (artwork) return this.draw();
    const scheme = SCHEMES[this.scheme === "Artwork" ? "Headlamp" : this.scheme];
    this.rig.add(new THREE.AmbientLight(scheme.ambient[0], scheme.ambient[1]));
    for (const [from, shade, strength] of scheme.lights) {
      const lamp = new THREE.DirectionalLight(shade, strength);
      lamp.position.copy(vector(normalize(from)));
      this.rig.add(lamp, lamp.target);
    }
    this.draw();
  }

  // ---- The camera -----------------------------------------------------------------------

  private camera(): THREE.Camera {
    const { width, height, pointsWidth, pointsHeight } = this.size;
    const aspect = width / height;
    // Everything in the model lies within its sphere: near and far are set just outside it.
    const middle = this.box ? vector(this.box.min).add(vector(this.box.max)).multiplyScalar(0.5) : new THREE.Vector3();
    const radius = this.box ? vector(this.box.max).sub(vector(this.box.min)).length() / 2 || 1 : 1;
    const along = middle.clone().sub(vector(this.pose.position)).dot(vector(this.pose.forward));
    let camera: THREE.Camera;
    if (this.projection.kind === "orthographic") {
      const tall = orthographicHeight(this.projection, pointsWidth, pointsHeight);
      camera = new THREE.OrthographicCamera((-tall * aspect) / 2, (tall * aspect) / 2, tall / 2, -tall / 2, along - radius * 1.01, along + radius * 1.01);
    } else {
      const far = Math.max(along + radius, radius * 0.01) * 1.01;
      camera = new THREE.PerspectiveCamera(verticalFov(this.projection, pointsWidth, pointsHeight), aspect, Math.max(along - radius, far / 5000), far);
    }
    // The camera's place is set by hand; three.js is kept from working it out again.
    camera.matrixAutoUpdate = false;
    camera.matrixWorldAutoUpdate = false;
    camera.matrix.fromArray(poseToMatrix(this.pose));
    camera.matrixWorld.copy(camera.matrix);
    camera.matrixWorldInverse.copy(camera.matrix).invert();
    return camera;
  }

  /** Ask for the picture to be drawn again, once, before the next frame. */
  private draw(): void {
    if (this.frame || this.gone) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.renderNow();
    });
  }

  private renderNow(): void {
    if (this.gone) return;
    const camera = this.camera();
    this.rig.matrixAutoUpdate = false;
    this.rig.matrix.copy(camera.matrix);
    this.renderer.setClearColor(color(this.back), 1);
    this.renderer.clippingPlanes = this.plane ? [this.plane] : [];
    this.renderer.autoClear = true;
    this.renderer.render(this.world, camera);
    if (this.over.children.length) {
      this.renderer.clippingPlanes = [];
      this.renderer.autoClear = false;
      this.renderer.render(this.over, camera);
    }
  }

  /** The size of the canvas on the screen in CSS pixels, how many real pixels to each, and the size on the page in points. */
  resize(width: number, height: number, ratio: number, pointsWidth: number, pointsHeight: number): void {
    this.size = { width: Math.max(1, width), height: Math.max(1, height), pointsWidth: Math.max(1, pointsWidth), pointsHeight: Math.max(1, pointsHeight) };
    this.renderer.setPixelRatio(Math.min(ratio, 3));
    this.renderer.setSize(this.size.width, this.size.height, false);
    this.draw();
  }

  /** Move the camera back until the whole model shows, without turning it. */
  fit(): void {
    if (this.projection.kind === "perspective") {
      // The angle across the shorter side of the picture is the one the model has to fit in.
      const tall = verticalFov(this.projection, this.size.pointsWidth, this.size.pointsHeight);
      const wide = (2 * Math.atan((Math.tan((tall * Math.PI) / 360) * this.size.width) / this.size.height) * 180) / Math.PI;
      const fitted = fitPose(this.pose, this.box, Math.min(tall, wide));
      this.pose = fitted.pose;
      this.distance = fitted.distance;
    } else {
      const fitted = fitPose(this.pose, this.box, USUAL_FOV);
      this.pose = fitted.pose;
      this.distance = fitted.distance;
      this.projection = { kind: "orthographic", scale: 1 / (2 * fitted.radius), fit: "Min" };
    }
    this.changed();
  }

  /** Look at the model the way a saved view does. What the view leaves unsaid stays as it is, except the camera, which then shows the whole model. */
  setView(view: ModelView): void {
    const lens = this.scene.nodes.findIndex((node) => node.kind === "view" && node.name === view.cameraNode);
    if (view.c2w) {
      this.pose = poseFromC2w(view.c2w);
      if (view.projection) this.projection = view.projection;
      this.distance = view.orbit && view.orbit > 0 ? view.orbit : fitPose(this.pose, this.box, USUAL_FOV).distance;
    } else if (view.cameraNode !== undefined && lens >= 0) {
      this.pose = poseFromMatrix(worldMatrices(this.scene)[lens]);
      const camera = this.scene.cameras[this.scene.nodes[lens].camera ?? -1];
      this.projection =
        view.projection ??
        (camera?.projection === "orthographic" && camera.height ? { kind: "orthographic", scale: 1 / camera.height, fit: "H" } : { kind: "perspective", fov: camera?.fov ?? USUAL_FOV, fit: "H" });
      const middle = this.box ? vector(this.box.min).add(vector(this.box.max)).multiplyScalar(0.5) : new THREE.Vector3();
      const ahead = middle.sub(vector(this.pose.position)).dot(vector(this.pose.forward));
      this.distance = view.orbit && view.orbit > 0 ? view.orbit : ahead > 0 ? ahead : 1;
    } else {
      if (view.projection) this.projection = view.projection;
      this.fit();
    }
    if (view.background) this.back = view.background;
    if (view.renderMode) this.mode = view.renderMode;
    if (view.lighting) this.scheme = view.lighting;
    const section = view.sections?.[0];
    if (section) {
      // The plane as the view has it, and the nearest of the three plain ones for the controls to show.
      const normal = sectionNormal(section.orientation);
      const axis = normal.map(Math.abs).indexOf(Math.max(...normal.map(Math.abs)));
      const [low, high] = this.box ? [this.box.min[axis], this.box.max[axis]] : [-1, 1];
      this.cut = { axis, offset: high > low ? Math.min(1, Math.max(0, (section.center[axis] - low) / (high - low))) : 0.5, flipped: normal[axis] < 0 };
      this.plane = new THREE.Plane().setFromNormalAndCoplanarPoint(vector(normal).negate(), vector(section.center));
    } else {
      this.cut = null;
      this.plane = null;
    }
    if (view.nodes) {
      this.scene.nodes.forEach((node, i) => {
        const said = view.nodes!.find((state) => state.name === node.name);
        this.shown[i] = said?.visible ?? node.visible;
        this.objects[i].visible = this.shown[i];
        const m = said?.matrix;
        if (m) this.objects[i].matrix.set(m[0], m[3], m[6], m[9], m[1], m[4], m[7], m[10], m[2], m[5], m[8], m[11], 0, 0, 0, 1);
        else this.objects[i].matrix.copy(this.startMatrices[i]);
      });
    }
    this.dress();
    this.light();
    this.changed();
  }

  /** The way the model is being looked at now, as a view that can be saved. */
  view(name: string): ModelView {
    const view: ModelView = { name, c2w: poseToC2w(this.pose), orbit: this.distance, projection: this.projection, background: this.back, renderMode: this.mode, lighting: this.scheme };
    if (this.cut && this.box) {
      const center: Vec3 = [(this.box.min[0] + this.box.max[0]) / 2, (this.box.min[1] + this.box.max[1]) / 2, (this.box.min[2] + this.box.max[2]) / 2];
      center[this.cut.axis] = this.box.min[this.cut.axis] + (this.box.max[this.cut.axis] - this.box.min[this.cut.axis]) * this.cut.offset;
      view.sections = [{ center, orientation: sectionOrientation(this.cut.axis, this.cut.flipped), opacity: 0.5, showIntersection: false }];
    }
    const hidden = this.scene.nodes.flatMap((node, i) => (this.shown[i] !== node.visible && node.name ? [{ name: node.name, visible: this.shown[i] }] : []));
    if (hidden.length) view.nodes = hidden;
    return view;
  }

  get renderMode(): ModelRenderMode {
    return this.mode;
  }
  setRenderMode(mode: ModelRenderMode): void {
    this.mode = mode;
    this.dress();
    this.changed();
  }
  get lighting(): ModelLighting {
    return this.scheme;
  }
  setLighting(scheme: ModelLighting): void {
    this.scheme = scheme;
    this.light();
    this.changed();
  }
  get background(): Rgb {
    return this.back;
  }
  setBackground(rgb: Rgb): void {
    this.back = rgb;
    // The faces of a hidden-line drawing are painted in the background's colour.
    if (RECIPES[this.mode].fill === "hidden") this.dress();
    this.changed();
  }
  get perspective(): boolean {
    return this.projection.kind === "perspective";
  }
  /** Change between a view with perspective and one without, keeping what is at the middle of the picture the same size. */
  setPerspective(on: boolean): void {
    if (on === this.perspective) return;
    const { pointsWidth, pointsHeight } = this.size;
    const target = orbitTarget(this.pose, this.distance);
    if (this.projection.kind === "perspective") {
      const tall = 2 * this.distance * Math.tan((verticalFov(this.projection, pointsWidth, pointsHeight) * Math.PI) / 360);
      this.projection = { kind: "orthographic", scale: pointsHeight / Math.min(pointsWidth, pointsHeight) / tall, fit: "Min" };
    } else {
      const tall = orthographicHeight(this.projection, pointsWidth, pointsHeight);
      this.projection = { kind: "perspective", fov: USUAL_FOV, fit: "Min" };
      this.distance = tall / (2 * Math.tan((verticalFov(this.projection, pointsWidth, pointsHeight) * Math.PI) / 360));
      this.pose = { ...this.pose, position: [target[0] - this.pose.forward[0] * this.distance, target[1] - this.pose.forward[1] * this.distance, target[2] - this.pose.forward[2] * this.distance] };
    }
    this.changed();
  }

  // ---- Cutting ---------------------------------------------------------------------------

  get section(): CutPlane | null {
    return this.cut;
  }
  setSection(cut: CutPlane | null): void {
    this.cut = cut;
    if (!cut || !this.box) this.plane = null;
    else {
      const at = this.box.min[cut.axis] + (this.box.max[cut.axis] - this.box.min[cut.axis]) * cut.offset;
      const normal = new THREE.Vector3().setComponent(cut.axis, cut.flipped ? 1 : -1);
      // What is kept is where normal · p + constant is not below zero: the low side of the plane, or the high side when flipped.
      this.plane = new THREE.Plane(normal, cut.flipped ? -at : at);
    }
    this.changed();
  }

  // ---- Parts ------------------------------------------------------------------------------

  /** A node and everything under it. */
  private under(index: number): Set<number> {
    const out = new Set<number>();
    if (index < 0) return out;
    this.scene.nodes.forEach((node, i) => {
      if (i === index || out.has(node.parent)) out.add(i);
    });
    return out;
  }

  /** Whether each node is switched on (one switched on under one that is off is still not seen). */
  get visibility(): readonly boolean[] {
    return this.shown;
  }
  setNodeVisible(index: number, visible: boolean): void {
    this.shown[index] = visible;
    this.objects[index].visible = visible;
    this.changed();
  }
  /** Show one node, with what is under it, and nothing else; or with -1, everything the model starts with shown. */
  isolate(index: number): void {
    const keep = this.under(index);
    for (let up = index; up >= 0; up = this.scene.nodes[up].parent) keep.add(up);
    this.scene.nodes.forEach((_node, i) => {
      this.shown[i] = index < 0 ? true : keep.has(i);
      this.objects[i].visible = this.shown[i];
    });
    this.changed();
  }
  get selection(): number {
    return this.selected;
  }
  /** Mark one node (and what is under it) in the highlight colour; -1 for none. */
  select(index: number): void {
    if (index === this.selected) return;
    this.selected = index;
    this.dress();
    this.changed();
  }

  // ---- Picking and measuring -----------------------------------------------------------

  private seen(node: number): boolean {
    for (let i = node; i >= 0; i = this.scene.nodes[i].parent) if (!this.shown[i]) return false;
    return true;
  }

  /** What lies under a place on the canvas (CSS pixels from its top-left corner, as the canvas itself has them). */
  pick(x: number, y: number): Picked | null {
    const { width, height } = this.size;
    const camera = this.camera();
    if (camera instanceof THREE.PerspectiveCamera || camera instanceof THREE.OrthographicCamera) camera.updateProjectionMatrix();
    this.world.updateMatrixWorld(true);
    const ray = new THREE.Raycaster();
    ray.params.Line = { threshold: (this.box ? vector(this.box.max).sub(vector(this.box.min)).length() : 1) / 200 };
    ray.setFromCamera(new THREE.Vector2((x / width) * 2 - 1, 1 - (y / height) * 2), camera);
    const bodies = this.parts.filter((part) => this.seen(part.node) && !(part.body instanceof THREE.Points)).map((part) => part.body);
    const hit = ray.intersectObjects(bodies, false).find((h) => !this.plane || this.plane.distanceToPoint(h.point) >= 0);
    if (!hit) return null;
    const part = this.parts.find((p) => p.body === hit.object)!;
    const onScreen = (p: THREE.Vector3) => {
      const q = p.clone().project(camera);
      return [((q.x + 1) / 2) * width, ((1 - q.y) / 2) * height];
    };
    // The corners of what was hit: the nearest, if the pointer is close to it, is taken in place of the point itself.
    const positions = (hit.object as THREE.Mesh).geometry.getAttribute("position");
    const corners = hit.face ? [hit.face.a, hit.face.b, hit.face.c] : hit.index !== undefined ? [hit.index, hit.index + 1].map((i) => (hit.object as THREE.Mesh).geometry.index!.getX(i)) : [];
    let best: THREE.Vector3 | null = null;
    let nearest = SNAP;
    for (const corner of corners) {
      const p = new THREE.Vector3().fromBufferAttribute(positions, corner).applyMatrix4(hit.object.matrixWorld);
      const [sx, sy] = onScreen(p);
      const away = Math.hypot(sx - x, sy - y);
      if (away <= nearest) [best, nearest] = [p, away];
    }
    const point = best ?? hit.point;
    return { point: [point.x, point.y, point.z], node: part.node, snapped: !!best };
  }

  /** Show the points being measured between: a mark at each, and a line from the first to the second. */
  setMeasure(points: Vec3[]): void {
    for (const made of this.measureMarks) made.dispose();
    this.measureMarks = [];
    this.over.clear();
    if (points.length) {
      const geometry = new THREE.BufferGeometry().setFromPoints(points.map(vector));
      // Drawn over everything, so that a point on the far side of the model can still be seen.
      const dots = new THREE.PointsMaterial({ color: 0xd81b60, size: 9, sizeAttenuation: false, depthTest: false, transparent: true });
      const line = new THREE.LineBasicMaterial({ color: 0xd81b60, depthTest: false, transparent: true });
      this.over.add(new THREE.Points(geometry, dots), new THREE.Line(geometry, line));
      this.measureMarks = [geometry, dots, line];
    }
    this.draw();
  }

  // ---- Mouse and fingers ----------------------------------------------------------------

  /** A movement on the screen as the canvas, which may be shown turned, has it. */
  private unturned(dx: number, dy: number): [number, number] {
    return this.turn === 1 ? [dy, -dx] : this.turn === 2 ? [-dx, -dy] : this.turn === 3 ? [-dy, dx] : [dx, dy];
  }
  /** A place on the screen as the canvas has it: CSS pixels from its own top-left corner. */
  private local(e: { clientX: number; clientY: number }): [number, number] {
    const rect = this.canvas.getBoundingClientRect();
    const [dx, dy] = this.unturned(e.clientX - (rect.left + rect.width / 2), e.clientY - (rect.top + rect.height / 2));
    return [dx + this.size.width / 2, dy + this.size.height / 2];
  }

  /** How much of the model's space one CSS pixel covers at the point the camera turns about. */
  private perPixel(): number {
    const { pointsWidth, pointsHeight, height } = this.size;
    const tall = this.projection.kind === "orthographic" ? orthographicHeight(this.projection, pointsWidth, pointsHeight) : 2 * this.distance * Math.tan((verticalFov(this.projection, pointsWidth, pointsHeight) * Math.PI) / 360);
    return tall / height;
  }

  /** Bring the model nearer (`factor` under 1) or push it away. */
  zoom(factor: number): void {
    if (this.projection.kind === "orthographic") this.projection = { ...this.projection, scale: this.projection.scale / factor };
    else {
      const moved = dollyBy(this.pose, this.distance, factor);
      this.pose = moved.pose;
      this.distance = moved.distance;
    }
    this.changed(true);
  }

  private listen(): void {
    const on = <K extends keyof HTMLElementEventMap>(type: K, handler: (e: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions) => {
      this.canvas.addEventListener(type, handler as EventListener, options);
      this.listeners.push([type, handler as EventListener]);
    };
    on("pointerdown", (e) => {
      this.canvas.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, button: e.button, moved: 0 });
      e.preventDefault();
    });
    on("pointermove", (e) => {
      const pointer = this.pointers.get(e.pointerId);
      if (!pointer) return;
      const [dx, dy] = this.unturned(e.clientX - pointer.x, e.clientY - pointer.y);
      const others = [...this.pointers.entries()].filter(([id]) => id !== e.pointerId).map(([, p]) => p);
      if (others.length) {
        // Two fingers: spreading them brings the model nearer, and moving them together slides it.
        const other = others[0];
        const before = Math.hypot(pointer.x - other.x, pointer.y - other.y);
        const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
        if (before > 0 && after > 0) this.zoom(before / after);
        const scale = this.perPixel();
        this.pose = panBy(this.pose, (-dx / 2) * scale, (dy / 2) * scale);
      } else if (pointer.button === 1 || pointer.button === 2 || e.shiftKey || e.ctrlKey) {
        const scale = this.perPixel();
        this.pose = panBy(this.pose, -dx * scale, dy * scale);
      } else if (!this.picking || pointer.moved > 4) {
        // Half a turn for a drag across the shorter side of the picture.
        const perPixel = Math.PI / Math.min(this.size.width, this.size.height);
        this.pose = orbitBy(this.pose, this.distance, dx * perPixel, dy * perPixel);
      }
      pointer.moved += Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y);
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      this.changed(true);
    });
    const up = (e: PointerEvent) => {
      const pointer = this.pointers.get(e.pointerId);
      this.pointers.delete(e.pointerId);
      if (pointer && e.type === "pointerup" && this.picking && pointer.button === 0 && pointer.moved <= 4) this.onPick?.(this.pick(...this.local(e)));
    };
    on("pointerup", up);
    on("pointercancel", up);
    on("wheel", (e) => {
      e.preventDefault();
      this.zoom(Math.exp(Math.max(-1, Math.min(1, e.deltaY / 300))));
    }, { passive: false });
    on("contextmenu", (e) => e.preventDefault());
  }

  private changed(cameraOnly = false): void {
    this.draw();
    if (!cameraOnly) this.onChange?.();
  }

  // ---- The picture, and the end ----------------------------------------------------------

  /** Done when every picture on the model's surfaces has been read (or has failed to be): until then they draw dark. */
  async settled(): Promise<void> {
    await Promise.all(this.loading);
  }

  /** The picture as it stands, as a PNG file. */
  async snapshot(): Promise<Uint8Array> {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.renderNow();
    const blob = await new Promise<Blob | null>((resolve) => this.canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("The program cannot create the image of the model.");
    return new Uint8Array(await blob.arrayBuffer());
  }

  /** Draw at once and count the pixels that are not the background's colour: how much of the picture the model fills. For tests. */
  filled(): number {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.renderNow();
    const gl = this.renderer.getContext();
    const [w, h] = [gl.drawingBufferWidth, gl.drawingBufferHeight];
    const pixels = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const [r, g, b] = this.back.map((v) => Math.round(v * 255));
    let count = 0;
    for (let i = 0; i < pixels.length; i += 4) if (Math.abs(pixels[i] - r) + Math.abs(pixels[i + 1] - g) + Math.abs(pixels[i + 2] - b) > 12) count++;
    return count;
  }

  /** Where a point of the model falls on the canvas, in CSS pixels from its top-left corner. For tests. */
  project(point: Vec3): [number, number] {
    const camera = this.camera();
    if (camera instanceof THREE.PerspectiveCamera || camera instanceof THREE.OrthographicCamera) camera.updateProjectionMatrix();
    const q = vector(point).project(camera);
    return [((q.x + 1) / 2) * this.size.width, ((1 - q.y) / 2) * this.size.height];
  }

  /** Stop, and give back what was taken from the graphics card. */
  dispose(): void {
    if (this.gone) return;
    this.gone = true;
    if (this.frame) cancelAnimationFrame(this.frame);
    for (const [type, handler] of this.listeners) this.canvas.removeEventListener(type, handler);
    for (const made of [...this.dressing, ...this.measureMarks, ...this.geometries.values(), ...this.derived.values()]) made.dispose();
    for (const texture of this.pictures.values()) {
      (texture.image as ImageBitmap | null)?.close?.();
      texture.dispose();
    }
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
