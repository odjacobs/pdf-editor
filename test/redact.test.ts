import type * as MuPDF from "mupdf";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { addFields } from "../src/engine/form-edit";
import type { RedactPattern } from "../src/engine/protect-types";
import {
  addMarks,
  apply,
  DEFAULT_LOOK,
  find,
  markHits,
  markPages,
  marks,
  REDACTED_SAVE_OPTIONS,
  removeMarks,
  updateMark,
  verify,
} from "../src/engine/redact";
import type { Quad, Rect } from "../src/engine/types";
import { fixture, matchesGolden, mupdf, validatePdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newNull"]>;

const LETTER: Rect = [0, 0, 612, 792];
const open = (bytes: Uint8Array) => mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
const sample = () => open(fixture("sample.pdf"));
const tier1 = () => open(fixture("tier1.pdf"));
const form = () => open(fixture("form.pdf"));

/** A box in page space as a quad. */
const box = (x0: number, y0: number, x1: number, y1: number): Quad => [x0, y0, x1, y0, x0, y1, x1, y1];

/** Text set in Helvetica at a place in PDF coordinates. */
const T = (x: number, y: number, text: string, size = 12) => "BT /F1 " + size + " Tf " + x + " " + y + " Td (" + text.replace(/[()\\]/g, "\\$&") + ") Tj ET";

/** A new page drawing the operators given, with Helvetica as /F1. */
function addPage(doc: Doc, ops: string, rotate: 0 | 90 | 180 | 270 = 0, more: Record<string, unknown> = {}): void {
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
  doc.insertPage(-1, doc.addPage(LETTER, rotate, { Font: { F1: font }, ...more }, ops));
}

function built(ops: string, rotate: 0 | 90 | 180 | 270 = 0): Doc {
  const doc = new mupdf.PDFDocument();
  addPage(doc, ops, rotate);
  return doc;
}

function pageText(doc: Doc, index: number): string {
  const page = (doc.loadPage(index) as MuPDF.PDFPage);
  const stext = page.toStructuredText("preserve-whitespace");
  const text = stext.asText();
  stext.destroy();
  page.destroy();
  return text;
}

/** The lines of a page's text with the direction each runs in. */
function pageLines(doc: Doc, index: number): { text: string; dir: [number, number] }[] {
  const page = (doc.loadPage(index) as MuPDF.PDFPage);
  const stext = page.toStructuredText("preserve-whitespace");
  const lines: { text: string; dir: [number, number] }[] = [];
  stext.walk({
    beginLine(_bounds, _wmode, direction) {
      lines.push({ text: "", dir: [direction[0], direction[1]] });
    },
    onChar(c) {
      lines[lines.length - 1].text += c;
    },
  });
  stext.destroy();
  page.destroy();
  return lines;
}

/** A page drawn at one pixel a point, annotations and all. */
function render(doc: Doc, index: number) {
  const page = (doc.loadPage(index) as MuPDF.PDFPage);
  const pixmap = page.toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
  const [width, height] = [pixmap.getWidth(), pixmap.getHeight()];
  const rgb = pixmap.getPixels().slice();
  pixmap.destroy();
  page.destroy();
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) rgba.set([rgb[i], rgb[i + 1], rgb[i + 2], 255], j);
  const at = (x: number, y: number) => {
    const i = (Math.floor(y) * width + Math.floor(x)) * 3;
    return [rgb[i], rgb[i + 1], rgb[i + 2]];
  };
  return { width, height, pixels: rgba.buffer, at };
}

const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");
const hex = (text: string, encoding: "latin1" | "utf16le") => {
  const bytes = Buffer.from(text, encoding);
  if (encoding === "utf16le") bytes.swap16();
  return bytes.toString("hex");
};

/** Whether bytes hold a word: as it is, as a hex string of its bytes, or as UTF-16 (plain or hex). */
function holds(haystack: string, word: string): boolean {
  const lower = haystack.toLowerCase();
  return (
    haystack.includes(word) ||
    lower.includes(hex(word, "latin1")) ||
    lower.includes(hex(word, "utf16le")) ||
    haystack.includes(latin1(Buffer.from(word, "utf16le").swap16()))
  );
}

/** Every stream of a saved file, decoded. */
function streamsOf(bytes: Uint8Array): string[] {
  const doc = open(bytes.slice());
  const out: string[] = [];
  for (let i = 1; i < doc.countObjects(); i++) {
    const object = doc.newIndirect(i);
    let isStream = false;
    try {
      isStream = object.isStream();
    } catch {
      // A free object.
    }
    if (isStream) out.push(latin1(object.readStream().asUint8Array()));
  }
  doc.destroy();
  return out;
}

/** Where in a saved file the words can still be found: in which decoded streams, and in the file's bytes written out plain. */
function tracesOf(doc: Doc, words: string[], options = REDACTED_SAVE_OPTIONS) {
  const packed = doc.saveToBuffer(options + ",compress").asUint8Array().slice();
  const plain = latin1(doc.saveToBuffer(options + ",decompress").asUint8Array());
  validatePdf(packed);
  const streams = streamsOf(packed);
  return {
    bytes: packed,
    inStreams: words.filter((word) => streams.some((s) => holds(s, word))),
    inFile: words.filter((word) => holds(plain, word) || holds(latin1(packed), word)),
  };
}

/** Save as a redacted file must be saved, check that none of the words is anywhere in it, and open it again. */
function savedWithout(doc: Doc, words: string[]): Doc {
  const traces = tracesOf(doc, words);
  expect(traces.inStreams).toEqual([]);
  expect(traces.inFile).toEqual([]);
  return open(traces.bytes);
}

const close = (a: readonly number[], b: readonly number[], within = 0.01) => {
  expect(a.length).toBe(b.length);
  a.forEach((v, i) => expect(Math.abs(v - b[i])).toBeLessThan(within));
};

