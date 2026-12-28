import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as formEdit from "../src/engine/form-edit";
import type { CertifyLevel, SignatureInfo, SignedChange, SignRequest } from "../src/engine/protect-types";
import { readSection, writeSection } from "../src/engine/revisions";
import { addSignature, allowed, digestInput, embed, locate, signatures, useMupdf } from "../src/engine/sign-prepare";
import type { Rect } from "../src/engine/types";
import { fixture, matchesGolden, mupdf, validatePdf } from "./helpers";

useMupdf(mupdf);
formEdit.useMupdf(mupdf);

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newNull"]>;

const open = (bytes: Uint8Array) => mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");
const join = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const access = (file: Uint8Array) => ({ size: file.length, read: (from: number, to: number) => file.subarray(from, to) });
const items = (o: Obj): Obj[] => (o.isArray() ? Array.from({ length: o.length }, (_, i) => o.get(i)) : []);
const numbers = (o: Obj) => items(o).map((v) => v.asNumber());

/** sample.pdf with a text field named Name on its first page, saved afresh; with packed objects when asked. */
function base(options = ""): Uint8Array {
  const doc = open(fixture("sample.pdf"));
  formEdit.addFields(doc, 0, [{ type: "text", bounds: [72, 440, 272, 464], props: { name: "Name" } }]);
  const bytes = doc.saveToBuffer(options).asUint8Array().slice();
  doc.destroy();
  return bytes;
}

/**
 * The incremental section for a change, made as the engine makes it: MuPDF
 * is kept from copying the file into its save, and the section it writes is
 * taken apart and written again for its place after the file.
 */
function step(file: Uint8Array, change: (doc: Doc) => void): Uint8Array {
  let withhold = false;
  const stream = new mupdf.Stream({
    fileSize: () => file.length,
    read(memory, offset, length, at) {
      if (withhold && at === 0) return 0;
      const n = Math.max(0, Math.min(length, file.length - at));
      memory.set(file.subarray(at, at + n), offset);
      return n;
    },
    close() {},
  });
  const doc = mupdf.Document.openDocument(stream, "application/pdf").asPDF()!;
  change(doc);
  withhold = true;
  const changes = doc.saveToBuffer("incremental").asUint8Array().slice();
  doc.destroy();
  const section = readSection(changes);
  return writeSection([section], file.length, section.prev).bytes;
}

const after = (file: Uint8Array, change: (doc: Doc) => void) => join(file, step(file, change));

/** A DER SEQUENCE around random bytes; it ends in zeros, which are part of it. */
function der(length = 300): Uint8Array {
  const out = new Uint8Array(4 + length);
  out.set([0x30, 0x82, length >> 8, length & 255]);
  for (let i = 4; i < out.length - 3; i++) out[i] = Math.floor(Math.random() * 256);
  return out;
}

const LOOK = { showName: true, showDate: true, showReason: true, showLocation: true, showLabels: true };
const request = (where: SignRequest["where"], more: Partial<SignRequest> = {}): SignRequest => ({
  where,
  signer: "Ada Lovelace",
  reason: "I approve this document",
  location: "London",
  contact: "ada@example.com",
  look: LOOK,
  date: "2026-12-23T16:40:00+01:00",
  ...more,
});

/** Prepare, write the section, find the room and put a signature in it. */
function sign(file: Uint8Array, asked: SignRequest, signature: Uint8Array | ((covered: Uint8Array) => Uint8Array) = der()) {
  let made!: { fieldName: string; marker: string };
  const section = step(file, (doc) => {
    made = addSignature(doc, asked);
  });
  const found = locate(section, made.marker, file.length);
  const unsigned = join(file, found.patched);
  const blob = typeof signature === "function" ? signature(digestInput(unsigned, found.byteRange)) : signature;
  return { ...made, ...found, section, unsigned, signature: blob, file: embed(unsigned, found.contents, blob) };
}

function read(file: Uint8Array): SignatureInfo[] {
  const doc = open(file);
  try {
    return signatures(doc, access(file));
  } finally {
    doc.destroy();
  }
}

function render(doc: Doc, index: number, scale = 1.5) {
  const page = doc.loadPage(index);
  const pixmap = page.toPixmap([scale, 0, 0, scale, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
  const [width, height, stride, n] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getStride(), pixmap.getNumberOfComponents()];
  const from = pixmap.getPixels();
  const rgba = new Uint8Array(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let c = 0; c < 3; c++) rgba[(y * width + x) * 4 + c] = from[y * stride + x * n + c];
  pixmap.destroy();
  page.destroy();
  return { width, height, pixels: rgba.buffer };
}

/** How much ink a picture has in an area given in page space. */
function ink(picture: ReturnType<typeof render>, area: Rect, scale = 1.5): number {
  const rgba = new Uint8Array(picture.pixels);
  let dark = 0;
  for (let y = Math.floor(area[1] * scale); y < Math.min(picture.height, area[3] * scale); y++) {
    for (let x = Math.floor(area[0] * scale); x < Math.min(picture.width, area[2] * scale); x++) if (rgba[(y * picture.width + x) * 4] < 128) dark++;
  }
  return dark;
}

/** A picture of a scrawl with nothing behind it, as a PNG. */
function scrawl(): Uint8Array {
  const [w, h] = [160, 60];
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], true);
  const pixels = pixmap.getPixels();
  pixels.fill(0);
  for (let x = 4; x < w - 4; x++) {
    const y = Math.round(h / 2 + Math.sin(x / 9) * 20 * Math.cos(x / 40));
    for (let d = -1; d <= 1; d++) pixels.set([20, 40, 160, 255], ((y + d) * w + x) * 4);
  }
  const png = pixmap.asPNG().slice();
  pixmap.destroy();
  return png;
}

