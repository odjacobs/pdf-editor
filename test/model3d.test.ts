/// The engine's part of 3D models: reading the models a document carries
/// and their views, adding a model, and keeping views; and the arithmetic
/// between a PDF view and a renderer's camera.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { ALL_PERMISSIONS } from "../src/engine/security";
import type { ModelView } from "../src/engine/types";
import { cross, dot, lookAt, orthographicHeight, poseFromC2w, poseFromMatrix, poseToC2w, poseToMatrix, sectionNormal, verticalFov, viewOfBox, type Vec3 } from "../src/model3d/camera";
import { makePdf, matchesGolden, mupdf, t, validatePdf } from "./helpers";
import { cubeMesh, writeU3d } from "./model3d-u3d-writer";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = InstanceType<typeof mupdf.PDFObject>;

/** A cube from 0 to 2, its sides red and its top and bottom blue. */
export const cubeFile = () =>
  writeU3d({
    nodes: [
      { kind: "group", name: "Assembly", parents: [{ name: "" }] },
      { kind: "model", name: "Cube", parents: [{ name: "Assembly" }], resource: "CubeMesh", shaders: ["Red", "Blue"] },
    ],
    meshes: [cubeMesh("CubeMesh", 2)],
    shaders: [
      { name: "Red", material: "RedMaterial" },
      { name: "Blue", material: "BlueMaterial" },
    ],
    materials: [
      { name: "RedMaterial", diffuse: [0.85, 0.2, 0.15] },
      { name: "BlueMaterial", diffuse: [0.15, 0.3, 0.85] },
    ],
  });

/** A PDF object from its written form. */
const parse = (doc: Doc, source: string): Obj => {
  // The written form is read by putting it in a document of its own and grafting the object across.
  const other = mupdf.Document.openDocument(new TextEncoder().encode(`%PDF-1.7\n1 0 obj\n${source}\nendobj\ntrailer\n<</Root 1 0 R>>\n`), "application/pdf") as Doc;
  const made = doc.graftObject(other.getTrailer().get("Root"));
  other.destroy();
  return made;
};

const C2W = [1, 0, 0, 0, 0, 1, 0, -1, 0, 1, 6, 1];

/** A page with a model the old way (two views, the second shown first) and one the newer way. */
function withModels(): Uint8Array {
  return makePdf([t("F1", 14, 72, 80, "A page with two 3D models")], (doc, page) => {
    const model = doc.addStream(
      cubeFile(),
      parse(
        doc,
        `<< /Type /3D /Subtype /U3D /DV 1 /VA [
          << /Type /3DView /XN (Front) /IN (front) /MS /M /C2W [${C2W.join(" ")}] /CO 5 /P << /Subtype /P /FOV 40 /PS /Min >>
             /BG << /Type /3DBG /Subtype /SC /C [0.2 0.4 0.6] >> /RM << /Type /3DRenderMode /Subtype /SolidWireframe >>
             /LS << /Type /3DLightingScheme /Subtype /CAD >>
             /SA [ << /Type /3DCrossSection /C [1 1 1] /O [null 0 30] /PO 0.25 /IV true >> ]
             /NA [ << /Type /3DNode /N (Cube) /V false /O 0.5 >> ] >>
          << /Type /3DView /XN <FEFF004F00620065006E> /MS /U3D /U3DPath (Camera 1) /P << /Subtype /O /OS 0.25 /OB /W >> >>
        ] >>`,
      ),
    );
    const plain = doc.addObject(
      parse(doc, `<< /Type /Annot /Subtype /3D /Rect [72 400 272 600] /Contents (A cube) /3DA << /A /PO /D /PC /TB false /NP true >> /F 4 >>`),
    );
    plain.put("3DD", model);
    plain.put("P", page);

    const file = doc.addObject(parse(doc, `<< /Type /Filespec /F (part.u3d) /UF (part.u3d) /EF << >> >>`));
    file.get("EF").put("F", doc.addStream(cubeFile(), parse(doc, `<< /Type /EmbeddedFile >>`)));
    const view = doc.addObject(parse(doc, `<< /Type /3DView /XN (Side) /MS /M /C2W [0 1 0 0 0 1 1 0 0 -9 1 1] /CO 10 >>`));
    const rich = doc.addObject(
      parse(
        doc,
        `<< /Type /Annot /Subtype /RichMedia /Rect [300 400 500 600] /NM (rich)
            /RichMediaSettings << /Activation << /Condition /PV /Presentation << /Toolbar false >> >> /Deactivation << /Condition /XD >> >>
            /RichMediaContent << /Configurations [ << /Type /RichMediaConfiguration /Subtype /3D /Instances [ << /Type /RichMediaInstance /Subtype /3D >> ] >> ]
              /Views [ << /Type /3DView /XN (Top) >> ] >> >>`,
      ),
    );
    rich.get("RichMediaContent").get("Configurations").get(0).get("Instances").get(0).put("Asset", file);
    rich.get("RichMediaContent").get("Views").push(view);
    rich.get("RichMediaSettings").get("Activation").put("View", view);
    // A RichMedia annotation that is not 3D at all: a video.
    const video = doc.addObject(
      parse(doc, `<< /Type /Annot /Subtype /RichMedia /Rect [72 650 172 700] /RichMediaContent << /Configurations [ << /Subtype /Video /Instances [ << /Subtype /Video >> ] >> ] >> >>`),
    );
    const annots = doc.newArray();
    annots.push(plain);
    annots.push(rich);
    annots.push(video);
    page.put("Annots", annots);
  });
}