describe("marks", () => {
  it("round-trips marks with their look, in order, and keeps the text under them until applied", () => {
    const doc = sample();
    const before = pageText(doc, 0);
    const ids = addMarks(doc, [
      { page: 1, quads: [box(60, 140, 400, 170)] },
      { page: 0, quads: [box(300, 140, 400, 170)], look: { fill: null, overlay: "b(6)", overlayColor: [1, 0, 0], repeat: true } },
      { page: 0, quads: [box(60, 60, 300, 130), box(60, 140, 200, 170)], look: { fill: [0.2, 0.4, 0.6], overlay: "REDACTED" } },
    ]);
    expect(new Set(ids).size).toBe(3);

    const check = (d: Doc) => {
      const list = marks(d);
      // By page, then down the page.
      expect(list.map((m) => m.page)).toEqual([0, 0, 1]);
      const [heading, right, other] = list;
      expect(heading.look).toEqual({ fill: [0.2, 0.4, 0.6], overlay: "REDACTED", overlayColor: [1, 1, 1], repeat: false });
      expect(heading.quads.length).toBe(2);
      close(heading.quads[0], box(60, 60, 300, 130));
      close(heading.quads[1], box(60, 140, 200, 170));
      close(heading.bounds, [60, 60, 300, 170]);
      expect(heading.text).toMatch(/^Sample pa\w* 612 x 792 pt\. The/);
      expect(right.look).toEqual({ fill: null, overlay: "b(6)", overlayColor: [1, 0, 0], repeat: true });
      expect(right.text).toMatch(/over the/);
      expect(other.look).toEqual(DEFAULT_LOOK);
      expect(other.text.length).toBeGreaterThan(20);
      expect(other.text.length).toBeLessThanOrEqual(80);
      return list;
    };
    const list = check(doc);
    expect(list.map((m) => m.id)).toEqual([ids[2], ids[1], ids[0]]);
    expect(marks(doc, [1]).map((m) => m.id)).toEqual([ids[0]]);
    expect(marks(doc, [2, 3])).toEqual([]);

    // The entries the specification names, as other programs read them.
    const raw = doc.newIndirect(ids[1]);
    expect(raw.get("Subtype").asName()).toBe("Redact");
    expect(raw.get("QuadPoints").length).toBe(8);
    expect(raw.get("IC").isNull()).toBe(true);
    expect(raw.get("OverlayText").asString()).toBe("b(6)");
    expect(raw.get("Repeat").asBoolean()).toBe(true);
    expect(raw.get("DA").asString()).toBe("/Helv 0 Tf 1 0 0 rg");
    close(doc.newIndirect(ids[2]).get("IC").asJS() as number[], [0.2, 0.4, 0.6], 1e-6);
    // QuadPoints are in the page's own coordinates, y up.
    close(raw.get("QuadPoints").asJS() as number[], [300, 652, 400, 652, 300, 622, 400, 622]);
    // The engine's annotId gives the same number.
    const page = (doc.loadPage(0) as MuPDF.PDFPage);
    const annots = page.getAnnotations();
    expect(annots.map((a) => a.getObject().asIndirect()).sort()).toEqual([ids[1], ids[2]].sort());
    expect(annots.every((a) => a.getType() === "Redact")).toBe(true);
    for (const annot of annots) annot.destroy();
    page.destroy();

    // Nothing is removed yet, and the mark shows: a red outline, the text still to be read under a light hatch.
    expect(pageText(doc, 0)).toBe(before);
    const shown = render(doc, 0);
    const [r, g, b] = shown.at(120, 60);
    // The outline lies half on this row of pixels.
    expect(r).toBeGreaterThan(200);
    expect(g).toBeLessThan(180);
    expect(b).toBeLessThan(180);
    expect(matchesGolden("redact-marks", shown)).toBe(true);

    const bytes = doc.saveToBuffer("").asUint8Array().slice();
    validatePdf(bytes);
    check(open(bytes));
  });

  it("changes and removes marks", () => {
    const doc = sample();
    const [a, b] = addMarks(doc, [
      { page: 0, quads: [box(60, 60, 300, 130)], look: { overlay: "ONE" } },
      { page: 0, quads: [box(60, 140, 200, 170)] },
    ]);
    updateMark(doc, 0, a, { look: { repeat: true, fill: [1, 1, 0] } });
    expect(marks(doc)[0].look).toEqual({ fill: [1, 1, 0], overlay: "ONE", overlayColor: [1, 1, 1], repeat: true });
    close(marks(doc)[0].quads[0], box(60, 60, 300, 130));
    updateMark(doc, 0, a, { quads: [box(10, 300, 50, 320)], look: { overlay: "" } });
    const moved = marks(doc).find((m) => m.id === a)!;
    close(moved.quads[0], box(10, 300, 50, 320));
    expect(moved.look.overlay).toBe("");
    expect(moved.text).toBe("");
    expect(doc.newIndirect(a).get("OverlayText").isNull()).toBe(true);
    // Now the lower of the two.
    expect(marks(doc).map((m) => m.id)).toEqual([b, a]);

    expect(() => updateMark(doc, 1, a, {})).toThrow("no longer exists");
    expect(() => removeMarks(doc, 0, [a, 9999])).toThrow("no longer exists");
    expect(marks(doc).length).toBe(2);
    removeMarks(doc, 0, [a]);
    expect(marks(doc).map((m) => m.id)).toEqual([b]);
    removeMarks(doc, 0, [b]);
    expect(marks(doc)).toEqual([]);
    expect(doc.findPage(0).get("Annots").length).toBe(0);
    validatePdf(doc.saveToBuffer("").asUint8Array().slice());
  });

  it("refuses what cannot be a mark, in plain words, and changes nothing", () => {
    const doc = sample();
    const ok = { page: 0, quads: [box(60, 60, 300, 130)] };
    expect(() => addMarks(doc, [ok, { page: 6, quads: [box(0, 0, 10, 10)] }])).toThrow("Page 6 is out of range");
    expect(() => addMarks(doc, [ok, { page: 0, quads: [] }])).toThrow("needs an area");
    expect(() => addMarks(doc, [ok, { page: 0, quads: [box(10, 10, 10, 50)] }])).toThrow("needs an area");
    expect(() => addMarks(doc, [ok, { page: 0, quads: [box(10, 10, NaN, 50)] }])).toThrow("not an area");
    expect(() => addMarks(doc, [ok, { page: 0, quads: [box(700, 10, 750, 50)] }])).toThrow("not on the page");
    expect(() => addMarks(doc, [{ ...ok, look: { fill: [2, 0, 0] } }])).toThrow("between 0 and 1");
    expect(() => addMarks(doc, [{ ...ok, look: { overlay: "秘密" } }])).toThrow("cannot be written in overlay text");
    expect(marks(doc)).toEqual([]);
    expect(doc.findPage(0).get("Annots").isNull()).toBe(true);
  });

  it("marks whole pages", () => {
    const doc = sample();
    const ids = markPages(doc, [2, 0], { overlay: "WITHHELD" });
    expect(ids.length).toBe(2);
    const list = marks(doc);
    expect(list.map((m) => m.page)).toEqual([0, 2]);
    close(list[0].bounds, [0, 0, 612, 792]);
    // The third page lies on its side.
    close(list[1].bounds, [0, 0, 792, 612]);
    expect(list[0].text).toBe("Sample page 1 612 x 792 pt. The quick brown fox jumps over the lazy dog.");
    const result = apply(doc);
    expect(result.applied).toBe(2);
    expect(result.pages).toEqual([0, 2]);
    expect(pageText(doc, 0).trim()).toBe("WITHHELD");
    expect(pageText(doc, 1)).toContain("Sample page 2");
    expect(verify(doc, result)).toEqual([]);
    const again = savedWithout(doc, ["Sample page 1", "Sample page 3"]);
    expect(pageText(again, 1)).toContain("Sample page 2");
  });

  it("reads a mark as another program writes one: a rectangle only, colours its own way", () => {
    const doc = sample();
    const annot = doc.addObject({
      Type: doc.newName("Annot"),
      Subtype: doc.newName("Redact"),
      // The line of text: PDF y 632 is its baseline.
      Rect: [150, 625, 330, 648],
      IC: [0.5],
      OverlayText: doc.newString("FOIA"),
      DA: doc.newString("0 0.5 0 rg /Helv 10 Tf"),
      Repeat: true,
    });
    doc.findPage(0).put("Annots", [annot]);
    const [mark] = marks(doc);
    expect(mark.id).toBe(annot.asIndirect());
    close(mark.quads[0], box(150, 144, 330, 167));
    expect(mark.look).toEqual({ fill: [0.5, 0.5, 0.5], overlay: "FOIA", overlayColor: [0, 0.5, 0], repeat: true });
    expect(mark.text).toContain("quick brown fox");
    const result = apply(doc);
    expect(result.applied).toBe(1);
    expect(pageText(doc, 0)).not.toContain("quick");
    expect(pageText(doc, 0)).toContain("FOIA FOIA");
    close(render(doc, 0).at(152, 146), [128, 128, 128], 2);
    expect(verify(doc, result)).toEqual([]);
    const again = open(tracesOf(doc, []).bytes);
    expect(pageText(again, 0)).not.toContain("quick");
    expect(pageText(again, 0)).toContain("612 x 792 pt");
    expect(pageText(again, 0)).toContain("over the lazy dog.");
  });
});

