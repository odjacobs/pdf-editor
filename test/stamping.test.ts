/// Headers and footers, watermarks, backgrounds and Bates numbers: what they
/// look like, what they write to the file, and that they come off again
/// leaving the page as it was.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import type { Background, HeaderFooter, Watermark } from "../src/engine/organize-types";
import {
  batesNumber,
  expandSlot,
  pagesOf,
  setBackground,
  setHeaderFooter,
  setWatermark,
  stamped,
  useMupdf,
} from "../src/engine/stamping";
import { matchesGolden, mupdf, qpdfAvailable, validatePdf } from "./helpers";

useMupdf(mupdf);

type Doc = InstanceType<typeof mupdf.PDFDocument>;

const header = (over: Partial<HeaderFooter> = {}): HeaderFooter => ({
  slots: { headerCenter: "Page <<n>> of <<N>>" },
  font: "sans",
  size: 12,
  color: [0, 0, 0],
  margins: { left: 36, top: 24, right: 36, bottom: 24 },
  range: { from: 0, to: 0, subset: "all" },
  startNumber: 1,
  dateText: "22 December 2026",
  fileName: "report.pdf",
  ...over,
});
const mark = (over: Partial<Watermark> = {}): Watermark => ({
  content: { text: "DRAFT", font: "sans", size: 48, color: [1, 0, 0] },
  rotation: 0,
  opacity: 1,
  scale: null,
  position: { x: "center", y: "center", dx: 0, dy: 0 },
  behind: false,
  range: { from: 0, to: 0, subset: "all" },
  ...over,
});
const backdrop = (over: Partial<Background> = {}): Background => ({
  content: { color: [0.9, 0.95, 1] },
  opacity: 1,
  scale: 0.5,
  range: { from: 0, to: 0, subset: "all" },
  ...over,
});
const all = (pages: number) => ({ from: 0, to: pages - 1, subset: "all" as const });

interface PageSetup {
  media?: [number, number, number, number];
  crop?: [number, number, number, number];
  rotate?: number;
  unit?: number;
  /** One stream, or several; none leaves the page without /Contents. */
  content?: string[];
}

const BODY = "BT /F1 14 Tf 72 400 Td (Body of the page) Tj ET\n";

function build(pages: PageSetup[] = [{}]): Doc {
  const d = new mupdf.PDFDocument();
  const font = d.addObject({ Type: d.newName("Font"), Subtype: d.newName("Type1"), BaseFont: d.newName("Helvetica") });
  const resources = d.addObject({ Font: { F1: font } });
  for (const setup of pages) {
    const page = d.addPage(setup.media ?? [0, 0, 612, 792], (setup.rotate ?? 0) as 0, resources, "");
    const streams = (setup.content ?? [BODY]).map((text) => d.addStream(text, {}));
    if (!streams.length) page.delete("Contents");
    else page.put("Contents", streams.length === 1 ? streams[0] : streams);
    if (setup.crop) page.put("CropBox", setup.crop);
    if (setup.unit) page.put("UserUnit", setup.unit);
    d.insertPage(-1, page);
  }
  return d;
}

const open = (bytes: Uint8Array) => new mupdf.PDFDocument(bytes);
/**
 * The file as the engine would rewrite it, with everything unused dropped. As
 * the engine does, a copy is what gets rewritten: collecting garbage renumbers
 * the objects of the document being saved, which must not be used afterwards.
 */
const save = (d: Doc) =>
  open(d.saveToBuffer("").asUint8Array().slice()).saveToBuffer("garbage=4,compress=yes,objstms=yes").asUint8Array().slice();

/** Every object in use in a saved copy. */
function objectCount(d: Doc): number {
  const copy = open(save(d));
  let n = 0;
  for (let i = 1; i < copy.countObjects(); i++) if (!copy.newIndirect(i).resolve().isNull()) n++;
  return n;
}