const open = (bytes: Uint8Array, password?: string) => {
  const engine = createEngine(mupdf);
  engine.open(bytes, password);
  return engine;
};
const blank = () => open(makePdf([t("F1", 14, 72, 80, "First page"), t("F1", 14, 72, 80, "Second page")]));

describe("reading 3D models", () => {
  it("lists a page's models, with their views and how they start", () => {
    const engine = open(withModels());
    const [plain, rich] = engine.pageModels(0);
    expect(engine.pageModels(0)).toHaveLength(2);
    expect(plain).toMatchObject({ page: 0, bounds: [72, 192, 272, 392], format: "U3D", name: "A cube", defaultView: 1, hasPoster: false, richMedia: false });
    expect(plain.size).toBeGreaterThan(500);
    expect(plain.activation).toEqual({ activate: "page-open", deactivate: "page-close", toolbar: false, navigation: true });
    expect(plain.views).toEqual([
      {
        name: "Front",
        internalName: "front",
        c2w: C2W,
        orbit: 5,
        projection: { kind: "perspective", fov: 40, fit: "Min" },
        background: [expect.closeTo(0.2), expect.closeTo(0.4), expect.closeTo(0.6)],
        renderMode: "SolidWireframe",
        lighting: "CAD",
        sections: [{ center: [1, 1, 1], orientation: [null, 0, 30], opacity: 0.25, showIntersection: true }],
        nodes: [{ name: "Cube", visible: false, opacity: 0.5 }],
      },
      { name: "Oben", cameraNode: "Camera 1", projection: { kind: "orthographic", scale: 0.25, fit: "W" } },
    ]);
    expect(rich).toMatchObject({ bounds: [300, 192, 500, 392], format: "U3D", name: "part.u3d", defaultView: 1, richMedia: true });
    expect(rich.activation).toEqual({ activate: "page-visible", deactivate: "explicit", toolbar: false, navigation: false });
    expect(rich.views).toEqual([{ name: "Top" }, { name: "Side", c2w: [0, 1, 0, 0, 0, 1, 1, 0, 0, -9, 1, 1], orbit: 10 }]);
    expect(engine.documentModels().map((m) => m.id)).toEqual([plain.id, rich.id]);
  });

  it("gives a model's file and the scene read from it", () => {
    const engine = open(withModels());
    const [plain, rich] = engine.pageModels(0);
    for (const model of [plain, rich]) {
      const data = engine.modelData(0, model.id);
      expect(data.format).toBe("U3D");
      expect(Array.from(data.bytes)).toEqual(Array.from(cubeFile()));
    }
    const scene = engine.modelScene(0, plain.id);
    expect(scene.nodes.map((n) => n.name)).toEqual(["Assembly", "Cube"]);
    expect(scene.meshes[0].indices).toHaveLength(36);
    expect(() => engine.modelData(0, 999)).toThrow("no longer exists");
    expect(() => engine.pageModels(5)).toThrow("does not have this page");
  });

  it("holds a model's data to the document's protection", () => {
    const engine = open(withModels());
    engine.setSecurity({ permissionsPassword: "owner", permissions: { ...ALL_PERMISSIONS, copy: false, edit: false }, method: "aes-256" });
    const reader = open(engine.save().bytes!);
    const [model] = reader.pageModels(0);
    expect(model.views).toHaveLength(2);
    expect(() => reader.modelData(0, model.id)).toThrow(/has protection/);
    expect(() => reader.modelScene(0, model.id)).toThrow(/has protection/);
    expect(() => reader.addModelView(0, model.id, viewOfBox(null))).toThrow(/has protection/);
    reader.unlock("owner");
    expect(reader.modelData(0, model.id).bytes.length).toBe(cubeFile().length);
  });
});