/** A document with one line of text for each example. */
function examples(lines: string[]): Doc {
  return built(lines.map((line, i) => T(50, 760 - i * 20, line, 11)).join("\n"));
}

function found(lines: string[], pattern: RedactPattern): string[] {
  return find(examples(lines), [0], [pattern]).map((hit) => hit.text);
}

function luhnOk(digits: string): boolean {
  let sum = 0;
  [...digits].reverse().forEach((ch, i) => {
    let d = Number(ch);
    if (i % 2 === 1 && (d *= 2) > 9) d -= 9;
    sum += d;
  });
  return sum % 10 === 0;
}

describe("find", () => {
  it("finds email addresses", () => {
    expect(
      found(
        [
          "Write to ada.lovelace+work@mail.example.co.uk today",
          "or bob_smith@example.org.",
          "<X@y.io>",
          "not user@localhost",
          "nor @handle or a@b.c",
          "nor an address at example.com",
        ],
        { kind: "email" },
      ),
    ).toEqual(["ada.lovelace+work@mail.example.co.uk", "bob_smith@example.org", "X@y.io"]);
  });

  it("finds telephone numbers, and not page numbers", () => {
    expect(
      found(
        [
          "Call +44 20 7946 0958 now",
          "or +1-202-555-0143.",
          "Berlin: +49 (0)30 901820",
          "Tel (202) 555-0143",
          "Tel 202-555-0144",
          "Tel 202.555.0145",
          "Tel 1 202 555 0146",
          "Tel 202-555-0147 ext. 12",
          "Page 12 of 340",
          "See pages 998-1002",
          "Years 2019-2020",
          "Order 2025550143",
          "Local 555-0143",
          "Code +12 34",
          "Part 123-456-78901",
          "ISBN 978-3-16-148410-0",
          "Card 4111 1111 1111 1111",
          "Date 2024-03-14",
        ],
        { kind: "phone" },
      ),
    ).toEqual([
      "+44 20 7946 0958",
      "+1-202-555-0143",
      "+49 (0)30 901820",
      "(202) 555-0143",
      "202-555-0144",
      "202.555.0145",
      "1 202 555 0146",
      "202-555-0147 ext. 12",
    ]);
  });

  it("finds US social security numbers", () => {
    expect(
      found(
        [
          "SSN 078-05-1120",
          "SSN 219 09 9999.",
          "not 000-12-3456",
          "not 666-12-3456",
          "not 912-34-5678",
          "not 078-00-1120",
          "not 078-05-0000",
          "not 078051120",
          "not 078-05-11205",
          "not 1078-05-1120",
          "not 078-05 1120",
        ],
        { kind: "ssn" },
      ),
    ).toEqual(["078-05-1120", "219 09 9999"]);
  });

  it("finds payment card numbers that pass the Luhn check", () => {
    expect(luhnOk("4111111111111111")).toBe(true);
    expect(luhnOk("4111111111111112")).toBe(false);
    expect(
      found(
        [
          "Visa 4111 1111 1111 1111",
          "Visa 4111-1111-1111-1111.",
          "Amex 378282246310005",
          "Old Visa 4222222222222",
          "Discover 6011000990139424",
          "Card 5555 5555 5555 4444 12/27",
          "not 4111 1111 1111 1112",
          "not 1234 5678 9012 3456",
          "not 123456789012",
          "not 12345678901234567890",
          "not 41111111111111111111111",
        ],
        { kind: "card" },
      ),
    ).toEqual([
      "4111 1111 1111 1111",
      "4111-1111-1111-1111",
      "378282246310005",
      "4222222222222",
      "6011000990139424",
      "5555 5555 5555 4444",
    ]);
  });

  it("finds dates, numeric and with month names", () => {
    expect(
      found(
        [
          "On 3/14/2024 it rained",
          "On 14.03.24.",
          "On 14-03-2024",
          "On 2024-03-14",
          "On 14 March 2024",
          "On the 14th of March, 2024",
          "On March 14, 2024",
          "On Mar. 14 2024",
          "On 14-Mar-2024",
          "In SEPTEMBER 2023",
          "On Sept 5, 2021",
          "not 13/13/2024",
          "not 0/5/2024",
          "not March 14 alone",
          "not may 2024 people",
          "not Version 10.2.2024.1",
          "not 2024-13-01",
          "not 3/14 or 2024",
          "not 12:30",
        ],
        { kind: "date" },
      ),
    ).toEqual([
      "3/14/2024",
      "14.03.24",
      "14-03-2024",
      "2024-03-14",
      "14 March 2024",
      "14th of March, 2024",
      "March 14, 2024",
      "Mar. 14 2024",
      "14-Mar-2024",
      "SEPTEMBER 2023",
      "Sept 5, 2021",
    ]);
  });

  it("finds text, by case and whole words, tight to the characters", () => {
    const doc = sample();
    const hits = find(doc, [0, 1, 2, 3, 4, 5], [{ kind: "text", text: "quick  brown" }]);
    expect(hits.length).toBe(6);
    expect(hits.map((h) => h.page)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(hits[0]).toMatchObject({ page: 0, text: "quick brown", pattern: 0 });
    expect(hits[0].context).toContain("The quick brown fox jumps");
    expect(hits[0].quads.length).toBe(1);
    // As MuPDF's own search places it.
    const page = (doc.loadPage(0) as MuPDF.PDFPage);
    const theirs = (page.search as unknown as (needle: string) => unknown[][])("quick brown")[0][0] as unknown as number[];
    page.destroy();
    close(hits[0].quads[0], theirs, 0.6);
    const [left, top, right, bottom] = [hits[0].quads[0][0], hits[0].quads[0][1], hits[0].quads[0][6], hits[0].quads[0][7]];
    expect(right - left).toBeGreaterThan(60);
    expect(right - left).toBeLessThan(80);
    expect(bottom - top).toBeLessThan(22);

    const texts = (pattern: RedactPattern) => find(doc, [0], [pattern]).map((h) => h.text);
    expect(texts({ kind: "text", text: "the" })).toEqual(["The", "the"]);
    expect(texts({ kind: "text", text: "the", matchCase: true })).toEqual(["the"]);
    expect(texts({ kind: "text", text: "ox" })).toEqual(["ox"]);
    expect(texts({ kind: "text", text: "ox", wholeWord: true })).toEqual([]);
    expect(texts({ kind: "text", text: "fox", wholeWord: true })).toEqual(["fox"]);
    expect(texts({ kind: "text", text: "pt." })).toEqual(["pt."]);
    expect(() => texts({ kind: "text", text: "  " })).toThrow("Type the text");
  });

  it("finds regular expressions, refuses bad ones, and passes over matches of nothing", () => {
    const doc = sample();
    const texts = (source: string, matchCase?: boolean) => find(doc, [0], [{ kind: "regex", source, matchCase }]).map((h) => h.text);
    expect(texts("\\d+ x \\d+")).toEqual(["612 x 792"]);
    expect(texts("^sample")).toEqual(["Sample"]);
    expect(texts("^sample", true)).toEqual([]);
    expect(texts("dog\\.$")).toEqual(["dog."]);
    expect(() => texts("(unclosed")).toThrow("not a regular expression that can be used");
    expect(() => texts("")).toThrow("Type the regular expression");
    // These can match nothing at all: only their real matches come back, and the search ends.
    expect(texts("\\b")).toEqual([]);
    expect(texts("z*")).toEqual(["z"]);
    expect(texts("\\s*")).toEqual([]);
  });

  it("matches text and regular expressions across a line break in a paragraph, with a quad for each line", () => {
    const doc = built(
      [
        T(72, 700, "The witness named John"),
        T(72, 686, "Smith as the driver of the car."),
        T(72, 500, "Another paragraph ends with John"),
        T(72, 300, "Smith starts one far below."),
        T(72, 200, "Card 4111 1111"),
        T(72, 186, "1111 1111 is split."),
      ].join("\n"),
    );
    for (const pattern of [
      { kind: "text", text: "John Smith" },
      { kind: "regex", source: "john\\s+smith" },
    ] as RedactPattern[]) {
      const hits = find(doc, [0], [pattern]);
      expect(hits.map((h) => h.text)).toEqual(["John Smith"]);
      expect(hits[0].quads.length).toBe(2);
      // "John" at the end of the first line, "Smith" at the start of the second.
      expect(hits[0].quads[0][1]).toBeLessThan(hits[0].quads[1][1]);
      expect(hits[0].quads[0][0]).toBeGreaterThan(150);
      close([hits[0].quads[1][0]], [72], 0.5);
      expect(hits[0].context).toContain("witness named John Smith as the driver");
    }
    // The built-in patterns stay within a line.
    expect(find(doc, [0], [{ kind: "card" }])).toEqual([]);

    const ids = markHits(doc, find(doc, [0], [{ kind: "text", text: "John Smith" }]));
    expect(marks(doc)[0].text).toBe("John Smith");
    expect(marks(doc)[0].quads.length).toBe(2);
    const result = apply(doc);
    expect(ids.length).toBe(1);
    expect(pageText(doc, 0)).toContain("The witness named");
    expect(pageText(doc, 0)).toContain("as the driver of the car.");
    expect(pageText(doc, 0)).toContain("ends with John");
    expect(pageText(doc, 0)).toContain("Smith starts one");
    expect(pageText(doc, 0)).not.toContain("named John");
    expect(verify(doc, result)).toEqual([]);
  });

  it("drops what overlaps an earlier match, and stops at the limit", () => {
    const doc = sample();
    const hits = find(doc, [0], [
      { kind: "text", text: "brown fox" },
      { kind: "text", text: "quick brown" },
      { kind: "text", text: "quick" },
      { kind: "regex", source: "lazy \\w+" },
    ]);
    // "quick brown" starts first and is longer than "quick"; "brown fox" runs into it.
    expect(hits.map((h) => [h.text, h.pattern])).toEqual([
      ["quick brown", 1],
      ["lazy dog", 3],
    ]);
    // A card number is not marked in part as a telephone number, whichever is asked for first.
    const numbers = examples(["Pay with 4111 1111 1111 1111 or call 202-555-0143"]);
    expect(find(numbers, [0], [{ kind: "text", text: "1111" }, { kind: "phone" }, { kind: "card" }]).map((h) => [h.text, h.pattern])).toEqual([
      ["4111 1111 1111 1111", 2],
      ["202-555-0143", 1],
    ]);

    expect(find(doc, [0, 1, 2, 3, 4, 5], [{ kind: "text", text: "e" }], 7).length).toBe(7);
    expect(find(doc, [5, 0], [{ kind: "text", text: "Sample" }]).map((h) => h.page)).toEqual([5, 0]);
    expect(() => find(doc, [0, 6], [{ kind: "text", text: "Sample" }])).toThrow("Page 6 is out of range");
  });
});

describe("apply", () => {
  it("removes the text from the page, the content stream and the saved file, and leaves the rest", () => {
    const doc = sample();
    const untouched = doc.findPage(1).get("Contents");
    const [number, content] = [untouched.asIndirect(), untouched.readStream().asString()];
    const hits = find(doc, [0], [{ kind: "text", text: "quick brown" }]);
    markHits(doc, hits, { overlay: "REDACTED" });
    const listed = marks(doc);
    expect(verify(doc, listed)).toEqual([{ page: 0, text: "quick brown" }]);

    const result = apply(doc);
    expect(result).toMatchObject({ applied: 1, pages: [0], alsoRemoved: { comments: 0, links: 0, fields: 0 } });
    expect(marks(doc)).toEqual([]);
    expect(doc.findPage(0).get("Annots").length).toBe(0);
    // Character by character: the words either side, on the same line, stay.
    const text = pageText(doc, 0);
    expect(text).not.toContain("quick");
    expect(text).not.toContain("brown");
    expect(text).toContain("Sample page 1");
    expect(text).toContain("612 x 792 pt. The");
    expect(text).toContain("fox jumps over the lazy dog.");
    expect(text).toContain("REDACTED");
    expect(verify(doc, result)).toEqual([]);
    expect(verify(doc, listed)).toEqual([]);

    // The page's own content.
    const contents = doc.findPage(0).get("Contents");
    const raw = Array.from({ length: contents.length }, (_, i) => contents.get(i).readStream().asString()).join("\n");
    expect(holds(raw, "quick")).toBe(false);
    expect(holds(raw, "brown")).toBe(false);
    // A page without marks is the same object with the same bytes.
    expect(doc.findPage(1).get("Contents").asIndirect()).toBe(number);
    expect(doc.findPage(1).get("Contents").readStream().asString()).toBe(content);

    // Even a save that keeps everything no longer has this page's old content.
    const kept = doc.saveToBuffer("").asUint8Array().slice();
    expect(streamsOf(kept).filter((s) => s.includes("Sample page 1")).some((s) => holds(s, "quick"))).toBe(false);

    const traces = tracesOf(doc, ["quick brown", "Sample page 1 "]);
    // The other pages have the same sentence, and were not marked.
    expect(traces.inStreams).toEqual(["quick brown"]);
    const again = open(traces.bytes);
    const page = again.findPage(0).get("Contents");
    const saved = page.isArray() ? Array.from({ length: page.length }, (_, i) => page.get(i).readStream().asString()).join("\n") : page.readStream().asString();
    expect(saved).toContain("Sample page 1");
    expect(holds(saved, "quick")).toBe(false);
    expect(holds(saved, "brown")).toBe(false);
    expect(pageText(again, 0)).toContain("fox jumps over the lazy dog.");
    expect(pageText(again, 0)).not.toContain("quick");
    expect(pageText(again, 1)).toContain("The quick brown fox");
    // Applying again finds nothing to do.
    expect(apply(again)).toMatchObject({ applied: 0, pages: [] });
  });

  it("says so when a page is held open elsewhere, where MuPDF would redact nothing", () => {
    const doc = sample();
    const held = (doc.loadPage(0) as MuPDF.PDFPage);
    markHits(doc, find(doc, [0], [{ kind: "text", text: "quick" }]));
    expect(() => apply(doc)).toThrow("Page 1 could not be redacted");
    held.destroy();
  });

  it("applies only on the pages asked for, and the word is gone from the file once every page is done", () => {
    const doc = sample();
    markHits(doc, find(doc, [0, 1, 2, 3, 4, 5], [{ kind: "text", text: "fox" }]));
    expect(apply(doc, [1, 1])).toMatchObject({ applied: 1, pages: [1] });
    expect(marks(doc).map((m) => m.page)).toEqual([0, 2, 3, 4, 5]);
    expect(pageText(doc, 1)).not.toContain("fox");
    expect(pageText(doc, 0)).toContain("fox");
    expect(() => apply(doc, [9])).toThrow("Page 9 is out of range");
    const result = apply(doc);
    expect(result).toMatchObject({ applied: 5, pages: [0, 2, 3, 4, 5] });
    expect(verify(doc, result)).toEqual([]);
    const again = savedWithout(doc, ["fox"]);
    for (let i = 0; i < 6; i++) expect(pageText(again, i)).toContain("brown");
  });

  it("leaves the lines above and below, and the words beside, as they were", () => {
    const doc = built(
      [T(72, 714, "Line one stays whole here."), T(72, 700, "Line two loses SECRETWORD only."), T(72, 686, "Line three stays whole too.")].join("\n"),
    );
    markHits(doc, find(doc, [0], [{ kind: "text", text: "SECRETWORD" }]), { fill: null });
    const result = apply(doc);
    const lines = pageLines(doc, 0).map((l) => l.text.replace(/\s+/g, " ").trim());
    expect(lines).toContain("Line one stays whole here.");
    expect(lines).toContain("Line three stays whole too.");
    expect(lines.join(" ")).toContain("Line two loses");
    expect(lines.join(" ")).toContain("only.");
    expect(verify(doc, result)).toEqual([]);
    savedWithout(doc, ["SECRETWORD", "SECRET"]);
  });

  it("removes text written as hex strings, and the link over it, but not the bookmark that names it", () => {
    const doc = tier1();
    const hits = find(doc, [0], [
      { kind: "text", text: "Visit example.com" },
      { kind: "text", text: "pallet" },
    ]);
    expect(hits.map((h) => h.text)).toEqual(["pallet", "Visit example.com"]);
    markHits(doc, hits);
    const result = apply(doc);
    expect(result).toMatchObject({ applied: 2, pages: [0], alsoRemoved: { comments: 0, links: 1, fields: 0 } });
    const page = (doc.loadPage(0) as MuPDF.PDFPage);
    expect(page.getLinks().map((l) => l.getURI())).toEqual([expect.stringContaining("#page=4")]);
    page.destroy();
    const text = pageText(doc, 0);
    expect(text).not.toContain("Visit");
    expect(text).not.toContain("pallet");
    expect(text).toContain("Go to chapter 4");
    expect(text).toContain("Every");
    expect(text).toContain("is counted when it arrives");
    expect(verify(doc, result)).toEqual([]);

    const traces = tracesOf(doc, ["Visit example.com", "Visit", "Every pallet", "Example website"]);
    // The same sentence is on the other pages, which were not marked.
    expect(traces.inStreams).toEqual(["Every pallet"]);
    // A bookmark quotes the place: apply does not look outside the pages.
    expect(traces.inFile).toEqual(["Every pallet", "Example website"]);
    const again = open(traces.bytes);
    expect(pageText(again, 0)).not.toContain("pallet");
    expect(pageText(again, 1)).toContain("Every pallet");
  });

  it("removes comments, replies, popups and links that touch an area, and counts them", () => {
    const doc = built([T(72, 700, "Alpha SECRETWORD Omega"), T(72, 600, "Elsewhere on the page")].join("\n"));
    const page = (doc.loadPage(0) as MuPDF.PDFPage);
    // Page space: the first line is at about y 80 to 96, the second at 180 to 196.
    const note = page.createAnnotation("Text");
    note.setRect([110, 78, 130, 98]);
    note.setContents("NOTESECRET");
    note.setPopup([300, 60, 500, 160]);
    note.update();
    const reply = page.createAnnotation("Text");
    reply.setRect([400, 400, 420, 420]);
    reply.setContents("REPLYSECRET");
    reply.getObject().put("IRT", note.getObject());
    reply.update();
    const free = page.createAnnotation("FreeText");
    free.setRect([100, 90, 300, 130]);
    free.setContents("FREESECRET");
    free.update();
    const far = page.createAnnotation("FreeText");
    far.setRect([72, 300, 300, 340]);
    far.setContents("FARNOTE");
    far.update();
    const highlight = page.createAnnotation("Highlight");
    highlight.setQuadPoints([[72, 180, 200, 180, 72, 196, 200, 196]]);
    highlight.setContents("HIGHNOTE");
    highlight.update();
    page.createLink([70, 76, 200, 100], "https://secret.example/");
    page.createLink([70, 176, 200, 200], "https://kept.example/");
    page.destroy();

    // What an annotation shows is not page text: find does not see it.
    expect(find(doc, [0], [{ kind: "regex", source: "\\w+SECRET\\b|FARNOTE" }])).toEqual([]);
    markHits(doc, find(doc, [0], [{ kind: "text", text: "SECRETWORD" }]));
    const result = apply(doc);
    expect(result.alsoRemoved).toEqual({ comments: 3, links: 1, fields: 0 });
    const after = (doc.loadPage(0) as MuPDF.PDFPage);
    expect(after.getAnnotations().map((a) => a.getType()).sort()).toEqual(["FreeText", "Highlight"]);
    expect(after.getLinks().map((l) => l.getURI())).toEqual(["https://kept.example/"]);
    after.destroy();
    const kinds = doc.findPage(0).get("Annots").asJS() as { Subtype: string }[];
    expect(kinds.filter((a) => a.Subtype === "Text" || a.Subtype === "Redact")).toEqual([]);
    expect(verify(doc, result)).toEqual([]);

    const traces = tracesOf(doc, ["SECRETWORD", "NOTESECRET", "REPLYSECRET", "FREESECRET", "secret.example", "FARNOTE", "HIGHNOTE", "kept.example"]);
    // The comments away from the area keep their words, in the file and in what they show.
    expect(traces.inFile).toEqual(["FARNOTE", "HIGHNOTE", "kept.example"]);
    expect(traces.inStreams).toEqual(["FARNOTE"]);
  });

  it("reports a comment put over an area afterwards", () => {
    const doc = built(T(72, 700, "Alpha SECRETWORD Omega"));
    markHits(doc, find(doc, [0], [{ kind: "text", text: "SECRETWORD" }]));
    const result = apply(doc);
    expect(verify(doc, result)).toEqual([]);
    const page = (doc.loadPage(0) as MuPDF.PDFPage);
    const note = page.createAnnotation("FreeText");
    note.setRect([110, 78, 230, 98]);
    note.setContents("it said SECRETWORD");
    note.update();
    page.destroy();
    expect(verify(doc, result)).toEqual([{ page: 0, text: "it said SECRETWORD" }]);
  });

  it("removes form field widgets that touch an area, and a field with its last widget", () => {
    const doc = form();
    const page = (doc.loadPage(0) as MuPDF.PDFPage);
    const widgets = page.getWidgets();
    expect(widgets.length).toBe(7);
    const name = widgets.find((w) => w.getName() === "name")!;
    name.setTextValue("FIELDSECRET");
    name.update();
    page.destroy();
    const fieldNames = () => {
      const fields = doc.getTrailer().get("Root", "AcroForm", "Fields");
      return Array.from({ length: fields.length }, (_, i) => fields.get(i).get("T").asString()).sort();
    };
    expect(fieldNames()).toContain("name");
    // Over part of the name field (160,94 to 400,116) and over one of the two "size" buttons (190,278 to 206,294).
    addMarks(doc, [
      { page: 0, quads: [box(300, 100, 450, 110)] },
      { page: 0, quads: [box(185, 275, 210, 297)] },
    ]);
    const result = apply(doc);
    expect(result).toMatchObject({ applied: 2, alsoRemoved: { comments: 0, links: 0, fields: 2 } });
    const after = (doc.loadPage(0) as MuPDF.PDFPage);
    expect(after.getWidgets().map((w) => w.getName()).sort()).toEqual(["agree", "colour", "locked", "notes", "size"]);
    after.destroy();
    expect(fieldNames()).not.toContain("name");
    expect(fieldNames()).toContain("size");
    // The label beside the field was not under the mark.
    expect(pageText(doc, 0)).toContain("Name");
    expect(verify(doc, result)).toEqual([]);
    savedWithout(doc, ["FIELDSECRET"]);
  });

  it("keeps the value of a field that still has a widget elsewhere", () => {
    const doc = new mupdf.PDFDocument();
    addPage(doc, T(72, 700, "Page one"));
    addPage(doc, T(72, 700, "Page two"));
    addFields(doc, 0, [{ type: "text", bounds: [72, 200, 272, 222], props: { name: "client" } }]);
    addFields(doc, 1, [{ type: "text", bounds: [72, 200, 272, 222], props: { name: "client" } }]);
    const page = (doc.loadPage(0) as MuPDF.PDFPage);
    page.getWidgets()[0].setTextValue("SHAREDVALUE");
    page.destroy();
    addMarks(doc, [{ page: 0, quads: [box(60, 190, 300, 230)] }]);
    const result = apply(doc);
    expect(result.alsoRemoved.fields).toBe(1);
    expect((doc.loadPage(0) as MuPDF.PDFPage).getWidgets().length).toBe(0);
    expect((doc.loadPage(1) as MuPDF.PDFPage).getWidgets().map((w) => w.getValue())).toEqual(["SHAREDVALUE"]);
    // Not reached: the field lives on through its other widget.
    expect(tracesOf(doc, ["SHAREDVALUE"]).inFile).toEqual(["SHAREDVALUE"]);
  });

  it("blanks the covered pixels of a picture in the picture itself, and keeps the rest", () => {
    const doc = new mupdf.PDFDocument();
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 100, 100], false);
    const pixels = pixmap.getPixels();
    for (let y = 0; y < 100; y++) for (let x = 0; x < 100; x++) pixels.set(x < 50 ? [255, 0, 0] : [0, 0, 255], (y * 100 + x) * 3);
    const image = doc.addImage(new mupdf.Image(pixmap));
    // The picture is 200 points square: page space 100,192 to 300,392.
    addPage(doc, "q 200 0 0 200 100 400 cm /Im0 Do Q\n" + T(72, 700, "Caption stays"), 0, { XObject: { Im0: image } });
    const before = render(doc, 0);
    expect(before.at(150, 292)).toEqual([255, 0, 0]);
    expect(before.at(250, 292)).toEqual([0, 0, 255]);

    // The left half, and a little more to the left and above and below: no fill, so that the picture itself shows.
    addMarks(doc, [{ page: 0, quads: [box(80, 180, 200, 400)], look: { fill: null } }]);
    const result = apply(doc);
    expect(result.applied).toBe(1);
    const after = render(doc, 0);
    expect(after.at(250, 292)).toEqual([0, 0, 255]);
    expect(after.at(298, 390)).toEqual([0, 0, 255]);
    expect(after.at(150, 292)).not.toEqual([255, 0, 0]);
    expect(pageText(doc, 0)).toContain("Caption stays");

    // In the image data of the saved file: one picture, its left half one flat colour that is not red.
    const again = savedWithout(doc, []);
    const images: Obj[] = [];
    for (let i = 1; i < again.countObjects(); i++) {
      const object = again.newIndirect(i);
      if (object.isStream() && object.get("Subtype").toString() === "/Image") images.push(object);
    }
    console.log("redact: pictures in the saved file:", images.map((o) => o.get("Width").toString() + "x" + o.get("Height").toString() + " " + o.get("ColorSpace").toString() + (o.get("SMask").isNull() ? "" : " with a soft mask")).join("; "));
    const colour = images.filter((o) => o.get("ColorSpace").toString() !== "/DeviceGray");
    expect(colour.length).toBe(1);
    const stored = again.loadImage(colour[0]).toPixmap();
    const n = stored.getNumberOfComponents();
    const data = stored.getPixels();
    const [w, h] = [stored.getWidth(), stored.getHeight()];
    const at = (fx: number, fy: number) => {
      const i = (Math.floor(fy * h) * w + Math.floor(fx * w)) * n;
      return [data[i], data[i + 1], data[i + 2]];
    };
    const blank = at(0.25, 0.5);
    expect(blank).not.toEqual([255, 0, 0]);
    let red = 0;
    let blue = 0;
    for (let i = 0; i < w * h; i++) {
      const [r, g, b] = [data[i * n], data[i * n + 1], data[i * n + 2]];
      if (r > 200 && g < 50 && b < 50) red++;
      if (b > 200 && r < 50 && g < 50) blue++;
    }
    expect(red).toBe(0);
    expect(blue).toBeGreaterThan(w * h * 0.45);
    for (const [fx, fy] of [[0.05, 0.05], [0.45, 0.95], [0.25, 0.25]]) expect(at(fx, fy)).toEqual(blank);
    expect(at(0.75, 0.5)).toEqual([0, 0, 255]);
    console.log("redact: covered picture pixels become", blank.join(","), "in a", w + "x" + h, "picture of", n, "components; drawn on the page as", after.at(150, 292).join(","));
  });

  it("removes line art a mark touches, or only what it covers when asked", () => {
    const make = () => {
      // A rule across the page, and a small square: page space y 292, and 280 to 300.
      const doc = built("2 w 50 500 m 550 500 l S\n0 0 1 rg 240 492 20 20 re f\n" + T(72, 700, "Heading"));
      addMarks(doc, [{ page: 0, quads: [box(200, 250, 300, 350)], look: { fill: null } }]);
      return doc;
    };
    const dark = (rgb: number[]) => rgb[0] < 80 && rgb[1] < 80;
    const touched = make();
    expect(dark(render(touched, 0).at(100, 292))).toBe(true);
    apply(touched);
    expect(render(touched, 0).at(100, 292)).toEqual([255, 255, 255]);
    expect(render(touched, 0).at(250, 285)).toEqual([255, 255, 255]);
    expect(pageText(touched, 0)).toContain("Heading");

    const covered = make();
    apply(covered, undefined, { lineArt: "covered" });
    // The rule is only partly under the mark: it stays, whole, also where the mark was.
    expect(dark(render(covered, 0).at(100, 292))).toBe(true);
    expect(dark(render(covered, 0).at(220, 292))).toBe(true);
    expect(render(covered, 0).at(250, 285)).toEqual([255, 255, 255]);

    const kept = make();
    apply(kept, undefined, { lineArt: "keep" });
    expect(render(kept, 0).at(250, 285)).toEqual([0, 0, 255]);
    expect(() => apply(make(), undefined, { lineArt: "cut" as never })).toThrow("Line art");
    validatePdf(touched.saveToBuffer(REDACTED_SAVE_OPTIONS).asUint8Array().slice());
  });

  it("draws the fill and the overlay words as page content", () => {
    const doc = sample();
    markHits(doc, find(doc, [0], [{ kind: "text", text: "quick brown fox" }]), { overlay: "REDACTED" });
    addMarks(doc, [
      // Over part of the blue box at the foot of the page.
      { page: 0, quads: [box(100, 620, 400, 700)], look: { fill: [0.85, 0.85, 0.85], overlay: "EXEMPT (b)(6)", overlayColor: [0.7, 0, 0], repeat: true } },
      { page: 0, quads: [box(72, 300, 300, 400)], look: { fill: [1, 1, 0.6], overlay: "Withheld – s. 40", overlayColor: [0, 0, 0] } },
      { page: 0, quads: [box(400, 300, 420, 304)], look: { overlay: "Too long to fit in so small an area" } },
      { page: 0, quads: [box(350, 60, 560, 130)], look: { fill: null } },
    ]);
    const result = apply(doc);
    expect(result.applied).toBe(5);
    const lines = pageLines(doc, 0).map((l) => l.text.trim());
    expect(lines).toContain("Withheld – s. 40");
    expect(lines.filter((l) => /^(EXEMPT \(b\)\(6\) ?)+$/.test(l)).length).toBeGreaterThan(2);
    // Ordinary content: no annotation is left to carry any of it.
    expect(doc.findPage(0).get("Annots").length).toBe(0);
    const drawn = render(doc, 0);
    close(drawn.at(102, 622), [217, 217, 217], 2);
    close(drawn.at(74, 302), [255, 255, 153], 2);
    // No fill: the paper shows where the end of the heading was.
    expect(drawn.at(380, 100)).toEqual([255, 255, 255]);
    expect(matchesGolden("redact-overlay", drawn)).toBe(true);
    // The overlay words are not counted as text left behind.
    expect(verify(doc, result)).toEqual([]);
    const traces = tracesOf(doc, []);
    expect(matchesGolden("redact-overlay", render(open(traces.bytes), 0))).toBe(true);
  });

  for (const rotate of [0, 90, 180, 270] as const) {
    for (const cropped of [false, true]) {
      it("redacts the right place on a page turned " + rotate + (cropped ? " with an offset crop box" : ""), () => {
        const doc = built([T(172, 600, "Alpha SECRETWORD Omega"), T(172, 580, "Keep this line"), T(172, 400, "Lower text")].join("\n"), rotate);
        if (cropped) doc.findPage(0).put("CropBox", [100, 150, 500, 700]);
        const hits = find(doc, [0], [{ kind: "text", text: "SECRETWORD" }]);
        expect(hits.length).toBe(1);
        const page = (doc.loadPage(0) as MuPDF.PDFPage);
        const [, , width, height] = page.getBounds();
        expect([width, height]).toEqual(cropped ? (rotate % 180 ? [550, 400] : [400, 550]) : rotate % 180 ? [792, 612] : [612, 792]);
        const theirs = (page.search as unknown as (needle: string) => unknown[][])("SECRETWORD")[0][0] as unknown as number[];
        page.destroy();
        // The same four corners, whichever MuPDF calls the first.
        const corners = (q: readonly number[]) => [0, 2, 4, 6].map((i) => [Math.round(q[i]), Math.round(q[i + 1])].join()).sort();
        expect(corners(hits[0].quads[0])).toEqual(corners(theirs));

        const [id] = markHits(doc, hits, { fill: [1, 0, 0], overlay: "XX", overlayColor: [0, 0, 1] });
        const [mark] = marks(doc);
        expect(mark.id).toBe(id);
        expect(mark.text).toBe("SECRETWORD");
        close(mark.quads[0], hits[0].quads[0], 0.01);
        const q = hits[0].quads[0];
        /** A point in the quad's own frame: 0 to 1 along it and down it. */
        const inside = (along: number, down: number): [number, number] => [
          q[0] + (q[2] - q[0]) * along + (q[4] - q[0]) * down,
          q[1] + (q[3] - q[1]) * along + (q[5] - q[1]) * down,
        ];

        const result = apply(doc);
        expect(result.applied).toBe(1);
        const text = pageText(doc, 0);
        expect(text).not.toContain("SECRET");
        for (const stays of ["Alpha", "Omega", "Keep this line", "Lower text"]) expect(text).toContain(stays);
        const drawn = render(doc, 0);
        // The fill is where the word was, and not above it.
        expect(drawn.at(...inside(0.1, 0.5))).toEqual([255, 0, 0]);
        expect(drawn.at(...inside(0.9, 0.5))).toEqual([255, 0, 0]);
        expect(drawn.at(...inside(0.5, -0.6))).toEqual([255, 255, 255]);
        // Over marked text the overlay runs the way the text did; over a box drawn on the page, the way the page is shown.
        const lines = pageLines(doc, 0);
        close(lines.find((l) => l.text.trim() === "XX")!.dir, lines.find((l) => l.text.includes("Alpha"))!.dir, 0.001);
        const [w, h] = [width, height];
        addMarks(doc, [{ page: 0, quads: [box(w / 2 - 60, h - 40, w / 2 + 60, h - 20)], look: { overlay: "BOXED", fill: [0, 0, 1] } }]);
        apply(doc);
        close(pageLines(doc, 0).find((l) => l.text.trim() === "BOXED")!.dir, [1, 0], 0.001);
        close(render(doc, 0).at(w / 2 - 55, h - 30), [0, 0, 255], 2);
        expect(verify(doc, result)).toEqual([]);
        const again = savedWithout(doc, ["SECRETWORD", "SECRET"]);
        expect(pageText(again, 0)).toContain("Alpha");
      });
    }
  }
});