interface Line {
  text: string;
  /** Left, baseline and width in page space: as the reader sees the page. */
  x: number;
  y: number;
  width: number;
  /** Height of the line's box; with a wider than tall box the text runs across. */
  height: number;
}

// Walked character by character: the JSON form of the text rounds to whole points.
function lines(d: Doc, index = 0): Line[] {
  const found: Line[] = [];
  d.loadPage(index)
    .toStructuredText("preserve-whitespace")
    .walk({
      beginLine: (bbox) => found.push({ text: "", x: bbox[0], y: NaN, width: bbox[2] - bbox[0], height: bbox[3] - bbox[1] }),
      onChar: (c, origin) => {
        const line = found[found.length - 1];
        if (!line.text) line.y = origin[1];
        line.text += c;
      },
    });
  return found;
}
const line = (d: Doc, text: string, index = 0) => {
  const found = lines(d, index).find((l) => l.text === text);
  expect(found, `"${text}" on page ${index + 1}: ${JSON.stringify(lines(d, index))}`).toBeDefined();
  return found!;
};
const textOf = (d: Doc, index = 0) => lines(d, index).map((l) => l.text);

/** What a page consists of: its content streams and resources, by object and by byte. */
function parts(d: Doc, index = 0) {
  const page = d.findPage(index);
  const contents = page.get("Contents");
  const list = contents.isArray() ? Array.from({ length: contents.length }, (_, i) => contents.get(i)) : contents.isNull() ? [] : [contents];
  return {
    keys: (() => {
      const keys: string[] = [];
      page.forEach((_, k) => keys.push(String(k)));
      return keys.sort();
    })(),
    contents: contents.toString(),
    streams: list.map((s) => [s.asIndirect(), s.readStream().asString()]),
    resources: page.get("Resources").toString(),
    resolved: page.getInheritable("Resources").isNull() ? "" : page.getInheritable("Resources").resolve().toString(),
  };
}

function render(d: Doc, index = 0, scale = 0.5) {
  const engine = createEngine(mupdf);
  engine.open(save(d));
  return engine.renderPage(index, scale);
}

/** A PNG with a transparent half, or an opaque JPEG. */
function pictureFile(type: "png" | "jpeg"): Uint8Array {
  const alpha = type === "png";
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 20], alpha);
  const pixels = pixmap.getPixels();
  const n = alpha ? 4 : 3;
  for (let y = 0; y < 20; y++) {
    for (let x = 0; x < 40; x++) {
      // Colour multiplied by alpha, as pixmaps hold it: opaque blue, then half-clear green.
      const color = x < 20 ? [0, 0, 255, 255] : [0, 128, 0, 128];
      pixels.set(color.slice(0, n), (y * 40 + x) * n);
    }
  }
  return (alpha ? pixmap.asPNG() : pixmap.asJPEG(90, false)).slice();
}

const BIG = path.resolve(import.meta.dirname, "..", "bench", "corpus", "text-5000.pdf");

it("has qpdf to check the files with", () => expect(qpdfAvailable()).toBe(true));

describe("the pure helpers", () => {
  it("lists the pages of a range", () => {
    expect(pagesOf({ from: 1, to: 5, subset: "all" }, 10)).toEqual([1, 2, 3, 4, 5]);
    expect(pagesOf({ from: 0, to: 5, subset: "odd" }, 10)).toEqual([0, 2, 4]);
    expect(pagesOf({ from: 0, to: 5, subset: "even" }, 10)).toEqual([1, 3, 5]);
    expect(pagesOf({ from: 2, to: 9, subset: "all" }, 4)).toEqual([2, 3]);
  });

  it("expands tokens once", () => {
    const values = { n: 3, N: 9, date: "today", file: "<<n>>.pdf" };
    expect(expandSlot("<<n>>/<<N>> <<date>> <<file>> [<<bates>>] <<other>>", values)).toBe("3/9 today <<n>>.pdf [] <<other>>");
    expect(expandSlot("<<bates>>", { ...values, bates: "X1" })).toBe("X1");
  });

  it("writes Bates numbers", () => {
    const bates = { prefix: "ABC", suffix: "-z", start: 123, digits: 6 };
    expect(batesNumber(bates, 0)).toBe("ABC000123-z");
    expect(batesNumber(bates, 1000)).toBe("ABC001123-z");
    expect(batesNumber({ prefix: "", suffix: "", start: 1234, digits: 2 }, 0)).toBe("1234");
  });
});