describe("adding a 3D model", () => {
  const poster = () => {
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 30], false);
    const pixels = pixmap.getPixels();
    for (let i = 0; i < pixels.length; i += 3) pixels.set(i % 240 < 120 ? [200, 60, 40] : [40, 80, 200], i);
    const png = pixmap.asPNG().slice();
    pixmap.destroy();
    return png;
  };

  it("puts the model on the page with a first view of the whole of it, and a poster", () => {
    const engine = blank();
    const bytes = cubeFile();
    const info = engine.insertModel(1, { bytes, format: "U3D", bounds: [100, 150, 400, 375], name: "cube.u3d", poster: poster() });
    expect(info).toMatchObject({ canUndo: true, dirty: true });
    expect(engine.pageModels(0)).toEqual([]);
    const [model] = engine.pageModels(1);
    expect(model).toMatchObject({ page: 1, bounds: [100, 150, 400, 375], format: "U3D", name: "cube.u3d", defaultView: 0, hasPoster: true, richMedia: false });
    expect(model.activation).toEqual({ activate: "click", deactivate: "explicit", toolbar: true, navigation: false });
    // The view looks at the cube's middle from far enough off to see all of it.
    const [view] = model.views;
    expect(view.name).toBe("Default view");
    expect(view.projection).toEqual({ kind: "perspective", fov: 30, fit: "Min" });
    const pose = poseFromC2w(view.c2w!);
    const target = pose.position.map((p, k) => p + pose.forward[k] * view.orbit!);
    for (const coordinate of target) expect(coordinate).toBeCloseTo(1, 4);
    expect(view.orbit).toBeCloseTo(Math.sqrt(3) / Math.sin((15 * Math.PI) / 180), 4);

    const saved = engine.save().bytes!;
    expect(validatePdf(saved).pages).toBe(2);
    const again = open(saved);
    const [reread] = again.pageModels(1);
    expect(reread.views).toEqual(model.views);
    expect(Array.from(again.modelData(1, reread.id).bytes)).toEqual(Array.from(bytes));
    // What a reader that does not draw 3D shows: the poster, in the model's box.
    expect(matchesGolden("model3d-poster", again.renderPage(1, 0.5))).toBe(true);
    // As other readers of 3D PDFs expect to find it.
    const doc = mupdf.Document.openDocument(saved, "application/pdf") as Doc;
    const annot = doc.findPage(1).get("Annots").get(0);
    expect(annot.get("Subtype").asName()).toBe("3D");
    expect(annot.get("3DD").get("Subtype").asName()).toBe("U3D");
    expect(annot.get("3DD").get("Type").asName()).toBe("3D");
    expect(annot.get("3DV").asIndirect()).toBe(annot.get("3DD").get("VA").get(0).asIndirect());
    expect(annot.get("3DV").get("MS").asName()).toBe("M");
    expect(annot.get("AP").get("N").isStream()).toBe(true);
    doc.destroy();

    expect(engine.undo().canUndo).toBe(false);
    expect(engine.pageModels(1)).toEqual([]);
    engine.redo();
    expect(engine.pageModels(1)).toHaveLength(1);
  });

  it("takes the view it is given, and draws a plain box when there is no poster", () => {
    const engine = blank();
    const view: ModelView = { name: "As placed", c2w: poseToC2w(lookAt([5, 5, 5], [0, 0, 0], [0, 0, 1])), orbit: 8.66, projection: { kind: "orthographic", scale: 0.2, fit: "Min" }, background: [1, 1, 1], lighting: "Headlamp", renderMode: "Solid" };
    engine.insertModel(0, { bytes: cubeFile(), format: "U3D", bounds: [50, 50, 250, 250], view });
    const [model] = engine.pageModels(0);
    expect(model.name).toBe("3D model");
    expect(model.hasPoster).toBe(true);
    expect(model.views[0]).toMatchObject({ name: "As placed", orbit: expect.closeTo(8.66), projection: { kind: "orthographic", scale: expect.closeTo(0.2), fit: "Min" }, lighting: "Headlamp", renderMode: "Solid" });
    model.views[0].c2w!.forEach((v, i) => expect(v).toBeCloseTo(view.c2w![i], 5));
    validatePdf(engine.save().bytes!);
  });

  it("refuses what is not a model", () => {
    const engine = blank();
    expect(() => engine.insertModel(0, { bytes: new TextEncoder().encode("not a model"), format: "U3D", bounds: [0, 0, 100, 100] })).toThrow("not a U3D file");
    expect(() => engine.insertModel(0, { bytes: cubeFile(), format: "PRC", bounds: [0, 0, 100, 100] })).toThrow("not a PRC file");
    expect(() => engine.insertModel(0, { bytes: cubeFile(), format: "U3D", bounds: [0, 0, 0.5, 100] })).toThrow("too small");
    expect(() => engine.insertModel(0, { bytes: cubeFile(), format: "U3D", bounds: [0, 0, 100, 100], poster: new Uint8Array([1, 2, 3]) })).toThrow("image of the model");
    expect(engine.pageModels(0)).toEqual([]);
    expect(engine.undo().canUndo).toBe(false);
    expect(validatePdf(engine.save().bytes!).pages).toBe(2);
  });

  it("is moved, resized and deleted as any annotation is", () => {
    const engine = blank();
    engine.insertModel(0, { bytes: cubeFile(), format: "U3D", bounds: [100, 100, 300, 250] });
    const id = engine.pageModels(0)[0].id;
    engine.moveAnnotation(0, id, 20, -10);
    expect(engine.pageModels(0)[0].bounds).toEqual([120, 90, 320, 240]);
    engine.resizeAnnotation(0, id, 0.5, 2);
    expect(engine.pageModels(0)[0].bounds).toEqual([120, 90, 220, 390]);
    engine.setModelBounds(0, id, [10, 20, 110, 95]);
    expect(engine.pageModels(0)[0].bounds).toEqual([10, 20, 110, 95]);
    engine.undo();
    expect(engine.pageModels(0)[0].bounds).toEqual([120, 90, 220, 390]);
    validatePdf(engine.save().bytes!);
    engine.deleteAnnotation(0, id);
    expect(engine.pageModels(0)).toEqual([]);
    expect(engine.documentModels()).toEqual([]);
  });
});

