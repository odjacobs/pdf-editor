import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { srgbProfile } from "../src/engine/standards";
import type { Standard } from "../src/engine/types";
import { fixture, makePdf, mupdf, openFixture, t, validatePdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = InstanceType<typeof mupdf.PDFObject>;

function opened(bytes: Uint8Array) {
  const engine = createEngine(mupdf);
  engine.open(bytes);
  return engine;
}

/** A page of text in fonts that are in the file, drawn in gray: nothing against any standard but what it does not say of itself. */
function clean(extra?: (doc: Doc, page: Obj) => void, content = "") {
  return makePdf([""], (doc, page) => {
    // A font put in the file whole, for any script: its text is written by the numbers of its shapes.
    const shapes = new mupdf.Font("Helvetica");
    const fonts = doc.newDictionary();
    fonts.put("E", doc.addFont(shapes));
    page.get("Resources").put("Font", fonts);
    const codes = [..."Kept for the record."].map((c) => shapes.encodeCharacter(c.codePointAt(0)!).toString(16).padStart(4, "0")).join("");
    page.put("Contents", doc.addStream(`0 g BT /E 12 Tf 72 692 Td <${codes}> Tj ET\n${content}`, doc.newDictionary()));
    extra?.(doc, page);
  });
}

const rules = (problems: { rule: string }[]) => problems.map((p) => p.rule).sort();
const reopen = (bytes: Uint8Array) => mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
const head = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes.subarray(0, 8));
const whole = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);

