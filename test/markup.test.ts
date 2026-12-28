/// The kinds of annotation for review: how each is written, drawn, changed
/// and measured, and the properties they all have.
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { measure } from "../src/engine/measure";
import type { AnnotInfo, AnnotSpec, EngineApi, Point, Quad, Rect, StampName } from "../src/engine/types";
import { fixture, matchesGolden, mupdf, openFixture, validatePdf } from "./helpers";

const RED: [number, number, number] = [1, 0, 0];
const quads: Quad[] = [
  [72, 300, 300, 300, 72, 315, 300, 315],
  [72, 320, 200, 320, 72, 335, 200, 335],
];
const corners: Point[] = [[100, 300], [250, 290], [270, 400], [110, 410]];
const mm = { pointsPerUnit: 72 / 25.4, unit: "mm" };
const STAMPS: StampName[] = [
  "Approved", "Draft", "Confidential", "Final", "NotApproved", "ForComment", "Void", "Expired", "Sold", "TopSecret",
  "AsIs", "Departmental", "Experimental", "ForPublicRelease", "NotForPublicRelease",
];

const kinds: Record<string, { spec: AnnotSpec; types: string[] }> = {
  squiggly: { spec: { type: "Squiggly", quads, color: RED }, types: ["Squiggly"] },
  polygon: { spec: { type: "Polygon", points: corners, color: RED, width: 2, fill: [1, 1, 0] }, types: ["Polygon"] },
  "cloudy polygon": { spec: { type: "Polygon", points: corners, color: RED, width: 2, cloudy: true }, types: ["Polygon"] },
  polyline: { spec: { type: "PolyLine", points: corners, color: RED, width: 2 }, types: ["PolyLine"] },
  callout: {
    spec: { type: "Callout", rect: [300, 300, 420, 340], tip: [200, 400], knee: [270, 320], text: "Look here", color: [0, 0, 1], fontSize: 12 },
    types: ["FreeText"],
  },
  caret: { spec: { type: "Caret", at: [200, 300], text: "a word", color: [0, 0, 1] }, types: ["Caret"] },
  replacement: { spec: { type: "Replace", quads, text: "better words", color: RED }, types: ["StrikeOut", "Caret"] },
  "named stamp": { spec: { type: "NamedStamp", rect: [100, 300, 290, 350], name: "Approved" }, types: ["Stamp"] },
  "attached file": {
    spec: { type: "FileAttachment", at: [100, 300], name: "notes é.txt", bytes: new TextEncoder().encode("hello"), description: "Some notes" },
    types: ["FileAttachment"],
  },
  distance: { spec: { type: "Measure", kind: "distance", points: [[100, 300], [300, 320]], color: RED, width: 1, scale: mm }, types: ["Line"] },
  perimeter: { spec: { type: "Measure", kind: "perimeter", points: corners, color: RED, width: 1, scale: mm }, types: ["PolyLine"] },
  area: { spec: { type: "Measure", kind: "area", points: corners, color: RED, width: 1, scale: mm }, types: ["Polygon"] },
};

const reopen = (bytes: Uint8Array) => {
  const engine = createEngine(mupdf);
  engine.open(bytes);
  return engine;
};

/** Save, check the file, and give the first page's annotations as the PDF has them (pop-ups left out). */
function written(engine: EngineApi) {
  const saved = engine.save().bytes!;
  validatePdf(saved);
  const list = mupdf.Document.openDocument(saved, "application/pdf").asPDF()!.findPage(0).get("Annots");
  return Array.from({ length: list.length }, (_, i) => list.get(i)).filter((a) => a.get("Subtype").asName() !== "Popup");
}
const pixels = (engine: EngineApi) => new Uint8Array(engine.renderPage(0, 1).pixels!);
const add = (spec: AnnotSpec, engine = openFixture("sample.pdf").engine) => {
  engine.addAnnotation(0, spec);
  return { engine, info: engine.getAnnotations(0).at(-1)! };
};
const near = (got: number[], want: number[], within = 0.01) =>
  got.forEach((n, i) => expect(Math.abs(n - want[i]), `${got} should be ${want}`).toBeLessThanOrEqual(within));