describe("a model's views", () => {
  const camera = (from: Vec3, name: string): ModelView => ({ name, c2w: poseToC2w(lookAt(from, [1, 1, 1], [0, 0, 1])), orbit: 9, projection: { kind: "perspective", fov: 45, fit: "Min" } });

  it("are added, renamed, chosen as the first and deleted, an undo step each", () => {
    const engine = blank();
    engine.insertModel(0, { bytes: cubeFile(), format: "U3D", bounds: [100, 100, 400, 400] });
    const id = engine.pageModels(0)[0].id;
    const names = () => engine.pageModels(0)[0].views.map((v) => v.name);
    const first = () => engine.pageModels(0)[0].defaultView;

    engine.addModelView(0, id, { ...camera([10, 1, 1], "From the right"), background: [0.1, 0.1, 0.1], renderMode: "Wireframe", lighting: "Night", sections: [{ center: [1, 1, 1], orientation: [0, null, 0], opacity: 0.5, showIntersection: false }], nodes: [{ name: "Cube", visible: false }] });
    engine.addModelView(0, id, camera([1, 1, 10], "From above"), true);
    expect(names()).toEqual(["Default view", "From the right", "From above"]);
    expect(first()).toBe(2);
    expect(engine.pageModels(0)[0].views[1]).toMatchObject({
      background: [expect.closeTo(0.1), expect.closeTo(0.1), expect.closeTo(0.1)],
      renderMode: "Wireframe",
      lighting: "Night",
      sections: [{ center: [1, 1, 1], orientation: [0, null, 0], opacity: 0.5, showIntersection: false }],
      nodes: [{ name: "Cube", visible: false }],
    });

    engine.renameModelView(0, id, 1, "  Right side ");
    expect(names()).toEqual(["Default view", "Right side", "From above"]);
    engine.undo();
    expect(names()).toEqual(["Default view", "From the right", "From above"]);
    engine.redo();

    engine.setDefaultModelView(0, id, 1);
    expect(first()).toBe(1);
    // Deleting a view before the first one keeps the same view first.
    engine.deleteModelView(0, id, 0);
    expect(names()).toEqual(["Right side", "From above"]);
    expect(first()).toBe(0);
    // Deleting the first one hands that place to the top of the list.
    engine.setDefaultModelView(0, id, 1);
    engine.deleteModelView(0, id, 1);
    expect(names()).toEqual(["Right side"]);
    expect(first()).toBe(0);
    engine.undo();
    expect(names()).toEqual(["Right side", "From above"]);
    expect(first()).toBe(1);

    expect(() => engine.deleteModelView(0, id, 7)).toThrow("no longer exists");
    expect(() => engine.renameModelView(0, id, 0, " ")).toThrow("must have a name");
    expect(() => engine.addModelView(0, id, { name: "Bad", c2w: [1, 2, 3] })).toThrow("camera");

    const saved = engine.save().bytes!;
    validatePdf(saved);
    const reread = open(saved).pageModels(0)[0];
    expect(reread.views.map((v) => v.name)).toEqual(["Right side", "From above"]);
    expect(reread.defaultView).toBe(1);
    // The annotation and the model's own list agree on which view is first.
    const doc = mupdf.Document.openDocument(saved, "application/pdf") as Doc;
    const annot = doc.findPage(0).get("Annots").get(0);
    expect(annot.get("3DD").get("DV").asNumber()).toBe(1);
    expect(annot.get("3DV").asIndirect()).toBe(annot.get("3DD").get("VA").get(1).asIndirect());
    doc.destroy();

    engine.deleteModelView(0, id, 0);
    engine.deleteModelView(0, id, 0);
    expect(engine.pageModels(0)[0]).toMatchObject({ views: [], defaultView: -1 });
    validatePdf(engine.save().bytes!);
  });

  it("are kept for models held either way, and for a view that hung from the annotation alone", () => {
    const engine = open(withModels());
    const [plain, rich] = engine.pageModels(0);
    engine.addModelView(0, rich.id, camera([9, 9, 9], "Corner"), true);
    expect(engine.pageModels(0)[1]).toMatchObject({ defaultView: 2 });
    expect(engine.pageModels(0)[1].views.map((v) => v.name)).toEqual(["Top", "Side", "Corner"]);
    engine.deleteModelView(0, plain.id, 1);
    expect(engine.pageModels(0)[0]).toMatchObject({ defaultView: 0 });
    const saved = engine.save().bytes!;
    validatePdf(saved);
    expect(open(saved).pageModels(0).map((m) => m.views.map((v) => v.name))).toEqual([["Front"], ["Top", "Side", "Corner"]]);

    // An annotation whose own view is not in the model's list: it counts as the first, and stays so through an edit.
    const own = makePdf([""], (doc, page) => {
      const annot = doc.addObject(parse(doc, `<< /Type /Annot /Subtype /3D /Rect [10 10 110 110] /3DV << /Type /3DView /XN (Own) /MS /M /C2W [${C2W.join(" ")}] >> >>`));
      annot.put("3DD", doc.addStream(cubeFile(), parse(doc, `<< /Type /3D /Subtype /U3D /VA [ << /Type /3DView /XN (Listed) >> ] >>`)));
      const annots = doc.newArray();
      annots.push(annot);
      page.put("Annots", annots);
    });
    const other = open(own);
    const model = other.pageModels(0)[0];
    expect(model.views.map((v) => v.name)).toEqual(["Own", "Listed"]);
    expect(model.defaultView).toBe(0);
    other.renameModelView(0, model.id, 1, "Second");
    expect(other.pageModels(0)[0]).toMatchObject({ defaultView: 0, views: [{ name: "Own" }, { name: "Second" }] });
    validatePdf(other.save().bytes!);
  });
});