describe("taking off what was added", () => {
  const setups: Record<string, PageSetup> = {
    "one stream": {},
    "several streams with too many q": { content: ["q 2 0 0 2 9 9 cm\n", BODY, "q q\n"] },
    "too many Q": { content: ["Q Q\n" + BODY + "Q\n"] },
    "no content": { content: [] },
  };

  describe.each(Object.entries(setups))("from a page with %s", (_, setup) => {
    it("leaves the page and the file's objects as they were", () => {
      const d = build([setup, setup]);
      const objects = objectCount(d);
      const before = [parts(d, 0), parts(d, 1)];

      setBackground(d, backdrop({ range: all(2) }));
      setWatermark(d, mark({ range: all(2), opacity: 0.5 }));
      setHeaderFooter(d, header({ range: all(2), slots: { headerLeft: "top", footerRight: "<<n>>" } }));
      setWatermark(d, mark({ range: all(2), behind: true }));
      setHeaderFooter(d, header({ range: all(2) }));
      validatePdf(save(d));
      // The page's own streams are still there, the very same objects, in order.
      const now = parts(d).streams.map((s) => s[0]);
      expect(now.filter((n) => before[0].streams.some((s) => s[0] === n))).toEqual(before[0].streams.map((s) => s[0]));

      setHeaderFooter(d, null);
      setBackground(d, null);
      setWatermark(d, null);
      expect([parts(d, 0), parts(d, 1)]).toEqual(before);
      expect(d.getTrailer().get("Root", "PieceInfo").isNull()).toBe(true);
      expect(objectCount(d)).toBe(objects);
      validatePdf(save(d));
    });
  });

  it("works after the file has been saved and opened again", () => {
    const made = build([{ content: ["q\n", BODY] }]);
    const objects = objectCount(made);
    const start = open(save(made));
    const before = parts(start).streams.map((s) => s[1]);
    setHeaderFooter(start, header());
    setWatermark(start, mark());
    const again = open(save(start));
    setWatermark(again, null);
    setHeaderFooter(again, null);
    expect(parts(again).streams.map((s) => s[1])).toEqual(before);
    expect(objectCount(again)).toBe(objects);
  });

  it("puts back an inherited /Resources, a shared /Contents array and other /PieceInfo", () => {
    const d = build();
    const page = d.findPage(0);
    const tree = d.getTrailer().get("Root", "Pages");
    tree.put("Resources", page.get("Resources"));
    page.delete("Resources");
    page.put("Contents", d.addObject([d.addStream(BODY, {})]));
    d.getTrailer().get("Root").put("PieceInfo", { Other: { LastModified: d.newString("D:2020") } });
    const before = parts(d);
    setHeaderFooter(d, header());
    expect(line(d, "Page 1 of 1").y).toBeLessThan(60);
    setHeaderFooter(d, null);
    expect(parts(d)).toEqual(before);
    expect(d.getTrailer().get("Root", "PieceInfo").toString()).toContain("/Other");
    expect(d.getTrailer().get("Root", "PieceInfo", "PdfEditor").isNull()).toBe(true);
  });

  it("does not confuse names after a full save has renumbered the objects", () => {
    let d = build([{ content: [] }]);
    d.findPage(0).put("Contents", d.addStream(BODY, {}));
    setHeaderFooter(d, header());
    for (let round = 0; round < 3; round++) {
      d = open(save(d));
      setWatermark(d, mark());
      setBackground(d, backdrop());
      expect(textOf(d).sort()).toEqual(["Body of the page", "DRAFT", "Page 1 of 1"]);
    }
    setWatermark(d, null);
    expect(textOf(d).sort()).toEqual(["Body of the page", "Page 1 of 1"]);
  });

  it("works on a page with no /Resources at all", () => {
    const d = build([{ content: [] }]);
    d.findPage(0).delete("Resources");
    const before = parts(d).keys;
    setHeaderFooter(d, header());
    expect(textOf(d)).toEqual(["Page 1 of 1"]);
    validatePdf(save(d));
    setHeaderFooter(d, null);
    expect(parts(d).keys).toEqual(before);
  });

  it("leaves another program's artifacts alone", () => {
    const theirs = "/Artifact <</Type /Pagination /Subtype /Header>> BDC BT /F1 9 Tf 20 770 Td (Theirs) Tj ET EMC\n";
    const d = build([{ content: [theirs + BODY] }]);
    setHeaderFooter(d, header());
    setHeaderFooter(d, header({ slots: { headerLeft: "Ours" } }));
    expect(textOf(d).sort()).toEqual(["Body of the page", "Ours", "Theirs"]);
    setHeaderFooter(d, null);
    expect(parts(d).streams.map((s) => s[1])).toEqual([theirs + BODY]);
  });

  it("finds its drawing again after the page's content has been rewritten", () => {
    const theirs = "/Artifact <</Type /Pagination /Subtype /Header>> BDC BT /F1 9 Tf 20 770 Td (Theirs) Tj ET EMC\n";
    const d = build([{ content: [theirs + BODY + "BT /F1 14 Tf 72 300 Td (Change me) Tj ET"] }]);
    setHeaderFooter(d, header());
    setWatermark(d, mark());
    // The app's own text editing, which merges all the streams into one.
    const engine = createEngine(mupdf);
    engine.open(save(d));
    const target = engine.getTextLines(0).find((l) => l.text === "Change me")!;
    engine.replaceTextLine(0, target, [{ text: "Changed", run: 0 }]);
    const edited = open(engine.save().bytes!);
    expect(textOf(edited)).toContain("Page 1 of 1");
    expect(stamped(edited).headerFooter).not.toBeNull();

    setHeaderFooter(edited, header({ slots: { headerLeft: "New" } }));
    expect(textOf(edited).sort()).toEqual(["Body of the page", "Changed", "DRAFT", "New", "Theirs"]);
    setHeaderFooter(edited, null);
    setWatermark(edited, null);
    expect(textOf(edited).sort()).toEqual(["Body of the page", "Changed", "Theirs"]);
    validatePdf(save(edited));
  });

  it("is sound when added to the file the way the engine saves a large one", () => {
    const d = open(save(build([{}, {}])));
    setHeaderFooter(d, header({ range: all(2) }));
    setWatermark(d, mark({ range: all(2), opacity: 0.3 }));
    validatePdf(d.saveToBuffer("incremental").asUint8Array().slice());
  });
});