/** The box around everything that differs between two pictures of a page. */
function changedArea(engine: EngineApi, before: Uint8Array): Rect {
  const { width, height, pixels: after } = engine.renderPage(0, 1);
  const now = new Uint8Array(after!);
  const box: Rect = [width, height, 0, 0];
  for (let i = 0; i < now.length; i += 4) {
    if (now[i] === before[i] && now[i + 1] === before[i + 1] && now[i + 2] === before[i + 2]) continue;
    const [x, y] = [(i / 4) % width, Math.floor(i / 4 / width)];
    [box[0], box[1], box[2], box[3]] = [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x + 1), Math.max(box[3], y + 1)];
  }
  return box;
}

describe.each(Object.entries(kinds))("a %s", (name, { spec, types }) => {
  it("is drawn, saved and undone as one step", () => {
    const { engine } = openFixture("sample.pdf");
    const before = pixels(engine);
    engine.addAnnotation(0, spec);
    expect(engine.getAnnotations(0).map((a) => a.type)).toEqual(types);
    const drawn = pixels(engine);
    expect(Buffer.compare(before, drawn)).not.toBe(0);

    const saved = engine.save().bytes!;
    validatePdf(saved);
    const again = reopen(saved);
    expect(again.getAnnotations(0).map((a) => [a.type, a.contents, a.bounds])).toEqual(
      engine.getAnnotations(0).map((a) => [a.type, a.contents, a.bounds]),
    );
    expect(Buffer.compare(pixels(again), drawn)).toBe(0);

    expect(engine.undo().canUndo).toBe(false);
    expect(engine.getAnnotations(0)).toHaveLength(0);
    expect(Buffer.compare(pixels(engine), before)).toBe(0);
    engine.redo();
    expect(Buffer.compare(pixels(engine), drawn)).toBe(0);
  });

  it("leaves nothing on the page when deleted", () => {
    const { engine, info } = add(spec);
    engine.deleteAnnotation(0, info.id);
    expect(engine.getAnnotations(0)).toHaveLength(0);
    // Not even a pop-up.
    expect(mupdf.Document.openDocument(engine.save().bytes!, "application/pdf").asPDF()!.findPage(0).get("Annots").length).toBe(0);
  });

  it("moves, when it can be moved, without changing", () => {
    const { engine, info } = add(spec);
    if (!info.movable) return;
    engine.moveAnnotation(0, info.id, 30, 40);
    const moved = engine.getAnnotations(0).find((a) => a.id === info.id)!;
    near(moved.bounds, [info.bounds[0] + 30, info.bounds[1] + 40, info.bounds[2] + 30, info.bounds[3] + 40]);
    expect(moved.contents).toBe(info.contents);
    validatePdf(engine.save().bytes!);
  });

  if (["squiggly", "cloudy polygon", "callout", "caret", "named stamp", "distance"].includes(name)) {
    it("looks as it did", () => {
      const { engine } = add(spec);
      const picture = engine.renderPage(0, 1, [60, 270, 440, 430]);
      expect(matchesGolden(`markup-${name.replace(" ", "-")}`, picture)).toBe(true);
    });
  }
});