describe("cameras", () => {
  const close = (a: number[], b: number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 9));

  it("turns a PDF view's matrix into a renderer's and back", () => {
    const pose = lookAt([3, -4, 5], [0, 0, 0], [0, 0, 1]);
    // Right, up and the way it looks are at right angles, right-handed with the camera looking along its own -z.
    expect(dot(pose.right, pose.up)).toBeCloseTo(0);
    expect(dot(pose.right, pose.forward)).toBeCloseTo(0);
    close(cross(pose.right, pose.up), pose.forward.map((v) => -v));
    expect(pose.up[2]).toBeGreaterThan(0);
    const c2w = poseToC2w(pose);
    close(c2w.slice(6, 9), pose.forward);
    close(c2w.slice(9), [3, -4, 5]);
    const matrix = poseToMatrix(pose);
    expect(matrix).toHaveLength(16);
    close(matrix.slice(8, 11), pose.forward.map((v) => -v));
    close(matrix.slice(12), [3, -4, 5, 1]);
    close(poseToC2w(poseFromMatrix(matrix)), c2w);
    close(poseToC2w(poseFromC2w(c2w)), c2w);
  });

  it("reads the view media9 writes for a model seen from the front", () => {
    // Camera 27 units out along -y looking along +y, z up: C2W as that package writes it.
    const pose = poseFromC2w([1, 0, 0, 0, 0, 1, 0, 1, 0, 0, -27, 0]);
    close(pose.forward, [0, 1, 0]);
    close(pose.up, [0, 0, 1]);
    close(pose.right, [1, 0, 0]);
    // A matrix that is not square, or is mirrored, still gives a camera looking the way it says.
    const skewed = poseFromC2w([-2, 0, 0, 0, 0.3, 5, 0, 3, 0, 1, 2, 3]);
    close(skewed.forward, [0, 1, 0]);
    close(skewed.up, [0, 0, 1]);
    close(cross(skewed.right, skewed.up), [0, -1, 0]);
    close(poseFromC2w([0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3]).position, [1, 2, 3]);
  });

  it("works out how much a view sees", () => {
    // 60 degrees across the shorter side; a box twice as wide as tall sees those 60 degrees from top to bottom.
    expect(verticalFov({ kind: "perspective", fov: 60, fit: "Min" }, 400, 200)).toBeCloseTo(60);
    expect(verticalFov({ kind: "perspective", fov: 60, fit: "H" }, 400, 200)).toBeCloseTo(60);
    expect(verticalFov({ kind: "perspective", fov: 60, fit: "W" }, 400, 200)).toBeCloseTo((2 * Math.atan(Math.tan(Math.PI / 6) / 2) * 180) / Math.PI);
    expect(verticalFov({ kind: "perspective", fov: 60, fit: "Max" }, 200, 400)).toBeCloseTo(60);
    expect(orthographicHeight({ kind: "orthographic", scale: 0.1, fit: "W" }, 400, 200)).toBeCloseTo(5);
    expect(orthographicHeight({ kind: "orthographic", scale: 0.1, fit: "Min" }, 400, 200)).toBeCloseTo(10);
    expect(orthographicHeight({ kind: "orthographic", scale: 2, fit: "Absolute" }, 400, 200)).toBeCloseTo(100);
  });

  it("makes a first view that holds the whole box, and reads a cross-section's direction", () => {
    const view = viewOfBox({ min: [0, 0, 0], max: [4, 2, 2] });
    const pose = poseFromC2w(view.c2w!);
    close(pose.position.map((p, k) => p + pose.forward[k] * view.orbit!), [2, 1, 1]);
    // The box's corners all lie inside the cone the view sees.
    const half = (15 * Math.PI) / 180;
    for (const corner of [[0, 0, 0], [4, 2, 2], [4, 0, 2], [0, 2, 0]] as Vec3[]) {
      const to = corner.map((v, k) => v - pose.position[k]) as Vec3;
      expect(Math.acos(dot(to, pose.forward) / Math.hypot(...to))).toBeLessThanOrEqual(half + 1e-9);
    }
    close(sectionNormal([null, 0, 0]), [1, 0, 0]);
    close(sectionNormal([0, null, 0]), [0, 1, 0]);
    close(sectionNormal([0, 0, null]), [0, 0, 1]);
    close(sectionNormal([null, 0, 90]), [0, 1, 0]);
    close(sectionNormal([null, 90, 0]), [0, 0, -1]);
  });
});