describe("what is stored", () => {
  it("reads back exactly what was asked for", () => {
    const d = build([{}, {}, {}]);
    expect(stamped(d)).toEqual({ headerFooter: null, watermark: null, background: null });
    const hf = header({
      slots: { headerLeft: "Ünï “quoted” €", footerCenter: "<<bates>>", headerRight: "" },
      font: "serif",
      size: 10.5,
      color: [0.1, 0.2, 0.3],
      range: { from: 1, to: 2, subset: "even" },
      startNumber: 7,
      fileName: "заметки.pdf",
      bates: { prefix: "ABC", suffix: "", start: 123, digits: 6 },
    });
    const wm = mark({ rotation: -33.3, opacity: 0.3, scale: 0.75, behind: true, position: { x: "right", y: "bottom", dx: -1.5, dy: 2 } });
    const bg = backdrop({ opacity: 0.8 });
    setHeaderFooter(d, hf);
    setWatermark(d, wm);
    setBackground(d, bg);
    expect(stamped(open(save(d)))).toEqual({ headerFooter: hf, watermark: wm, background: bg });
    setWatermark(d, null);
    expect(stamped(d)).toEqual({ headerFooter: hf, watermark: null, background: bg });
  });

  it("gives a JPEG back byte for byte, and a PNG with the same pixels and transparency", () => {
    const d = build();
    const jpeg = pictureFile("jpeg");
    const png = pictureFile("png");
    setWatermark(d, mark({ content: { image: jpeg }, scale: 0.5 }));
    setBackground(d, backdrop({ content: { image: png } }));
    const got = stamped(open(save(d)));
    expect((got.watermark!.content as { image: Uint8Array }).image).toEqual(jpeg);
    const back = (got.background!.content as { image: Uint8Array }).image;
    const pixels = (bytes: Uint8Array) => Array.from(new mupdf.Image(bytes).toPixmap().getPixels());
    expect(pixels(back)).toEqual(pixels(png));
    // Putting back what was read gives the same picture objects.
    const held = () => {
      const data = d.getTrailer().get("Root", "PieceInfo", "PdfEditor", "Private");
      return ["BackgroundImage", "WatermarkImage"].map((key) => {
        const image = data.get(key);
        const mask = image.get("SMask");
        return [image.readStream().asString(), mask.isNull() ? "" : mask.readStream().asString()];
      });
    };
    const first = held();
    setBackground(d, got.background);
    setWatermark(d, got.watermark);
    expect(held()).toEqual(first);
  });

  it("says nothing is there once the stamped pages are gone", () => {
    const d = build([{}, {}]);
    setHeaderFooter(d, header());
    d.deletePage(0);
    expect(stamped(d).headerFooter).toBeNull();
  });
});

