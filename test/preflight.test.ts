/// Preflight: each check against a document built to trip it and one that
/// trips none, each fix-up against a re-analysis, profiles as JSON, and the
/// report. All the documents are made here.
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { BUILT_IN, CHECKS, fixesFor, mergeResults, profileFromJson, profileToJson, reportText, singleCheck, totals } from "../src/engine/preflight-profiles";
import { lex } from "../src/engine/preflight-content";
import { ALL_PERMISSIONS } from "../src/engine/security";
import type { CheckId, PreflightFix, PreflightProfile, PreflightResult } from "../src/engine/types";
import { mupdf, validatePdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newDictionary"]>;

interface PageSpec {
  content?: string;
  size?: [number, number];
  rotate?: number;
  resources?: (doc: Doc, resources: Obj) => void;
  page?: (doc: Doc, page: Obj) => void;
}

const dict = (doc: Doc, entries: Record<string, unknown>): Obj => {
  const out = doc.newDictionary();
  for (const [key, value] of Object.entries(entries)) out.put(key, typeof value === "string" ? doc.newName(value) : (value as never));
  return out;
};
const array = (doc: Doc, values: unknown[]): Obj => {
  const out = doc.newArray();
  for (const value of values) out.push(typeof value === "string" ? doc.newName(value) : (value as never));
  return out;
};
const put = (resources: Obj, doc: Doc, kind: string, name: string, value: Obj) => {
  if (resources.get(kind).isNull()) resources.put(kind, doc.newDictionary());
  resources.get(kind).put(name, value);
};

function make(pages: PageSpec[], whole?: (doc: Doc) => void): Uint8Array {
  const doc = new mupdf.PDFDocument();
  for (const spec of pages) {
    const resources = doc.newDictionary();
    spec.resources?.(doc, resources);
    const [w, h] = spec.size ?? [200, 200];
    const page = doc.addPage([0, 0, w, h], (spec.rotate ?? 0) as 0 | 90, resources, spec.content ?? "0 g 20 20 50 50 re f");
    spec.page?.(doc, page);
    doc.insertPage(-1, page);
  }
  whole?.(doc);
  const bytes = doc.saveToBuffer("compress=yes").asUint8Array().slice();
  doc.destroy();
  return bytes;
}

/** A page with trim and bleed boxes, so that only what a test puts on it is found. */
const boxed = (spec: PageSpec): PageSpec => ({
  ...spec,
  page: (doc, page) => {
    page.put("TrimBox", array(doc, [10, 10, (spec.size?.[0] ?? 200) - 10, (spec.size?.[1] ?? 200) - 10]));
    page.put("BleedBox", array(doc, [0, 0, spec.size?.[0] ?? 200, spec.size?.[1] ?? 200]));
    spec.page?.(doc, page);
  },
});

const helvetica = (doc: Doc, resources: Obj) =>
  put(resources, doc, "Font", "F1", doc.addObject(dict(doc, { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica", Encoding: "WinAnsiEncoding" })));
const embedded = (doc: Doc, resources: Obj) => put(resources, doc, "Font", "F1", doc.addFont(new mupdf.Font("Helvetica")));

function picture(doc: Doc, resources: Obj, width: number, height: number, options: { space?: "gray" | "rgb"; jpeg?: number } = {}) {
  const space = options.space === "gray" ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB;
  const pixmap = new mupdf.Pixmap(space, [0, 0, width, height], false);
  const pixels = pixmap.getPixels();
  // Noise, the same every time, so that fewer pixels are always fewer bytes.
  for (let i = 0, seed = 1; i < pixels.length; i++) pixels[i] = (seed = (seed * 48271) % 2147483647) % 256;
  const image = options.jpeg === undefined ? new mupdf.Image(pixmap) : new mupdf.Image(pixmap.asJPEG(options.jpeg, false));
  put(resources, doc, "XObject", "Im1", doc.addImage(image));
}
const gs = (entries: Record<string, unknown>) => (doc: Doc, resources: Obj) => put(resources, doc, "ExtGState", "G1", doc.addObject(dict(doc, { Type: "ExtGState", ...entries })));
/** A spot color whose tint runs from paper to a CMYK mix. */
const spot = (doc: Doc, resources: Obj) => {
  const fn = dict(doc, { FunctionType: 2, N: 1 });
  fn.put("Domain", array(doc, [0, 1]));
  fn.put("C0", array(doc, [0, 0, 0, 0]));
  fn.put("C1", array(doc, [0, 0.8, 0.9, 0]));
  put(resources, doc, "ColorSpace", "CS1", array(doc, ["Separation", "Orange", "DeviceCMYK", doc.addObject(fn)]));
};

const openEngine = (bytes: Uint8Array) => {
  const engine = createEngine(mupdf);
  engine.open(bytes);
  return engine;
};
const only = (id: CheckId, limit?: number) => singleCheck(id, limit);
const run = (bytes: Uint8Array, profile: PreflightProfile) => openEngine(bytes).preflight(profile);
/** What was found, as "check[:object]" with its count. */
const found = (result: PreflightResult) => Object.fromEntries(result.groups.map((g) => [g.key, g.count]));
const everything: PreflightProfile = { name: "Everything", checks: Object.fromEntries(CHECKS.map((c) => [c.id, { severity: "warning", ...(c.limit ? { limit: c.limit.initial } : {}) }])) };

function pixels(bytes: Uint8Array, page = 0): Uint8ClampedArray {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  const loaded = doc.loadPage(page);
  const out = loaded.toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true).getPixels().slice();
  loaded.destroy();
  doc.destroy();
  return out;
}
/** How different two pictures of a page are: the share of values that differ by more than a little. */
const difference = (a: Uint8ClampedArray, b: Uint8ClampedArray) => a.reduce((n, v, i) => n + (Math.abs(v - b[i]) > 8 ? 1 : 0), 0) / a.length;

/** Fix, save, check the file is sound, and analyze it from scratch. */
function fixed(bytes: Uint8Array, profile: PreflightProfile, fix: PreflightFix) {
  const engine = openEngine(bytes);
  const out = engine.preflightFix(fix);
  const saved = engine.save().bytes!;
  validatePdf(saved);
  return { engine, out, saved, result: run(saved, profile) };
}

describe("reading content", () => {
  it("lexes operands of every kind and inline pictures", () => {
    const ops = lex("q 1 0 0 1 2.5 -3 cm /N#201 gs (a\\)b(c)) Tj [<4142> -5 (x)] TJ BI /W 2 /H 1 /CS /G /BPC 8 ID \x01\x02 EI Q");
    expect(ops.map((o) => o.op)).toEqual(["q", "cm", "gs", "Tj", "TJ", "BI", "Q"]);
    expect(ops[1].args).toEqual([1, 0, 0, 1, 2.5, -3]);
    expect(ops[2].args).toEqual([{ name: "N 1" }]);
    expect(ops[3].args).toEqual([{ string: "a)b(c)" }]);
    expect(ops[4].args).toEqual([{ array: [{ string: "AB" }, -5, { string: "x" }] }]);
  });
});

describe("checks", () => {
  it("finds nothing against a clean page", () => {
    const bytes = make([boxed({ content: "0 0 0 1 k 20 20 50 50 re f" })]);
    const profile = { ...everything, checks: { ...everything.checks, "color-cmyk": undefined, "pdf-version": undefined, "bleed-small": { severity: "error" as const, limit: 8.5 } } };
    const result = run(bytes, profile);
    expect(result.groups).toEqual([]);
    expect(result.analyzed).toBe(1);
  });

  it("finds fonts that are not embedded, with where the text is", () => {
    const result = run(make([boxed({ resources: helvetica, content: "BT /F1 12 Tf 20 100 Td (Hello) Tj ET" })]), only("font-not-embedded"));
    expect(found(result)).toEqual({ "font-not-embedded": 1 });
    const [x0, y0, x1, y1] = result.groups[0].places[0].box!;
    // Page space: from the top, y down.
    expect([x0, y0, y1]).toEqual([20, 90.4, 102.4]);
    expect(x1).toBeGreaterThan(40);
    expect(result.inventory.fonts).toMatchObject([{ name: "Helvetica", type: "Type 1", embedded: false, pages: [0] }]);
  });

  it("finds whole fonts, Type 3 fonts and small text", () => {
    const whole = make([{ resources: embedded, content: "BT /F1 4 Tf 20 100 Td <0024> Tj ET" }]);
    expect(found(run(whole, only("font-not-subset")))).toEqual({ "font-not-subset": 1 });
    expect(found(run(whole, only("text-small", 6)))).toEqual({ "text-small": 1 });
    expect(found(run(whole, only("text-small", 3)))).toEqual({});
    const type3 = make([
      {
        content: "BT /T 12 Tf 20 100 Td (a) Tj ET",
        resources: (doc, resources) => {
          const procs = dict(doc, { a: doc.addStream("500 0 d0", {}) });
          const font = dict(doc, { Type: "Font", Subtype: "Type3", CharProcs: procs, FirstChar: 97, LastChar: 97 });
          font.put("FontBBox", array(doc, [0, 0, 500, 700]));
          font.put("FontMatrix", array(doc, [0.001, 0, 0, 0.001, 0, 0]));
          font.put("Widths", array(doc, [500]));
          font.put("Encoding", dict(doc, { Differences: array(doc, [97, "a"]) }));
          put(resources, doc, "Font", "T", doc.addObject(font));
        },
      },
    ]);
    expect(found(run(type3, only("font-type3")))).toEqual({ "font-type3": 1 });
  });

  it("measures pictures where they are shown", () => {
    const low = make([{ resources: (d, r) => picture(d, r, 100, 100), content: "q 144 0 0 144 20 20 cm /Im1 Do Q" }]);
    expect(found(run(low, only("image-low-res", 150)))).toEqual({ "image-low-res": 1 });
    expect(found(run(low, only("image-high-res", 150)))).toEqual({});
    expect(run(low, only("image-low-res", 150)).inventory.pictures).toMatchObject([{ width: 100, height: 100, ppi: 50, color: "ICC RGB" }]);
    const high = make([{ resources: (d, r) => picture(d, r, 600, 600), content: "q 72 0 0 72 20 20 cm /Im1 Do Q" }]);
    expect(found(run(high, only("image-high-res", 450)))).toEqual({ "image-high-res": 1 });
  });

  it("checks black-and-white pictures against their own limit", () => {
    const bytes = make([
      {
        content: "q 72 0 0 72 20 20 cm /Im1 Do Q",
        resources: (doc, resources) => {
          const image = dict(doc, { Type: "XObject", Subtype: "Image", Width: 100, Height: 100, BitsPerComponent: 1, ColorSpace: "DeviceGray" });
          put(resources, doc, "XObject", "Im1", doc.addStream(new Uint8Array(1300), image));
        },
      },
    ]);
    expect(found(run(bytes, only("image-low-res-bw", 300)))).toEqual({ "image-low-res-bw": 1 });
    expect(found(run(bytes, only("image-low-res", 300)))).toEqual({});
  });

  it("tells a JPEG saved at low quality from one saved at high", () => {
    const at = (quality: number) => make([{ resources: (d, r) => picture(d, r, 64, 64, { jpeg: quality }), content: "q 72 0 0 72 20 20 cm /Im1 Do Q" }]);
    const low = run(at(15), only("image-low-quality", 50));
    expect(found(low)).toEqual({ "image-low-quality": 1 });
    expect(low.groups[0].places[0].detail).toMatch(/quality 1[3-7]/);
    expect(found(run(at(90), only("image-low-quality", 50)))).toEqual({});
  });

  it("tells colors apart by what is painted, and names spot inks", () => {
    const bytes = make([
      {
        resources: (doc, resources) => {
          embedded(doc, resources);
          picture(doc, resources, 8, 8, { space: "gray" });
          spot(doc, resources);
          put(resources, doc, "ColorSpace", "Lab", array(doc, ["Lab", dict(doc, { WhitePoint: array(doc, [0.95, 1, 1.09]) })]));
          put(resources, doc, "ColorSpace", "Cal", array(doc, ["CalRGB", dict(doc, { WhitePoint: array(doc, [0.95, 1, 1.09]) })]));
        },
        content:
          "1 0 0 rg 10 10 20 20 re f 0 0 0 1 k BT /F1 12 Tf 20 100 Td <0024> Tj ET q 50 0 0 50 100 100 cm /Im1 Do Q " +
          "/CS1 cs 1 scn 40 10 20 20 re f /Lab cs 50 20 20 sc 70 10 20 20 re f /Cal cs 1 0 0 sc 100 10 20 20 re f",
      },
    ]);
    const result = run(bytes, everything);
    const keys = Object.keys(found(result)).filter((k) => k.startsWith("color-"));
    expect(keys.sort()).toEqual(["color-cmyk:text", "color-gray:picture", "color-icc:drawing", "color-icc:picture", "color-lab:drawing", "color-rgb:drawing", "color-spot:drawing:Orange"]);
    expect(result.inventory.spots).toEqual(["Orange"]);
    expect(result.groups.find((g) => g.check === "color-spot")!.title).toBe("Spot color Orange: drawings");
  });

  it("looks inside forms and the looks of comments", () => {
    const bytes = make(
      [
        {
          resources: (doc, resources) => {
            const form = dict(doc, { Type: "XObject", Subtype: "Form" });
            form.put("BBox", array(doc, [0, 0, 10, 10]));
            put(resources, doc, "XObject", "Fm", doc.addStream("1 0 0 rg 0 0 10 10 re f", form));
          },
          content: "q 2 0 0 2 50 50 cm /Fm Do Q",
          page: (doc, page) => {
            const ap = dict(doc, { Type: "XObject", Subtype: "Form" });
            ap.put("BBox", array(doc, [0, 0, 20, 20]));
            const annot = dict(doc, { Type: "Annot", Subtype: "Square", F: 4 });
            annot.put("Rect", array(doc, [100, 100, 140, 140]));
            annot.put("AP", dict(doc, { N: doc.addStream("0.1 w 0 0 20 20 re S", ap) }));
            page.put("Annots", array(doc, [doc.addObject(annot)]));
          },
        },
      ],
    );
    const result = run(bytes, everything);
    expect(result.groups.find((g) => g.key === "color-rgb:drawing")!.places[0].box).toEqual([50, 130, 70, 150]);
    // The look is twice its box's size on the page, so its 0.1 pt line prints at 0.2 pt.
    expect(result.groups.find((g) => g.check === "hairline")!.places[0]).toMatchObject({ detail: "Line 0.2 pt wide (in a comment or field)" });
    expect(found(result)).toMatchObject({ annotations: 1, "annotations-printing": 1 });
  });

  it("says where things are on turned and cropped pages, as MuPDF draws them", () => {
    for (const rotate of [0, 90, 180, 270]) {
      const bytes = make([{ rotate, content: "1 0 0 rg 30 40 50 20 re f", page: (doc, page) => page.put("CropBox", array(doc, [10, 20, 190, 180])) }]);
      const [x0, y0, x1, y1] = run(bytes, only("color-rgb")).groups[0].places[0].box!;
      const doc = mupdf.Document.openDocument(bytes, "application/pdf");
      const pixmap = doc.loadPage(0).toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
      const [data, stride] = [pixmap.getPixels(), pixmap.getStride()];
      const red = (x: number, y: number) => data[y * stride + x * 3] > 200 && data[y * stride + x * 3 + 1] < 80;
      // Just inside each corner is red, just outside the box is not.
      expect([red(x0 + 2, y0 + 2), red(x1 - 3, y1 - 3), red(x0 - 3, y0 - 3), red(x1 + 2, y1 + 2)]).toEqual([true, true, false, false]);
      doc.destroy();
    }
  });

  it("finds hairlines as they print, scaled", () => {
    const at = (content: string) => found(run(make([{ content }]), only("hairline", 0.25)));
    expect(at("0.1 w 10 10 m 100 100 l S")).toEqual({ hairline: 1 });
    expect(at("0 w 10 10 m 100 100 l S")).toEqual({ hairline: 1 });
    expect(at("q 0.1 0 0 0.1 0 0 cm 1 w 10 10 m 1000 1000 l S Q")).toEqual({ hairline: 1 });
    expect(at("q 10 0 0 10 0 0 cm 0.1 w 1 1 m 10 10 l S Q")).toEqual({});
  });

  it("finds transparency, overprint and white set to overprint", () => {
    expect(found(run(make([{ resources: gs({ ca: 0.5 }), content: "/G1 gs 20 20 50 50 re f" }]), only("transparency")))).toEqual({ "transparency:drawing": 1 });
    expect(found(run(make([{ resources: gs({ BM: "Multiply" }), content: "/G1 gs 20 20 50 50 re f" }]), only("transparency")))).toEqual({ "transparency:drawing": 1 });
    const over = make([{ resources: gs({ OP: true, op: true }), content: "/G1 gs 0 0 0 0 k 20 20 50 50 re f 0 0 0 1 k 80 80 10 10 re f" }]);
    expect(found(run(over, only("overprint")))).toEqual({ "overprint:drawing": 2 });
    expect(found(run(over, only("white-overprint")))).toEqual({ "white-overprint:drawing": 1 });
  });

  it("finds page trouble: sizes, turns, boxes, bleed and empty pages", () => {
    const bytes = make([{}, {}, { size: [300, 200] }, { rotate: 90 }, { content: "" }]);
    expect(run(bytes, only("page-size")).groups[0].pages).toEqual([2]);
    expect(run(bytes, only("page-rotation")).groups[0].pages).toEqual([3]);
    expect(run(bytes, only("empty-page")).groups[0].pages).toEqual([4]);
    expect(run(bytes, only("boxes-missing")).groups[0].pages).toEqual([0, 1, 2, 3, 4]);
    expect(found(run(make([boxed({})]), only("bleed-small", 8.5)))).toEqual({});
    expect(found(run(make([boxed({})]), only("bleed-small", 18)))).toEqual({ "bleed-small": 1 });
  });

  it("finds what the document carries", () => {
    const bytes = make(
      [
        {
          page: (doc, page) => {
            const link = dict(doc, { Type: "Annot", Subtype: "Link" });
            link.put("Rect", array(doc, [0, 0, 10, 10]));
            const action = dict(doc, { S: "JavaScript" });
            action.put("JS", doc.newString("app.alert(1)"));
            link.put("A", action);
            const media = dict(doc, { Type: "Annot", Subtype: "Screen" });
            media.put("Rect", array(doc, [20, 20, 40, 40]));
            page.put("Annots", array(doc, [doc.addObject(link), doc.addObject(media)]));
          },
        },
      ],
      (doc) => {
        const root = doc.getTrailer().get("Root");
        const file = doc.addStream("hello", {});
        const spec = dict(doc, { Type: "Filespec", EF: dict(doc, { F: file }) });
        spec.put("F", doc.newString("a.txt"));
        const names = dict(doc, { Names: array(doc, [doc.newString("a.txt"), doc.addObject(spec)]) });
        root.put("Names", dict(doc, { EmbeddedFiles: names }));
        const layer = doc.addObject(dict(doc, { Type: "OCG" }));
        layer.put("Name", doc.newString("Notes"));
        root.put("OCProperties", dict(doc, { OCGs: array(doc, [layer]), D: dict(doc, { OFF: array(doc, [layer]) }) }));
      },
    );
    const result = run(bytes, everything);
    expect(found(result)).toMatchObject({ scripts: 1, media: 1, attachments: 1, layers: 1, "pdf-version": 1 });
    expect(result.groups.find((g) => g.check === "layers")!.places).toEqual([{ page: -1, detail: 'Layer "Notes"' }]);
    const engine = openEngine(make([{}]));
    engine.setSecurity({ openPassword: "a", permissionsPassword: "b", permissions: ALL_PERMISSIONS, method: "aes-256" });
    const protectedBytes = engine.save().bytes!;
    const opened = createEngine(mupdf);
    opened.open(protectedBytes, "b");
    expect(found(opened.preflight(only("encryption")))).toEqual({ encryption: 1 });
  });

  it("finds content that cannot be read", () => {
    expect(found(run(make([{ content: "20 20 wibble /Nothing Do" }]), only("damaged")))).toEqual({ damaged: 2 });
    const broken = make([{ content: "0 g 20 20 50 50 re f ".repeat(20) }], (doc) => {
      const stream = doc.findPage(0).get("Contents");
      stream.writeRawStream(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]));
      stream.put("Filter", doc.newName("FlateDecode"));
    });
    // MuPDF says nothing about packed data it cannot unpack; the check has to notice.
    expect(found(run(broken, only("damaged")))).toEqual({ damaged: 1 });
  });

  it("holds a document to PDF/X or PDF/A through the standards check", () => {
    const result = run(make([{ resources: helvetica, content: "BT /F1 12 Tf 20 100 Td (Hello) Tj ET" }]), BUILT_IN.find((p) => p.name === "PDF/A-2b")!);
    const rules = result.groups.map((g) => g.rule);
    expect(rules).toContain("font-not-embedded");
    expect(rules).toContain("not-marked");
    expect(result.groups.every((g) => g.severity === "error")).toBe(true);
  });

  it("lists pictures, color spaces and page boxes", () => {
    const result = run(make([boxed({}), boxed({})]), everything);
    expect(result.inventory.colorSpaces).toEqual(["DeviceGray"]);
    expect(result.inventory.boxes).toEqual([{ media: [0, 0, 200, 200], crop: null, trim: [10, 10, 190, 190], bleed: [0, 0, 200, 200], rotate: 0, pages: [0, 1] }]);
  });

  it("gives the same answer in stretches as at once", () => {
    const bytes = make(Array.from({ length: 7 }, (_, i) => ({ resources: helvetica, size: [200, i === 3 ? 300 : 200] as [number, number], content: "1 0 0 rg BT /F1 4 Tf 20 100 Td (Hi) Tj ET 0.1 w 0 0 m 9 9 l S" })));
    const engine = openEngine(bytes);
    const whole = engine.preflight(everything);
    let parts = engine.preflight(everything, { first: 0, count: 3 });
    for (let first = 3; first < 7; first += 3) parts = mergeResults(parts, engine.preflight(everything, { first, count: 3 }));
    expect(parts).toEqual(whole);
  });

  it("is refused where the document may not be copied from", () => {
    const engine = openEngine(make([{}]));
    engine.setSecurity({ permissionsPassword: "b", permissions: { ...ALL_PERMISSIONS, copy: false }, method: "aes-256" });
    const opened = createEngine(mupdf);
    opened.open(engine.save().bytes!);
    expect(() => opened.preflight(everything)).toThrow(/cannot copy its content/);
  });
});

describe("fix-ups", () => {
  it("puts standard fonts in the file and leaves the page looking the same", () => {
    const bytes = make([{ resources: helvetica, content: "BT /F1 24 Tf 20 100 Td (Hello) Tj ET" }]);
    const { out, saved, result } = fixed(bytes, only("font-not-embedded"), { kind: "embed-fonts" });
    expect(out.changed).toBe(1);
    expect(result.groups).toEqual([]);
    expect(difference(pixels(bytes), pixels(saved))).toBeLessThan(0.02);
  });

  it("thickens hairlines, in one step that can be undone", () => {
    const bytes = make([
      {
        resources: (doc, resources) => {
          const form = dict(doc, { Type: "XObject", Subtype: "Form" });
          form.put("BBox", array(doc, [0, 0, 100, 100]));
          put(resources, doc, "XObject", "Fm", doc.addStream("0 w 0 0 m 90 0 l S", form));
        },
        content: "0.05 w 10 10 m 100 100 l S q 0.5 0 0 0.5 20 120 cm /Fm Do Q q 0.1 0 0 0.1 0 0 cm 1 w 100 100 50 50 re S Q 2 w 150 10 m 150 100 l S",
      },
    ]);
    expect(found(run(bytes, only("hairline", 0.25)))).toEqual({ hairline: 3 });
    const { engine, out, saved, result } = fixed(bytes, only("hairline", 0.25), { kind: "thicken-lines", width: 0.25 });
    expect(out.changed).toBe(3);
    expect(result.groups).toEqual([]);
    expect(out.info.history.ids).toHaveLength(1);
    expect(difference(pixels(bytes), pixels(saved))).toBeLessThan(0.02);
    engine.undo();
    expect(found(engine.preflight(only("hairline", 0.25)))).toEqual({ hairline: 3 });
  });

  const colorful = () =>
    make([
      {
        resources: (doc, resources) => {
          embedded(doc, resources);
          picture(doc, resources, 16, 16);
          spot(doc, resources);
          const form = dict(doc, { Type: "XObject", Subtype: "Form" });
          form.put("BBox", array(doc, [0, 0, 100, 100]));
          form.put("Group", dict(doc, { S: "Transparency", CS: "DeviceRGB" }));
          put(resources, doc, "XObject", "Fm", doc.addStream("0 0.5 1 RG 2 w 0 0 m 50 50 l S", form));
          put(resources, doc, "ColorSpace", "Ix", array(doc, ["Indexed", "DeviceRGB", 1, doc.newByteString([255, 0, 0, 0, 255, 0])]));
        },
        content:
          "1 0 0 rg 10 10 20 20 re f 0 1 0 0 k BT /F1 12 Tf 20 100 Td <0024> Tj ET q 50 0 0 50 100 100 cm /Im1 Do Q " +
          "/CS1 cs 1 scn 40 10 20 20 re f /Ix cs 1 sc 70 10 20 20 re f q 1 0 0 1 100 20 cm /Fm Do Q /DeviceRGB cs 0.2 0.3 0.4 sc 130 10 20 20 re f",
      },
    ]);
  const colorChecks: PreflightProfile = { name: "c", checks: { "color-rgb": { severity: "error" }, "color-cmyk": { severity: "info" }, "color-spot": { severity: "warning" } } };

  it("converts RGB to CMYK in content and pictures", () => {
    const { out, result } = fixed(colorful(), colorChecks, { kind: "convert-color", to: "cmyk", from: "rgb" });
    expect(out.changed).toBeGreaterThan(5);
    expect(Object.keys(found(result)).filter((k) => k.startsWith("color-rgb"))).toEqual([]);
    expect(result.inventory.spots).toEqual(["Orange"]);
  });

  it("converts everything to gray, spot inks included", () => {
    const { saved, result, out } = fixed(colorful(), colorChecks, { kind: "convert-color", to: "gray", from: "all" });
    expect(result.groups).toEqual([]);
    expect(out.notes).toEqual([]);
    const after = pixels(saved);
    let tinted = 0;
    for (let i = 0; i < after.length; i += 3) if (Math.max(after[i], after[i + 1], after[i + 2]) - Math.min(after[i], after[i + 1], after[i + 2]) > 8) tinted++;
    expect(tinted).toBe(0);
  });

  it("keeps a picture's data through conversion and saving", () => {
    for (const to of ["gray", "cmyk"] as const) {
      const bytes = make([{ resources: (d, r) => picture(d, r, 64, 64), content: "q 100 0 0 100 50 50 cm /Im1 Do Q" }]);
      const { saved, result } = fixed(bytes, colorChecks, { kind: "convert-color", to, from: "rgb" });
      expect(result.inventory.pictures[0].bytes).toBeGreaterThan(500);
      expect(pixels(saved).some((v) => v < 100)).toBe(true);
    }
  });

  it("thickens a comment's hairline by the size it is shown at", () => {
    const bytes = make([
      {
        content: "",
        page: (doc, page) => {
          const ap = dict(doc, { Type: "XObject", Subtype: "Form" });
          ap.put("BBox", array(doc, [0, 0, 20, 20]));
          const annot = dict(doc, { Type: "Annot", Subtype: "Square", F: 4 });
          annot.put("Rect", array(doc, [100, 100, 140, 140]));
          annot.put("AP", dict(doc, { N: doc.addStream("0.05 w 2 2 16 16 re S", ap) }));
          page.put("Annots", array(doc, [doc.addObject(annot)]));
        },
      },
    ]);
    const { out, result } = fixed(bytes, only("hairline", 0.25), { kind: "thicken-lines", width: 0.25 });
    expect(out.changed).toBe(1);
    expect(result.groups).toEqual([]);
  });

  it("says what it could not convert", () => {
    const bytes = make([
      {
        content: "/Sh sh",
        resources: (doc, resources) => {
          const fn = dict(doc, { FunctionType: 2, N: 1 });
          fn.put("Domain", array(doc, [0, 1]));
          const shading = dict(doc, { ShadingType: 2, ColorSpace: "DeviceRGB", Function: fn });
          shading.put("Coords", array(doc, [0, 0, 200, 0]));
          put(resources, doc, "Shading", "Sh", doc.addObject(shading));
        },
      },
    ]);
    const engine = openEngine(bytes);
    const out = engine.preflightFix({ kind: "convert-color", to: "gray", from: "rgb" });
    expect(out.changed).toBe(0);
    expect(out.notes[0]).toContain("smooth shading");
    expect(out.info.canUndo).toBe(false);
  });

  it("flattens comments and fields into the page, which looks the same", () => {
    const engine = openEngine(make([boxed({})]));
    engine.addAnnotation(0, { type: "Square", rect: [100, 100, 150, 150], color: [1, 0, 0], width: 2 });
    const bytes = engine.save().bytes!;
    const { out, saved, result } = fixed(bytes, only("annotations"), { kind: "flatten-annotations" });
    expect(out.changed).toBe(1);
    expect(result.groups).toEqual([]);
    expect(difference(pixels(bytes), pixels(saved))).toBeLessThan(0.01);
  });

  it("flattens layers, removes scripts and attachments", () => {
    const bytes = make(
      [
        {
          content: "20 20 40 40 re f /OC /L BDC 100 100 40 40 re f EMC",
          resources: (doc, resources) => {
            const layer = doc.addObject(dict(doc, { Type: "OCG" }));
            layer.put("Name", doc.newString("Hidden"));
            put(resources, doc, "Properties", "L", layer);
            doc.getTrailer().get("Root").put("OCProperties", dict(doc, { OCGs: array(doc, [layer]), D: dict(doc, { OFF: array(doc, [layer]) }) }));
          },
        },
      ],
      (doc) => {
        const root = doc.getTrailer().get("Root");
        const action = dict(doc, { S: "JavaScript" });
        action.put("JS", doc.newString("app.alert(1)"));
        root.put("OpenAction", doc.addObject(action));
        const spec = dict(doc, { Type: "Filespec", EF: dict(doc, { F: doc.addStream("hello", {}) }) });
        spec.put("F", doc.newString("a.txt"));
        root.put("Names", dict(doc, { EmbeddedFiles: dict(doc, { Names: array(doc, [doc.newString("a.txt"), doc.addObject(spec)]) }) }));
      },
    );
    for (const [check, fix] of [
      ["layers", { kind: "flatten-layers" }],
      ["scripts", { kind: "remove-scripts" }],
      ["attachments", { kind: "remove-attachments" }],
    ] as const) {
      expect(run(bytes, only(check)).groups.length).toBe(1);
      const { out, saved, result } = fixed(bytes, only(check), fix);
      expect(out.changed).toBeGreaterThan(0);
      expect(result.groups).toEqual([]);
      // The hidden layer was not shown before, and the page is as it was.
      expect(difference(pixels(bytes), pixels(saved))).toBe(0);
    }
  });

  it("sets trim and bleed boxes", () => {
    const profile: PreflightProfile = { name: "b", checks: { "boxes-missing": { severity: "error" }, "bleed-small": { severity: "error", limit: 9 } } };
    const bytes = make([{ size: [230, 230] }]);
    const { saved, result, out } = fixed(bytes, profile, { kind: "set-boxes", bleed: 9 });
    expect(result.groups).toEqual([]);
    expect(out.notes).toEqual([]);
    expect(result.inventory.boxes[0]).toMatchObject({ trim: [9, 9, 221, 221], bleed: [0, 0, 230, 230] });
    expect(difference(pixels(bytes), pixels(saved))).toBe(0);
    // A page already trimmed to its edge has nowhere for bleed to go, and is told of.
    const tight = fixed(make([{ page: (d, p) => p.put("TrimBox", array(d, [0, 0, 200, 200])) }]), profile, { kind: "set-boxes", bleed: 9 });
    expect(tight.out.notes[0]).toContain("not have sufficient space");
  });

  it("downsamples pictures that have more than is needed", () => {
    const bytes = make([{ resources: (d, r) => picture(d, r, 600, 600, { space: "gray" }), content: "q 72 0 0 72 20 20 cm /Im1 Do Q" }]);
    const { out, result, saved } = fixed(bytes, only("image-high-res", 300), { kind: "downsample", above: 300, to: 150 });
    expect(out.changed).toBe(1);
    expect(result.groups).toEqual([]);
    expect(result.inventory.pictures[0].ppi).toBe(150);
    expect(saved.length).toBeLessThan(bytes.length);
  });

  it("offers the fix-ups that answer what was found", () => {
    const profile = BUILT_IN[0];
    const result = run(make([{ resources: helvetica, content: "1 0 0 rg 0.1 w 0 0 m 9 9 l S BT /F1 12 Tf (Hi) Tj ET" }]), profile);
    expect(fixesFor(result, profile).map((f) => f.fix.kind)).toEqual(["embed-fonts", "thicken-lines", "convert-color", "convert-color", "convert-color", "set-boxes"]);
    expect(fixesFor(run(make([boxed({})]), profile), profile)).toEqual([]);
  });
});

describe("profiles and reports", () => {
  it("round-trips every built-in profile as JSON", () => {
    for (const profile of BUILT_IN) expect(profileFromJson(profileToJson(profile))).toEqual(profile);
  });

  it("refuses what is not a profile, and drops what it does not know", () => {
    expect(() => profileFromJson("nope")).toThrow(/not a JSON file/);
    expect(() => profileFromJson("{}")).toThrow(/no name/);
    expect(() => profileFromJson('{"name":"x","checks":{"hairline":{"severity":"bad"}}}')).toThrow(/severity/);
    expect(() => profileFromJson('{"name":"x","checks":{"hairline":{"severity":"info","limit":-1}}}')).toThrow(/number/);
    expect(profileFromJson('{"name":"x","extra":1,"checks":{"nonsense":{},"hairline":{"severity":"info"}}}')).toEqual({ name: "x", checks: { hairline: { severity: "info", limit: 0.25 } } });
  });

  it("writes a report as text and as a sound PDF that passes its own checks", () => {
    const bytes = make([{ resources: helvetica, content: "1 0 0 rg BT /F1 4 Tf 20 100 Td (Hello) Tj ET" }]);
    const engine = openEngine(bytes);
    const result = engine.preflight(BUILT_IN[0]);
    const text = reportText(result, "sample.pdf");
    expect(text).toContain("Document: sample.pdf");
    expect(text).toContain("Error: RGB color: text (1)");
    expect(text).toContain("Helvetica: Type 1, not embedded");
    const pdf = engine.preflightReport(result, "sample.pdf");
    const checked = validatePdf(pdf);
    expect(checked.text.join("\n")).toContain("Preflight report");
    expect(checked.text.join("\n")).toContain("RGB color");
    expect(totals(run(pdf, only("font-not-embedded"))).warning).toBe(0);
  });
});

const LONG = "C:/Users/owen/dev/pdf-editor/bench/corpus/text-5000.pdf";
describe.skipIf(!process.env.PREFLIGHT_BENCH || !fs.existsSync(LONG))("a long document", () => {
  it("is analyzed in stretches", { timeout: 600_000 }, () => {
    const engine = openEngine(new Uint8Array(fs.readFileSync(LONG)));
    for (const profile of [BUILT_IN[0], everything]) {
      const started = performance.now();
      let result = engine.preflight(profile, { first: 0, count: 100 });
      const firstStretch = performance.now() - started;
      let longest = firstStretch;
      for (let first = 100; first < result.pageCount; first += 100) {
        const at = performance.now();
        result = mergeResults(result, engine.preflight(profile, { first, count: 100 }));
        longest = Math.max(longest, performance.now() - at);
      }
      console.log(`${profile.name}: ${result.analyzed} pages in ${Math.round(performance.now() - started)} ms; first stretch ${Math.round(firstStretch)} ms, longest ${Math.round(longest)} ms; ${result.groups.length} groups`);
    }
  });
});