const fillName = (value: string) => (doc: Doc) => {
  const page = doc.loadPage(0);
  const widget = page.getWidgets().find((w) => w.getName() === "Name")!;
  widget.setTextValue(value);
  widget.update();
};
const addNote = (doc: Doc) => {
  const page = doc.loadPage(1);
  const note = page.createAnnotation("Text");
  note.setRect([100, 100, 120, 120]);
  note.setContents("Is this right?");
  note.update();
};
const signAgain = (doc: Doc) => void addSignature(doc, request({ page: 2, bounds: [300, 200, 500, 260] }, { signer: "Grace Hopper" }));
const dropPage = (doc: Doc) => doc.deletePage(3);

describe("making a document ready to be signed", () => {
  it("adds a signature field with what the signature dictionary needs", () => {
    const doc = open(base());
    const made = addSignature(doc, request({ page: 0, bounds: [72, 300, 300, 370] }));
    expect(made.fieldName).toBe("Signature1");
    expect(made.marker).toMatch(/^[1-9]\d{31}$/);
    const [field] = formEdit.formFields(doc, 0).filter((f) => f.type === "signature");
    expect(field.name).toBe("Signature1");
    expect(field.bounds).toEqual([72, 300, 300, 370]);
    const widget = doc.newIndirect(field.id);
    expect(widget.get("F").asNumber()).toBe(4 | 128);
    expect(widget.get("AP", "N").isStream()).toBe(true);
    const value = widget.get("V");
    expect(value.isIndirect()).toBe(true);
    expect(value.get("Type").asName()).toBe("Sig");
    expect(value.get("Filter").asName()).toBe("Adobe.PPKLite");
    expect(value.get("SubFilter").asName()).toBe("ETSI.CAdES.detached");
    expect(value.get("Name").asString()).toBe("Ada Lovelace");
    expect(value.get("M").asString()).toBe("D:20261223164000+01'00'");
    expect(value.get("Reason").asString()).toBe("I approve this document");
    expect(value.get("Location").asString()).toBe("London");
    expect(value.get("ContactInfo").asString()).toBe("ada@example.com");
    expect(value.get("Prop_Build", "App", "Name").asName()).toBe("PdfEditor");
    expect(value.get("Reference").isNull()).toBe(true);
    const room = value.get("Contents").asByteString();
    expect(room.length).toBe(16384);
    expect(Buffer.from(room.subarray(0, 16)).toString("hex")).toBe(made.marker);
    expect(room.subarray(16).every((b) => b === 0)).toBe(true);
    expect(doc.getTrailer().get("Root", "AcroForm", "SigFlags").asNumber()).toBe(3);
    expect(doc.getTrailer().get("Root", "Perms").isNull()).toBe(true);

    const text = latin1(widget.get("AP", "N").readStream().asUint8Array());
    const shown = [...text.matchAll(/<([0-9a-f]+)> Tj/g)].map((m) => Buffer.from(m[1], "hex").toString("latin1")).join(" ");
    expect(shown).toBe("Digitally signed by Ada Lovelace Date: 2026.12.23 16:40:00 +01'00' Reason: I approve this document Location: London");
    const size = Number(/\/Helv ([\d.]+) Tf/.exec(text)![1]);
    expect(size).toBeGreaterThanOrEqual(4);
    expect(size).toBeLessThanOrEqual(12);
    doc.destroy();
  });

  it("puts the signature where asked, on any page, and sizes its text to the box", () => {
    const places: [number, Rect][] = [[0, [20, 20, 140, 50]], [2, [300, 200, 560, 320]], [5, [100, 730, 500, 746]]];
    for (const [page, bounds] of places) {
      const doc = open(base());
      const before = render(doc, page);
      expect(ink(before, bounds)).toBe(0);
      const made = addSignature(doc, request({ page, bounds }, { reserve: 4096 }));
      const field = formEdit.formFields(doc, page).find((f) => f.name === made.fieldName)!;
      expect(field.bounds).toEqual(bounds);
      const box = numbers(doc.newIndirect(field.id).get("AP", "N", "BBox"));
      expect(box).toEqual([0, 0, bounds[2] - bounds[0], bounds[3] - bounds[1]]);
      expect(doc.newIndirect(field.id).get("V", "Contents").asByteString().length).toBe(4096);
      const picture = render(doc, page);
      expect(ink(picture, bounds), "ink in the box on page " + page).toBeGreaterThan(50);
      // Nothing is drawn outside the box.
      expect(ink(picture, [0, 0, 800, 800]) - ink(picture, bounds)).toBe(ink(before, [0, 0, 800, 800]));
      doc.destroy();
    }
    // A small box gets small text, a large one text no larger than 12 pt.
    const sizeIn = (bounds: Rect) => {
      const doc = open(base());
      addSignature(doc, request({ page: 0, bounds }));
      const id = formEdit.formFields(doc, 0).find((f) => f.type === "signature")!.id;
      return Number(/\/Helv ([\d.]+) Tf/.exec(latin1(doc.newIndirect(id).get("AP", "N").readStream().asUint8Array()))![1]);
    };
    expect(sizeIn([20, 20, 140, 50])).toBeLessThan(8);
    expect(sizeIn([20, 20, 500, 400])).toBe(12);
    expect(sizeIn([20, 20, 60, 30])).toBe(4);
  });

  it("shows the signature upright on a page turned a quarter", () => {
    const turned = open(fixture("sample.pdf"));
    turned.findPage(1).put("Rotate", 90);
    const file = turned.saveToBuffer("").asUint8Array().slice();
    const doc = open(file);
    const bounds: Rect = [100, 80, 400, 160];
    const made = addSignature(doc, request({ page: 1, bounds }, { look: { ...LOOK, image: scrawl() } }));
    const field = formEdit.formFields(doc, 1).find((f) => f.name === made.fieldName)!;
    expect(field.bounds).toEqual(bounds);
    expect(field.rotation).toBe(0);
    const form = doc.newIndirect(field.id).get("AP", "N");
    // The box as the reader sees it, 300 by 80, laid on a widget that is 80 by 300 in the page's own coordinates.
    expect(numbers(form.get("BBox"))).toEqual([0, 0, 300, 80]);
    expect(numbers(form.get("Matrix"))).toEqual([0, 1, -1, 0, 80, 0]);
    const picture = render(doc, 1);
    expect(ink(picture, bounds)).toBeGreaterThan(100);
    // The picture is at the left as shown and the words at the right.
    expect(ink(picture, [100, 80, 250, 160])).toBeGreaterThan(20);
    expect(ink(picture, [250, 80, 400, 160])).toBeGreaterThan(100);
    expect(matchesGolden("sign-turned-page", picture)).toBe(true);
    doc.destroy();
  });

  it("looks as expected with a picture and without", () => {
    const doc = open(base());
    addSignature(doc, request({ page: 0, bounds: [60, 280, 330, 360] }, { look: { ...LOOK, image: scrawl() } }));
    expect(matchesGolden("sign-with-picture", render(doc, 0))).toBe(true);
    doc.destroy();
    const plain = open(base());
    addSignature(plain, request({ page: 0, bounds: [60, 280, 330, 360] }));
    expect(matchesGolden("sign-words-only", render(plain, 0))).toBe(true);
    plain.destroy();
    // The picture alone, and nothing at all.
    const alone = open(base());
    const off = { showName: false, showDate: false, showReason: false, showLocation: false, showLabels: false };
    addSignature(alone, request({ page: 0, bounds: [60, 280, 330, 360] }, { look: { ...off, image: scrawl() } }));
    const id = formEdit.formFields(alone, 0).find((f) => f.type === "signature")!.id;
    const text = latin1(alone.newIndirect(id).get("AP", "N").readStream().asUint8Array());
    expect(text).toContain("/Img Do");
    expect(text).not.toContain("Tj");
    expect(() => addSignature(alone, request({ page: 1, bounds: [60, 280, 330, 360] }, { look: { ...off, image: new Uint8Array([1, 2, 3]) } }))).toThrow(/cannot read the signature image/);
    alone.destroy();
  });

  it("writes ? for characters Helvetica does not have, and keeps them in the dictionary", () => {
    const doc = open(base());
    const signer = "Zoë Ωmega €";
    addSignature(doc, request({ page: 0, bounds: [60, 280, 330, 360] }, { signer, look: { ...LOOK, showLabels: false, showDate: false, showReason: false, showLocation: false } }));
    const widget = doc.newIndirect(formEdit.formFields(doc, 0).find((f) => f.type === "signature")!.id);
    const text = latin1(widget.get("AP", "N").readStream().asUint8Array());
    expect(text).toContain("<5a6feb203f6d6567612080> Tj");
    expect(widget.get("V", "Name").asString()).toBe(signer);
    doc.destroy();
  });

  it("makes a signature that shows nothing", () => {
    const doc = open(base());
    const made = addSignature(doc, request({ page: 4, bounds: null }));
    const widget = items(doc.findPage(4).get("Annots")).find((a) => a.get("T").asString() === made.fieldName)!;
    expect(numbers(widget.get("Rect"))).toEqual([0, 0, 0, 0]);
    // Print and Locked, and neither Hidden nor NoView.
    expect(widget.get("F").asNumber()).toBe(132);
    expect(numbers(widget.get("AP", "N", "BBox"))).toEqual([0, 0, 0, 0]);
    expect(widget.get("AP", "N").readStream().getLength()).toBe(0);
    expect(widget.get("V", "Type").asName()).toBe("Sig");
    const file = sign(base(), request({ page: 4, bounds: null })).file;
    validatePdf(file);
    expect(read(file)[0]).toMatchObject({ page: 4, bounds: null, fieldName: "Signature1", coversWholeFile: true });
    doc.destroy();
  });

  it("signs an empty signature field that is there, and no other field", () => {
    const doc = open(base());
    const [id] = formEdit.addFields(doc, 1, [{ type: "signature", bounds: [72, 100, 272, 160], props: { name: "approval.manager" } }]);
    const nameId = formEdit.formFields(doc, 0).find((f) => f.name === "Name")!.id;
    expect(() => addSignature(doc, request({ page: 0, field: nameId }))).toThrow('"Name" is not a signature field.');
    expect(() => addSignature(doc, request({ page: 1, field: 99999 }))).toThrow("That form field does not exist now");
    const made = addSignature(doc, request({ page: 1, field: id }));
    expect(made.fieldName).toBe("approval.manager");
    expect(formEdit.allFields(doc).filter((f) => f.type === "signature")).toHaveLength(1);
    expect(doc.newIndirect(id).get("V", "Type").asName()).toBe("Sig");
    expect(doc.newIndirect(id).get("F").asNumber() & 132).toBe(132);
    expect(() => addSignature(doc, request({ page: 1, field: id }))).toThrow('The signature field "approval.manager" already has a signature.');
    doc.destroy();
  });

  it("checks what it is asked before it changes anything", () => {
    const doc = open(base());
    const before = doc.countObjects();
    const where = { page: 0, bounds: [60, 280, 330, 360] as Rect };
    expect(() => addSignature(doc, request({ page: 9, bounds: null }))).toThrow("Page 9 is out of range");
    expect(() => addSignature(doc, request(where, { signer: " " }))).toThrow(/signer's name/);
    expect(() => addSignature(doc, request(where, { date: "yesterday" }))).toThrow(/signature time/);
    expect(() => addSignature(doc, request(where, { reserve: 10 }))).toThrow(/space for the signature/);
    expect(() => addSignature(doc, request({ page: 0, bounds: [10, 10, 10, 40] }))).toThrow(/must have an area/);
    expect(doc.countObjects()).toBe(before);
    expect(formEdit.allFields(doc).map((f) => f.name)).toEqual(["Name"]);
    doc.destroy();
  });

  it("certifies with the level asked, and only as the first signature", () => {
    const levels: CertifyLevel[] = ["no-changes", "form-filling", "form-filling-and-comments"];
    levels.forEach((certify, i) => {
      const doc = open(base());
      addSignature(doc, request({ page: 0, bounds: null }, { certify }));
      const value = doc.newIndirect(formEdit.formFields(doc, 0).find((f) => f.type === "signature")!.id).get("V");
      const reference = value.get("Reference", 0);
      expect(reference.get("Type").asName()).toBe("SigRef");
      expect(reference.get("TransformMethod").asName()).toBe("DocMDP");
      expect(reference.get("TransformParams", "Type").asName()).toBe("TransformParams");
      expect(reference.get("TransformParams", "P").asNumber()).toBe(i + 1);
      expect(reference.get("TransformParams", "V").asName()).toBe("1.2");
      expect(doc.getTrailer().get("Root", "Perms", "DocMDP").asIndirect()).toBe(value.asIndirect());
      expect(() => addSignature(doc, request({ page: 0, bounds: null }, { certify }))).toThrow(/Only the first signature of a document can certify it/);
      if (certify === "no-changes") expect(() => addSignature(doc, request({ page: 0, bounds: null }))).toThrow(/lets no changes occur/);
      else addSignature(doc, request({ page: 0, bounds: null }));
      doc.destroy();
    });
  });

  it("locks the fields a signature field's lock names", () => {
    const doc = open(base());
    const [id] = formEdit.addFields(doc, 1, [{ type: "signature", bounds: [72, 100, 272, 160], props: { name: "Seal" } }]);
    const lock = doc.newDictionary();
    lock.put("Type", doc.newName("SigFieldLock"));
    lock.put("Action", doc.newName("Include"));
    const named = doc.newArray();
    named.push(doc.newString("Name"));
    lock.put("Fields", named);
    doc.newIndirect(id).put("Lock", lock);
    addSignature(doc, request({ page: 1, field: id }));
    const reference = doc.newIndirect(id).get("V", "Reference", 0);
    expect(reference.get("TransformMethod").asName()).toBe("FieldMDP");
    expect(reference.get("TransformParams", "Action").asName()).toBe("Include");
    expect(reference.get("TransformParams", "Fields", 0).asString()).toBe("Name");
    expect(reference.get("Data").asIndirect()).toBe(doc.getTrailer().get("Root").asIndirect());
    expect(formEdit.formFields(doc, 0).find((f) => f.name === "Name")!.readOnly).toBe(true);
    expect(formEdit.formFields(doc, 1).find((f) => f.name === "Seal")!.readOnly).toBe(false);
    doc.destroy();
  });
});

describe("the room for the signature in the bytes written", () => {
  for (const [style, options] of [["an object table", ""], ["packed objects and an index stream", "compress=yes,objstms=yes"]] as const) {
    it("is found, filled in and read back, in a file with " + style, () => {
      const original = base(options);
      expect(latin1(original).includes("/ObjStm")).toBe(options !== "");
      const signed = sign(original, request({ page: 0, bounds: [72, 300, 300, 370] }));
      const { section, patched, byteRange, contents, unsigned, file } = signed;

      // The signature dictionary is an object of its own, written plainly.
      expect(latin1(section)).not.toContain("/ObjStm");
      expect(latin1(section)).toContain("/ByteRange[0 1111111111 1111111111 1111111111]/Contents<" + signed.marker + "0000");
      // No byte has moved: only the byte range and the marker differ.
      expect(patched.length).toBe(section.length);
      expect(unsigned.length).toBe(original.length + section.length);
      expect(file.length).toBe(unsigned.length);
      const differing = Array.from(section.keys()).filter((i) => section[i] !== patched[i]);
      expect(differing.length).toBeGreaterThan(0);
      expect(differing.length).toBeLessThanOrEqual(34 + 32);
      expect(contents.length).toBe(2 * 16384);
      expect(byteRange[0]).toBe(0);
      expect(byteRange[1]).toBe(contents.offset - 1);
      expect(byteRange[2]).toBe(contents.offset + contents.length + 1);
      expect(byteRange[2] + byteRange[3]).toBe(file.length);
      expect(contents.offset).toBeGreaterThan(original.length);
      expect(String.fromCharCode(unsigned[byteRange[1]], unsigned[byteRange[2] - 1])).toBe("<>");
      expect(latin1(unsigned.subarray(contents.offset, contents.offset + contents.length))).toMatch(/^0+$/);
      const written = new RegExp("/ByteRange\\[0 " + byteRange[1] + " " + byteRange[2] + " " + byteRange[3] + " +\\]/Contents<").exec(latin1(unsigned));
      expect(written, "the byte range as written").not.toBeNull();
      expect(written![0].length).toBe("/ByteRange[0 1111111111 1111111111 1111111111]/Contents<".length);

      // What the signature covers is the file without the gap, before and after the signature is put in.
      const covered = digestInput(file, byteRange);
      expect(covered.length).toBe(file.length - contents.length - 2);
      expect(Buffer.from(covered).equals(Buffer.concat([file.subarray(0, contents.offset - 1), file.subarray(contents.offset + contents.length + 1)]))).toBe(true);
      expect(Buffer.from(covered).equals(Buffer.from(digestInput(unsigned, byteRange)))).toBe(true);
      expect(latin1(file.subarray(contents.offset, contents.offset + 2 * signed.signature.length))).toBe(Buffer.from(signed.signature).toString("hex").toUpperCase());

      // The file is sound, and says what was put in.
      expect(validatePdf(file).pages).toBe(6);
      const doc = open(file);
      expect(doc.wasRepaired()).toBe(false);
      doc.destroy();
      const found = read(file);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({
        page: 0,
        fieldName: "Signature1",
        bounds: [72, 300, 300, 370],
        signer: "Ada Lovelace",
        reason: "I approve this document",
        location: "London",
        contact: "ada@example.com",
        date: "2026-12-23T16:40:00+01:00",
        subFilter: "ETSI.CAdES.detached",
        byteRange,
        certify: null,
        coversWholeFile: true,
        changesAfter: [],
      });
      expect(Buffer.from(found[0].contents).equals(Buffer.from(signed.signature))).toBe(true);
      expect(allowed(found[0])).toEqual({ ok: true, why: "The signature covers the whole file. There are no later changes." });
      // Before the signature is put in, the room reads as no signature.
      expect(read(unsigned)[0].contents.length).toBe(0);
    });
  }

  it("is found in what MuPDF itself appends to a file", () => {
    const original = base();
    const doc = open(original);
    const made = addSignature(doc, request({ page: 0, bounds: null }, { reserve: 2048 }));
    const whole = doc.saveToBuffer("incremental").asUint8Array().slice();
    doc.destroy();
    expect(Buffer.from(whole.subarray(0, original.length)).equals(Buffer.from(original))).toBe(true);
    const found = locate(whole.subarray(original.length), made.marker, original.length);
    const blob = der(1000);
    const file = embed(join(original, found.patched), found.contents, blob);
    validatePdf(file);
    const [info] = read(file);
    expect(info.byteRange).toEqual(found.byteRange);
    expect(info.coversWholeFile).toBe(true);
    expect(Buffer.from(info.contents).equals(Buffer.from(blob))).toBe(true);
  });

  it("is not found when it is not there, is there twice, or is packed away", () => {
    const original = base();
    const signed = sign(original, request({ page: 0, bounds: null }));
    expect(() => locate(signed.section, "1".repeat(32), original.length)).toThrow("The program cannot find the space for the signature in the written bytes.");
    expect(() => locate(join(signed.section, signed.section), signed.marker, original.length)).toThrow(/more than once/);
    expect(() => locate(signed.section, "not a marker", original.length)).toThrow(/not a marker/);
    // The marker is used up: the same section cannot be located twice.
    expect(() => locate(signed.patched, signed.marker, original.length)).toThrow(/cannot find the space/);

    // A full save with object streams packs the signature dictionary where it cannot be written to.
    const doc = open(original);
    const made = addSignature(doc, request({ page: 0, bounds: null }));
    const packed = doc.saveToBuffer("garbage=4,compress=yes,objstms=yes").asUint8Array().slice();
    doc.destroy();
    expect(() => locate(packed, made.marker, 0)).toThrow(/contain an object stream/);
  });

  it("takes a signature only if it fits", () => {
    const signed = sign(base(), request({ page: 0, bounds: null }, { reserve: 512 }), der(508));
    expect(read(signed.file)[0].contents.length).toBe(512);
    expect(() => embed(signed.unsigned, signed.contents, new Uint8Array(513))).toThrow("The signature is too large. It is 513 bytes, and the space is 512 bytes.");
    expect(() => embed(signed.unsigned, { offset: signed.contents.offset + 1, length: signed.contents.length }, der(10))).toThrow(/does not have space for a signature at that position/);
    expect(() => digestInput(signed.file, [0, 10, 5, signed.file.length])).toThrow(/is not inside the file/);
  });
});

describe("reading signatures back", () => {
  const where = { page: 0, bounds: [72, 300, 300, 370] as Rect };
  const changesAfter = (file: Uint8Array, index = 0) => read(file)[index].changesAfter;

  it("tells what was done after a signature, each kind apart", () => {
    const signed = sign(base(), request(where)).file;

    const filled = after(signed, fillName("Ada"));
    validatePdf(filled);
    expect(read(filled)[0]).toMatchObject({ coversWholeFile: false, changesAfter: [{ kind: "form", fields: ["Name"] }] });

    const noted = after(signed, addNote);
    expect(changesAfter(noted)).toEqual([{ kind: "comments", count: 1 }]);

    const twice = after(signed, signAgain);
    expect(changesAfter(twice)).toEqual([{ kind: "signature", fieldName: "Signature2" }]);

    const shorter = after(signed, dropPage);
    const pages = changesAfter(shorter);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({ kind: "pages" });
    expect((pages[0] as { detail: string }).detail).toBe("the number of pages changed from 6 to 5, page 4 of the signed document was removed or replaced");

    // All of them, one after another.
    const all = after(after(after(after(signed, fillName("Ada")), addNote), signAgain), dropPage);
    validatePdf(all);
    expect(changesAfter(all).map((c) => c.kind)).toEqual(["signature", "form", "comments", "pages"]);
  });

  it("tells changed page content, a changed comment and a changed catalog", () => {
    const noted = after(sign(base(), request(where)).file, addNote);
    const signed = sign(noted, request({ page: 2, bounds: null }, { signer: "Grace Hopper" })).file;
    expect(read(signed).map((s) => [s.signer, s.coversWholeFile, s.changesAfter])).toEqual([
      ["Ada Lovelace", false, [{ kind: "signature", fieldName: "Signature2" }, { kind: "comments", count: 1 }]],
      ["Grace Hopper", true, []],
    ]);

    // New content on a page: a stream of its own, added to the page's list.
    const drawn = after(signed, (doc) => {
      const page = doc.findPage(2);
      const list = doc.newArray();
      list.push(page.get("Contents"));
      list.push(doc.addStream("0 0 50 50 re f", {}));
      page.put("Contents", list);
    });
    validatePdf(drawn);
    expect(changesAfter(drawn, 1)).toEqual([{ kind: "pages", detail: "the content of page 3 changed" }]);

    // The content stream itself written again, the page left as it is.
    const rewritten = after(signed, (doc) => {
      const contents = doc.findPage(4).get("Contents");
      (contents.isArray() ? contents.get(0) : contents).writeStream("0 0 50 50 re f");
    });
    expect(changesAfter(rewritten, 1)).toEqual([{ kind: "pages", detail: "the objects on page 5 changed" }]);

    // A comment changed, and one removed.
    const reworded = after(signed, (doc) => {
      const page = doc.loadPage(1);
      const note = page.getAnnotations()[0];
      note.setContents("It is right.");
      note.update();
    });
    expect(changesAfter(reworded, 1)).toEqual([{ kind: "comments", count: 1 }]);
    const cleared = after(signed, (doc) => {
      const page = doc.loadPage(1);
      page.deleteAnnotation(page.getAnnotations()[0]);
    });
    expect(changesAfter(cleared, 1)).toEqual([{ kind: "comments", count: 1 }]);

    // Something else in the catalog.
    const scripted = after(signed, (doc) => {
      const action = doc.newDictionary();
      action.put("S", doc.newName("JavaScript"));
      action.put("JS", doc.newString("app.alert('hello')"));
      doc.getTrailer().get("Root").put("OpenAction", action);
    });
    const other = changesAfter(scripted, 1);
    expect(other).toEqual([{ kind: "other", detail: "the open action (OpenAction)" }]);
    expect(allowed(read(scripted)[1]).ok).toBe(false);

    // A field added after signing is not filling in.
    const grown = after(signed, (doc) => void formEdit.addFields(doc, 0, [{ type: "text", bounds: [72, 500, 272, 524], props: { name: "Extra" } }]));
    expect(changesAfter(grown, 1)).toEqual([{ kind: "other", detail: "new form fields: Extra" }]);
  });

  it("finds changes in a file that keeps its objects packed", () => {
    const signed = sign(base("compress=yes,objstms=yes"), request(where)).file;
    const all = after(after(signed, fillName("Ada")), addNote);
    validatePdf(all);
    expect(changesAfter(all)).toEqual([{ kind: "form", fields: ["Name"] }, { kind: "comments", count: 1 }]);
    // And when the later sections are as MuPDF appends them itself.
    const doc = open(signed);
    dropPage(doc);
    const direct = doc.saveToBuffer("incremental").asUint8Array().slice();
    doc.destroy();
    expect(changesAfter(direct).map((c) => c.kind)).toEqual(["pages"]);
  });

  it("says whether those changes are permitted, for an ordinary signature and each way of certifying", () => {
    const kinds = { form: fillName("Ada"), comments: addNote, signature: signAgain, pages: dropPage };
    const expected: Record<string, Record<keyof typeof kinds, boolean>> = {
      ordinary: { form: true, comments: true, signature: true, pages: false },
      "no-changes": { form: false, comments: false, signature: false, pages: false },
      "form-filling": { form: true, comments: false, signature: true, pages: false },
      "form-filling-and-comments": { form: true, comments: true, signature: true, pages: false },
    };
    for (const [level, wanted] of Object.entries(expected)) {
      const certify = level === "ordinary" ? undefined : (level as CertifyLevel);
      const signed = sign(base(), request(where, { certify })).file;
      expect(read(signed)[0].certify).toBe(certify ?? null);
      for (const kind of Object.keys(kinds) as (keyof typeof kinds)[]) {
        if (kind === "signature" && level === "no-changes") {
          // Such a document will not be made ready for another signature here.
          expect(() => step(signed, kinds[kind])).toThrow(/lets no changes occur/);
          const info = { ...read(signed)[0], coversWholeFile: false, changesAfter: [{ kind: "signature", fieldName: "Signature2" }] as SignedChange[] };
          expect(allowed(info).ok).toBe(false);
          continue;
        }
        const [info] = read(after(signed, kinds[kind]));
        expect(info.changesAfter.map((c) => c.kind), level + ", " + kind).toEqual([kind]);
        const verdict = allowed(info);
        expect(verdict.ok, level + ", " + kind + ": " + verdict.why).toBe(wanted[kind]);
        expect(verdict.why.length).toBeGreaterThan(20);
      }
    }
    const signed = sign(base(), request(where, { certify: "form-filling" })).file;
    expect(allowed(read(after(signed, addNote))[0]).why).toBe(
      "The signature does not let these changes occur: 1 new, changed or deleted comment. This signature certifies the document and lets users only fill in forms and sign.",
    );
    expect(allowed(read(after(signed, fillName("Ada")))[0]).why).toBe(
      "Later changes: new form field values (Name). The signature lets these changes occur, because this signature certifies the document and lets users only fill in forms and sign.",
    );
    // Validation information and the document's properties say nothing new about the document.
    const info = read(signed)[0];
    expect(allowed({ ...info, changesAfter: [{ kind: "other", detail: "validation information (DSS)" }] }).ok).toBe(true);
    expect(allowed({ ...info, changesAfter: [{ kind: "other", detail: "bookmarks (Outlines)" }] }).ok).toBe(false);
  });

  it("lists document timestamps, and reads the signature's own length", () => {
    const signed = sign(base(), request(where)).file;
    // A timestamp as another program would add it: BER with lengths that are not given, ending in zeros that are part of it.
    const token = new Uint8Array([0x30, 0x80, 0x04, 0x03, 1, 0, 0, 0x30, 0x80, 0x02, 0x01, 0, 0, 0, 0, 0]);
    let marker = "";
    const section = step(signed, (doc) => {
      marker = addSignature(doc, request({ page: 0, bounds: null }, { reserve: 256 })).marker;
      const value = doc.newIndirect(formEdit.formFields(doc, 0).find((f) => f.name === "Signature2")!.id).get("V");
      value.put("Type", doc.newName("DocTimeStamp"));
      value.put("SubFilter", doc.newName("ETSI.RFC3161"));
      for (const key of ["Name", "M", "Reason", "Location", "ContactInfo"]) value.delete(key);
    });
    const found = locate(section, marker, signed.length);
    const file = embed(join(signed, found.patched), found.contents, token);
    validatePdf(file);
    const [first, stamp] = read(file);
    expect(first).toMatchObject({ subFilter: "ETSI.CAdES.detached", coversWholeFile: false, changesAfter: [{ kind: "signature", fieldName: "Signature2" }] });
    expect(stamp).toMatchObject({ subFilter: "ETSI.RFC3161", fieldName: "Signature2", page: 0, bounds: null, coversWholeFile: true, certify: null });
    expect(stamp.signer).toBeUndefined();
    expect(stamp.date).toBeUndefined();
    expect(Array.from(stamp.contents)).toEqual(Array.from(token));
  });

  it("is quick in a file of 5,000 pages", () => {
    const doc = new mupdf.PDFDocument();
    for (let i = 0; i < 5000; i++) doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, {}, "0 0 10 10 re f"));
    formEdit.addFields(doc, 0, [{ type: "text", bounds: [72, 440, 272, 464], props: { name: "Name" } }]);
    const original = doc.saveToBuffer("").asUint8Array().slice();
    doc.destroy();
    const signed = sign(original, request({ page: 4999, bounds: [72, 300, 300, 370] })).file;
    const changed = after(after(signed, fillName("Ada")), addNote);
    const now = open(changed);
    const started = performance.now();
    const [info] = signatures(now, access(changed));
    const took = performance.now() - started;
    now.destroy();
    expect(info).toMatchObject({ page: 4999, changesAfter: [{ kind: "form", fields: ["Name"] }, { kind: "comments", count: 1 }] });
    console.info("signatures() on 5,000 pages with changes after the signature: " + Math.round(took) + " ms");
    expect(took).toBeLessThan(5000);
  });
});