describe("where things go", () => {
  const cases: Record<string, PageSetup & { size: [number, number] }> = {
    "upright": { size: [612, 792] },
    "rotated 90": { rotate: 90, size: [792, 612] },
    "rotated 180": { rotate: 180, size: [612, 792] },
    "rotated 270": { rotate: 270, size: [792, 612] },
    "off the origin": { media: [100, -200, 500, 400], size: [400, 600] },
    "cropped": { crop: [50, 100, 450, 600], size: [400, 500] },
    "cropped and rotated": { media: [100, 100, 712, 892], crop: [150, 200, 550, 700], rotate: 270, size: [500, 400] },
    "in units of two points": { media: [0, 0, 306, 396], unit: 2, size: [612, 792] },
  };

  it.each(Object.entries(cases))("on a page %s", (_, setup) => {
    const d = build([{ ...setup, content: [] }]);
    const [width, height] = setup.size;
    setHeaderFooter(d, header({ slots: { headerLeft: "Left", headerRight: "Right", footerCenter: "Foot" } }));
    const left = line(d, "Left");
    const right = line(d, "Right");
    const foot = line(d, "Foot");
    expect(left.x).toBeCloseTo(36, 0);
    expect(left.y).toBeCloseTo(24 + 0.718 * 12, 0);
    expect(right.x + right.width).toBeCloseTo(width - 36, 0);
    expect(foot.x + foot.width / 2).toBeCloseTo(width / 2, 0);
    expect(foot.y).toBeCloseTo(height - 24 - 0.207 * 12, 0);
    // Upright: the line is wider than it is tall.
    expect(left.width).toBeGreaterThan(left.height);

    setWatermark(d, mark());
    const draft = line(d, "DRAFT");
    expect(draft.x + draft.width / 2).toBeCloseTo(width / 2, 0);
    expect(draft.y).toBeGreaterThan(height / 2);
    expect(draft.y).toBeLessThan(height / 2 + 30);
    validatePdf(save(d));
  });

  it("fits each page of a document of mixed sizes", () => {
    const d = build([{ content: [] }, { media: [0, 0, 300, 200], content: [] }]);
    setHeaderFooter(d, header({ range: all(2), slots: { footerRight: "end" } }));
    expect(line(d, "end", 0).x + line(d, "end", 0).width).toBeCloseTo(576, 0);
    expect(line(d, "end", 1).x + line(d, "end", 1).width).toBeCloseTo(264, 0);
  });

  it("measures text for centring and right alignment in every font", () => {
    const text = "Wide MMMM and narrow iiii";
    for (const font of ["sans", "serif", "mono"] as const) {
      const d = build([{ content: [] }]);
      setHeaderFooter(d, header({ font, size: 20, slots: { headerCenter: text, footerRight: text } }));
      const [head, foot] = lines(d);
      expect(head.x + head.width / 2).toBeCloseTo(306, 0);
      expect(foot.x + foot.width).toBeCloseTo(576, 0);
    }
  });

  it("stacks lines, scales text to the page and follows the named place", () => {
    const d = build([{ content: [] }]);
    setHeaderFooter(d, header({ slots: { headerLeft: "one\ntwo", footerLeft: "three\nfour" } }));
    expect(line(d, "two").y - line(d, "one").y).toBeCloseTo(14.4, 1);
    expect(line(d, "four").y - line(d, "three").y).toBeCloseTo(14.4, 1);
    expect(line(d, "four").y).toBeCloseTo(792 - 24 - 0.207 * 12, 0);
    setHeaderFooter(d, null);
    setWatermark(d, mark({ scale: 0.5 }));
    expect(line(d, "DRAFT").width).toBeCloseTo(306, 0);
    setWatermark(d, mark({ position: { x: "left", y: "top", dx: 100, dy: 50 } }));
    const draft = line(d, "DRAFT");
    // A quarter of the way in from the left and the top of a 612 by 792 page, then moved.
    expect(draft.x + draft.width / 2).toBeCloseTo(153 + 100, 0);
    expect(Math.abs(draft.y - (198 + 50))).toBeLessThan(30);
  });

  it("draws behind content before the page's own and the rest after", () => {
    const d = build();
    setHeaderFooter(d, header({ slots: { footerLeft: "f" } }));
    setWatermark(d, mark({ behind: true }));
    setBackground(d, backdrop());
    const streams = parts(d).streams.map((s) => String(s[1]));
    const at = (needle: string) => streams.findIndex((s) => s.includes(needle));
    expect(at("/Subtype /Background")).toBeLessThan(at("/Subtype /Watermark"));
    expect(at("/Subtype /Watermark")).toBeLessThan(at("Body of the page"));
    expect(at("Body of the page")).toBeLessThan(at("/Subtype /Footer"));
    expect(streams[at("/Subtype /Footer")]).toMatch(/^\/Artifact <<\/Type \/Pagination \/Subtype \/Footer>> BDC\nq .* cm \/PE\d+ Do Q\nEMC\n$/);
  });
});