describe("what is written", () => {
  const object = (name: string) => written(add(kinds[name].spec).engine);

  it("a cloudy polygon has a cloud border, and a plain one its fill", () => {
    const [cloud] = object("cloudy polygon");
    expect(cloud.get("BE", "S").asName()).toBe("C");
    expect(cloud.get("IT").asName()).toBe("PolygonCloud");
    const [plain] = object("polygon");
    expect(plain.get("BE").isNull()).toBe(true);
    expect(plain.get("IC").toString(true)).toBe("[1 1 0]");
  });

  it("a callout has its line from tip to box, ending in an arrow", () => {
    const [callout] = object("callout");
    expect(callout.get("IT").asName()).toBe("FreeTextCallout");
    expect(callout.get("LE").asName()).toBe("OpenArrow");
    // PDF coordinates go up from the bottom of the page.
    expect(callout.get("CL").toString(true)).toBe("[200 392 270 472 300 472]");
  });

  it("a callout's line leaves from the side facing the tip, and may be straight", () => {
    const line = (tip: Point) =>
      written(add({ type: "Callout", rect: [300, 300, 400, 340], tip, text: "x", color: RED, fontSize: 12 }).engine)[0].get("CL").toString(true);
    expect(line([500, 330])).toBe("[500 462 400 472]");
    expect(line([350, 200])).toBe("[350 592 350 492]");
    expect(line([350, 500])).toBe("[350 292 350 452]");
  });

  it("a replacement is a caret with a strike-out grouped with it", () => {
    const [strike, caret] = object("replacement");
    expect(strike.get("IT").asName()).toBe("StrikeOutTextEdit");
    expect(caret.get("IRT").isNull()).toBe(true);
    expect(strike.get("IRT").asIndirect()).toBe(caret.asIndirect());
    expect(strike.get("RT").asName()).toBe("Group");
    expect(caret.get("IT").asName()).toBe("Replace");
    expect(caret.get("Contents").asString()).toBe("better words");
  });

  it("measurements carry their scale", () => {
    for (const [name, intent, contents] of [
      ["distance", "LineDimension", "70.91 mm"],
      ["perimeter", "PolyLineDimension", measure("perimeter", corners, mm).label],
      ["area", "PolygonDimension", measure("area", corners, mm).label],
    ]) {
      const [annot] = object(name);
      expect(annot.get("IT").asName()).toBe(intent);
      expect(annot.get("Contents").asString()).toBe(contents);
      const scale = annot.get("Measure");
      expect(scale.get("Subtype").asName()).toBe("RL");
      expect(scale.get("R").asString()).toBe("1 mm = 2.8346 pt");
      expect(scale.get("X", 0, "U").asString()).toBe("mm");
      expect(scale.get("X", 0, "C").asNumber()).toBeCloseTo(25.4 / 72, 5);
      expect(scale.get("D", 0, "C").asNumber()).toBe(1);
      expect(scale.get("A", 0, "U").asString()).toBe("mm²");
    }
  });

  it("an attached file can be got out again", () => {
    const { engine } = add(kinds["attached file"].spec);
    const again = reopen(engine.save().bytes!);
    const [file] = again.attachments();
    expect(file).toMatchObject({ name: "notes é.txt", description: "Some notes", size: 5, page: 0 });
    expect(new TextDecoder().decode(again.attachmentBytes(file.id))).toBe("hello");
    expect(again.getAnnotations(0)[0].contents).toBe("Some notes");
  });

  it("every stamp has its name and says something of its own", () => {
    const pictures = new Set<string>();
    for (const name of STAMPS) {
      const { engine } = add({ type: "NamedStamp", rect: [100, 300, 290, 350], name });
      const [stamp] = written(engine);
      expect(stamp.get("Name").asName()).toBe(name);
      const drawing = stamp.get("AP", "N").readStream().asString();
      const words = [...drawing.matchAll(/\((.*?)\) Tj/g)].map((m) => m[1]).join("");
      expect(words.replaceAll(" ", "")).toBe(name.toUpperCase());
      pictures.add(drawing);
    }
    expect(pictures.size).toBe(STAMPS.length);
  });
});