describe("what apply does not reach", () => {
  /** One or two pages drawing the same form, which holds text; each page has text of its own too. */
  function shared(pages: 1 | 2): Doc {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
    const xobject = doc.addStream(T(72, 500, "Letterhead FORMSECRET Ltd"), {
      Type: doc.newName("XObject"),
      Subtype: doc.newName("Form"),
      BBox: LETTER,
      Resources: { Font: { F1: font } },
    });
    addPage(doc, "/Fm0 Do\n" + T(72, 700, "Page one text"), 0, { XObject: { Fm0: xobject } });
    if (pages === 2) addPage(doc, "/Fm0 Do\n" + T(72, 700, "Page two text"), 0, { XObject: { Fm0: xobject } });
    return doc;
  }

  it("a form drawn on two pages is redacted on the marked page only, and stays in the file", () => {
    const doc = shared(2);
    const hits = find(doc, [0, 1], [{ kind: "text", text: "FORMSECRET" }]);
    expect(hits.map((h) => h.page)).toEqual([0, 1]);
    markHits(doc, [hits[0]]);
    const result = apply(doc);
    expect(result.pages).toEqual([0]);
    expect(pageText(doc, 0)).not.toContain("FORMSECRET");
    expect(pageText(doc, 0)).toContain("Letterhead");
    expect(pageText(doc, 0)).toContain("Ltd");
    // The marked page is clean, and verify says so; the other page still shows the form as it was.
    expect(verify(doc, result)).toEqual([]);
    expect(pageText(doc, 1)).toContain("Letterhead FORMSECRET Ltd");
    const traces = tracesOf(doc, ["FORMSECRET"]);
    expect(traces.inStreams).toEqual(["FORMSECRET"]);
    // Only marking every page that draws it takes it out of the file.
    const all = shared(2);
    markHits(all, find(all, [0, 1], [{ kind: "text", text: "FORMSECRET" }]));
    apply(all);
    savedWithout(all, ["FORMSECRET"]);
  });

  it("a save that keeps unused objects keeps the form's old text; the save for redacted files does not", () => {
    const doc = shared(1);
    markHits(doc, find(doc, [0], [{ kind: "text", text: "FORMSECRET" }]));
    const result = apply(doc);
    expect(verify(doc, result)).toEqual([]);
    expect(pageText(doc, 0)).not.toContain("FORMSECRET");
    const loose = doc.saveToBuffer("").asUint8Array().slice();
    expect(streamsOf(loose).some((s) => holds(s, "FORMSECRET"))).toBe(true);
    savedWithout(doc, ["FORMSECRET"]);
  });

  it("an incremental save keeps the earlier version", () => {
    const original = fixture("sample.pdf");
    const doc = open(original.slice());
    markHits(doc, find(doc, [0], [{ kind: "text", text: "quick brown" }]));
    apply(doc);
    expect(pageText(doc, 0)).not.toContain("quick");
    const incremental = doc.saveToBuffer("incremental").asUint8Array().slice();
    // The file as it was is still the start of the file as saved.
    expect(Buffer.from(incremental.subarray(0, original.length)).equals(Buffer.from(original))).toBe(true);
    expect(incremental.length).toBeGreaterThan(original.length);
  });

  it("text an annotation shows is not page text: it stays unless the annotation touches a mark", () => {
    const doc = built(T(72, 700, "Alpha SECRETWORD Omega"));
    const page = (doc.loadPage(0) as MuPDF.PDFPage);
    const free = page.createAnnotation("FreeText");
    free.setRect([72, 300, 300, 340]);
    free.setContents("SECRETWORD again");
    free.update();
    page.destroy();
    const hits = find(doc, [0], [{ kind: "text", text: "SECRETWORD" }]);
    expect(hits.length).toBe(1);
    markHits(doc, hits);
    const result = apply(doc);
    expect(result.alsoRemoved.comments).toBe(0);
    // Nothing is left in the marked area, yet the word is still in the file, in the comment.
    expect(verify(doc, result)).toEqual([]);
    expect(pageText(doc, 0)).not.toContain("SECRETWORD");
    const traces = tracesOf(doc, ["SECRETWORD"]);
    expect(traces.inStreams).toEqual(["SECRETWORD"]);
    expect(traces.inFile).toEqual(["SECRETWORD"]);
  });
});