describe("the sRGB profile", () => {
  it("is one that programs read, and means sRGB", () => {
    const profile = srgbProfile();
    const view = new DataView(profile.buffer);
    expect(view.getUint32(0)).toBe(profile.length);
    expect(new TextDecoder().decode(profile.subarray(36, 40))).toBe("acsp");
    const space = new mupdf.ColorSpace(profile, "sRGB");
    expect(space.isRGB()).toBe(true);
    expect(space.getNumberOfComponents()).toBe(3);
    // A page colored through the profile comes out the color it went in.
    const bytes = makePdf([""], (doc, page) => {
      const dict = doc.newDictionary();
      dict.put("N", 3);
      const icc = doc.newArray();
      icc.push(doc.newName("ICCBased"));
      icc.push(doc.addStream(profile, dict));
      const spaces = doc.newDictionary();
      spaces.put("C", icc);
      page.get("Resources").put("ColorSpace", spaces);
      page.put("Contents", doc.addStream("/C cs 0.8 0.4 0.2 sc 0 0 612 792 re f\n", doc.newDictionary()));
    });
    const pixmap = reopen(bytes).loadPage(0).toPixmap([0.1, 0, 0, 0.1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
    const [r, g, b] = pixmap.getPixels();
    expect(Math.abs(r - 204)).toBeLessThanOrEqual(2);
    expect(Math.abs(g - 102)).toBeLessThanOrEqual(2);
    expect(Math.abs(b - 51)).toBeLessThanOrEqual(2);
  });
});

describe("checking", () => {
  it("finds an ordinary document short of the archival standard only in what it says of itself", () => {
    const report = opened(clean()).checkStandard("PDF/A-2b");
    expect(report).toMatchObject({ standard: "PDF/A-2b", claimed: null, conforms: false });
    expect(rules(report.problems)).toEqual(["no-output-intent", "not-marked"]);
    expect(report.problems.every((p) => p.fixable && !p.loss)).toBe(true);
  });

  it("finds fonts that are not in the file, and says on which pages", () => {
    const report = opened(makePdf([t("F1", 12, 72, 100, "One"), t("F3", 12, 72, 100, "Two")])).checkStandard("PDF/A-2b");
    const fonts = report.problems.filter((p) => p.rule === "font-not-embedded");
    expect(fonts.length).toBeGreaterThan(0);
    expect(fonts.flatMap((p) => p.pages ?? [])).toContain(0);
    expect(fonts.map((p) => p.message).join(" ")).toMatch(/Helvetica/);
  });

  it("finds see-through parts where the standard is older than them", () => {
    const seeThrough = clean((doc, page) => {
      const state = doc.newDictionary();
      state.put("Type", doc.newName("ExtGState"));
      state.put("ca", 0.5);
      const states = doc.newDictionary();
      states.put("G0", doc.addObject(state));
      page.get("Resources").put("ExtGState", states);
    }, "/G0 gs 0.5 g 100 100 200 200 re f\n");
    const engine = opened(seeThrough);
    expect(rules(engine.checkStandard("PDF/A-1b").problems)).toContain("transparency");
    expect(engine.checkStandard("PDF/A-1b").problems.find((p) => p.rule === "transparency")).toMatchObject({ fixable: false });
    expect(rules(engine.checkStandard("PDF/X-1a").problems)).toContain("transparency");
    expect(rules(engine.checkStandard("PDF/A-2b").problems)).not.toContain("transparency");
    // What cannot be put right stops the conversion, and no file is made.
    const result = engine.convertToStandard({ standard: "PDF/A-1b", allowLoss: true });
    expect(result.bytes).toBeUndefined();
    expect(rules(result.remaining)).toEqual(["transparency"]);
  });

  it("finds colors the standard has no place for", () => {
    const cmyk = opened(clean(undefined, "0 1 1 0 k 100 100 50 50 re f\n"));
    expect(rules(cmyk.checkStandard("PDF/A-2b").problems)).toContain("device-cmyk");
    expect(rules(cmyk.checkStandard("PDF/X-1a").problems)).not.toContain("rgb-color");
    const rgb = opened(clean(undefined, "1 0 0 rg 100 100 50 50 re f\n"));
    expect(rules(rgb.checkStandard("PDF/A-2b").problems)).not.toContain("device-cmyk");
    expect(rules(rgb.checkStandard("PDF/X-1a").problems)).toContain("rgb-color");
    expect(rules(rgb.checkStandard("PDF/X-3").problems)).not.toContain("rgb-color");
    expect(rgb.convertToStandard({ standard: "PDF/X-1a" }).bytes).toBeUndefined();
  });

  it("finds comments, links, scripts and attachments", () => {
    const { engine } = openFixture("tier1.pdf");
    const a = rules(engine.checkStandard("PDF/A-1b").problems);
    expect(a).toContain("not-marked");
    const x = engine.checkStandard("PDF/X-3").problems;
    expect(rules(x)).toEqual(expect.arrayContaining(["annotations-on-page", "no-trim-box", "trapped-unknown"]));
    expect(x.find((p) => p.rule === "annotations-on-page")).toMatchObject({ fixable: true, loss: expect.stringContaining("links are removed") });
  });
});

describe("converting", () => {
  for (const standard of ["PDF/A-1b", "PDF/A-2b", "PDF/A-2u", "PDF/A-3b"] as Standard[]) {
    it(`makes a file that says it is ${standard}, and is found to be`, () => {
      const source = clean();
      const engine = opened(source);
      const result = engine.convertToStandard({ standard });
      expect(result.remaining).toEqual([]);
      expect(rules(result.fixed)).toEqual(["no-output-intent", "not-marked"]);
      const bytes = result.bytes!;
      expect(validatePdf(bytes).text[0]).toContain("Kept for the record.");
      expect(opened(bytes).checkStandard(standard)).toMatchObject({ claimed: standard, conforms: true, problems: [] });

      const doc = reopen(bytes);
      const root = doc.getTrailer().get("Root");
      const xmp = new TextDecoder().decode(root.get("Metadata").readStream().asUint8Array());
      expect(xmp).toContain(`<pdfaid:part>${standard[6]}</pdfaid:part><pdfaid:conformance>${standard[7].toUpperCase()}</pdfaid:conformance>`);
      // The packet is stored as it is, where a program that reads no PDF can find it.
      expect(root.get("Metadata").get("Filter").isNull()).toBe(true);
      expect(whole(bytes)).toContain("<pdfaid:part>");
      const intent = root.get("OutputIntents").get(0);
      expect(intent.get("S").asName()).toBe("GTS_PDFA1");
      expect(intent.get("DestOutputProfile").get("N").asNumber()).toBe(3);
      expect(Buffer.from(intent.get("DestOutputProfile").readStream().asUint8Array()).equals(Buffer.from(srgbProfile()))).toBe(true);
      expect(doc.getTrailer().get("ID").toString(true)).toMatch(/^\[<[0-9A-F]{32}><[0-9A-F]{32}>\]$/);
      // The oldest standard knows nothing of objects packed together.
      expect(head(bytes)).toBe(standard === "PDF/A-1b" ? "%PDF-1.4" : "%PDF-1.7");
      expect(whole(bytes).includes("/ObjStm")).toBe(standard !== "PDF/A-1b");
      // The open document is untouched.
      expect(engine.checkStandard(standard).conforms).toBe(false);
    });
  }

  it("carries the title, author and dates into the packet, saying the same as the file's own record", () => {
    const engine = opened(
      clean((doc) => {
        const info = doc.newDictionary();
        for (const [key, value] of Object.entries({ Title: "Stock & <shelves>", Author: "A. Keeper", Subject: "Counting", Keywords: "pallets, bays" })) info.put(key, doc.newString(value));
        doc.getTrailer().put("Info", doc.addObject(info));
      }),
    );
    const result = engine.convertToStandard({ standard: "PDF/A-2b", allowLoss: true });
    if (!result.bytes) throw new Error(JSON.stringify(result.remaining));
    const doc = reopen(result.bytes);
    const xmp = new TextDecoder().decode(doc.getTrailer().get("Root", "Metadata").readStream().asUint8Array());
    expect(xmp).toContain('<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Stock &amp; &lt;shelves&gt;</rdf:li></rdf:Alt></dc:title>');
    expect(xmp).toContain("<dc:creator><rdf:Seq><rdf:li>A. Keeper</rdf:li></rdf:Seq></dc:creator>");
    expect(xmp).toContain("<pdf:Keywords>pallets, bays</pdf:Keywords>");
    const info = doc.getTrailer().get("Info");
    const modified = info.get("ModDate").asString();
    expect(xmp).toContain(`<xmp:ModifyDate>${modified.slice(2, 6)}-${modified.slice(6, 8)}-${modified.slice(8, 10)}T`);
  });

  it("puts the standard fonts in the file", () => {
    const source = makePdf([t("F1", 12, 72, 100, "Plain words") + t("F2", 12, 72, 130, "Bold words") + t("F4", 12, 72, 160, "Typed words")]);
    const engine = opened(source);
    const before = engine.exportImage(0, { format: "png", dpi: 72 });
    const result = engine.convertToStandard({ standard: "PDF/A-2b" });
    if (!result.bytes) throw new Error(JSON.stringify(result.remaining));
    expect(rules(result.fixed)).toContain("font-not-embedded");
    const made = opened(result.bytes);
    expect(made.checkStandard("PDF/A-2b").conforms).toBe(true);
    expect(validatePdf(result.bytes).text[0]).toContain("Bold words");
    // The same shapes in the same places.
    expect(Buffer.from(made.exportImage(0, { format: "png", dpi: 72 })).equals(Buffer.from(before))).toBe(true);
  });

  it("asks before doing what loses something", () => {
    const withScript = clean((doc) => {
      const action = doc.newDictionary();
      action.put("Type", doc.newName("Action"));
      action.put("S", doc.newName("JavaScript"));
      action.put("JS", doc.newString("app.alert('hello')"));
      doc.getTrailer().get("Root").put("OpenAction", doc.addObject(action));
    });
    const engine = opened(withScript);
    const asked = engine.convertToStandard({ standard: "PDF/A-2b" });
    expect(asked.bytes).toBeUndefined();
    expect(asked.remaining).toMatchObject([{ rule: "scripts", fixable: true, loss: expect.stringContaining("Scripts") }]);
    const done = engine.convertToStandard({ standard: "PDF/A-2b", allowLoss: true });
    expect(rules(done.fixed)).toContain("scripts");
    expect(whole(done.bytes!)).not.toContain("app.alert");
    expect(opened(done.bytes!).checkStandard("PDF/A-2b").conforms).toBe(true);
  });

  it("makes a file for the printer: the condition named, the pages' cut marked, comments drawn in", () => {
    const source = clean((doc, page) => {
      const note = doc.newDictionary();
      note.put("Type", doc.newName("Annot"));
      note.put("Subtype", doc.newName("Square"));
      const rect = doc.newArray();
      for (const v of [300, 500, 400, 600]) rect.push(v);
      note.put("Rect", rect);
      note.put("F", 4);
      const annots = doc.newArray();
      annots.push(doc.addObject(note));
      page.put("Annots", annots);
    }, "0 0 0 1 k 72 600 100 20 re f\n");
    const engine = opened(source);
    expect(engine.convertToStandard({ standard: "PDF/X-1a" }).bytes).toBeUndefined();
    const result = engine.convertToStandard({ standard: "PDF/X-1a", intent: "GRACoL2006", bleed: 9, allowLoss: true });
    if (!result.bytes) throw new Error(JSON.stringify(result.remaining));
    expect(rules(result.fixed)).toEqual(["annotations-on-page", "no-output-intent", "no-title", "no-trim-box", "not-marked", "trapped-unknown"]);
    const doc = reopen(result.bytes);
    const info = doc.getTrailer().get("Info");
    expect(info.get("GTS_PDFXVersion").asString()).toBe("PDF/X-1a:2003");
    expect(info.get("Trapped").asName()).toBe("False");
    expect(info.get("Title").asString()).toBe("Untitled");
    const intent = doc.getTrailer().get("Root", "OutputIntents").get(0);
    expect(intent.get("S").asName()).toBe("GTS_PDFX");
    expect(intent.get("OutputConditionIdentifier").asString()).toBe("CGATS TR 006");
    expect(intent.get("RegistryName").asString()).toBe("http://www.color.org");
    const page = doc.findPage(0);
    const box = (name: string) => [0, 1, 2, 3].map((k) => page.get(name).get(k).asNumber());
    expect(box("TrimBox")).toEqual([9, 9, 603, 783]);
    expect(box("BleedBox")).toEqual([0, 0, 612, 792]);
    expect(page.get("Annots").isNull()).toBe(true);
    expect(head(result.bytes)).toBe("%PDF-1.4");
    expect(opened(result.bytes).checkStandard("PDF/X-1a")).toMatchObject({ claimed: "PDF/X-1a", conforms: true });
    validatePdf(result.bytes);
  });

  it("takes the protection off a locked file, only when allowed to", () => {
    const engine = createEngine(mupdf);
    engine.open(fixture("locked.pdf"), "test");
    expect(rules(engine.checkStandard("PDF/A-2b").problems)).toContain("encrypted");
    const asked = engine.convertToStandard({ standard: "PDF/A-2b" });
    expect(asked.bytes).toBeUndefined();
    expect(rules(asked.remaining)).toContain("encrypted");
    const result = engine.convertToStandard({ standard: "PDF/A-2b", allowLoss: true });
    if (!result.bytes) throw new Error(JSON.stringify(result.remaining));
    expect(rules(result.fixed)).toContain("encrypted");
    expect(reopen(result.bytes).getTrailer().get("Encrypt").isNull()).toBe(true);
    expect(reopen(result.bytes).needsPassword()).toBe(false);
  });

  // Each of these was found by veraPDF in files this app had called conforming.
  it("puts right what an outside validator found: the form's flag, unnamed layers, attachments that do not say what they are", () => {
    const { engine } = openFixture("form.pdf");
    expect(rules(engine.checkStandard("PDF/A-2b").problems)).toContain("need-appearances");
    const form = engine.convertToStandard({ standard: "PDF/A-2b" });
    if (!form.bytes) throw new Error(JSON.stringify(form.remaining));
    expect(mupdf.Document.openDocument(form.bytes, "application/pdf").asPDF()!.getTrailer().get("Root", "AcroForm", "NeedAppearances").isNull()).toBe(true);

    const layered = openFixture("tier1.pdf").engine;
    expect(rules(layered.checkStandard("PDF/A-2b").problems)).toContain("layers-unnamed");
    // The first PDF/A has no layers at all, so nothing is asked of their settings there.
    expect(rules(layered.checkStandard("PDF/A-1b").problems)).not.toContain("layers-unnamed");
    const kept = layered.convertToStandard({ standard: "PDF/A-3b", allowLoss: true });
    if (!kept.bytes) throw new Error(JSON.stringify(kept.remaining));
    expect(rules(kept.fixed)).toEqual(expect.arrayContaining(["layers-unnamed", "attachment-relationship"]));
    const made = mupdf.Document.openDocument(kept.bytes, "application/pdf").asPDF()!;
    const root = made.getTrailer().get("Root");
    expect(root.get("OCProperties", "D", "Name").asString()).toBe("Layers");
    // Every attached file says what it is to the document, and the document lists it.
    const listed = root.get("AF");
    expect(listed.length).toBeGreaterThan(0);
    for (let i = 0; i < listed.length; i++) {
      expect(listed.get(i).get("AFRelationship").asName()).toBe("Unspecified");
      expect(listed.get(i).get("EF", "F", "Subtype").isName()).toBe(true);
    }
    expect(opened(kept.bytes).checkStandard("PDF/A-3b").conforms).toBe(true);
    validatePdf(kept.bytes);
  });

  it("leaves out what the file says about itself in empty words, and font lists that may be wrong", () => {
    const source = mupdf.Document.openDocument(makePdf([t("F1", 12, 72, 700, "Stock count")]), "application/pdf").asPDF()!;
    const info = source.addObject(source.newDictionary());
    source.getTrailer().put("Info", info);
    for (const key of ["Title", "Author", "Subject", "Keywords"]) info.put(key, source.newString(key === "Title" ? "Count" : ""));
    const engine = opened(source.saveToBuffer("").asUint8Array().slice());
    const result = engine.convertToStandard({ standard: "PDF/A-2b" });
    if (!result.bytes) throw new Error(JSON.stringify(result.remaining));
    const made = mupdf.Document.openDocument(result.bytes, "application/pdf").asPDF()!;
    expect(made.getTrailer().get("Info", "Title").asString()).toBe("Count");
    for (const key of ["Author", "Subject", "Keywords"]) expect(made.getTrailer().get("Info", key).isNull()).toBe(true);
    // The font put in for Helvetica carries no list of its letters.
    let lists = 0;
    for (let n = 1; n < made.countObjects(); n++) {
      const object = made.newIndirect(n);
      if (object.isDictionary() && object.get("Type").isName() && object.get("Type").asName() === "FontDescriptor" && (!object.get("CharSet").isNull() || !object.get("CIDSet").isNull())) lists++;
    }
    expect(lists).toBe(0);
  });

  it("keeps the pictures of a scanned page", () => {
    const text = mupdf.Document.openDocument(makePdf([t("F1", 16, 72, 100, "Every pallet is counted twice.")]), "application/pdf");
    const scan = text.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceGray, false, true);
    const source = createEngine(mupdf).pdfFromImages([{ bytes: scan.asPNG() }], { page: "image" });
    for (const standard of ["PDF/A-1b", "PDF/A-2b"] as const) {
      const result = opened(source).convertToStandard({ standard });
      if (!result.bytes) throw new Error(JSON.stringify(result.remaining));
      const made = mupdf.Document.openDocument(result.bytes, "application/pdf").asPDF()!;
      const picture = made.findPage(0).get("Resources", "XObject").get("Im0");
      expect(picture.isStream()).toBe(true);
      expect(picture.readStream().getLength()).toBe(1224 * 1584);
      const dark = (bytes: Uint8Array) => mupdf.Document.openDocument(bytes, "application/pdf").loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false, true).getPixels().reduce((n, v) => n + (v < 128 ? 1 : 0), 0);
      expect(dark(result.bytes)).toBeGreaterThan(100);
      expect(dark(result.bytes)).toBe(dark(source));
      validatePdf(result.bytes);
    }
  });

  it("draws fields that do not say what they look like, in a font it then puts in the file", () => {
    const { engine } = openFixture("form.pdf");
    expect(engine.checkStandard("PDF/A-2b").problems.find((p) => p.rule === "annotation-no-appearance")).toMatchObject({ fixable: true, pages: [0] });
    const result = engine.convertToStandard({ standard: "PDF/A-2b" });
    if (!result.bytes) throw new Error(JSON.stringify(result.remaining));
    expect(rules(result.fixed)).toEqual(["annotation-no-appearance", "font-not-embedded", "need-appearances", "no-output-intent", "not-marked"]);
    const made = opened(result.bytes);
    expect(made.checkStandard("PDF/A-2b").conforms).toBe(true);
    // Still a form that can be filled in.
    expect(made.allFields().map((f) => f.name).sort()).toEqual(engine.allFields().map((f) => f.name).sort());
    validatePdf(result.bytes);
  });

  it("refuses a bleed that makes no sense", () => {
    expect(() => opened(clean()).convertToStandard({ standard: "PDF/X-3", bleed: 500 })).toThrow(/bleed/);
  });
});