describe("changing them", () => {
  it("deleting either half of a replacement deletes both", () => {
    for (const half of [0, 1]) {
      const { engine } = add(kinds.replacement.spec);
      engine.deleteAnnotation(0, engine.getAnnotations(0)[half].id);
      expect(engine.getAnnotations(0)).toHaveLength(0);
      engine.undo();
      const [strike, caret] = engine.getAnnotations(0);
      expect(strike).toMatchObject({ type: "StrikeOut", replyTo: caret.id, movable: false });
      expect(caret).toMatchObject({ type: "Caret", replyTo: null, movable: false, resizable: false, contents: "better words" });
    }
  });

  it("a callout keeps its knee when moved and resized", () => {
    const { engine, info } = add(kinds.callout.spec);
    const line = () => written(engine)[0].get("CL").toString(true);
    engine.moveAnnotation(0, info.id, 10, 20);
    expect(line()).toBe("[210 372 280 452 310 452]");
    engine.moveAnnotation(0, info.id, -10, -20);
    engine.resizeAnnotation(0, info.id, 2, 2);
    // Twice as far from the top-left corner of box and line together, (200, 300).
    expect(line()).toBe("[200 292 340 452 400 452]");
    engine.updateAnnotation(0, info.id, { text: "Changed", fill: [1, 1, 0] });
    expect(line()).toBe("[200 292 340 452 400 452]");
  });

  it("a measurement is worked out again when resized", () => {
    for (const kind of ["distance", "perimeter", "area"] as const) {
      const points: Point[] = kind === "distance" ? [[100, 300], [200, 300]] : [[100, 300], [200, 300], [200, 400], [100, 400]];
      const { engine, info } = add({ type: "Measure", kind, points, color: RED, width: 1, scale: { pointsPerUnit: 10, unit: "m" } });
      expect(info.contents).toBe({ distance: "10 m", perimeter: "30 m", area: "100 m²" }[kind]);
      engine.resizeAnnotation(0, info.id, 2, 2);
      expect(engine.getAnnotations(0)[0].contents).toBe({ distance: "20 m", perimeter: "60 m", area: "400 m²" }[kind]);
    }
  });

  it("rejects shapes with too few points", () => {
    const { engine } = openFixture("sample.pdf");
    const line: Point[] = [[0, 0], [9, 9]];
    expect(() => engine.addAnnotation(0, { type: "Polygon", points: line, color: RED, width: 1 })).toThrow("not sufficient points");
    expect(() => engine.addAnnotation(0, { type: "Measure", kind: "area", points: line, color: RED, width: 1, scale: mm })).toThrow("number of points");
    expect(() => engine.addAnnotation(0, { type: "Replace", quads: [], text: "x", color: RED })).toThrow("no text to replace");
    expect(engine.getAnnotations(0)).toHaveLength(0);
  });
});