// The fixture the browser tests open: written here so that it is made by the same code the tests check.
describe("the browser tests' fixture", () => {
  const file = path.resolve(import.meta.dirname, "..", "public", "dev", "model3d.pdf");
  const make = () => {
    const engine = open(makePdf([t("F2", 18, 72, 90, "A 3D model") + t("F1", 11, 72, 115, "Click the picture to turn the model on."), t("F1", 11, 72, 90, "A page with no model on it.")]));
    engine.insertModel(0, { bytes: cubeFile(), format: "U3D", bounds: [106, 150, 506, 450], name: "cube.u3d" });
    const id = engine.pageModels(0)[0].id;
    engine.addModelView(0, id, { name: "Top", c2w: poseToC2w(lookAt([1, 1, 12], [1, 1, 1], [0, 1, 0])), orbit: 11, projection: { kind: "orthographic", scale: 0.2, fit: "Min" }, background: [0.9, 0.95, 1] });
    return engine.save().bytes!;
  };
  it("is the document this code makes", () => {
    if (process.env.UPDATE_FIXTURE || !fs.existsSync(file)) fs.writeFileSync(file, make());
    const engine = open(new Uint8Array(fs.readFileSync(file)));
    const [model] = engine.pageModels(0);
    expect(model.views.map((v) => v.name)).toEqual(["Default view", "Top"]);
    expect(engine.modelScene(0, model.id).meshes[0].indices).toHaveLength(36);
  });
});