describe("ranges and numbering", () => {
  it("stamps only the pages asked for, and moves when changed", () => {
    const d = build(Array.from({ length: 6 }, () => ({ content: [] })));
    const stampedPages = () => [0, 1, 2, 3, 4, 5].filter((i) => textOf(d, i).length);
    setHeaderFooter(d, header({ range: { from: 0, to: 4, subset: "odd" } }));
    expect(stampedPages()).toEqual([0, 2, 4]);
    expect(textOf(d, 2)).toEqual(["Page 3 of 6"]);
    setHeaderFooter(d, header({ range: { from: 1, to: 5, subset: "even" }, startNumber: 10 }));
    expect(stampedPages()).toEqual([1, 3, 5]);
    expect(textOf(d, 3)).toEqual(["Page 12 of 6"]);
  });

  it("numbers a run of pages with Bates numbers", () => {
    const d = build(Array.from({ length: 5 }, () => ({ content: [] })));
    setHeaderFooter(
      d,
      header({ slots: { footerRight: "<<bates>>" }, range: { from: 1, to: 4, subset: "all" }, bates: { prefix: "ABC", suffix: "", start: 123, digits: 6 } }),
    );
    expect([0, 1, 2, 3, 4].map((i) => textOf(d, i).join())).toEqual(["", "ABC000123", "ABC000124", "ABC000125", "ABC000126"]);
    validatePdf(save(d));
  });
});