describe("where MuPDF's own drawing is put right", () => {
  it("shows the whole value on a line too short to hold it", () => {
    const { engine } = openFixture("sample.pdf");
    const before = pixels(engine);
    engine.addAnnotation(0, { type: "Measure", kind: "distance", points: [[300, 300], [308, 300]], color: RED, width: 1, scale: { pointsPerUnit: 0.001, unit: "mm" } });
    const [left, , right] = changedArea(engine, before);
    // "8000 mm" is some 49 points wide, and centred on the line.
    expect(right - left).toBeGreaterThan(44);
    expect(Math.abs((left + right) / 2 - 304)).toBeLessThan(4);
    const [info] = engine.getAnnotations(0);
    expect(info.bounds[0]).toBeLessThanOrEqual(left);
    expect(info.bounds[2]).toBeGreaterThanOrEqual(right);
  });

  it("writes a distance the right way up whichever end was drawn first", () => {
    const draw = (points: Point[]) => pixels(add({ type: "Measure", kind: "distance", points, color: RED, width: 1, scale: mm }).engine);
    expect(Buffer.compare(draw([[100, 300], [300, 340]]), draw([[300, 340], [100, 300]]))).toBe(0);
  });

  it.each([90, 180, 270])("sets marks upright on a page turned %i degrees", (degrees) => {
    // On a blank page, the same mark must give the same picture however the page is turned.
    const blank = (rotate: 0 | 90 | 180 | 270) => {
      const doc = new mupdf.PDFDocument();
      const sideways = rotate % 180 !== 0;
      doc.insertPage(-1, doc.addPage([0, 0, sideways ? 300 : 400, sideways ? 400 : 300], rotate, {}, ""));
      return reopen(doc.saveToBuffer("").asUint8Array().slice());
    };
    const specs: AnnotSpec[] = [
      { type: "NamedStamp", rect: [100, 100, 290, 150], name: "Approved" },
      { type: "Caret", at: [100, 100], text: "x", color: RED },
      { type: "FileAttachment", at: [100, 100], name: "a.txt", bytes: new Uint8Array(3) },
      { type: "Measure", kind: "distance", points: [[100, 100], [250, 100]], color: RED, width: 1, scale: mm },
    ];
    for (const spec of specs) {
      const [flat, turned] = [blank(0), blank(degrees as 90)];
      const check = () => {
        const [want, got] = [flat, turned].map(pixels);
        // Edges are smoothed a little differently, so compare the darkness of blocks of the picture.
        const blocks = (p: Uint8Array) => {
          const sums = new Array<number>(40 * 30).fill(0);
          for (let i = 0; i < p.length; i += 4) sums[Math.floor(Math.floor(i / 1600) / 10) * 40 + Math.floor(((i / 4) % 400) / 10)] += 255 - p[i + 1];
          return sums.map((s) => s / 100);
        };
        const [a, b] = [blocks(want), blocks(got)];
        expect(Math.max(...a.map((v, i) => Math.abs(v - b[i]))), spec.type).toBeLessThan(25);
        near(turned.getAnnotations(0)[0].bounds, flat.getAnnotations(0)[0].bounds, 1);
      };
      for (const engine of [flat, turned]) engine.addAnnotation(0, spec);
      check();
      for (const engine of [flat, turned]) {
        const { id } = engine.getAnnotations(0)[0];
        engine.moveAnnotation(0, id, 20, 30);
        engine.updateAnnotation(0, id, { color: [0, 0, 1] });
      }
      check();
      validatePdf(turned.save().bytes!);
    }
  });
});

describe("measure", () => {
  const unit = { pointsPerUnit: 1, unit: "pt" };
  it("gives lengths and areas to scale", () => {
    expect(measure("distance", [[0, 0], [3, 4]], unit)).toEqual({ value: 5, label: "5 pt" });
    expect(measure("distance", [[0, 0], [25, 0]], { pointsPerUnit: 2, unit: "mm" })).toEqual({ value: 12.5, label: "12.5 mm" });
    expect(measure("perimeter", [[0, 0], [3, 4], [3, 10]], unit).value).toBe(11);
    expect(measure("area", [[0, 0], [4, 0], [4, 5], [0, 5]], { pointsPerUnit: 2.5, unit: "mm" })).toEqual({ value: 3.2, label: "3.2 mm²" });
    // Whichever way round the corners go.
    expect(measure("area", [[0, 5], [4, 5], [4, 0], [0, 0]], unit).value).toBe(20);
  });
  it("copes with nothing to measure, and with very small values", () => {
    expect(measure("distance", [], unit).label).toBe("0 pt");
    expect(measure("area", [[0, 0], [1, 1]], unit).label).toBe("0 pt²");
    expect(measure("distance", [[0, 0], [1, 0]], { pointsPerUnit: 300, unit: "km" }).label).toBe("0.0033 km");
    expect(() => measure("distance", [], { pointsPerUnit: 0, unit: "mm" })).toThrow("scale");
  });
});