describe("moving a camera", () => {
  const close = (a: number[], b: number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 9));
  it("swings about the point in front of it, slides, and moves in and out", async () => {
    const { orbitBy, orbitTarget, panBy, dollyBy, fitPose, sectionOrientation } = await import("../src/model3d/camera");
    const start = lookAt([0, -10, 0], [0, 0, 0], [0, 0, 1]);
    // A quarter turn sideways: the camera ends on the -x side, still looking at the middle, still upright.
    const side = orbitBy(start, 10, Math.PI / 2, 0);
    close(side.position, [-10, 0, 0]);
    close(side.forward, [1, 0, 0]);
    close(side.up, [0, 0, 1]);
    close(orbitTarget(side, 10), [0, 0, 0]);
    // A quarter turn over the top: looking straight down.
    const top = orbitBy(start, 10, 0, Math.PI / 2);
    close(top.position, [0, 0, 10]);
    close(top.forward, [0, 0, -1]);
    // Any swing keeps the axes square and the distance the same.
    const any = orbitBy(orbitBy(start, 10, 0.7, -0.4), 10, -1.9, 2.2);
    expect(dot(any.right, any.up)).toBeCloseTo(0);
    expect(dot(any.right, any.forward)).toBeCloseTo(0);
    expect(Math.hypot(...any.position)).toBeCloseTo(10);
    close(panBy(start, 2, 3).position, [2, -10, 3]);
    const nearer = dollyBy(start, 10, 0.5);
    close(nearer.pose.position, [0, -5, 0]);
    expect(nearer.distance).toBe(5);
    const fitted = fitPose(start, { min: [10, 10, 10], max: [12, 12, 12] }, 60);
    close(orbitTarget(fitted.pose, fitted.distance), [11, 11, 11]);
    expect(fitted.distance).toBeCloseTo(Math.sqrt(3) / 0.5);
    for (const axis of [0, 1, 2]) {
      const normal = [0, 0, 0];
      normal[axis] = 1;
      close(sectionNormal(sectionOrientation(axis, false)), normal);
      close(sectionNormal(sectionOrientation(axis, true)), normal.map((v) => -v));
    }
  });
});

describe("PRC models in a document", () => {
  it("are added and read, and one of a kind that cannot be drawn says so", async () => {
    const { writePrc } = await import("./model3d-prc-writer");
    const packed = writePrc({ colors: [], styles: [], tess: [{ kind: "packed" }], parts: [{ name: "P", items: [{ type: "polyBrep", name: "Packed", tess: 0 }] }], products: [{ name: "Top", part: 0 }] });
    const engine = blank();
    // A model this app cannot draw can still be put in the document, with a view left for its reader to choose.
    engine.insertModel(0, { bytes: packed, format: "PRC", bounds: [50, 50, 250, 200], name: "part.prc" });
    const [model] = engine.pageModels(0);
    expect(model).toMatchObject({ format: "PRC", name: "part.prc" });
    expect(Array.from(engine.modelData(0, model.id).bytes)).toEqual(Array.from(packed));
    expect(() => engine.modelScene(0, model.id)).toThrow("This PRC model uses a type of data that the program cannot read.");
    expect(() => engine.readModelFile("PRC", packed)).toThrow("that the program cannot read");
    const saved = engine.save().bytes!;
    validatePdf(saved);
    const doc = mupdf.Document.openDocument(saved, "application/pdf") as Doc;
    expect(doc.findPage(0).get("Annots").get(0).get("3DD").get("Subtype").asName()).toBe("PRC");
    doc.destroy();
  });
});