describe("sharing", () => {
  const PAGES = 20;
  const count = (d: Doc) => {
    const seen = { Form: 0, Font: 0, Image: 0 };
    for (let i = 1; i < d.countObjects(); i++) {
      const o = d.newIndirect(i);
      if (o.resolve().isNull()) continue;
      const kind = o.get("Subtype").isName() ? o.get("Subtype").asName() : "";
      if (kind === "Form") seen.Form++;
      if (kind === "Image") seen.Image++;
      if (o.get("Type").isName() && o.get("Type").asName() === "Font") seen.Font++;
    }
    return seen;
  };
  const pages = () => build(Array.from({ length: PAGES }, (_, i) => ({ rotate: (i % 4) * 90, media: [0, 0, 500, 500] })));

  it("draws one watermark and one background for all pages of a size", () => {
    const d = pages();
    setWatermark(d, mark({ range: all(PAGES) }));
    // The page's own font, and the watermark's.
    expect(count(d)).toEqual({ Form: 1, Font: 2, Image: 0 });
    const png = pictureFile("png");
    setBackground(d, backdrop({ content: { image: png }, range: all(PAGES) }));
    // The picture and its transparency mask.
    expect(count(d)).toEqual({ Form: 2, Font: 2, Image: 2 });
  });

  it("shares the font and identical headers, and draws one for each page number", () => {
    const d = pages();
    setHeaderFooter(d, header({ range: all(PAGES), slots: { headerLeft: "same", footerLeft: "<<n>>" } }));
    expect(count(d)).toEqual({ Form: PAGES + 1, Font: 2, Image: 0 });
  });
});

describe("refusing what cannot be done", () => {
  const png = () => pictureFile("png");
  const bad: [string, (d: Doc) => void, RegExp][] = [
    ["a character outside WinAnsi", (d) => setHeaderFooter(d, header({ slots: { headerLeft: "ok Ω" } })), /character "Ω" \(U\+03A9\)/],
    ["such a character on a later page", (d) => setHeaderFooter(d, header({ range: all(2), slots: { headerLeft: "<<file>>" }, fileName: "日.pdf" })), /"日"/],
    ["such a character in a watermark", (d) => setWatermark(d, mark({ content: { text: "a\tb", font: "sans", size: 9, color: [0, 0, 0] } })), /U\+0009/],
    ["a range past the end", (d) => setWatermark(d, mark({ range: all(3) })), /must be in pages 1 to 2/],
    ["a range with no pages", (d) => setBackground(d, backdrop({ range: { from: 0, to: 0, subset: "even" } })), /no even pages/],
    ["opacity above 1", (d) => setWatermark(d, mark({ opacity: 2 })), /Opacity/],
    ["a size of 0", (d) => setHeaderFooter(d, header({ size: 0 })), /text size/],
    ["no text", (d) => setHeaderFooter(d, header({ slots: { headerLeft: "" } })), /Type text for the header or footer/],
    ["a blank watermark", (d) => setWatermark(d, mark({ content: { text: " ", font: "sans", size: 9, color: [0, 0, 0] } })), /Type text for the watermark/],
    ["Bates text with no numbering", (d) => setHeaderFooter(d, header({ slots: { headerLeft: "<<bates>>" } })), /Bates/],
    ["a scale of 0", (d) => setBackground(d, backdrop({ content: { image: png() }, scale: 0 })), /scale/],
    ["a picture that is not one", (d) => setWatermark(d, mark({ content: { image: new Uint8Array([1, 2, 3]) } })), /PNG or JPEG/],
    ["a damaged picture", (d) => setBackground(d, backdrop({ content: { image: png().slice(0, 30) } })), /cannot read the image/],
  ];

  it.each(bad)("%s, changing nothing", (_, run, message) => {
    const d = build([{}, {}]);
    setHeaderFooter(d, header());
    const before = [parts(d, 0), parts(d, 1), stamped(d), d.countObjects()];
    expect(() => run(d)).toThrow(message);
    expect([parts(d, 0), parts(d, 1), stamped(d), d.countObjects()]).toEqual(before);
  });
});