describe("properties", () => {
  const square: AnnotSpec = { type: "Square", rect: [100, 300, 200, 350], color: RED, width: 2 };

  it("a new annotation has an author, once there is one, and dates", () => {
    const { engine, info } = add(square);
    expect(info).toMatchObject({ author: "", subject: "", opacity: 1, borderWidth: 2, replyTo: null, fill: null });
    engine.setAuthor("Zoë (Ω)");
    const start = Math.floor(Date.now() / 1000) * 1000;
    const second = add(square, engine).info;
    expect(second.author).toBe("Zoë (Ω)");
    expect(second.modified).toBe(second.created);
    expect(Date.parse(second.created!)).toBeGreaterThanOrEqual(start);
    expect(Date.parse(second.created!)).toBeLessThanOrEqual(Date.now());
    // Setting the name was not an edit.
    engine.undo();
    expect(engine.undo().canUndo).toBe(false);
  });

  it("are kept through a save", () => {
    const { engine, info } = add(square);
    const patch = { opacity: 0.4, borderWidth: 3.5, author: "Ada", subject: "Größe", fill: [0, 1, 0] as [number, number, number] };
    engine.updateAnnotation(0, info.id, patch);
    expect(engine.getAnnotations(0)[0]).toMatchObject(patch);
    const saved = engine.save().bytes!;
    validatePdf(saved);
    const again = reopen(saved);
    const [reread] = again.getAnnotations(0);
    expect(reread).toMatchObject(patch);
    again.updateAnnotation(0, reread.id, { fill: null, author: "", subject: "" });
    expect(again.getAnnotations(0)[0]).toMatchObject({ fill: null, author: "", subject: "", opacity: 0.4 });
  });

  it("opacity and fill show", () => {
    const { engine, info } = add({ ...square, color: [0, 0, 0] } as AnnotSpec);
    const middle = () => {
      const { pixels: p, width } = engine.renderPage(0, 1);
      return [...new Uint8Array(p!, (325 * width + 150) * 4, 3)];
    };
    engine.updateAnnotation(0, info.id, { fill: [1, 0, 0] });
    expect(middle()).toEqual([255, 0, 0]);
    engine.updateAnnotation(0, info.id, { opacity: 0.5 });
    near(middle(), [255, 128, 128], 2);
    engine.updateAnnotation(0, info.id, { opacity: 7 });
    expect(engine.getAnnotations(0)[0].opacity).toBe(1);
  });

  it("a text box's fill is its background, and its colour that of its text", () => {
    const { engine, info } = add({ type: "FreeText", rect: [100, 300, 300, 330], text: "x", color: [0, 0, 1], fontSize: 12 });
    expect(info.fill).toBeNull();
    engine.updateAnnotation(0, info.id, { fill: [1, 1, 0] });
    expect(engine.getAnnotations(0)[0]).toMatchObject({ color: [0, 0, 1], fill: [1, 1, 0] });
  });

  it("an edit changes the modification date only", async () => {
    const { engine, info } = add(square);
    // The PDF keeps whole seconds.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const latest = (): AnnotInfo => engine.getAnnotations(0)[0];
    engine.moveAnnotation(0, info.id, 5, 5);
    expect(latest().created).toBe(info.created);
    expect(Date.parse(latest().modified!)).toBeGreaterThan(Date.parse(info.modified!));
  });

  it("refuses what a kind cannot have, and changes nothing", () => {
    const { engine, info } = add(kinds.squiggly.spec);
    expect(info).toMatchObject({ borderWidth: null, fill: null });
    expect(() => engine.updateAnnotation(0, info.id, { author: "x", borderWidth: 2 })).toThrow("no border");
    expect(() => engine.updateAnnotation(0, info.id, { author: "x", fill: RED })).toThrow("cannot fill");
    expect(engine.getAnnotations(0)[0].author).toBe("");
  });

  it("a stamp made from a picture stays that picture when its opacity changes", () => {
    const small = mupdf.Document.openDocument(fixture("sample.pdf"), "application/pdf").loadPage(0);
    const image = small.toPixmap([0.1, 0, 0, 0.1, 0, 0], mupdf.ColorSpace.DeviceRGB, false).asPNG().slice();
    const { engine, info } = add({ type: "Stamp", rect: [100, 300, 161, 379], image });
    engine.updateAnnotation(0, info.id, { opacity: 0.5 });
    expect(written(engine)[0].get("AP", "N").readStream().asString()).toMatch(/Do/);
  });
});