/** OpenSSL's program, from the PATH or where Git for Windows keeps it; null when there is none. */
function findOpenssl(): string | null {
  const git = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")]
    .filter((dir): dir is string => !!dir)
    .flatMap((dir) => [path.join(dir, "Git", "mingw64", "bin", "openssl.exe"), path.join(dir, "Git", "usr", "bin", "openssl.exe")]);
  return ["openssl", ...git].find((exe) => spawnSync(exe, ["version"]).status === 0) ?? null;
}
const openssl = findOpenssl();

describe("a real signature", () => {
  it.skipIf(!openssl)("made by OpenSSL over the byte range verifies once it is in the file", () => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "pdfed-sign-"));
    const at = (name: string) => path.join(dir, name);
    const run = (...args: string[]) => spawnSync(openssl!, args, { encoding: "utf8", cwd: dir });
    try {
      const made = run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "cert.pem", "-days", "2", "-subj", "/CN=Ada Lovelace");
      expect(made.status, made.stderr).toBe(0);
      const signed = sign(base(), request({ page: 0, bounds: [72, 300, 300, 370] }), (covered) => {
        fs.writeFileSync(at("covered.bin"), covered);
        const cms = run("cms", "-sign", "-binary", "-in", "covered.bin", "-signer", "cert.pem", "-inkey", "key.pem", "-outform", "DER", "-md", "sha256", "-out", "signature.der");
        expect(cms.status, cms.stderr).toBe(0);
        return new Uint8Array(fs.readFileSync(at("signature.der")));
      });
      validatePdf(signed.file);

      // From the finished file alone: what the file says is covered, and the signature it holds.
      const [info] = read(signed.file);
      expect(info.coversWholeFile).toBe(true);
      expect(info.contents.length).toBe(signed.signature.length);
      fs.writeFileSync(at("read.der"), info.contents);
      fs.writeFileSync(at("read.bin"), digestInput(signed.file, info.byteRange!));
      const verify = (content: string) => run("cms", "-verify", "-binary", "-inform", "DER", "-in", "read.der", "-content", content, "-noverify", "-out", "verified.bin");
      const good = verify("read.bin");
      expect(good.status, good.stderr).toBe(0);

      // One byte of the file changed, anywhere outside the gap, and it no longer verifies.
      const tampered = signed.file.slice();
      tampered[100] ^= 1;
      fs.writeFileSync(at("tampered.bin"), digestInput(tampered, info.byteRange!));
      expect(verify("tampered.bin").status).not.toBe(0);
      // Nor does a byte range that is off by one.
      const [a, b, c, d] = info.byteRange!;
      fs.writeFileSync(at("shifted.bin"), digestInput(signed.file, [a, b - 1, c, d]));
      expect(verify("shifted.bin").status).not.toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