describe("how it looks", () => {
  const body = Array.from({ length: 20 }, (_, i) => `BT /F1 16 Tf 60 ${700 - i * 30} Td (The quick brown fox jumps over the lazy dog, line ${i + 1}.) Tj ET`).join("\n");

  it("a header and footer with page numbers", () => {
    const d = build([{ content: [body] }, { content: [body] }]);
    setHeaderFooter(d, header({ range: all(2), slots: { headerLeft: "<<file>>", headerRight: "<<date>>", footerCenter: "Page <<n>> of <<N>>" } }));
    expect(matchesGolden("stamping-header-footer", render(d, 1))).toBe(true);
  });

  it("a diagonal watermark at 30% over text", () => {
    const d = build([{ content: [body] }]);
    setWatermark(d, mark({ content: { text: "CONFIDENTIAL", font: "sans", size: 48, color: [1, 0, 0] }, rotation: 45, opacity: 0.3, scale: 0.9 }));
    expect(matchesGolden("stamping-watermark", render(d))).toBe(true);
  });

  it("a picture background", () => {
    const d = build([{ content: [body] }]);
    setBackground(d, backdrop({ content: { image: pictureFile("png") }, scale: 0.8 }));
    expect(matchesGolden("stamping-background", render(d))).toBe(true);
  });

  it("a header on a page rotated 90", () => {
    const d = build([{ rotate: 90, content: [body] }]);
    setHeaderFooter(d, header({ slots: { headerCenter: "Upright at the top" }, size: 24 }));
    expect(matchesGolden("stamping-rotated", render(d))).toBe(true);
  });
});

describe("a document of 5,000 pages", () => {
  it.skipIf(!fs.existsSync(BIG))("is watermarked quickly and grows little", () => {
    const bytes = new Uint8Array(fs.readFileSync(BIG));
    const d = open(bytes);
    const pages = d.countPages();
    const timed = <T>(run: () => T): [T, number] => {
      const from = performance.now();
      const result = run();
      return [result, Math.round(performance.now() - from)];
    };
    const [, apply] = timed(() => setWatermark(d, mark({ rotation: 45, opacity: 0.3, scale: 0.8, range: all(pages) })));
    const [added, incremental] = timed(() => d.saveToBuffer("incremental").asUint8Array().length - bytes.length);
    const [, read] = timed(() => stamped(d));
    const [, again] = timed(() => setWatermark(d, mark({ range: all(pages) })));
    const [, remove] = timed(() => setWatermark(d, null));
    const fresh = open(bytes);
    const plain = save(fresh).length;
    setWatermark(fresh, mark({ rotation: 45, opacity: 0.3, scale: 0.8, range: all(pages) }));
    const [whole, rewrite] = timed(() => save(fresh));
    process.stdout.write(
      `${pages} pages, ${bytes.length} bytes: apply ${apply} ms, incremental save ${incremental} ms adding ${added} bytes; ` +
        `stamped() ${read} ms, change ${again} ms, remove ${remove} ms; ` +
        `full save ${rewrite} ms: ${plain} bytes without, ${whole.length} with (+${whole.length - plain})\n`,
    );
    // A couple of seconds alone; allow for the other tests running beside this one.
    expect(apply).toBeLessThan(10_000);
    expect(whole.length - plain).toBeLessThan(plain * 0.1);
  }, 120_000);
});