describe("timing", () => {
  const corpus = path.resolve(import.meta.dirname, "..", "bench", "corpus", "text-5000.pdf");
  it.skipIf(!fs.existsSync(corpus))("marks 2,000 places and applies them across 500 pages", { timeout: 300_000 }, () => {
    const doc = open(new Uint8Array(fs.readFileSync(corpus)));
    expect(doc.countPages()).toBeGreaterThanOrEqual(500);
    const pages = Array.from({ length: 500 }, (_, i) => i);
    const time = <R>(run: () => R): [R, number] => {
      const start = performance.now();
      const value = run();
      return [value, performance.now() - start];
    };
    // Four to a page at most, so that the 2,000 are spread over all 500 pages.
    const patterns: RedactPattern[] = [
      { kind: "text", text: "production", wholeWord: true },
      { kind: "text", text: "inventory" },
    ];
    const count = (text: string) => (text.match(/\b(production|inventory)\b/g) ?? []).length;
    const before = count(pageText(doc, 0));
    const [hits, findMs] = time(() => pages.flatMap((page) => find(doc, [page], patterns, 4)));
    expect(hits.length).toBe(2000);
    expect(new Set(hits.map((h) => h.page)).size).toBe(500);
    const [ids, markMs] = time(() => markHits(doc, hits, { overlay: "X" }));
    expect(ids.length).toBe(2000);
    const rest = Array.from({ length: doc.countPages() - 500 }, (_, i) => i + 500);
    const [emptyList, emptyMs] = time(() => marks(doc, rest));
    expect(emptyList).toEqual([]);
    const [listed, listMs] = time(() => marks(doc));
    expect(listed.length).toBe(2000);
    expect(listed.every((m) => /^(production|inventory)$/.test(m.text))).toBe(true);
    const [result, applyMs] = time(() => apply(doc));
    expect(result.applied).toBe(2000);
    expect(result.pages.length).toBe(500);
    const [left, verifyMs] = time(() => verify(doc, result));
    expect(left).toEqual([]);
    expect(marks(doc)).toEqual([]);
    const ms = (n: number) => Math.round(n) + " ms";
    console.log(
      "redact timing, 500 of " + doc.countPages() + " pages, 2,000 marks: find " + ms(findMs) + ", markHits " + ms(markMs) +
        ", marks() over the " + rest.length + " pages without marks " + ms(emptyMs) + ", marks() over all pages " + ms(listMs) +
        ", apply " + ms(applyMs) + ", verify " + ms(verifyMs),
    );
    expect(findMs + markMs + listMs + applyMs + verifyMs).toBeLessThan(120_000);
    const [bytes, saveMs] = time(() => doc.saveToBuffer(REDACTED_SAVE_OPTIONS).asUint8Array().slice());
    console.log("redact timing: save with " + REDACTED_SAVE_OPTIONS + " " + ms(saveMs) + ", " + bytes.length + " bytes");
    const again = open(bytes);
    expect(again.countPages()).toBe(doc.countPages());
    expect(count(pageText(again, 0))).toBe(before - 4);
  });
});
